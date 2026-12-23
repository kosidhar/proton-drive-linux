import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { ensureNoSymlinkDir } from '../src/sync/localPath';
import { ProtonDriveSyncEngine } from '../src/sync/syncEngine';
import { SyncStateDatabase } from '../src/sync/syncStateDb';
import { uploadAtOnce } from './helpers/engineOptions';
import { makeMockDrive } from './helpers/mockDrive';

// A file that can't be looked at is not a file the user deleted: only one that is known to be gone, from a folder that is
// there, may take its cloud copy to the Proton Drive trash
describe('what cannot be read here is never taken for deleted', () => {
    let tempDir: string;
    let syncDir: string;
    let stateDb: SyncStateDatabase;

    beforeEach(async () => {
        tempDir = await mkdtemp(path.join(tmpdir(), 'protondrive-unreadable-'));
        syncDir = path.join(tempDir, 'ProtonDrive');
        await mkdir(path.join(syncDir, 'Docs', 'Deep'), { recursive: true });
        stateDb = new SyncStateDatabase(path.join(tempDir, 'state.sqlite'));
        stateDb.updateSettings({ syncDir, notificationsEnabled: false });
        await writeFile(path.join(syncDir, 'Docs', 'a.txt'), 'a');
        await writeFile(path.join(syncDir, 'Docs', 'Deep', 'b.txt'), 'b');
        await writeFile(path.join(syncDir, 'top.txt'), 'top');
    });

    afterEach(async () => {
        await chmod(path.join(syncDir, 'Docs'), 0o755).catch(() => {});
        stateDb.close();
        await rm(tempDir, { recursive: true, force: true });
    });

    const engineFor = (drive: ReturnType<typeof makeMockDrive>) =>
        new ProtonDriveSyncEngine(drive.sdk, drive.eventsManager, { isLoggedIn: () => true }, stateDb, drive.logger as never, uploadAtOnce);

    // As the watcher reports a change
    const changed = (engine: ProtonDriveSyncEngine, relPath: string) =>
        (engine as unknown as { handleLocalFileChange(relPath: string): Promise<void> }).handleLocalFileChange(relPath);

    test('a folder whose permissions were taken away keeps its cloud copy', async () => {
        const drive = makeMockDrive();
        const engine = engineFor(drive);
        await engine.reconcileNow();
        expect(drive.calls.uploads.sort()).toEqual(['Docs/Deep/b.txt', 'Docs/a.txt', 'top.txt']);
        await chmod(path.join(syncDir, 'Docs'), 0o000);
        await engine.reconcileNow();
        await expect(changed(engine, 'Docs/a.txt')).rejects.toThrow('EACCES');
        expect(drive.calls.trashed).toEqual([]);
        expect(stateDb.getItemByPath('Docs/a.txt')).not.toBeNull();
        // Readable again: a real delete still reaches the cloud
        await chmod(path.join(syncDir, 'Docs'), 0o755);
        await rm(path.join(syncDir, 'Docs', 'a.txt'));
        await changed(engine, 'Docs/a.txt');
        expect(drive.calls.trashed).toHaveLength(1);
        await engine.stop();
    });

    // Runs `once` as the next pass lists its first cloud folder, after its check that the files are there
    const duringNextPass = (drive: ReturnType<typeof makeMockDrive>, once: () => Promise<void>) => {
        const sdk = drive.sdk as unknown as { iterateFolderChildren: (parent: unknown) => AsyncGenerator };
        const listing = sdk.iterateFolderChildren;
        sdk.iterateFolderChildren = async function* (parent) {
            sdk.iterateFolderChildren = listing;
            await once();
            yield* listing(parent);
        };
    };

    test('the whole folder going away while a pass runs trashes nothing, and holds until it is back', async () => {
        const drive = makeMockDrive();
        const engine = engineFor(drive);
        await engine.reconcileNow();
        duringNextPass(drive, () => rename(syncDir, `${syncDir}-away`));
        await engine.reconcileNow();
        expect(drive.calls.trashed).toEqual([]);
        expect(engine.getStatus().filesMissing?.names.sort()).toEqual(['Docs', 'top.txt']);
        await rm(syncDir, { recursive: true, force: true });
        await rename(`${syncDir}-away`, syncDir);
        await engine.reconcileNow();
        await engine.reconcileNow();
        expect(engine.getStatus().filesMissing).toBeNull();
        expect(drive.calls.trashed).toEqual([]);
        expect(drive.calls.uploads).toHaveLength(3);
        await engine.stop();
    });

    test('another folder in its place while a pass runs trashes nothing, though something recorded is in it', async () => {
        const drive = makeMockDrive();
        const engine = engineFor(drive);
        await engine.reconcileNow();
        duringNextPass(drive, async () => {
            await rename(syncDir, `${syncDir}-away`);
            await mkdir(syncDir);
            await writeFile(path.join(syncDir, 'top.txt'), 'top'); // as a file left at an unmounted disk's mount point
        });
        await engine.reconcileNow();
        expect(drive.calls.trashed).toEqual([]);
        await engine.reconcileNow();
        expect(drive.calls.trashed).toEqual([]);
        expect(engine.getStatus().filesMissing?.names).toEqual(['Docs']);
        await engine.stop();
    });

    test('a local change looked at once the folder was replaced trashes nothing either', async () => {
        const drive = makeMockDrive();
        const engine = engineFor(drive);
        await engine.reconcileNow();
        await rename(syncDir, `${syncDir}-away`);
        await mkdir(syncDir);
        await writeFile(path.join(syncDir, 'top.txt'), 'top');
        await changed(engine, 'Docs');
        expect(drive.calls.trashed).toEqual([]);
        await engine.reconcileNow();
        expect(drive.calls.trashed).toEqual([]);
        expect(engine.getStatus().filesMissing?.names).toEqual(['Docs']);
        await engine.stop();
    });

    // As an unmounted disk leaves it: another folder at the path, with a file of the same name left in it
    const replaceFolder = async () => {
        await rename(syncDir, `${syncDir}-away`);
        await mkdir(syncDir);
        await writeFile(path.join(syncDir, 'top.txt'), 'top');
    };

    test('replaced between two passes, what is missing from it is held, not trashed', async () => {
        const drive = makeMockDrive();
        const engine = engineFor(drive);
        await engine.reconcileNow();
        await replaceFolder();
        await engine.reconcileNow();
        expect(drive.calls.trashed).toEqual([]);
        expect(engine.getStatus().filesMissing?.names).toEqual(['Docs']);
        await engine.stop();
    });

    test('gone once the pass is in it, the folder is not made anew, and the next pass holds', async () => {
        await mkdir(path.join(syncDir, 'Empty'));
        const drive = makeMockDrive();
        const engine = engineFor(drive);
        await engine.reconcileNow();
        drive.add('Zed/new.txt', 'new'); // would be downloaded into the folder made anew
        const sdk = drive.sdk as unknown as { iterateFolderChildren: (parent: { uid: string }) => AsyncGenerator };
        const listing = sdk.iterateFolderChildren;
        let gone = false;
        sdk.iterateFolderChildren = async function* (parent) {
            if (!gone && parent.uid !== drive.root.uid) {
                gone = true; // the top level was looked at, and all of it was there
                await rename(syncDir, `${syncDir}-away`);
            }
            yield* listing(parent);
        };
        await engine.reconcileNow();
        expect(gone).toBe(true);
        await engine.reconcileNow();
        expect(await stat(syncDir).catch(() => null)).toBeNull();
        expect(drive.calls.trashed).toEqual([]);
        expect(engine.getStatus().filesMissing?.names).toEqual(expect.arrayContaining(['Docs', 'Empty', 'top.txt']));
        await engine.stop();
    });

    test('replaced while the app was not running, what is missing from it is held, not trashed', async () => {
        const drive = makeMockDrive();
        const engine = engineFor(drive);
        await engine.reconcileNow();
        await engine.stop();
        await replaceFolder();
        const next = engineFor(drive);
        await changed(next, 'Docs'); // As the watcher tells before the first pass
        await next.reconcileNow();
        expect(drive.calls.trashed).toEqual([]);
        expect(next.getStatus().filesMissing?.names).toEqual(['Docs']);
        await next.stop();
    });

    test('deleted while the app was not running, from the folder that is still there, it goes to the trash', async () => {
        const drive = makeMockDrive();
        const engine = engineFor(drive);
        await engine.reconcileNow();
        await engine.stop();
        await rm(path.join(syncDir, 'top.txt'));
        const next = engineFor(drive);
        await next.reconcileNow();
        expect(drive.calls.trashed.flat()).toHaveLength(1);
        expect(next.getStatus().filesMissing).toBeNull();
        await next.stop();
    });

    // Something recorded while another folder is there, then the right one back
    const recordedElsewhere = async (record: (engine: ProtonDriveSyncEngine) => Promise<unknown>, added?: string) => {
        const drive = makeMockDrive();
        const engine = engineFor(drive);
        await engine.reconcileNow();
        if (added) drive.add(added, 'online only');
        await engine.reconcileNow();
        await replaceFolder();
        await record(engine);
        await rm(syncDir, { recursive: true });
        await rename(`${syncDir}-away`, syncDir);
        for (let i = 0; i < 3; i += 1) await engine.reconcileNow();
        expect(drive.calls.trashed).toEqual([]);
        const missing = engine.getStatus().filesMissing?.names ?? [];
        await engine.stop();
        return missing;
    };

    test('a file uploaded from another folder is asked about, not trashed, once the right one is back', async () => {
        const missing = await recordedElsewhere(async (engine) => {
            await writeFile(path.join(syncDir, 'notes.txt'), 'notes');
            await changed(engine, 'notes.txt');
            expect(stateDb.getItemByPath('notes.txt')).not.toBeNull();
        });
        expect(missing).toEqual(['notes.txt']);
    });

    test('an online-only file opened while another folder is there is not trashed once the right one is back', async () => {
        await recordedElsewhere((engine) => engine.hydrate('report.pdf').catch(() => {}), 'report.pdf');
    });

    test('both versions are kept of a file changed on both sides when another folder is there', async () => {
        const drive = makeMockDrive();
        drive.add('top.txt', 'top'); // The same on both sides, so that adding it again below is an edit of it
        const engine = engineFor(drive);
        await engine.reconcileNow();
        await replaceFolder();
        await writeFile(path.join(syncDir, 'top.txt'), 'edited here');
        drive.add('top.txt', 'edited there');
        await changed(engine, 'top.txt').catch(() => {});
        const kept = async () => Promise.all((await readdir(syncDir)).map((name) => readFile(path.join(syncDir, name), 'utf8').catch(() => '')));
        expect(await kept()).toContain('edited here');
        for (let i = 0; i < 2; i += 1) await engine.reconcileNow();
        expect(await kept()).toContain('edited here');
        await engine.stop();
    });

    // What the last pass saved of the folder, changed as `change` says, then a file deleted while the app was not running
    const deletedAfter = async (change: Record<string, string>) => {
        const drive = makeMockDrive();
        const engine = engineFor(drive);
        await engine.reconcileNow();
        await engine.stop();
        const saved = JSON.parse(stateDb.getMeta('passRoot')!) as { root: string; id: Record<string, string> };
        expect(Object.keys(saved.id).sort()).toEqual(['born', 'dev', 'ino']);
        stateDb.setMeta('passRoot', JSON.stringify({ ...saved, id: { ...saved.id, ...change } }));
        await rm(path.join(syncDir, 'top.txt'));
        const next = engineFor(drive);
        await next.reconcileNow();
        const missing = next.getStatus().filesMissing?.names ?? [];
        await next.stop();
        return { trashed: drive.calls.trashed.flat().length, missing };
    };

    test('a disk number changed by a restart is still the same folder: a delete goes to the trash', async () => {
        expect(await deletedAfter({ dev: '1' })).toEqual({ trashed: 1, missing: [] });
    });

    test('a folder made anew that got the same inode number is another one: what is missing is held', async () => {
        expect(await deletedAfter({ born: '1' })).toEqual({ trashed: 0, missing: ['top.txt'] });
    });

    // The folder is replaced as the pass looks a new cloud item up, right before it is put here
    const replacedBeforePlacing = async (added: string, name: string) => {
        const drive = makeMockDrive();
        const engine = engineFor(drive);
        await engine.reconcileNow();
        engine.availability.setPin(drive.root.uid, 'pinned', false); // So that new cloud items come to this computer
        drive.add(added, 'new');
        const sdk = drive.sdk as unknown as { getNode: (uid: unknown) => Promise<{ name: unknown }> };
        const getNode = sdk.getNode;
        let replaced = false;
        sdk.getNode = async (uid) => {
            const node = await getNode(uid);
            if (!replaced && JSON.stringify(node.name).includes(name)) {
                replaced = true;
                await replaceFolder();
            }
            return node;
        };
        await engine.reconcileNow();
        expect(replaced).toBe(true);
        expect(stateDb.getItemByPath(name)).toBeNull(); // Else it reads as deleted once the disk is back
        await rm(syncDir, { recursive: true });
        await rename(`${syncDir}-away`, syncDir);
        for (let i = 0; i < 3; i += 1) await engine.reconcileNow();
        expect(drive.calls.trashed).toEqual([]);
        expect(await stat(path.join(syncDir, added)).catch(() => null)).not.toBeNull();
        await engine.stop();
    };

    test('a file downloaded as the folder was replaced is not recorded, and comes down again once it is back', () =>
        replacedBeforePlacing('Fresh.txt', 'Fresh.txt'));

    test('a folder made as the sync folder was replaced is not recorded, and is made again once it is back', () =>
        replacedBeforePlacing('Zed/new.txt', 'Zed'));

    test('a folder waiting to be hidden until its files upload is not hidden by a pass cut short', async () => {
        const drive = makeMockDrive();
        const engine = engineFor(drive);
        await engine.reconcileNow();
        await writeFile(path.join(syncDir, 'Docs', 'draft.txt'), 'not in the cloud yet');
        engine.availability.setHide(stateDb.getItemByPath('Docs')!.nodeUid!, 'pending');
        duringNextPass(drive, replaceFolder);
        await engine.reconcileNow();
        expect(engine.availability.hiddenBy('Docs')?.hide).toBe('pending');
        expect(stateDb.getItemByPath('Docs/a.txt')).not.toBeNull();
        await engine.stop();
    });

    test('making a folder in it never makes the sync folder itself, which may have just gone', async () => {
        await rename(syncDir, `${syncDir}-away`);
        await expect(ensureNoSymlinkDir(syncDir, 'Docs')).rejects.toThrow('ENOENT');
        expect(await stat(syncDir).catch(() => null)).toBeNull();
    });

    test('a file held as not fully written stays held when its folder was replaced', async () => {
        const drive = makeMockDrive();
        const engine = engineFor(drive);
        await engine.reconcileNow();
        stateDb.holdCutShort({ relPath: 'Docs/a.txt', nodeUid: null, detectedAt: 1, size: 1, mtimeMs: 1 } as never);
        await replaceFolder();
        await changed(engine, 'Docs/a.txt');
        expect(stateDb.getCutShort('Docs/a.txt')).not.toBeNull();
        expect(stateDb.getItemByPath('Docs/a.txt')).not.toBeNull();
        await engine.stop();
    });

    test('stopped before the next look, the whole folder missing at the next start holds, and is not made anew', async () => {
        const drive = makeMockDrive();
        const engine = engineFor(drive);
        await engine.reconcileNow();
        await replaceFolder();
        await changed(engine, 'Docs');
        await engine.stop();
        await rm(syncDir, { recursive: true });
        const next = engineFor(drive);
        await next.start();
        expect(await stat(syncDir).catch(() => null)).toBeNull();
        expect(next.getStatus().filesMissing?.names.sort()).toEqual(['Docs', 'top.txt']);
        expect(drive.calls.trashed).toEqual([]);
        await next.stop();
    });

    test('confirmed as deleted while the pass that found them missing still runs, they go to the trash', async () => {
        const drive = makeMockDrive();
        const engine = engineFor(drive);
        await engine.reconcileNow();
        const sdk = drive.sdk as unknown as { iterateFolderChildren: (parent: unknown) => AsyncGenerator };
        const listing = sdk.iterateFolderChildren;
        let confirmed: Promise<unknown> | null = null;
        sdk.iterateFolderChildren = async function* (parent) {
            if (confirmed === null) {
                await rename(syncDir, `${syncDir}-away`);
                await changed(engine, 'top.txt'); // Which finds every file missing, and holds
                const missing = engine.getStatus().filesMissing!;
                confirmed = engine.confirmFilesMissingDeleted({ root: missing.root, names: missing.names });
                await confirmed;
            }
            yield* listing(parent);
        };
        await engine.reconcileNow();
        for (let i = 0; i < 100 && drive.calls.trashed.length < 2; i += 1) await Bun.sleep(5);
        expect(drive.calls.trashed.flat()).toHaveLength(2);
        expect(engine.getStatus().filesMissing).toBeNull();
        await engine.stop();
    });

    test('a folder deleted here for real still goes to the Proton Drive trash', async () => {
        const drive = makeMockDrive();
        const engine = engineFor(drive);
        await engine.reconcileNow();
        await rm(path.join(syncDir, 'Docs'), { recursive: true });
        await engine.reconcileNow();
        expect(drive.calls.trashed).toHaveLength(1);
        expect(stateDb.getItemByPath('Docs')).toBeNull();
        await engine.stop();
    });
});
