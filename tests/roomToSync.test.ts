import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { statSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { PIN_ROOT_ON_FIRST_SYNC } from '../src/sync/availabilityMigration';
import { LOCAL_RESERVE_BYTES, ProtonDriveSyncEngine } from '../src/sync/syncEngine';
import { SyncStateDatabase } from '../src/sync/syncStateDb';
import { makeMockDrive } from './helpers/mockDrive';

type EngineOptions = NonNullable<ConstructorParameters<typeof ProtonDriveSyncEngine>[5]>;
const MB = 1_000_000;

// The downloads the sync makes on its own keep the drive's reserve on this computer's disk too: one that wouldn't waits
describe('room for the downloads of the sync (#342)', () => {
    let tempDir: string;
    let files: string;
    let stateDb: SyncStateDatabase;
    let engine: ProtonDriveSyncEngine;
    let d: ReturnType<typeof makeMockDrive>;
    let disk: { free: number | null; reads: number };
    let now: number;

    const start = (options: EngineOptions = {}) =>
        new ProtonDriveSyncEngine(d.sdk, d.eventsManager, { isLoggedIn: () => true }, stateDb, d.logger as never, {
            settle: { quietMs: 0, now: () => now },
            backingDir: files,
            diskFree: async () => {
                disk.reads += 1;
                if (disk.free === null) throw new Error('EIO: statfs failed');
                return disk.free;
            },
            ...options,
        });

    beforeEach(async () => {
        tempDir = await mkdtemp(path.join(tmpdir(), 'protondrive-room-'));
        files = path.join(tempDir, 'files');
        await mkdir(files);
        stateDb = new SyncStateDatabase(path.join(tempDir, 'state.sqlite'));
        stateDb.updateSettings({ syncDir: path.join(tempDir, 'ProtonDrive'), notificationsEnabled: false });
        stateDb.setMeta('driveLayout', 'virtual');
        stateDb.setMeta(PIN_ROOT_ON_FIRST_SYNC, '1'); // All of it is kept on this computer
        d = makeMockDrive();
        disk = { free: LOCAL_RESERVE_BYTES + 1000, reads: 0 };
        now = 1_800_000_000_000;
        engine = start();
    });

    afterEach(async () => {
        await engine.stop();
        stateDb.close();
        await rm(tempDir, { recursive: true, force: true });
    });

    const at = (rel: string) => path.join(files, rel);
    const content = (rel: string) => readFile(at(rel), 'utf8').catch(() => null);
    const errors = () => stateDb.listActivity(100).filter((entry) => entry.action === 'error');
    const waiting = () => engine.getStatus().waitingForRoom;
    const names = async (rel = '') => (await readdir(at(rel))).sort();
    const until = async (done: () => boolean) => {
        for (let i = 0; i < 400 && !done(); i++) await Bun.sleep(5);
        expect(done()).toBe(true);
    };
    // Downloads that say how far they are, and go on, fail as cancelled, or end, as the test has it
    const held = () => {
        const sdk = d.sdk as any;
        const real = sdk.getFileRevisionDownloader;
        let release!: () => void;
        const released = new Promise<void>((resolve) => (release = resolve));
        const progress: Array<(bytes: number) => void> = [];
        sdk.getFileRevisionDownloader = async (uid: string, signal?: AbortSignal) => {
            const downloader = await real(uid);
            return {
                downloadToStream: (writable: WritableStream, onProgress?: (bytes: number) => void) => {
                    progress.push((bytes) => onProgress?.(bytes));
                    const cancelled = new Promise<never>((_, reject) =>
                        signal?.addEventListener('abort', () => reject(new Error('Operation aborted'))),
                    );
                    const done = Promise.race([cancelled, released.then(() => downloader.downloadToStream(writable, onProgress).completion())]);
                    done.catch(() => {});
                    return { completion: () => done };
                },
            };
        };
        return { release, progress, end: () => (sdk.getFileRevisionDownloader = real) };
    };

    test('a kept file that would leave less than the reserve waits, and comes down once there is room', async () => {
        d.add('Docs/big.bin', 'x'.repeat(1001));
        d.add('Docs/small.txt', 'x'.repeat(1000));
        await engine.reconcileNow();

        expect(await names('Docs')).toEqual(['small.txt']);
        expect(d.calls.downloads).toEqual(['Docs/small.txt']);
        expect(waiting()).toEqual({ items: 1, bytes: 1001 });
        // It waits; it hasn't failed, and nothing else is held up
        expect(engine.getStatus()).toMatchObject({ state: 'idle', lastError: null, diskFull: null });
        expect(errors()).toEqual([]);
        expect(stateDb.getItemByPath('Docs/big.bin')).toBeNull();
        // Shown as still to come, never as one that is here
        expect(engine.itemStates('Docs')!.children).toMatchObject({ 'big.bin': { transfer: 'syncing' }, 'small.txt': { transfer: null } });

        await engine.reconcileNow();
        expect(waiting()).toEqual({ items: 1, bytes: 1001 });
        expect(stateDb.listActivity(100).filter((entry) => /room/.test(entry.details ?? ''))).toHaveLength(1);

        disk.free = LOCAL_RESERVE_BYTES + 1001;
        await engine.reconcileNow();
        expect(await content('Docs/big.bin')).toBe('x'.repeat(1001));
        expect(waiting()).toBeNull();
        expect(engine.itemStates('Docs')!.children).toMatchObject({ 'big.bin': { transfer: null } });
        expect(d.calls.trashed).toEqual([]);
    });

    test('a newer version in Proton Drive waits too: the copy here stays as it was', async () => {
        d.add('a.txt', 'old');
        await engine.reconcileNow();
        d.edit('a.txt', 'y'.repeat(1001));
        const before = stateDb.getItemByPath('a.txt');
        await engine.reconcileNow();
        expect(await content('a.txt')).toBe('old');
        expect(stateDb.getItemByPath('a.txt')).toMatchObject({ remoteSha1: before!.remoteSha1, localSha1: before!.localSha1, lastError: null });
        expect(waiting()).toEqual({ items: 1, bytes: 1001 });
        expect(engine.itemStates('')!.children).toMatchObject({ 'a.txt': { transfer: 'syncing' } });
        expect([d.calls.uploads, d.calls.trashed, errors()]).toEqual([[], [], []]);

        disk.free = LOCAL_RESERVE_BYTES + 2000;
        await engine.reconcileNow();
        expect(await content('a.txt')).toBe('y'.repeat(1001));
        expect(waiting()).toBeNull();
    });

    test('a conflict waits before anything is copied, and then keeps both', async () => {
        d.add('a.txt', 'old');
        await engine.reconcileNow();
        await writeFile(at('a.txt'), 'mine, edited');
        d.edit('a.txt', 'z'.repeat(995));
        for (let i = 0; i < 2; i++) await engine.reconcileNow();
        expect(await names()).toEqual(['a.txt']);
        expect(await content('a.txt')).toBe('mine, edited');
        expect(d.calls.uploads).toEqual([]);
        expect(waiting()).toMatchObject({ items: 1 });
        expect(errors()).toEqual([]);

        disk.free = LOCAL_RESERVE_BYTES + 5000;
        await engine.reconcileNow();
        expect(await content('a.txt')).toBe('z'.repeat(995));
        const copy = (await names()).find((name) => name !== 'a.txt')!;
        expect(await content(copy)).toBe('mine, edited');
        expect(waiting()).toBeNull();
    });

    test.each(['keep-remote', 'keep-both'] as const)('a conflict settled by hand (%s) says there is no room, and changes nothing', async (choice) => {
        stateDb.updateSettings({ conflictStrategy: 'prompt' });
        d.add('a.txt', 'old');
        await engine.reconcileNow();
        await writeFile(at('a.txt'), 'mine, edited');
        d.edit('a.txt', 'z'.repeat(1001));
        await engine.reconcileNow();
        const [conflict] = stateDb.listConflicts();
        const refused = await engine.resolveConflictManually(conflict!.id, choice).then(() => null, (error) => error);
        expect(refused).toMatchObject({ name: 'ConflictRefusedError', status: 409 });
        expect(refused.message).toContain('5 GB');
        expect(await names()).toEqual(['a.txt']);
        expect(await content('a.txt')).toBe('mine, edited');
        expect(stateDb.listConflicts()).toHaveLength(1);
        expect(errors()).toEqual([]);
        disk.free = LOCAL_RESERVE_BYTES + 5000;
        await engine.resolveConflictManually(conflict!.id, choice);
        expect(await content('a.txt')).toBe('z'.repeat(1001));
    });

    test('downloads under way count: two never share the room of one', async () => {
        const slow = held();
        d.add('a.bin', 'a'.repeat(600));
        d.add('b.bin', 'b'.repeat(600));
        const pass = engine.reconcileNow();
        await until(() => slow.progress.length === 1 && waiting() !== null);
        expect(waiting()).toEqual({ items: 1, bytes: 600 });
        slow.release();
        await pass;
        expect(await names()).toHaveLength(1);
        await engine.reconcileNow();
        expect(await names()).toEqual(['a.bin', 'b.bin']);
    });

    test('so do an open under way, and the downloads of the other folders on the same disk', async () => {
        stateDb.deleteMeta(PIN_ROOT_ON_FIRST_SYNC);
        d.add('open.bin', 'o'.repeat(600));
        d.add('kept.bin', 'k'.repeat(600));
        await engine.reconcileNow();
        const slow = held();
        const open = engine.hydrate('open.bin');
        await until(() => slow.progress.length === 1);
        await engine.setAvailability('kept.bin', 'pin');
        expect(waiting()).toEqual({ items: 1, bytes: 600 });

        expect(engine.roomPromised(statSync(files).dev)).toBe(600);
        expect(engine.roomPromised(statSync(files).dev + 1)).toBe(0);
        slow.release();
        await open;
        expect(engine.roomPromised(statSync(files).dev)).toBe(0);

        let promised = 600;
        await engine.stop();
        engine = start({ otherEngines: () => [{ knowsNode: () => false }, { knowsNode: () => false, roomPromised: () => promised }] });
        await engine.reconcileNow();
        expect(waiting()).toEqual({ items: 1, bytes: 600 });
        promised = 0;
        await engine.reconcileNow();
        expect(await content('kept.bin')).toBe('k'.repeat(600));
    });

    test('two that read the disk at the same moment never share the room of one either', async () => {
        stateDb.deleteMeta(PIN_ROOT_ON_FIRST_SYNC);
        d.add('a.bin', 'a'.repeat(600));
        d.add('b.bin', 'b'.repeat(600));
        await engine.reconcileNow();
        await engine.stop();
        let answer!: (bytes: number) => void;
        const reading = new Promise<number>((resolve) => (answer = resolve));
        let reads = 0;
        engine = start({ diskFree: () => ((reads += 1), reading) });
        const slow = held();
        const opens = ['a.bin', 'b.bin'].map((rel) => engine.hydrate(rel).then(() => 'opened', (error) => error.code));
        await until(() => reads >= 2);
        answer(LOCAL_RESERVE_BYTES + 1000);
        await until(() => slow.progress.length > 0);
        await Bun.sleep(10);
        slow.release();
        expect((await Promise.all(opens)).sort()).toEqual(['ENOSPC', 'opened']);
    });

    test('one that fails gives its room back', async () => {
        const sdk = d.sdk as any;
        const real = sdk.getFileRevisionDownloader;
        sdk.getFileRevisionDownloader = async () => {
            throw new Error('a refusal of this one file');
        };
        d.add('a.bin', 'a'.repeat(600));
        await engine.reconcileNow();
        expect(engine.roomPromised(statSync(files).dev)).toBe(0);
        expect(waiting()).toBeNull(); // It failed, and that is said
        expect(errors().length).toBeGreaterThan(0);
        sdk.getFileRevisionDownloader = real;
    });

    test('one that turns out bigger than listed waits as well, with nothing said of refused saves and opens', async () => {
        const node = d.add('a.bin', 'a'.repeat(600));
        const sdk = d.sdk as any;
        const getNode = sdk.getNode;
        sdk.getNode = async (uid: string) => {
            const now = await getNode(uid);
            return uid === node.uid ? { ...now, activeRevision: { ...now.activeRevision, claimedSize: 5000 } } : now;
        };
        await engine.reconcileNow();
        expect(d.calls.downloads).toEqual([]);
        expect(waiting()).toMatchObject({ items: 1 });
        expect(engine.getStatus()).toMatchObject({ diskFull: null, lastError: null });
        expect(errors()).toEqual([]);
    });

    test('one that comes down outside a pass no longer waits, at once', async () => {
        d.add('a.bin', 'a'.repeat(2000));
        await engine.reconcileNow();
        expect(waiting()).toMatchObject({ items: 1 });
        disk.free = LOCAL_RESERVE_BYTES + 5000;
        await engine.setAvailability('a.bin', 'pin');
        expect(await content('a.bin')).toBe('a'.repeat(2000));
        expect(waiting()).toBeNull();
    });

    test('one the disk fills up under stops, leaves nothing, and is tried again half an hour later', async () => {
        const node = d.add('film.mov', 'the film');
        d.nodes.set(node.uid, { ...node, activeRevision: { ...node.activeRevision!, claimedSize: 200 * MB } });
        disk.free = LOCAL_RESERVE_BYTES + 300 * MB;
        const slow = held();
        const pass = engine.reconcileNow();
        await until(() => slow.progress.length === 1);
        slow.progress[0]!(70 * MB); // Room still
        await Bun.sleep(10);
        expect(waiting()).toBeNull();
        disk.free = LOCAL_RESERVE_BYTES - 1; // Something else filled it
        slow.progress[0]!(140 * MB);
        await pass;
        slow.progress[0]!(150 * MB); // A part of it that was still coming
        expect(engine.roomPromised(statSync(files).dev)).toBe(0);
        expect(await names()).toEqual([]);
        expect(waiting()).toEqual({ items: 1, bytes: 200 * MB });
        expect(engine.getStatus()).toMatchObject({ state: 'idle', lastError: null, activeTransfers: [] });
        expect(errors()).toEqual([]);

        slow.end();
        disk.free = LOCAL_RESERVE_BYTES + 300 * MB;
        now += 29 * 60_000;
        await engine.reconcileNow();
        expect(d.calls.downloads).toHaveLength(1); // Not over and over
        expect(waiting()).toEqual({ items: 1, bytes: 200 * MB });
        now += 60_000;
        await engine.reconcileNow();
        expect(await content('film.mov')).toBe('the film');
        expect(waiting()).toBeNull();
    });

    // #771: a big copy into the drive can take the room an open was given, as can any other app. A film that isn't here
    // yet, opened with room for it: `slow` holds its download
    const opening = async () => {
        const node = d.add('film.mov', 'the film');
        d.nodes.set(node.uid, { ...node, activeRevision: { ...node.activeRevision!, claimedSize: 200 * MB } });
        await engine.reconcileNow();
        expect(await names()).toEqual([]); // No room to keep it here yet
        disk.free = LOCAL_RESERVE_BYTES + 300 * MB;
        const slow = held();
        const open = engine.hydrate('film.mov').then(() => 'opened', (error) => error);
        await until(() => slow.progress.length === 1);
        return { slow, open };
    };

    test('an open the disk fills up under ends with no space left, and leaves nothing (#771)', async () => {
        const { slow, open } = await opening();
        slow.progress[0]!(70 * MB); // Room still
        await Bun.sleep(10);
        expect(engine.getStatus()).toMatchObject({ diskFull: null });
        disk.free = LOCAL_RESERVE_BYTES - 1; // The copy filled it
        slow.progress[0]!(140 * MB);
        expect(await open).toMatchObject({ code: 'ENOSPC', message: "Not enough room on this computer's disk" });
        expect(await names()).toEqual([]);
        expect(engine.roomPromised(statSync(files).dev)).toBe(0);
        // As an open refused before it began: Home says the disk is almost full, and nothing failed
        expect(engine.getStatus()).toMatchObject({ diskFull: { refusedAt: now }, lastError: null, activeTransfers: [] });
        expect(errors()).toEqual([]);

        slow.end();
        disk.free = LOCAL_RESERVE_BYTES + 300 * MB;
        await engine.hydrate('film.mov'); // Once there is room, it opens
        expect(await content('film.mov')).toBe('the film');
    });

    test('an open goes on while the disk keeps the reserve, or cannot be read (#771)', async () => {
        const { slow, open } = await opening();
        disk.free = LOCAL_RESERVE_BYTES;
        slow.progress[0]!(70 * MB);
        await Bun.sleep(10);
        disk.free = null;
        slow.progress[0]!(140 * MB);
        await Bun.sleep(10);
        slow.release();
        expect(await open).toBe('opened');
        expect(engine.getStatus()).toMatchObject({ diskFull: null });
    });

    test('an open that ends as the disk fills up is no refusal (#771)', async () => {
        const { slow, open } = await opening();
        let answer!: (bytes: number) => void;
        (engine as any).options.diskFree = () => new Promise<number>((resolve) => (answer = resolve));
        slow.progress[0]!(140 * MB);
        slow.release();
        expect(await open).toBe('opened');
        answer(LOCAL_RESERVE_BYTES - 1);
        await Bun.sleep(10);
        expect(await content('film.mov')).toBe('the film');
        expect(engine.getStatus()).toMatchObject({ diskFull: null });
    });

    test('a kept file put back after it was cut short waits, on a disk still nearly full (#329)', async () => {
        d.add('a.txt', 'v'.repeat(500));
        await engine.reconcileNow();
        disk.free = LOCAL_RESERVE_BYTES + 100;
        engine.driveWriting('a.txt', true);
        await writeFile(at('a.txt'), 'the ver');
        await engine.driveClosed('a.txt', { refused: true, replaced: true });
        d.calls.downloads.length = 0;
        await engine.putBackCutShort(['a.txt']);
        await engine.reconcileNow();
        expect(d.calls.downloads).toEqual([]);
        expect(waiting()).toEqual({ items: 1, bytes: 500 });
        expect(await names()).toEqual([expect.stringMatching(/^a \(not fully written /)]);
        disk.free = LOCAL_RESERVE_BYTES + 500;
        await engine.reconcileNow();
        expect(await content('a.txt')).toBe('v'.repeat(500));
        expect(d.calls.trashed).toEqual([]);
    });

    test('what is no longer wanted here no longer waits', async () => {
        d.add('Docs/a.bin', 'x'.repeat(2000));
        d.add('Docs/b.bin', 'x'.repeat(2000));
        d.add('c.bin', 'x'.repeat(2000));
        await engine.reconcileNow();
        expect(waiting()).toMatchObject({ items: 3 });
        await engine.setAvailability('Docs', 'free'); // At once
        expect(waiting()).toMatchObject({ items: 1 });
        d.nodes.delete(d.uid('c.bin')); // At the next pass
        await engine.reconcileNow();
        expect(waiting()).toBeNull();
        await engine.setAvailability('Docs', 'pin');
        expect(waiting()).toMatchObject({ items: 2 });
        await engine.setAvailability('', 'free');
        expect(waiting()).toBeNull();
    });

    test('a disk that cannot be read holds nothing up', async () => {
        disk.free = null;
        d.add('a.bin', 'x'.repeat(2000));
        await engine.reconcileNow();
        expect(await content('a.bin')).toBe('x'.repeat(2000));
    });
});
