// #697: a node whose name can't be decrypted comes from the SDK with name { ok: false }, and getName shows its uid in
// its place. That uid is no name of the item's: a synced item whose name stops decrypting must never be taken for one
// renamed to its uid (its local copy was renamed after it), nor for one deleted. It is kept where it is, as after a
// rename to a name that can't be one here (#536), and syncs again once its name decrypts.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { NodeType } from '@protontech/drive-sdk';

import { syncableName } from '../src/sdk/node';
const nodeNameProblem = (_: unknown) => "it can't be decrypted";
import { ProtonDriveSyncEngine } from '../src/sync/syncEngine';
import { SyncStateDatabase } from '../src/sync/syncStateDb';
import { roomyDisk, uploadAtOnce } from './helpers/engineOptions';
import { makeMockDrive } from './helpers/mockDrive';
import { makeMockNode } from './helpers/mockNodes';

const nameFails = { ok: false as const, error: new Error('Could not decrypt the name') };

test('a node whose name fails to decrypt has no name on this computer', () => {
    const node = { ...makeMockNode({ uid: 'vol~x', parentUid: 'vol~root', nameStr: 'a.txt', type: NodeType.File, content: 'a' }), name: nameFails };
    expect(nodeNameProblem(node)).toBe("it can't be decrypted");
    expect(syncableName(node)).toBeNull();
});

describe('a synced item whose name stops decrypting (#697)', () => {
    let tempDir: string;
    let stateDb: SyncStateDatabase;

    beforeEach(async () => {
        tempDir = await mkdtemp(path.join(tmpdir(), 'protondrive-undecryptable-'));
        stateDb = new SyncStateDatabase(path.join(tempDir, 'state.sqlite'));
        stateDb.updateSettings({ syncDir: path.join(tempDir, 'ProtonDrive'), notificationsEnabled: false });
    });

    afterEach(async () => {
        stateDb.close();
        await rm(tempDir, { recursive: true, force: true });
    });

    for (const layout of ['plain', 'virtual'] as const) {
        test(`${layout} layout: keeps its local copy and name, changes nothing in Proton Drive, and syncs again once it decrypts`, async () => {
            if (layout === 'virtual') stateDb.setMeta('driveLayout', 'virtual');
            const backingDir = path.join(tempDir, 'files');
            const root = layout === 'virtual' ? backingDir : stateDb.getSettings().syncDir;
            const drive = makeMockDrive({ slashFreeUids: true });
            const desktopTrash: string[] = [];
            const engine = new ProtonDriveSyncEngine(drive.sdk, drive.eventsManager, { isLoggedIn: () => true }, stateDb, drive.logger, {
                ...uploadAtOnce,
                ...roomyDisk,
                ...(layout === 'virtual' ? { backingDir } : {}),
                moveToDesktopTrash: async (fullPath: string) => {
                    desktopTrash.push(fullPath);
                    return false;
                },
                forgetFailedThumbnail: async () => {},
            });
            const local = (rel: string) => path.join(root, rel);
            const setName = (rel: string, name: typeof nameFails | { ok: true; value: string }) => {
                const node = drive.nodes.get(drive.uid(rel))!;
                drive.nodes.set(node.uid, { ...node, name });
            };
            drive.add('Docs/a.txt', 'a');
            drive.add('Folder/f.txt', 'f');
            engine.availability.setPin(drive.root.uid, 'pinned', false);
            await engine.reconcileNow();
            expect(await readFile(local('Docs/a.txt'), 'utf8')).toBe('a');
            expect(await readFile(local('Folder/f.txt'), 'utf8')).toBe('f');
            const downloads = [...drive.calls.downloads];

            setName('Docs/a.txt', nameFails);
            setName('Folder', nameFails);
            await engine.reconcileNow();
            await engine.reconcileNow();

            // Kept under their own names: nothing renamed to a uid, deleted, or put in the desktop's trash
            expect(readdirSync(root).sort()).toEqual(['Docs', 'Folder']);
            expect(readdirSync(local('Docs'))).toEqual(['a.txt']);
            expect(readdirSync(local('Folder'))).toEqual(['f.txt']);
            expect(await readFile(local('Docs/a.txt'), 'utf8')).toBe('a');
            expect(await readFile(local('Folder/f.txt'), 'utf8')).toBe('f');
            expect(desktopTrash).toEqual([]);
            // Held for the user, as after a rename to a name that can't be one here (#541)
            expect(engine.listNameHolds().map((h) => h.relPath).sort()).toEqual(['Docs/a.txt', 'Folder']);

            setName('Docs/a.txt', { ok: true, value: 'a.txt' });
            setName('Folder', { ok: true, value: 'Folder' });
            await engine.reconcileNow();
            await engine.reconcileNow();

            // Synced again where they were, with nothing waiting for the user, and nothing downloaded again
            expect(stateDb.getItemByPath('Docs/a.txt')?.nodeUid).toBe(drive.uid('Docs/a.txt'));
            expect(stateDb.getItemByPath('Folder')?.nodeUid).toBe(drive.uid('Folder'));
            expect(stateDb.getItemByPath('Folder/f.txt')?.nodeUid).toBe(drive.uid('Folder/f.txt'));
            expect(engine.listNameHolds()).toEqual([]);
            expect(drive.calls.downloads).toEqual(downloads);

            // A new file in the folder that was held uploads again
            await writeFile(local('Folder/new.txt'), 'new');
            await engine.reconcileNow();
            expect(drive.calls.uploads).toEqual(['Folder/new.txt']);

            // Nothing in Proton Drive was ever renamed, moved or trashed
            expect(drive.calls.trashed).toEqual([]);
            expect(drive.calls.renamed).toEqual([]);
            expect(drive.calls.moved).toEqual([]);
            expect(drive.nodes.has(drive.uid('Docs/a.txt'))).toBe(true);
            expect(drive.nodes.has(drive.uid('Folder/f.txt'))).toBe(true);
            await engine.stop();
        });
    }
});
