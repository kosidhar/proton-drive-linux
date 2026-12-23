import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { type Device, DeviceType, type DriveEvent, DriveEventType, NodeType } from '@protontech/drive-sdk';

import { BACKUP_FOLDERS, BackupFolders, BackupRefused } from '../src/daemon/backupFolders';
import { ProtonDriveSyncEngine } from '../src/sync/syncEngine';
import { SyncStateDatabase } from '../src/sync/syncStateDb';
import { uploadAtOnce } from './helpers/engineOptions';
import { makeMockDrive } from './helpers/mockDrive';
import { makeMockNode } from './helpers/mockNodes';

// The folders backed up under this computer (#514), with My files' engine beside them on one account
describe('backed-up folders', () => {
    let home: string;
    let stateDb: SyncStateDatabase;
    let drive: ReturnType<typeof makeMockDrive>;
    let devices: Device[];
    let deviceCount = 0;
    let backups: BackupFolders;
    let myFiles: ProtonDriveSyncEngine;
    let movingTo: string[]; // where the Proton Drive folder is moving
    let onFreshLook: ((uid: string) => void) | null;
    const listeners = new Set<(context: 'drive' | 'photos', event: DriveEvent) => Promise<void>>();

    const addDevice = (name: string, type = DeviceType.Linux): Device => {
        const n = (deviceCount += 1);
        const root = makeMockNode({ uid: `vol~device${n}`, parentUid: undefined, nameStr: name, type: NodeType.Folder });
        drive.nodes.set(root.uid, root);
        const device = { uid: `dev${n}`, type, name: { ok: true, value: name }, rootFolderUid: root.uid, creationTime: new Date(), shareId: 's' } as Device;
        devices.push(device);
        return device;
    };
    const until = async (done: () => boolean) => {
        for (let i = 0; i < 200 && !done(); i += 1) await Bun.sleep(5);
        expect(done()).toBe(true);
    };
    const open = (opts: { lookAgainMs?: number } = {}) => {
        backups = new BackupFolders({
            sdk: drive.sdk,
            freshNode: async (uid) => {
                onFreshLook?.(uid);
                return drive.nodes.get(uid) ?? null;
            },
            syncFolders: () => [stateDb.getSettings().syncDir, ...movingTo],
            eventsManager: drive.eventsManager,
            auth: { isLoggedIn: () => true },
            stateDb,
            dir: path.join(home, 'app', 'backups'),
            ownDirs: [path.join(home, 'app')],
            hostname: 'laptop',
            logger: drive.logger as never,
            myFiles: { knowsNode: (uid) => myFiles.knowsNode(uid) },
            engineOptions: uploadAtOnce,
            ...opts,
        });
        return backups;
    };
    const settled = async () => {
        for (const engine of [...backups.engines(), myFiles]) await engine.reconcileNow();
        for (let i = 0; i < 200 && backups.list().some((f) => f.state === 'syncing'); i += 1) await Bun.sleep(5);
    };
    const folder = async (name: string, files: Record<string, string> = {}) => {
        const dir = path.join(home, name);
        await mkdir(dir, { recursive: true });
        for (const [file, text] of Object.entries(files)) await writeFile(path.join(dir, file), text);
        return dir;
    };
    const under = (parentUid: string) => [...drive.nodes.values()].filter((n) => n.parentUid === parentUid && n.uid !== parentUid).map((n) => drive.nameOf(n)).sort();
    const cloudOf = (dir: string) => {
        const saved = JSON.parse(stateDb.getMeta(BACKUP_FOLDERS)!) as { folders: Array<{ path: string; rootUid: string }> };
        return saved.folders.find((f) => f.path === dir)!.rootUid;
    };

    beforeEach(async () => {
        home = realpathSync(await mkdtemp(path.join(tmpdir(), 'protondrive-backups-')));
        await mkdir(path.join(home, 'app'));
        await mkdir(path.join(home, 'ProtonDrive'));
        stateDb = new SyncStateDatabase(path.join(home, 'app', 'state.sqlite'));
        stateDb.updateSettings({ syncDir: path.join(home, 'ProtonDrive'), notificationsEnabled: false });
        drive = makeMockDrive();
        devices = [];
        deviceCount = 0;
        movingTo = [];
        onFreshLook = null;
        listeners.clear();
        Object.assign(drive.eventsManager, {
            addEventListener: (cb: never) => {
                listeners.add(cb);
                return () => listeners.delete(cb);
            },
        });
        Object.assign(drive.sdk, {
            iterateDevices: async function* () { yield* devices; },
            createDevice: async (name: string, type: DeviceType) => addDevice(name, type),
            renameDevice: async (uid: string, name: string) => {
                const device = devices.find((d) => d.uid === uid)!;
                device.name = { ok: true, value: name };
                return device;
            },
        });
        myFiles = new ProtonDriveSyncEngine(drive.sdk, drive.eventsManager, { isLoggedIn: () => true }, stateDb, drive.logger as never, {
            ...uploadAtOnce,
            otherEngines: () => backups.engines(),
        });
        open();
    });

    afterEach(async () => {
        await backups.close(1000);
        await myFiles.stop();
        stateDb.close();
        await rm(home, { recursive: true, force: true });
    });

    test('adding a folder makes this computer, and a folder of its name in it, synced both ways apart from My files', async () => {
        const docs = await folder('Documents', { 'a.txt': 'a' });
        expect(await backups.add(docs)).toMatchObject({ path: docs, name: 'Documents' });
        await settled();
        expect(devices.map((d) => [d.name, d.type])).toEqual([[{ ok: true, value: 'laptop' }, DeviceType.Linux]]);
        expect(under('vol~device1')).toEqual(['Documents']);
        expect(under(cloudOf(docs))).toEqual(['a.txt']);
        expect(under(drive.root.uid)).toEqual([]);
        const added = makeMockNode({ uid: 'vol~web', parentUid: cloudOf(docs), nameStr: 'web.txt', type: NodeType.File, content: 'web' });
        drive.nodes.set(added.uid, added);
        await settled();
        expect(await readFile(path.join(docs, 'web.txt'), 'utf8')).toBe('web');
        expect(readdirSync(path.join(home, 'ProtonDrive'))).toEqual([]);
        expect(backups.list()).toMatchObject([{ state: 'idle', lastError: null, items: 2 }]);
        // The next one goes under the same computer
        await backups.add(await folder('Pictures'));
        expect(devices).toHaveLength(1);
        expect(under('vol~device1')).toEqual(['Documents', 'Pictures']);
    });

    test('goes on after a restart, and a delete made meanwhile reaches the cloud', async () => {
        const docs = await folder('Documents', { 'a.txt': 'a', 'b.txt': 'b' });
        await backups.add(docs);
        await settled();
        await backups.close(1000);
        await rm(path.join(docs, 'a.txt'));
        await open().start();
        await settled();
        expect(under(cloudOf(docs))).toEqual(['b.txt']);
    });

    test('removing a folder leaves it and its cloud folder alone, and adding it again merges with that one', async () => {
        const docs = await folder('Documents', { 'a.txt': 'a' });
        await backups.add(docs);
        await settled();
        const cloud = cloudOf(docs);
        await backups.remove(docs);
        expect(backups.list()).toEqual([]);
        expect(readdirSync(path.join(home, 'app', 'backups'))).toEqual([]);
        expect(existsSync(path.join(docs, 'a.txt'))).toBe(true);
        expect(under(cloud)).toEqual(['a.txt']);
        expect(drive.calls.trashed).toEqual([]);
        // Changes from then on stay where they are
        await rm(path.join(docs, 'a.txt'));
        await writeFile(path.join(docs, 'b.txt'), 'b');
        await Bun.sleep(600);
        expect(under(cloud)).toEqual(['a.txt']);
        await backups.add(docs);
        await settled();
        expect(cloudOf(docs)).toBe(cloud);
        expect(under(cloud)).toEqual(['a.txt', 'b.txt']);
        expect(existsSync(path.join(docs, 'a.txt'))).toBe(true);
        expect(drive.calls.trashed).toEqual([]);
    });

    test('another folder of the same name never mixes with one backed up now or before', async () => {
        const first = await folder('Documents', { 'a.txt': 'a' });
        await backups.add(first);
        const second = await folder('work/Documents', { 'b.txt': 'b' });
        await backups.add(second);
        await settled();
        expect(under('vol~device1')).toEqual(['Documents', 'Documents (2)']);
        await backups.remove(first);
        const third = await folder('old/Documents', { 'c.txt': 'c' });
        await backups.add(third);
        await settled();
        expect(under('vol~device1')).toEqual(['Documents', 'Documents (2)', 'Documents (3)']);
        expect(under(cloudOf(third))).toEqual(['c.txt']);
        expect(readdirSync(third)).toEqual(['c.txt']);
    });

    test("another computer's name is left to it, and an empty one of ours is used", async () => {
        const other = addDevice('laptop');
        drive.nodes.set('vol~x', makeMockNode({ uid: 'vol~x', parentUid: other.rootFolderUid, nameStr: 'Documents', type: NodeType.Folder }));
        addDevice('laptop', DeviceType.Windows);
        await backups.add(await folder('Documents'));
        expect(devices.map((d) => (d.name.ok ? d.name.value : ''))).toEqual(['laptop', 'laptop', 'laptop (2)']);
        await backups.remove(path.join(home, 'Documents'));
        stateDb.deleteMeta(BACKUP_FOLDERS);
        devices = [];
        const spare = addDevice('laptop');
        open();
        await backups.add(path.join(home, 'Documents'));
        expect(devices).toHaveLength(1);
        expect(under(spare.rootFolderUid)).toContain('Documents');
    });

    test('its cloud folder trashed, moved or gone holds only that folder', async () => {
        const docs = await folder('Documents', { 'a.txt': 'a' });
        const pics = await folder('Pictures', { 'p.jpg': 'p' });
        await backups.add(docs);
        await backups.add(pics);
        await settled();
        const cloud = drive.nodes.get(cloudOf(docs))!;
        for (const [change, says] of [
            [{ trashTime: new Date() }, 'was deleted'],
            [{ parentUid: drive.root.uid, trashTime: undefined }, 'moved elsewhere'],
        ] as const) {
            drive.nodes.set(cloud.uid, { ...cloud, ...change });
            await settled();
            expect(backups.list()).toMatchObject([{ state: 'error', lastError: expect.stringContaining(says) }, { state: 'idle' }]);
        }
        expect(await readFile(path.join(docs, 'a.txt'), 'utf8')).toBe('a');
        drive.nodes.set(cloud.uid, cloud);
        await settled();
        expect(backups.list()).toMatchObject([{ state: 'idle' }, { state: 'idle' }]);
    });

    test('the local folder missing holds only that folder', async () => {
        const docs = await folder('Documents', { 'a.txt': 'a' });
        await backups.add(docs);
        await settled();
        await rename(docs, `${docs}-away`);
        await settled();
        expect(backups.list()).toMatchObject([{ state: 'error', lastError: expect.stringContaining('is missing') }]);
        expect(drive.calls.trashed).toEqual([]);
        expect(myFiles.getStatus().state).toBe('idle');
        // And it can be removed as it is
        await backups.remove(docs);
        expect(drive.calls.trashed).toEqual([]);
    });

    test('another account signed in to holds every folder, with nothing deleted', async () => {
        const docs = await folder('Documents', { 'a.txt': 'a' });
        await backups.add(docs);
        await settled();
        await backups.stop();
        const root = makeMockNode({ uid: 'vol2~root', nameStr: 'root', type: NodeType.Folder });
        Object.assign(drive.sdk, { getMyFilesRootFolder: async () => root });
        await backups.start();
        for (const engine of backups.engines()) await engine.reconcileNow();
        await settled(); // The pass asked for is only queued while the one of the start runs (#772)
        expect(backups.list()).toMatchObject([{ state: 'error', lastError: expect.stringContaining('another Proton account') }]);
        expect(existsSync(path.join(docs, 'a.txt'))).toBe(true);
        expect(drive.calls.trashed).toEqual([]);
    });

    test("a change in one folder's cloud copy makes no other engine sync", async () => {
        const docs = await folder('Documents', { 'a.txt': 'a' });
        const pics = await folder('Pictures', { 'p.jpg': 'p' });
        await backups.add(docs);
        await backups.add(pics);
        await myFiles.start();
        await settled();
        const passes: string[] = [];
        const engines = new Map([['docs', backups.engines()[0]!], ['pics', backups.engines()[1]!], ['mine', myFiles]]);
        for (const [name, engine] of engines) {
            const run = engine.reconcileNow.bind(engine);
            engine.reconcileNow = async () => { passes.push(name); await run(); };
        }
        const fire = async (nodeUid: string, parentNodeUid: string) => {
            passes.length = 0;
            const event = { type: DriveEventType.NodeUpdated, nodeUid, parentNodeUid, isTrashed: false, isShared: false, treeEventScopeId: 'scope-main', eventId: 'e' } as DriveEvent;
            for (const listener of listeners) await listener('drive', event);
            return passes.sort();
        };
        expect(await fire('vol~new', cloudOf(docs))).toEqual(['docs']);
        expect(await fire('vol~new', drive.root.uid)).toEqual(['mine']);
        expect(await fire('vol~new', 'vol~unknown')).toEqual(['docs', 'mine', 'pics']);
        const moved = [...drive.nodes.values()].find((n) => drive.nameOf(n) === 'p.jpg')!;
        expect(await fire(moved.uid, cloudOf(docs))).toEqual(['docs', 'pics']);
    });

    // Runs `once` as the next add makes its cloud folder
    const whileAdding = (once: () => unknown) => {
        const sdk = drive.sdk as unknown as { createFolder: (...args: unknown[]) => Promise<unknown> };
        const create = sdk.createFolder;
        sdk.createFolder = async (...args) => {
            sdk.createFolder = create;
            await once();
            return create(...args);
        };
    };

    test('signed out, or stopped, while a folder is being added: nothing is added, and trying again works', async () => {
        const docs = await folder('Documents', { 'a.txt': 'a' });
        whileAdding(() => backups.stop());
        await expect(backups.add(docs)).rejects.toThrow(BackupRefused);
        expect(backups.list()).toEqual([]);
        expect(backups.engines()).toEqual([]);
        await expect(backups.add(docs)).rejects.toThrow('try again'); // Still signing in or out
        await backups.start();
        await backups.add(docs);
        await settled();
        expect(devices).toHaveLength(1);
        expect(under('vol~device1')).toEqual(['Documents']);
    });

    test('another account signed in to while a folder is being added: nothing of the two is mixed', async () => {
        whileAdding(() => {
            const other = makeMockNode({ uid: 'vol~other-root', parentUid: undefined, nameStr: 'root', type: NodeType.Folder });
            (drive.sdk as unknown as Record<string, unknown>).getMyFilesRootFolder = async () => other;
        });
        await expect(backups.add(await folder('Documents'))).rejects.toThrow(BackupRefused);
        expect(backups.list()).toEqual([]);
        expect(JSON.parse(stateDb.getMeta(BACKUP_FOLDERS)!)).toEqual({
            devices: [{ uid: 'dev1', rootFolderUid: 'vol~device1', accountRoot: drive.root.uid, name: 'laptop' }], // of the first account
            folders: [],
            past: [],
        });
    });

    test('another account signed in to while its computer is looked up: nothing is saved', async () => {
        const sdk = drive.sdk as unknown as Record<string, unknown>;
        const create = sdk.createDevice as (name: string, type: DeviceType) => Promise<Device>;
        sdk.createDevice = async (name: string, type: DeviceType) => {
            sdk.getMyFilesRootFolder = async () => makeMockNode({ uid: 'vol~other-root', parentUid: undefined, nameStr: 'root', type: NodeType.Folder });
            return create(name, type);
        };
        await expect(backups.add(await folder('Documents'))).rejects.toThrow(BackupRefused);
        expect(stateDb.getMeta(BACKUP_FOLDERS)).toBeNull();
    });

    test('while signing in, until that is over, no folder is added: the session can change to another account any moment', async () => {
        const docs = await folder('Documents', { 'a.txt': 'a' });
        let signedIn!: () => void;
        whileAdding(() => backups.signingIn(new Promise<void>((resolve) => (signedIn = resolve))));
        await expect(backups.add(docs)).rejects.toThrow(BackupRefused);
        await expect(backups.add(docs)).rejects.toThrow('try again');
        expect(backups.list()).toEqual([]);
        signedIn();
        await Bun.sleep(1);
        await backups.add(docs);
        expect(backups.paths()).toEqual([docs]);
    });

    test("a root that is not this session's, as the SDK keeps the first account's, is not backed up to", async () => {
        const docs = await folder('Documents');
        const root = drive.nodes.get(drive.root.uid)!;
        drive.nodes.delete(drive.root.uid); // Proton Drive has no such folder for the account signed in to now
        await expect(backups.add(docs)).rejects.toThrow('restart');
        expect(devices).toEqual([]);
        drive.nodes.set(root.uid, root);
        await backups.add(docs);
    });

    test('signed out, a folder can still be removed from backup', async () => {
        const docs = await folder('Documents', { 'a.txt': 'a' });
        await backups.add(docs);
        await settled();
        await backups.stop();
        await backups.remove(docs);
        expect(backups.list()).toEqual([]);
        expect(readdirSync(path.join(home, 'app', 'backups'))).toEqual([]);
        expect(existsSync(path.join(docs, 'a.txt'))).toBe(true);
        expect(drive.calls.trashed).toEqual([]);
    });

    test('quitting waits for a folder being added or removed, and takes no other', async () => {
        const docs = await folder('Documents', { 'a.txt': 'a' });
        await backups.add(docs);
        await settled();
        let closing: Promise<void> | null = null;
        whileAdding(() => void (closing = backups.close(2000)));
        await expect(backups.add(await folder('Pictures'))).rejects.toThrow(BackupRefused);
        await closing;
        expect(backups.engines()).toEqual([]);
        await expect(backups.remove(docs)).rejects.toThrow(BackupRefused);
        expect(readdirSync(path.join(home, 'app', 'backups')).filter((f) => f.endsWith('.sqlite'))).toHaveLength(1);
        open();
        expect(backups.paths()).toEqual([docs]);
        await backups.start();
        await backups.remove(docs);
        expect(readdirSync(path.join(home, 'app', 'backups'))).toEqual([]);
    });

    test('quitting while a folder is being removed waits for that, and nothing of it is left', async () => {
        const docs = await folder('Documents', { 'a.txt': 'a' });
        await backups.add(docs);
        await settled();
        const [engine] = backups.engines();
        const hold = engine!.holdForMove.bind(engine);
        engine!.holdForMove = async (opts) => {
            engine!.holdForMove = hold;
            await Bun.sleep(80); // Still syncing
            await hold(opts);
        };
        let removed = false;
        const removing = backups.remove(docs).then(() => (removed = true));
        await Bun.sleep(10);
        await backups.close(2000);
        expect(removed).toBe(true);
        await removing;
        expect(readdirSync(path.join(home, 'app', 'backups'))).toEqual([]);
        expect(open().list()).toEqual([]);
    });

    test('never overlaps a folder the Proton Drive folder is moving to, nor the other way round', async () => {
        const docs = await folder('Documents');
        movingTo = [path.join(docs, 'Drive')];
        await expect(backups.add(docs)).rejects.toThrow(BackupRefused);
        movingTo = [];
        let taken: string[] = [];
        whileAdding(() => void (taken = backups.paths()));
        await backups.add(docs);
        expect(taken).toEqual([docs]); // What a move started meanwhile is refused for
        expect(backups.paths()).toEqual([docs]);
    });

    test('a cloud folder renamed since it was listed is not taken for the one of the old name', async () => {
        const device = addDevice('laptop');
        const listed = makeMockNode({ uid: 'vol~tax', parentUid: device.rootFolderUid, nameStr: 'Documents', type: NodeType.Folder });
        await backups.add(await folder('Pictures')); // Uses the empty computer
        drive.nodes.set(listed.uid, listed);
        onFreshLook = (uid) => {
            if (uid === listed.uid) drive.nodes.set(uid, makeMockNode({ uid, parentUid: device.rootFolderUid, nameStr: 'Taxes', type: NodeType.Folder }));
        };
        const docs = await folder('Documents', { 'a.txt': 'a' });
        await backups.add(docs);
        await settled();
        expect(cloudOf(docs)).not.toBe(listed.uid);
        expect(under(listed.uid)).toEqual([]);
        expect(under(device.rootFolderUid)).toEqual(['Documents', 'Pictures', 'Taxes']);
    });

    test('each account keeps its own computer when signing in to one, then the other, and back', async () => {
        await backups.add(await folder('Documents'));
        const [mine, sdk] = [devices, drive.sdk as unknown as Record<string, unknown>];
        const myRoot = sdk.getMyFilesRootFolder;
        const other = makeMockNode({ uid: 'vol~other-root', parentUid: undefined, nameStr: 'root', type: NodeType.Folder });
        drive.nodes.set(other.uid, other);
        sdk.getMyFilesRootFolder = async () => other;
        devices = [];
        await backups.add(await folder('Work'));
        expect(devices).toHaveLength(1);
        devices = mine;
        sdk.getMyFilesRootFolder = myRoot;
        await backups.add(await folder('Pictures'));
        expect(devices).toHaveLength(1);
        expect(under('vol~device1')).toEqual(['Documents', 'Pictures']);
    });

    test('files missing from one folder are asked about for that folder only', async () => {
        const docs = await folder('Documents', { 'a.txt': 'a', 'b.txt': 'b' });
        const music = await folder('Music', { 'b.txt': 'song' });
        await backups.add(docs);
        await backups.add(music);
        await settled();
        await rename(docs, `${docs}-away`);
        await settled();
        await folder('Documents', { 'a.txt': 'a' });
        await settled();
        await settled();
        const missing = backups.list().find((f) => f.path === docs)!.filesMissing!;
        expect(missing.names).toEqual(['b.txt']);
        expect(backups.list().find((f) => f.path === music)).toMatchObject({ filesMissing: null, state: 'idle' });
        const shown = { root: missing.root, names: missing.names };
        await expect(backups.resolveFilesMissing(music, 'delete-in-cloud', shown)).rejects.toThrow('Nothing is missing');
        await expect(backups.resolveFilesMissing(path.join(home, 'Other'), 'delete-in-cloud', shown)).rejects.toThrow(BackupRefused);
        await backups.resolveFilesMissing(docs, 'download-again', shown);
        await settled();
        await settled();
        expect(await readFile(path.join(docs, 'b.txt'), 'utf8')).toBe('b');
        expect(await readFile(path.join(music, 'b.txt'), 'utf8')).toBe('song');
        expect(drive.calls.trashed).toEqual([]);
    });

    test("this computer's name is known, looked up again at each start, and can be changed", async () => {
        expect(backups.computer()).toBeNull();
        await expect(backups.renameComputer('Desk')).rejects.toThrow(BackupRefused); // None yet
        await backups.add(await folder('Documents'));
        expect(backups.computer()).toBe('laptop');
        addDevice('Old PC', DeviceType.Windows);
        for (const bad of ['', '  ', 'a/b', 'Old PC']) {
            await expect(backups.renameComputer(bad)).rejects.toThrow(BackupRefused);
        }
        await backups.renameComputer(' Desk ');
        expect(backups.computer()).toBe('Desk');
        expect(devices.map((d) => d.name.ok && d.name.value)).toEqual(['Desk', 'Old PC']);
        await backups.renameComputer('Desk'); // Its own name is no other computer's
        await backups.close(1000);
        devices[0]!.name = { ok: true, value: 'Renamed on the web' };
        open();
        expect(backups.computer()).toBe('Desk'); // Until it is looked up
        await backups.start();
        for (let i = 0; i < 100 && backups.computer() === 'Desk'; i += 1) await Bun.sleep(5);
        expect(backups.computer()).toBe('Renamed on the web');
    });

    test("another account's computer is neither shown nor renamed", async () => {
        await backups.add(await folder('Documents'));
        const mine = devices[0]!;
        devices = [];
        await backups.start(); // Signed in to another account now, which has no such computer
        for (let i = 0; i < 100 && backups.computer() !== null; i += 1) await Bun.sleep(5);
        expect(backups.computer()).toBeNull();
        await expect(backups.renameComputer('Desk')).rejects.toThrow(BackupRefused);
        expect(mine.name).toEqual({ ok: true, value: 'laptop' });
    });

    // As the next listing of the computers begins
    const asComputersAreListed = (once: () => unknown) => {
        const sdk = drive.sdk as unknown as { iterateDevices: () => AsyncGenerator };
        const listing = sdk.iterateDevices;
        sdk.iterateDevices = async function* () {
            sdk.iterateDevices = listing;
            await once();
            yield* listing();
        };
    };

    test('signing in to another account while this computer is renamed renames neither', async () => {
        await backups.add(await folder('Documents'));
        const first = devices[0]!;
        const second = addDevice('work');
        const saved = JSON.parse(stateDb.getMeta(BACKUP_FOLDERS)!);
        await backups.close(1000);
        stateDb.setMeta(BACKUP_FOLDERS, JSON.stringify({ ...saved, devices: [...saved.devices, { uid: second.uid, rootFolderUid: second.rootFolderUid, accountRoot: 'vol~other', name: 'work' }] }));
        open();
        devices = [first];
        await backups.start();
        await until(() => backups.computer() === 'laptop');
        let signedIn!: () => void;
        asComputersAreListed(() => {
            backups.signingIn(new Promise<void>((resolve) => (signedIn = resolve)));
            devices = [second]; // The session is the other account's already
        });
        await expect(backups.renameComputer('Desk')).rejects.toThrow(BackupRefused);
        expect([first, second].map((d) => d.name.ok && d.name.value)).toEqual(['laptop', 'work']);
        await backups.stop();
        expect(backups.computer()).toBeNull(); // Never the first one's name while it isn't known whose session it is
        signedIn();
        await backups.start();
        await until(() => backups.computer() === 'work');
    });

    test('a rename that ends once another account is signed in to leaves its computer shown', async () => {
        await backups.add(await folder('Documents'));
        const first = devices[0]!;
        const second = addDevice('work');
        const saved = JSON.parse(stateDb.getMeta(BACKUP_FOLDERS)!);
        await backups.close(1000);
        stateDb.setMeta(BACKUP_FOLDERS, JSON.stringify({ ...saved, devices: [...saved.devices, { uid: second.uid, rootFolderUid: second.rootFolderUid, accountRoot: 'vol~other', name: 'work' }] }));
        open();
        devices = [first];
        await backups.start();
        await until(() => backups.computer() === 'laptop');
        const sdk = drive.sdk as unknown as { renameDevice: (...args: unknown[]) => Promise<unknown> };
        const renaming = sdk.renameDevice;
        sdk.renameDevice = async (...args) => {
            const renamed = await renaming(...args);
            await backups.stop();
            devices = [second];
            await backups.start();
            await until(() => backups.computer() === 'work');
            return renamed;
        };
        await backups.renameComputer('Desk');
        expect(backups.computer()).toBe('work');
    });

    test("a computer added while its name is looked up stays this computer, and a lookup that failed is tried again", async () => {
        await backups.add(await folder('Documents'));
        const saved = JSON.parse(stateDb.getMeta(BACKUP_FOLDERS)!);
        await backups.close(1000);
        // Another account now, which has no computer of ours yet
        devices = [];
        stateDb.setMeta(BACKUP_FOLDERS, JSON.stringify({ devices: [{ ...saved.devices[0], accountRoot: 'vol~other' }], folders: [], past: [] }));
        open();
        let go!: () => void;
        const listed = new Promise<void>((resolve) => (go = resolve));
        const sdk = drive.sdk as unknown as { iterateDevices: () => AsyncGenerator };
        const listing = sdk.iterateDevices;
        sdk.iterateDevices = async function* () {
            sdk.iterateDevices = listing;
            await listed; // The lookup's answer comes last
        };
        await backups.start();
        await backups.add(await folder('Music'));
        go();
        await Bun.sleep(10);
        expect(backups.computer()).toBe('laptop');

        await backups.close(1000);
        const both = JSON.parse(stateDb.getMeta(BACKUP_FOLDERS)!);
        expect(both.devices).toHaveLength(2);
        open({ lookAgainMs: 20 });
        sdk.iterateDevices = async function* () {
            sdk.iterateDevices = listing;
            throw new Error('offline');
        };
        await backups.start();
        await Bun.sleep(5);
        expect(backups.computer()).toBeNull();
        await until(() => backups.computer() === 'laptop'); // Asked for by the status, as it is polled
    });

    test('tells the file managers which folders run, and when one is added or removed', async () => {
        let told = 0;
        const unfollow = backups.onChange(() => (told += 1));
        const docs = await folder('Documents');
        await backups.add(docs);
        expect([told, backups.folders().map((r) => r.path)]).toEqual([1, [docs]]);
        expect(backups.folders()[0]!.engine).toBe(backups.engines()[0]!);
        await backups.remove(docs);
        expect([told, backups.folders()]).toEqual([2, []]);
        unfollow();
        await backups.add(docs);
        expect(told).toBe(2);
    });

    test('pauses with the app', async () => {
        const docs = await folder('Documents', { 'a.txt': 'a' });
        await backups.add(docs);
        await settled();
        stateDb.updateSettings({ paused: true });
        await writeFile(path.join(docs, 'b.txt'), 'b');
        backups.sync();
        await settled();
        expect(backups.list()).toMatchObject([{ state: 'paused' }]);
        expect(under(cloudOf(docs))).toEqual(['a.txt']);
    });

    test('refuses what is not backed up, twice the same, and unreadable records hold only their folder', async () => {
        const docs = await folder('Documents', { 'a.txt': 'a' });
        await expect(backups.remove(docs)).rejects.toThrow("isn't backed up");
        await backups.add(docs);
        await expect(backups.add(docs)).rejects.toThrow('already backed up');
        await expect(backups.add(home)).rejects.toThrow('inside one another');
        await settled();
        await backups.close(1000);
        const [records] = readdirSync(path.join(home, 'app', 'backups')).filter((f) => f.endsWith('.sqlite'));
        await writeFile(path.join(home, 'app', 'backups', records!), 'not a database, but long enough to be told so'.repeat(50));
        await open().start();
        expect(backups.list()).toMatchObject([{ state: 'error', lastError: expect.stringContaining("can't be opened") }]);
        await backups.remove(docs);
        expect(existsSync(path.join(docs, 'a.txt'))).toBe(true);
    });
});
