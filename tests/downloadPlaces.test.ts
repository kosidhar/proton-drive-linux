import { describe, expect, test } from 'bun:test';

import { DOWNLOAD_PLACES, DownloadPlaces, downloadPlaces, LARGE_DOWNLOAD_BYTES, LARGE_SYNC_PLACES } from '../src/sdk/downloadPlaces';
import { watchCloudChanges } from '../src/sync/cloudChanges';

const small = { forApp: false, size: LARGE_DOWNLOAD_BYTES - 1 };
const large = { forApp: false, size: LARGE_DOWNLOAD_BYTES };
const app = { forApp: true, size: 10 * LARGE_DOWNLOAD_BYTES };

// Asks for places by name, and tells which have one
function asking(places = new DownloadPlaces()) {
    const has = new Map<string, () => void>();
    return {
        queue: async (name: string, request: typeof app, signal?: AbortSignal) => {
            void places.take(request, signal).then((release) => void has.set(name, release), () => has.set(`${name} left`, () => {}));
            await Bun.sleep(0);
        },
        release: async (name: string) => {
            has.get(name)!();
            await Bun.sleep(0);
        },
        having: () => [...has.keys()],
    };
}

// The SDK downloads 5 files at once, and lets those that wait go in no order (#749)
describe('who downloads next', () => {
    test("the sync's large files leave places for the files apps open", async () => {
        const t = asking();
        for (let i = 1; i <= 6; i++) await t.queue(`large ${i}`, large);
        expect(t.having()).toEqual(['large 1', 'large 2', 'large 3']);
        expect(LARGE_SYNC_PLACES).toBeLessThan(DOWNLOAD_PLACES);
        await t.queue('film', app);
        await t.queue('photo', app);
        expect(t.having()).toEqual(['large 1', 'large 2', 'large 3', 'film', 'photo']);
        await t.release('film');
        expect(t.having()).not.toContain('large 4');
        await t.release('large 2');
        expect(t.having()).toContain('large 4');
        expect(t.having()).not.toContain('large 5');
    });

    test('small ones take every place, also past large ones that wait', async () => {
        const t = asking();
        for (let i = 1; i <= 4; i++) await t.queue(`large ${i}`, large);
        for (let i = 1; i <= 3; i++) await t.queue(`small ${i}`, small);
        expect(t.having()).toEqual(['large 1', 'large 2', 'large 3', 'small 1', 'small 2']);
        await t.release('small 1');
        expect(t.having().slice(5)).toEqual(['small 3']);
    });

    test('what an app opens goes before everything that waits, in the order asked', async () => {
        const t = asking();
        for (let i = 1; i <= 7; i++) await t.queue(`small ${i}`, small);
        await t.queue('film', app);
        await t.queue('photo', app);
        expect(t.having()).toHaveLength(DOWNLOAD_PLACES);
        await t.release('small 3');
        await t.release('small 1');
        await t.release('small 2');
        expect(t.having().slice(5)).toEqual(['film', 'photo', 'small 6']);
    });

    test('a place is given back once, and one no longer wanted is not waited for', async () => {
        const t = asking();
        for (let i = 1; i <= 5; i++) await t.queue(`small ${i}`, small);
        const leaving = new AbortController();
        await t.queue('gone', app, leaving.signal);
        await t.queue('film', app);
        leaving.abort();
        await Bun.sleep(0);
        expect(t.having()).toContain('gone left');
        await t.release('small 1');
        await t.release('small 1');
        await t.queue('small 6', small);
        expect(t.having().slice(6)).toEqual(['film']);
        await t.queue('late', app, AbortSignal.abort());
        expect(t.having()).toContain('late left');
    });

    test("an SDK client's places are shared by the clients that stand for it, and by no other", () => {
        const client = { getNode: () => {} };
        const watch = { began() {}, ended() {} } as never;
        expect(downloadPlaces(watchCloudChanges(client, watch))).toBe(downloadPlaces(client));
        expect(downloadPlaces(watchCloudChanges(client, watch))).toBe(downloadPlaces(client));
        expect(downloadPlaces({})).not.toBe(downloadPlaces(client));
    });
});
