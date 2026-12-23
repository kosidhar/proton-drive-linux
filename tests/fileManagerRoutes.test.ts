import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startControlServer } from '../src/daemon/controlServer';
import {
    driveRelPath,
    EventFeed,
    fileManagerRoute,
    type FileManagerSource,
    type LineSink,
    openEventStreams,
    statesOnlyWhileMounted,
} from '../src/daemon/fileManagerRoutes';
import { StateEvents } from '../src/sync/stateEvents';
import type { FolderStates } from '../src/sync/syncEngine';

const cleanups: Array<() => void | Promise<void>> = [];
// Waits for a stream to be let go of: closing one is seen by the server a moment later, a long one under the load of the
// whole suite (#118)
const until = async (done: () => boolean, ms = 2500) => {
    for (const end = Date.now() + ms; !done() && Date.now() < end; ) await Bun.sleep(10);
};
afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
});

const SYNC_DIR = '/home/u/ProtonDrive';

// StateEvents whose changes go out when the test says
function manualEvents() {
    let due: (() => void) | null = null;
    const events = new StateEvents({
        schedule: (run) => {
            due = run;
            return () => {
                due = null;
            };
        },
    });
    return {
        events,
        flush: () => {
            const run = due;
            due = null;
            run?.();
        },
    };
}

function makeSource(events: StateEvents, asked: string[] = []): FileManagerSource {
    return {
        root: () => ({ syncDir: SYNC_DIR, mode: 'virtual', mounted: true }),
        states: (relPath: string): FolderStates | null => {
            asked.push(relPath);
            if (relPath === 'a file.txt') return null;
            return {
                self: relPath === '' ? null : { availability: 'pinned', transfer: null },
                children: { 'résumé b.txt': { availability: 'online-only', transfer: null }, '.git': null },
            };
        },
        events,
    };
}

function fakeSink(room = 64) {
    const lines: unknown[] = [];
    let closed = false;
    const sink: LineSink = {
        enqueue: (line) => {
            lines.push(JSON.parse(line));
            room--;
        },
        close: () => {
            closed = true;
        },
        get desiredSize() {
            return room;
        },
    };
    return {
        sink,
        lines,
        get closed() {
            return closed;
        },
        setRoom: (n: number) => {
            room = n;
        },
    };
}

describe('driveRelPath', () => {
    test('maps paths inside the drive, and nothing else', () => {
        expect(driveRelPath(SYNC_DIR, SYNC_DIR)).toBe('');
        expect(driveRelPath(SYNC_DIR, `${SYNC_DIR}/`)).toBe('');
        expect(driveRelPath(SYNC_DIR, `${SYNC_DIR}/Docs/a b`)).toBe('Docs/a b');
        expect(driveRelPath(SYNC_DIR, `${SYNC_DIR}2/Docs`)).toBeNull();
        expect(driveRelPath(SYNC_DIR, `${SYNC_DIR}/../x`)).toBeNull();
        expect(driveRelPath(SYNC_DIR, '/tmp')).toBeNull();
        expect(driveRelPath(`${SYNC_DIR}/`, `${SYNC_DIR}/Docs`)).toBe('Docs');
    });
});

describe('EventFeed', () => {
    // #128: a send that fails ends the stream (so its slot is let go of), and a failure in one feed is that feed's only
    test('a send that fails closes the stream and lets go of the events', () => {
        const { events, flush } = manualEvents();
        const out = fakeSink();
        new EventFeed(out.sink, makeSource(events), { pingMs: 0 });
        (out.sink as any).enqueue = () => {
            throw new Error('reader gone');
        };
        events.touch('Docs/a.txt');
        flush();
        expect(out.closed).toBe(true);
        expect(events.listenerCount).toBe(0);
    });

    test('a feed whose hello cannot be sent subscribes to nothing and keeps no ping', () => {
        const { events } = manualEvents();
        const out = fakeSink();
        (out.sink as any).enqueue = () => {
            throw new Error('reader gone');
        };
        const feed = new EventFeed(out.sink, makeSource(events), { pingMs: 1000 });
        expect(feed.isClosed).toBe(true);
        expect(out.closed).toBe(true);
        expect(events.listenerCount).toBe(0);
        expect((feed as any).ping).toBeNull();
    });

    test('the root failing as a change is sent ends that feed only, and the other feeds still get it', () => {
        const { events, flush } = manualEvents();
        let rootFails = false;
        const failing = { ...makeSource(events), root: () => {
            if (rootFails) throw new Error('settings gone');
            return { syncDir: SYNC_DIR, mode: 'virtual' as const, mounted: true };
        } } as FileManagerSource;
        const broken = fakeSink();
        const fine = fakeSink();
        new EventFeed(broken.sink, failing, { pingMs: 0 });
        new EventFeed(fine.sink, makeSource(events), { pingMs: 0 });
        rootFails = true;
        events.touch('Docs/a.txt');
        expect(() => flush()).not.toThrow();
        expect(broken.closed).toBe(true);
        expect(events.listenerCount).toBe(1);
        expect(fine.lines.at(-1)).toMatchObject({ type: 'changed' });
    });

    test('says hello, then sends changes with absolute paths, and resets', () => {
        const { events, flush } = manualEvents();
        const out = fakeSink();
        const feed = new EventFeed(out.sink, makeSource(events), { pingMs: 0 });
        events.touch('Docs/a.txt');
        events.touchSubtree('Music');
        flush();
        events.reset();
        flush();
        expect(out.lines).toEqual([
            { type: 'hello', syncDir: SYNC_DIR, mode: 'virtual', backups: [] },
            {
                type: 'changed',
                paths: [SYNC_DIR, `${SYNC_DIR}/Docs`, `${SYNC_DIR}/Docs/a.txt`, `${SYNC_DIR}/Music`],
                subtrees: [`${SYNC_DIR}/Music`],
            },
            { type: 'reset', syncDir: SYNC_DIR, mode: 'virtual', backups: [] },
        ]);
        feed.stop();
        expect(events.listenerCount).toBe(0);
    });

    test('a reader that falls behind gets a reset, and the stream ends and lets go of the events', () => {
        const { events, flush } = manualEvents();
        const out = fakeSink();
        new EventFeed(out.sink, makeSource(events), { pingMs: 0 });
        out.setRoom(0);
        events.touch('a');
        flush();
        expect(out.lines.at(-1)).toEqual({ type: 'reset', syncDir: SYNC_DIR, mode: 'virtual', backups: [] });
        expect(out.closed).toBe(true);
        expect(events.listenerCount).toBe(0);
        events.touch('b');
        flush();
        expect(out.lines.length).toBe(2);
    });

    test('a sink that throws stops the feed', () => {
        const { events, flush } = manualEvents();
        let calls = 0;
        const sink: LineSink = {
            enqueue: () => {
                if (++calls > 1) throw new TypeError('closed');
            },
            close: () => {},
            desiredSize: 10,
        };
        const feed = new EventFeed(sink, makeSource(events), { pingMs: 0 });
        events.touch('a');
        flush();
        expect(feed.isClosed).toBe(true);
        expect(events.listenerCount).toBe(0);
    });
});

describe('file manager routes on the control socket', () => {
    async function start(withSource = true) {
        const root = mkdtempSync(path.join(os.tmpdir(), 'pd-fm-'));
        const socketPath = path.join(root, 'control.sock');
        const manual = manualEvents();
        const asked: string[] = [];
        const server = await startControlServer({
            socketPath,
            engine: {} as never,
            ...(withSource ? { fileManager: makeSource(manual.events, asked) } : {}),
        });
        cleanups.push(() => rmSync(root, { recursive: true, force: true }));
        cleanups.push(() => server.stop());
        const call = (pathAndQuery: string, init: RequestInit = {}) =>
            fetch(`http://localhost${pathAndQuery}`, { unix: socketPath, ...init } as RequestInit);
        return { call, asked, ...manual };
    }

    test('GET /fm/root', async () => {
        const { call } = await start();
        expect(await (await call('/fm/root')).json()).toEqual({ syncDir: SYNC_DIR, mode: 'virtual', mounted: true, backups: [] });
    });

    test('GET /fm/states maps the folder into the drive, and refuses what is outside it', async () => {
        const { call, asked } = await start();
        const q = (p: string) => `/fm/states?path=${encodeURIComponent(p)}`;
        const res = await call(q(`${SYNC_DIR}/Docs/é x`));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
            path: `${SYNC_DIR}/Docs/é x`,
            self: { availability: 'pinned', transfer: null },
            children: { 'résumé b.txt': { availability: 'online-only', transfer: null }, '.git': null },
        });
        expect((await call(q(SYNC_DIR))).status).toBe(200);
        expect(asked).toEqual(['Docs/é x', '']);
        expect((await call(q(`${SYNC_DIR}/a file.txt`))).status).toBe(404);
        expect((await call(q(`${SYNC_DIR}/../etc`))).status).toBe(404);
        expect((await call(q('/tmp'))).status).toBe(404);
        expect((await call(q('relative/path'))).status).toBe(400);
        expect((await call('/fm/states')).status).toBe(400);
        expect((await call('/fm/root', { method: 'POST' })).status).toBe(405);
    });

    test('without a source the routes are 404', async () => {
        const { call } = await start(false);
        expect((await call('/fm/root')).status).toBe(404);
    });

    test('GET /fm/events streams hello and changes, and a closed reader lets go', async () => {
        const { call, events, flush } = await start();
        const abort = new AbortController();
        const res = await call('/fm/events', { signal: abort.signal });
        expect(res.headers.get('content-type')).toBe('application/x-ndjson');
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        let buffered = '';
        const nextLine = async () => {
            while (!buffered.includes('\n')) {
                const { value, done } = await reader.read();
                if (done) throw new Error('stream ended');
                buffered += decoder.decode(value);
            }
            const at = buffered.indexOf('\n');
            const line = buffered.slice(0, at);
            buffered = buffered.slice(at + 1);
            return JSON.parse(line);
        };
        expect(await nextLine()).toEqual({ type: 'hello', syncDir: SYNC_DIR, mode: 'virtual', backups: [] });
        expect(events.listenerCount).toBe(1);
        events.touch('Docs');
        flush();
        expect(await nextLine()).toEqual({ type: 'changed', paths: [SYNC_DIR, `${SYNC_DIR}/Docs`], subtrees: [] });

        abort.abort();
        await until(() => events.listenerCount === 0);
        expect(events.listenerCount).toBe(0);
        expect(openEventStreams()).toBe(0);
    });

    test('a stream whose request was gone before it started is not left counted', () => {
        const { events } = manualEvents();
        const url = new URL('http://localhost/fm/events');
        const res = fileManagerRoute(new Request(url, { signal: AbortSignal.abort() }), url, makeSource(events, []));
        expect(res.status).toBe(200);
        expect(openEventStreams()).toBe(0);
    });

    // #125: the count went up before the feed existed, and stayed up when making it threw
    test('a stream whose feed cannot start is answered with an error and not left counted', async () => {
        await until(() => openEventStreams() === 0);
        const { events } = manualEvents();
        const url = new URL('http://localhost/fm/events');
        const noRoot = { ...makeSource(events, []), root: () => { throw new Error('no settings yet'); } } as FileManagerSource;
        expect(fileManagerRoute(new Request(url), url, noRoot).status).toBe(503);
        expect(openEventStreams()).toBe(0);
        // Failing after the hello was queued: no subscription is left either
        const noEvents = {
            ...makeSource(events, []),
            events: { subscribe: () => { throw new Error('closed'); } },
        } as unknown as FileManagerSource;
        expect(fileManagerRoute(new Request(url), url, noEvents).status).toBe(503);
        expect(openEventStreams()).toBe(0);
    });

    // #128: on a real stream, a send that fails (here, the stream errored under it) lets go of the stream's slot
    test('a stream whose send fails lets go of its slot', async () => {
        await until(() => openEventStreams() === 0);
        const { events, flush } = manualEvents();
        const url = new URL('http://localhost/fm/events');
        const res = fileManagerRoute(new Request(url), url, makeSource(events, []));
        expect(openEventStreams()).toBe(1);
        const reader = res.body!.getReader();
        await reader.read(); // the hello
        // The stream errors under the feed (a broken connection): sending and closing it both throw from here on
        const enqueue = ReadableStreamDefaultController.prototype.enqueue;
        const close = ReadableStreamDefaultController.prototype.close;
        ReadableStreamDefaultController.prototype.enqueue = () => {
            throw new TypeError('Invalid state');
        };
        ReadableStreamDefaultController.prototype.close = () => {
            throw new TypeError('Invalid state');
        };
        try {
            events.touch('Docs');
            flush();
        } finally {
            ReadableStreamDefaultController.prototype.enqueue = enqueue;
            ReadableStreamDefaultController.prototype.close = close;
        }
        expect(openEventStreams()).toBe(0);
        expect(events.listenerCount).toBe(0);
    });

    test('a 17th event stream is refused', async () => {
        // The cap counts every stream in this process: one another test closed may not be let go of yet (#118)
        await until(() => openEventStreams() === 0);
        expect(openEventStreams()).toBe(0);
        const { call } = await start();
        const aborts: AbortController[] = [];
        cleanups.push(() => aborts.forEach((a) => a.abort()));
        for (let i = 0; i < 16; i++) {
            const abort = new AbortController();
            aborts.push(abort);
            const res = await call('/fm/events', { signal: abort.signal });
            expect(res.status).toBe(200);
        }
        expect((await call('/fm/events')).status).toBe(503);
        aborts.forEach((a) => a.abort());
        await until(() => openEventStreams() === 0);
        expect(openEventStreams()).toBe(0);
    }, 15_000);
});

describe('controlServerOptions wires the file manager to the engine and the drive', () => {
    test('root from the settings and the drive status; states and events from the engine', async () => {
        const { controlServerOptions } = await import('../src/daemon/controlWiring');
        const { events } = manualEvents();
        const asked: string[] = [];
        const backups = { folders: () => [], onChange: () => () => {} };
        const versions = {};
        const opts = controlServerOptions({
            socketPath: '/nowhere',
            engine: { itemStates: (rel: string) => (asked.push(rel), null), stateEvents: events } as never,
            drive: { status: () => ({ mode: 'plain', mounted: false, reason: null }) } as never,
            stateDb: { getSettings: () => ({ syncDir: '/home/u/Drive' }) } as never,
            signIn: (async () => ({ signInUrl: '' })) as never,
            signOut: async () => {},
            makeRemoteFolder: (async () => ({ uid: 'x', name: 'x' })) as never,
            backups: backups as never,
            versions: versions as never,
        });
        expect(opts.versions as unknown).toBe(versions);
        expect(opts.fileManager!.backups as unknown).toBe(backups);
        expect(opts.fileManager!.root()).toEqual({ syncDir: '/home/u/Drive', mode: 'plain', mounted: false });
        expect(opts.fileManager!.states('Docs')).toBeNull();
        expect(asked).toEqual(['Docs']);
        expect(opts.fileManager!.events).toBe(events);
    });
});

// #582: with the virtual drive not mounted, the mount point is a bare folder: what is in it isn't the drive's, so no item
// there gets a state (Files and Nemo showed cloud items' emblems on bare files of the same name). The plain folder is
// always the drive.
describe('states while the virtual drive is not mounted (#582)', () => {
    const states: FolderStates = { self: { availability: 'pinned', transfer: null }, children: { 'a.txt': { availability: 'pinned', transfer: null } } };
    const source = (mode: 'virtual' | 'plain', mounted: boolean): FileManagerSource =>
        statesOnlyWhileMounted({
            root: () => ({ syncDir: SYNC_DIR, mode, mounted }),
            states: () => states,
            events: new StateEvents(),
        });
    const ask = (s: FileManagerSource) => fileManagerRoute(new Request('http://x/fm/states'), new URL(`http://x/fm/states?path=${SYNC_DIR}/Docs`), s);

    test('the virtual drive not mounted: no states, as for a folder not in the drive', async () => {
        const res = ask(source('virtual', false));
        expect(res.status).toBe(404);
    });

    test('the virtual drive mounted, or the plain folder: the states', async () => {
        for (const [mode, mounted] of [
            ['virtual', true],
            ['plain', false],
            ['plain', true],
        ] as const) {
            const res = ask(source(mode, mounted));
            expect([mode, mounted, res.status]).toEqual([mode, mounted, 200]);
            expect(((await res.json()) as FolderStates).children['a.txt']).toEqual({ availability: 'pinned', transfer: null });
        }
    });
});

// #718: backed-up folders are shown with the drive, each from its own engine
describe('backed-up folders', () => {
    const DOCS = '/home/u/Documents';
    const setup = () => {
        const drive = manualEvents();
        const docs = manualEvents();
        const music = manualEvents();
        const asked: string[] = [];
        const folder = (path: string, events: StateEvents) => ({
            path,
            engine: {
                itemStates: (relPath: string): FolderStates | null => {
                    asked.push(`${path}:${relPath}`);
                    return relPath === 'gone' ? null : { self: null, children: { 'x.txt': { availability: 'pinned', transfer: 'syncing' } } };
                },
                stateEvents: events,
            },
        });
        const all = { docs: folder(DOCS, docs.events), music: folder('/data/Music', music.events) };
        let folders = [all.docs];
        const listeners = new Set<() => void>();
        const source: FileManagerSource = {
            ...makeSource(drive.events, asked),
            backups: {
                folders: () => folders,
                onChange: (listener) => {
                    listeners.add(listener);
                    return () => listeners.delete(listener);
                },
            },
        };
        return { drive, docs, music, asked, source, all, listeners, set: (now: typeof folders) => { folders = now; listeners.forEach((l) => l()); } };
    };
    const ask = (source: FileManagerSource, route: string) => fileManagerRoute(new Request('http://x/'), new URL(`http://x${route}`), source);

    test('are named with the drive, and their items have the states of their own engine', async () => {
        const { source, asked } = setup();
        expect(await ask(source, '/fm/root').json()).toEqual({ syncDir: SYNC_DIR, mode: 'virtual', mounted: true, backups: [DOCS] });
        const res = ask(source, `/fm/states?path=${DOCS}/Taxes`);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ path: `${DOCS}/Taxes`, self: null, children: { 'x.txt': { availability: 'pinned', transfer: 'syncing' } } });
        expect(ask(source, `/fm/states?path=${DOCS}`).status).toBe(200);
        expect(asked).toEqual([`${DOCS}:Taxes`, `${DOCS}:`]);
        expect(ask(source, `/fm/states?path=${DOCS}/gone`).status).toBe(404);
        expect(ask(source, `/fm/states?path=${DOCS}-old`).status).toBe(404);
    });

    test('have states while the drive is not mounted too', () => {
        const { source } = setup();
        const unmounted = statesOnlyWhileMounted({ ...source, root: () => ({ syncDir: SYNC_DIR, mode: 'virtual', mounted: false }) });
        expect(ask(unmounted, `/fm/states?path=${SYNC_DIR}/Docs`).status).toBe(404);
        expect(ask(unmounted, `/fm/states?path=${DOCS}`).status).toBe(200);
    });

    test('tell their changes by their own paths, and one added or removed tells the readers to start over', () => {
        const { source, docs, music, all, set, listeners } = setup();
        const { sink, lines } = fakeSink();
        const feed = new EventFeed(sink, source, { pingMs: 0 });
        const root = { syncDir: SYNC_DIR, mode: 'virtual' };
        expect(lines).toEqual([{ type: 'hello', ...root, backups: [DOCS] }]);
        docs.events.touch('Taxes/a.pdf');
        docs.flush();
        expect(lines.pop()).toEqual({ type: 'changed', paths: [DOCS, `${DOCS}/Taxes`, `${DOCS}/Taxes/a.pdf`], subtrees: [] });

        set([all.docs, all.music]);
        expect(lines.pop()).toEqual({ type: 'reset', ...root, backups: [DOCS, '/data/Music'] });
        music.events.touch('song.ogg');
        music.flush();
        expect(lines.pop()).toEqual({ type: 'changed', paths: ['/data/Music', '/data/Music/song.ogg'], subtrees: [] });
        expect(docs.events.listenerCount).toBe(1); // Not followed twice

        set([all.music]);
        expect(lines.pop()).toEqual({ type: 'reset', ...root, backups: ['/data/Music'] });
        expect(docs.events.listenerCount).toBe(0);
        feed.stop();
        expect([music.events.listenerCount, listeners.size]).toEqual([0, 0]);
    });
});
