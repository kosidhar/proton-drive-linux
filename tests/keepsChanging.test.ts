// #702: a file an app keeps writing to (a database, a log) was uploaded in full and thrown away every 2 minutes, or back
// to back when written every 20 seconds or so, and never reached Proton Drive
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { FileChangedWhileUploadingError, uploadLocalFileToDrive } from '../src/sdk/fileOps';
import { LOCAL_RESERVE_BYTES, ProtonDriveSyncEngine } from '../src/sync/syncEngine';
import { SyncStateDatabase } from '../src/sync/syncStateDb';
import { makeMockDrive } from './helpers/mockDrive';

const SECOND = 1000;
const MINUTE = 60 * SECOND;

let tempDir: string;
beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'protondrive-changing-'));
});
afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
});

// Runs fn as each upload begins to read the file, not only the next one; counts the uploads
function everyUpload(d: ReturnType<typeof makeMockDrive>, fn: () => void) {
    const seen = { uploads: 0 };
    const again = () => {
        d.duringUploadRead(again);
        seen.uploads++;
        fn();
    };
    d.duringUploadRead(again);
    return seen;
}

describe('a file that keeps changing as it uploads (#702)', () => {
    let stateDb: SyncStateDatabase;
    let engine: ProtonDriveSyncEngine;
    let d: ReturnType<typeof makeMockDrive>;
    let free: number;
    let offset: number;
    let looks: Array<{ at: number; run: () => Promise<void> }>;

    beforeEach(async () => {
        stateDb = new SyncStateDatabase(path.join(tempDir, 'state.sqlite'));
        stateDb.updateSettings({ syncDir: path.join(tempDir, 'ProtonDrive'), notificationsEnabled: false });
        d = makeMockDrive();
        free = 1e12;
        offset = 0;
        looks = [];
        const now = () => Date.now() + offset;
        engine = new ProtonDriveSyncEngine(d.sdk, d.eventsManager, { isLoggedIn: () => true }, stateDb, d.logger as never, {
            diskFree: async () => free,
            settle: {
                now,
                schedule: (run, delayMs) => {
                    const look = { at: now() + delayMs, run };
                    looks.push(look);
                    return () => {
                        looks = looks.filter((l) => l !== look);
                    };
                },
            },
        });
        d.add('Kept.txt', 'kept');
        engine.availability.setPin(d.root.uid, 'pinned', false);
        await engine.reconcileNow();
        d.calls.uploads.length = 0;
    });
    afterEach(async () => {
        await engine.stop();
        stateDb.close();
    });

    const local = (rel: string) => path.join(engine.localRoot(), rel);
    const changed = (rel: string) => (engine as any).handleLocalFileChange(rel) as Promise<void>;
    const advance = async (ms: number) => {
        offset += ms;
        const due = looks.filter((l) => l.at <= Date.now() + offset);
        looks = looks.filter((l) => !due.includes(l));
        await Promise.all(due.map((l) => l.run()));
    };
    const inCloud = (rel: string) => [...d.nodes.values()].find((n) => d.nameOf(n) === rel)?.content as string | undefined;
    let line = 0;
    const write = (rel: string) => appendFileSync(local(rel), `line ${++line}\n`);
    // An app writes to it every `every` ms for `lasting` ms, as the watcher reports
    const writing = async (rel: string, every: number, lasting: number) => {
        for (let t = 0; t < lasting; t += every) {
            write(rel);
            await changed(rel);
            await advance(every);
        }
    };

    test('reaches Proton Drive whole, from a copy, and uploads less and less often', async () => {
        const seen = everyUpload(d, () => write('app.db'));
        await writing('app.db', 5 * SECOND, 60 * MINUTE);
        // Twice in the first seconds (the first refused), then after 4, 8 and 16 minutes more, not every 5 seconds
        expect(seen.uploads).toBe(5);
        expect(d.calls.uploads.length).toBeGreaterThan(0);
        // What is there is the file as it was at one moment, never two of its versions
        const cloud = inCloud('app.db')!;
        expect(readFileSync(local('app.db'), 'utf8').startsWith(cloud)).toBe(true);
        expect(cloud.endsWith('\n')).toBe(true);
        expect(readdirSync(engine.localRoot()).sort()).toEqual(['Kept.txt', 'app.db']); // No copy left behind
    });

    test('one written to every 20 seconds, quiet in between, is not uploaded over and over either', async () => {
        const seen = everyUpload(d, () => write('app.db'));
        await writing('app.db', 20 * SECOND, 30 * MINUTE);
        expect(seen.uploads).toBeLessThanOrEqual(6);
        expect(inCloud('app.db')).toBeDefined();
    });

    test('once it stops changing it uploads as it is, and later edits upload at once again', async () => {
        const seen = everyUpload(d, () => write('app.db'));
        await writing('app.db', 5 * SECOND, 40 * MINUTE);
        expect(engine.getStatus().keepsChanging).toEqual({ items: 1, name: 'app.db' });
        d.duringUploadRead(() => {}); // The app is closed
        for (let i = 0; i < 6; i++) await advance(MINUTE);
        expect(inCloud('app.db')).toBe(readFileSync(local('app.db'), 'utf8'));
        expect(engine.getStatus().keepsChanging).toBeNull();
        expect(stateDb.getItemByPath('app.db')?.syncStatus).toBe('synced');
        expect(looks).toEqual([]);

        const uploads = seen.uploads;
        write('app.db');
        await changed('app.db');
        await advance(5 * SECOND);
        expect(inCloud('app.db')).toBe(readFileSync(local('app.db'), 'utf8'));
        expect(seen.uploads).toBe(uploads);
    });

    test('one saved again just once as it uploaded is tried again as soon as before', async () => {
        writeFileSync(local('a.txt'), 'first');
        d.duringUploadRead(() => writeFileSync(local('a.txt'), 'second one'));
        await changed('a.txt');
        await advance(3 * SECOND);
        expect(inCloud('a.txt')).toBeUndefined();
        expect(engine.getStatus().keepsChanging).toBeNull(); // Nothing to say of it yet
        await changed('a.txt');
        await advance(3 * SECOND);
        expect(inCloud('a.txt')).toBe('second one');
    });

    test('with no room for a copy it waits as long between tries, and nothing mixed is kept', async () => {
        free = LOCAL_RESERVE_BYTES;
        const seen = everyUpload(d, () => write('app.db'));
        await writing('app.db', 5 * SECOND, 60 * MINUTE);
        expect(seen.uploads).toBe(5);
        expect(inCloud('app.db')).toBeUndefined();
        d.duringUploadRead(() => {});
        for (let i = 0; i < 6; i++) await advance(MINUTE);
        expect(inCloud('app.db')).toBe(readFileSync(local('app.db'), 'utf8'));
    });

    test('it is no failure: it shows as still to upload, and is told of once', async () => {
        everyUpload(d, () => write('app.db'));
        await writing('app.db', 5 * SECOND, 20 * MINUTE);
        await engine.reconcileNow();
        expect(engine.getStatus()).toMatchObject({ state: 'idle', lastError: null, keepsChanging: { items: 1, name: 'app.db' } });
        expect(engine.getStatus().stats.errorItems).toBe(0);
        expect(engine.itemStates('')!.children).toMatchObject({ 'app.db': { transfer: 'syncing' } });
        const said = stateDb.listActivity(200);
        expect(said.filter((entry) => entry.action === 'error')).toEqual([]);
        expect(said.filter((entry) => /changed while it was uploading/.test(entry.details ?? ''))).toHaveLength(1);
    });

    test('a sync pass alone, with no report of the writes, waits as long', async () => {
        const seen = everyUpload(d, () => write('app.db'));
        for (let t = 0; t < 60 * MINUTE; t += 10 * SECOND) {
            write('app.db');
            await engine.reconcileNow();
            offset += 10 * SECOND;
            looks = [];
        }
        expect(seen.uploads).toBeLessThanOrEqual(6);
        expect(engine.getStatus().lastError).toBeNull();
    }, 30_000); // 360 passes: 1.5 s, but more than bun's 5 s on a busy computer (#797)

    test('freeing up space never takes what it became since the copy that uploaded', async () => {
        await engine.stop();
        stateDb.setMeta('driveLayout', 'virtual');
        const files = path.join(tempDir, 'files');
        const now = () => Date.now() + offset;
        engine = new ProtonDriveSyncEngine(d.sdk, d.eventsManager, { isLoggedIn: () => true }, stateDb, d.logger as never, {
            backingDir: files,
            diskFree: async () => free,
            settle: { now, schedule: (run, delayMs) => (looks.push({ at: now() + delayMs, run }), () => {}) },
        });
        mkdirSync(files);
        writeFileSync(path.join(files, 'Kept.txt'), 'kept');
        await engine.reconcileNow();
        everyUpload(d, () => write('app.db'));
        await writing('app.db', 5 * SECOND, 30 * SECOND);
        const cloud = inCloud('app.db')!;
        const here = readFileSync(local('app.db'), 'utf8');
        expect(here.length).toBeGreaterThan(cloud.length); // Recorded as uploaded, and written to since
        d.duringUploadRead(() => {});
        await engine.setAvailability('app.db', 'free').catch(() => {});
        await engine.reconcileNow();
        const kept = existsSync(local('app.db')) ? readFileSync(local('app.db'), 'utf8') : inCloud('app.db');
        expect(kept).toBe(here);
    });

    test('deleted, it is no longer told of', async () => {
        everyUpload(d, () => write('app.db'));
        await writing('app.db', 5 * SECOND, 20 * MINUTE);
        expect(engine.getStatus().keepsChanging).not.toBeNull();
        unlinkSync(local('app.db'));
        await changed('app.db');
        expect(engine.getStatus().keepsChanging).toBeNull();
    });

    test('one an app keeps open through the drive goes once it is quiet, not an hour later', async () => {
        everyUpload(d, () => write('app.db'));
        writeFileSync(local('app.db'), 'begun\n');
        engine.driveWriting('app.db', false);
        await writing('app.db', 5 * SECOND, 40 * MINUTE);
        d.duringUploadRead(() => {}); // Still open, no longer written to
        for (let i = 0; i < 6; i++) await advance(MINUTE);
        expect(inCloud('app.db')).toBe(readFileSync(local('app.db'), 'utf8'));
    });
});

describe('uploadLocalFileToDrive from a copy (#702)', () => {
    const MB = 1024 * 1024;
    let d: ReturnType<typeof makeMockDrive>;
    let file: string;
    beforeEach(() => {
        d = makeMockDrive();
        file = path.join(tempDir, 'f.db');
        writeFileSync(file, 'A'.repeat(64));
    });
    const upload = (copyTo = path.join(tempDir, 'copy')) =>
        uploadLocalFileToDrive({ sdk: d.sdk, logger: d.logger as never, parentNode: d.root, localPath: file, copyTo });
    const overwrite = (text: string) => {
        const fd = openSync(file, 'r+');
        writeSync(fd, text, 0);
        closeSync(fd);
    };
    const inCloud = () => [...d.nodes.values()].find((n) => d.nameOf(n) === 'f.db')?.content as string | undefined;

    test('written to as it uploads, what it was when copied is kept, and it says so', async () => {
        d.duringUploadRead(() => {
            expect(readdirSync(tempDir)).toEqual(['f.db']); // The copy has no name anyone could find
            overwrite('B'.repeat(32));
        });
        expect(await upload()).toMatchObject({ status: 'uploaded', size: 64, changedSince: true });
        expect(inCloud()).toBe('A'.repeat(64));
        expect(readdirSync(tempDir)).toEqual(['f.db']);
    });

    test('left alone, it says it did not change', async () => {
        expect(await upload()).toMatchObject({ status: 'uploaded', changedSince: false });
    });

    test('written to all through the copying, nothing is sent and nothing is left', async () => {
        writeFileSync(file, Buffer.alloc(8 * MB, 'A'));
        let uploads = 0;
        d.duringUploadRead(() => void uploads++);
        let stop = false;
        const app = (async () => {
            for (let i = 0; !stop; i++) {
                overwrite(String(i));
                await Bun.sleep(0);
            }
        })();
        const error = await upload().catch((e) => e);
        stop = true;
        await app;
        expect(error).toBeInstanceOf(FileChangedWhileUploadingError);
        expect(uploads).toBe(0);
        expect(readdirSync(tempDir)).toEqual(['f.db']);
    });

    test('deleted as it uploads, nothing is kept in Proton Drive', async () => {
        d.duringUploadRead(() => unlinkSync(file));
        await expect(upload()).rejects.toMatchObject({ code: 'ENOENT' });
        expect(inCloud()).toBeUndefined();
    });

    test('where no copy can be made, the file itself is uploaded', async () => {
        expect(await upload(path.join(tempDir, 'missing', 'copy'))).toMatchObject({ status: 'uploaded' });
        expect(inCloud()).toBe('A'.repeat(64));
    });
});
