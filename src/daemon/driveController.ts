import { chmodSync, lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

import type { Logger } from '@protontech/drive-sdk';

import {
    BACKING_DIR,
    BACKING_DIR_MOVING,
    checkStorage,
    moveStorage,
    pendingStorageMove,
    type StorageAction,
    storageDestination,
    storageFolder,
    storageIdentity,
    storageMissing,
    storageProblem,
} from '../sync/backingStorage';
import { type DriveLayout, readDriveLayout, virtualDriveWanted } from '../sync/driveMode';
import {
    DifferentDiskError,
    emptyFolderNeeded,
    finishRelocation,
    holdsFiles,
    unsafeFolderReason,
    LAYOUT_MOVING,
    type MoveSeams,
    moveToLayout,
    onSameDisk,
    pendingRelocation,
    relocateFiles,
    SYNC_DIR_MOVING,
} from '../sync/layoutMigration';
import { pathsOverlap } from '../sync/mountPoint';
import { FILES_HOLD, LOCAL_RESERVE_BYTES, type ProtonDriveSyncEngine, resolveSyncDirInput } from '../sync/syncEngine';
import type { SyncStateDatabase } from '../sync/syncStateDb';
import {
    type DriveMove,
    type DriveMoveAction,
    notMountableReason,
    unsupervisedStatus,
    type VfsStatus,
    type VfsSupervisor,
} from './vfsSupervisor';

// Runs the drive as the user's choice and the system allow (the mode rule): the files move between the sync folder and
// the backing store to match, at every start and when the user switches the virtual drive, with the engine held and
// the drive unmounted meanwhile; and while the files are in the backing store, the helper is supervised. A move that
// stops always has a way out, as an explicit action (resolveMove: finish, move back or retry, named in the status) or
// the next start; a settings save, the switch or Mount again never finishes or reverses one by themselves.

export type DriveSupervisor = Pick<VfsSupervisor, 'start' | 'stop' | 'mountAgain' | 'status' | 'release'>;

const BUSY = 'Proton Drive is busy moving files';
// How long a switch waits for what the engine is doing (an upload, a download) before giving up
const HOLD_TIMEOUT_MS = 60_000;
// How often the disk that holds the store is looked at, when it isn't the default one (#685)
const STORAGE_LOOK_MS = 3000;

export interface DriveControllerOptions {
    stateDb: SyncStateDatabase;
    engine: Pick<ProtonDriveSyncEngine, 'start' | 'holdForMove' | 'releaseHold' | 'recoverLocalMove' | 'relocateSyncFolder' | 'forgetLocalFiles'>;
    appDir: string;
    backingDir: string;
    logger: Logger;
    // The other folders synced (#514), which the sync folder can't be moved into or around
    otherFolders?: () => string[];
    fuseOk: boolean; // FUSE and the helper, looked for once at start
    // A supervisor for the drive at a mount point (the daemon's: its helper, socket and stray merge)
    makeSupervisor: (mountpoint: string, backingDir: string) => DriveSupervisor;
    holdTimeoutMs?: number;
    moveSeams?: MoveSeams; // for tests
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

// An action on a move that stopped that can't be taken (409: not now, or naming another move than the one waiting) or
// that failed (500); with the move waiting now, if any
export class DriveMoveRefused extends Error {
    constructor(
        message: string,
        readonly status: 409 | 500,
        readonly move: DriveMove | null,
    ) {
        super(message);
        this.name = 'DriveMoveRefused';
    }
}

export class DriveController {
    private supervisor: DriveSupervisor | null = null;
    private moving = false;
    private movingTo: string | null = null; // the sync folder's new place, while it moves (see syncFolders)
    // A move that couldn't finish and is still marked (layoutMoving or syncDirMoving): the engine stays held until it
    // is finished or moved back
    private stuck = false;
    private moveError: string | null = null;
    // The disk that holds the store (#685): gone, until a look finds it back and the drive is brought up again
    private storageLost = false;
    private storageUsed: string | null = null; // which folder the helper was started on
    private storageTo: string | null = null; // where the store is moving to
    private storageTimer: ReturnType<typeof setInterval> | null = null;
    private looking = false;
    private beforeLayoutMove: (() => Promise<void>) | undefined;
    private differentDisk = false;
    private driveStarted = false;
    private quitting = false; // stop() was called: nothing is started any more
    private releasing: Promise<unknown> = Promise.resolve(); // the unmount under way: the next one waits for it
    private socketUp = false; // whether the helper can reach this daemon

    constructor(private readonly opts: DriveControllerOptions) {}

    // Settings shows the chosen folder. Only the engine and helper use its private subfolder.
    backingDir(): string {
        return storageFolder(this.storageRoot(), this.opts.backingDir);
    }

    private storageRoot(): string {
        return this.opts.stateDb.getMeta(BACKING_DIR) ?? this.opts.backingDir;
    }

    status(): VfsStatus {
        const { stateDb, fuseOk } = this.opts;
        const mode = readDriveLayout(stateDb);
        if (this.moving) return { mode, mounted: false, reason: 'moving' };
        const unavailable = storageProblem(stateDb);
        if (this.storageLost && !unavailable && !storageMissing(stateDb, this.opts.backingDir)) {
            return { mode, mounted: false, reason: 'starting' }; // back: the next look brings the drive up
        }
        if (unavailable && !this.layoutMovePending() && stateDb.getMeta(BACKING_DIR_MOVING) === null) {
            return { mode, mounted: false, reason: 'storage-unavailable', error: unavailable };
        }
        const move = this.currentMove();
        const withMove = (status: VfsStatus): VfsStatus => (move ? { ...status, move } : status);
        if (unavailable) return withMove({ mode, mounted: false, reason: 'move-failed', error: unavailable });
        const live = this.supervisor?.status();
        if (live?.mounted) return withMove(live); // mounted again since a move failed: that is what matters now
        if (this.moveError !== null) return withMove({ mode, mounted: false, reason: 'move-failed', error: this.moveError });
        if (live) return withMove(live);
        if (mode === 'virtual' && fuseOk) {
            return { mode, mounted: false, reason: this.driveStarted ? 'mount-point-busy' : 'starting' };
        }
        const status = unsupervisedStatus(mode, virtualDriveWanted(stateDb), fuseOk);
        return status.reason === null && this.differentDisk ? { ...status, reason: 'different-disk' } : status;
    }

    // Before the engine starts: finishes a move cut short (a relocation of the plain folder, meta syncDirMoving, or a
    // layout move, meta layoutMoving), runs beforeLayoutMove, then moves the files to match the mode. The engine is held
    // throughout, and stays held if a move out of the backing store or a relocation can't finish (start() then does
    // nothing) until it is finished or moved back.
    async settleAtStart(beforeLayoutMove?: () => Promise<void>): Promise<void> {
        const { stateDb, engine, logger } = this.opts;
        this.moving = true;
        this.beforeLayoutMove = beforeLayoutMove;
        try {
            await engine.holdForMove();
            try {
                if (stateDb.getMeta(BACKING_DIR_MOVING) !== null) {
                    const blocked = await this.releaseMountPoint();
                    if (blocked) throw new Error(blocked);
                    moveStorage(this.opts, 'retry');
                }
                const unavailable = storageProblem(stateDb);
                if (unavailable) throw new Error(unavailable);
                await finishRelocation({ stateDb, logger, seams: this.opts.moveSeams });
            } catch (error: unknown) {
                this.moveError = messageOf(error);
                this.stuck = true;
                this.storageLost = storageMissing(stateDb, this.opts.backingDir) !== null;
                if (this.storageLost) logger.warn(this.moveError);
                else logger.error(`Could not finish moving the Proton Drive folder: ${this.moveError}`);
                return;
            }
            const pending = stateDb.getMeta(LAYOUT_MOVING);
            if (pending !== null) {
                logger.info(`Finishing moving the files to the ${pending} layout, cut short last time`);
                await this.moveTo(pending === 'virtual' ? 'virtual' : 'plain');
                if (this.stuck) return;
            }
            await beforeLayoutMove?.();
            const target = this.target();
            if (target !== readDriveLayout(stateDb)) {
                logger.info(
                    target === 'virtual'
                        ? 'Moving the files into the virtual drive'
                        : `Moving the files back into the plain folder: ${
                              virtualDriveWanted(stateDb) ? "FUSE or protondrive-vfs isn't available" : 'the virtual drive is switched off'
                          }`,
                );
                engine.recoverLocalMove();
                await this.moveTo(target);
            }
            if (readDriveLayout(stateDb) === 'virtual') {
                // An older version knows nothing of the store: started now, it would sync the empty folder and trash
                // the cloud copies; and an uninstall leaves the files there
                logger.info(
                    `The files are in the virtual drive's store, ${this.storageRoot()}: switch the virtual drive off in Settings before uninstalling or installing an older version of Proton Drive`,
                );
            }
        } finally {
            this.moving = false;
            if (!this.stuck) engine.releaseHold();
        }
    }

    // Once the engine and the control socket are up: mounts the drive when the files are in the backing store
    async startDrive(controlSocketUp: boolean): Promise<void> {
        this.driveStarted = true;
        this.socketUp = controlSocketUp;
        await this.superviseIfVirtual();
        this.storageTimer ??= setInterval(() => {
            void this.lookAtStorage().catch((error: unknown) => {
                this.opts.logger.error(`Could not follow the disk with the downloaded files: ${messageOf(error)}`);
            });
        }, STORAGE_LOOK_MS);
        this.storageTimer.unref?.();
    }

    // Whether the disk that holds the store, when it isn't the default one, is still there (#685). When it goes the drive
    // is unmounted: the helper would hold a disk that is no more, and refuse everything. Once it is back, whether it went
    // while Proton Drive ran or wasn't there at the start, everything goes on from there. A move that stopped for another
    // reason waits for the user (see resolveMove).
    async lookAtStorage(): Promise<void> {
        const { stateDb, logger } = this.opts;
        if (!this.driveStarted || this.moving || this.looking || (stateDb.getMeta(BACKING_DIR) === null && !this.storageLost)) return;
        this.looking = true;
        try {
            const missing = storageMissing(stateDb, this.opts.backingDir);
            // Mounted again since the helper started, or gone when the helper was to start again, and back by now
            const replaced =
                missing === null &&
                this.supervisor !== null &&
                (this.storageUsed !== storageIdentity(this.storageRoot()) || this.supervisor.status().reason === 'storage-unavailable');
            if ((missing !== null && !this.stuck && !this.storageLost) || replaced) {
                logger.warn(missing ?? `The disk with the downloaded files, at ${this.backingDir()}, was connected again`);
                this.storageLost = true;
                const still = this.supervisor ? await this.releaseMountPoint() : null;
                if (still) logger.warn(`The drive is still mounted: ${still}`);
            }
            if (missing !== null || !this.storageLost || this.moving || this.quitting) return;
            await this.storageBack();
        } finally {
            this.looking = false;
        }
    }

    private async storageBack(): Promise<void> {
        const { engine, logger } = this.opts;
        logger.info(`The disk with the downloaded files is there: ${this.backingDir()}`);
        if (this.stuck) {
            // It wasn't there at the start, which ends only now
            this.stuck = false;
            this.moveError = null;
            this.storageLost = false;
            await this.settleAtStart(this.beforeLayoutMove);
            if (this.stuck) return;
        } else {
            this.moving = true;
            try {
                await engine.holdForMove({ timeoutMs: this.opts.holdTimeoutMs ?? HOLD_TIMEOUT_MS });
                engine.releaseHold();
                this.storageLost = false;
            } finally {
                this.moving = false;
            }
        }
        await this.bringUp();
    }

    // The engine watches the folder afresh and looks at all of it, and the drive is mounted. No move starts meanwhile: the
    // drive would be mounted under it.
    private async bringUp(): Promise<void> {
        if (this.quitting) return;
        this.moving = true;
        try {
            await this.opts.engine.start({ backgroundInitialReconcile: true });
            await this.superviseIfVirtual();
        } finally {
            this.moving = false;
        }
    }

    // The disk that holds the store is gone for good: the store is the default one again, with nothing in it. What was on
    // the disk is online-only from now on, and nothing is deleted, in Proton Drive or on the disk, should it turn up.
    // `shown` is the folder the user was told of.
    async giveUpStorage(shown: string): Promise<void> {
        if (this.moving) throw new Error(BUSY);
        const { stateDb, engine, logger } = this.opts;
        const lost = this.backingDir();
        if (shown !== lost) throw new Error(`The disk with your downloaded files is another one: ${lost}`);
        const refusal = () => {
            if (stateDb.getMeta(BACKING_DIR_MOVING) !== null || this.layoutMovePending()) return 'Files were moving to or from that disk: reconnect it to finish the move';
            return storageProblem(stateDb) === null ? `The disk with your downloaded files is there: ${lost}` : null;
        };
        const refused = refusal();
        if (refused) throw new Error(refused);
        this.storageLost = true; // Should it come back before the end, the next look brings the drive up
        this.moving = true;
        try {
            await engine.holdForMove({ timeoutMs: this.opts.holdTimeoutMs ?? HOLD_TIMEOUT_MS });
            const blocked = await this.releaseMountPoint();
            const late = blocked ?? refusal(); // It may have come back meanwhile
            if (late) throw new Error(late);
            engine.forgetLocalFiles();
            this.forgetStorage();
            mkdirSync(this.opts.backingDir, { recursive: true, mode: 0o700 });
            const details = `The disk with the downloaded files, at ${lost}, is given up: what was on it is online-only, and nothing was deleted`;
            logger.warn(details);
            stateDb.logActivity({ action: 'sync', localRelPath: '/', details });
            this.stuck = false;
            this.moveError = null;
        } finally {
            if (!this.stuck) engine.releaseHold();
            this.moving = false;
        }
        await this.bringUp();
    }

    private forgetStorage(): void {
        this.opts.stateDb.deleteMeta(BACKING_DIR);
        this.storageLost = false;
    }

    // The Settings switch: moves the files to match the choice (with the engine held and the drive unmounted meanwhile)
    // and starts the engine and the drive again; the choice is saved once the engine is held. Refused while a move that
    // stopped waits for an action. Throws when the move failed (the status says why until it is resolved).
    async setVirtualDriveWanted(wanted: boolean): Promise<void> {
        if (this.moving) throw new Error(BUSY);
        this.refuseWhileStopped();
        const { stateDb } = this.opts;
        const save = () => stateDb.setMeta('virtualDriveWanted', wanted ? '1' : '0');
        const target: DriveLayout = wanted && this.opts.fuseOk ? 'virtual' : 'plain';
        if (target === readDriveLayout(stateDb)) {
            // FUSE can't run the drive, or the files are where the choice wants them already: an earlier move that
            // failed (and was undone) is no longer what the status is about
            save();
            this.moveError = null;
            this.differentDisk = false;
            return;
        }
        await this.switchTo(target, save);
        if (this.moveError !== null) throw new Error(this.moveError);
    }

    // Every folder that is the sync folder, or can be once a move ends: where it is moving to now, and both ends of a move
    // that stopped. No other folder synced (#514) may overlap one.
    syncFolders(): string[] {
        const stopped = pendingRelocation(this.opts.stateDb);
        return [
            this.opts.stateDb.getSettings().syncDir,
            ...(this.movingTo === null ? [] : [this.movingTo]),
            ...(stopped === null ? [] : [stopped.from, stopped.to]),
            ...this.storageFolders(),
        ];
    }

    // The folders chosen for the store, which is in the app's own data otherwise
    private storageFolders(): string[] {
        const { stateDb, backingDir } = this.opts;
        let ends: string[] = [];
        try {
            const move = pendingStorageMove(stateDb);
            ends = move ? [move.from, move.to] : [];
        } catch {
            // Can't be read: where it is now is still known
        }
        const roots = [this.storageRoot(), ...ends].filter((root) => root !== backingDir).map((root) => storageFolder(root, backingDir));
        return [...new Set(this.storageTo === null ? roots : [...roots, this.storageTo])];
    }

    // A new sync folder: missing or empty. In the virtual layout no file moves: the drive is unmounted, the old mount
    // point becomes a normal folder again, and the drive mounts at the new one (unless files appeared there meanwhile:
    // then it mounts at the old one again, and the move is refused). In the plain layout the engine moves the files. A
    // folder overlapping the app's own files, or inside the old one or holding it, is refused, and so is any while a
    // move that stopped waits for an action.
    async relocate(raw: string): Promise<string> {
        const { stateDb, engine, appDir } = this.opts;
        let newDir = resolveSyncDirInput(raw);
        const oldDir = stateDb.getSettings().syncDir;
        if (newDir === path.resolve(oldDir)) {
            return oldDir; // the folder it already is, however it is written: nothing to do, even while files move
        }
        if (this.moving) throw new Error(BUSY);
        this.refuseWhileStopped();
        // A link is stored as the folder it points to, so that it can't be repointed later
        const unsafe = unsafeFolderReason(newDir);
        if (unsafe !== null) {
            throw new Error(unsafe);
        }
        if (lstatSync(newDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
            newDir = realpathSync(newDir);
            if (newDir === path.resolve(oldDir)) return oldDir;
        }
        for (const dir of [appDir, this.backingDir()]) {
            if (pathsOverlap(newDir, dir)) {
                throw new Error(`${newDir} overlaps ${dir}, where Proton Drive keeps its own files; choose another folder`);
            }
        }
        const other = this.opts.otherFolders?.().find((dir) => pathsOverlap(newDir, dir));
        if (other !== undefined) {
            throw new Error(`${newDir} and ${other}, which is backed up, are inside one another; choose another folder`);
        }
        if (pathsOverlap(newDir, oldDir)) {
            throw new Error(`${newDir} and ${oldDir} are inside one another; choose a folder outside the current Proton Drive folder`);
        }
        // Then everything in it comes from the old folder: a move that stops can be moved back exactly, nothing
        // unrelated is pulled into the drive (the stray merge would take it into the store), and nothing of the user's
        // is mounted over
        if (holdsFiles(newDir)) {
            throw new Error(emptyFolderNeeded(newDir));
        }
        this.moving = true;
        this.movingTo = newDir;
        try {
            if (readDriveLayout(stateDb) !== 'virtual') {
                try {
                    return await engine.relocateSyncFolder(oldDir, newDir);
                } catch (error: unknown) {
                    if (stateDb.getMeta(SYNC_DIR_MOVING) !== null) {
                        // Cut short with the engine held: moving back, retrying, or the next start finishes it
                        this.moveError = messageOf(error);
                        this.stuck = true;
                    }
                    throw error;
                }
            }
            const stillMounted = await this.releaseMountPoint();
            if (stillMounted) throw new Error(stillMounted);
            try {
                if (statSync(oldDir).isDirectory()) chmodSync(oldDir, 0o755);
            } catch (error: unknown) {
                this.opts.logger.warn(`Could not make ${oldDir} a normal folder again: ${messageOf(error)}`);
            }
            const relocated = await engine.relocateSyncFolder(oldDir, newDir);
            // An app may have saved there since the first look: mounting would hide that, and the stray merge take it
            if (holdsFiles(newDir)) {
                stateDb.updateSettings({ syncDir: oldDir });
                throw new Error(emptyFolderNeeded(newDir));
            }
            return relocated;
        } finally {
            this.moving = false;
            this.movingTo = null;
            await this.superviseIfVirtual(); // at whichever folder the setting names now
        }
    }

    // A storage move leaves the drive at the same mount point. Wait for writes, release the helper, then check
    // everything again before moving even one file. Once journalled, a failure keeps both sync and the helper down.
    async relocateBacking(raw: string): Promise<void> {
        if (this.moving) throw new Error(BUSY);
        this.refuseWhileStopped();
        if (readDriveLayout(this.opts.stateDb) !== 'virtual') throw new Error('Turn on the virtual drive before moving storage');
        const to = storageDestination(this.opts, raw);
        if (to.dir === this.backingDir()) return;
        await this.changeStorage(to);
    }

    private async changeStorage(target: StorageAction): Promise<void> {
        const { engine, stateDb } = this.opts;
        this.moving = true;
        this.storageTo = typeof target === 'string' ? null : target.dir; // At once: no backup of it can start meanwhile
        try {
            await engine.holdForMove({ timeoutMs: this.opts.holdTimeoutMs ?? HOLD_TIMEOUT_MS });
            const blocked = await this.releaseMountPoint();
            if (blocked) throw new Error(blocked);
            if (stateDb.getMeta(BACKING_DIR_MOVING) === null) {
                if (stateDb.getMeta(FILES_HOLD) !== null) throw new Error('Resolve missing files before moving storage');
                engine.recoverLocalMove();
            }
            moveStorage(this.opts, target, LOCAL_RESERVE_BYTES);
            this.stuck = false;
            this.storageLost = false;
            this.moveError = null;
        } catch (error) {
            if (stateDb.getMeta(BACKING_DIR_MOVING) !== null) {
                this.stuck = true;
                this.moveError = messageOf(error);
            }
            throw error;
        } finally {
            try {
                if (!this.stuck) {
                    engine.releaseHold();
                    if (!this.quitting) {
                        await engine.start({ backgroundInitialReconcile: true });
                        await this.superviseIfVirtual();
                    }
                }
            } finally {
                this.moving = false;
                this.storageTo = null;
            }
        }
    }

    // Mount again: only mounts. Refused while a move that stopped waits for an action (resolveMove).
    async mountAgain(): Promise<void> {
        if (this.moving) throw new Error(BUSY);
        this.refuseWhileStopped();
        if (!this.supervisor) throw new Error(notMountableReason(this.status()));
        await this.supervisor.mountAgain();
    }

    // The explicit actions on a move that stopped (the ones status().move lists):
    // - a relocation: 'move-back' (everything in the new folder goes back to the old one) or 'retry' (on to the new
    //   one), naming the relocation's from and to exactly, so a stale request can't start the wrong direction;
    // - a layout move still marked: 'finish' (toward where it was going) or 'move-back' (toward the other layout, where
    //   it can go: back into the drive's store only on one disk, and only with FUSE);
    // - a move into the drive that failed and was undone: 'retry'.
    // Afterwards the switch shows where the files are. Throws DriveMoveRefused.
    async resolveMove(action: DriveMoveAction, from?: string, to?: string): Promise<void> {
        const { stateDb } = this.opts;
        if (this.moving) throw new DriveMoveRefused(BUSY, 409, null);
        const move = this.currentMove();
        if (!move) throw new DriveMoveRefused('Nothing is waiting to be finished or moved back', 409, null);
        const same = (given: string | undefined, expected: string) => given !== undefined && resolveSyncDirInput(given) === path.resolve(expected);
        if (move.kind === 'relocation' || move.kind === 'storage') {
            if (action === 'finish') {
                throw new DriveMoveRefused('A folder move that stopped can be moved back, or retried', 409, move);
            }
            if (!same(from, move.from) || !same(to, move.to)) {
                throw new DriveMoveRefused(`The folder move waiting is from ${move.from} to ${move.to}`, 409, move);
            }
            try {
                if (move.kind === 'storage') await this.changeStorage(action);
                else await this.resumeRelocation(move, action === 'move-back' ? move.from : move.to);
            } catch (error: unknown) {
                throw new DriveMoveRefused(messageOf(error), 500, this.currentMove());
            }
            return;
        }
        if ((from !== undefined && !same(from, move.from)) || (to !== undefined && !same(to, move.to))) {
            throw new DriveMoveRefused(`The move waiting is from ${move.from} to ${move.to}`, 409, move);
        }
        const pending = stateDb.getMeta(LAYOUT_MOVING) === 'virtual' ? 'virtual' : 'plain';
        if (!move.actions.includes(action)) {
            const why = action === 'move-back' && stateDb.getMeta(LAYOUT_MOVING) !== null ? this.moveBackRefusal(pending) : null;
            throw new DriveMoveRefused(why ?? `What can be done now: ${move.actions.join(', ')}`, 409, move);
        }
        const toward: DriveLayout =
            action === 'retry' ? this.target() : action === 'finish' ? pending : pending === 'virtual' ? 'plain' : 'virtual';
        try {
            await this.switchTo(toward);
        } catch (error: unknown) {
            throw new DriveMoveRefused(messageOf(error), 500, this.currentMove());
        }
        if (this.moveError !== null) throw new DriveMoveRefused(this.moveError, 500, this.currentMove());
        if (readDriveLayout(stateDb) === 'virtual') {
            stateDb.setMeta('virtualDriveWanted', '1');
        } else if (this.opts.fuseOk) {
            stateDb.setMeta('virtualDriveWanted', '0');
        }
    }

    async stop(): Promise<void> {
        this.quitting = true;
        this.driveStarted = false;
        if (this.storageTimer !== null) clearInterval(this.storageTimer);
        this.storageTimer = null;
        await this.releasing;
        await this.supervisor?.stop();
    }

    // The mode rule: virtual when the user wants it (the default) and FUSE and the helper are there
    private target(): DriveLayout {
        return virtualDriveWanted(this.opts.stateDb) && this.opts.fuseOk ? 'virtual' : 'plain';
    }

    private layoutMovePending(): boolean {
        return this.opts.stateDb.getMeta(LAYOUT_MOVING) !== null;
    }

    // What stopped and what can be done about it, for the status and resolveMove
    private currentMove(): DriveMove | null {
        const { stateDb } = this.opts;
        const backingDir = this.storageRoot();
        if (this.moving) return null;
        if (this.stuck && stateDb.getMeta(BACKING_DIR_MOVING) !== null) {
            try {
                const move = pendingStorageMove(stateDb);
                if (!move) return null;
                return {
                    kind: 'storage',
                    from: storageFolder(move.from, this.opts.backingDir),
                    to: storageFolder(move.to, this.opts.backingDir),
                    error: this.moveError,
                    actions: ['move-back', 'retry'],
                };
            } catch {
                return null; // unreadable move, as for a relocation
            }
        }
        if (this.stuck && stateDb.getMeta(SYNC_DIR_MOVING) !== null) {
            let stopped: { from: string; to: string } | null = null;
            try {
                stopped = pendingRelocation(stateDb);
            } catch {
                return null; // an unreadable note: no action can be offered (the error says so)
            }
            if (stopped) return { kind: 'relocation', ...stopped, error: this.moveError, actions: ['move-back', 'retry'] };
        }
        const syncDir = stateDb.getSettings().syncDir;
        const between = (toward: DriveLayout) => (toward === 'virtual' ? { from: syncDir, to: backingDir } : { from: backingDir, to: syncDir });
        const pending = stateDb.getMeta(LAYOUT_MOVING);
        if (pending !== null) {
            const toward: DriveLayout = pending === 'virtual' ? 'virtual' : 'plain';
            const actions: DriveMoveAction[] = this.moveBackRefusal(toward) === null ? ['finish', 'move-back'] : ['finish'];
            return { kind: 'layout', ...between(toward), error: this.moveError, actions };
        }
        const target = this.target();
        if (this.moveError !== null && target !== readDriveLayout(stateDb)) {
            return { kind: 'layout', ...between(target), error: this.moveError, actions: ['retry'] };
        }
        return null;
    }

    // Why the files can't move back from a layout move toward `toward`, or null when they can. Back into the drive's
    // store only on one disk (a move out that stopped on another disk can only go on there: moving back would copy the
    // files into the store, and undoing that push them out again) and only with FUSE.
    private moveBackRefusal(toward: DriveLayout): string | null {
        if (toward === 'virtual') return null;
        const { stateDb, moveSeams, fuseOk } = this.opts;
        if (!fuseOk) return "The files can't move back into the drive: FUSE or protondrive-vfs isn't available";
        if (stateDb.getMeta(BACKING_DIR) !== null) return null; // a custom store can copy across disks
        const syncDir = stateDb.getSettings().syncDir;
        return onSameDisk(syncDir, this.storageRoot(), moveSeams?.deviceOf) ? null : this.freeSpaceFirst(syncDir, this.moveError);
    }

    private freeSpaceFirst(syncDir: string, why: string | null): string {
        return `Free space on the disk holding ${syncDir}, then Finish moving files: the files are moving there${why ? ` (${why})` : ''}, and they can't move back into the drive's store from another disk`;
    }

    private refuseWhileStopped(): void {
        const unavailable = storageProblem(this.opts.stateDb);
        if (unavailable) throw new Error(unavailable);
        if (this.storageLost && !this.stuck) throw new Error('The disk with your downloaded files was just connected: try again in a moment');
        if (this.opts.stateDb.getMeta(BACKING_DIR_MOVING) !== null) {
            throw new Error('Moving virtual drive storage stopped. Retry or move files back first.');
        }
        const stopped = this.stuck ? pendingRelocation(this.opts.stateDb) : null;
        if (stopped) {
            throw new Error(
                `Moving the Proton Drive folder to ${stopped.to} stopped (${this.moveError}): Move the Proton Drive folder back, or finish moving it, first`,
            );
        }
        if (this.layoutMovePending()) {
            throw new Error(`Moving the files stopped (${this.moveError}): Finish moving files, or Move files back, first`);
        }
    }

    // Moving back to the old folder (everything in the new folder goes back: it came from there) or on to the new one
    private async resumeRelocation(stopped: { from: string; to: string }, toward: string): Promise<void> {
        const { stateDb, engine, logger } = this.opts;
        const [from, to] = toward === stopped.from ? [stopped.to, stopped.from] : [stopped.from, stopped.to];
        this.moving = true;
        try {
            await relocateFiles({ stateDb, from, to, logger, seams: this.opts.moveSeams });
        } catch (error: unknown) {
            this.moveError = messageOf(error);
            throw error;
        } finally {
            this.moving = false;
        }
        this.stuck = false;
        this.moveError = null;
        engine.releaseHold();
        await engine.start({ backgroundInitialReconcile: true });
    }

    private async switchTo(target: DriveLayout, onceHeld?: () => void): Promise<void> {
        const { engine } = this.opts;
        this.moving = true;
        try {
            try {
                await engine.holdForMove({ timeoutMs: this.opts.holdTimeoutMs ?? HOLD_TIMEOUT_MS });
            } catch (error: unknown) {
                this.moveError = messageOf(error); // nothing moved and nothing saved: the status says why
                await engine.start({ backgroundInitialReconcile: true });
                throw error;
            }
            onceHeld?.();
            // Never on a half-moved tree: it ran before that move began
            if (!this.layoutMovePending()) engine.recoverLocalMove();
            await this.moveTo(target);
        } finally {
            this.moving = false;
        }
        if (!this.stuck) {
            engine.releaseHold();
            await engine.start({ backgroundInitialReconcile: true });
            await this.superviseIfVirtual();
        }
    }

    // With the engine held: moves the files. A move into the backing store that can't finish is undone (they came by
    // renames, so they go back the same way) and the folder stays plain; a move out that can't finish stays marked, and
    // the engine held, until resolveMove or the next start finishes it or moves the files back. The drive is unmounted
    // before files move out of the store.
    private async moveTo(target: DriveLayout): Promise<void> {
        const { stateDb, logger } = this.opts;
        const movingOut = stateDb.getMeta(LAYOUT_MOVING) === 'plain';
        const earlier = this.moveError;
        this.moveError = null;
        this.differentDisk = false;
        if (target === 'plain') {
            const stillMounted = await this.releaseMountPoint();
            if (stillMounted) {
                logger.error(`Not moving the files out of the drive's store: ${stillMounted}`);
                this.fail(stillMounted);
                return;
            }
        }
        if (target === 'virtual' && stateDb.getMeta(LAYOUT_MOVING) === null && stateDb.getMeta(BACKING_DIR) !== null) {
            // Every file is in the plain folder: a disk that went since holds nothing, and isn't waited for
            try {
                checkStorage(this.storageRoot());
            } catch {
                logger.warn(`${this.backingDir()}, where downloaded files were kept, isn't there: they are kept in ${this.opts.backingDir} from now on`);
                this.forgetStorage();
            }
        }
        try {
            this.differentDisk = (await this.move(target)) === 'different-disk';
            this.stuck = false;
            return;
        } catch (error: unknown) {
            logger.error(`Could not move the files to the ${target} layout: ${messageOf(error)}`);
            if (target === 'virtual' && movingOut && error instanceof DifferentDiskError) {
                // Moving back from a move out that stopped on another disk: that move is the one to finish
                stateDb.setMeta(LAYOUT_MOVING, 'plain');
                this.fail(this.freeSpaceFirst(stateDb.getSettings().syncDir, earlier));
                return;
            }
            this.fail(messageOf(error));
            if (target === 'virtual' && stateDb.getMeta(LAYOUT_MOVING) !== null && stateDb.getMeta(BACKING_DIR) === null) {
                await this.undoMoveIntoStore(error);
            }
        }
    }

    private async undoMoveIntoStore(cause: unknown): Promise<void> {
        try {
            await this.move('plain');
        } catch (error: unknown) {
            this.opts.logger.error(`Could not move the files back to the plain folder: ${messageOf(error)}`);
            this.fail(`${messageOf(cause)}; moving them back failed too: ${messageOf(error)}`);
            return;
        }
        this.stuck = false;
        if (cause instanceof DifferentDiskError) {
            this.moveError = null;
            this.differentDisk = true;
        }
    }

    private fail(message: string): void {
        this.moveError = message;
        this.stuck = this.layoutMovePending();
    }

    private move(target: DriveLayout) {
        const { stateDb, appDir, logger, moveSeams } = this.opts;
        const backingDir = this.storageRoot();
        return moveToLayout({
            stateDb, syncDir: stateDb.getSettings().syncDir, backingDir, appDir, target, logger, seams: moveSeams,
            checkCustomStore: backingDir === this.opts.backingDir ? undefined : () => checkStorage(backingDir),
        });
    }

    // Unmounts the drive at the sync folder, this session's or one an earlier session left; answers why something is
    // still mounted there, or null
    private releaseMountPoint(): Promise<string | null> {
        const released = this.releasing.then(() => {
            const supervisor = this.supervisor ?? this.opts.makeSupervisor(this.opts.stateDb.getSettings().syncDir, this.storageRoot());
            this.supervisor = null;
            return supervisor.release();
        });
        this.releasing = released.catch(() => null);
        return released;
    }

    private async superviseIfVirtual(): Promise<void> {
        const { stateDb, fuseOk, logger } = this.opts;
        if (!this.driveStarted || this.supervisor || this.stuck || !fuseOk || readDriveLayout(stateDb) !== 'virtual') {
            return;
        }
        if (storageProblem(stateDb)) return;
        if (!this.socketUp) {
            // The helper can't reach this daemon, and a socket held by another daemon means that one runs the drive:
            // starting here would unmount it
            logger.error('Not mounting the drive: the control socket is unavailable');
            return;
        }
        this.storageUsed = storageIdentity(this.storageRoot());
        this.supervisor = this.opts.makeSupervisor(stateDb.getSettings().syncDir, this.storageRoot());
        await this.supervisor.start();
    }
}
