import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
    existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { followDataFolder, renameDataFolders } from '../src/daemon/dataFolderRename';
import { dataFolder } from '../src/sdk/dataFolders';
import { FILES_HOLD, PASS_ROOT } from '../src/sync/syncEngine';
import { SyncStateDatabase } from '../src/sync/syncStateDb';

const DB = 'ubuntu-sync-state.sqlite';
let top: string;
let parents: { data: string; cache: string; state: string };
const old = (parent: string) => path.join(parent, 'proton-drive-ubuntu');
const now = (parent: string) => path.join(parent, 'proton-drive-linux');
const idle = () => Promise.resolve(false);

beforeEach(() => {
    top = mkdtempSync(path.join(os.tmpdir(), 'pd-folders-'));
    parents = { data: path.join(top, 'data'), cache: path.join(top, 'cache'), state: path.join(top, 'state') };
    for (const parent of Object.values(parents)) mkdirSync(parent);
});
afterEach(() => rmSync(top, { recursive: true, force: true }));

// The folders as 0.3.0 left them, with something in each
function oldInstall(meta: Record<string, string> = {}): void {
    for (const parent of Object.values(parents)) mkdirSync(old(parent), { mode: 0o700 });
    mkdirSync(path.join(old(parents.data), 'files'));
    writeFileSync(path.join(old(parents.data), 'files', 'waiting.txt'), 'not uploaded yet');
    writeFileSync(path.join(old(parents.state), 'proton-drive.log'), 'a line');
    writeFileSync(path.join(old(parents.cache), 'entities'), 'cached');
    const db = new SyncStateDatabase(path.join(old(parents.data), DB));
    for (const [key, value] of Object.entries(meta)) db.setMeta(key, value);
    db.close();
}

describe('the app data, cache and log folders (#809)', () => {
    test('a new install gets the new name, and nothing is made at the old one', async () => {
        expect(dataFolder(parents.data)).toBe(now(parents.data));
        expect(await renameDataFolders(parents, idle)).toEqual([]);
        expect(readdirSync(parents.data)).toEqual([]);
    });

    test("an old install's folders are renamed as they are, and a link stays at the old name", async () => {
        oldInstall();
        expect(dataFolder(parents.data)).toBe(old(parents.data)); // until the service has renamed it
        const before = statSync(path.join(old(parents.data), 'files', 'waiting.txt'));
        const said = await renameDataFolders(parents, idle);
        expect(said).toHaveLength(3);
        for (const parent of Object.values(parents)) {
            expect(dataFolder(parent)).toBe(now(parent));
            expect(lstatSync(now(parent)).isDirectory()).toBe(true);
            expect(statSync(now(parent)).mode & 0o777).toBe(0o700);
            expect(readlinkSync(old(parent))).toBe('proton-drive-linux');
        }
        const after = statSync(path.join(now(parents.data), 'files', 'waiting.txt'));
        expect([after.ino, after.dev]).toEqual([before.ino, before.dev]); // renamed, not copied
        expect(readFileSync(path.join(old(parents.data), 'files', 'waiting.txt'), 'utf8')).toBe('not uploaded yet'); // an older version finds it
        expect(await renameDataFolders(parents, idle)).toEqual([]); // once
    });

    test('nothing is renamed while another service runs', async () => {
        oldInstall();
        await renameDataFolders(parents, () => Promise.resolve(true));
        for (const parent of Object.values(parents)) {
            expect(dataFolder(parent)).toBe(old(parent));
            expect(existsSync(now(parent))).toBe(false);
        }
    });

    for (const marker of ['layoutMoving', 'syncDirMoving', 'backingDirMoving']) {
        test(`nothing is renamed while a move of the files is unfinished (${marker})`, async () => {
            oldInstall({ [marker]: 'x' });
            expect((await renameDataFolders(parents, idle)).join()).toContain('unfinished');
            for (const parent of Object.values(parents)) expect(dataFolder(parent)).toBe(old(parent));
        });
    }

    test("nothing is renamed when the records can't be read", async () => {
        oldInstall();
        writeFileSync(path.join(old(parents.data), DB), 'not a database, and long enough to be told from an empty one'.repeat(20));
        rmSync(path.join(old(parents.data), `${DB}-wal`), { force: true });
        expect((await renameDataFolders(parents, idle)).join()).toContain("can't be read");
        for (const parent of Object.values(parents)) expect(dataFolder(parent)).toBe(old(parent));
    });

    test('with something in both folders the old one stays in use, and neither is touched', async () => {
        oldInstall();
        mkdirSync(now(parents.data));
        writeFileSync(path.join(now(parents.data), 'mine'), 'mine');
        expect((await renameDataFolders(parents, idle)).join()).toContain(now(parents.data));
        expect(dataFolder(parents.data)).toBe(old(parents.data));
        expect(lstatSync(old(parents.data)).isDirectory()).toBe(true);
        expect(readdirSync(now(parents.data))).toEqual(['mine']);
        expect(readFileSync(path.join(old(parents.data), 'files', 'waiting.txt'), 'utf8')).toBe('not uploaded yet');
    });

    test('an empty folder at the new name is no obstacle', async () => {
        oldInstall();
        mkdirSync(now(parents.data));
        await renameDataFolders(parents, idle);
        expect(readdirSync(now(parents.data)).sort()).toContain('files');
    });

    test("a link of the user's own to another disk is left as it is, and stays in use", async () => {
        const disk = path.join(top, 'disk');
        for (const target of [disk, path.join(top, 'unplugged')]) {
            rmSync(old(parents.data), { force: true });
            mkdirSync(disk, { recursive: true });
            symlinkSync(target, old(parents.data));
            expect(await renameDataFolders(parents, idle)).toEqual([]);
            expect(readlinkSync(old(parents.data))).toBe(target);
            expect(dataFolder(parents.data)).toBe(old(parents.data)); // on a disk that isn't there too: no empty one is started beside it
            expect(existsSync(now(parents.data))).toBe(false);
        }
    });

    test('nothing is renamed while anything else has the records open, such as a one-off sync', async () => {
        oldInstall();
        const other = new SyncStateDatabase(path.join(old(parents.data), DB));
        try {
            expect((await renameDataFolders(parents, idle)).join()).toContain('keeps its name');
            for (const parent of Object.values(parents)) expect(dataFolder(parent)).toBe(old(parent));
            other.setMeta('still', 'works');
        } finally {
            other.close();
        }
        await renameDataFolders(parents, idle);
        const db = new SyncStateDatabase(path.join(dataFolder(parents.data), DB));
        expect(db.getMeta('still')).toBe('works');
        db.close();
    });

    test('once renamed, the records are where they went, whatever is made at the old name later', async () => {
        oldInstall();
        await renameDataFolders(parents, idle);
        // The link gone, and an older version, or a command begun before the rename, has made the old folder again
        rmSync(old(parents.data));
        mkdirSync(old(parents.data));
        expect(dataFolder(parents.data)).toBe(now(parents.data));
        new SyncStateDatabase(path.join(old(parents.data), DB)).close();
        expect(dataFolder(parents.data)).toBe(now(parents.data));
        expect((await renameDataFolders(parents, idle)).join()).toContain(old(parents.data)); // said, as it may hold files
        expect(readdirSync(old(parents.data))).toContain(DB);
        expect(readFileSync(path.join(dataFolder(parents.data), 'files', 'waiting.txt'), 'utf8')).toBe('not uploaded yet');
    });

    test('the XDG folders may be one and the same', async () => {
        parents = { data: parents.data, cache: parents.data, state: parents.data };
        mkdirSync(path.join(old(parents.data), 'files'), { recursive: true });
        new SyncStateDatabase(path.join(old(parents.data), DB)).close();
        expect(await renameDataFolders(parents, idle)).toHaveLength(1);
        expect(readdirSync(now(parents.data)).sort()).toEqual(['files', DB]);
    });

    test('a rename cut short before the link leaves the new folder in use', () => {
        mkdirSync(now(parents.data));
        expect(dataFolder(parents.data)).toBe(now(parents.data));
    });

    test('what the records say of the old path follows, each time until it has', async () => {
        const files = path.join(old(parents.data), 'files');
        const id = { dev: '1', ino: '2', born: '3' };
        oldInstall({ [PASS_ROOT]: JSON.stringify({ root: files, id }), [FILES_HOLD]: JSON.stringify({ root: files, names: ['a'] }) });
        await renameDataFolders(parents, idle);
        const db = new SyncStateDatabase(path.join(now(parents.data), DB));
        try {
            followDataFolder(db, dataFolder(parents.data));
            const moved = path.join(now(parents.data), 'files');
            expect(JSON.parse(db.getMeta(PASS_ROOT)!)).toEqual({ root: moved, id });
            expect(JSON.parse(db.getMeta(FILES_HOLD)!)).toEqual({ root: moved, names: ['a'] });
            // Another folder's, one that only begins alike, and what can't be read are left as they are
            for (const other of [JSON.stringify({ root: '/home/u/ProtonDrive', id }), JSON.stringify({ root: `${old(parents.data)}-2/files`, id }), 'nonsense', 'null']) {
                db.setMeta(PASS_ROOT, other);
                followDataFolder(db, dataFolder(parents.data));
                expect(db.getMeta(PASS_ROOT)).toBe(other);
            }
        } finally {
            db.close();
        }
    });

    test('while the old folder is in use its records are left alone', () => {
        const root = JSON.stringify({ root: path.join(old(parents.data), 'files'), id: null });
        oldInstall({ [PASS_ROOT]: root });
        const db = new SyncStateDatabase(path.join(old(parents.data), DB));
        followDataFolder(db, dataFolder(parents.data));
        expect(db.getMeta(PASS_ROOT)).toBe(root);
        db.close();
    });
});
