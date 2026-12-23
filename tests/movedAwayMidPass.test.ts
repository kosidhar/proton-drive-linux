import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { ProtonDriveSyncEngine } from '../src/sync/syncEngine';
import { SyncStateDatabase } from '../src/sync/syncStateDb';
import { uploadAtOnce } from './helpers/engineOptions';
import { makeMockDrive } from './helpers/mockDrive';

// A pass lists a folder, then syncs what is in it, for minutes: what the user moves away meanwhile hasn't failed (#768)
describe('files moved away while a pass uploads them', () => {
    let tempDir: string;
    let files: string;
    let stateDb: SyncStateDatabase;
    let engine: ProtonDriveSyncEngine;
    let d: ReturnType<typeof makeMockDrive>;
    let warnings: string[];
    const at = (rel: string) => path.join(files, rel);
    const errors = () => stateDb.listActivity(100).filter((entry) => entry.action === 'error');

    beforeEach(async () => {
        tempDir = await mkdtemp(path.join(tmpdir(), 'protondrive-away-'));
        files = path.join(tempDir, 'ProtonDrive');
        await mkdir(files);
        stateDb = new SyncStateDatabase(path.join(tempDir, 'state.sqlite'));
        stateDb.updateSettings({ syncDir: files, notificationsEnabled: false });
        d = makeMockDrive();
        warnings = [];
        Object.assign(d.logger, { warn: (line: string) => warnings.push(line) });
        engine = new ProtonDriveSyncEngine(d.sdk, d.eventsManager, { isLoggedIn: () => true }, stateDb, d.logger as never, uploadAtOnce);
        await writeFile(at('stays.txt'), 'stays');
        await engine.reconcileNow();
        d.calls.uploads.length = 0;
    });

    afterEach(async () => {
        await engine.stop();
        stateDb.close();
        await rm(tempDir, { recursive: true, force: true });
    });

    // Runs `then` once, as Proton Drive is asked to take the file at `rel`: before its content is read, or once it is in
    const asUploads = (rel: string, when: 'before' | 'after', then: () => Promise<unknown>) => {
        const sdk = d.sdk as any;
        for (const name of ['getFileUploader', 'getFileRevisionUploader']) {
            const real = sdk[name];
            sdk[name] = async (...args: unknown[]) => {
                const uploader = await real(...args);
                if (d.calls.uploads.at(-1) !== rel) return uploader;
                if (when === 'before') {
                    await then();
                    return uploader;
                }
                return {
                    ...uploader,
                    uploadFromStream: async (...stream: unknown[]) => {
                        const controller = await uploader.uploadFromStream(...stream);
                        await then();
                        return controller;
                    },
                };
            };
        }
    };
    const nothingFailed = () => {
        expect(errors()).toEqual([]);
        expect(warnings.filter((line) => line.startsWith('Could not sync'))).toEqual([]);
        expect(engine.getStatus()).toMatchObject({ state: 'idle', lastError: null });
        expect(engine.getStatus().stats.errorItems).toBe(0);
    };

    test('a folder moved out: the rest of it is not a failure, and nothing more is made for it', async () => {
        await mkdir(at('Photos/z sub/deeper'), { recursive: true });
        for (const name of ['a.jpg', 'b.jpg', 'c.jpg', 'z sub/d.jpg']) await writeFile(at(`Photos/${name}`), name);
        asUploads('Photos/a.jpg', 'after', () => rename(at('Photos'), path.join(tempDir, 'Photos')));
        await engine.reconcileNow();
        nothingFailed();
        expect(d.calls.uploads).toEqual(['Photos/a.jpg']);
        expect([...d.nodes.values()].map((node) => d.nameOf(node))).not.toContain('z sub');

        // The next pass sees the delete, as ever, and of what was there only
        await engine.reconcileNow();
        nothingFailed();
        expect(stateDb.getItemByPath('Photos')).toBeNull();
        expect(stateDb.getItemByPath('stays.txt')).not.toBeNull();
    });

    test('a new file gone as it is about to be read', async () => {
        await writeFile(at('new.txt'), 'new');
        asUploads('new.txt', 'before', () => rm(at('new.txt')));
        await engine.reconcileNow();
        nothingFailed();
        expect(stateDb.getItemByPath('new.txt')).toBeNull();
    });

    test('an edited file gone as it is about to be read: its version in Proton Drive goes only as a delete', async () => {
        await writeFile(at('stays.txt'), 'edited, and longer');
        asUploads('stays.txt', 'before', () => rename(at('stays.txt'), path.join(tempDir, 'stays.txt')));
        await writeFile(at('other.txt'), 'so that the folder is not emptied');
        await engine.reconcileNow();
        nothingFailed();
        expect(d.calls.trashed).toEqual([]);
        expect(stateDb.getItemByPath('stays.txt')).toMatchObject({ syncStatus: 'synced' });
    });

    test('a file that is there and fails is still said', async () => {
        await writeFile(at('new.txt'), 'new');
        asUploads('new.txt', 'before', async () => {
            throw Object.assign(new Error('ENOENT: something else is missing'), { code: 'ENOENT' });
        });
        await engine.reconcileNow();
        expect(errors().length).toBeGreaterThan(0);
        expect(engine.getStatus().lastError).toContain('new.txt');
    });

    test('the whole folder gone is no delete of anything in it', async () => {
        for (const name of ['a.txt', 'b.txt']) await writeFile(at(name), name);
        asUploads('a.txt', 'after', () => rename(files, path.join(tempDir, 'unplugged')));
        await engine.reconcileNow();
        await engine.reconcileNow();
        expect(d.calls.trashed).toEqual([]);
        expect(stateDb.getItemByPath('stays.txt')).not.toBeNull();
        await rename(path.join(tempDir, 'unplugged'), files).catch(async () => {
            await rm(files, { recursive: true });
            await rename(path.join(tempDir, 'unplugged'), files);
        });
        await engine.reconcileNow();
        await engine.reconcileNow();
        expect(d.calls.trashed).toEqual([]);
        expect(stateDb.getItemByPath('b.txt')).not.toBeNull();
    });
});
