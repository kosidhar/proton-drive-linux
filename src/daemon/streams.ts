import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { NodeType, ValidationError, type Logger, type ProtonDriveClient } from '@protontech/drive-sdk';

import { downloadPlaces } from '../sdk/downloadPlaces';
import { DriveOpError } from '../sync/driveOps';
import { LOCAL_RESERVE_BYTES } from '../sync/syncEngine';

// Large online-only files read in parts, as an app asks for them (#516): the helper is given a part's path in a cache of
// its own. Nothing here touches the sync: no record, nothing in the backing store, and the file stays online-only. The
// parts aren't checked against the signature over the whole file, only by decrypting, which a damaged one fails.

// Smaller files are downloaded whole on open: that takes seconds, and they stay on this computer, checked in full
export const STREAM_MIN_BYTES = 64 * 1024 * 1024;
// A part: the block size nearly every file in Proton Drive has, though a file with others is read as well
export const PART_BYTES = 4 * 1024 * 1024;
const CACHE_LIMIT_BYTES = 2 * 1024 * 1024 * 1024;
// Fetched before they are asked for, once a file is read in order
const PARTS_AHEAD = 2;
// The SDK downloads 5 files at once, the sync's among them, and a downloader keeps its place until it ends: streams
// hold no more than this many, and one not read from for a while lets go of its own
const MAX_READERS = 3;
const IDLE_MS = 5000;
// A block shorter than the file says makes the SDK's read ask for ever
const PART_TIMEOUT_MS = 60_000;
// Making a downloader waits for a place among the SDK's, for minutes while the sync downloads large files
const PLACE_TIMEOUT_MS = 10 * 60_000;
// A file read in parts is kept, when the user chose so (#795), once an app has taken this long over it, the time it waited
// for its parts left out, or has read this many of them (64 MB). A thumbnail, or a player looking through a folder for its
// library, does neither.
const KEEP_AFTER_MS = 10_000;
const KEEP_AFTER_PARTS = 16;
// An app that opens a file again this soon goes on with it
const SAME_USE_MS = 60_000;
// One that couldn't be kept (no room, no connection) is tried again after this, if it is still read
const KEEP_AGAIN_MS = 5 * 60_000;
// What is kept downloads up to 10 blocks of 4 MB at once, which a slow connection takes a while over even once it is told to
// wait. An app that has caught up with what was fetched ahead of it was held up by that: the download stands back for this
// long, and twice as long each time after. Nothing read for as long as KEEP_QUIET_MS, and it goes on.
const STAND_BACK_MS = 60_000;
const KEEP_QUIET_MS = 30_000;
// This many parts read in order, and playing has settled: the first after a seek are always waited for
const SETTLED_PARTS = 3;
// What is remembered of an open is its version and size: the helper never says when a file is closed
const MAX_STREAMS = 1000;

export const streamCacheDir = (appDir: string) => path.join(appDir, 'stream-cache');

// What was streamed from an account leaves this computer at every sign-in and sign-out, the CLI's too
export async function forgetStreamCache(appDir: string): Promise<void> {
    await rm(streamCacheDir(appDir), { recursive: true, force: true });
}

// Programs that copy files elsewhere: they get the whole file, checked in full. By process name, which the kernel cuts
// to 15 characters
const COPYING_TOOLS = new Set([
    ...['nautilus', 'nemo', 'dolphin', 'caja', 'thunar', 'pcmanfm', 'pcmanfm-qt', 'pcmanfm-desktop', 'cosmic-files', 'krusader', 'doublecmd', 'mc'],
    ...['kioworker', 'kioslave5', 'kioslave', 'kio_file', 'gvfsd', 'gio'],
    ...['cp', 'mv', 'install', 'dd', 'rsync', 'rclone', 'scp', 'sftp', 'sftp-server'],
    ...['tar', 'bsdtar', 'zip', '7z', '7za', '7zr', '7zz', 'rar', 'gzip', 'pigz', 'bzip2', 'xz', 'zstd', 'file-roller', 'ark'],
    ...['restic', 'borg', 'duplicity', 'deja-dup'],
]);
export const isCopyingTool = (opener: string) => COPYING_TOOLS.has(opener.toLowerCase());

export interface StreamsDeps {
    sdk: Pick<ProtonDriveClient, 'getNode' | 'getFileRevisionDownloader'>;
    engine: {
        // The file at a path if it may be read in parts, null when it is to be opened whole; refuses what an open refuses
        streamable(relPath: string, opts: { opener?: string }): Promise<{ rel: string; uid: string; size: number } | null>;
        countDownload(opener: string | undefined): void;
        // An open failed: the user is told, as for a whole download
        openFailed?(relPath: string, error: unknown): void;
    };
    cacheDir: string;
    freeBytes(dir: string): Promise<number>;
    // Keeping what is read on in (#795): whether the user wants it, and what downloads the file in full (see
    // engine.keepOpened), answering false for one to be tried again later
    keep?: {
        wanted(): boolean;
        start(relPath: string, opts: { uid: string; opener: string | undefined; wait: () => boolean }): Promise<boolean>;
    };
    now?(): number;
    // Through redactingLogger: no addresses
    logger: Logger;
    limitBytes?: number;
    idleMs?: number;
    partTimeoutMs?: number;
    placeTimeoutMs?: number;
}

export interface Streams {
    // Opens a file to read it in parts, all of the version it has now
    open(relPath: string, opener: string | undefined): Promise<{ stream: string; size: number; version: string } | { whole: true }>;
    // The part that holds the offset: a file in the cache, where it starts in the whole file, and its length. The path
    // may go once other parts need the room: asked again, it is fetched again
    read(stream: string, offset: number): Promise<{ path: string; start: number; length: number }>;
    // Ends every stream and empties the cache (at start, and when the account changes)
    clear(): Promise<void>;
}

type Seekable = { seek(position: number): void | Promise<void>; read(bytes: number): Promise<{ value: Uint8Array }> };

interface Reader {
    seekable: Seekable;
    // Ends it, which gives its place among the SDK's downloads back
    end(): void;
    ended: Promise<never>;
    busy: boolean;
    idle?: ReturnType<typeof setTimeout>;
}

// How much an app has made of a file, over opens that follow one another closely
interface Use {
    ownMs: number; // the time it took over what it had read
    reading: number;
    answeredAt: number | null;
    parts: Set<number>;
    keep: 'no' | 'running' | 'settled';
    keepAgainAt: number;
}

interface Stream {
    rel: string;
    uid: string;
    use: Use;
    settled: number; // parts read in order since the last seek
    opener: string | undefined;
    revisionUid: string;
    size: number;
    key: string; // what its parts' names start with
    last: number | null; // the furthest part read since the last seek
    inOrder: boolean;
    queue: Promise<unknown>; // its fetches, one at a time
    reader: Reader | null;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createStreams(deps: StreamsDeps): Streams {
    const { sdk, engine, cacheDir, logger } = deps;
    const limit = deps.limitBytes ?? CACHE_LIMIT_BYTES;
    const idleMs = deps.idleMs ?? IDLE_MS;
    const partTimeoutMs = deps.partTimeoutMs ?? PART_TIMEOUT_MS;
    const placeTimeoutMs = deps.placeTimeoutMs ?? PLACE_TIMEOUT_MS;

    const streams = new Map<string, Stream>(); // the one used last comes last
    const parts = new Map<string, number>(); // the cached parts' sizes, by name: the one used last comes last
    let used = 0;
    const fetching = new Map<string, Promise<boolean>>();
    const readers = new Map<Reader, Stream>(); // the one used last comes last
    let opening = 0; // places taken for readers being made
    let placeFreed: Array<() => void> = [];
    let placing: Promise<unknown> = Promise.resolve();
    let ending = new AbortController(); // aborted by clear
    let epoch = 0;
    const now = deps.now ?? Date.now;
    let kept = 0; // full downloads under way
    let lastRead = 0; // when an app last asked for a part, or got it
    let standBackUntil = 0;
    let standBackMs = STAND_BACK_MS;

    const gone = () => new DriveOpError('EIO', 'The file is no longer open: open it again');

    function freed(): void {
        for (const wake of placeFreed.splice(0)) wake();
    }

    function drop(reader: Reader): void {
        clearTimeout(reader.idle);
        const stream = readers.get(reader);
        if (stream?.reader === reader) stream.reader = null;
        readers.delete(reader);
        reader.end();
        freed();
    }

    // Waits for one of the streams' places, taking that of the reader idle for longest if need be
    async function takePlace(born: number): Promise<void> {
        for (;;) {
            if (born !== epoch) throw gone();
            if (readers.size + opening < MAX_READERS) {
                opening++;
                return;
            }
            const idle = [...readers.keys()].find((reader) => !reader.busy);
            if (idle) drop(idle);
            else await new Promise<void>((resolve) => placeFreed.push(resolve));
        }
    }

    // A reader of one version of a file, or null for a file without block sizes, which can't be read in parts
    async function openReader(revisionUid: string, born: number): Promise<Reader | null> {
        await takePlace(born);
        const ctrl = new AbortController();
        const end = () => ctrl.abort();
        const ended = new Promise<never>((_, reject) => ctrl.signal.addEventListener('abort', () => reject(gone()), { once: true }));
        ended.catch(() => {});
        ending.signal.addEventListener('abort', end, { once: true, signal: ctrl.signal });
        // Until its stream is made, only a download gives a downloader's place back: this one ends at once
        const giveBack = (downloader: Awaited<ReturnType<typeof sdk.getFileRevisionDownloader>>) => {
            end();
            try {
                downloader.downloadToStream(new WritableStream()).completion().catch(() => {});
            } catch {
                // Ended already
            }
        };
        const timer = setTimeout(end, placeTimeoutMs);
        try {
            // Before the sync's own downloads (#749), until the reader ends
            const making = downloadPlaces(sdk).take({ forApp: true, size: 0 }, ctrl.signal).then((givePlaceBack) => {
                if (ctrl.signal.aborted) {
                    givePlaceBack();
                    throw gone();
                }
                ctrl.signal.addEventListener('abort', givePlaceBack, { once: true });
                return sdk.getFileRevisionDownloader(revisionUid, ctrl.signal);
            });
            making.then((late) => ctrl.signal.aborted && giveBack(late)).catch(() => {});
            const downloader = await Promise.race([making, ended]);
            if (ctrl.signal.aborted) {
                giveBack(downloader);
                throw gone();
            }
            try {
                return { seekable: downloader.getSeekableStream(), end, ended, busy: false };
            } catch (error: unknown) {
                logger.debug(`Can't be read in parts: ${messageOf(error)}`);
                giveBack(downloader);
                return null;
            }
        } catch (error: unknown) {
            end();
            throw error;
        } finally {
            clearTimeout(timer);
            opening--;
            freed();
        }
    }

    // Lets the reader go once nothing is read for a while: a paused film takes nothing from the sync
    function rest(reader: Reader): void {
        reader.busy = false;
        clearTimeout(reader.idle);
        reader.idle = setTimeout(() => drop(reader), idleMs);
        reader.idle.unref?.();
        freed();
    }

    function hold(reader: Reader, stream: Stream): void {
        readers.delete(reader);
        readers.set(reader, stream);
        stream.reader = reader;
    }

    async function readOnce(stream: Stream, start: number, length: number, born: number): Promise<Uint8Array> {
        let reader = stream.reader;
        if (!reader) {
            reader = await openReader(stream.revisionUid, born);
            if (!reader) throw new Error('the file has no block sizes');
        }
        reader.busy = true;
        clearTimeout(reader.idle);
        hold(reader, stream);
        const { seekable, ended } = reader;
        const timer = setTimeout(reader.end, partTimeoutMs);
        try {
            const reading = (async () => {
                await seekable.seek(start);
                return (await seekable.read(length)).value;
            })();
            const bytes = await Promise.race([reading, ended]);
            if (bytes.length !== length) throw new Error(`${bytes.length} bytes came of ${length}`);
            rest(reader);
            return bytes;
        } catch (error: unknown) {
            drop(reader); // An error ends the SDK's stream too
            throw error;
        } finally {
            clearTimeout(timer);
        }
    }

    // How much the cache may hold: its limit, or less when the disk is short of room
    async function allowed(): Promise<number> {
        return Math.min(limit, (await deps.freeBytes(cacheDir)) + used - LOCAL_RESERVE_BYTES);
    }

    async function forgetPart(name: string): Promise<void> {
        used -= parts.get(name) ?? 0;
        parts.delete(name);
        await rm(path.join(cacheDir, name), { force: true }).catch(() => {});
    }

    async function makeRoom(length: number): Promise<void> {
        const most = await allowed();
        for (const name of [...parts.keys()]) {
            if (used + length <= most) return;
            await forgetPart(name);
        }
        if (used + length > most) throw new DriveOpError('ENOSPC', "Not enough room on this computer's disk");
    }

    // One at a time, so that two parts never take the same room. Under a temporary name first: a part is there whole or
    // not at all
    function place(name: string, bytes: Uint8Array, born: number): Promise<void> {
        const run = placing.then(async () => {
            await makeRoom(bytes.length);
            const temp = path.join(cacheDir, `.${randomUUID()}`);
            try {
                await writeFile(temp, bytes, { mode: 0o600, flag: 'wx' });
                if (born !== epoch) throw gone();
                await rename(temp, path.join(cacheDir, name));
            } catch (error: unknown) {
                await rm(temp, { force: true }).catch(() => {});
                throw error;
            }
            parts.set(name, bytes.length);
            used += bytes.length;
        });
        placing = run.catch(() => {});
        return run;
    }

    // Fetches a part, after the stream's other fetches. False when it was to be read ahead and no longer needs to be
    async function fetchPart(stream: Stream, n: number, ahead: boolean, born: number): Promise<boolean> {
        if (born !== epoch) throw gone();
        const wanted = () => stream.inOrder && stream.last !== null && n > stream.last && n <= stream.last + PARTS_AHEAD;
        if (ahead && !wanted()) return false;
        const start = n * PART_BYTES;
        const length = Math.min(PART_BYTES, stream.size - start);
        await mkdir(cacheDir, { recursive: true, mode: 0o700 });
        await chmod(cacheDir, 0o700);
        // Reading ahead never pushes out what is being read
        if (ahead && (await allowed()) < (PARTS_AHEAD + 2) * PART_BYTES) return false;
        await makeRoom(length);
        let bytes: Uint8Array;
        try {
            bytes = await readOnce(stream, start, length, born);
        } catch (error: unknown) {
            if (born !== epoch) throw gone();
            logger.warn(`Reading a part of a file failed, trying once more: ${messageOf(error)}`);
            bytes = await readOnce(stream, start, length, born);
        }
        if (born !== epoch) throw gone();
        await place(`${stream.key}-${n}`, bytes, born);
        return true;
    }

    function fetchInTurn(stream: Stream, n: number, ahead: boolean): Promise<boolean> {
        const name = `${stream.key}-${n}`;
        const running = fetching.get(name);
        if (running) return running;
        const born = epoch;
        const run = stream.queue
            .then(() => fetchPart(stream, n, ahead, born))
            .finally(() => {
                if (fetching.get(name) === run) fetching.delete(name);
            });
        stream.queue = run.catch(() => {});
        fetching.set(name, run);
        return run;
    }

    async function isCached(name: string, length: number): Promise<boolean> {
        if (!parts.has(name)) return false;
        const there = await lstat(path.join(cacheDir, name)).catch(() => null);
        if (there?.isFile() && there.size === length) {
            // Used now: the last to go
            if (parts.delete(name)) parts.set(name, length);
            return true;
        }
        await forgetPart(name);
        return false;
    }

    function readAhead(stream: Stream, n: number): void {
        for (let next = n + 1; next <= n + PARTS_AHEAD && next * PART_BYTES < stream.size; next++) {
            if (parts.has(`${stream.key}-${next}`)) continue;
            // A failure is met when the part is asked for
            fetchInTurn(stream, next, true).catch(() => {});
        }
    }

    function useOf(key: string, opener: string | undefined): Use {
        const before = [...streams.values()].filter((s) => s.key === key && s.opener === opener).at(-1)?.use;
        if (before && (before.reading > 0 || (before.answeredAt !== null && now() - before.answeredAt < SAME_USE_MS))) {
            before.answeredAt = before.answeredAt === null ? null : now(); // The time between the two isn't use
            return before;
        }
        return { ownMs: 0, reading: 0, answeredAt: null, parts: new Set(), keep: 'no', keepAgainAt: 0 };
    }

    // Whether the full downloads are to begin nothing more for now: what an app reads comes first
    function keepWaits(): boolean {
        if (fetching.size > 0) return true;
        if (now() - lastRead >= KEEP_QUIET_MS) {
            standBackUntil = 0;
            standBackMs = STAND_BACK_MS;
        }
        return now() < standBackUntil;
    }

    function keepIfUsed({ rel, uid, opener, use }: Stream): void {
        if (!deps.keep || use.keep !== 'no' || now() < use.keepAgainAt) return;
        if ((use.ownMs < KEEP_AFTER_MS && use.parts.size < KEEP_AFTER_PARTS) || !deps.keep.wanted()) return;
        use.keep = 'running';
        kept++;
        deps.keep
            .start(rel, { uid, opener, wait: keepWaits })
            .catch(() => false)
            .then((settled) => {
                kept--;
                use.keep = settled ? 'settled' : 'no';
                use.keepAgainAt = now() + KEEP_AGAIN_MS;
            });
    }

    return {
        async open(relPath, opener) {
            if (opener === undefined || isCopyingTool(opener)) return { whole: true };
            const born = epoch;
            const file = await engine.streamable(relPath, { opener });
            if (!file || file.size < STREAM_MIN_BYTES) return { whole: true };
            try {
                const node = await sdk.getNode(file.uid);
                if (node.trashTime) throw new DriveOpError('ENOENT', `Not in Proton Drive: ${file.rel}`);
                const revision = node.activeRevision;
                const size = revision?.claimedSize;
                if (node.type !== NodeType.File || !revision || size === undefined || size < STREAM_MIN_BYTES) return { whole: true };
                const reader = await openReader(revision.uid, born);
                if (!reader) return { whole: true };
                if (born !== epoch) {
                    reader.end();
                    throw gone();
                }
                const key = createHash('sha256').update(revision.uid).digest('hex').slice(0, 32);
                // Opened again and again by one app, it is one file
                if (![...streams.values()].some((s) => s.key === key && s.opener === opener)) engine.countDownload(opener);
                const id = randomUUID();
                const use = useOf(key, opener);
                const stream: Stream = { rel: file.rel, uid: file.uid, use, settled: 0, opener, revisionUid: revision.uid, size, key, last: null, inOrder: false, queue: Promise.resolve(), reader: null };
                hold(reader, stream);
                rest(reader);
                streams.set(id, stream);
                for (const oldest of streams.keys()) {
                    if (streams.size <= MAX_STREAMS) break;
                    streams.delete(oldest);
                }
                return { stream: id, size, version: key };
            } catch (error: unknown) {
                if (error instanceof DriveOpError) throw error;
                if (error instanceof ValidationError) throw new DriveOpError('ENOENT', `Not in Proton Drive: ${file.rel}`, { cause: error });
                engine.openFailed?.(file.rel, error);
                throw new DriveOpError('EIO', messageOf(error), { cause: error });
            }
        },

        async read(id, offset) {
            const stream = streams.get(id);
            if (!stream) throw gone();
            if (!Number.isSafeInteger(offset) || offset < 0 || offset >= stream.size) throw new DriveOpError('EIO', 'Not in the file');
            streams.delete(id);
            streams.set(id, stream);
            const n = Math.floor(offset / PART_BYTES);
            // An app's reads overlap a little at a part's edge: going back by one is no seek
            if (stream.last === null || n < stream.last - 1 || n > stream.last) {
                stream.inOrder = stream.last !== null && n === stream.last + 1;
                stream.last = n;
                stream.settled = stream.inOrder ? stream.settled + 1 : 0;
            }
            const { use } = stream;
            const asked = (lastRead = now());
            if (use.reading === 0 && use.answeredAt !== null) use.ownMs += asked - use.answeredAt;
            use.reading++;
            const born = epoch;
            const name = `${stream.key}-${n}`;
            const start = n * PART_BYTES;
            const length = Math.min(PART_BYTES, stream.size - start);
            try {
                while (!(await isCached(name, length))) {
                    if (born !== epoch) throw gone();
                    if (kept > 0 && stream.settled > SETTLED_PARTS && asked >= standBackUntil) {
                        standBackUntil = asked + standBackMs;
                        standBackMs *= 2;
                    }
                    // Part of another open's reading ahead that was called off: asked for again
                    if (await fetchInTurn(stream, n, false)) break;
                }
            } catch (error: unknown) {
                if (error instanceof DriveOpError) throw error;
                logger.warn(`Reading a part of a file failed: ${messageOf(error)}`);
                throw new DriveOpError('EIO', "Proton Drive couldn't download this part of the file", { cause: error });
            } finally {
                use.reading--;
                use.answeredAt = lastRead = now();
            }
            if (born !== epoch) throw gone();
            use.parts.add(n);
            keepIfUsed(stream);
            if (stream.inOrder && n === stream.last) readAhead(stream, n);
            return { path: path.join(cacheDir, name), start, length };
        },

        async clear() {
            epoch++;
            streams.clear();
            ending.abort();
            ending = new AbortController();
            for (const reader of [...readers.keys()]) drop(reader);
            freed();
            await Promise.allSettled([...fetching.values(), placing]);
            parts.clear();
            used = 0;
            await rm(cacheDir, { recursive: true, force: true });
        },
    };
}
