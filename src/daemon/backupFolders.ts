import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';

import { DeviceType, type Logger, type NodeEntity, NodeType, type ProtonDriveClient } from '@protontech/drive-sdk';

import type { Manager as EventsManager } from '../sdk/events/manager';
import { listFolderChildren } from '../sdk/fileOps';
import { getName } from '../sdk/node';
import { PIN_ROOT_ON_FIRST_SYNC } from '../sync/availabilityMigration';
import { localFolderProblem, mountOf, refusalToBackUp } from '../sync/backupFolder';
import { canonicalPath, readMountInfo } from '../sync/mountPoint';
import {
    ACCOUNT_ROOT,
    BackupRootGone,
    type FilesMissingStatus,
    missingPlace,
    ProtonDriveSyncEngine,
    resolveSyncDirInput,
} from '../sync/syncEngine';
import { SyncStateDatabase } from '../sync/syncStateDb';

// The folders backed up under this computer in Proton Drive's Computers (#514): each is synced by an engine of its own,
// with its own records, so that a problem in one never touches another, nor My files. See
// docs/superpowers/specs/2026-12-22-backup-folders-design.md.

// Meta key of the app's database for the folders and this computer's device
export const BACKUP_FOLDERS = 'backupFolders';
const HOLD_TIMEOUT_MS = 60_000;
const LOOK_AGAIN_MS = 60_000; // before this computer's name is looked up again, when that failed

export interface BackupFolder {
    id: string; // Its records are in <id>.sqlite
    path: string; // canonical
    mount: string; // the mount point it was on when added (see localFolderProblem)
    name: string; // of its cloud folder when added
    rootUid: string; // its cloud folder
    parentUid: string; // the root of the device that is in
    accountRoot: string; // the My files root of the account it is backed up to
}

interface SavedDevice {
    uid: string;
    rootFolderUid: string;
    accountRoot: string; // the account it is in, by its My files root
    name?: string; // as last seen; it can be renamed in Proton Drive too
}

interface Saved {
    devices: SavedDevice[]; // this computer, in each account it backed up to
    folders: BackupFolder[];
    // The cloud folders of folders removed: one is used again only for the same local folder
    past: Array<{ path: string; rootUid: string }>;
}

export interface BackupStatus {
    path: string;
    name: string;
    state: string;
    lastError: string | null;
    lastSyncAt: number | null;
    activeTransfers: unknown[];
    items: number;
    failedItems: number;
    heldNames: number; // copies kept here, not uploaded, after a rename in Proton Drive to a name that can't be one here
    filesMissing: FilesMissingStatus | null;
    waitingForRoom: { items: number; bytes: number } | null; // downloads that wait for room on this computer's disk
    keepsChanging: { items: number; name: string } | null; // files that upload less often, as they change as they upload
}

// What the user can do about the files missing from a backed-up folder, besides waiting for them. It never has
// online-only files, so where My files keeps them online-only, this downloads them again.
export const BACKUP_MISSING_ACTIONS = ['delete-in-cloud', 'download-again'] as const;
export type BackupMissingAction = (typeof BACKUP_MISSING_ACTIONS)[number];

// A request that can't be done as asked; the message is for the user
export class BackupRefused extends Error {}

type EngineOptions = NonNullable<ConstructorParameters<typeof ProtonDriveSyncEngine>[5]>;

export interface BackupFoldersDeps {
    sdk: ProtonDriveClient;
    // A node as Proton Drive has it now, null when it has none (see freshNode)
    freshNode(uid: string): Promise<NodeEntity | null>;
    eventsManager: EventsManager;
    auth: { isLoggedIn(): boolean };
    stateDb: SyncStateDatabase; // the app's: the settings, and which folders are backed up
    // The Proton Drive folder, and where it is moving to or was when a move stopped (see DriveController.syncFolders)
    syncFolders(): string[];
    dir: string; // where the folders' records go
    ownDirs: readonly string[]; // the app's own folders, which can't be backed up
    hostname: string;
    logger: Logger;
    // The engine of My files: a change to its files is not one to these folders, nor the other way round
    myFiles: { knowsNode(uid: string): boolean; roomPromised?(dev: number): number };
    engineOptions?: EngineOptions; // for tests
    mountinfo?: () => string; // for tests
    lookAgainMs?: number; // for tests (LOOK_AGAIN_MS)
}

interface Running {
    folder: BackupFolder;
    db: SyncStateDatabase;
    engine: ProtonDriveSyncEngine;
}

const shown = (dir: string) => missingPlace(dir, false);
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class BackupFolders {
    private saved: Saved;
    private readonly running = new Map<string, Running>();
    private readonly failed = new Map<string, string>(); // folders whose records couldn't be opened, and why
    private changing: Promise<unknown> = Promise.resolve(); // adds and removes, one at a time
    private adding: string | null = null; // the folder being added, which nothing else may take meanwhile
    private stopped = false; // signed out, or signing in, until start(): what an add looked up can be another account's by then
    private signIns = 0; // under way (see signingIn)
    private stops = 0;
    private readonly listeners = new Set<() => void>();
    private closed = false;
    private computerUid: string | null = null; // this computer in the account signed in to, once looked up
    private computerSet = 0; // how often that was set: a lookup that ends after another change says nothing
    private nextLook: number | null = null; // when to look it up again, after a lookup that failed

    constructor(private readonly deps: BackupFoldersDeps) {
        this.saved = this.read();
        // Until it is looked up: with one computer saved, it is this account's unless another was signed in to meanwhile
        this.computerUid = this.saved.devices.length === 1 ? this.saved.devices[0]!.uid : null;
        for (const folder of this.saved.folders) {
            this.open(folder);
        }
    }

    paths(): string[] {
        return [...this.saved.folders.map((folder) => folder.path), ...(this.adding === null ? [] : [this.adding])];
    }

    engines(): ProtonDriveSyncEngine[] {
        return [...this.running.values()].map(({ engine }) => engine);
    }

    // For the file managers' emblems: the folders that run, and when one is added or removed (see fileManagerRoutes.ts)
    folders(): Array<{ path: string; engine: ProtonDriveSyncEngine }> {
        return [...this.running.values()].map(({ folder, engine }) => ({ path: folder.path, engine }));
    }

    onChange(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    private changed(): void {
        for (const listener of [...this.listeners]) listener();
    }

    // Never waited for by the daemon's start: each engine looks its cloud folder up
    async start(): Promise<void> {
        this.stopped = false;
        void this.lookUpComputer();
        await Promise.allSettled(this.engines().map((engine) => engine.start({ backgroundInitialReconcile: true })));
    }

    // Starts them again if they were stopped and an account is signed in to
    goOn(): void {
        if (this.stopped && !this.closed && this.deps.auth.isLoggedIn()) void this.start();
    }

    async stop(): Promise<void> {
        this.stopped = true;
        this.stops += 1;
        this.setComputer(null); // The next account's isn't known yet
        await Promise.allSettled(this.engines().map((engine) => engine.stop()));
    }

    // A sign-in, until it is over: the session changes to the new account, which can be another one, some time before it is
    // told. What is synced goes on until stop(); a folder being added is not, nor any other.
    signingIn(signIn: Promise<unknown>): void {
        this.signIns += 1;
        this.stops += 1;
        void signIn.catch(() => {}).then(() => (this.signIns -= 1));
    }

    // For the shutdown: what is under way gets waitMs to finish, an add or a remove first. Records something still writes to
    // are left open, for the process to end with: what was cut short is picked up at the next start
    async close(waitMs: number): Promise<void> {
        this.closed = true;
        this.stopped = true;
        this.stops += 1;
        const deadline = Date.now() + waitMs;
        const changed = await Promise.race([this.changing.then(() => true), Bun.sleep(waitMs).then(() => false)]);
        if (!changed) {
            this.deps.logger.warn('Shutting down while a folder is being added to backup or removed from it');
            await Promise.allSettled(this.engines().map((engine) => engine.stop()));
            return;
        }
        const running = [...this.running.values()];
        this.running.clear();
        await Promise.allSettled(
            running.map(async ({ engine, db, folder }) => {
                try {
                    await engine.holdForMove({ timeoutMs: Math.max(0, deadline - Date.now()) });
                    db.close();
                } catch {
                    this.deps.logger.warn(`Shutting down while ${folder.path} is still syncing; it goes on at the next start`);
                }
            }),
        );
    }

    // Each syncs now, or shows that it is paused: also for a setting of the app's that changed
    sync(): void {
        for (const engine of this.engines()) {
            void engine.reconcileNow();
        }
    }

    list(): BackupStatus[] {
        return this.saved.folders.map((folder) => {
            const base = { path: folder.path, name: folder.name };
            const running = this.running.get(folder.id);
            if (!running) {
                const lastError = this.failed.get(folder.id) ?? 'Not running';
                return { ...base, state: 'error', lastError, lastSyncAt: null, activeTransfers: [], items: 0, failedItems: 0, heldNames: 0, filesMissing: null, waitingForRoom: null, keepsChanging: null };
            }
            const status = running.engine.getStatus();
            return {
                ...base,
                state: status.state,
                lastError: status.lastError,
                lastSyncAt: status.lastSyncAt,
                activeTransfers: status.activeTransfers,
                items: status.stats.totalFiles,
                failedItems: status.stats.errorItems,
                heldNames: status.stats.nameHolds,
                filesMissing: status.filesMissing,
                waitingForRoom: status.waitingForRoom,
                keepsChanging: status.keepsChanging,
            };
        });
    }

    // Backs a folder up: finds or makes this computer and the folder's cloud folder, then syncs, merging both sides
    add(input: string): Promise<BackupStatus> {
        return this.oneAtATime(async () => {
            if (this.stopped && !this.deps.auth.isLoggedIn()) throw new BackupRefused('Sign in to Proton Drive first');
            if (this.stopped || this.signIns > 0) throw new BackupRefused('Proton Drive is signing in or out: try again in a moment');
            const { deps } = this;
            const dir = canonicalPath(resolveSyncDirInput(input));
            const mountinfo = (deps.mountinfo ?? readMountInfo)();
            const refusal = refusalToBackUp(dir, {
                syncDirs: deps.syncFolders(),
                ownDirs: deps.ownDirs,
                others: this.paths(),
                mountinfo,
            });
            if (refusal !== null) throw new BackupRefused(refusal);
            if (!deps.auth.isLoggedIn()) throw new BackupRefused('Sign in to Proton Drive first');
            this.adding = dir; // At once: the Proton Drive folder can't start moving there while this looks things up
            const { stops } = this;
            const accountRoot = (await deps.sdk.getMyFilesRootFolder()).uid;
            // The SDK keeps the root of the first account it saw; asked of Proton Drive itself, another account has none
            if ((await deps.freshNode(accountRoot)) === null) {
                throw new BackupRefused('Proton Drive was signed in to another account: quit and restart it, then add the folder');
            }
            // All of it in one account, the one signed in to now, before anything of it is saved
            const checkAccount = async () => {
                const same = stops === this.stops && (await deps.sdk.getMyFilesRootFolder()).uid === accountRoot;
                if (!same || stops !== this.stops) {
                    throw new BackupRefused(`Proton Drive was signed in, signed out or stopped meanwhile, so ${shown(dir)} isn't backed up: try again`);
                }
            };
            const device = await this.device(accountRoot);
            await checkAccount();
            this.save({ ...this.saved, devices: [...this.saved.devices.filter((d) => d.accountRoot !== accountRoot), device] });
            this.setComputer(device.uid);
            const cloud = await this.cloudFolder(device.rootFolderUid, dir);
            await checkAccount();
            const folder: BackupFolder = {
                id: randomUUID(),
                path: dir,
                mount: mountOf(mountinfo, dir)!.at,
                name: getName(cloud),
                rootUid: cloud.uid,
                parentUid: device.rootFolderUid,
                accountRoot,
            };
            this.save({
                ...this.saved,
                folders: [...this.saved.folders, folder],
                past: this.saved.past.filter((p) => p.rootUid !== cloud.uid),
            });
            this.adding = null;
            this.open(folder);
            this.changed();
            deps.stateDb.logActivity({ action: 'sync', localRelPath: '/', details: `Started backing up ${shown(dir)}` });
            await this.running.get(folder.id)?.engine.start({ backgroundInitialReconcile: true });
            return this.list().find((status) => status.path === dir)!;
        });
    }

    // Stops backing a folder up: it and its cloud folder stay as they are, and only its records go
    remove(input: string): Promise<void> {
        return this.oneAtATime(async () => {
            const asked = resolveSyncDirInput(input);
            const folder = this.saved.folders.find((f) => f.path === asked) ?? this.saved.folders.find((f) => f.path === canonicalPath(asked));
            if (!folder) throw new BackupRefused(`${shown(asked)} isn't backed up`);
            const running = this.running.get(folder.id);
            if (running) {
                try {
                    await running.engine.holdForMove({ timeoutMs: HOLD_TIMEOUT_MS }); // Nothing of it runs from here on
                } catch (error: unknown) {
                    if (!this.stopped) await running.engine.start({ backgroundInitialReconcile: true });
                    throw new BackupRefused(messageOf(error));
                }
            }
            this.save({
                ...this.saved,
                folders: this.saved.folders.filter((f) => f.id !== folder.id),
                past: [...this.saved.past.filter((p) => p.rootUid !== folder.rootUid), { path: folder.path, rootUid: folder.rootUid }],
            });
            this.running.delete(folder.id);
            this.failed.delete(folder.id);
            this.changed();
            running?.db.close();
            for (const suffix of ['', '-wal', '-shm']) {
                rmSync(`${this.recordsFile(folder)}${suffix}`, { force: true });
            }
            this.deps.stateDb.logActivity({ action: 'sync', localRelPath: '/', details: `Stopped backing up ${shown(folder.path)}` });
        });
    }

    // What to do about the files missing from one folder, as the user was shown them (its filesMissing): see
    // confirmFilesMissingDeleted and downloadFilesMissing
    async resolveFilesMissing(input: string, action: BackupMissingAction, expected: { root: string; names: string[] }): Promise<FilesMissingStatus> {
        const asked = resolveSyncDirInput(input);
        const folder = this.saved.folders.find((f) => f.path === asked);
        const running = folder && this.running.get(folder.id);
        if (!running) throw new BackupRefused(`${shown(asked)} isn't backed up`);
        switch (action) {
            case 'delete-in-cloud':
                return running.engine.confirmFilesMissingDeleted(expected);
            case 'download-again':
                return running.engine.downloadFilesMissing(expected);
            default: {
                const unknown: never = action;
                throw new Error(`Unknown action: ${String(unknown)}`);
            }
        }
    }

    // This computer's name in Proton Drive's Computers, null while there is none in the account signed in to
    computer(): string | null {
        if (this.nextLook !== null && Date.now() >= this.nextLook) void this.lookUpComputer();
        return this.saved.devices.find((device) => device.uid === this.computerUid)?.name ?? null;
    }

    renameComputer(input: string): Promise<void> {
        return this.oneAtATime(async () => {
            const name = input.trim();
            if (name === '' || name.includes('/')) throw new BackupRefused('Choose a name without a /');
            if (this.stopped || this.signIns > 0 || !this.deps.auth.isLoggedIn()) throw new BackupRefused('Sign in to Proton Drive first');
            const { stops } = this;
            const { mine, names } = await this.myComputer(); // Asked afresh: never another account's
            if (stops !== this.stops) throw new BackupRefused('Proton Drive was signed in or out meanwhile, so nothing was renamed: try again');
            if (!mine) throw new BackupRefused("This computer isn't in Proton Drive yet: back up a folder first");
            if (names.has(name)) throw new BackupRefused(`Another computer in Proton Drive is named ${name}: choose another name`);
            await this.deps.sdk.renameDevice(mine.uid, name);
            if (stops === this.stops) this.nameComputer(mine, name);
            this.deps.stateDb.logActivity({ action: 'sync', localRelPath: '/', details: `Renamed this computer to ${name} in Proton Drive` });
        });
    }

    // This computer among those of the account signed in to, and the names of the others
    private async myComputer(): Promise<{ mine: SavedDevice | null; name: string | null; names: Set<string> }> {
        let mine: SavedDevice | null = null;
        let name: string | null = null;
        const names = new Set<string>();
        for await (const device of this.deps.sdk.iterateDevices()) {
            const saved = this.saved.devices.find((d) => d.uid === device.uid);
            const its = device.name.ok ? device.name.value : null;
            if (saved) {
                mine = saved;
                name = its;
            } else if (its !== null) {
                names.add(its);
            }
        }
        return { mine, name, names };
    }

    private nameComputer(device: SavedDevice, name: string | null): void {
        this.setComputer(device.uid);
        if (name !== null && name !== this.saved.devices.find((d) => d.uid === device.uid)?.name) {
            this.save({ ...this.saved, devices: this.saved.devices.map((d) => (d.uid === device.uid ? { ...d, name } : d)) });
        }
    }

    private setComputer(uid: string | null): void {
        this.computerUid = uid;
        this.computerSet += 1;
        this.nextLook = null;
    }

    private async lookUpComputer(): Promise<void> {
        const { computerSet } = this;
        this.nextLook = null;
        if (this.saved.devices.length === 0 || !this.deps.auth.isLoggedIn()) return;
        try {
            const { mine, name } = await this.myComputer();
            if (computerSet !== this.computerSet) return; // Signed out, or one was added or renamed, meanwhile
            if (mine) this.nameComputer(mine, name);
            else this.setComputer(null);
        } catch (error: unknown) {
            this.deps.logger.debug(`Could not look up this computer's name: ${messageOf(error)}`); // Offline: as last seen
            if (computerSet === this.computerSet) this.nextLook = Date.now() + (this.deps.lookAgainMs ?? LOOK_AGAIN_MS);
        }
    }

    private oneAtATime<T>(work: () => Promise<T>): Promise<T> {
        const run = this.changing.then(async () => {
            if (this.closed) throw new BackupRefused('Proton Drive is quitting: try again once it runs');
            try {
                return await work();
            } finally {
                this.adding = null;
            }
        });
        this.changing = run.catch(() => {});
        return run;
    }

    private read(): Saved {
        const none: Saved = { devices: [], folders: [], past: [] };
        const raw = this.deps.stateDb.getMeta(BACKUP_FOLDERS);
        try {
            return raw === null ? none : { ...none, ...(JSON.parse(raw) as Partial<Saved>) };
        } catch (error: unknown) {
            this.deps.logger.error(`Can't read which folders are backed up, so none is synced: ${messageOf(error)}`);
            return none;
        }
    }

    private save(next: Saved): void {
        this.deps.stateDb.setMeta(BACKUP_FOLDERS, JSON.stringify(next));
        this.saved = next;
    }

    private recordsFile(folder: BackupFolder): string {
        return path.join(this.deps.dir, `${folder.id}.sqlite`);
    }

    private open(folder: BackupFolder): void {
        const { deps } = this;
        let db: SyncStateDatabase;
        try {
            mkdirSync(deps.dir, { recursive: true, mode: 0o700 });
            db = new SyncStateDatabase(this.recordsFile(folder), { settingsOf: deps.stateDb });
            if (db.getMeta('syncDir') === null) {
                // New records (or lost ones): the first sync merges both sides, and downloads everything
                db.connection.transaction(() => {
                    db.setMeta(ACCOUNT_ROOT, folder.rootUid);
                    db.setMeta(PIN_ROOT_ON_FIRST_SYNC, '1');
                    db.setMeta('syncDir', folder.path);
                })();
            }
        } catch (error: unknown) {
            deps.logger.error(`Can't open the records of ${folder.path}: ${messageOf(error)}`);
            this.failed.set(folder.id, `Its sync records can't be opened (${messageOf(error)}). Nothing was changed; remove it from backup and add it again to start over.`);
            return;
        }
        db.onActivity = (entry) => deps.logger.info(`${folder.name}: ${entry.action} ${entry.localRelPath}: ${entry.details}`);
        const engine: ProtonDriveSyncEngine = new ProtonDriveSyncEngine(deps.sdk, deps.eventsManager, deps.auth, db, deps.logger, {
            ...deps.engineOptions,
            otherEngines: () => [deps.myFiles, ...this.engines().filter((other) => other !== engine)],
            backup: {
                cloudRoot: () => this.cloudRootOf(folder),
                localProblem: () => localFolderProblem(folder, (deps.mountinfo ?? readMountInfo)()),
            },
        });
        this.running.set(folder.id, { folder, db, engine });
    }

    // A backed-up folder's cloud folder, asked of Proton Drive itself (see BackupRoot)
    private async cloudRootOf(folder: BackupFolder): Promise<NodeEntity> {
        const at = shown(folder.path);
        if ((await this.deps.sdk.getMyFilesRootFolder()).uid !== folder.accountRoot) {
            throw new BackupRootGone(`${at} is backed up to another Proton account: sign back in to that one, or remove it from backup. Nothing was changed.`);
        }
        const node = await this.deps.freshNode(folder.rootUid);
        if (node === null || node.trashTime) {
            throw new BackupRootGone(
                `The copy of ${at} in Proton Drive was deleted, or is in the trash there. Nothing was deleted on this computer. Restore it, or remove ${at} from backup and add it again.`,
            );
        }
        if (node.parentUid !== folder.parentUid) {
            throw new BackupRootGone(
                `The copy of ${at} was moved elsewhere in Proton Drive. Nothing was changed on this computer. Move it back, or remove ${at} from backup and add it again.`,
            );
        }
        return node;
    }

    // This computer in Proton Drive's Computers: the one made before, while Proton Drive still has it; else an empty one of
    // its name (an add cut short leaves one), or a new one, numbered when the name is another computer's
    private async device(accountRoot: string): Promise<SavedDevice> {
        const { sdk, hostname, stateDb } = this.deps;
        const known = this.saved.devices.find((d) => d.accountRoot === accountRoot);
        const names = new Set<string>();
        const spare: Array<{ uid: string; rootFolderUid: string }> = [];
        for await (const device of sdk.iterateDevices()) {
            const name = device.name.ok ? device.name.value : '';
            if (known && device.uid === known.uid) {
                return { ...known, name: name || known.name };
            }
            names.add(name);
            if (name === hostname && device.type === DeviceType.Linux) {
                spare.push(device);
            }
        }
        const use = ({ uid, rootFolderUid }: { uid: string; rootFolderUid: string }, name: string) => ({ uid, rootFolderUid, accountRoot, name });
        for (const device of spare) {
            if ((await listFolderChildren(sdk, device.rootFolderUid)).length === 0) {
                return use(device, hostname);
            }
        }
        const name = numbered(hostname, (candidate) => !names.has(candidate));
        const made = await sdk.createDevice(name, DeviceType.Linux);
        stateDb.logActivity({ action: 'sync', localRelPath: '/', details: `Added this computer to Proton Drive as ${name}` });
        return use(made, name);
    }

    // The folder under this computer that a local folder syncs with: the one of its name, merging with what is in it,
    // unless that is another local folder's; else a new one, numbered when the name is taken
    private async cloudFolder(deviceRoot: string, dir: string): Promise<NodeEntity> {
        const { sdk, freshNode } = this.deps;
        const children = new Map((await listFolderChildren(sdk, deviceRoot)).map((node) => [getName(node), node]));
        const mine = (node: NodeEntity) =>
            node.type === NodeType.Folder &&
            !this.saved.folders.some((folder) => folder.rootUid === node.uid) &&
            !this.saved.past.some((p) => p.rootUid === node.uid && p.path !== dir);
        // The one this very folder had before comes first, whatever its name is now
        const again = [...children.values()].find(
            (node) => mine(node) && this.saved.past.some((p) => p.path === dir && p.rootUid === node.uid),
        );
        const name = again ? getName(again) : numbered(path.basename(dir), (candidate) => {
            const taken = children.get(candidate);
            return taken === undefined || mine(taken);
        });
        const listed = children.get(name);
        if (listed) {
            const node = await freshNode(listed.uid); // The listing can be the SDK's own copy
            // Renamed since it was listed, it is not the folder of that name any more
            if (node && !node.trashTime && node.parentUid === deviceRoot && (again || getName(node) === name)) return node;
        }
        return sdk.createFolder(deviceRoot, name);
    }
}

// The name, or the first "name (n)" that is free
function numbered(name: string, free: (candidate: string) => boolean): string {
    for (let n = 1; ; n += 1) {
        const candidate = n === 1 ? name : `${name} (${n})`;
        if (free(candidate)) return candidate;
    }
}
