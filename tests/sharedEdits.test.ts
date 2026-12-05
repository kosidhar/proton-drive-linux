import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { createSharedEdits, isLocalOnlyName, type SharedEditsDeps } from '../src/daemon/sharedEdits';
import { formatConflictFileName } from '../src/sync/conflictResolver';
import { LOCAL_RESERVE_BYTES } from '../src/sync/syncEngine';
import { editorProton, removeDirs, T, withCache } from './helpers/sharedFixtures';

// Editing items shared with Editor access (#635): working copies, never in My files, uploaded from a queue of their own

afterEach(removeDirs);

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

// Proton as the queue sees it: each node's active version and folder, and every upload asked of it
function fakeUploads(cache: ReturnType<typeof withCache>) {
    const nodes = new Map<string, { parentUid?: string; activeRevision?: string } | null>([['uid-q1', { parentUid: 'plans', activeRevision: 'rev-1' }]]);
    const uploads: Array<{ parentUid: string; name: string; existingNodeUid?: string; content: string }> = [];
    const control = { gate: null as Promise<void> | null, fail: null as Error | null, taken: new Set<string>(), lasting: false };
    let made = 0;
    const deps = {
        async upload({ localPath, parentUid, name, existingNodeUid }) {
            const content = readFileSync(localPath, 'utf8');
            if (control.gate) await control.gate;
            if (control.fail) throw control.fail;
            if (!existingNodeUid && control.taken.has(name)) return 'taken';
            uploads.push({ parentUid, name, existingNodeUid, content });
            const nodeUid = existingNodeUid ?? `new-${++made}`;
            nodes.set(nodeUid, { parentUid, activeRevision: `rev-up-${uploads.length}` });
            return { nodeUid };
        },
        async getNode(uid) {
            return nodes.get(uid) ?? null;
        },
        downloadsDir: async () => join(dirname(cache.cacheDir), 'Downloads'),
        quietMs: 5,
        retryMs: [10, 20],
        lasting: () => control.lasting,
    } satisfies Partial<SharedEditsDeps>;
    return { nodes, uploads, control, deps };
}

function editing(over: Partial<SharedEditsDeps> = {}, cache = withCache({}, editorProton())) {
    const workDir = join(dirname(cache.cacheDir), 'shared-work');
    const proton = fakeUploads(cache);
    const notices: string[] = [];
    const make = () =>
        createSharedEdits({
            drive: cache.drive,
            workDir,
            now: () => cache.clock.now,
            freeBytes: async () => Number.MAX_SAFE_INTEGER,
            logger: quiet,
            notify: (title, body) => void notices.push(`${title}: ${body}`),
            ...proton.deps,
            ...over,
        });
    const downloads = join(dirname(cache.cacheDir), 'Downloads');
    const inDownloads = () => (existsSync(downloads) ? readdirSync(downloads).sort() : []);
    return { ...cache, workDir, edits: make(), restart: make, ...proton, notices, downloads, inDownloads };
}

// Saves a file through the drive as an app would: a write (a create where nothing is yet), then the close
async function save(e: ReturnType<typeof editing>, rel: string, content: string, edits = e.edits) {
    const made = await edits.write(rel, { truncate: true }).catch((err: { code?: string }) => {
        if (err.code === 'ENOENT') return edits.create(rel);
        throw err;
    });
    writeFileSync(made.path, content);
    edits.closed(rel);
}

const until = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(5);
    expect(done()).toBe(true);
};

const Q1 = 'Team/Plans/q1.txt';

describe('working copies of shared items (#635)', () => {
    test('a write makes one working copy from the version the app opened, never from a newer one', async () => {
        const e = editing();
        await e.drive.hydrate(Q1); // the app opens it: rev-1
        e.proton.children.plans[0].activeRevision = { uid: 'rev-2', claimedSize: 12, claimedModificationTime: T };
        e.drive.invalidate(); // the sharer saved meanwhile
        const one = await e.edits.write(Q1, { truncate: false });
        const two = await e.edits.write(Q1, { truncate: false });
        expect(two.path).toBe(one.path);
        expect(dirname(one.path)).toBe(e.workDir);
        expect(readFileSync(one.path, 'utf8')).toBe('hello world\n');
        expect(e.edits.pending()).toEqual([{ rel: Q1, nodeUid: 'uid-q1', baseRevision: 'rev-1' }]);
    });

    test('a truncating write downloads nothing, and starts from the version listed', async () => {
        const e = editing();
        const { path } = await e.edits.write(Q1, { truncate: true });
        expect(e.counter.fetches).toBe(0);
        expect(readFileSync(path, 'utf8')).toBe('');
        expect(e.edits.pending()).toEqual([{ rel: Q1, nodeUid: 'uid-q1', baseRevision: 'rev-1' }]);
    });

    test('a new file is a working copy, and a lock file is local-only', async () => {
        const e = editing();
        const made = await e.edits.create('Team/Plans/new.txt');
        expect(dirname(made.path)).toBe(e.workDir);
        await e.edits.create('Team/Plans/.~lock.q1.txt#');
        expect(e.edits.pending()).toEqual([{ rel: 'Team/Plans/new.txt', parentUid: 'plans' }]);
        await expect(e.edits.create(Q1)).rejects.toMatchObject({ code: 'EEXIST' });
        for (const name of ['.~lock.a.odt#', '.a.txt.swp', '.a.txt.swx', '.a.txt.swo', 'notes.txt~', 'x.part', 'a.crdownload', '.proton-drive-tmp-1']) {
            expect(isLocalOnlyName(name)).toBe(true);
        }
        for (const name of ['a.txt', '.goutputstream-ABC', 'lu123.tmp', '.git', 'swp']) expect(isLocalOnlyName(name)).toBe(false);
    });

    test("the listing shows working copies over Proton's entries", async () => {
        const e = editing();
        writeFileSync((await e.edits.write(Q1, { truncate: true })).path, 'changed!');
        await e.edits.create('Team/Plans/new.txt');
        await e.edits.create('Team/.~lock.x#');
        const shown = (rel: string) =>
            e.drive.children(rel).then((entries) => Object.fromEntries(e.edits.overlay(rel, entries).map((x) => [x.name, [x.size, x.writable]])));
        expect(await shown('Team/Plans')).toEqual({ 'q1.txt': [8, true], 'new.txt': [0, true] });
        expect((await shown('Team'))['.~lock.x#']).toEqual([0, true]);
        expect(e.edits.readPath(Q1)).toBe((await e.edits.write(Q1, { truncate: false })).path);
        expect(e.edits.readPath('Team/Plans/other.txt')).toBeNull();
    });

    test('the store survives a restart', async () => {
        const e = editing();
        const { path } = await e.edits.write(Q1, { truncate: true });
        await e.edits.create('Team/Plans/new.txt');
        const again = e.restart();
        expect(again.pending()).toEqual(e.edits.pending());
        expect(again.readPath(Q1)).toBe(path);
    });

    test('nothing is written outside the working folder, the backing store least of all', async () => {
        const e = editing();
        await e.edits.write(Q1, { truncate: false });
        await e.edits.create('Team/Plans/new.txt');
        expect(readdirSync(e.backing)).toEqual([]);
        expect(readdirSync(e.workDir).every((name) => name === 'edits.json' || /^[0-9a-f]{32}$/.test(name))).toBe(true);
    });

    test("a viewer's file or folder refuses a change with EROFS", async () => {
        const e = editing();
        await expect(e.edits.write('Report.pdf', { truncate: true })).rejects.toMatchObject({ code: 'EROFS' });
        const viewer = editing({}, withCache());
        await expect(viewer.edits.write(Q1, { truncate: true })).rejects.toMatchObject({ code: 'EROFS' });
        await expect(viewer.edits.create('Team/Plans/new.txt')).rejects.toMatchObject({ code: 'EROFS' });
        await expect(e.edits.write('Team/Notes.protondoc', { truncate: true })).rejects.toMatchObject({ code: 'EROFS' });
        expect(existsSync(e.workDir) ? readdirSync(e.workDir).filter((n) => n !== 'edits.json') : []).toEqual([]);
    });

    test('a write with too little free space is refused with ENOSPC', async () => {
        const e = editing({ freeBytes: async () => LOCAL_RESERVE_BYTES });
        await expect(e.edits.write(Q1, { truncate: false })).rejects.toMatchObject({ code: 'ENOSPC' });
        expect(e.edits.pending()).toEqual([]);
    });
});

describe('the upload queue of edits of shared items (#635)', () => {
    test('a closed edit uploads once as a new version, and its copy goes', async () => {
        const e = editing();
        await save(e, Q1, 'changed');
        await until(() => e.uploads.length === 1);
        expect(e.uploads).toEqual([{ parentUid: 'plans', name: 'q1.txt', existingNodeUid: 'uid-q1', content: 'changed' }]);
        await until(() => e.edits.pending().length === 0);
        expect(readdirSync(e.workDir).filter((n) => n !== 'edits.json')).toEqual([]);
        expect(e.drive.servedRevision('uid-q1')).toBe('rev-up-1'); // the next save starts from ours
    });

    test('two closes in the quiet time upload once', async () => {
        const e = editing({ quietMs: 40 });
        await save(e, Q1, 'one');
        await save(e, Q1, 'two');
        await until(() => e.uploads.length === 1);
        await Bun.sleep(60);
        expect(e.uploads.map((u) => u.content)).toEqual(['two']);
    });

    test('a save while the last one uploads goes up after it, from its version, never as a conflict', async () => {
        const e = editing();
        let open = () => {};
        e.control.gate = new Promise<void>((resolve) => (open = resolve));
        await save(e, Q1, 'first');
        await Bun.sleep(20); // the first upload is under way
        await save(e, Q1, 'second');
        e.control.gate = null;
        open();
        await until(() => e.uploads.length === 2);
        expect(e.uploads.map((u) => [u.content, u.existingNodeUid])).toEqual([
            ['first', 'uid-q1'],
            ['second', 'uid-q1'],
        ]);
        expect(e.notices).toEqual([]);
    });

    test('a version the sharer saved meanwhile keeps both: ours as a conflict copy, with a notice', async () => {
        const e = editing();
        e.nodes.set('uid-q1', { parentUid: 'plans', activeRevision: 'rev-9' });
        await save(e, Q1, 'ours');
        await until(() => e.uploads.length === 1);
        expect(e.uploads[0]).toMatchObject({ parentUid: 'plans', content: 'ours', existingNodeUid: undefined });
        expect(e.uploads[0].name).toStartWith('q1 (conflict');
        expect(e.notices).toHaveLength(1);
        expect(e.notices[0]).toContain(e.uploads[0].name);
    });

    test('a new file uploads into its folder, and a taken name keeps both', async () => {
        const e = editing();
        await save(e, 'Team/Plans/new.txt', 'hi');
        await until(() => e.uploads.length === 1);
        expect(e.uploads[0]).toEqual({ parentUid: 'plans', name: 'new.txt', existingNodeUid: undefined, content: 'hi' });

        e.control.taken.add('late.txt');
        await save(e, 'Team/Plans/late.txt', 'mine');
        await until(() => e.uploads.length === 2);
        expect(e.uploads[1].name).toStartWith('late (conflict');
    });

    test('offline: retried with backoff, and kept across a restart', async () => {
        const e = editing({ retryMs: [10_000] });
        e.control.fail = new Error('offline');
        await save(e, Q1, 'kept');
        await until(() => e.edits.all()[0]?.attempts === 1);
        expect(e.edits.pending()).toHaveLength(1);
        e.control.fail = null;
        const again = e.restart();
        await again.recover();
        await until(() => e.uploads.length === 1);
        expect(e.uploads[0].content).toBe('kept');
    });

    test('access lost, the share left or the item gone: saved to Downloads, with a notice', async () => {
        const e = editing();
        e.nodes.set('uid-q1', null);
        await save(e, Q1, 'rescued');
        await until(() => e.inDownloads().length === 1);
        expect(readFileSync(join(e.downloads, 'q1.txt'), 'utf8')).toBe('rescued');
        expect(e.notices[0]).toContain('Downloads');
        expect(e.edits.pending()).toEqual([]);

        e.control.fail = new Error('no access');
        e.control.lasting = true;
        await save(e, 'Team/Plans/new.txt', 'also');
        await until(() => e.inDownloads().length === 2);
        expect(e.uploads).toEqual([]);
    });

    test('a copy never closed goes to Downloads at start, never up', async () => {
        const e = editing();
        writeFileSync((await e.edits.write(Q1, { truncate: true })).path, 'half');
        const again = e.restart();
        await again.recover();
        expect(readFileSync(join(e.downloads, 'q1.txt'), 'utf8')).toBe('half');
        expect(again.pending()).toEqual([]);
        await Bun.sleep(30);
        expect(e.uploads).toEqual([]);
    });

    test('sign-out saves unsent edits to Downloads and empties the working folder', async () => {
        const e = editing({ retryMs: [10_000] });
        e.control.fail = new Error('offline');
        await save(e, Q1, 'unsent');
        await e.edits.create('Team/.~lock.x#');
        await until(() => e.edits.all().some((x) => x.attempts === 1));
        await e.edits.rescueAll();
        expect(e.inDownloads()).toEqual(['q1.txt']);
        expect(existsSync(e.workDir)).toBe(false);
        expect(e.edits.pending()).toEqual([]);
    });

    test("an edit Downloads can't take at sign-out is kept, and never uploads under the next account", async () => {
        let usable = false;
        const e = editing({ retryMs: [10_000] });
        const edits = e.restart();
        const later = createSharedEdits({
            drive: e.drive,
            workDir: e.workDir,
            now: () => 0,
            freeBytes: async () => Number.MAX_SAFE_INTEGER,
            logger: quiet,
            notify: () => {},
            ...e.deps,
            quietMs: 5,
            downloadsDir: async () => {
                if (!usable) throw new Error('no Downloads');
                return e.downloads;
            },
        });
        e.control.fail = new Error('offline');
        await save(e, Q1, 'unsent', later);
        await until(() => later.all()[0]?.attempts === 1);
        await later.rescueAll();
        e.control.fail = null;
        await later.drain();
        await Bun.sleep(30);
        expect(e.uploads).toEqual([]);
        usable = true;
        await later.recover();
        expect(e.inDownloads()).toEqual(['q1.txt']);
        expect(e.uploads).toEqual([]);
        expect(edits.pending()).toEqual([]);
    });

    test('local-only files never upload', async () => {
        const e = editing();
        await save(e, 'Team/Plans/.~lock.q1.txt#', 'lock');
        await Bun.sleep(30);
        expect(e.uploads).toEqual([]);
    });

    test('conflict copies are named as My files names them', () => {
        expect(formatConflictFileName('q1.txt')).toStartWith('q1 (conflict');
    });
});
