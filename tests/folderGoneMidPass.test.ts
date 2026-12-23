import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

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
