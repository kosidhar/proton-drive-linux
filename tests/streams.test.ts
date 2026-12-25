import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createStreams, forgetStreamCache, isCopyingTool, PART_BYTES, streamCacheDir, STREAM_MIN_BYTES, type StreamsDeps } from '../src/daemon/streams';
import { DOWNLOAD_PLACES, downloadPlaces } from '../src/sdk/downloadPlaces';
import { DriveOpError } from '../src/sync/driveOps';
import { LOCAL_RESERVE_BYTES } from '../src/sync/syncEngine';

// Reading a large online-only file in parts, as an app asks for them (#516)

const MIB = 1024 * 1024;
const SIZE = 100 * MIB + 10; // 26 parts, the last one of 10 bytes
const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// The byte at a position of a version: its part's number, xor the version's
const byteAt = (position: number, version: number) => (Math.floor(position / PART_BYTES) + version * 100) & 0xff;

// Proton Drive as streams use it: 5 downloads at once, each keeping its place until it ends, as the SDK has it
function fakeProton() {
    const state = {
        version: 1,
        size: SIZE,
        places: 0,
        fetched: [] as number[], // the parts asked for, in order
        opened: 0, // downloaders made
        fail: [] as Array<Error | 'short' | 'hang'>, // what the next fetches do instead
        noBlockSizes: false,
        hold: null as Promise<void> | null, // every fetch waits for it
        trashed: false,
    };
    const sdk = {
        async getNode(uid: string) {
            return {
                uid,
                type: 'file',
                trashTime: state.trashed ? new Date() : undefined,
                activeRevision: { uid: `${uid}~r${state.version}`, claimedSize: state.size },
            };
        },
        async getFileRevisionDownloader(revisionUid: string, signal?: AbortSignal) {
            if (state.places >= 5) throw new Error('no place left');
            state.places++;
            state.opened++;
            const version = Number(revisionUid.split('~r')[1]);
            let ended = false;
            const end = () => {
                if (!ended) state.places--;
                ended = true;
            };
            return {
                getSeekableStream() {
                    if (state.noBlockSizes) throw new Error('Revision does not have defined claimed block sizes');
                    signal?.addEventListener('abort', end, { once: true });
                    let position = 0;
                    return {
                        async seek(to: number) {
                            position = to;
                        },
                        async read(bytes: number) {
                            state.fetched.push(position / PART_BYTES);
                            const outcome = state.fail.shift();
                            const aborted = new Promise<never>((_, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
                            aborted.catch(() => {});
                            if (outcome === 'hang') await aborted;
                            if (state.hold) await Promise.race([state.hold, aborted]);
                            if (outcome instanceof Error) {
                                end();
                                throw outcome;
                            }
                            const value = new Uint8Array(outcome === 'short' ? bytes - 1 : bytes).fill(byteAt(position, version));
                            position += bytes;
                            return { value, done: false };
                        },
                    };
                },
                downloadToStream() {
                    end();
                    return { completion: () => Promise.reject(new Error('aborted')) };
                },
            };
        },
    };
    return { state, sdk: sdk as unknown as StreamsDeps['sdk'] };
}

function setup(over: Partial<StreamsDeps> = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), 'streams-'));
    dirs.push(dir);
    const proton = fakeProton();
    const counted: Array<string | undefined> = [];
    const disk = { free: LOCAL_RESERVE_BYTES + 100_000 * MIB }; // without what the cache takes of it
    const cacheDir = path.join(dir, 'stream-cache');
    const cached = () => (existsSync(cacheDir) ? readdirSync(cacheDir) : []);
    const streams = createStreams({
        sdk: proton.sdk,
        engine: {
            streamable: async (rel) => ({ rel, uid: `uid-${rel}`, size: proton.state.size }),
            countDownload: (opener) => void counted.push(opener),
        },
        cacheDir,
        freeBytes: async () => disk.free - cached().reduce((sum, name) => sum + statSync(path.join(cacheDir, name)).size, 0),
        logger: { info() {}, warn() {}, debug() {}, error() {} },
        idleMs: 40,
        partTimeoutMs: 300,
        ...over,
    });
    const open = async (rel = 'film.mkv') => {
        const answer = await streams.open(rel, 'vlc');
        if (!('stream' in answer)) throw new Error('opened whole');
        return answer.stream;
    };
    // The part that holds the offset, checked byte for byte
    const read = async (stream: string, offset: number, version = 1) => {
        const part = await streams.read(stream, offset);
        const bytes = readFileSync(part.path);
        expect(bytes.length).toBe(part.length);
        expect(part.start).toBe(Math.floor(offset / PART_BYTES) * PART_BYTES);
        expect(bytes.equals(Buffer.alloc(bytes.length, byteAt(offset, version)))).toBe(true);
        return part;
    };
    return { ...proton, streams, open, read, counted, disk, cacheDir, cached, dir };
}

const settled = async (what: () => boolean) => {
    for (let i = 0; i < 200 && !what(); i++) await Bun.sleep(5);
    expect(what()).toBe(true);
};

describe('streaming a large online-only file (#516)', () => {
    test('the first bytes fetch one part, and reading there again fetches nothing', async () => {
        const d = setup();
        const stream = await d.open();
        expect(d.state.fetched).toEqual([]);
        expect(await d.read(stream, 0)).toMatchObject({ start: 0, length: PART_BYTES });
        await d.read(stream, 100);
        await Bun.sleep(20);
        expect(d.state.fetched).toEqual([0]);
        expect(d.counted).toEqual(['vlc']);
    });

    test('a seek fetches the part it lands in, and the last part has only the bytes there are', async () => {
        const d = setup();
        const stream = await d.open();
        await d.read(stream, 50 * MIB);
        expect(await d.read(stream, SIZE - 1)).toEqual({ path: expect.any(String), start: 100 * MIB, length: 10 });
        expect(d.state.fetched).toEqual([12, 25]);
    });

    test('reading in order fetches the next two parts ahead, and never past the end', async () => {
        const d = setup();
        const stream = await d.open();
        await d.read(stream, 0);
        await d.read(stream, PART_BYTES);
        await settled(() => d.cached().length === 4);
        expect(d.state.fetched).toEqual([0, 1, 2, 3]);
        await d.read(stream, 24 * PART_BYTES);
        await d.read(stream, 25 * PART_BYTES);
        await Bun.sleep(20);
        expect(d.state.fetched).toEqual([0, 1, 2, 3, 24, 25]);
    });

    test('a seek comes before the parts waiting to be read ahead', async () => {
        const d = setup();
        const stream = await d.open();
        await d.read(stream, 0);
        let go!: () => void;
        await d.read(stream, 0);
        const reading = d.read(stream, PART_BYTES);
        await reading;
        d.state.hold = new Promise((resolve) => (go = resolve));
        const seek = d.read(stream, 15 * PART_BYTES);
        await Bun.sleep(10);
        go();
        await seek;
        const at = d.state.fetched.indexOf(15);
        expect(at).toBeGreaterThan(-1);
        expect(at).toBeLessThanOrEqual(3); // at most the one under way before it
    });

    test('all of an open is of the version there was then; the next open has the new one', async () => {
        const d = setup();
        const first = await d.open();
        await d.read(first, 0);
        d.state.version = 2;
        await d.read(first, 40 * MIB);
        const second = await d.open();
        await d.read(second, 0, 2);
        await d.read(first, 0, 1);
    });

    test('two reads of one part at once fetch it once, for two opens too', async () => {
        const d = setup();
        const [a, b] = [await d.open(), await d.open()];
        await Promise.all([d.read(a, 0), d.read(a, 5), d.read(b, 9)]);
        expect(d.state.fetched).toEqual([0]);
    });

    test('a failed part is tried once more with a new downloader; failing again it is an error, and nothing is kept', async () => {
        const d = setup();
        const stream = await d.open();
        d.state.fail = [new Error('connection lost')];
        await d.read(stream, 0);
        expect(d.state.fetched).toEqual([0, 0]);
        d.state.fail = [new Error('damaged'), new Error('damaged')];
        await expect(d.streams.read(stream, 20 * MIB)).rejects.toMatchObject({ code: 'EIO' });
        expect(d.cached().length).toBe(1);
        await d.read(stream, 20 * MIB); // the stream itself goes on
    });

    test('a part that comes short is an error, never a short file', async () => {
        const d = setup();
        const stream = await d.open();
        d.state.fail = ['short', 'short'];
        await expect(d.streams.read(stream, 0)).rejects.toMatchObject({ code: 'EIO' });
        expect(d.cached()).toEqual([]);
    });

    test('a part that never comes is an error after a while, and gives its place back', async () => {
        const d = setup({ partTimeoutMs: 30 });
        const stream = await d.open();
        d.state.fail = ['hang', 'hang'];
        await expect(d.streams.read(stream, 0)).rejects.toMatchObject({ code: 'EIO' });
        await settled(() => d.state.places === 0);
    });

    test('an offset outside the file, or a stream not known, is an error', async () => {
        const d = setup();
        const stream = await d.open();
        for (const offset of [-1, SIZE, 1.5, Number.NaN]) await expect(d.streams.read(stream, offset)).rejects.toMatchObject({ code: 'EIO' });
        await expect(d.streams.read('nope', 0)).rejects.toMatchObject({ code: 'EIO' });
        expect(d.state.fetched).toEqual([]);
    });

    test('a downloader keeps its place only while it is used', async () => {
        const d = setup();
        const streams = [];
        for (let i = 0; i < 12; i++) streams.push(await d.open(`film${i}.mkv`));
        await settled(() => d.state.places === 0);
        await d.read(streams[0]!, 0);
        expect(d.state.places).toBe(1);
        await settled(() => d.state.places === 0);
        await d.read(streams[0]!, 40 * MIB); // a paused film goes on
    });
});

describe('keeping a large file an app goes on reading (#795)', () => {
    type Asked = { rel: string; uid: string; opener: string | undefined; wait: () => boolean };
    function keeping(answer: () => Promise<boolean> = () => new Promise(() => {}), on = true) {
        const asked: Asked[] = [];
        const clock = { now: 1_000_000 };
        const s = setup({
            now: () => clock.now,
            keep: {
                wanted: () => on,
                start: (rel, opts) => {
                    asked.push({ rel, ...opts });
                    return answer();
                },
            },
        });
        // Reads the parts one after another, the app taking `each` ms over every one
        const play = async (stream: string, parts: number[], each: number) => {
            for (const [i, n] of parts.entries()) {
                await s.read(stream, n * PART_BYTES);
                // Read in order, it gets the next two parts ahead while the app is busy with this one
                const next = i > 0 && parts[i - 1] === n - 1 ? [n + 1, n + 2].filter((m) => m < 26) : [];
                await settled(() => next.every((m) => s.cached().some((name) => name.endsWith(`-${m}`))));
                clock.now += each;
            }
        };
        return { ...s, asked, clock, play };
    }

    test('a look at a file, such as a thumbnail, keeps nothing, however slow the connection', async () => {
        const s = keeping();
        const film = await s.open();
        s.state.hold = Bun.sleep(1).then(() => void (s.clock.now += 40_000)); // the app waits, and that isn't use
        await s.play(film, [0, 25, 12], 100);
        expect(s.asked).toEqual([]);
        // Nor another look an hour later, by the same program
        s.clock.now += 3_600_000;
        await s.play(await s.open(), [0, 25, 12], 100);
        expect(s.asked).toEqual([]);
    });

    test('one read for 10 seconds is kept, once', async () => {
        const s = keeping();
        await s.play(await s.open(), [0, 1, 2], 4000);
        expect(s.asked).toEqual([]);
        await s.play(await s.open(), [3, 4, 5, 6], 4000); // opened again at once, as players do
        expect(s.asked.map(({ rel, uid, opener }) => ({ rel, uid, opener }))).toEqual([{ rel: 'film.mkv', uid: 'uid-film.mkv', opener: 'vlc' }]);
    });

    test('so is one read through at once, after 64 MB of it', async () => {
        const s = keeping();
        const film = await s.open();
        await s.play(film, Array.from({ length: 15 }, (_, n) => n), 0);
        await s.play(film, [3, 4, 5], 0); // those again are no more of it
        expect(s.asked).toEqual([]);
        await s.play(film, [15, 16], 0);
        expect(s.asked).toHaveLength(1);
    });

    test('nothing is kept while the switch is off', async () => {
        const s = keeping(undefined, false);
        await s.play(await s.open(), [0, 1, 2, 3, 4, 5], 9000);
        expect(s.asked).toEqual([]);
    });

    test('one that failed is tried again as the app reads on, after a while; one that is settled is not', async () => {
        let settle = false;
        const s = keeping(async () => settle);
        const film = await s.open();
        await s.play(film, [0, 1, 2], 11_000);
        expect(s.asked).toHaveLength(1);
        await s.play(film, [3, 4], 11_000);
        expect(s.asked).toHaveLength(1);
        settle = true;
        s.clock.now += 5 * 60_000;
        await s.play(film, [5], 11_000);
        expect(s.asked).toHaveLength(2);
        s.clock.now += 60 * 60_000;
        await s.play(film, [6, 7, 8], 11_000);
        expect(s.asked).toHaveLength(2);
    });

    test('the full download waits while a part is fetched, and goes on after', async () => {
        const s = keeping();
        const film = await s.open();
        await s.play(film, [0, 1, 2], 11_000);
        await settled(() => s.asked.length === 1 && !s.asked[0]!.wait());
        let go = () => {};
        s.state.hold = new Promise((resolve) => (go = resolve));
        const seek = s.read(film, 20 * PART_BYTES);
        await settled(() => s.asked[0]!.wait());
        go();
        await seek;
        await settled(() => !s.asked[0]!.wait());
    });

    test('it waits on for as long as an app waits for a part, on a slow connection', async () => {
        const s = keeping();
        const film = await s.open();
        await s.play(film, [0, 1, 2], 11_000);
        const { wait } = s.asked[0]!;
        await settled(() => !wait());
        let go = () => {};
        s.state.hold = new Promise((resolve) => (go = resolve));
        const seek = s.read(film, 20 * PART_BYTES);
        seek.catch(() => {}); // should this fail below, it ends in the middle of another test
        await settled(() => wait());
        s.clock.now += 45_000; // no other read meanwhile: the app is stuck on this one
        expect(wait()).toBe(true);
        go();
        await seek;
    });

    test('it stands back once playing catches up with what was fetched ahead, longer each time, until reading stops', async () => {
        const s = keeping();
        const film = await s.open();
        await s.play(film, [0, 1, 2, 3, 4], 11_000);
        const { wait } = s.asked[0]!;
        await settled(() => !wait());
        const isAhead = (n: number) => s.cached().some((name) => name.endsWith(`-${n}`));
        // n and the part after it are here already; the third is still on its way when the app comes to it
        const catchUp = async (n: number) => {
            let go = () => {};
            s.state.hold = new Promise((resolve) => (go = resolve));
            await s.read(film, n * PART_BYTES);
            await s.read(film, (n + 1) * PART_BYTES);
            const late = s.read(film, (n + 2) * PART_BYTES);
            await Bun.sleep(10);
            go();
            await late;
            await settled(() => isAhead(n + 3) && isAhead(n + 4));
        };
        await catchUp(5);
        await Bun.sleep(10);
        expect(wait()).toBe(true);
        // Read on, without a hitch: it goes on after a minute
        await s.play(film, [8, 9, 10], 20_500);
        await settled(() => !wait());
        await catchUp(11);
        await s.play(film, [14, 15, 16], 20_500);
        await Bun.sleep(10);
        expect(wait()).toBe(true); // two minutes this time
        s.clock.now += 30_000; // paused, or closed
        expect(wait()).toBe(false);
    });

    test('a seek is no catching up', async () => {
        const s = keeping();
        const film = await s.open();
        await s.play(film, [0, 1, 2, 3, 4], 11_000);
        await s.play(film, [15, 16, 17], 1000);
        await settled(() => !s.asked[0]!.wait());
    });
});

describe('what is opened whole instead (#516)', () => {
    const whole = { whole: true as const };

    test('a small file, by the size of the version there is now', async () => {
        const d = setup();
        d.state.size = STREAM_MIN_BYTES - 1;
        expect(await d.streams.open('a.mkv', 'vlc')).toEqual(whole);
        d.state.size = STREAM_MIN_BYTES;
        expect(await d.streams.open('a.mkv', 'vlc')).toMatchObject({ size: STREAM_MIN_BYTES });
        // What the index says is small is not even asked about; what is small by now is whole too
        const e = setup({ engine: { streamable: async (rel) => ({ rel, uid: 'u', size: 5 * MIB }), countDownload() {} } });
        expect(await e.streams.open('a.mkv', 'vlc')).toEqual(whole);
        expect(e.state.opened).toBe(0);
        const shrunk = setup({ engine: { streamable: async (rel) => ({ rel, uid: 'u', size: SIZE }), countDownload() {} } });
        shrunk.state.size = 5 * MIB;
        expect(await shrunk.streams.open('a.mkv', 'vlc')).toEqual(whole);
    });

    test('one the engine says to, and its refusals pass through', async () => {
        const d = setup({ engine: { streamable: async () => null, countDownload() {} } });
        expect(await d.streams.open('a.mkv', 'vlc')).toEqual(whole);
        const refusing = setup({
            engine: {
                streamable: async () => {
                    throw new DriveOpError('EACCES', 'Hidden: a.mkv');
                },
                countDownload() {},
            },
        });
        await expect(refusing.streams.open('a.mkv', 'vlc')).rejects.toMatchObject({ code: 'EACCES' });
    });

    test('for file managers, copying tools and an app not known', async () => {
        const d = setup();
        for (const opener of ['nautilus', 'nemo', 'dolphin', 'kioworker', 'cp', 'mv', 'rsync', 'tar', 'zip', undefined]) {
            expect(await d.streams.open('film.mkv', opener)).toEqual(whole);
        }
        expect(d.state.opened).toBe(0);
        expect(d.counted).toEqual([]);
        expect(['vlc', 'mpv', 'totem', 'firefox', 'cpp'].some(isCopyingTool)).toBe(false);
    });

    test('one without block sizes, and its download place is given back', async () => {
        const d = setup();
        d.state.noBlockSizes = true;
        for (let i = 0; i < 8; i++) expect(await d.streams.open('old.mkv', 'vlc')).toEqual(whole);
        expect(d.state.places).toBe(0);
        expect(d.counted).toEqual([]);
    });

    test('one in the trash is not there, and an open that Proton Drive fails is an error', async () => {
        const d = setup();
        d.state.trashed = true;
        await expect(d.streams.open('film.mkv', 'vlc')).rejects.toMatchObject({ code: 'ENOENT' });
        const down = setup({ sdk: { getNode: async () => Promise.reject(new Error('offline')) } as unknown as StreamsDeps['sdk'] });
        await expect(down.streams.open('film.mkv', 'vlc')).rejects.toMatchObject({ code: 'EIO' });
    });
});

describe("the streams' cache (#516)", () => {
    test('keeps within its limit, the part not read for longest going first', async () => {
        const d = setup({ limitBytes: 3 * PART_BYTES });
        const stream = await d.open();
        const parts = [];
        for (const n of [2, 10, 20]) parts.push(await d.read(stream, n * PART_BYTES));
        await d.read(stream, 2 * PART_BYTES); // read again: 10 is the oldest now
        await d.read(stream, 6 * PART_BYTES);
        expect(d.cached().length).toBe(3);
        expect(parts.map((p) => existsSync(p.path))).toEqual([true, false, true]);
    });

    test('never takes the room kept free on the disk: it makes room of its own first, then refuses', async () => {
        const d = setup();
        const stream = await d.open();
        const first = await d.read(stream, 2 * PART_BYTES);
        d.disk.free = LOCAL_RESERVE_BYTES + PART_BYTES; // room for one part
        await d.read(stream, 10 * PART_BYTES);
        expect(existsSync(first.path)).toBe(false);
        expect(d.cached().length).toBe(1);
        d.disk.free = LOCAL_RESERVE_BYTES - 2 * PART_BYTES;
        await expect(d.streams.read(stream, 20 * PART_BYTES)).rejects.toMatchObject({ code: 'ENOSPC' });
        expect(d.cached()).toEqual([]);
    });

    test('reads nothing ahead where that would push out what is being read', async () => {
        const d = setup({ limitBytes: 3 * PART_BYTES });
        const stream = await d.open();
        for (let n = 0; n < 5; n++) await d.read(stream, n * PART_BYTES);
        await Bun.sleep(20);
        expect(d.state.fetched).toEqual([0, 1, 2, 3, 4]);
        expect(d.cached().length).toBe(3);
    });

    test('is private to the user, its names say nothing, and nothing half written is left', async () => {
        const d = setup();
        const stream = await d.open('Secret film.mkv');
        await d.read(stream, 0);
        expect(statSync(d.cacheDir).mode & 0o777).toBe(0o700);
        expect(d.cached().join()).toMatch(/^[0-9a-f]+-0$/);
    });

    test('a part gone from the disk is fetched again', async () => {
        const d = setup();
        const stream = await d.open();
        const part = await d.read(stream, 0);
        rmSync(part.path);
        await d.read(stream, 0);
        expect(d.state.fetched).toEqual([0, 0]);
    });

    test('signing out ends every stream, at once also with a part on its way, and leaves nothing', async () => {
        const d = setup({ partTimeoutMs: 4000 });
        const stream = await d.open();
        await d.read(stream, 0);
        d.state.hold = new Promise(() => {});
        const waiting = d.streams.read(stream, 40 * MIB);
        waiting.catch(() => {});
        await Bun.sleep(10);
        const began = Date.now();
        await d.streams.clear();
        expect(Date.now() - began).toBeLessThan(2000);
        await expect(waiting).rejects.toMatchObject({ code: 'EIO' });
        await expect(d.streams.read(stream, 0)).rejects.toMatchObject({ code: 'EIO' });
        expect(existsSync(d.cacheDir)).toBe(false);
        expect(d.state.places).toBe(0);
        d.state.hold = null;
        await d.read(await d.open(), 0); // and the next account's streams work
    });

    test('is emptied by the command line too', async () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'streams-'));
        dirs.push(dir);
        mkdirSync(streamCacheDir(dir));
        writeFileSync(path.join(streamCacheDir(dir), 'x'), 'x');
        await forgetStreamCache(dir);
        expect(readdirSync(dir)).toEqual([]);
        await forgetStreamCache(dir);
    });

    // #749
    test("a file read in parts gets its place before the sync's files that wait, and gives it back once nothing reads", async () => {
        const t = setup();
        const places = downloadPlaces(t.sdk);
        const taken = await Promise.all(Array.from({ length: DOWNLOAD_PLACES }, () => places.take({ forApp: false, size: 1 })));
        let synced = false;
        const waiting = places.take({ forApp: false, size: 1 }).then((giveBack) => {
            synced = true;
            return giveBack;
        });
        const opening = t.open(); // an open takes its place at once
        await Bun.sleep(20);
        expect(t.state.opened).toBe(0);
        taken[0]!();
        await t.read(await opening, 0);
        expect(synced).toBe(false);
        (await waiting)(); // the reader's place, once it has been idle
        expect(t.state.places).toBe(0);
    });

    test('a file closed by a sign-out while it waits for its place leaves the line', async () => {
        const t = setup();
        const places = downloadPlaces(t.sdk);
        const taken = await Promise.all(Array.from({ length: DOWNLOAD_PLACES }, () => places.take({ forApp: false, size: 1 })));
        const opening = t.open();
        opening.catch(() => {});
        await Bun.sleep(20);
        await t.streams.clear();
        await expect(opening).rejects.toThrow();
        taken[0]!();
        (await places.take({ forApp: false, size: 1 }))();
        expect(t.state.opened).toBe(0);
    });

    // #752: the helper keeps each version's pages apart by it
    test('every open is told which version it is', async () => {
        const t = setup();
        const versionOf = async (rel: string) => {
            const answer = await t.streams.open(rel, 'vlc');
            return 'version' in answer ? answer.version : null;
        };
        const first = await versionOf('film.mkv');
        expect(first).toMatch(/^[0-9a-f]{32}$/);
        expect(await versionOf('film.mkv')).toBe(first);
        expect(await versionOf('other.mkv')).not.toBe(first);
        t.state.version = 2;
        expect(await versionOf('film.mkv')).not.toBe(first);
    });
});
