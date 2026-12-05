import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { createSharedEdits, isLocalOnlyName, type SharedEditsDeps } from '../src/daemon/sharedEdits';
import { LOCAL_RESERVE_BYTES } from '../src/sync/syncEngine';
import { editorProton, removeDirs, T, withCache } from './helpers/sharedFixtures';

// Editing items shared with Editor access (#635): working copies, never in My files, uploaded from a queue of their own

afterEach(removeDirs);

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

function editing(over: Partial<SharedEditsDeps> = {}, cache = withCache({}, editorProton())) {
    const workDir = join(dirname(cache.cacheDir), 'shared-work');
    const make = () =>
        createSharedEdits({ drive: cache.drive, workDir, now: () => cache.clock.now, freeBytes: async () => Number.MAX_SAFE_INTEGER, logger: quiet, ...over });
    return { ...cache, workDir, edits: make(), restart: make };
}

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
        for (const name of ['.~lock.a.odt#', '.a.txt.swp', '.a.txt.swx', '.a.txt.swo', 'notes.txt~', 'x.part', 'a.crdownload', '.proton-drive-tmp-1']) {
            expect(isLocalOnlyName(name)).toBe(true);
        }
        for (const name of ['a.txt', '.goutputstream-ABC', 'lu123.tmp', '.git', 'swp']) expect(isLocalOnlyName(name)).toBe(false);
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
