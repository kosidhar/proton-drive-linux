import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { defaultControlSocketPath, startControlServer } from '../src/daemon/controlServer';
import { ListCancelled, type ShareService } from '../src/daemon/shareService';
import type { SharedDrive } from '../src/daemon/sharedDrive';
import type { SharedEdits } from '../src/daemon/sharedEdits';
import { DriveOpError, type VfsEntry } from '../src/sync/driveOps';
import { type AvailabilityAction, type AvailabilityResult, type FilesMissingAction, FilesMissingRefused } from '../src/sync/syncEngine';

const cleanups: Array<() => void> = [];
afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
});

function makeFake(rejectWith?: string) {
    // Options only when given: a call without them is exactly the one before the option existed (#296)
    const calls: Array<[string, AvailabilityAction] | [string, AvailabilityAction, { keepPinned?: boolean }]> = [];
    const driveCalls: unknown[][] = [];
    const touched: string[] = [];
    const engine = {
        calls,
        touched,
        statesAsked: [] as string[],
        stateEvents: { touch: (rel: string) => void touched.push(rel) },
        async setAvailability(relPath: string, action: AvailabilityAction, ...opts: [{ keepPinned?: boolean }?]): Promise<AvailabilityResult> {
            calls.push(opts.length === 0 ? [relPath, action] : [relPath, action, opts[0]!]);
            if (rejectWith) throw new Error(rejectWith);
            return { state: action === 'free' ? 'online-only' : 'pinned', kept: ['a.txt'], refused: null };
        },
        // The nearest indexed ancestor's state, for any path (what GET answered before it checked the path exists)
        availability: { stateOf: (relPath: string) => (relPath === 'Docs' ? ('pinned' as const) : ('online-only' as const)) },
        async availabilityOf(relPath: string) {
            if (relPath === 'typo.txt') throw new Error(`Not in Proton Drive: ${relPath}`);
            return relPath === 'Docs' ? ('pinned' as const) : ('online-only' as const);
        },
        // What is hidden from this computer, as the engine lists it (sorted by path)
        hidden: [] as Array<{ path: string; state: 'hidden' | 'hiding' }>,
        hiddenItems() {
            return this.hidden;
        },
        // How many items are marked Always keep below the top level, and whether the top level is (#296)
        pinned: { items: 0, wholeDrive: false },
        pinnedSummary() {
            return this.pinned;
        },
        // The drive's routes: each call is noted; some paths fail as the engine fails them
        driveCalls,
        vfsChildren(relPath: string): VfsEntry[] {
            driveCalls.push(['children', relPath]);
            if (relPath === 'Hidden') throw new DriveOpError('EACCES', `Hidden: ${relPath}`);
            if (relPath === 'WithDocs') {
                return [{ name: 'Plan.protondoc', type: 'file', size: 9, mtimeMs: 3000, placeholder: { kind: 'doc', content: '{}\n' } }];
            }
            return [
                { name: 'Sub folder', type: 'folder', size: 0, mtimeMs: 1000 },
                { name: 'résumé b.txt', type: 'file', size: 12, mtimeMs: 2000 },
            ];
        },
        async hydrate(relPath: string, opts?: { opener?: string }): Promise<void> {
            driveCalls.push(opts?.opener === undefined ? ['hydrate', relPath] : ['hydrate', relPath, opts.opener]);
            if (relPath === 'offline.txt') throw new DriveOpError('EIO', 'Network unreachable');
            if (relPath === 'gone.txt') throw new DriveOpError('ENOENT', `Not in Proton Drive: ${relPath}`);
            if (relPath === 'odd.txt') throw new Error('Something unexpected');
            if (relPath === 'full.txt') throw new DriveOpError('ENOSPC', "Not enough room on this computer's disk");
        },
        async renameItem(fromRel: string, toRel: string, opts?: { noReplace?: boolean }): Promise<void> {
            driveCalls.push(['rename', fromRel, toRel, opts]);
            if (toRel === 'taken.txt') throw new DriveOpError('EEXIST', `Already exists: ${toRel}`);
            if (fromRel === 'online-only.txt') throw new DriveOpError('EXDEV', `Not on this computer: ${fromRel}`);
        },
        async deleteItem(relPath: string, opts?: { onlyIfEmpty?: boolean; trash?: boolean }): Promise<void> {
            driveCalls.push(['delete', relPath, opts]);
            if (relPath === 'missing.txt') throw new DriveOpError('ENOENT', `Not found: ${relPath}`);
            if (relPath.endsWith('.protondoc')) throw new DriveOpError('EPERM', "Proton Docs and Sheets open in the browser; they can't be changed here");
            if (relPath === 'Full' && opts?.onlyIfEmpty) throw new DriveOpError('ENOTEMPTY', `Not empty: ${relPath}`);
        },
        async truncateItem(relPath: string, opts?: { deadlineMs?: number }): Promise<void> {
            driveCalls.push(opts?.deadlineMs === undefined ? ['truncate', relPath] : ['truncate', relPath, opts]);
            if (relPath === 'local.txt') throw new DriveOpError('EEXIST', `Already exists: ${relPath}`);
        },
        // What the drive helper tells of files open for writing through it (#64)
        driveWriting(relPath: string, replacing: boolean): void {
            driveCalls.push(['writing', relPath, replacing]);
        },
        async driveClosed(relPath: string, opts: { refused: boolean; replaced: boolean }): Promise<void> {
            driveCalls.push(['closed', relPath, opts]);
            if (relPath === 'broken.bin') throw new Error('database is locked');
        },
        clearDriveWriting(): void {
            driveCalls.push(['clear']);
        },
        // What the drive helper tells of a write its disk guard refused for lack of room (#299)
        driveRefused(needed: number, available: number): void {
            driveCalls.push(['refused', needed, available]);
            if (needed === 666) throw new Error('database is locked');
        },
        // The files the drive's disk guard cut short (#300), and the user's choices about them
        cutShort: [
            { relPath: 'report.pdf', existing: true, size: 1200, detectedAt: 1_800_000_000_000 },
            { relPath: 'Docs/new é.bin', existing: false, size: 7, detectedAt: 1_800_000_000_500 },
        ],
        listCutShort() {
            driveCalls.push(['cut-short']);
            return this.cutShort;
        },
        async uploadCutShort(paths: string[]): Promise<void> {
            driveCalls.push(['cut-short upload', paths]);
            if (paths.includes('broken.bin')) throw new Error('database is locked');
        },
        // The copies held after a rename to a name that can't be one here (#541), and the user's choices about them
        nameHolds: [{ relPath: 'Team/Plan', type: 'folder' as const, detectedAt: 1_800_000_000_000 }],
        listNameHolds() {
            driveCalls.push(['name-holds']);
            return this.nameHolds;
        },
        async uploadNameHeld(paths: string[]): Promise<void> {
            driveCalls.push(['name-holds upload', paths]);
            if (paths.includes('broken')) throw new Error('database is locked');
        },
        async keepNameHeld(paths: string[]): Promise<void> {
            driveCalls.push(['name-holds keep', paths]);
        },
        async putBackCutShort(paths: string[]): Promise<void> {
            driveCalls.push(['cut-short restore', paths]);
            if (paths.includes('Docs/new é.bin')) throw new DriveOpError('EINVAL', 'Proton Drive has no version of Docs/new é.bin to put back');
            if (paths.includes('busy.bin')) throw new DriveOpError('EIO', 'Proton Drive is busy moving files');
        },
    };
    return engine;
}

async function start(engine = makeFake(), socketRel = 'sock-dir/control.sock') {
    const root = mkdtempSync(path.join(os.tmpdir(), 'pd-control-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const socketPath = path.join(root, socketRel);
    const server = await startControlServer({ socketPath, engine: engine as never });
    cleanups.push(() => server.stop());
    return { root, socketPath, server, engine };
}

const call = (socketPath: string, pathAndQuery: string, init: RequestInit = {}) =>
    fetch(`http://localhost${pathAndQuery}`, { unix: socketPath, ...init } as RequestInit);

describe('control socket', () => {
    test('POST /availability forwards and returns the result', async () => {
        const { socketPath, engine } = await start();
        const res = await call(socketPath, '/availability', {
            method: 'POST',
            body: JSON.stringify({ path: 'Docs', action: 'free' }),
        });
        expect(res.status).toBe(200);
        expect(engine.calls).toEqual([['Docs', 'free']]);
        expect(await res.json()).toEqual({ state: 'online-only', kept: ['a.txt'], refused: null });
    });

    test('GET /availability returns the state of a path', async () => {
        const { socketPath } = await start();
        const res = await call(socketPath, '/availability?path=Docs');
        expect(await res.json()).toEqual({ path: 'Docs', state: 'pinned' });
    });

    test('GET /availability on a path that is not in Proton Drive is 400', async () => {
        const { socketPath } = await start();
        const res = await call(socketPath, '/availability?path=typo.txt');
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'Not in Proton Drive: typo.txt' });
    });

    test('GET /availability/hidden lists what is hidden from this computer, and nothing when nothing is', async () => {
        const { socketPath, engine } = await start();
        let res = await call(socketPath, '/availability/hidden');
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ items: [] });

        engine.hidden = [
            { path: 'Docs/Private', state: 'hiding' },
            { path: 'Music', state: 'hidden' },
        ];
        res = await call(socketPath, '/availability/hidden');
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
            items: [
                { path: 'Docs/Private', state: 'hiding' },
                { path: 'Music', state: 'hidden' },
            ],
        });
        expect(engine.calls).toEqual([]);
    });

    test('GET /availability/hidden is GET only and changes nothing', async () => {
        const { socketPath, engine } = await start();
        for (const method of ['POST', 'PUT', 'DELETE']) {
            const res = await call(socketPath, '/availability/hidden', {
                method,
                body: JSON.stringify({ path: 'Music', action: 'unhide' }),
            });
            expect(res.status).toBe(405);
        }
        expect(engine.calls).toEqual([]);
    });

    test('socket is user-only', async () => {
        const { socketPath } = await start();
        expect(statSync(socketPath).mode & 0o777).toBe(0o600);
        expect(statSync(path.dirname(socketPath)).mode & 0o777).toBe(0o700);
    });

    test('a stale socket file is replaced', async () => {
        const root = mkdtempSync(path.join(os.tmpdir(), 'pd-control-'));
        cleanups.push(() => rmSync(root, { recursive: true, force: true }));
        const socketPath = path.join(root, 'control.sock');
        writeFileSync(socketPath, 'stale');
        const server = await startControlServer({ socketPath, engine: makeFake() as never });
        cleanups.push(() => server.stop());
        const res = await call(socketPath, '/availability?path=x');
        expect(res.status).toBe(200);
    });

    test('a stale socket left by a dead server is replaced', async () => {
        const root = mkdtempSync(path.join(os.tmpdir(), 'pd-control-'));
        cleanups.push(() => rmSync(root, { recursive: true, force: true }));
        const socketPath = path.join(root, 'control.sock');
        // Bind and exit without unlinking: a real socket file that refuses connections, as after a crash
        const made = Bun.spawnSync(['python3', '-c', 'import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])', socketPath]);
        expect(made.exitCode).toBe(0);
        expect(statSync(socketPath).isSocket()).toBe(true);
        const server = await startControlServer({ socketPath, engine: makeFake() as never });
        cleanups.push(() => server.stop());
        expect((await call(socketPath, '/availability?path=x')).status).toBe(200);
    });

    test('never replaces a socket another live server is serving', async () => {
        const first = await start(makeFake(), 'control.sock');
        await expect(startControlServer({ socketPath: first.socketPath, engine: makeFake() as never })).rejects.toThrow(
            /already running|in use/i,
        );
        const res = await call(first.socketPath, '/availability?path=Docs');
        expect(res.status).toBe(200);
    });

    test('POST /availability passes keepPinned on a free, and nothing when it is left out (#296)', async () => {
        const { socketPath, engine } = await start();
        for (const keepPinned of [true, false]) {
            const res = await call(socketPath, '/availability', {
                method: 'POST',
                body: JSON.stringify({ path: '', action: 'free', keepPinned }),
            });
            expect(res.status).toBe(200);
        }
        await call(socketPath, '/availability', { method: 'POST', body: JSON.stringify({ path: '', action: 'free' }) });
        expect(engine.calls).toEqual([
            ['', 'free', { keepPinned: true }],
            ['', 'free', { keepPinned: false }],
            ['', 'free'],
        ]);
    });

    test('keepPinned must be true or false, and goes only with a free (#296)', async () => {
        const { socketPath, engine } = await start();
        for (const body of [
            { path: '', action: 'free', keepPinned: 'yes' },
            { path: '', action: 'free', keepPinned: null },
            { path: '', action: 'free', keepPinned: 1 },
            { path: 'Docs', action: 'pin', keepPinned: true },
            { path: 'Docs', action: 'hide', keepPinned: false },
        ]) {
            const res = await call(socketPath, '/availability', { method: 'POST', body: JSON.stringify(body) });
            expect(res.status).toBe(400);
            expect(((await res.json()) as { error: string }).error).toContain('keepPinned');
        }
        expect(engine.calls).toEqual([]);
    });

    test('GET /availability/pinned answers how many items are marked Always keep, and whether the whole drive is (#296)', async () => {
        const { socketPath, engine } = await start();
        let res = await call(socketPath, '/availability/pinned');
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ items: 0, wholeDrive: false });

        engine.pinned = { items: 3, wholeDrive: true };
        res = await call(socketPath, '/availability/pinned');
        expect(await res.json()).toEqual({ items: 3, wholeDrive: true });

        // It only reads
        for (const method of ['POST', 'PUT', 'DELETE']) {
            res = await call(socketPath, '/availability/pinned', { method, body: JSON.stringify({ path: '', action: 'free' }) });
            expect(res.status).toBe(405);
        }
        expect(engine.calls).toEqual([]);
    });

    test('bad action is 400', async () => {
        const { socketPath, engine } = await start();
        const res = await call(socketPath, '/availability', {
            method: 'POST',
            body: JSON.stringify({ path: 'Docs', action: 'explode' }),
        });
        expect(res.status).toBe(400);
        expect(((await res.json()) as { error: string }).error).toContain('explode');
        expect(engine.calls).toEqual([]);
    });

    test('a setAvailability rejection is 400 with its message', async () => {
        const { socketPath } = await start(makeFake('Not in Proton Drive: nope'));
        const res = await call(socketPath, '/availability', {
            method: 'POST',
            body: JSON.stringify({ path: 'nope', action: 'pin' }),
        });
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'Not in Proton Drive: nope' });
    });

    test('malformed body is 400 and unknown routes are 404', async () => {
        const { socketPath } = await start();
        expect((await call(socketPath, '/availability', { method: 'POST', body: '{nope' })).status).toBe(400);
        expect((await call(socketPath, '/elsewhere')).status).toBe(404);
    });
});

describe('drive routes', () => {
    const post = (socketPath: string, route: string, body: unknown) =>
        call(socketPath, route, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });

    test('GET /vfs/children lists a folder, with names and paths kept as they are (spaces and accents)', async () => {
        const { socketPath, engine } = await start();
        const res = await call(socketPath, `/vfs/children?path=${encodeURIComponent('Docs/été 2026/a b')}`);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
            entries: [
                { name: 'Sub folder', type: 'folder', size: 0, mtimeMs: 1000 },
                { name: 'résumé b.txt', type: 'file', size: 12, mtimeMs: 2000 },
            ],
        });
        // An empty path is the top of the drive
        expect((await call(socketPath, '/vfs/children?path=')).status).toBe(200);
        expect(engine.driveCalls).toEqual([
            ['children', 'Docs/été 2026/a b'],
            ['children', ''],
        ]);
    });

    test('GET /vfs/children passes a placeholder through, and an EPERM refusal answers 400 with its code', async () => {
        const { socketPath } = await start();
        const res = await call(socketPath, '/vfs/children?path=WithDocs');
        expect(await res.json()).toEqual({
            entries: [{ name: 'Plan.protondoc', type: 'file', size: 9, mtimeMs: 3000, placeholder: { kind: 'doc', content: '{}\n' } }],
        });
        const refused = await post(socketPath, '/vfs/delete', { path: 'Plan.protondoc' });
        expect(refused.status).toBe(400);
        expect(await refused.json()).toEqual({
            error: "Proton Docs and Sheets open in the browser; they can't be changed here",
            code: 'EPERM',
        });
    });

    test('POST /vfs/hydrate waits for the download and answers ok', async () => {
        const { socketPath, engine } = await start();
        const res = await post(socketPath, '/vfs/hydrate', { path: 'Docs/été/a é.txt' });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true });
        expect(engine.driveCalls).toEqual([['hydrate', 'Docs/été/a é.txt']]);
    });

    test('POST /vfs/stream opens a file to read in parts, and /vfs/stream/read answers a part (#516)', async () => {
        const root = mkdtempSync(path.join(os.tmpdir(), 'pd-control-'));
        cleanups.push(() => rmSync(root, { recursive: true, force: true }));
        const socketPath = path.join(root, 's/control.sock');
        const calls: unknown[][] = [];
        const streams = {
            async open(rel: string, opener: string | undefined) {
                calls.push(['open', rel, opener]);
                if (rel === 'hidden.mkv') throw new DriveOpError('EACCES', 'Hidden: hidden.mkv');
                return rel === 'small.txt' ? { whole: true as const } : { stream: 'id-1', size: 100, version: 'v1' };
            },
            async read(stream: string, offset: number) {
                calls.push(['read', stream, offset]);
                if (stream !== 'id-1') throw new DriveOpError('EIO', 'The file is no longer open: open it again');
                return { path: '/cache/part', start: 0, length: 100 };
            },
        };
        const server = await startControlServer({ socketPath, engine: makeFake() as never, streams });
        cleanups.push(() => server.stop());
        const answer = async (route: string, body: unknown) => (await post(socketPath, route, body)).json();
        expect(await answer('/vfs/stream', { path: 'Films/é.mkv', opener: 'vlc' })).toEqual({ ok: true, stream: 'id-1', size: 100, version: 'v1' });
        expect(await answer('/vfs/stream', { path: 'small.txt', opener: '' })).toEqual({ ok: true, whole: true });
        expect(await answer('/vfs/stream/read', { stream: 'id-1', offset: 42 })).toEqual({ ok: true, path: '/cache/part', start: 0, length: 100 });
        expect(calls).toEqual([['open', 'Films/é.mkv', 'vlc'], ['open', 'small.txt', undefined], ['read', 'id-1', 42]]);
        expect(await answer('/vfs/stream', { path: 'hidden.mkv' })).toEqual({ error: 'Hidden: hidden.mkv', code: 'EACCES' });
        expect(await answer('/vfs/stream/read', { stream: 'old', offset: 0 })).toEqual({ error: 'The file is no longer open: open it again', code: 'EIO' });
        for (const body of [{}, { stream: 'id-1' }, { stream: 1, offset: 0 }, { stream: 'id-1', offset: '0' }]) {
            expect((await post(socketPath, '/vfs/stream/read', body)).status).toBe(400);
        }
        expect((await post(socketPath, '/vfs/stream', {})).status).toBe(400);
        expect((await call(socketPath, '/vfs/stream')).status).toBe(405);
        // Without the service, everything is opened whole
        const plain = await start();
        expect(await (await post(plain.socketPath, '/vfs/stream', { path: 'a.mkv' })).json()).toEqual({ ok: true, whole: true });
        expect((await post(plain.socketPath, '/vfs/stream/read', { stream: 'x', offset: 0 })).status).toBe(400);
    });

    test('POST /vfs/hydrate passes the opener through, and drops one that is not a short name', async () => {
        const { socketPath, engine } = await start();
        for (const opener of ['rg', '', 42, 'x'.repeat(65)]) {
            expect((await post(socketPath, '/vfs/hydrate', { path: 'a.txt', opener })).status).toBe(200);
        }
        expect(engine.driveCalls).toEqual([['hydrate', 'a.txt', 'rg'], ['hydrate', 'a.txt'], ['hydrate', 'a.txt'], ['hydrate', 'a.txt']]);
    });

    test('POST /vfs/rename passes noReplace through, and POST /vfs/delete passes onlyIfEmpty and trash through', async () => {
        const { socketPath, engine } = await start();
        const renamed = await post(socketPath, '/vfs/rename', { from: 'a é.txt', to: 'Docs/b é.txt', noReplace: true });
        expect(renamed.status).toBe(200);
        expect(await renamed.json()).toEqual({ ok: true });
        expect((await post(socketPath, '/vfs/rename', { from: 'x', to: 'y' })).status).toBe(200);
        const deleted = await post(socketPath, '/vfs/delete', { path: 'Docs/b é.txt' });
        expect(deleted.status).toBe(200);
        expect(await deleted.json()).toEqual({ ok: true });
        expect((await post(socketPath, '/vfs/delete', { path: 'Docs/été', onlyIfEmpty: true })).status).toBe(200);
        expect((await post(socketPath, '/vfs/delete', { path: 'Docs/old', trash: true })).status).toBe(200);
        expect(engine.driveCalls).toEqual([
            ['rename', 'a é.txt', 'Docs/b é.txt', { noReplace: true }],
            ['rename', 'x', 'y', { noReplace: false }],
            ['delete', 'Docs/b é.txt', { onlyIfEmpty: false, trash: false }],
            ['delete', 'Docs/été', { onlyIfEmpty: true, trash: false }],
            ['delete', 'Docs/old', { onlyIfEmpty: false, trash: true }],
        ]);
    });

    test('POST /vfs/truncate passes the path through', async () => {
        const { socketPath, engine } = await start();
        const truncated = await post(socketPath, '/vfs/truncate', { path: 'Docs/été.txt' });
        expect(truncated.status).toBe(200);
        expect(await truncated.json()).toEqual({ ok: true });
        const refused = await post(socketPath, '/vfs/truncate', { path: 'local.txt' });
        expect(refused.status).toBe(400);
        expect(await refused.json()).toEqual({ error: 'Already exists: local.txt', code: 'EEXIST' });
        expect(engine.driveCalls).toEqual([
            ['truncate', 'Docs/été.txt'],
            ['truncate', 'local.txt'],
        ]);
    });

    test('the drive changes pass a deadline through', async () => {
        const { socketPath, engine } = await start();
        const deadlineMs = 1_800_000_000_000;
        expect((await post(socketPath, '/vfs/truncate', { path: 'a', deadlineMs })).status).toBe(200);
        expect((await post(socketPath, '/vfs/rename', { from: 'a', to: 'b', deadlineMs })).status).toBe(200);
        expect((await post(socketPath, '/vfs/delete', { path: 'b', deadlineMs })).status).toBe(200);
        expect(engine.driveCalls).toEqual([
            ['truncate', 'a', { deadlineMs }],
            ['rename', 'a', 'b', { noReplace: false, deadlineMs }],
            ['delete', 'b', { onlyIfEmpty: false, trash: false, deadlineMs }],
        ]);
    });

    test("an engine error is 400 with its message and code, and any other error is code EIO", async () => {
        const { socketPath } = await start();
        const expectError = async (res: Response, error: string, code: string) => {
            expect(res.status).toBe(400);
            expect(await res.json()).toEqual({ error, code });
        };
        await expectError(await call(socketPath, '/vfs/children?path=Hidden'), 'Hidden: Hidden', 'EACCES');
        await expectError(await post(socketPath, '/vfs/hydrate', { path: 'offline.txt' }), 'Network unreachable', 'EIO');
        await expectError(await post(socketPath, '/vfs/hydrate', { path: 'gone.txt' }), 'Not in Proton Drive: gone.txt', 'ENOENT');
        await expectError(await post(socketPath, '/vfs/hydrate', { path: 'odd.txt' }), 'Something unexpected', 'EIO');
        // An open that would fill this computer's disk (#301): the helper gives the app ENOSPC
        await expectError(await post(socketPath, '/vfs/hydrate', { path: 'full.txt' }), "Not enough room on this computer's disk", 'ENOSPC');
        await expectError(
            await post(socketPath, '/vfs/rename', { from: 'a.txt', to: 'taken.txt', noReplace: true }),
            'Already exists: taken.txt',
            'EEXIST',
        );
        await expectError(
            await post(socketPath, '/vfs/rename', { from: 'online-only.txt', to: 'b.txt' }),
            'Not on this computer: online-only.txt',
            'EXDEV',
        );
        await expectError(await post(socketPath, '/vfs/delete', { path: 'missing.txt' }), 'Not found: missing.txt', 'ENOENT');
        await expectError(await post(socketPath, '/vfs/delete', { path: 'Full', onlyIfEmpty: true }), 'Not empty: Full', 'ENOTEMPTY');
    });

    test('malformed requests are 400 and reach nothing; wrong methods are 405; unknown routes 404', async () => {
        const { socketPath, engine } = await start();
        const bad = [
            await call(socketPath, '/vfs/children'),
            await post(socketPath, '/vfs/hydrate', '{nope'),
            await post(socketPath, '/vfs/hydrate', {}),
            await post(socketPath, '/vfs/rename', { from: 'a' }),
            await post(socketPath, '/vfs/rename', { from: 'a', to: 'b', noReplace: 'yes' }),
            await post(socketPath, '/vfs/delete', { path: 7 }),
            await post(socketPath, '/vfs/delete', { path: 'Full', onlyIfEmpty: 1 }),
            await post(socketPath, '/vfs/truncate', { path: 3 }),
            await post(socketPath, '/vfs/delete', { path: 'Docs', trash: 'yes' }),
            await post(socketPath, '/vfs/truncate', { path: 'a', deadlineMs: 'soon' }),
            await post(socketPath, '/vfs/rename', { from: 'a', to: 'b', deadlineMs: null }),
            await post(socketPath, '/vfs/delete', { path: 'a', deadlineMs: '1800000000000' }),
        ];
        for (const res of bad) {
            expect(res.status).toBe(400);
            expect(((await res.json()) as { code: string }).code).toBe('EIO');
        }
        expect((await post(socketPath, '/vfs/children', { path: '' })).status).toBe(405);
        expect((await call(socketPath, '/vfs/hydrate?path=a')).status).toBe(405);
        expect((await call(socketPath, '/vfs/rename')).status).toBe(405);
        expect((await call(socketPath, '/vfs/delete')).status).toBe(405);
        expect((await call(socketPath, '/vfs/truncate')).status).toBe(405);
        expect((await call(socketPath, '/vfs/elsewhere')).status).toBe(404);
        expect(engine.driveCalls).toEqual([]);
    });

    // #64: the helper's notices of files open for writing through the drive, and of their last close
    test('POST /vfs/writing and /vfs/closed pass the path and flags through, as they are, and answer ok', async () => {
        const { socketPath, engine } = await start();
        const answers = [
            await post(socketPath, '/vfs/writing', { path: 'Docs/été/a b.bin', replacing: true }),
            await post(socketPath, '/vfs/writing', { path: 'db.sqlite', replacing: false }),
            await post(socketPath, '/vfs/closed', { path: 'Docs/été/a b.bin', refused: false, replaced: true }),
            await post(socketPath, '/vfs/closed', { path: 'cut.bin', refused: true, replaced: false }),
        ];
        for (const res of answers) {
            expect(res.status).toBe(200);
            expect(await res.json()).toEqual({ ok: true });
        }
        expect(engine.driveCalls).toEqual([
            ['writing', 'Docs/été/a b.bin', true],
            ['writing', 'db.sqlite', false],
            ['closed', 'Docs/été/a b.bin', { refused: false, replaced: true }],
            ['closed', 'cut.bin', { refused: true, replaced: false }],
        ]);
    });

    // The helper drops a refused close the daemon answers with a 4xx, which would let a file cut short upload: any
    // well-formed body is ok (an unknown path, one never marked or gone, the same post twice, a deadline it never sends)
    test('POST /vfs/writing and /vfs/closed answer ok for any well-formed body, whatever the path, however often', async () => {
        const { socketPath, engine } = await start();
        const posts: Array<[string, Record<string, unknown>]> = [];
        for (const rel of ['never/seen.txt', '', '../outside.txt']) {
            posts.push(['/vfs/writing', { path: rel, replacing: true }]);
            posts.push(['/vfs/closed', { path: rel, refused: true, replaced: false }]);
            posts.push(['/vfs/closed', { path: rel, refused: true, replaced: false }]);
        }
        posts.push(['/vfs/closed', { path: 'a.bin', refused: false, replaced: true, deadlineMs: 'whenever', extra: 1 }]);
        posts.push(['/vfs/writing', { path: 'a.bin', replacing: false, deadlineMs: null }]);
        for (const [route, body] of posts) {
            const res = await post(socketPath, route, body);
            expect({ route, body, status: res.status, answer: await res.json() }).toEqual({ route, body, status: 200, answer: { ok: true } });
        }
        expect(engine.driveCalls).toHaveLength(posts.length);
    });

    test('a malformed notice is 400 EINVAL and reaches nothing; a GET is 405; a failure is 500, never a 4xx', async () => {
        const { socketPath, engine } = await start();
        const bad = [
            await post(socketPath, '/vfs/writing', '{nope'),
            await post(socketPath, '/vfs/writing', '[]'),
            await post(socketPath, '/vfs/writing', {}),
            await post(socketPath, '/vfs/writing', { path: 7, replacing: true }),
            await post(socketPath, '/vfs/writing', { path: 'a.bin' }),
            await post(socketPath, '/vfs/writing', { path: 'a.bin', replacing: 'yes' }),
            await post(socketPath, '/vfs/closed', '{nope'),
            await post(socketPath, '/vfs/closed', { refused: true, replaced: true }),
            await post(socketPath, '/vfs/closed', { path: null, refused: true, replaced: true }),
            await post(socketPath, '/vfs/closed', { path: 'a.bin', replaced: true }),
            await post(socketPath, '/vfs/closed', { path: 'a.bin', refused: 1, replaced: true }),
            await post(socketPath, '/vfs/closed', { path: 'a.bin', refused: true }),
            await post(socketPath, '/vfs/closed', { path: 'a.bin', refused: true, replaced: 'no' }),
        ];
        for (const res of bad) {
            expect(res.status).toBe(400);
            expect(((await res.json()) as { code: string }).code).toBe('EINVAL');
        }
        expect((await call(socketPath, '/vfs/writing')).status).toBe(405);
        expect((await call(socketPath, '/vfs/closed')).status).toBe(405);
        expect(engine.driveCalls).toEqual([]);

        // The helper sends a refused close again on a 5xx, never on a 4xx
        const failed = await post(socketPath, '/vfs/closed', { path: 'broken.bin', refused: true, replaced: true });
        expect(failed.status).toBe(500);
        expect(await failed.json()).toEqual({ error: 'database is locked', code: 'EIO' });
    });

    // #299: the helper's report of a write its disk guard refused for lack of room on this computer's disk (one every
    // 30 s at most): as for the other notices, any well-formed body is ok, only a malformed one is 400 EINVAL
    test('POST /vfs/refused passes the sizes to the engine and answers ok', async () => {
        const { socketPath, engine } = await start();
        const answers = [
            await post(socketPath, '/vfs/refused', { needed: 131_072, available: 4_900_000_000 }),
            await post(socketPath, '/vfs/refused', { needed: 0, available: 0, deadlineMs: 'whenever', extra: 1 }),
            // A u64 as large as the helper can send: past 2^53, a number all the same
            await post(socketPath, '/vfs/refused', '{"needed":18446744073709551615,"available":5000000000}'),
        ];
        for (const res of answers) {
            expect(res.status).toBe(200);
            expect(await res.json()).toEqual({ ok: true });
        }
        expect(engine.driveCalls).toEqual([
            ['refused', 131_072, 4_900_000_000],
            ['refused', 0, 0],
            ['refused', 18446744073709551615, 5_000_000_000],
        ]);
    });

    test('a malformed refusal is 400 EINVAL and reaches nothing; a GET is 405; a failure is 500', async () => {
        const { socketPath, engine } = await start();
        const bad = [
            await post(socketPath, '/vfs/refused', '{nope'),
            await post(socketPath, '/vfs/refused', '[]'),
            await post(socketPath, '/vfs/refused', {}),
            await post(socketPath, '/vfs/refused', { needed: 131_072 }),
            await post(socketPath, '/vfs/refused', { available: 131_072 }),
            await post(socketPath, '/vfs/refused', { needed: '131072', available: 4_900_000_000 }),
            await post(socketPath, '/vfs/refused', { needed: 131_072, available: null }),
            await post(socketPath, '/vfs/refused', { needed: -1, available: 4_900_000_000 }),
            await post(socketPath, '/vfs/refused', { needed: 131_072, available: 1.5 }),
        ];
        for (const res of bad) {
            expect(res.status).toBe(400);
            expect(((await res.json()) as { code: string }).code).toBe('EINVAL');
        }
        expect((await call(socketPath, '/vfs/refused')).status).toBe(405);
        expect(engine.driveCalls).toEqual([]);

        const failed = await post(socketPath, '/vfs/refused', { needed: 666, available: 0 });
        expect(failed.status).toBe(500);
        expect(await failed.json()).toEqual({ error: 'database is locked', code: 'EIO' });
    });

    // Bun closes a connection that has been idle for 10 s by default, a hydrate waiting on a download included (and
    // server.timeout(req, 0) doesn't lift it on a Unix socket); a download triggered by an open may take 30 minutes
    test('requests are never cut short by an idle timeout', async () => {
        const serve = spyOn(Bun, 'serve');
        try {
            await start();
            expect(serve).toHaveBeenCalledTimes(1);
            expect((serve.mock.calls[0]![0] as { idleTimeout?: number }).idleTimeout).toBe(0);
        } finally {
            serve.mockRestore();
        }
    });
});

// #300: the files the drive's disk guard cut short, held from uploading until the user decides
describe('/name-holds routes (#541)', () => {
    const post = (socketPath: string, route: string, body: unknown) =>
        call(socketPath, route, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });

    test('GET /name-holds lists them; POST /name-holds/upload and /name-holds/keep pass the paths through and answer ok', async () => {
        const { socketPath, engine } = await start();
        const res = await call(socketPath, '/name-holds');
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ items: engine.nameHolds });
        for (const [route, paths] of [
            ['/name-holds/upload', ['Team/Plan', 'a é.txt']],
            ['/name-holds/keep', ['Team/Plan']],
        ] as const) {
            const posted = await post(socketPath, route, { paths });
            expect(posted.status).toBe(200);
            expect(await posted.json()).toEqual({ ok: true });
        }
        expect(engine.driveCalls).toEqual([['name-holds'], ['name-holds upload', ['Team/Plan', 'a é.txt']], ['name-holds keep', ['Team/Plan']]]);
    });

    test('a failure is 500 with its code; a malformed body is 400 EINVAL and reaches nothing; a wrong method is 405', async () => {
        const { socketPath, engine } = await start();
        const failed = await post(socketPath, '/name-holds/upload', { paths: ['broken'] });
        expect(failed.status).toBe(500);
        expect(await failed.json()).toEqual({ error: 'database is locked', code: 'EIO' });
        engine.driveCalls.length = 0;
        for (const body of ['{nope', {}, { paths: 'Team/Plan' }, { paths: ['a', 7] }]) {
            const res = await post(socketPath, '/name-holds/keep', body);
            expect(res.status).toBe(400);
            expect(((await res.json()) as { code: string }).code).toBe('EINVAL');
        }
        expect((await post(socketPath, '/name-holds', {})).status).toBe(405);
        expect((await call(socketPath, '/name-holds/keep')).status).toBe(405);
        expect(engine.driveCalls).toEqual([]);
    });
});

describe('/cut-short routes', () => {
    const post = (socketPath: string, route: string, body: unknown) =>
        call(socketPath, route, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });

    test('GET /cut-short lists them', async () => {
        const { socketPath, engine } = await start();
        const res = await call(socketPath, '/cut-short');
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ items: engine.cutShort });
    });

    test('POST /cut-short/upload and /cut-short/restore pass the paths through, as they are, and answer ok', async () => {
        const { socketPath, engine } = await start();
        for (const [route, paths] of [
            ['/cut-short/upload', ['report.pdf', 'Docs/new é.bin']],
            ['/cut-short/restore', ['report.pdf']],
            ['/cut-short/upload', []],
        ] as const) {
            const res = await post(socketPath, route, { paths });
            expect(res.status).toBe(200);
            expect(await res.json()).toEqual({ ok: true });
        }
        expect(engine.driveCalls).toEqual([
            ['cut-short upload', ['report.pdf', 'Docs/new é.bin']],
            ['cut-short restore', ['report.pdf']],
            ['cut-short upload', []],
        ]);
    });

    test('a put back refused for a new file is 400 EINVAL; any other failure is 500 with its code', async () => {
        const { socketPath } = await start();
        const refused = await post(socketPath, '/cut-short/restore', { paths: ['Docs/new é.bin'] });
        expect(refused.status).toBe(400);
        expect(await refused.json()).toEqual({ error: 'Proton Drive has no version of Docs/new é.bin to put back', code: 'EINVAL' });
        const busy = await post(socketPath, '/cut-short/restore', { paths: ['busy.bin'] });
        expect(busy.status).toBe(500);
        expect(await busy.json()).toEqual({ error: 'Proton Drive is busy moving files', code: 'EIO' });
        const failed = await post(socketPath, '/cut-short/upload', { paths: ['broken.bin'] });
        expect(failed.status).toBe(500);
        expect(await failed.json()).toEqual({ error: 'database is locked', code: 'EIO' });
    });

    test('a malformed body is 400 EINVAL and reaches nothing; a wrong method is 405; an unknown route 404', async () => {
        const { socketPath, engine } = await start();
        const bad = [
            await post(socketPath, '/cut-short/upload', '{nope'),
            await post(socketPath, '/cut-short/upload', '[]'),
            await post(socketPath, '/cut-short/upload', {}),
            await post(socketPath, '/cut-short/upload', { paths: 'report.pdf' }),
            await post(socketPath, '/cut-short/upload', { paths: ['report.pdf', 7] }),
            await post(socketPath, '/cut-short/restore', { paths: null }),
            await post(socketPath, '/cut-short/restore', { path: 'report.pdf' }),
            await post(socketPath, '/cut-short/restore', { paths: [['report.pdf']] }),
        ];
        for (const res of bad) {
            expect(res.status).toBe(400);
            expect(((await res.json()) as { code: string }).code).toBe('EINVAL');
        }
        expect((await post(socketPath, '/cut-short', {})).status).toBe(405);
        expect((await call(socketPath, '/cut-short/upload')).status).toBe(405);
        expect((await call(socketPath, '/cut-short/restore')).status).toBe(405);
        expect((await call(socketPath, '/cut-short/elsewhere')).status).toBe(404);
        expect(engine.driveCalls).toEqual([]);
    });
});

describe('POST /vfs/mount', () => {
    async function startWith(mountAgain?: () => Promise<void>) {
        const root = mkdtempSync(path.join(os.tmpdir(), 'pd-control-'));
        cleanups.push(() => rmSync(root, { recursive: true, force: true }));
        const socketPath = path.join(root, 'control.sock');
        const server = await startControlServer({ socketPath, engine: makeFake() as never, mountAgain });
        cleanups.push(() => server.stop());
        return socketPath;
    }

    test('mounts the drive again and answers ok', async () => {
        let calls = 0;
        const socketPath = await startWith(async () => {
            calls++;
        });
        const res = await call(socketPath, '/vfs/mount', { method: 'POST' });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true });
        expect(calls).toBe(1);
    });

    test('a refusal is 400 with its message and a code', async () => {
        const socketPath = await startWith(async () => {
            throw new Error('Not mounting over /home/me/ProtonDrive/a.txt');
        });
        const res = await call(socketPath, '/vfs/mount', { method: 'POST' });
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'Not mounting over /home/me/ProtonDrive/a.txt', code: 'EIO' });
    });

    test('with no supervisor (a plain folder) it is 400 with a clear error', async () => {
        const socketPath = await startWith();
        const res = await call(socketPath, '/vfs/mount', { method: 'POST' });
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error: string; code: string };
        expect(body.error).toMatch(/virtual drive/i);
        expect(body.code).toBe('EIO');
    });

    test('only POST', async () => {
        let calls = 0;
        const socketPath = await startWith(async () => {
            calls++;
        });
        expect((await call(socketPath, '/vfs/mount')).status).toBe(405);
        expect(calls).toBe(0);
    });
});

describe('/drive/storage: giving up a disk that is gone (#685)', () => {
    async function startWith(giveUpStorage?: (dir: string) => Promise<void>) {
        const root = mkdtempSync(path.join(os.tmpdir(), 'pd-control-'));
        cleanups.push(() => rmSync(root, { recursive: true, force: true }));
        const socketPath = path.join(root, 'control.sock');
        const server = await startControlServer({ socketPath, engine: makeFake() as never, giveUpStorage });
        cleanups.push(() => server.stop());
        return socketPath;
    }
    const post = (socketPath: string, body: unknown) =>
        call(socketPath, '/drive/storage', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });

    test('names the folder the user was shown, and says why it was refused', async () => {
        const given: string[] = [];
        const socketPath = await startWith(async (dir) => {
            given.push(dir);
            if (dir !== '/mnt/disk') throw new Error('The disk with your downloaded files is there');
        });
        const ok = await post(socketPath, { action: 'give-up', dir: '/mnt/disk' });
        expect([ok.status, await ok.json()]).toEqual([200, { ok: true }]);
        const refused = await post(socketPath, { action: 'give-up', dir: '/mnt/other' });
        expect([refused.status, await refused.json()]).toEqual([409, { error: 'The disk with your downloaded files is there', code: 'EEXIST' }]);
        for (const body of [{}, { action: 'give-up' }, { action: 'give-up', dir: '' }, { action: 'delete', dir: '/mnt/disk' }]) {
            expect((await post(socketPath, body)).status).toBe(400);
        }
        expect((await call(socketPath, '/drive/storage')).status).toBe(405);
        expect(given).toEqual(['/mnt/disk', '/mnt/other']);
        expect((await post(await startWith(), { action: 'give-up', dir: '/mnt/disk' })).status).toBe(404);
    });
});

describe('/share routes', () => {
    async function startWith(share?: ShareService, signedIn = true, shareLog?: (line: string) => void) {
        const root = mkdtempSync(path.join(os.tmpdir(), 'pd-control-'));
        cleanups.push(() => rmSync(root, { recursive: true, force: true }));
        const socketPath = path.join(root, 'control.sock');
        const server = await startControlServer({ socketPath, engine: makeFake() as never, share, shareSignedIn: () => signedIn, shareLog });
        cleanups.push(() => server.stop());
        return socketPath;
    }
    const service = { info: async () => ({ link: null, people: [] }) } as unknown as ShareService;

    test('/share/info answers through the control server', async () => {
        const res = await call(await startWith(service), '/share/info?path=Docs');
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ link: null, people: [] });
    });

    test("a failure is 500, and the daemon's log gets only its class", async () => {
        const lines: string[] = [];
        const failing = { info: async () => Promise.reject(new RangeError('a@b.co')) } as unknown as ShareService;
        const res = await call(await startWith(failing, true, (line) => lines.push(line)), '/share/info?path=Docs');
        expect(res.status).toBe(500);
        expect(lines).toEqual(['Sharing failed: RangeError']);
    });

    test('404 with no service wired, and 400 while signed out', async () => {
        expect((await call(await startWith(), '/share/info?path=Docs')).status).toBe(404);
        expect((await call(await startWith(service, false), '/share/info?path=Docs')).status).toBe(400);
    });

    // #257: the app gives up on a long list by closing its end of the socket; Bun then aborts the request's signal, which
    // the list is given, so the list stops asking Proton Drive for more
    test('the list hears it when the app hangs up', async () => {
        let entered!: () => void;
        const listing = new Promise<void>((resolve) => (entered = resolve));
        let given: AbortSignal | undefined;
        const waiting = {
            list: async (signal?: AbortSignal) => {
                given = signal;
                entered();
                // Waits for the abort, or gives up after a while so the server can stop
                await new Promise<void>((resolve) => {
                    signal?.addEventListener('abort', () => resolve(), { once: true });
                    setTimeout(resolve, 3000);
                });
                throw new ListCancelled();
            },
        } as unknown as ShareService;
        const socketPath = await startWith(waiting);
        // As the app asks (main.rs, control_request_at): its own socket, one request, Connection: close
        const app = net.createConnection({ path: socketPath });
        await new Promise((resolve) => app.once('connect', resolve));
        app.write('GET /share/list HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nAccept: application/json\r\n\r\n');
        await listing;
        expect(given?.aborted).toBe(false);
        const hungUpAt = performance.now();
        app.destroy();
        while (!given?.aborted && performance.now() - hungUpAt < 2000) await Bun.sleep(5);
        expect(given?.aborted).toBe(true);
    });
});

// #181: what the drive reports as its size: the account's storage, which the helper asks for now and then
describe('GET /vfs/space', () => {
    async function startWith(space?: () => Promise<{ usedSpace: number; maxSpace: number } | null>) {
        const root = mkdtempSync(path.join(os.tmpdir(), 'pd-control-'));
        cleanups.push(() => rmSync(root, { recursive: true, force: true }));
        const socketPath = path.join(root, 'control.sock');
        const server = await startControlServer({ socketPath, engine: makeFake() as never, space });
        cleanups.push(() => server.stop());
        return socketPath;
    }

    test("answers the account's storage", async () => {
        const socketPath = await startWith(async () => ({ usedSpace: 13_570_000_000, maxSpace: 510_000_000_000 }));
        const res = await call(socketPath, '/vfs/space');
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ space: { usedSpace: 13_570_000_000, maxSpace: 510_000_000_000 } });
    });

    test('null while it is not known, when it fails, or with nothing wired', async () => {
        expect(await (await call(await startWith(async () => null), '/vfs/space')).json()).toEqual({ space: null });
        const failing = await startWith(async () => {
            throw new Error('offline');
        });
        expect(await (await call(failing, '/vfs/space')).json()).toEqual({ space: null });
        expect(await (await call(await startWith(), '/vfs/space')).json()).toEqual({ space: null });
    });

    test('only GET', async () => {
        const socketPath = await startWith(async () => ({ usedSpace: 1, maxSpace: 2 }));
        expect((await call(socketPath, '/vfs/space', { method: 'POST' })).status).toBe(405);
    });
});

// S39 / #46: the user says the files missing from the folder, as they were shown (root and names), were deleted on
// purpose, so they go to the Proton Drive trash; #50: or keeps them in Proton Drive, online-only. Anything else than
// what is missing now is refused
describe('POST /sync/files-missing', () => {
    type Expected = { root: string; names: string[] };
    type Resolve = (action: FilesMissingAction, expected: Expected) => Promise<{ root: string; names: string[]; items: number }>;
    async function startWith(resolve?: Resolve) {
        const root = mkdtempSync(path.join(os.tmpdir(), 'pd-control-'));
        cleanups.push(() => rmSync(root, { recursive: true, force: true }));
        const socketPath = path.join(root, 'control.sock');
        const server = await startControlServer({ socketPath, engine: makeFake() as never, resolveFilesMissing: resolve });
        cleanups.push(() => server.stop());
        return socketPath;
    }
    const post = (socketPath: string, body: string) => call(socketPath, '/sync/files-missing', { method: 'POST', body });
    const shown = { root: '/home/u/ProtonDrive', names: ['Docs', 'Photos/p2.jpg'] };

    test('delete-in-cloud and keep-online-only each pass on what the user was shown, and answer what was done', async () => {
        const seen: Array<[FilesMissingAction, Expected]> = [];
        const socketPath = await startWith(async (action, expected) => {
            seen.push([action, expected]);
            return { root: '/home/u/ProtonDrive', names: ['Docs', 'Photos/p2.jpg'], items: 3 };
        });
        for (const action of ['delete-in-cloud', 'keep-online-only'] as const) {
            const res = await post(socketPath, JSON.stringify({ action, ...shown }));
            expect(res.status).toBe(200);
            expect(await res.json()).toEqual({ ok: true, root: '/home/u/ProtonDrive', names: ['Docs', 'Photos/p2.jpg'], items: 3 });
        }
        expect(seen).toEqual([
            ['delete-in-cloud', shown],
            ['keep-online-only', shown],
        ]);
    });

    test('with nothing missing, or something else missing than what was shown, either action is 409 with the reason', async () => {
        for (const action of ['delete-in-cloud', 'keep-online-only']) {
            for (const reason of ['Nothing is missing from /home/u/ProtonDrive', 'What is missing from /home/u/ProtonDrive has changed']) {
                const socketPath = await startWith(async () => {
                    throw new FilesMissingRefused(reason);
                });
                const res = await post(socketPath, JSON.stringify({ action, ...shown }));
                expect({ action, status: res.status }).toEqual({ action, status: 409 });
                expect(await res.json()).toEqual({ error: reason, code: 'EEXIST' });
            }
        }
    });

    test('anything but {action: "delete-in-cloud" | "keep-online-only", root, names} is 400 and does nothing; only POST', async () => {
        let calls = 0;
        const socketPath = await startWith(async () => {
            calls++;
            return { root: '/r', names: [], items: 0 };
        });
        const { root, names } = shown;
        const bodies = ['{}', '{"action":"keep"}', 'not json', '[]', JSON.stringify({ action: 'trash', root, names })];
        for (const action of ['delete-in-cloud', 'keep-online-only']) {
            bodies.push(
                JSON.stringify({ action }), // what the app sent before #46: it names nothing
                JSON.stringify({ action, names }),
                JSON.stringify({ action, root }),
                JSON.stringify({ action, root: '', names }),
                JSON.stringify({ action, root, names: [] }),
                JSON.stringify({ action, root, names: 'Docs' }),
                JSON.stringify({ action, root, names: ['Docs', 3] }),
                JSON.stringify({ action, root, names: [''] }),
            );
        }
        for (const body of bodies) {
            expect({ body, status: (await post(socketPath, body)).status }).toEqual({ body, status: 400 });
        }
        expect((await call(socketPath, '/sync/files-missing')).status).toBe(405);
        expect(calls).toBe(0);
        expect((await post(await startWith(), JSON.stringify({ action: 'keep-online-only', ...shown }))).status).toBe(404);
    });
});

describe('defaultControlSocketPath', () => {
    test('uses XDG_RUNTIME_DIR when set, else a per-uid tmp dir', () => {
        const saved = process.env.XDG_RUNTIME_DIR;
        try {
            process.env.XDG_RUNTIME_DIR = '/run/user/1234';
            expect(defaultControlSocketPath()).toBe('/run/user/1234/protondrive/control.sock');
            delete process.env.XDG_RUNTIME_DIR;
            const uid = process.getuid?.() ?? 'user';
            expect(defaultControlSocketPath()).toBe(path.join(os.tmpdir(), `protondrive-${uid}`, 'control.sock'));
        } finally {
            if (saved === undefined) delete process.env.XDG_RUNTIME_DIR;
            else process.env.XDG_RUNTIME_DIR = saved;
        }
    });
});

// #35: the user's choice when signed in to another account than the records are of
describe('POST /account/start-fresh', () => {
    async function startWith(startFresh?: () => Promise<void>) {
        const root = mkdtempSync(path.join(os.tmpdir(), 'pd-control-'));
        cleanups.push(() => rmSync(root, { recursive: true, force: true }));
        const socketPath = path.join(root, 'control.sock');
        const server = await startControlServer({ socketPath, engine: makeFake() as never, startFresh });
        cleanups.push(() => server.stop());
        return socketPath;
    }

    test('starts fresh, and says why when it can not', async () => {
        let started = 0;
        const ok = await startWith(async () => void (started += 1));
        expect((await call(ok, '/account/start-fresh', { method: 'POST', body: '{}' })).status).toBe(200);
        expect(started).toBe(1);
        expect((await call(ok, '/account/start-fresh')).status).toBe(405);
        const refused = await startWith(async () => {
            throw new Error('The files on this computer are synced with the same Proton account');
        });
        const res = await call(refused, '/account/start-fresh', { method: 'POST', body: '{}' });
        expect(res.status).toBe(409);
        expect(((await res.json()) as { error: string }).error).toContain('same Proton account');
        expect((await call(await startWith(), '/account/start-fresh', { method: 'POST', body: '{}' })).status).toBe(404);
    });
});

describe('the Shared with me folder in the drive (#629)', () => {
    function fakeShared() {
        const calls: unknown[][] = [];
        const drive: SharedDrive = {
            async children(rel) {
                calls.push(['children', rel]);
                if (rel === 'Nope') throw new DriveOpError('ENOENT', 'Not in Shared with me');
                return [{ name: 'Team', type: 'folder', size: 0, mtimeMs: 5, shared: true }];
            },
            async hydrate(rel, opener) {
                calls.push(['hydrate', rel, opener]);
                return { path: '/cache/abc-def' };
            },
            invalidate() {},
            async clearCache() {},
            async sweep() {
                return 0;
            },
            states(rel) {
                calls.push(['states', rel]);
                return rel === 'Team' ? { self: null, children: { 'a.txt': { availability: 'downloaded', transfer: null } } } : null;
            },
            async topNames() {
                return new Map();
            },
            async item() {
                return null;
            },
            servedRevision() {
                return undefined;
            },
            noteServed() {},
        };
        return { drive, calls };
    }

    async function startWith(
        opts: {
            engine?: ReturnType<typeof makeFake>;
            signedIn?: boolean;
            shared?: SharedDrive | null;
            localTop?: string[];
            shown?: boolean;
            edits?: SharedEdits;
        } = {},
    ) {
        const root = mkdtempSync(path.join(os.tmpdir(), 'pd-control-'));
        cleanups.push(() => rmSync(root, { recursive: true, force: true }));
        const socketPath = path.join(root, 'control.sock');
        const engine = opts.engine ?? makeFake();
        const shared = opts.shared === undefined ? fakeShared().drive : opts.shared;
        const server = await startControlServer({
            socketPath,
            engine: engine as never,
            shareSignedIn: () => opts.signedIn ?? true,
            ...(shared ? { sharedDrive: shared, localTopNames: () => opts.localTop ?? [], sharedInDrive: () => opts.shown ?? true } : {}),
            ...(opts.edits ? { sharedEdits: opts.edits } : {}),
            fileManager: {
                root: () => ({ syncDir: '/home/u/ProtonDrive', mode: 'virtual', mounted: true }),
                states: (rel: string) => (engine.statesAsked.push(rel), { self: null, children: {} }),
                events: { subscribe: () => () => {} },
            },
        });
        cleanups.push(() => server.stop());
        return { socketPath, engine };
    }
    const names = async (res: Response) => ((await res.json()) as { entries: VfsEntry[] }).entries.map((e) => e.name);
    const post = (socketPath: string, route: string, body: unknown) => call(socketPath, route, { method: 'POST', body: JSON.stringify(body) });

    test('the top gains the shared folder while signed in, marked shared, and not when signed out', async () => {
        const res = await call((await startWith()).socketPath, '/vfs/children?path=');
        const entries = ((await res.json()) as { entries: Array<VfsEntry & { shared?: boolean }> }).entries;
        expect(entries.map((e) => e.name)).toEqual(['Shared with me', 'Sub folder', 'résumé b.txt']);
        expect(entries[0]).toMatchObject({ name: 'Shared with me', type: 'folder', size: 0, shared: true });
        expect(entries.filter((e) => e.shared)).toHaveLength(1);
        expect(await names(await call((await startWith({ signedIn: false })).socketPath, '/vfs/children?path='))).toEqual(['Sub folder', 'résumé b.txt']);
    });

    test('a path inside it goes to the service, never the engine', async () => {
        const { drive, calls } = fakeShared();
        const { socketPath, engine } = await startWith({ shared: drive });
        expect(await names(await call(socketPath, `/vfs/children?path=${encodeURIComponent('Shared with me/Team')}`))).toEqual(['Team']);
        expect(await names(await call(socketPath, `/vfs/children?path=${encodeURIComponent('Shared with me')}`))).toEqual(['Team']);
        const nope = await call(socketPath, `/vfs/children?path=${encodeURIComponent('Shared with me/Nope')}`);
        expect(nope.status).toBe(400);
        expect(((await nope.json()) as { code: string }).code).toBe('ENOENT');
        expect(calls).toEqual([['children', 'Team'], ['children', ''], ['children', 'Nope']]);
        expect(engine.driveCalls.filter((c) => c[1] !== '')).toEqual([]);
    });

    test('a My files item of that name keeps it: the folder is Shared with me (1), and Shared with me/x is My files', async () => {
        const engine = makeFake();
        const list = engine.vfsChildren.bind(engine);
        engine.vfsChildren = (rel: string) => (rel === '' ? [{ name: 'Shared with me', type: 'folder', size: 0, mtimeMs: 1 }] : list(rel));
        const { drive, calls } = fakeShared();
        const { socketPath } = await startWith({ engine, shared: drive });
        expect(await names(await call(socketPath, '/vfs/children?path='))).toEqual(['Shared with me', 'Shared with me (1)']);
        await call(socketPath, `/vfs/children?path=${encodeURIComponent('Shared with me/x')}`);
        expect(engine.driveCalls).toContainEqual(['children', 'Shared with me/x']);
        await call(socketPath, `/vfs/children?path=${encodeURIComponent('Shared with me (1)/Team')}`);
        expect(calls).toEqual([['children', 'Team']]);
    });

    test('an item only in the backing store keeps the name too', async () => {
        const { socketPath } = await startWith({ localTop: ['Shared with me'] });
        expect(await names(await call(socketPath, '/vfs/children?path='))).toContain('Shared with me (1)');
    });

    test('an open of a shared file answers the cached path, with the opener', async () => {
        const { drive, calls } = fakeShared();
        const { socketPath, engine } = await startWith({ shared: drive });
        const res = await post(socketPath, '/vfs/hydrate', { path: 'Shared with me/Team/a.txt', opener: 'gedit' });
        expect(await res.json()).toEqual({ ok: true, path: '/cache/abc-def' });
        expect(calls).toEqual([['hydrate', 'Team/a.txt', 'gedit']]);
        expect(engine.driveCalls).toEqual([['children', '']]); // only to find the folder's name
        expect(engine.touched).toEqual(['Shared with me/Team/a.txt']); // its status icon changes (#637)
    });

    test("the file managers' status icons in the folder come from its service, and My files' from the engine (#637)", async () => {
        const { drive, calls } = fakeShared();
        const { socketPath, engine } = await startWith({ shared: drive });
        const states = (folder: string) => call(socketPath, `/fm/states?path=${encodeURIComponent(`/home/u/ProtonDrive/${folder}`)}`);
        const team = await states('Shared with me/Team');
        expect(team.status).toBe(200);
        expect(((await team.json()) as { children: unknown }).children).toEqual({ 'a.txt': { availability: 'downloaded', transfer: null } });
        expect((await states('Shared with me/Elsewhere')).status).toBe(404);
        await states('Docs');
        expect(calls).toEqual([['states', 'Team'], ['states', 'Elsewhere']]);
        expect(engine.statesAsked).toEqual(['Docs']);
    });

    test('a rename into, out of or within it, a delete and a truncate answer EROFS, and the engine is never asked', async () => {
        const { socketPath, engine } = await startWith();
        const refused = [
            await post(socketPath, '/vfs/rename', { from: 'Shared with me/Team/a.txt', to: 'Shared with me/Team/b.txt' }),
            await post(socketPath, '/vfs/rename', { from: 'Shared with me/Team/a.txt', to: 'a.txt' }),
            await post(socketPath, '/vfs/rename', { from: 'a.txt', to: 'Shared with me/a.txt' }),
            await post(socketPath, '/vfs/rename', { from: 'Shared with me', to: 'Elsewhere' }),
            await post(socketPath, '/vfs/delete', { path: 'Shared with me/Team' }),
            await post(socketPath, '/vfs/delete', { path: 'Shared with me', trash: true }),
            await post(socketPath, '/vfs/truncate', { path: 'Shared with me/Team/a.txt' }),
        ];
        for (const res of refused) {
            expect(res.status).toBe(400);
            expect(((await res.json()) as { code: string }).code).toBe('EROFS');
        }
        expect(engine.driveCalls.filter((c) => c[0] !== 'children')).toEqual([]);
    });

    // Editing items shared with Editor access (#635): what the helper asks of the folder's edits
    function fakeEdits() {
        const calls: unknown[][] = [];
        const edits = {
            async write(rel: string, o: { truncate: boolean }) {
                calls.push(['write', rel, o.truncate]);
                return { path: '/work/abc' };
            },
            async create(rel: string) {
                calls.push(['create', rel]);
                return { path: '/work/new' };
            },
            closed(rel: string) {
                calls.push(['closed', rel]);
            },
            async mkdir(rel: string) {
                calls.push(['mkdir', rel]);
            },
            async rename(from: string, to: string) {
                calls.push(['rename', from, to]);
            },
            async remove(rel: string, opts?: unknown) {
                calls.push(['remove', rel, opts]);
            },
            readPath: (rel: string) => (rel === 'Team/edited.txt' ? '/work/edited' : null),
            aliasOf: (rel: string) => (rel === 'Team/a.txt~' ? 'Team/a.txt' : null),
            overlay: (_rel: string, entries: VfsEntry[]) => [...entries, { name: 'new.txt', type: 'file', size: 1, mtimeMs: 1, shared: true, writable: true }],
        } as unknown as SharedEdits;
        return { edits, calls };
    }

    test('a write, a create, a close and a new folder in the folder go to its edits; elsewhere, or without them, EROFS (#635)', async () => {
        const { edits, calls } = fakeEdits();
        const { socketPath } = await startWith({ edits });
        const answer = async (route: string, body: unknown) => {
            const res = await post(socketPath, route, body);
            return [res.status, await res.json()];
        };
        expect(await answer('/vfs/shared/write', { path: 'Shared with me/Team/a.txt', truncate: true })).toEqual([200, { ok: true, path: '/work/abc' }]);
        expect(await answer('/vfs/shared/create', { path: 'Shared with me/Team/n.txt' })).toEqual([200, { ok: true, path: '/work/new' }]);
        expect(await answer('/vfs/shared/closed', { path: 'Shared with me/Team/n.txt' })).toEqual([200, { ok: true }]);
        expect(await answer('/vfs/shared/mkdir', { path: 'Shared with me/Team/Q2' })).toEqual([200, { ok: true }]);
        expect(calls).toEqual([
            ['write', 'Team/a.txt', true],
            ['create', 'Team/n.txt'],
            ['closed', 'Team/n.txt'],
            ['mkdir', 'Team/Q2'],
        ]);
        expect((await answer('/vfs/shared/write', { path: 'Docs/a.txt' }))[1]).toMatchObject({ code: 'EROFS' });
        const without = await startWith();
        expect(((await (await post(without.socketPath, '/vfs/shared/create', { path: 'Shared with me/Team/n.txt' })).json()) as { code: string }).code).toBe('EROFS');
    });

    test('a rename and a delete in the folder go to its edits; between My files and the folder EXDEV (#635)', async () => {
        const { edits, calls } = fakeEdits();
        const { socketPath, engine } = await startWith({ edits });
        expect((await post(socketPath, '/vfs/rename', { from: 'Shared with me/Team/a.txt', to: 'Shared with me/Team/b.txt' })).status).toBe(200);
        expect((await post(socketPath, '/vfs/delete', { path: 'Shared with me/Team/.~lock.a#' })).status).toBe(200);
        // An rmdir and a Move to Trash keep what they are: an empty folder only, or the item whole (#654)
        expect((await post(socketPath, '/vfs/delete', { path: 'Shared with me/Team/Q2', onlyIfEmpty: true })).status).toBe(200);
        expect((await post(socketPath, '/vfs/delete', { path: 'Shared with me/Team/Q3', trash: true })).status).toBe(200);
        expect(calls).toEqual([
            ['rename', 'Team/a.txt', 'Team/b.txt'],
            ['remove', 'Team/.~lock.a#', { onlyIfEmpty: false, trash: false }],
            ['remove', 'Team/Q2', { onlyIfEmpty: true, trash: false }],
            ['remove', 'Team/Q3', { onlyIfEmpty: false, trash: true }],
        ]);
        for (const [from, to] of [
            ['a.txt', 'Shared with me/Team/a.txt'],
            ['Shared with me/Team/a.txt', 'Docs/a.txt'],
        ]) {
            const res = await post(socketPath, '/vfs/rename', { from, to });
            expect(((await res.json()) as { code: string }).code).toBe('EXDEV');
        }
        expect(engine.driveCalls.filter((c) => c[0] !== 'children')).toEqual([]);
    });

    test('a read of an edited file or of an alias opens its working copy or the original; listings show working copies (#635)', async () => {
        const { edits } = fakeEdits();
        const shared = fakeShared();
        const { socketPath } = await startWith({ edits, shared: shared.drive });
        const opened = async (path: string) => ((await (await post(socketPath, '/vfs/hydrate', { path })).json()) as { path: string }).path;
        expect(await opened('Shared with me/Team/edited.txt')).toBe('/work/edited');
        expect(await opened('Shared with me/Team/a.txt~')).toBe('/cache/abc-def');
        expect(shared.calls).toContainEqual(['hydrate', 'Team/a.txt', undefined]);
        expect(await names(await call(socketPath, `/vfs/children?path=${encodeURIComponent('Shared with me/Team')}`))).toEqual(['Team', 'new.txt']);
    });

    test("hidden in Settings, the folder isn't there, and its name is My files' (#638)", async () => {
        const { socketPath, engine } = await startWith({ shown: false });
        expect(await names(await call(socketPath, '/vfs/children?path='))).toEqual(['Sub folder', 'résumé b.txt']);
        expect((await post(socketPath, '/vfs/rename', { from: 'a.txt', to: 'Shared with me/a.txt' })).status).toBe(200);
        expect(engine.driveCalls).toContainEqual(['rename', 'a.txt', 'Shared with me/a.txt', { noReplace: false }]);
    });

    test("the drive's actions on what is shared with you are refused, saying why, and the engine is never asked (#648)", async () => {
        const { socketPath, engine } = await startWith();
        for (const path of ['Shared with me', 'Shared with me/Team/a.txt', '/Shared with me/Team']) {
            for (const action of ['pin', 'free', 'hide']) {
                const res = await post(socketPath, '/availability', { path, action });
                expect(res.status).toBe(400);
                expect(await res.json()).toEqual({ error: "Items shared with you are read-only: they can't be kept on this device, freed or hidden" });
            }
        }
        expect(engine.calls).toEqual([]);
    });

    test('at the top, the folder has no status icon and no actions in Files (#648)', async () => {
        const { socketPath } = await startWith();
        const res = await call(socketPath, `/fm/states?path=${encodeURIComponent('/home/u/ProtonDrive')}`);
        const top = (await res.json()) as { children: Record<string, unknown>; sharedFolder?: string };
        expect(top.children).toEqual({ 'Shared with me': null });
        expect(top.sharedFolder).toBe('Shared with me'); // Files shows it with the Public folder's icon (#651)
    });

    test('a path written with extra slashes is refused EROFS too, and the engine is never asked (#633)', async () => {
        const { socketPath, engine } = await startWith();
        const refused = [
            await post(socketPath, '/vfs/rename', { from: 'a.txt', to: '/Shared with me/a.txt' }),
            await post(socketPath, '/vfs/rename', { from: 'Shared with me/Team/a.txt/', to: 'a.txt' }),
            await post(socketPath, '/vfs/delete', { path: '//Shared with me/Team' }),
            await post(socketPath, '/vfs/truncate', { path: '/Shared with me/Team/a.txt' }),
        ];
        for (const res of refused) {
            expect(res.status).toBe(400);
            expect(((await res.json()) as { code: string }).code).toBe('EROFS');
        }
        expect(engine.driveCalls.filter((c) => c[0] !== 'children')).toEqual([]);
    });

    test('without the service, or signed out, nothing changes', async () => {
        for (const opts of [{ shared: null }, { signedIn: false }]) {
            const { socketPath, engine } = await startWith(opts);
            await post(socketPath, '/vfs/delete', { path: 'Shared with me/x' });
            await post(socketPath, '/vfs/hydrate', { path: 'Shared with me/x' });
            expect(engine.driveCalls).toContainEqual(['delete', 'Shared with me/x', { onlyIfEmpty: false, trash: false }]);
            expect(engine.driveCalls).toContainEqual(['hydrate', 'Shared with me/x']);
        }
    });
});
