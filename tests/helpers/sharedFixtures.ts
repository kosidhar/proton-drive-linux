// The fakes the Shared with me folder's tests share (#629, #635): a fake Proton, a drive on it, and one with a real
// cache folder next to a backing folder that nothing may touch
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { NodeType } from '@protontech/drive-sdk';

import { createSharedDrive, type SharedDriveDeps } from '../../src/daemon/sharedDrive';

export const DOC = 'application/vnd.proton.doc';
export const T = new Date('2026-02-01T10:00:00Z');
export const ok = <T>(value: T) => ({ ok: true as const, value });
export const shared = (day: string) => ({ role: 'viewer', inviteTime: new Date(`2026-01-${day}T00:00:00Z`), sharedBy: ok('ann@proton.me') });

export function file(uid: string, name: string, over: Record<string, unknown> = {}) {
    return {
        uid,
        name: ok(name),
        type: NodeType.File,
        modificationTime: new Date('2025-01-01T00:00:00Z'),
        activeRevision: { uid: `rev-${uid}`, claimedSize: 12, claimedModificationTime: T },
        ...over,
    };
}
export const folder = (uid: string, name: string, over: Record<string, unknown> = {}) => ({
    uid,
    name: ok(name),
    type: NodeType.Folder,
    modificationTime: T,
    ...over,
});

// The fake Proton: what is shared at the top, each folder's children, and a switch to make every call fail
export function fakeProton() {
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

export function makeDrive(over: Partial<SharedDriveDeps> = {}, proton = fakeProton()) {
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
export const slow = (proton: ReturnType<typeof fakeProton>) => {
    let open = () => {};
    proton.state.gate = new Promise<void>((resolve) => (open = resolve));
    return () => {
        proton.state.gate = null;
        open();
    };
};
export const waits = async <T>(p: Promise<T>) => (await Promise.race([p.then(() => false), Bun.sleep(50).then(() => true)]));

export const dirs: string[] = [];

// A drive with a real cache folder, a backing folder next to it that nothing may touch, and a fake download that
// writes the bytes and counts itself
export function withCache(over: Partial<SharedDriveDeps> = {}, proton = fakeProton()) {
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
    }, proton);
    return { ...made, cacheDir, backing, counter };
}

// Called by afterEach in each test file that uses withCache
export function removeDirs(): void {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
}

// A fake Proton where Team is shared with the owner as Editor, its items inheriting that (#635)
export function editorProton() {
    const proton = fakeProton();
    proton.top.find((n) => n.uid === 'team').membership = { ...shared('03'), role: 'editor' };
    for (const n of [...proton.children.team, ...proton.children.plans]) n.directRole = 'inherited';
    return proton;
}
