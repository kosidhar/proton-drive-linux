import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { runVersionsCommand } from '../src/cli/versionsCommands';
import { startControlServer } from '../src/daemon/controlServer';
import { createVersionService, type VersionService, versionPlaces } from '../src/daemon/versions';
import { PIN_ROOT_ON_FIRST_SYNC } from '../src/sync/availabilityMigration';
import { formatVersionCopyName } from '../src/sync/conflictResolver';
import { LOCAL_RESERVE_BYTES, ProtonDriveSyncEngine } from '../src/sync/syncEngine';
import { SyncStateDatabase } from '../src/sync/syncStateDb';
import { roomyDisk, uploadAtOnce } from './helpers/engineOptions';
import { makeMockDrive } from './helpers/mockDrive';
import { clockDate } from './helpers/clockDate';

// A file's earlier versions: listed, restored and saved as a copy (#733)
describe.each(['plain', 'virtual'] as const)('version history, %s layout', (layout) => {
    let tempDir: string;
    let root: string; // As the user sees it
    let store: string; // Where the files are: the same in the plain layout
    let stateDb: SyncStateDatabase;
    let drive: ReturnType<typeof makeMockDrive>;
    let engine: ProtonDriveSyncEngine;
    let backups: Array<{ path: string; engine: ProtonDriveSyncEngine }>;
    let versions: VersionService;
    let free: number;
    let asked: string[]; // The folders whose disk was asked about
    let loggedIn: boolean;

    beforeEach(async () => {
        tempDir = await mkdtemp(path.join(tmpdir(), 'pdv-'));
        root = path.join(tempDir, 'ProtonDrive');
        store = layout === 'virtual' ? path.join(tempDir, 'files') : root;
        stateDb = new SyncStateDatabase(path.join(tempDir, 'state.sqlite'));
        stateDb.setMeta('driveLayout', layout);
        stateDb.updateSettings({ syncDir: root, notificationsEnabled: false, conflictStrategy: 'keep-both' });
        drive = makeMockDrive();
        engine = new ProtonDriveSyncEngine(drive.sdk, drive.eventsManager, { isLoggedIn: () => true }, stateDb, drive.logger as never, {
            ...uploadAtOnce,
            backingDir: path.join(tempDir, 'files'),
            diskFree: async (dir) => (asked.push(dir), free),
        });
        backups = [];
        free = 1e12;
        asked = [];
        loggedIn = true;
        versions = createVersionService({
            sdk: drive.sdk,
            placeOf: versionPlaces({
                engine,
                syncDir: () => root,
                backups: { folders: () => backups },
                inSharedFolder: (rel) => rel.startsWith('Shared with me/'),
            }),
        });
        drive.add('Docs/a.txt', 'first');
        drive.add('Docs/b.txt', 'other');
        engine.availability.setPin(drive.root.uid, 'pinned', false);
        await engine.start();
    });

    afterEach(async () => {
        await engine.stop();
        await quiet(engine);
        stateDb.close();
        await rm(tempDir, { recursive: true, force: true });
    });

    const at = (rel: string) => path.join(root, rel);
    const file = (rel: string) => path.join(store, rel);
    const read = (rel: string) => readFile(file(rel), 'utf8');
    // What is saved at a path the user is shown
    const saved = (shown: string) => read(path.relative(root, shown));
    let saves = 0;
    const editHere = async (content: string) => {
        await writeFile(file('Docs/a.txt'), content);
        saves += 1;
        await utimes(file('Docs/a.txt'), new Date(), new Date(Date.now() + saves * 5_000));
    };
    const saveHere = async (content: string) => {
        await editHere(content);
        await engine.reconcileNow();
        expect(drive.nodes.get(drive.uid('Docs/a.txt'))?.content).toBe(content);
    };
    const eventually = async (check: () => Promise<boolean> | boolean) => {
        for (let i = 0; i < 400; i += 1) {
            if (await check()) return true;
            await Bun.sleep(5);
        }
        return false;
    };
    // Until no pass runs, nor one queued behind it
    const quiet = async (its: ProtonDriveSyncEngine) => {
        const passes = its as unknown as { reconcileRunning: boolean };
        for (let i = 0; i < 1000 && passes.reconcileRunning; i += 1) await Bun.sleep(5);
    };
    const idOf = async (n: number, rel = 'Docs/a.txt') => (await versions.list(at(rel))).versions[n]!.id;

    test('lists them newest first, each with its time, size and author', async () => {
        await saveHere('second one');
        const listed = await versions.list(at('Docs/a.txt'));
        expect(listed.path).toBe(at('Docs/a.txt'));
        expect(listed.versions.map(({ size, current, by }) => ({ size, current, by }))).toEqual([
            { size: 10, current: true, by: 'user@proton.me' },
            { size: 5, current: false, by: 'user@proton.me' },
        ]);
        expect(Math.abs(listed.versions[1]!.savedAt - Date.now())).toBeLessThan(60_000);
    });

    test('a version this computer replaced a moment ago comes back at once, and the one it replaces stays', async () => {
        await saveHere('second');
        await versions.restore(at('Docs/a.txt'), await idOf(1));
        // By itself: no other sync is asked for
        expect(await eventually(async () => (await read('Docs/a.txt')) === 'first')).toBe(true);
        expect((await versions.list(at('Docs/a.txt'))).versions).toHaveLength(3);
        // And back again
        const { versions: now } = await versions.list(at('Docs/a.txt'));
        await versions.restore(at('Docs/a.txt'), now[1]!.id);
        expect(await eventually(async () => (await read('Docs/a.txt')) === 'second')).toBe(true);
        expect(await readdir(file('Docs'))).toHaveLength(2); // No conflict copy
        expect(drive.calls.trashed).toEqual([]);
    });

    test('going back while the version restored first still downloads ends at the one chosen last', async () => {
        await saveHere('second');
        const [second, first] = (await versions.list(at('Docs/a.txt'))).versions;
        const sdk = drive.sdk as unknown as { getFileRevisionDownloader(uid: string): Promise<unknown> };
        const download = sdk.getFileRevisionDownloader;
        let changed = false;
        sdk.getFileRevisionDownloader = async (uid) => {
            const downloader = await download(uid);
            if (!changed) {
                changed = true;
                await versions.restore(at('Docs/a.txt'), second!.id);
            }
            return downloader;
        };
        drive.calls.downloads.length = 0;
        await versions.restore(at('Docs/a.txt'), first!.id);
        expect(await eventually(() => drive.calls.downloads.length === 2)).toBe(true); // The first one, then the last
        await quiet(engine);
        expect(await read('Docs/a.txt')).toBe('second');
        // Replaced by an edit here after that, it is a late answer again
        const before = { ...drive.nodes.get(drive.uid('Docs/a.txt'))! };
        await saveHere('third');
        drive.nodes.set(before.uid, before);
        await engine.reconcileNow();
        expect(await read('Docs/a.txt')).toBe('third');
    });

    test('an edit here after going back before anything came down is not undone by a late answer', async () => {
        await saveHere('second');
        stateDb.updateSettings({ paused: true });
        await versions.restore(at('Docs/a.txt'), await idOf(1));
        await versions.restore(at('Docs/a.txt'), await idOf(1));
        const before = { ...drive.nodes.get(drive.uid('Docs/a.txt'))! };
        expect(before.content).toBe('second');
        await editHere('third');
        stateDb.updateSettings({ paused: false });
        await engine.reconcileNow();
        expect(drive.nodes.get(before.uid)?.content).toBe('third');
        drive.nodes.set(before.uid, before);
        await engine.reconcileNow();
        expect(await read('Docs/a.txt')).toBe('third');
    });

    test('an edit uploaded before the restored version came down is not undone when that version is answered late', async () => {
        await saveHere('second');
        await saveHere('third');
        stateDb.updateSettings({ paused: true });
        const now = { ...drive.nodes.get(drive.uid('Docs/a.txt'))! };
        await versions.restore(at('Docs/a.txt'), await idOf(2));
        const restored = { ...drive.nodes.get(now.uid)! };
        expect(restored.content).toBe('first');
        drive.nodes.set(now.uid, now); // Proton Drive still answers as before the restore
        await editHere('second'); // As an earlier version was
        stateDb.updateSettings({ paused: false });
        await engine.reconcileNow();
        expect(drive.nodes.get(now.uid)?.content).toBe('second');
        drive.nodes.set(now.uid, restored); // Then with the version restored, for a moment
        await engine.reconcileNow();
        expect(await read('Docs/a.txt')).toBe('second');
    });

    test('a change made elsewhere before the restored version came down is not undone when that version is answered late', async () => {
        await saveHere('second');
        const uid = drive.uid('Docs/a.txt');
        stateDb.updateSettings({ paused: true });
        await versions.restore(at('Docs/a.txt'), await idOf(1));
        const restored = { ...drive.nodes.get(uid)! };
        drive.edit('Docs/a.txt', 'third');
        const newest = { ...drive.nodes.get(uid)! };
        stateDb.updateSettings({ paused: false });
        await engine.reconcileNow();
        expect(await read('Docs/a.txt')).toBe('third');
        drive.nodes.set(uid, restored);
        await engine.reconcileNow();
        expect(await read('Docs/a.txt')).toBe('third');
        drive.nodes.set(uid, newest);
        await engine.reconcileNow();
        expect(await read('Docs/a.txt')).toBe('third');
    });

    test('a move of the files waits for a copy under way', async () => {
        await saveHere('second');
        const old = await idOf(1);
        const sdk = drive.sdk as unknown as { getFileRevisionDownloader(uid: string): Promise<unknown> };
        const download = sdk.getFileRevisionDownloader;
        let holding: Promise<string> | null = null;
        let made: string | null = null;
        sdk.getFileRevisionDownloader = async (uid) => {
            // As when the drive's folder is moved: the files may only move once nothing writes to them
            holding ??= engine.holdForMove().then(() => (made === null ? 'moved under it' : 'waited'));
            await Bun.sleep(60);
            return download(uid);
        };
        await versions.copy(at('Docs/a.txt'), old).then(
            ({ path: shown }) => (made = shown),
            () => (made = 'refused'),
        );
        expect(await holding!).toBe('waited');
        expect((await readdir(file('Docs'))).sort()).toEqual(['a.txt', 'b.txt']); // Refused once the move began, nothing left
        engine.releaseHold();
    });

    test('a copy whose folder is renamed meanwhile says so', async () => {
        await saveHere('second');
        const old = await idOf(1);
        const sdk = drive.sdk as unknown as { getFileRevisionDownloader(uid: string): Promise<unknown> };
        const download = sdk.getFileRevisionDownloader;
        sdk.getFileRevisionDownloader = async (uid) => {
            await rename(file('Docs'), file('Papers'));
            return download(uid);
        };
        await expect(versions.copy(at('Docs/a.txt'), old)).rejects.toThrow("Couldn't save the copy: its folder was moved or renamed meanwhile");
        await rename(file('Papers'), file('Docs')); // Before the watcher looks
    });

    test("another version's late answer is still told from a change", async () => {
        await saveHere('second');
        const before = { ...drive.nodes.get(drive.uid('Docs/a.txt'))! };
        await saveHere('third');
        const { versions: now } = await versions.list(at('Docs/a.txt'));
        await versions.restore(at('Docs/a.txt'), now[2]!.id); // 'first'
        expect(await eventually(async () => (await read('Docs/a.txt')) === 'first')).toBe(true);
        drive.nodes.set(before.uid, before); // The server answers with 'second' for a moment
        await engine.reconcileNow();
        expect(await read('Docs/a.txt')).toBe('first');
    });

    test('a file with changes that have not synced is kept in both versions', async () => {
        await saveHere('second');
        stateDb.updateSettings({ paused: true });
        await editHere('not synced yet');
        await versions.restore(at('Docs/a.txt'), await idOf(1));
        stateDb.updateSettings({ paused: false });
        await engine.reconcileNow();
        await engine.reconcileNow();
        const names = (await readdir(file('Docs'))).filter((name) => name.startsWith('a'));
        expect((await Promise.all(names.map((name) => read(`Docs/${name}`)))).sort()).toEqual(['first', 'not synced yet']);
        expect(await read('Docs/a.txt')).toBe('first');
    });

    test('a restore Proton Drive refuses changes nothing here', async () => {
        await saveHere('second');
        const id = await idOf(1);
        drive.failNext('restoreRevision');
        expect(versions.restore(at('Docs/a.txt'), id)).rejects.toThrow('offline');
        await Bun.sleep(20);
        await engine.reconcileNow();
        expect(await read('Docs/a.txt')).toBe('second');
    });

    test('a copy goes next to the file, over nothing, and syncs as a file of its own', async () => {
        await saveHere('second');
        const old = (await versions.list(at('Docs/a.txt'))).versions[1]!;
        const name = formatVersionCopyName('a.txt', new Date(old.savedAt));
        await writeFile(file(`Docs/${name}`), 'mine');
        const downloads = drive.calls.downloads.length;
        const made = await versions.copy(at('Docs/a.txt'), old.id);
        expect(made.path).toBe(at(`Docs/${formatVersionCopyName('a.txt', new Date(old.savedAt), 1)}`));
        expect(await saved(made.path)).toBe('first');
        expect(await read(`Docs/${name}`)).toBe('mine');
        expect(await read('Docs/a.txt')).toBe('second');
        expect(drive.calls.downloads.length - downloads).toBe(1);
        // By itself: no sync is asked for
        const inCloud = (name: string) => [...drive.nodes.values()].find((n) => drive.nameOf(n) === name)?.content;
        expect(await eventually(() => inCloud(path.basename(made.path)) === 'first')).toBe(true);
        await engine.reconcileNow();
        expect([inCloud(name), inCloud('a.txt'), drive.nodes.size]).toEqual(['mine', 'second', 6]); // With the root and Docs
        expect(drive.calls.restored).toEqual([]);
    });

    test('a copy takes no name an online-only file has', async () => {
        await saveHere('second');
        const old = (await versions.list(at('Docs/a.txt'))).versions[1]!;
        const taken = `Docs/${formatVersionCopyName('a.txt', new Date(old.savedAt))}`;
        drive.add(taken, 'in the cloud');
        await engine.reconcileNow();
        await engine.setAvailability(taken, 'free');
        expect(existsSync(file(taken))).toBe(false);
        const downloads = drive.calls.downloads.length;
        const made = await versions.copy(at('Docs/a.txt'), old.id);
        expect(made.path).not.toBe(at(taken));
        expect(drive.calls.downloads.length - downloads).toBe(1);
        await engine.reconcileNow();
        expect(drive.nodes.get(drive.uid(taken))?.content).toBe('in the cloud');
    });

    test('a copy never takes a name something got while it downloaded', async () => {
        await saveHere('second');
        const old = (await versions.list(at('Docs/a.txt'))).versions[1]!;
        const named = (n: number) => `Docs/${formatVersionCopyName('a.txt', new Date(old.savedAt), n)}`;
        const meanwhile = [
            () => writeFile(file(named(0)), 'saved meanwhile'),
            async () => {
                engine.remoteIndex.upsert({ ...engine.remoteIndex.getByPath('Docs/a.txt')!, uid: 'vol~new', relPath: named(1), name: path.basename(named(1)) });
            },
        ];
        const sdk = drive.sdk as unknown as { getFileRevisionDownloader(uid: string): Promise<unknown> };
        const download = sdk.getFileRevisionDownloader;
        sdk.getFileRevisionDownloader = async (uid) => {
            await meanwhile.shift()?.();
            return download(uid);
        };
        const made = await versions.copy(at('Docs/a.txt'), old.id);
        expect(made.path).toBe(at(named(2)));
        expect(await read(named(0))).toBe('saved meanwhile');
        expect(existsSync(file(named(1)))).toBe(false);
        expect((await readdir(file('Docs'))).filter((name) => name.startsWith('.'))).toEqual([]);
    });

    test('an online-only file is restored in the cloud, and stays online only', async () => {
        await saveHere('second one');
        await engine.setAvailability('Docs/a.txt', 'free');
        await versions.restore(at('Docs/a.txt'), await idOf(1));
        expect(await eventually(() => engine.remoteIndex.getByPath('Docs/a.txt')?.size === 5)).toBe(true);
        expect(existsSync(file('Docs/a.txt'))).toBe(false);
        const made = await versions.copy(at('Docs/a.txt'), await idOf(1));
        expect(await saved(made.path)).toBe('second one');
    });

    test('says why it has none to show, and touches nothing', async () => {
        await saveHere('second');
        await writeFile(file('Docs/new.txt'), 'x');
        await engine.setAvailability('Docs/b.txt', 'hide');
        for (const [file, why] of [
            [path.join(tempDir, 'elsewhere.txt'), 'Not in Proton Drive'],
            [`${root}2/a.txt`, 'Not in Proton Drive'],
            [at('Docs'), 'Only files have versions'],
            [root, 'Only files have versions'],
            [at('Docs/missing.txt'), 'Not in Proton Drive yet'],
            [at('Docs/b.txt'), 'Hidden from this computer'],
            [at('Shared with me/a.txt'), 'Shared with you'],
        ] as const) {
            await expect(versions.list(file)).rejects.toThrow(why);
        }
        await expect(versions.restore(at('Docs/a.txt'), await idOf(0))).rejects.toThrow('already the current version');
        await expect(versions.restore(at('Docs/a.txt'), `${drive.uid('Docs/b.txt')}~rev1`)).rejects.toThrow("isn't there any more");
        await chmod(file('Docs'), 0o500);
        await expect(versions.copy(at('Docs/a.txt'), await idOf(1))).rejects.toThrow("Couldn't save the copy: you don't have permission");
        await chmod(file('Docs'), 0o700);
        free = 1_000;
        asked = [];
        await expect(versions.copy(at('Docs/a.txt'), await idOf(1))).rejects.toThrow("Not enough room on this computer's disk");
        // Room as it began, but not to its end (#771)
        const real = (drive.sdk as any).getFileRevisionDownloader;
        (drive.sdk as any).getFileRevisionDownloader = async (_uid: string, signal?: AbortSignal) => ({
            downloadToStream: (_to: WritableStream, onProgress?: (bytes: number) => void) => {
                free = LOCAL_RESERVE_BYTES - 1;
                onProgress?.(70_000_000);
                const stopped = new Promise<never>((_, reject) => signal?.addEventListener('abort', () => reject(new Error('Operation aborted'))));
                return { completion: () => Promise.race([stopped, Bun.sleep(500)]) };
            },
        });
        free = 1e12;
        await expect(versions.copy(at('Docs/a.txt'), await idOf(1))).rejects.toThrow("Not enough room on this computer's disk");
        expect(engine.getStatus().diskFull).not.toBeNull();
        (drive.sdk as any).getFileRevisionDownloader = real;
        expect(new Set(asked)).toEqual(new Set([store]));
        free = 5_000_000_000 + 5; // Just enough, twice: the first no longer counts once it is saved
        for (let i = 0; i < 2; i += 1) await versions.copy(at('Docs/a.txt'), await idOf(1));
        expect(drive.calls.restored).toEqual([]);
    });

    test("a file in a backed-up folder is that folder's", async () => {
        const docs = path.join(tempDir, 'Documents');
        await mkdir(docs);
        const other = makeMockDrive();
        const records = new SyncStateDatabase(path.join(tempDir, 'docs.sqlite'), { settingsOf: stateDb });
        records.setMeta('syncDir', docs);
        records.setMeta(PIN_ROOT_ON_FIRST_SYNC, '1');
        const its = new ProtonDriveSyncEngine(other.sdk, other.eventsManager, { isLoggedIn: () => true }, records, other.logger as never, {
            ...uploadAtOnce,
            ...roomyDisk,
            backup: { cloudRoot: async () => other.root, localProblem: () => (existsSync(docs) ? null : 'It is missing') },
        });
        backups = [{ path: docs, engine: its }];
        try {
            other.add('tax.txt', 'old');
            await its.start();
            await writeFile(path.join(docs, 'tax.txt'), 'new!');
            await its.reconcileNow();
            const service = createVersionService({
                sdk: other.sdk,
                placeOf: versionPlaces({ engine, syncDir: () => root, backups: { folders: () => backups }, inSharedFolder: () => false }),
            });
            const listed = await service.list(path.join(docs, 'tax.txt'));
            expect(listed.versions.map((v) => v.size)).toEqual([4, 3]);
            const made = await service.copy(path.join(docs, 'tax.txt'), listed.versions[1]!.id);
            expect(path.dirname(made.path)).toBe(docs);
            await service.restore(path.join(docs, 'tax.txt'), listed.versions[1]!.id);
            expect(await eventually(async () => (await readFile(path.join(docs, 'tax.txt'), 'utf8')) === 'old')).toBe(true);
            // Its disk unplugged: no folder is made in its place
            await rm(docs, { recursive: true });
            await expect(service.copy(path.join(docs, 'tax.txt'), listed.versions[1]!.id)).rejects.toThrow(/^Proton Drive's files are missing from/);
            expect(existsSync(docs)).toBe(false);
        } finally {
            await its.stop();
            await quiet(its);
            records.close();
        }
    });

    test('names a copy after its version, within what a file name may be', () => {
        const when = clockDate(2026, 10, 2, 9, 5);
        expect(formatVersionCopyName('report.pdf', when)).toBe('report (version of 2 Nov 2026 09-05).pdf');
        expect(formatVersionCopyName('Makefile', when, 2)).toBe('Makefile (version of 2 Nov 2026 09-05)-2');
        expect(Buffer.byteLength(formatVersionCopyName(`${'é'.repeat(125)}.pdf`, when, 1))).toBeLessThanOrEqual(255);
    });

    describe('protondrive versions', () => {
        let server: { stop(): void };
        let socketPath: string;
        let out: string[];
        const spies: Array<{ mockRestore(): void }> = [];
        const run = (args: string[], confirm?: (question: string) => Promise<boolean>, cwd = at('Docs')) => {
            out = [];
            return runVersionsCommand(args, { socketPath, cwd, confirm });
        };

        beforeEach(async () => {
            socketPath = path.join(tempDir, 'run', 'c.sock');
            server = await startControlServer({
                socketPath,
                engine: engine as never,
                versions,
                shareSignedIn: () => loggedIn,
                fileManager: { root: () => ({ syncDir: root, mode: 'folder', mounted: true }), states: () => null, events: engine.stateEvents } as never,
            });
            for (const method of ['log', 'error'] as const) {
                spies.push(spyOn(console, method).mockImplementation((line: string) => void out.push(line)));
            }
        });

        afterEach(() => {
            while (spies.length) spies.pop()!.mockRestore();
            server.stop();
        });

        test('lists, restores after asking, and saves a copy', async () => {
            await saveHere('second');
            expect(await run(['list', 'a.txt'])).toBe(0);
            expect(out).toHaveLength(2);
            expect(out[0]).toContain('current');
            const id = out[1]!.split(' ')[0]!;
            let asked = '';
            const answer = (yes: boolean) => async (question: string) => {
                asked = question;
                return yes;
            };
            expect(await run(['restore', 'a.txt', id], answer(false))).toBe(1);
            expect(asked).toMatch(/a\.txt.*version of \d+ \w+ \d{4}/);
            expect(drive.calls.restored).toEqual([]);
            expect(await run(['copy', at('Docs/a.txt'), id])).toBe(0);
            expect(out.join('\n')).toContain('(version of');
            expect(await run(['restore', '/my-files/Docs/a.txt', id], answer(true))).toBe(0);
            expect(drive.calls.restored).toHaveLength(1);
            expect(await eventually(async () => (await read('Docs/a.txt')) === 'first')).toBe(true);
        });

        test('restores nothing without an answer, unless told --yes', async () => {
            await saveHere('second');
            await run(['list', 'a.txt']);
            const id = out[1]!.split(' ')[0]!;
            expect(await run(['restore', 'a.txt', id])).toBe(1);
            expect(out.join('\n')).toContain('--yes');
            expect(drive.calls.restored).toEqual([]);
            expect(await run(['restore', 'a.txt', id, '--yes'])).toBe(0);
            expect(drive.calls.restored).toHaveLength(1);
        });

        test('says what is wrong', async () => {
            expect(await run([])).toBe(1);
            expect(out.join('\n')).toContain('Usage');
            expect(await run(['restore', 'a.txt'])).toBe(1);
            expect(await run(['list', 'a.txt', 'more'])).toBe(1);
            expect(await run(['copy', 'a.txt', 'nope'])).toBe(1);
            expect(out.join('\n')).toContain('No version');
            // One id that could be two versions names neither
            await saveHere('second');
            expect(await run(['copy', 'a.txt', 'rev'])).toBe(1);
            expect(out.join('\n')).toContain('more than one');
            loggedIn = false;
            expect(await run(['list', 'a.txt'])).toBe(1);
            expect(out.join('\n')).toContain('Sign in');
            server.stop();
            expect(await run(['list', 'a.txt'])).toBe(2);
        });

        test('the routes take a full path and a version, and nothing else', async () => {
            const ask = (route: string, init: RequestInit = {}) =>
                fetch(`http://localhost${route}`, { ...init, unix: socketPath } as RequestInit & { unix: string });
            expect((await ask('/versions')).status).toBe(400);
            expect(await (await ask('/versions?path=Docs/a.txt')).json()).toEqual({ error: 'path must be the full path of a file' });
            expect((await ask('/versions/restore')).status).toBe(405);
            expect((await ask('/versions/restore', { method: 'POST', body: 'x' })).status).toBe(400);
            expect((await ask('/versions/restore', { method: 'POST', body: JSON.stringify({ path: at('Docs/a.txt') }) })).status).toBe(400);
            expect((await ask('/versions/other')).status).toBe(404);
            expect(drive.calls.restored).toEqual([]);
        });
    });
});
