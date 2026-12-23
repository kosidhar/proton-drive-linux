import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { ConnectionError, type DriveEvent, DriveEventType } from '@protontech/drive-sdk';

import { PIN_ROOT_ON_FIRST_SYNC } from '../src/sync/availabilityMigration';
import { ACCOUNT_ROOT, BackupRootGone, ProtonDriveSyncEngine } from '../src/sync/syncEngine';
import { SyncStateDatabase } from '../src/sync/syncStateDb';
import { fileWatchersReady } from './helpers/fileWatchers';
import { uploadAtOnce } from './helpers/engineOptions';
import { makeMockDrive } from './helpers/mockDrive';

beforeAll(() => fileWatchersReady(), 65_000);

// The sync engine on a backed-up folder (#514): the mock's root is the folder's cloud folder
describe('the sync engine on a backed-up folder', () => {
    let tempDir: string;
    let docs: string;
    let app: SyncStateDatabase;
    let records: SyncStateDatabase;
    let drive: ReturnType<typeof makeMockDrive>;
    let engine: ProtonDriveSyncEngine;
    let cloud: Error | null; // Why the cloud folder can't be synced with
    let local: string | null; // Why the local one can't be

    beforeEach(async () => {
        tempDir = await mkdtemp(path.join(tmpdir(), 'protondrive-backup-'));
        docs = path.join(tempDir, 'Documents');
        await mkdir(docs);
        app = new SyncStateDatabase(path.join(tempDir, 'app.sqlite'));
        app.updateSettings({ syncDir: path.join(tempDir, 'ProtonDrive'), notificationsEnabled: false, conflictStrategy: 'prompt' });
        records = new SyncStateDatabase(path.join(tempDir, 'docs.sqlite'), { settingsOf: app });
        records.setMeta('syncDir', docs);
        records.setMeta(PIN_ROOT_ON_FIRST_SYNC, '1');
        drive = makeMockDrive();
        (drive.sdk as unknown as Record<string, unknown>).getMyFilesRootFolder = async () => {
            throw new Error('My files is not what this engine syncs');
        };
        cloud = null;
        local = null;
        engine = new ProtonDriveSyncEngine(drive.sdk, drive.eventsManager, { isLoggedIn: () => true }, records, drive.logger as never, {
            ...uploadAtOnce,
            backup: {
                cloudRoot: async () => {
                    if (cloud) throw cloud;
                    return drive.root;
                },
                localProblem: () => local ?? (existsSync(docs) ? null : `${docs} is missing`),
            },
        });
    });

    // Until no pass runs, nor one queued behind it: the status can say more than 'syncing' while one ends
    const quiet = async () => {
        const passes = engine as unknown as { reconcileRunning: boolean };
        for (let i = 0; i < 1000 && passes.reconcileRunning; i += 1) await Bun.sleep(5);
    };
    // The pass a choice starts by itself is over, and one more after it
    const passed = async () => {
        await quiet();
        await engine.reconcileNow();
        await quiet();
    };

    afterEach(async () => {
        await engine.stop();
        await quiet();
        records.close();
        app.close();
        await rm(tempDir, { recursive: true, force: true });
    });

    const deleted = (uid: string): DriveEvent =>
        ({ type: DriveEventType.NodeDeleted, nodeUid: uid, treeEventScopeId: 'scope-main', eventId: 'e' }) as DriveEvent;
    const gone = new BackupRootGone('Its cloud folder was deleted');

    test('takes the settings of the app, but its own folder, and keeps both versions of a conflict', () => {
        app.updateSettings({ ignorePatterns: ['*.iso'], paused: true });
        expect(records.getSettings()).toMatchObject({ syncDir: docs, conflictStrategy: 'keep-both', ignorePatterns: ['*.iso'], paused: true });
        expect(() => records.updateSettings({ paused: false })).toThrow('are the app');
        expect(app.getSettings()).toMatchObject({ syncDir: path.join(tempDir, 'ProtonDrive'), conflictStrategy: 'prompt', paused: true });
    });

    test('syncs both ways with its cloud folder, not with My files', async () => {
        await writeFile(path.join(docs, 'mine.txt'), 'mine');
        drive.add('Taxes/2026.txt', 'cloud');
        await engine.start();
        expect(drive.calls.uploads).toEqual(['mine.txt']);
        expect(await readFile(path.join(docs, 'Taxes', '2026.txt'), 'utf8')).toBe('cloud');
        // A delete on either side reaches the other
        await rm(path.join(docs, 'mine.txt'));
        await engine.reconcileNow();
        expect(drive.calls.trashed).toHaveLength(1);
        drive.nodes.delete(drive.uid('Taxes/2026.txt'));
        await drive.fire(deleted(drive.uid('Taxes/2026.txt')));
        expect(existsSync(path.join(docs, 'Taxes', '2026.txt'))).toBe(false);
        expect(existsSync(path.join(tempDir, 'ProtonDrive'))).toBe(false);
    });

    test('merges with what its cloud folder has already: nothing trashed, both versions of a file that differs kept', async () => {
        await writeFile(path.join(docs, 'same.txt'), 'same');
        await writeFile(path.join(docs, 'differs.txt'), 'here');
        await writeFile(path.join(docs, 'only-here.txt'), 'x');
        drive.add('same.txt', 'same');
        drive.add('differs.txt', 'there');
        drive.add('only-there.txt', 'y');
        await engine.reconcileNow();
        await engine.reconcileNow();
        expect(drive.calls.trashed).toEqual([]);
        const names = await readdir(docs);
        expect(names).toEqual(expect.arrayContaining(['same.txt', 'differs.txt', 'only-here.txt', 'only-there.txt']));
        const texts = await Promise.all(names.map((name) => readFile(path.join(docs, name), 'utf8')));
        expect(texts).toEqual(expect.arrayContaining(['here', 'there']));
        const inCloud = [...drive.nodes.values()].map((node) => node.content);
        expect(inCloud).toEqual(expect.arrayContaining(['here', 'there', 'x', 'y']));
    });

    test('its folder missing holds it: nothing trashed, the folder not made anew, and synced again once back', async () => {
        await writeFile(path.join(docs, 'a.txt'), 'a');
        await engine.start();
        await rename(docs, `${docs}-away`);
        await engine.reconcileNow();
        expect(engine.getStatus()).toMatchObject({ state: 'error', lastError: `${docs} is missing` });
        expect(existsSync(docs)).toBe(false);
        await engine.stop();
        await engine.start();
        expect(existsSync(docs)).toBe(false);
        expect(drive.calls.trashed).toEqual([]);
        await rename(`${docs}-away`, docs);
        await writeFile(path.join(docs, 'b.txt'), 'b');
        await engine.reconcileNow();
        expect(engine.getStatus()).toMatchObject({ state: 'idle', lastError: null, filesMissing: null });
        expect(drive.calls.uploads).toEqual(['a.txt', 'b.txt']);
    });

    test('its folder missing before anything of it synced is not made anew either', async () => {
        drive.add('there.txt', 'cloud');
        await rm(docs, { recursive: true });
        await engine.start();
        expect(existsSync(docs)).toBe(false);
        expect(drive.calls.downloads).toEqual([]);
    });

    test('back with only some of its files, what is missing is held, not trashed', async () => {
        await writeFile(path.join(docs, 'a.txt'), 'a');
        await writeFile(path.join(docs, 'b.txt'), 'b');
        await engine.start();
        await rename(docs, `${docs}-away`);
        await engine.reconcileNow();
        await mkdir(docs);
        await writeFile(path.join(docs, 'a.txt'), 'a');
        await engine.reconcileNow();
        await engine.reconcileNow();
        expect(drive.calls.trashed).toEqual([]);
        expect(engine.getStatus().filesMissing?.names).toEqual(['b.txt']);
    });

    // Synced, then back with only a.txt: b.txt and Sub are held as missing
    const partlyBack = async () => {
        await mkdir(path.join(docs, 'Sub'));
        for (const name of ['a.txt', 'b.txt', 'Sub/c.txt']) await writeFile(path.join(docs, name), name);
        await engine.start();
        await rename(docs, `${docs}-away`);
        await engine.reconcileNow();
        await mkdir(docs);
        await writeFile(path.join(docs, 'a.txt'), 'a.txt');
        await engine.reconcileNow();
        await engine.reconcileNow();
        const missing = engine.getStatus().filesMissing!;
        expect([...missing.names].sort()).toEqual(['Sub', 'b.txt']);
        return { root: missing.root, names: missing.names };
    };

    test('what is missing once back can be downloaded again, with nothing trashed', async () => {
        const missing = await partlyBack();
        await expect(engine.downloadFilesMissing({ ...missing, names: ['b.txt'] })).rejects.toThrow('nothing was changed');
        await engine.downloadFilesMissing(missing);
        await passed();
        expect(engine.getStatus()).toMatchObject({ state: 'idle', filesMissing: null });
        expect(await readFile(path.join(docs, 'b.txt'), 'utf8')).toBe('b.txt');
        expect(await readFile(path.join(docs, 'Sub/c.txt'), 'utf8')).toBe('Sub/c.txt');
        expect(drive.calls.trashed).toEqual([]);
    });

    test('what is missing once back goes to the cloud trash when it was deleted on purpose', async () => {
        const missing = await partlyBack();
        const uids = missing.names.map((name) => records.getItemByPath(name)!.nodeUid);
        await engine.confirmFilesMissingDeleted(missing);
        await passed();
        expect(drive.calls.trashed.flat().sort()).toEqual(uids.sort());
        expect(engine.getStatus()).toMatchObject({ state: 'idle', filesMissing: null });
    });

    test('deletes confirmed are not trashed once the cloud folder was moved elsewhere', async () => {
        const missing = await partlyBack();
        // As the pass that takes them looks up the first one, not told yet
        const sdk = drive.sdk as unknown as { iterateFolderChildren: (parent: { uid: string }) => AsyncGenerator };
        const listing = sdk.iterateFolderChildren;
        sdk.iterateFolderChildren = async function* (parent) {
            cloud = gone;
            yield* listing(parent);
        };
        await engine.confirmFilesMissingDeleted(missing);
        await passed();
        expect(drive.calls.trashed).toEqual([]);
        expect(records.getItemByPath('b.txt')).not.toBeNull();
        expect(engine.getStatus()).toMatchObject({ state: 'error', lastError: gone.message });
    });

    test('deletes confirmed that a pass did not get to by walking wait too, while the cloud folder is in the trash', async () => {
        const missing = await partlyBack();
        const walk = engine as unknown as { reconcileDirectoryIncremental?: () => Promise<void> };
        const there = new Map(drive.nodes);
        walk.reconcileDirectoryIncremental = async () => {
            cloud = gone; // Not told yet; what is in it is gone with it
            for (const uid of there.keys()) if (uid !== drive.root.uid) drive.nodes.delete(uid);
        };
        await engine.confirmFilesMissingDeleted(missing);
        await passed();
        expect(drive.calls.trashed).toEqual([]);
        expect(records.getItemByPath('b.txt')).not.toBeNull(); // Not taken for gone from Proton Drive
        delete walk.reconcileDirectoryIncremental;
        cloud = null; // Restored: what was confirmed goes now
        for (const [uid, node] of there) drive.nodes.set(uid, node);
        await passed();
        expect(drive.calls.trashed.flat()).toHaveLength(2);
        expect(records.getItemByPath('b.txt')).toBeNull();
    });

    test('while its disk is not connected, that is what it says, and no choice about files missing before is taken', async () => {
        const missing = await partlyBack();
        local = 'Its disk is not connected';
        expect(engine.getStatus()).toMatchObject({ state: 'error', lastError: local, filesMissing: null });
        await expect(engine.confirmFilesMissingDeleted(missing)).rejects.toThrow('not connected');
        await expect(engine.downloadFilesMissing(missing)).rejects.toThrow('not connected');
        local = null;
        await passed();
        expect([...engine.getStatus().filesMissing!.names].sort()).toEqual(['Sub', 'b.txt']); // Asked about again
        expect(drive.calls.trashed).toEqual([]);
        expect(records.getItemByPath('b.txt')).not.toBeNull();
    });

    // A folder deleted here stays in Proton Drive, and out of this computer, when it holds what never was here (a Doc)
    test('a folder kept in Proton Drive for a Doc in it syncs whole again once it is made anew here', async () => {
        await writeFile(path.join(docs, 'a.txt'), 'a');
        drive.add('Sub/Notes', '').mediaType = 'application/vnd.proton.doc';
        drive.add('Sub/x.txt', 'x');
        await engine.start();
        await passed();
        expect(await readFile(path.join(docs, 'Sub/x.txt'), 'utf8')).toBe('x');
        await rm(path.join(docs, 'Sub'), { recursive: true });
        await passed();
        expect(drive.calls.trashed).toEqual([[drive.uid('Sub/x.txt')]]); // Not Sub, nor the Doc in it
        await mkdir(path.join(docs, 'Sub'));
        await writeFile(path.join(docs, 'Sub/new.txt'), 'new');
        await passed();
        drive.add('Sub/theirs.txt', 'theirs');
        await passed();
        expect(await readFile(path.join(docs, 'Sub/theirs.txt'), 'utf8')).toBe('theirs');
        // Lost again, with everything else: it can be downloaded again
        await rename(docs, `${docs}-away`);
        await engine.reconcileNow();
        await mkdir(docs);
        await writeFile(path.join(docs, 'a.txt'), 'a');
        await passed();
        const { root, names } = engine.getStatus().filesMissing!;
        await engine.downloadFilesMissing({ root, names });
        await passed();
        expect(await readFile(path.join(docs, 'Sub/new.txt'), 'utf8')).toBe('new');
        expect(await readFile(path.join(docs, 'Sub/theirs.txt'), 'utf8')).toBe('theirs');
    });

    test('a folder deleted here stays deleted, whatever else comes to be at its old path', async () => {
        await writeFile(path.join(docs, 'a.txt'), 'a');
        for (const name of ['Sub', 'Link']) {
            drive.add(`${name}/Notes`, '').mediaType = 'application/vnd.proton.doc';
            drive.add(`${name}/x.txt`, 'x');
        }
        await engine.start();
        await passed();
        const uid = drive.uid('Sub');
        for (const name of ['Sub', 'Link']) await rm(path.join(docs, name), { recursive: true });
        await passed();
        expect(drive.calls.trashed).toHaveLength(2); // Both stay in Proton Drive, for the Docs in them

        // Renamed there before this computer hears of it, and another folder of its old name made here
        const node = drive.nodes.get(uid)!;
        node.name = { ok: true, value: 'Archive' };
        drive.add('Archive/later.txt', 'later');
        await mkdir(path.join(docs, 'Sub'));
        await writeFile(path.join(docs, 'Sub/new.txt'), 'new');
        // A link at the other's: never synced
        await mkdir(`${docs}-else`);
        await symlink(`${docs}-else`, path.join(docs, 'Link'));
        await passed();
        await rm(path.join(docs, 'Link'));
        await passed();
        await passed();
        expect((await readdir(docs)).sort()).toEqual(['Sub', 'a.txt']);
        expect(await readdir(path.join(docs, 'Sub'))).toEqual(['new.txt']);
        expect(drive.calls.trashed).toHaveLength(2);
    });

    test('a folder deleted here while a pass that saw it uploads something else stays deleted', async () => {
        await writeFile(path.join(docs, 'z.txt'), 'z');
        drive.add('Sub/Notes', '').mediaType = 'application/vnd.proton.doc';
        await engine.start();
        await passed();
        expect(existsSync(path.join(docs, 'Sub'))).toBe(true);
        const { policy, handleLocalFileChange } = engine as unknown as {
            policy: { isMarkedUnpinned(uid: string): boolean };
            handleLocalFileChange(relPath: string): Promise<void>;
        };
        await writeFile(path.join(docs, 'a.txt'), 'a');
        drive.duringUploadRead(async () => {
            await rm(path.join(docs, 'Sub'), { recursive: true });
            await handleLocalFileChange.call(engine, 'Sub'); // As the watcher does
            expect(policy.isMarkedUnpinned(drive.uid('Sub'))).toBe(true);
        });
        await engine.reconcileNow();
        await passed();
        expect(existsSync(path.join(docs, 'Sub'))).toBe(false);
        expect(policy.isMarkedUnpinned(drive.uid('Sub'))).toBe(true);
        expect(drive.calls.trashed).toEqual([]);
    });

    test('downloading files missing again brings back a folder made anew, not one the user deleted in it', async () => {
        await writeFile(path.join(docs, 'a.txt'), 'a');
        drive.add('Sub/c.txt', 'c');
        drive.add('Sub/Old/Notes', '').mediaType = 'application/vnd.proton.doc';
        drive.add('Sub/Old/o.txt', 'o');
        await engine.start();
        await passed();
        await rm(path.join(docs, 'Sub/Old'), { recursive: true }); // Stays in Proton Drive, for the Doc in it
        await passed();
        expect(drive.calls.trashed).toEqual([[drive.uid('Sub/Old/o.txt')]]);
        await rename(docs, `${docs}-away`);
        await engine.reconcileNow();
        await mkdir(docs);
        await writeFile(path.join(docs, 'a.txt'), 'a');
        await passed();
        // As when Sub itself was deleted once, and made anew while a pass ran: its mark is still there
        const { policy } = engine as unknown as { policy: { setPin(uid: string, pin: string, below: boolean): void } };
        policy.setPin(drive.uid('Sub'), 'unpinned', false);
        const { root, names } = engine.getStatus().filesMissing!;
        expect(names).toEqual(['Sub']);
        await engine.downloadFilesMissing({ root, names });
        await passed();
        await passed();
        expect(await readFile(path.join(docs, 'Sub/c.txt'), 'utf8')).toBe('c');
        expect(existsSync(path.join(docs, 'Sub/Old'))).toBe(false);
        expect(drive.calls.trashed).toHaveLength(1);
    });

    test('a disk not mounted, told while a pass runs, trashes nothing', async () => {
        await writeFile(path.join(docs, 'a.txt'), 'a');
        await writeFile(path.join(docs, 'b.txt'), 'b');
        await engine.start();
        const sdk = drive.sdk as unknown as { iterateFolderChildren: (parent: unknown) => AsyncGenerator };
        const listing = sdk.iterateFolderChildren;
        sdk.iterateFolderChildren = async function* (parent) {
            await rm(path.join(docs, 'a.txt'), { force: true });
            local = 'Its disk is not mounted';
            yield* listing(parent);
        };
        await engine.reconcileNow();
        expect(drive.calls.trashed).toEqual([]);
    });

    test('its cloud folder deleted in Proton Drive removes nothing here, however its deletes are told', async () => {
        await writeFile(path.join(docs, 'a.txt'), 'a');
        await mkdir(path.join(docs, 'Sub'));
        await writeFile(path.join(docs, 'Sub', 'b.txt'), 'b');
        await engine.start();
        // The deletes of what was in it are told first, while nothing here knows of the folder's own
        cloud = gone;
        const uids = [...drive.nodes.keys()].filter((uid) => uid !== drive.root.uid);
        for (const uid of uids) drive.nodes.delete(uid);
        for (const uid of uids) await drive.fire(deleted(uid));
        await engine.reconcileNow();
        expect(await readFile(path.join(docs, 'a.txt'), 'utf8')).toBe('a');
        expect(await readFile(path.join(docs, 'Sub', 'b.txt'), 'utf8')).toBe('b');
        expect(engine.getStatus()).toMatchObject({ state: 'error', lastError: gone.message });
        // Nor is a file saved meanwhile uploaded anywhere
        const uploads = drive.calls.uploads.length;
        await writeFile(path.join(docs, 'c.txt'), 'c');
        await engine.reconcileNow();
        expect(drive.calls.uploads).toHaveLength(uploads);
    });

    test('its cloud folder emptied by a listing of a folder just deleted removes nothing here', async () => {
        await writeFile(path.join(docs, 'a.txt'), 'a');
        await engine.start();
        const sdk = drive.sdk as unknown as { iterateFolderChildren: (parent: unknown) => AsyncGenerator };
        sdk.iterateFolderChildren = async function* () {
            cloud = gone; // deleted once the pass had looked at it
            drive.nodes.delete([...drive.nodes.keys()].find((uid) => uid !== drive.root.uid) ?? '');
        };
        await engine.reconcileNow();
        expect(existsSync(path.join(docs, 'a.txt'))).toBe(true);
    });

    test('a delete in the cloud that cannot be checked (offline) waits', async () => {
        await writeFile(path.join(docs, 'a.txt'), 'a');
        await engine.start();
        const uid = [...drive.nodes.keys()].find((u) => u !== drive.root.uid)!;
        drive.nodes.delete(uid);
        cloud = new ConnectionError('Network unreachable');
        await drive.fire(deleted(uid));
        expect(existsSync(path.join(docs, 'a.txt'))).toBe(true);
        cloud = null;
        await engine.reconcileNow();
        expect(existsSync(path.join(docs, 'a.txt'))).toBe(false);
    });

    test('its cloud folder restored from the trash syncs again', async () => {
        await writeFile(path.join(docs, 'a.txt'), 'a');
        await engine.start();
        cloud = gone;
        await engine.reconcileNow();
        await writeFile(path.join(docs, 'b.txt'), 'b');
        cloud = null;
        await engine.reconcileNow();
        expect(engine.getStatus()).toMatchObject({ state: 'idle', lastError: null });
        expect(drive.calls.uploads).toEqual(['a.txt', 'b.txt']);
        expect(drive.calls.trashed).toEqual([]);
    });

    const changed = (relPath: string) =>
        (engine as unknown as { handleLocalFileChange(relPath: string): Promise<void> }).handleLocalFileChange(relPath);
    const updated = (uid: string, more: Record<string, unknown> = {}): DriveEvent =>
        ({ type: DriveEventType.NodeUpdated, nodeUid: uid, treeEventScopeId: 'scope-main', eventId: 'e', ...more }) as DriveEvent;

    test('told that its cloud folder went to the trash, it uploads nothing into it until it is back', async () => {
        await writeFile(path.join(docs, 'mine.txt'), 'mine');
        await engine.start();
        cloud = gone;
        await drive.fire(updated(drive.root.uid, { isTrashed: true }));
        expect(engine.getStatus()).toMatchObject({ state: 'error', lastError: gone.message });
        await writeFile(path.join(docs, 'new.txt'), 'new');
        await changed('new.txt');
        expect(drive.calls.uploads).toEqual(['mine.txt']);
        cloud = null;
        await drive.fire(updated(drive.root.uid));
        expect(drive.calls.uploads).toEqual(['mine.txt', 'new.txt']);
        expect(engine.getStatus()).toMatchObject({ state: 'idle', lastError: null });
    });

    test('its cloud folder moved elsewhere, a file deleted here is not trashed there, even before that is told', async () => {
        await writeFile(path.join(docs, 'mine.txt'), 'mine');
        await writeFile(path.join(docs, 'stays.txt'), 'stays');
        await engine.start();
        records.holdCutShort({ relPath: 'mine.txt', nodeUid: null, size: 1, mtimeMs: 1, detectedAt: 1 });
        for (const problem of [gone, new Error('offline')]) {
            cloud = problem;
            await rm(path.join(docs, 'mine.txt'), { force: true });
            await changed('mine.txt');
            expect(drive.calls.trashed).toEqual([]);
            expect(records.getItemByPath('mine.txt')).not.toBeNull();
            expect(records.getCutShort('mine.txt')).not.toBeNull(); // Nor is anything kept about it dropped
        }
        cloud = null;
        await engine.reconcileNow();
        expect(drive.calls.trashed).toHaveLength(1); // Its folder where it was: a delete like any other
    });

    test('its cloud folder gone while a pass runs, the pass uploads nothing more', async () => {
        await engine.start();
        for (const name of ['a.txt', 'b.txt', 'c.txt']) await writeFile(path.join(docs, name), name);
        const sdk = drive.sdk as unknown as { iterateFolderChildren: (parent: unknown) => AsyncGenerator };
        const listing = sdk.iterateFolderChildren;
        sdk.iterateFolderChildren = async function* (parent) {
            sdk.iterateFolderChildren = listing;
            cloud = gone;
            void drive.fire(updated(drive.root.uid, { isTrashed: true }));
            await Bun.sleep(20);
            yield* listing(parent);
        };
        await engine.reconcileNow();
        expect(drive.calls.uploads).toEqual([]);
        expect(engine.getStatus()).toMatchObject({ state: 'error', lastError: gone.message });
        // Said once, not as a failure of each file
        expect(records.listActivity().filter((entry) => entry.action === 'error').map((entry) => entry.details)).toEqual([gone.message]);
    });

    // Runs `once` as the next pass lists the cloud folder Sub, once it has looked at the one backed up
    const asSubIsListed = (once: () => unknown) => {
        const sdk = drive.sdk as unknown as { iterateFolderChildren: (parent: { uid: string }) => AsyncGenerator };
        const listing = sdk.iterateFolderChildren;
        sdk.iterateFolderChildren = async function* (parent) {
            if (parent.uid !== drive.root.uid) {
                sdk.iterateFolderChildren = listing;
                await once();
            }
            yield* listing(parent);
        };
    };
    const withSub = async (opts: { watched?: boolean } = {}) => {
        await mkdir(path.join(docs, 'Sub'));
        for (const name of ['mine.txt', 'Sub/x.txt', 'Sub/y.txt']) await writeFile(path.join(docs, name), name);
        await engine.start();
        expect(drive.calls.uploads).toHaveLength(3);
        if (!opts.watched) await engine.stop(); // Its watcher too: only the pass finds what is deleted
    };

    for (const [what, gonePath] of [['a file', 'Sub/x.txt'], ['a folder', 'Sub']] as const) {
        test(`its cloud folder moved elsewhere while a pass runs, ${what} deleted here is not trashed there`, async () => {
            await withSub();
            await rm(path.join(docs, gonePath), { recursive: true });
            asSubIsListed(() => (cloud = gone)); // Not told yet
            await engine.reconcileNow();
            expect(drive.calls.trashed).toEqual([]);
            expect(records.getItemByPath(gonePath)).not.toBeNull();
            expect(engine.getStatus()).toMatchObject({ state: 'error', lastError: gone.message });
            cloud = null;
            await engine.reconcileNow();
            expect(drive.calls.trashed).toHaveLength(1);
            expect(engine.getStatus()).toMatchObject({ state: 'idle', lastError: null });
        });
    }

    test('found gone by a change here while a pass runs, it still waits when the pass is over', async () => {
        await withSub({ watched: true });
        const syncedAt = engine.getStatus().lastSyncAt;
        asSubIsListed(async () => {
            cloud = gone;
            await rm(path.join(docs, 'mine.txt'));
            await changed('mine.txt');
        });
        await Bun.sleep(5);
        await engine.reconcileNow();
        expect(engine.getStatus()).toMatchObject({ state: 'error', lastError: gone.message, lastSyncAt: syncedAt });
        expect(drive.calls.trashed).toEqual([]);
    });

    test("leaves to another engine only what is in that one's folder", async () => {
        records.setMeta(ACCOUNT_ROOT, drive.root.uid); // As when just added: nothing listed yet
        const mine = new ProtonDriveSyncEngine(drive.sdk, drive.eventsManager, { isLoggedIn: () => true }, records, drive.logger as never, {
            ...uploadAtOnce,
            otherEngines: () => [{ knowsNode: (uid) => uid === 'theirs' }],
            backup: { cloudRoot: async () => drive.root, localProblem: () => null },
        });
        let looked = 0;
        mine.reconcileNow = async () => void (looked += 1);
        const told = async (event: DriveEvent) => {
            looked = 0;
            await (mine as unknown as { handleRemoteDriveEvent(event: DriveEvent): Promise<void> }).handleRemoteDriveEvent(event);
            return looked;
        };
        expect(mine.knowsNode(drive.root.uid)).toBe(true);
        expect(await told(updated('new', { parentNodeUid: 'theirs' }))).toBe(0);
        expect(await told(updated('theirs', { parentNodeUid: 'unlisted' }))).toBe(1); // Moved out of it, maybe to here
        expect(await told(updated('theirs', { parentNodeUid: drive.root.uid }))).toBe(1);
        expect(await told(updated('new', { parentNodeUid: 'unlisted' }))).toBe(1);
        await mine.stop();
    });

    test('says once what holds it', async () => {
        await writeFile(path.join(docs, 'a.txt'), 'a');
        await engine.start();
        cloud = gone;
        await engine.reconcileNow();
        await engine.reconcileNow();
        expect(records.listActivity().filter((entry) => entry.details === gone.message)).toHaveLength(1);
    });

    test('leaves ending a timed pause to the app', async () => {
        app.updateSettings({ paused: true, pausedUntil: Date.now() - 1000 });
        await engine.start();
        expect(await engine.endPauseIfDue()).toBe(false);
        expect(app.getSettings().paused).toBe(true);
        expect(engine.getStatus().state).toBe('paused');
    });
});
