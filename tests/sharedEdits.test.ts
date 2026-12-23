import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { chmodSync } from 'node:fs';
import { ConnectionError, ServerError, ValidationError } from '@protontech/drive-sdk';
import { createSharedEdits, currentNode, isLocalOnlyName, uploadFailureLasts, withPendingEdits, type SharedEditsDeps } from '../src/daemon/sharedEdits';
import type { SharedWithMeService } from '../src/daemon/sharedWithMe';
import { formatConflictFileName } from '../src/sync/conflictResolver';
import { LOCAL_RESERVE_BYTES } from '../src/sync/syncEngine';
import { editorProton, removeDirs, T, withCache } from './helpers/sharedFixtures';

// Editing items shared with Editor access (#635): working copies, never in My files, uploaded from a queue of their own

afterEach(removeDirs);

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

// Proton as the queue sees it: each node's active version and folder, and every upload asked of it
function fakeUploads(cache: ReturnType<typeof withCache>) {
    const nodes = new Map<string, { parentUid?: string; activeRevision?: string } | null>([
        ['uid-q1', { parentUid: 'plans', activeRevision: 'rev-1' }],
        ['a', { activeRevision: 'rev-a' }], // shared on its own: Proton gives it no folder
    ]);
    const changes: unknown[][] = []; // renames, moves and new folders asked of Proton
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
        async renameNode(uid: string, name: string) {
            changes.push(['rename', uid, name]);
        },
        async moveNode(uid: string, parentUid: string) {
            changes.push(['move', uid, parentUid]);
        },
        async createFolder(parentUid: string, name: string) {
            changes.push(['mkdir', parentUid, name]);
            return { nodeUid: `folder-${name}` };
        },
        async trashNode(uid: string) {
            changes.push(['trash', uid]);
        },
        downloadsDir: async () => join(dirname(cache.cacheDir), 'Downloads'),
        quietMs: 5,
        noticeMs: 5,
        retryMs: [10, 20],
        lasting: () => control.lasting,
    } satisfies Partial<SharedEditsDeps>;
    return { nodes, uploads, control, deps, changes };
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
        for (const name of ['.~lock.a.odt#', '~$a.docx', '.a.txt.swp', '.a.txt.swx', '.a.txt.swo', 'notes.txt~', 'x.part', 'a.crdownload', '.proton-drive-tmp-1']) {
            expect(isLocalOnlyName(name)).toBe(true);
        }
        for (const name of ['#notes.txt#', '.notes.txt.kate-swp']) expect(isLocalOnlyName(name)).toBe(true); // emacs, Kate
        for (const name of ['a.txt', '.goutputstream-ABC', 'lu123.tmp', '.git', 'swp', '#', '#tag']) expect(isLocalOnlyName(name)).toBe(false);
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
        await until(() => readdirSync(e.workDir).filter((n) => n !== 'edits.json').length === 0); // the copy and its snapshot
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
        await until(() => e.notices.length === 1 && e.edits.pending().length === 0); // Both come after the file
        expect(e.inDownloads()).toHaveLength(1);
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

describe('renames, folders, deletes and the top, in shared items (#635)', () => {
    test("a gedit save (a temporary file renamed over the original) uploads as the original's new version", async () => {
        const e = editing({ quietMs: 50 });
        await e.drive.hydrate(Q1);
        const temp = 'Team/Plans/.goutputstream-ABC';
        writeFileSync((await e.edits.create(temp)).path, 'saved');
        e.edits.closed(temp);
        await e.edits.rename(temp, Q1);
        await until(() => e.uploads.length === 1);
        expect(e.uploads).toEqual([{ parentUid: 'plans', name: 'q1.txt', existingNodeUid: 'uid-q1', content: 'saved' }]);
        expect(e.changes).toEqual([]);
    });

    test('an emacs save (the original renamed to ~, a new file, the ~ deleted) is a new version, and no ~ reaches Proton', async () => {
        const e = editing();
        await e.drive.hydrate(Q1);
        const backup = 'Team/Plans/q1.txt~';
        await e.edits.rename(Q1, backup);
        const listed = async () => e.edits.overlay('Team/Plans', await e.drive.children('Team/Plans')).map((x) => x.name);
        expect(await listed()).toEqual(['q1.txt~']); // the original is out of the way, on this computer only
        expect(e.edits.aliasOf(backup)).toBe(Q1);
        await save(e, Q1, 'new content');
        await e.edits.remove(backup);
        await until(() => e.uploads.length === 1);
        expect(e.uploads[0]).toMatchObject({ existingNodeUid: 'uid-q1', content: 'new content' });
        expect(e.changes).toEqual([]);
        expect(await listed()).toEqual(['q1.txt']);
    });

    test("an emacs save of a file whose last save waits to upload goes up once, never renaming the sharer's file", async () => {
        const e = editing({ quietMs: 60 });
        await e.drive.hydrate(Q1);
        await save(e, Q1, 'v1'); // waits its quiet time
        await e.edits.rename(Q1, 'Team/Plans/q1.txt~');
        await save(e, Q1, 'v2');
        await e.edits.remove('Team/Plans/q1.txt~');
        await until(() => e.uploads.length === 1);
        await Bun.sleep(120);
        expect(e.uploads).toEqual([{ parentUid: 'plans', name: 'q1.txt', existingNodeUid: 'uid-q1', content: 'v2' }]);
        expect(e.changes).toEqual([]);
        expect(e.notices).toEqual([]);
    });

    test('a rename over an item you may only view is refused, and the new file kept', async () => {
        const e = editing({ quietMs: 10_000 });
        await e.edits.create('x.tmp'); // at the top, beside Team, which the owner may edit
        await expect(e.edits.rename('x.tmp', 'Report.pdf')).rejects.toMatchObject({ code: 'EROFS' });
        expect(e.edits.readPath('x.tmp')).not.toBeNull();
    });

    test('renames and moves within a share go to Proton; across shares EXDEV; of a top item EROFS', async () => {
        const e = editing();
        await e.drive.children('Team/Plans');
        await e.edits.rename(Q1, 'Team/Plans/q2.txt');
        await e.edits.rename('Team/Plans', 'Team/Plans 2026');
        await e.edits.rename(Q1, 'Team/q1.txt');
        expect(e.changes).toEqual([
            ['rename', 'uid-q1', 'q2.txt'],
            ['rename', 'plans', 'Plans 2026'],
            ['move', 'uid-q1', 'team'],
        ]);
        await expect(e.edits.rename(Q1, 'Elsewhere/q1.txt')).rejects.toMatchObject({ code: 'EXDEV' });
        await expect(e.edits.rename('Team', 'Team 2')).rejects.toMatchObject({ code: 'EROFS' });
        await expect(e.edits.rename(Q1, 'Team/Notes.protondoc')).rejects.toMatchObject({ code: 'EROFS' }); // a Proton item over another
    });

    test('a delete of a lock file or a new file never uploaded touches nothing in Proton', async () => {
        const e = editing({ quietMs: 10_000 });
        await e.edits.create('Team/Plans/.~lock.q1.txt#');
        await e.edits.create('Team/Plans/draft.txt');
        await e.edits.remove('Team/Plans/.~lock.q1.txt#');
        await e.edits.remove('Team/Plans/draft.txt');
        expect(e.edits.all()).toEqual([]);
        expect(readdirSync(e.workDir).filter((n) => n !== 'edits.json')).toEqual([]);
        expect(e.changes).toEqual([]);
    });

    test('a photo dropped at the top goes to Downloads with a notice; a save over a top file works', async () => {
        const proton = editorProton();
        proton.top.find((n) => n.uid === 'a').membership = { ...proton.top.find((n) => n.uid === 'a').membership, role: 'editor' };
        const e = editing({}, withCache({}, proton));
        await save(e, 'photo.jpg', 'pixels');
        await until(() => e.inDownloads().includes('photo.jpg') && e.notices.length > 0);
        expect(e.notices[0]).toContain("files can't be added to the top of Shared with me");
        expect(e.uploads).toEqual([]);

        writeFileSync((await e.edits.create('.goutputstream-T')).path, 'report v2');
        e.edits.closed('.goutputstream-T');
        await e.edits.rename('.goutputstream-T', 'Report.pdf');
        await until(() => e.uploads.length === 1);
        expect(e.uploads[0]).toMatchObject({ existingNodeUid: 'a', content: 'report v2' });
    });

    test('a new folder in a writable folder goes to Proton; at the top, or in a viewer folder, EROFS', async () => {
        const e = editing();
        await e.edits.mkdir('Team/Plans/Q2');
        expect(e.changes).toEqual([['mkdir', 'plans', 'Q2']]);
        await expect(e.edits.mkdir('New share')).rejects.toMatchObject({ code: 'EROFS' });
        const viewer = editing({}, withCache());
        await expect(viewer.edits.mkdir('Team/Q2')).rejects.toMatchObject({ code: 'EROFS' });
    });
});

test("the page counts each share's edits waiting to upload (#635)", async () => {
    const page = { list: async () => ({ invitations: [], items: [{ uid: 'team' }, { uid: 'a' }] }) } as unknown as SharedWithMeService;
    const edits = { pending: () => [{ rel: 'Team/Plans/q1.txt' }, { rel: 'Team/new.txt' }] };
    const names = async () => new Map([['team', 'Team'], ['a', 'Report.pdf']]);
    expect((await withPendingEdits(page, edits, names).list()).items).toEqual([{ uid: 'team', pendingEdits: 2 }, { uid: 'a' }] as never);
    expect((await withPendingEdits(page, { pending: () => [] }, names).list()).items).toEqual([{ uid: 'team' }, { uid: 'a' }] as never);
});

describe('the final review of editing shared items (#635)', () => {
    test("the version a save is checked against is Proton's, not the SDK's saved copy", async () => {
        const sdk = {
            getNode: async (uid: string) => {
                if (uid === 'gone') throw new ValidationError('Node not found');
                return { uid, parentUid: 'p', trashTime: uid === 'binned' ? new Date() : undefined, activeRevision: { uid: 'rev-1' } };
            },
            async *iterateRevisions() {
                yield { uid: 'rev-1', state: 'superseded' };
                yield { uid: 'rev-2', state: 'active' };
            },
        };
        expect(await currentNode(sdk as never, 'n')).toEqual({ parentUid: 'p', activeRevision: 'rev-2' });
        expect(await currentNode(sdk as never, 'binned')).toBeNull();
        expect(await currentNode(sdk as never, 'gone')).toBeNull();
    });

    test('a file shared on its own saves as a new version; a conflict on it goes to Downloads', async () => {
        const proton = editorProton();
        proton.top.find((n) => n.uid === 'a').membership = { ...proton.top.find((n) => n.uid === 'a').membership, role: 'editor' };
        const e = editing({}, withCache({}, proton));
        await save(e, 'Report.pdf', 'v2');
        await until(() => e.uploads.length === 1);
        expect(e.uploads[0]).toMatchObject({ existingNodeUid: 'a', content: 'v2' });

        e.nodes.set('a', { activeRevision: 'rev-sharer' });
        await save(e, 'Report.pdf', 'v3');
        await until(() => e.inDownloads().includes('Report.pdf'));
        await until(() => e.notices.length > 0); // sent a moment after the file lands (#677)
        expect(e.uploads).toHaveLength(1);
        expect(e.notices.at(-1)).toContain('Downloads');
    });

    test('a save cut short by a full disk goes to Downloads, never up', async () => {
        const e = editing();
        const made = await e.edits.write(Q1, { truncate: true });
        writeFileSync(made.path, 'half');
        e.edits.closed(made.token, { refused: true });
        await until(() => e.inDownloads().includes('q1.txt'));
        await Bun.sleep(30);
        expect(e.uploads).toEqual([]);
        expect(e.notices[0]).toContain('disk');
    });

    test("a close by the open's token reaches its edit after a rename (a save closed after its rename)", async () => {
        const e = editing();
        await e.drive.hydrate(Q1);
        const temp = 'Team/Plans/.QSaveFile-1';
        const made = await e.edits.create(temp);
        writeFileSync(made.path, 'saved');
        await e.edits.rename(temp, Q1);
        e.edits.closed(made.token);
        await until(() => e.uploads.length === 1);
        expect(e.uploads[0]).toMatchObject({ existingNodeUid: 'uid-q1', content: 'saved' });
    });

    test("a queue that can't write its store never takes the daemon down, nor loses the edit", async () => {
        const e = editing({ quietMs: 0 });
        await save(e, Q1, 'kept');
        // Before its upload runs: neither the snapshot can be made, nor the store written (a full disk, say)
        const copy = e.edits.fileOf(e.edits.all()[0]!);
        const store = join(e.workDir, 'edits.json');
        chmodSync(copy, 0o000);
        rmSync(store);
        mkdirSync(store);
        try {
            await Bun.sleep(30);
            await e.edits.drain();
        } finally {
            chmodSync(copy, 0o600);
            rmSync(store, { recursive: true });
        }
        expect(e.uploads).toEqual([]);
        expect(e.edits.pending()).toHaveLength(1);
    });

    test('mv -n onto an item answers EEXIST, and changes nothing', async () => {
        const e = editing({ quietMs: 10_000 });
        await e.edits.create('Team/Plans/draft.txt');
        await expect(e.edits.rename('Team/Plans/draft.txt', Q1, { noReplace: true })).rejects.toMatchObject({ code: 'EEXIST' });
        expect(e.edits.readPath('Team/Plans/draft.txt')).not.toBeNull();
    });
});

test('an expired session waits to be signed in again; no access is for good (#635)', () => {
    const status = (statusCode: number) => Object.assign(new ServerError('refused'), { statusCode });
    expect(uploadFailureLasts(status(401))).toBe(false);
    expect(uploadFailureLasts(status(500))).toBe(false);
    expect(uploadFailureLasts(new ConnectionError('offline'))).toBe(false);
    expect(uploadFailureLasts(status(403))).toBe(true);
    expect(uploadFailureLasts(status(404))).toBe(true);
});

describe('the disk reserve for edits of shared items (#656)', () => {
    test("an upload waits while the disk has no room for its snapshot, and the edit stays", async () => {
        const room = { free: Number.MAX_SAFE_INTEGER };
        const e = editing({ freeBytes: async () => room.free, retryMs: [10_000] });
        await save(e, Q1, 'kept');
        room.free = LOCAL_RESERVE_BYTES; // full by the time it uploads
        await until(() => e.edits.all()[0]?.attempts === 1);
        expect(e.uploads).toEqual([]);
        expect(e.edits.pending()).toHaveLength(1);
    });

    test('a working copy made from a download keeps the reserve too', async () => {
        let asked = 0;
        // Room before the download, none after it
        const e = editing({ freeBytes: async () => (++asked === 1 ? Number.MAX_SAFE_INTEGER : LOCAL_RESERVE_BYTES) });
        await expect(e.edits.write(Q1, { truncate: false })).rejects.toMatchObject({ code: 'ENOSPC' });
        expect(e.edits.pending()).toEqual([]);
    });
});

// Deleting items shared with Editor access (#654): to the sharer's trash, never for good, online only, and said
describe('deleting items shared with Editor access (#654)', () => {
    // Proton's trash takes an item out of its folder's listing
    function trashing(over: Partial<SharedEditsDeps> = {}) {
        const proton = editorProton();
        const e = editing({}, withCache({}, proton));
        const trashed: string[] = [];
        return { e, proton, trashed, edits: createWith(e, proton, trashed, over) };
    }
    function createWith(e: ReturnType<typeof editing>, proton: ReturnType<typeof editorProton>, trashed: string[], over: Partial<SharedEditsDeps> = {}) {
        return createSharedEdits({
            drive: e.drive,
            workDir: e.workDir,
            now: () => e.clock.now,
            freeBytes: async () => Number.MAX_SAFE_INTEGER,
            logger: quiet,
            notify: (title, body) => void e.notices.push(`${title}: ${body}`),
            ...e.deps,
            async trashNode(uid: string) {
                trashed.push(uid);
                for (const k of Object.keys(proton.children)) proton.children[k] = proton.children[k]!.filter((n) => n.uid !== uid);
            },
            ...over,
        });
    }

    test("a deleted file goes to the sharer's trash, leaves the listing, and the notice says they can restore it", async () => {
        const { e, trashed, edits } = trashing();
        await e.drive.children('Team/Plans');
        await edits.remove(Q1);
        expect(trashed).toEqual(['uid-q1']);
        expect((await e.drive.children('Team/Plans')).map((x) => x.name)).toEqual([]);
        await until(() => e.notices.length === 1);
        expect(e.notices[0]).toBe(
            "Moved to the sharer's trash: q1.txt is in the Proton Drive trash of the person who shared it with you. They can restore it from there.",
        );
    });

    test('several deletes at once make one notice', async () => {
        // A window long enough that a busy machine still makes the deletes in it (#677)
        const { e, trashed, edits } = trashing({ noticeMs: 300 });
        await edits.remove(Q1);
        await edits.remove('Team/Plans', { onlyIfEmpty: true });
        await expect(edits.remove('Team/Notes.protondoc', { trash: true })).rejects.toMatchObject({ code: 'EROFS' }); // a Doc
        expect(trashed).toEqual(['uid-q1', 'plans']);
        await until(() => e.notices.length === 1);
        await Bun.sleep(30);
        expect(e.notices).toEqual([
            "Moved to the sharer's trash: 2 items are in the Proton Drive trash of the person who shared them with you. They can restore them from there.",
        ]);
    });

    test('rmdir trashes an empty folder only: one with anything in it, on Proton or only here, is ENOTEMPTY', async () => {
        const { e, proton, trashed, edits } = trashing();
        await expect(edits.remove('Team/Plans', { onlyIfEmpty: true })).rejects.toMatchObject({ code: 'ENOTEMPTY' });
        // Listed empty here, but the sharer has added a file since: Proton is asked, and the folder stays
        const q1 = proton.children.plans!;
        proton.children.plans = [];
        e.drive.invalidate();
        expect(await e.drive.children('Team/Plans')).toEqual([]);
        proton.children.plans = q1;
        await expect(edits.remove('Team/Plans', { onlyIfEmpty: true })).rejects.toMatchObject({ code: 'ENOTEMPTY' });
        await edits.remove(Q1);
        await edits.create('Team/Plans/draft.txt');
        await expect(edits.remove('Team/Plans', { onlyIfEmpty: true })).rejects.toMatchObject({ code: 'ENOTEMPTY' });
        await edits.remove('Team/Plans/draft.txt');
        await edits.remove('Team/Plans', { onlyIfEmpty: true });
        expect(trashed).toEqual(['uid-q1', 'plans']);
        await expect(edits.remove('Team/Plans', { onlyIfEmpty: true })).rejects.toMatchObject({ code: 'ENOENT' });
        expect(e.changes).toEqual([]);
    });

    test("Move to Trash takes a folder whole; an unlink of a folder is EISDIR", async () => {
        const { trashed, edits } = trashing();
        await expect(edits.remove('Team/Plans')).rejects.toMatchObject({ code: 'EISDIR' });
        await edits.create('Team/Plans/.~lock.q1.txt#'); // an app's lock file goes with it
        await edits.remove('Team/Plans', { trash: true });
        expect(trashed).toEqual(['plans']);
        expect(edits.all()).toEqual([]);
    });

    test('an item with an edit waiting to upload, or a folder holding one, is EBUSY until it is uploaded', async () => {
        const { e, proton, trashed } = trashing();
        const edits = createWith(e, proton, trashed, { quietMs: 10_000 });
        await e.drive.hydrate(Q1);
        await save(e, Q1, 'v2', edits);
        await expect(edits.remove(Q1)).rejects.toMatchObject({ code: 'EBUSY' });
        await expect(edits.remove('Team/Plans', { trash: true })).rejects.toMatchObject({ code: 'EBUSY' });
        await edits.create('Team/new.txt');
        await expect(edits.remove('Team', { trash: true })).rejects.toMatchObject({ code: 'EROFS' }); // the top, below
        expect(trashed).toEqual([]);
        expect(edits.pending().map((p) => p.rel)).toEqual([Q1, 'Team/new.txt']);
    });

    test("what may only be viewed, a Doc, and the sharers' items at the top are EROFS; nothing is trashed", async () => {
        const { trashed, edits } = trashing();
        await expect(edits.remove('Team', { trash: true })).rejects.toMatchObject({ code: 'EROFS' });
        await expect(edits.remove('Report.pdf')).rejects.toMatchObject({ code: 'EROFS' });
        await expect(edits.remove('Team/Notes.protondoc')).rejects.toMatchObject({ code: 'EROFS' });
        const viewer = editing({ trashNode: async (uid) => void trashed.push(uid) }, withCache());
        await expect(viewer.edits.remove(Q1)).rejects.toMatchObject({ code: 'EROFS' });
        await expect(viewer.edits.remove('Team/Plans', { trash: true })).rejects.toMatchObject({ code: 'EROFS' });
        expect(trashed).toEqual([]);
    });

    test('offline a delete fails, and nothing is kept to delete later', async () => {
        const { e, proton, trashed } = trashing();
        let tries = 0;
        const edits = createWith(e, proton, trashed, {
            trashNode: async () => {
                tries++;
                throw new ConnectionError('offline');
            },
        });
        await expect(edits.remove(Q1)).rejects.toBeInstanceOf(ConnectionError);
        await Bun.sleep(50);
        expect(tries).toBe(1);
        expect(edits.all()).toEqual([]);
        expect(e.notices).toEqual([]);
        expect((await e.drive.children('Team/Plans')).map((x) => x.name)).toEqual(['q1.txt']);
    });

    test("Proton refusing the trash is EACCES, with Proton's reason", async () => {
        const { e, proton, trashed } = trashing();
        const edits = createWith(e, proton, trashed, {
            trashNode: async () => {
                throw new ValidationError('You do not have permission');
            },
        });
        await expect(edits.remove(Q1)).rejects.toMatchObject({ code: 'EACCES', message: expect.stringContaining('You do not have permission') });
    });
});
