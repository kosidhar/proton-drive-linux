import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { initDownloadModule } from '@protontech/drive-sdk/internal/download';
import { createStreams, PART_BYTES, type StreamsDeps } from '../src/daemon/streams';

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
    const api = {
        async get(url: string) {
            const index = Number(/FromBlockIndex=(\d+)/.exec(url)![1]);
            return { Revision: { Blocks: [{ Index: index, BareURL: `${index}`, Token: 't', Hash: '' }] } };
        },
        async getBlockStream(url: string) {
            const index = Number(url);
            blocks.push(index);
            const start = (index - 1) * blockSize!;
            const bytes = new Uint8Array(sizes[index - 1]!);
            for (let i = 0; i < bytes.length; i++) bytes[i] = byteAt(start + i);
            return new Response(bytes).body!;
        },
    };
    const any = (value: unknown) => value as never;
    const module = initDownloadModule(
        any({ getLogger: () => log, recordMetric() {} }),
        any(api),
        any({ decryptBlock: async (bytes: Uint8Array) => bytes }),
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
    return { streams, blocks, freePlaces, check };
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
