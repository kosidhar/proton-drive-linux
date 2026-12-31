import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SyncStateDatabase } from '../src/sync/syncStateDb';

const INSTALL_SH = path.join(import.meta.dir, '..', 'packaging', 'linux', 'install.sh');
const homes: string[] = [];
afterEach(() => {
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

// An uninstall in a home of its own, with the app's data as given
function uninstall(prepare: (home: string, app: string, db: SyncStateDatabase) => void): { home: string; app: string; said: string } {
    const home = mkdtempSync(path.join(os.tmpdir(), 'pd-uninstall-'));
    homes.push(home);
    const app = path.join(home, 'app data');
    mkdirSync(path.join(app, 'files'), { recursive: true });
    const db = new SyncStateDatabase(path.join(app, 'ubuntu-sync-state.sqlite'));
    prepare(home, app, db);
    db.close();
    const r = Bun.spawnSync(['bash', INSTALL_SH, '--user', '--uninstall'], {
        env: { HOME: home, PATH: '/usr/bin:/bin', PROTON_DRIVE_CACHE_DIR: app },
    });
    expect(r.exitCode).toBe(0);
    return { home, app, said: r.stdout.toString() + r.stderr.toString() };
}

test('an uninstall with the files in the default store says where they are', () => {
    const { app, said } = uninstall((_home, dir, db) => {
        db.setMeta('driveLayout', 'virtual');
        writeFileSync(path.join(dir, 'files', 'a.txt'), 'a');
    });
    expect(said).toContain(path.join(app, 'files'));
    expect(said).toContain('move them by hand');
});

test('one with nothing in any store says nothing of it', () => {
    expect(uninstall((_home, _app, db) => db.setMeta('driveLayout', 'plain')).said).not.toContain('!!!');
    // A folder was chosen once, and the virtual drive is off: every file is back in the plain folder
    const { said } = uninstall((home, _app, db) => {
        db.setMeta('driveLayout', 'plain');
        db.setMeta('backingDir', path.join(home, 'disk', '.protondrive-x'));
    });
    expect(said).not.toContain('!!!');
});

test('files kept in a chosen folder are told of, whether or not its disk is there (#685)', () => {
    for (const there of [true, false]) {
        const { home, app, said } = uninstall((dir, _app, db) => {
            db.setMeta('driveLayout', 'virtual');
            db.setMeta('backingDir', path.join(dir, "my disk's", '.protondrive-x'));
            if (there) mkdirSync(path.join(dir, "my disk's", '.protondrive-x'), { recursive: true });
        });
        expect(said).toContain('!!!');
        expect(said).toContain(path.join(home, "my disk's"));
        expect(said).toMatch(/reinstall Proton Drive/);
        expect(said).not.toContain('move them by hand'); // it wouldn't be all of it
        expect(readdirSync(app).sort()).toEqual(['files', 'ubuntu-sync-state.sqlite']); // only read
    }
});

test('a move of them that stopped is told of with both folders', () => {
    const { home, app, said } = uninstall((dir, _app, db) => {
        db.setMeta('driveLayout', 'virtual');
        db.setMeta('backingDirMoving', JSON.stringify({ from: path.join(_app, 'files'), to: path.join(dir, 'disk', '.protondrive-x') }));
    });
    expect(said).toContain(path.join(app, 'files'));
    expect(said).toContain(path.join(home, 'disk'));
    expect(said).toMatch(/move/);
    expect(said).not.toContain('move them by hand');
});

// The folder is found where the app keeps it: the old name until the service has renamed it (#809)
for (const [what, name, link] of [
    ['the new name', 'proton-drive-linux', false],
    ['the new name, with a link left at the old one', 'proton-drive-linux', true],
    ['the old name, not renamed yet', 'proton-drive-ubuntu', false],
] as const) {
    test(`an uninstall finds the store under ${what}`, () => {
        const home = mkdtempSync(path.join(os.tmpdir(), 'pd-uninstall-'));
        homes.push(home);
        const share = path.join(home, '.local', 'share');
        mkdirSync(path.join(share, name, 'files'), { recursive: true });
        writeFileSync(path.join(share, name, 'files', 'a.txt'), 'a');
        if (link) symlinkSync('proton-drive-linux', path.join(share, 'proton-drive-ubuntu'));
        const r = Bun.spawnSync(['bash', INSTALL_SH, '--user', '--uninstall'], { env: { HOME: home, PATH: '/usr/bin:/bin' } });
        expect(r.exitCode).toBe(0);
        expect(r.stdout.toString() + r.stderr.toString()).toContain(`${path.join(share, name, 'files')}\n`);
    });
}

test('an uninstall goes by the new name once the records are there, whatever is at the old one', () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'pd-uninstall-'));
    homes.push(home);
    const share = path.join(home, '.local', 'share');
    for (const name of ['proton-drive-linux', 'proton-drive-ubuntu']) mkdirSync(path.join(share, name, 'files'), { recursive: true });
    writeFileSync(path.join(share, 'proton-drive-linux', 'files', 'a.txt'), 'a');
    new SyncStateDatabase(path.join(share, 'proton-drive-linux', 'ubuntu-sync-state.sqlite')).close();
    const r = Bun.spawnSync(['bash', INSTALL_SH, '--user', '--uninstall'], { env: { HOME: home, PATH: '/usr/bin:/bin' } });
    expect(r.stdout.toString() + r.stderr.toString()).toContain(`${path.join(share, 'proton-drive-linux', 'files')}\n`);
});
