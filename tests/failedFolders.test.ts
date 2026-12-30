import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { ServerError } from '@protontech/drive-sdk';

import { ProtonDriveSyncEngine } from '../src/sync/syncEngine';
import { SyncStateDatabase } from '../src/sync/syncStateDb';
import { uploadAtOnce } from './helpers/engineOptions';
import { makeMockDrive } from './helpers/mockDrive';

// A folder that failed once stayed marked as failed for good: nothing writes the record of a folder that is in both
// places again (#805)
describe('a folder marked as failed', () => {
    let tempDir: string;
    let files: string;
    let stateDb: SyncStateDatabase;
    let engine: ProtonDriveSyncEngine;
    let d: ReturnType<typeof makeMockDrive>;
    let fails: Set<string>;
    let why: () => Error;
    const at = (rel: string) => path.join(files, rel);
    const makeEngine = () => new ProtonDriveSyncEngine(d.sdk, d.eventsManager, { isLoggedIn: () => true }, stateDb, d.logger as never, uploadAtOnce);
    const status = (rel: string) => stateDb.getItemByPath(rel)?.syncStatus;
    const failed = () => engine.getStatus().stats.errorItems;

    beforeEach(async () => {
        tempDir = await mkdtemp(path.join(tmpdir(), 'protondrive-failed-'));
        files = path.join(tempDir, 'ProtonDrive');
        await mkdir(at('Trips/2026'), { recursive: true });
        await writeFile(at('Trips/2026/a.txt'), 'a');
        await mkdir(at('Work'));
        await writeFile(at('Work/b.txt'), 'b');
        stateDb = new SyncStateDatabase(path.join(tempDir, 'state.sqlite'));
        stateDb.updateSettings({ syncDir: files, notificationsEnabled: false });
        d = makeMockDrive();
        fails = new Set();
        why = () => new Error('this folder answers with nonsense');
        const sdk = d.sdk as any;
        const real = sdk.iterateFolderChildren;
        sdk.iterateFolderChildren = (folder: any, ...rest: unknown[]) => {
            const uid = typeof folder === 'string' ? folder : folder.uid;
            const node = d.nodes.get(uid);
            if (node && fails.has(d.nameOf(node) as string)) throw why();
            return real(folder, ...rest);
        };
        engine = makeEngine();
        await engine.reconcileNow();
        expect(failed()).toBe(0);
    });

    afterEach(async () => {
        await engine.stop();
        stateDb.close();
        await rm(tempDir, { recursive: true, force: true });
    });

    // The next start: what failed is forgotten in memory, and tried again at once; the marks are in the records
    const restart = async () => {
        await engine.stop();
        engine = makeEngine();
    };

    test('is no longer once a pass has listed it, at any depth; one still failing stays marked', async () => {
        fails = new Set(['2026', 'Work']);
        await engine.reconcileNow();
        expect([status('Trips'), status('Trips/2026'), status('Work'), failed()]).toEqual(['synced', 'error', 'error', 2]);

        fails = new Set(['Work']);
        await restart();
        await engine.reconcileNow();
        expect([status('Trips/2026'), status('Work'), failed()]).toEqual(['synced', 'error', 1]);
        expect(stateDb.getItemByPath('Trips/2026')?.lastError).toBeNull();

        fails = new Set();
        await restart();
        await engine.reconcileNow();
        expect(failed()).toBe(0);
        expect(d.calls.trashed).toEqual([]);
    });

    // #806: each folder was blamed in turn, a minute or more for each
    test('a pass that finds no connection ends there: no folder is blamed for it', async () => {
        const lookup = () => Object.assign(new TypeError('getaddrinfo EAI_AGAIN drive-api.proton.me'), { code: 'EAI_AGAIN', syscall: 'getaddrinfo' });
        fails = new Set(['Trips', 'Work']);
        why = lookup;
        await engine.reconcileNow();
        expect([status('Trips'), status('Work'), failed()]).toEqual(['synced', 'synced', 0]);
        expect(engine.getStatus()).toMatchObject({ state: 'error', lastError: "Can't reach Proton Drive. Syncing goes on once you are back online" });
        expect(stateDb.listActivity(100).filter((entry) => entry.action === 'error')).toHaveLength(1);

        // Still away: said once, not at each try
        await engine.reconcileNow();
        await engine.reconcileNow();
        expect(stateDb.listActivity(100).filter((entry) => entry.action === 'error')).toHaveLength(1);

        // Back, with trouble of another kind, then away again: that is news
        why = () => new ServerError('Proton Drive is having a bad day');
        await engine.reconcileNow();
        why = lookup;
        await engine.reconcileNow();
        expect(stateDb.listActivity(100).filter((entry) => entry.action === 'error')).toHaveLength(3);

        fails = new Set();
        await engine.reconcileNow();
        expect(engine.getStatus()).toMatchObject({ state: 'idle', lastError: null });
    });

    test('one whose connection is lost midway is marked, and the pass goes on', async () => {
        fails = new Set(['Trips']);
        why = () => Object.assign(new TypeError('ECONNRESET: closed unexpectedly'), { code: 'ECONNRESET' });
        await writeFile(at('Work/new.txt'), 'new');
        await engine.reconcileNow();
        expect([status('Trips'), status('Work/new.txt'), failed()]).toEqual(['error', 'synced', 1]);
    });

    test("a file's mark isn't its folder's to clear", async () => {
        stateDb.setItemStatus('Work', 'error', 'before');
        stateDb.setItemStatus('Work/b.txt', 'error', 'before');
        await writeFile(at('Work/b.txt'), 'b, changed');
        const sdk = d.sdk as any;
        sdk.getFileRevisionUploader = async () => {
            throw new Error('refused');
        };
        await restart();
        await engine.reconcileNow();
        expect([status('Work'), status('Work/b.txt'), failed()]).toEqual(['synced', 'error', 1]);
    });
});
