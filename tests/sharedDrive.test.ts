import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { NodeType } from '@protontech/drive-sdk';

import { cacheFileName, createSharedDrive, forgetSharedCache, refreshingShared, sharedCacheDir, sharedRootName, sweepAndTell, withDrivePaths, type SharedDriveDeps } from '../src/daemon/sharedDrive';
import type { SharedWithMeService } from '../src/daemon/sharedWithMe';
import { LOCAL_RESERVE_BYTES } from '../src/sync/syncEngine';

// The read-only Shared with me folder of the virtual drive (#629): what others share with the owner, listed live

const DOC = 'application/vnd.proton.doc';
const T = new Date('2026-02-01T10:00:00Z');
const ok = <T>(value: T) => ({ ok: true as const, value });
const shared = (day: string) => ({ role: 'viewer', inviteTime: new Date(`2026-01-${day}T00:00:00Z`), sharedBy: ok('ann@proton.me') });

function file(uid: string, name: string, over: Record<string, unknown> = {}) {
    return {
        uid,
        name: ok(name),
        type: NodeType.File,
        modificationTime: new Date('2025-01-01T00:00:00Z'),
        activeRevision: { uid: `rev-${uid}`, claimedSize: 12, claimedModificationTime: T },
        ...over,
    };
}
const folder = (uid: string, name: string, over: Record<string, unknown> = {}) => ({
    uid,
    name: ok(name),
    type: NodeType.Folder,
    modificationTime: T,
    ...over,
});

// The fake Proton: what is shared at the top, each folder's children, and a switch to make every call fail
function fakeProton() {
    const top: any[] = [
        file('b', 'Report.pdf', { membership: shared('02'), activeRevision: { uid: 'rev-b', claimedSize: 2, claimedModificationTime: T } }),
        file('a', 'Report.pdf', { membership: shared('01'), activeRevision: { uid: 'rev-a', claimedSize: 1, claimedModificationTime: T } }),
        file('c', '..', { membership: shared('01') }),
        file('d', '', { name: { ok: false, error: new Error('cannot decrypt') }, membership: shared('01') }),
        folder('team', 'Team', { membership: shared('03') }),
    ];
    const children: Record<string, any[]> = {
        team: [file('vol~notes', 'Notes', { mediaType: DOC }), folder('plans', 'Plans')],
        plans: [file('uid-q1', 'q1.txt', { activeRevision: { uid: 'rev-1', claimedSize: 12, claimedModificationTime: T } })],
    };
    const calls = { top: 0, folders: new Map<string, number>() };
    // gate: while set, every call waits for it (Proton slow)
    const state = { fail: false, gate: null as Promise<void> | null };
    // Each call answers with what was shared, and waits for the gate that was set, when it began
    const seen = new Map<string, any>();
    const sdk = {
        async *iterateSharedWithMeNodeUids() {
            calls.top++;
            const gate = state.gate;
            const uids = top.map((n) => (seen.set(n.uid, n), n.uid));
            await Bun.sleep(1);
            if (gate) await gate;
            if (state.fail) throw new Error('offline');
            yield* uids;
        },
        async *iterateNodes(uids: string[]) {
            for (const uid of uids) yield top.find((n) => n.uid === uid) ?? seen.get(uid) ?? { missingUid: uid };
        },
        async *iterateFolderChildren(parent: string | { uid: string }) {
            const uid = typeof parent === 'string' ? parent : parent.uid;
            calls.folders.set(uid, (calls.folders.get(uid) ?? 0) + 1);
            const gate = state.gate;
            await Bun.sleep(1);
            if (gate) await gate;
            if (state.fail) throw new Error('offline');
            yield* children[uid] ?? [];
        },
    };
    return { top, children, calls, state, sdk };
}

function makeDrive(over: Partial<SharedDriveDeps> = {}, proton = fakeProton()) {
    const clock = { now: Date.parse('2026-03-01T00:00:00Z') };
    const quiet = { debug() {}, info() {}, warn() {}, error() {} };
    const drive = createSharedDrive({
        sdk: proton.sdk as any,
        now: () => clock.now,
        cacheDir: '/nonexistent/shared-cache',
        fetchFile: async () => {
            throw new Error('no downloads here');
        },
        freeBytes: async () => Number.MAX_SAFE_INTEGER,
        blockedApps: () => [],
        downloadStarted: () => {},
        logger: quiet,
        ...over,
    });
    return { drive, clock, proton };
}

// Proton slow: a folder seen before answers at once, and an open or a change on the page waits for Proton
const slow = (proton: ReturnType<typeof fakeProton>) => {
    let open = () => {};
    proton.state.gate = new Promise<void>((resolve) => (open = resolve));
    return () => {
        proton.state.gate = null;
        open();
    };
};
const waits = async <T>(p: Promise<T>) => (await Promise.race([p.then(() => false), Bun.sleep(50).then(() => true)]));

describe('the Shared with me folder: names and listings (#629)', () => {
    test('the folder is named Shared with me, or numbered when the top level has that name', () => {
        expect(sharedRootName(new Set(['Documents']))).toBe('Shared with me');
        expect(sharedRootName(new Set(['Shared with me']))).toBe('Shared with me (1)');
        expect(sharedRootName(new Set(['Shared with me', 'Shared with me (1)']))).toBe('Shared with me (2)');
    });

    test('the top lists shared items by name, numbering duplicates by share date then uid, leaving out bad names', async () => {
        const { drive } = makeDrive();
        const entries = await drive.children('');
        expect(entries.map((e) => e.name).sort()).toEqual(['Report (1).pdf', 'Report.pdf', 'Team']);
        // a, shared first, keeps the plain name
        expect(entries.find((e) => e.name === 'Report.pdf')?.size).toBe(1);
        expect(entries.find((e) => e.name === 'Report (1).pdf')?.size).toBe(2);
    });

    test('an item shared with no date (inherited) comes after the dated ones, then by uid', async () => {
        const proton = fakeProton();
        proton.top.push(file('0', 'Report.pdf', { activeRevision: { uid: 'r0', claimedSize: 7, claimedModificationTime: T } }));
        const { drive } = makeDrive({}, proton);
        const entries = await drive.children('');
        expect(entries.find((e) => e.name === 'Report (2).pdf')?.size).toBe(7);
    });

    test("each top item's name in the folder, by uid: numbered as listed, bad names left out (#636)", async () => {
        const { drive } = makeDrive();
        expect(await drive.topNames()).toEqual(new Map([['a', 'Report.pdf'], ['b', 'Report (1).pdf'], ['team', 'Team']]));
    });

    test("an Editor share's items are writable, a Viewer's not, inherited follows the folder (#635)", async () => {
        const proton = fakeProton();
        proton.top.find((n) => n.uid === 'team').membership = { ...shared('03'), role: 'editor' };
        for (const n of [...proton.children.team, ...proton.children.plans]) n.directRole = 'inherited';
        const { drive } = makeDrive({}, proton);
        const writable = async (rel: string) => Object.fromEntries((await drive.children(rel)).map((e) => [e.name, e.writable === true]));
        expect(await writable('')).toEqual({ 'Report.pdf': false, 'Report (1).pdf': false, Team: true });
        expect(await writable('Team')).toEqual({ 'Notes.protondoc': false, Plans: true }); // a Doc stays browser-only
        expect(await writable('Team/Plans')).toEqual({ 'q1.txt': true });
        expect((await drive.item('Team/Plans/q1.txt', false))?.role).toBe('editor');
        expect(await drive.item('', false)).toBeNull();
    });

    test("a role it can't work out is read-only (#635)", async () => {
        const proton = fakeProton();
        proton.top.find((n) => n.uid === 'team').membership = { ...shared('03'), role: 'admin' };
        proton.children.team[1].directRole = 'viewer'; // Plans: given as Viewer below an Admin share
        const { drive } = makeDrive({}, proton);
        expect((await drive.children('Team')).find((e) => e.name === 'Plans')?.writable).toBeUndefined();
        // q1.txt says no role at all: read-only
        expect((await drive.children('Team/Plans'))[0]?.writable).toBeUndefined();
        expect((await drive.item('Team/Plans/q1.txt', false))?.role).toBeNull();
    });

    test('a folder lists its children, files with size and time, every entry marked shared', async () => {
        const { drive } = makeDrive();
        const entries = await drive.children('Team/Plans');
        expect(entries).toContainEqual({ name: 'q1.txt', type: 'file', size: 12, mtimeMs: T.getTime(), shared: true });
        const top = await drive.children('');
        expect(top.find((e) => e.name === 'Team')).toEqual({ name: 'Team', type: 'folder', size: 0, mtimeMs: T.getTime(), shared: true });
        expect([...entries, ...top].every((e) => e.shared)).toBe(true);
    });

    test('a Doc is a read-only placeholder, as in My files, and a real item of its name wins', async () => {
        const { drive, proton } = makeDrive();
        const [doc] = await drive.children('Team');
        expect(doc.name).toBe('Notes.protondoc');
        expect(doc.placeholder?.kind).toBe('doc');
        expect(doc.size).toBe(Buffer.byteLength(doc.placeholder!.content));

        proton.children.team.push(file('real', 'Notes.protondoc'));
        drive.invalidate();
        const again = (await drive.children('Team')).filter((e) => e.name === 'Notes.protondoc');
        expect(again).toHaveLength(1);
        expect(again[0].placeholder).toBeUndefined();
    });

    test('a listing is reused for 60 s, then fetched again', async () => {
        const { drive, clock, proton } = makeDrive();
        await drive.children('');
        clock.now += 59_000;
        await drive.children('');
        expect(proton.calls.top).toBe(1);
        clock.now += 2_000;
        await drive.children('');
        await Bun.sleep(5);
        expect(proton.calls.top).toBe(2);
    });

    test('an expired listing answers at once while Proton is asked again; the next has what changed', async () => {
        const { drive, clock, proton } = makeDrive();
        await drive.children('');
        clock.now += 61_000;
        const release = slow(proton);
        proton.top.push(file('n', 'New.txt', { membership: shared('04') }));
        const now = drive.children('');
        expect(await waits(now)).toBe(false);
        expect((await now).map((e) => e.name)).not.toContain('New.txt');
        release();
        await Bun.sleep(10);
        expect((await drive.children('')).map((e) => e.name)).toContain('New.txt');
        expect(proton.calls.top).toBe(2);
    });

    test('after invalidate (a share accepted or left), the next listing waits for Proton', async () => {
        const { drive, proton } = makeDrive();
        await drive.children('');
        drive.invalidate();
        const release = slow(proton);
        proton.top.push(file('n', 'New.txt', { membership: shared('04') }));
        const next = drive.children('');
        expect(await waits(next)).toBe(true);
        release();
        expect((await next).map((e) => e.name)).toContain('New.txt');
    });

    test('concurrent listings of one folder share one fetch', async () => {
        const { drive, proton } = makeDrive();
        const [one, two] = await Promise.all([drive.children('Team'), drive.children('Team')]);
        expect(one).toEqual(two);
        expect(proton.calls.top).toBe(1);
        expect(proton.calls.folders.get('team')).toBe(1);
    });

    test('a failed fetch serves the last good listing, else throws', async () => {
        const { drive, clock, proton } = makeDrive();
        const before = await drive.children('Team/Plans');
        clock.now += 61_000;
        proton.state.fail = true;
        expect(await drive.children('Team/Plans')).toEqual(before);

        const fresh = makeDrive();
        fresh.proton.state.fail = true;
        await expect(fresh.drive.children('')).rejects.toMatchObject({ code: 'EIO' });
    });

    test('a path that is not there throws ENOENT, and a file is not a folder', async () => {
        const { drive } = makeDrive();
        await expect(drive.children('Nope')).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(drive.children('Team/../Team')).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(drive.children('Report.pdf')).rejects.toMatchObject({ code: 'ENOTDIR' });
    });

    test('invalidate drops every listing, even one being fetched', async () => {
        const { drive, proton } = makeDrive();
        await drive.children('');
        drive.invalidate();
        await drive.children('');
        expect(proton.calls.top).toBe(2);

        drive.invalidate();
        const during = drive.children('');
        for (let i = 0; i < 100 && proton.calls.top < 3; i++) await Promise.resolve();
        expect(proton.calls.top).toBe(3); // the fetch is under way
        drive.invalidate();
        await during;
        await drive.children('');
        expect(proton.calls.top).toBe(4);
    });

    test('a fetch that ends late never replaces a listing from a fetch that began after it (#631)', async () => {
        const { drive, clock, proton } = makeDrive();
        const release = slow(proton);
        const old = drive.children(''); // began while Team was shared
        for (let i = 0; i < 100 && proton.calls.top < 1; i++) await Promise.resolve();
        drive.invalidate(); // the owner left Team
        proton.top.splice(proton.top.findIndex((n) => n.uid === 'team'), 1);
        proton.state.gate = null;
        expect((await drive.children('')).map((e) => e.name)).not.toContain('Team');
        release();
        await old;

        clock.now += 61_000;
        proton.state.fail = true;
        expect((await drive.children('')).map((e) => e.name)).not.toContain('Team');
        await Bun.sleep(5);
        expect((await drive.children('')).map((e) => e.name)).not.toContain('Team');
    });
});

const dirs: string[] = [];
afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

// A drive with a real cache folder, a backing folder next to it that nothing may touch, and a fake download that
// writes the bytes and counts itself
function withCache(over: Partial<SharedDriveDeps> = {}) {
    const root = mkdtempSync(join(tmpdir(), 'shared-drive-'));
    dirs.push(root);
    const cacheDir = join(root, 'shared-cache');
    const backing = join(root, 'backing');
    mkdirSync(backing);
    const counter = { fetches: 0, fail: false, gate: null as Promise<void> | null };
    const made = makeDrive({
        cacheDir,
        fetchFile: async (_node, toPath) => {
            counter.fetches++;
            await Bun.sleep(2);
            if (counter.gate) await counter.gate;
            await mkdir(dirname(toPath), { recursive: true }); // as downloadDriveNodeToLocal does
            await writeFile(toPath, 'hello world\n', { flag: 'wx' });
            if (counter.fail) throw new Error('connection lost');
        },
        ...over,
    });
    return { ...made, cacheDir, backing, counter };
}

describe('the Shared with me folder: opening files (#629)', () => {
    test('a cache file is named from the node and revision uids, never the item name', () => {
        const name = cacheFileName('uid-q1', 'rev-1');
        expect(name).toMatch(/^[0-9a-f]{64}-[0-9a-f]{16}$/);
        expect(cacheFileName('uid-q1', 'rev-2').slice(0, 65)).toBe(name.slice(0, 65));
        expect(cacheFileName('uid-q1', 'rev-2')).not.toBe(name);
    });

    test('an open downloads into the cache once and answers its path; the backing store is never touched', async () => {
        const { drive, cacheDir, backing, counter } = withCache();
        const { path } = await drive.hydrate('Team/Plans/q1.txt');
        expect(path).toBe(join(cacheDir, cacheFileName('uid-q1', 'rev-1')));
        expect(readFileSync(path, 'utf8')).toBe('hello world\n');
        expect((statSync(cacheDir).mode & 0o777).toString(8)).toBe('700');
        expect(await drive.hydrate('Team/Plans/q1.txt')).toEqual({ path });
        expect(counter.fetches).toBe(1);
        expect(readdirSync(backing)).toEqual([]);
        expect(readdirSync(cacheDir)).toEqual([cacheFileName('uid-q1', 'rev-1')]);
    });

    test('hydrate remembers the version it served (#635)', async () => {
        const { drive } = withCache();
        expect(drive.servedRevision('uid-q1')).toBeUndefined();
        await drive.hydrate('Team/Plans/q1.txt');
        expect(drive.servedRevision('uid-q1')).toBe('rev-1');
        await drive.clearCache();
        expect(drive.servedRevision('uid-q1')).toBeUndefined();
    });

    test('two opens at once download once', async () => {
        const { drive, counter } = withCache();
        const [one, two] = await Promise.all([drive.hydrate('Team/Plans/q1.txt'), drive.hydrate('Team/Plans/q1.txt')]);
        expect(one).toEqual(two);
        expect(counter.fetches).toBe(1);
    });

    test('a new revision downloads again and removes the old file', async () => {
        const { drive, proton, cacheDir, counter } = withCache();
        const old = (await drive.hydrate('Team/Plans/q1.txt')).path;
        proton.children.plans[0].activeRevision = { uid: 'rev-2', claimedSize: 12, claimedModificationTime: T };
        drive.invalidate();
        const { path } = await drive.hydrate('Team/Plans/q1.txt');
        expect(path).toBe(join(cacheDir, cacheFileName('uid-q1', 'rev-2')));
        expect(counter.fetches).toBe(2);
        expect(existsSync(old)).toBe(false);
        expect(readdirSync(cacheDir)).toEqual([cacheFileName('uid-q1', 'rev-2')]);
    });

    test('an open after the listing expired waits for Proton, so it opens the current revision', async () => {
        const { drive, proton, clock, cacheDir } = withCache();
        await drive.hydrate('Team/Plans/q1.txt');
        clock.now += 61_000;
        const release = slow(proton);
        proton.children.plans[0].activeRevision = { uid: 'rev-2', claimedSize: 12, claimedModificationTime: T };
        const open = drive.hydrate('Team/Plans/q1.txt');
        expect(await waits(open)).toBe(true);
        release();
        expect((await open).path).toBe(join(cacheDir, cacheFileName('uid-q1', 'rev-2')));
    });

    test('a folder, the top, a Doc, or a blocked app is refused', async () => {
        const { drive, counter } = withCache({ blockedApps: () => ['blocked-app'] });
        await expect(drive.hydrate('Team')).rejects.toMatchObject({ code: 'EISDIR' });
        await expect(drive.hydrate('')).rejects.toMatchObject({ code: 'EISDIR' });
        await expect(drive.hydrate('Team/Notes.protondoc')).rejects.toMatchObject({ code: 'EPERM' });
        await expect(drive.hydrate('Team/Plans/q1.txt', 'blocked-app')).rejects.toMatchObject({ code: 'EACCES' });
        await expect(drive.hydrate('Team/Plans/nope.txt')).rejects.toMatchObject({ code: 'ENOENT' });
        expect(counter.fetches).toBe(0);
    });

    test("each download, not a cache hit or a refusal, counts toward the app's mass-download notice (#632)", async () => {
        const started: Array<string | undefined> = [];
        const { drive, proton } = withCache({ downloadStarted: (opener) => started.push(opener), blockedApps: () => ['tracker'] });
        await Promise.all([drive.hydrate('Team/Plans/q1.txt', 'rg'), drive.hydrate('Team/Plans/q1.txt', 'rg')]);
        await drive.hydrate('Team/Plans/q1.txt', 'rg'); // cached
        await expect(drive.hydrate('Team/Plans/q1.txt', 'tracker')).rejects.toMatchObject({ code: 'EACCES' });
        proton.children.plans[0].activeRevision = { uid: 'rev-2', claimedSize: 12, claimedModificationTime: T };
        drive.invalidate();
        await drive.hydrate('Team/Plans/q1.txt');
        expect(started).toEqual(['rg', undefined]);
    });

    test('a download that would leave less than LOCAL_RESERVE_BYTES free is refused', async () => {
        const { drive, counter } = withCache({ freeBytes: async () => LOCAL_RESERVE_BYTES + 5 });
        await expect(drive.hydrate('Team/Plans/q1.txt')).rejects.toMatchObject({ code: 'ENOSPC' });
        expect(counter.fetches).toBe(0);
    });

    test('a failed download leaves no file, temp or cached', async () => {
        const { drive, cacheDir, counter } = withCache();
        counter.fail = true;
        await expect(drive.hydrate('Team/Plans/q1.txt')).rejects.toMatchObject({ code: 'EIO' });
        expect(readdirSync(cacheDir)).toEqual([]);
    });

    test('sweep removes files not opened for 30 days and old temps; clearCache removes everything', async () => {
        const { drive, clock, cacheDir } = withCache();
        const { path } = await drive.hydrate('Team/Plans/q1.txt');
        const day = 86_400;
        const now = clock.now / 1000;
        const old = join(cacheDir, cacheFileName('other', 'rev'));
        const temp = join(cacheDir, '.proton-drive-tmp-shared-1234');
        writeFileSync(old, 'x');
        writeFileSync(temp, 'x');
        utimesSync(old, now - 31 * day, now - 31 * day);
        utimesSync(path, now - 29 * day, now - 29 * day);
        await drive.sweep();
        expect(readdirSync(cacheDir)).toEqual([cacheFileName('uid-q1', 'rev-1')]);

        // An open counts as a use: 29 days later still, the file is kept 30 days from that open
        utimesSync(path, now - 29 * day, now - 29 * day);
        await drive.hydrate('Team/Plans/q1.txt');
        clock.now += 2 * day * 1000;
        await drive.sweep();
        expect(existsSync(path)).toBe(true);

        await drive.clearCache();
        expect(existsSync(cacheDir) ? readdirSync(cacheDir) : []).toEqual([]);
    });

    test("a download counts as an open: the sweep keeps it, whatever the item's own time", async () => {
        // The real download gives the file the item's time in Proton, which may be years ago
        const { drive, cacheDir } = withCache({
            fetchFile: async (_node, toPath) => {
                writeFileSync(toPath, 'hello world\n');
                utimesSync(toPath, new Date('2024-01-01'), new Date('2024-01-01'));
            },
        });
        const { path } = await drive.hydrate('Team/Plans/q1.txt');
        await drive.sweep();
        expect(existsSync(path)).toBe(true);
        expect(readdirSync(cacheDir)).toHaveLength(1);
    });

    test('a listing that lands after an account change is never kept, not even as the fallback (#630)', async () => {
        const { drive, proton } = makeDrive();
        const release = slow(proton);
        const old = drive.children('');
        for (let i = 0; i < 100 && proton.calls.top < 1; i++) await Promise.resolve();
        await drive.clearCache();
        release();
        await old;
        proton.state.fail = true;
        await expect(drive.children('')).rejects.toMatchObject({ code: 'EIO' });
    });

    test('a download that ends after an account change leaves no file and no cache folder (#630)', async () => {
        const { drive, cacheDir, counter } = withCache();
        let open = () => {};
        counter.gate = new Promise<void>((resolve) => (open = resolve));
        const opening = drive.hydrate('Team/Plans/q1.txt');
        opening.catch(() => {});
        for (let i = 0; i < 50 && counter.fetches < 1; i++) await Bun.sleep(1);
        await drive.clearCache();
        open();
        await expect(opening).rejects.toMatchObject({ code: 'EIO' });
        expect(existsSync(cacheDir)).toBe(false);
    });

    test('the CLI empties the cache folder at sign-in and sign-out, missing or not (#630)', async () => {
        const root = mkdtempSync(join(tmpdir(), 'shared-forget-'));
        dirs.push(root);
        expect(sharedCacheDir(root)).toBe(join(root, 'shared-cache'));
        mkdirSync(sharedCacheDir(root));
        writeFileSync(join(sharedCacheDir(root), 'x'), 'x');
        await forgetSharedCache(root);
        expect(existsSync(sharedCacheDir(root))).toBe(false);
        await forgetSharedCache(root);
    });

    test('status icons come from memory: files downloaded or online-only, none for folders and Docs (#637)', async () => {
        const { drive, proton, cacheDir } = withCache();
        expect(drive.states('')).toBeNull(); // never listed: nothing, and nothing fetched
        expect(proton.calls.top).toBe(0);
        await drive.children('Team/Plans');
        await drive.hydrate('Team/Plans/q1.txt');
        const online = { availability: 'online-only' as const, transfer: null, readOnly: true as const }; // no actions in Files (#648)
        expect(drive.states('')).toEqual({ self: null, children: { 'Report.pdf': online, 'Report (1).pdf': online, Team: null } });
        const team = drive.states('Team')!;
        expect(Object.values(team.children)).toEqual([null, null]); // a Doc and a folder
        expect(drive.states('Team/Plans')).toEqual({ self: null, children: { 'q1.txt': { availability: 'downloaded', transfer: null, readOnly: true } } });
        rmSync(join(cacheDir, cacheFileName('uid-q1', 'rev-1')));
        expect(drive.states('Team/Plans')!.children['q1.txt']).toEqual(online);
        expect(drive.states('Nope')).toBeNull();
        expect(drive.states('Team/Plans/q1.txt')).toBeNull();
        expect(proton.calls.top).toBe(1);
    });

    test('an open still waiting on Proton when the account changes or the folder is hidden downloads nothing (#649)', async () => {
        const { drive, proton, cacheDir, counter } = withCache();
        const release = slow(proton);
        const opening = drive.hydrate('Team/Plans/q1.txt');
        opening.catch(() => {});
        for (let i = 0; i < 100 && proton.calls.top < 1; i++) await Promise.resolve();
        await drive.clearCache();
        release();
        await expect(opening).rejects.toMatchObject({ code: 'EIO' });
        expect(counter.fetches).toBe(0);
        expect(existsSync(cacheDir)).toBe(false);
    });

    test('a sweep says how many files it removed (#637)', async () => {
        const { drive, clock, cacheDir } = withCache();
        await drive.hydrate('Team/Plans/q1.txt');
        expect(await drive.sweep()).toBe(0);
        clock.now += 31 * 86_400_000;
        expect(await drive.sweep()).toBe(1);
        expect(readdirSync(cacheDir)).toEqual([]);
    });

    test('a sweep with no cache folder does nothing', async () => {
        const { drive, cacheDir } = withCache();
        await drive.sweep();
        expect(existsSync(cacheDir)).toBe(false);
    });
});

test("the page's items gain their path in the drive while the folder is there, and the page loads without (#636)", async () => {
    const item = (uid: string) => ({ uid, name: uid, kind: 'file', sharedBy: null, sharedByVerified: false, sharedAt: null, role: 'viewer', canLeave: true }) as any;
    const page = { list: async () => ({ invitations: [], items: [item('a'), item('x')] }) } as unknown as SharedWithMeService;
    const listed = async (paths: () => Promise<Map<string, string> | null>) => (await withDrivePaths(page, paths).list()).items;
    expect(await listed(async () => new Map([['a', 'Shared with me/a']]))).toEqual([{ ...item('a'), drivePath: 'Shared with me/a' }, item('x')]);
    expect(await listed(async () => null)).toEqual([item('a'), item('x')]);
    expect(
        await listed(async () => {
            throw new Error('offline');
        }),
    ).toEqual([item('a'), item('x')]);
});

test('a slow look-up of the paths never holds the page past a short grace (#636)', async () => {
    const page = { list: async () => ({ invitations: [], items: [{ uid: 'a' }] }) } as unknown as SharedWithMeService;
    const started = Date.now();
    const listing = await withDrivePaths(page, () => new Promise(() => {}), 20).list();
    expect(listing.items).toEqual([{ uid: 'a' }] as never);
    expect(Date.now() - started).toBeLessThan(500);
});

test("the daily sweep tells the file managers only when it removed files, and a failed telling isn't the sweep's (#649)", async () => {
    const warned: string[] = [];
    const told: number[] = [];
    const sweeping = (removed: number | Error) => ({ sweep: async () => (removed instanceof Error ? Promise.reject(removed) : removed) });
    await sweepAndTell(sweeping(0), () => void told.push(0), (line) => void warned.push(line));
    await sweepAndTell(sweeping(2), () => void told.push(2), (line) => void warned.push(line));
    await sweepAndTell(
        sweeping(1),
        () => {
            throw new Error('the engine is starting');
        },
        (line) => void warned.push(line),
    );
    expect(told).toEqual([2]);
    expect(warned).toEqual([]);
    await sweepAndTell(sweeping(new Error('disk gone')), () => void told.push(9), (line) => void warned.push(line));
    expect(warned).toEqual(['Shared with me: the cache sweep failed: Error: disk gone']);
    expect(told).toEqual([2]);
});

test("the page's Accept, Decline and Leave refresh the folder once they succeed, and only then (#629)", async () => {
    let refreshed = 0;
    const page = {
        list: async () => ({ invitations: [], items: [] }),
        accept: async () => {},
        decline: async () => {},
        leave: async (uid: string) => {
            if (uid === 'bad') throw new Error('refused');
        },
        openUrl: async () => ({ url: 'u' }),
        download: async () => ({ path: 'p' }),
    } as SharedWithMeService;
    const wrapped = refreshingShared(page, () => refreshed++);
    await wrapped.accept('i1');
    await wrapped.decline('i2');
    await wrapped.leave('n1');
    expect(refreshed).toBe(3);
    await expect(wrapped.leave('bad')).rejects.toThrow('refused');
    await wrapped.list();
    await wrapped.download('n1');
    expect(refreshed).toBe(3);
});
