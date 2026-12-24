import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { initDownloadModule } from '@protontech/drive-sdk/internal/download';
import { createStreams, PART_BYTES, type StreamsDeps } from '../src/daemon/streams';
import { downloadRevisionToFile } from '../src/sdk/fileOps';

// The streams (#516) with the SDK's own downloaders, only the network and the decrypting stood in for: what they rely on
// in it is not promised anywhere (that aborting gives a downloader's place back, and how one without block sizes does)

const SIZE = 80 * 1024 * 1024 + 7;
const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const byteAt = (position: number) => (position * 31 + (position >> 12)) & 0xff;

function setup(blockSize: number | null) {
    const sizes: number[] = [];
    if (blockSize) for (let left = SIZE; left > 0; left -= blockSize) sizes.push(Math.min(left, blockSize));
    const log = { debug() {}, info() {}, warn() {}, error() {} };
    const blocks: number[] = []; // the blocks downloaded, in order
    const slow = { ms: 0 }; // how long each takes
    const content = (index: number) => {
        const start = (index - 1) * blockSize!;
        const bytes = new Uint8Array(sizes[index - 1]!);
        for (let i = 0; i < bytes.length; i++) bytes[i] = byteAt(start + i);
        return bytes;
    };
    const api = {
        async get(url: string) {
            const index = Number(/FromBlockIndex=(\d+)/.exec(url)![1]);
            if (!url.includes('PageSize=1&')) {
                const listed = sizes.slice(index - 1).map((_, i) => index + i);
                const Blocks = listed.map((n) => ({ Index: n, BareURL: `${n}`, Token: 't', Hash: new Bun.CryptoHasher('sha256').update(content(n)).digest('base64') }));
                return { Revision: { ManifestSignature: 'signed', Thumbnails: [], Blocks } };
            }
            return { Revision: { Blocks: [{ Index: index, BareURL: `${index}`, Token: 't', Hash: '' }] } };
        },
        async getBlockStream(url: string, _token: string, signal?: AbortSignal) {
            signal?.throwIfAborted();
            const index = Number(url);
            blocks.push(index);
            await Bun.sleep(slow.ms);
            return new Response(content(index)).body!;
        },
    };
    const any = (value: unknown) => value as never;
    const module = initDownloadModule(
        any({ getLogger: () => log, recordMetric() {} }),
        any(api),
        any({ decryptBlock: async (bytes: Uint8Array) => bytes, verifyManifest: async () => ({ verified: 1 }) }),
        any({ getPublicKeys: async () => [] }),
        any({ getVolumeMetricContext: async () => 'own_volume' }),
        any({ getNode: async (uid: string) => ({ uid, type: 'file' }), getNodeKeys: async () => ({ key: {}, contentKeyPacketSessionKey: {} }) }),
        any({ getRevision: async (uid: string) => ({ uid, claimedSize: SIZE, claimedBlockSizes: blockSize ? sizes : undefined, contentAuthor: { ok: true, value: null } }) }),
    );
    const dir = mkdtempSync(path.join(tmpdir(), 'streams-sdk-'));
    dirs.push(dir);
    const streams = createStreams({
        sdk: {
            getNode: async (uid: string) => ({ uid, type: 'file', activeRevision: { uid: 'vol~node~rev', claimedSize: SIZE } }),
            getFileRevisionDownloader: module.getFileRevisionDownloader,
        } as unknown as StreamsDeps['sdk'],
        engine: { streamable: async (rel) => ({ rel, uid: 'vol~node', size: SIZE }), countDownload() {} },
        cacheDir: path.join(dir, 'c'),
        freeBytes: async () => Number.MAX_SAFE_INTEGER,
        logger: log,
        idleMs: 30,
    });
    // How many of the SDK's 5 places are free now
    const freePlaces = async () => {
        const ctrl = new AbortController();
        const got = await Promise.all(
            Array.from({ length: 5 }, () => Promise.race([module.getFileRevisionDownloader('vol~node~rev', ctrl.signal).then(() => 1, () => 0), Bun.sleep(150).then(() => 0)])),
        );
        return got.reduce<number>((a, b) => a + b, 0);
    };
    const check = async (stream: string, offset: number) => {
        const part = await streams.read(stream, offset);
        const bytes = readFileSync(part.path);
        expect(bytes.length).toBe(part.length);
        for (let i = 0; i < bytes.length; i += 997) if (bytes[i] !== byteAt(part.start + i)) throw new Error(`wrong byte at ${part.start + i}`);
        expect(bytes.at(-1)).toBe(byteAt(part.start + part.length - 1));
    };
    // The file in full, as one that is kept while it is read comes (#795)
    const filePath = path.join(dir, 'whole');
    const whole = (waits: () => boolean, signal?: AbortSignal) =>
        downloadRevisionToFile({
            sdk: any({ getFileRevisionDownloader: module.getFileRevisionDownloader }),
            logger: log,
            remoteNode: any({ uid: 'vol~node', type: 'file', name: 'film.mkv', activeRevision: { uid: 'vol~node~rev', claimedSize: SIZE } }),
            filePath,
            waits,
            signal,
        });
    return { streams, blocks, slow, freePlaces, check, whole, filePath };
}

const opened = async (d: ReturnType<typeof setup>) => {
    const answer = await d.streams.open('film.mkv', 'vlc');
    if (!('stream' in answer)) throw new Error('opened whole');
    return answer.stream;
};

test('reads the right bytes at the start, after seeks and at the end, a block at a time', async () => {
    const d = setup(PART_BYTES);
    const stream = await opened(d);
    for (const offset of [0, 41 * 1024 * 1024, SIZE - 1, 9 * 1024 * 1024]) await d.check(stream, offset);
    expect(d.blocks).toEqual([1, 11, 21, 3]);
});

test('reads the right bytes of a file with blocks of another size', async () => {
    const d = setup(4_000_000);
    const stream = await opened(d);
    for (const offset of [0, PART_BYTES, 2 * PART_BYTES, 50_000_000, SIZE - 1]) await d.check(stream, offset);
});

test("gives the SDK's download places back: after reading, and for files that can't be read in parts", async () => {
    const d = setup(PART_BYTES);
    for (let i = 0; i < 7; i++) await d.check(await opened(d), i * 1024 * 1024 * 10);
    await Bun.sleep(120);
    expect(await d.freePlaces()).toBe(5);

    const old = setup(null);
    for (let i = 0; i < 7; i++) expect(await old.streams.open('old.mkv', 'vlc')).toEqual({ whole: true });
    await Bun.sleep(120);
    expect(await old.freePlaces()).toBe(5);
});

test('a full download told to wait begins no more blocks, and comes whole once let go', async () => {
    const d = setup(PART_BYTES);
    d.slow.ms = 60;
    let waits = true;
    const coming = d.whole(() => waits);
    await Bun.sleep(250);
    expect(d.blocks).toEqual([]);
    waits = false;
    while (d.blocks.length < 3) await Bun.sleep(5);
    waits = true;
    await Bun.sleep(300);
    const begun = d.blocks.length;
    expect(begun).toBeLessThan(21);
    await Bun.sleep(200);
    expect(d.blocks.length).toBe(begun);
    waits = false;
    expect((await coming).size).toBe(SIZE);
    const bytes = readFileSync(d.filePath);
    for (let i = 0; i < SIZE; i += 997) if (bytes[i] !== byteAt(i)) throw new Error(`wrong byte at ${i}`);
    expect(await d.freePlaces()).toBe(5);
});

test('a full download ended while it waits goes at once, with its file and its place', async () => {
    const d = setup(PART_BYTES);
    const stop = new AbortController();
    const coming = d.whole(() => true, stop.signal);
    coming.catch(() => {});
    await Bun.sleep(150);
    stop.abort(new Error('chosen otherwise'));
    await expect(coming).rejects.toThrow('chosen otherwise');
    expect(existsSync(d.filePath)).toBe(false);
    expect(await d.freePlaces()).toBe(5);
});
