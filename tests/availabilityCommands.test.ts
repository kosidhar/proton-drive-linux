import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startControlServer } from '../src/daemon/controlServer';
import {
    desktopNotifier,
    parseAvailabilityArgs,
    runAvailabilityCli,
    runAvailabilityCommand,
    runAvailabilityNotify,
    toMyFilesRelPath,
} from '../src/cli/availabilityCommands';
import { actionNotifySendArgs, escapeMarkup, notifySendArgs } from '../src/linux/notifications';
import type { AvailabilityAction, AvailabilityResult } from '../src/sync/syncEngine';

const SYNC = '/home/u/ProtonDrive';
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
});

describe('toMyFilesRelPath relative to the working directory', () => {
    const inDocs = `${SYNC}/Docs`;
    test('resolves against cwd when it is inside the sync folder', () => {
        expect(toMyFilesRelPath('.', SYNC, inDocs)).toBe('Docs');
        expect(toMyFilesRelPath('./', SYNC, inDocs)).toBe('Docs');
        expect(toMyFilesRelPath('file.txt', SYNC, inDocs)).toBe('Docs/file.txt');
        expect(toMyFilesRelPath('../Other', SYNC, inDocs)).toBe('Other');
    });

    test('refuses an escape from the sync folder', () => {
        expect(() => toMyFilesRelPath('..', SYNC, SYNC)).toThrow();
        expect(() => toMyFilesRelPath('../..', SYNC, inDocs)).toThrow();
    });

    test('refuses empty and dot targets that would mean the whole drive', () => {
        for (const cwd of ['/tmp', SYNC]) {
            for (const input of ['', '  ', '.', './']) {
                expect(() => toMyFilesRelPath(input, SYNC, cwd)).toThrow('to act on the whole drive, use /my-files');
            }
        }
        expect(() => toMyFilesRelPath('..', SYNC, inDocs)).toThrow();
    });

    test('the root can be named explicitly', () => {
        expect(toMyFilesRelPath('/my-files', SYNC, '/tmp')).toBe('');
        expect(toMyFilesRelPath(SYNC, SYNC, '/tmp')).toBe('');
        expect(toMyFilesRelPath(`${SYNC}/`, SYNC, inDocs)).toBe('');
    });

    test('outside the sync folder, relative input is My files relative', () => {
        expect(toMyFilesRelPath('a/b', SYNC, '/tmp')).toBe('a/b');
    });
});

describe('toMyFilesRelPath', () => {
    test('normalises the accepted forms', () => {
        expect(toMyFilesRelPath(`${SYNC}/a/b`, SYNC)).toBe('a/b');
        expect(toMyFilesRelPath('/my-files/a/b', SYNC)).toBe('a/b');
        expect(toMyFilesRelPath('a/b/', SYNC, '/tmp')).toBe('a/b');
        expect(toMyFilesRelPath(`${SYNC}/`, SYNC)).toBe('');
        expect(toMyFilesRelPath('/my-files', SYNC)).toBe('');
        expect(toMyFilesRelPath('a/../b', SYNC, '/tmp')).toBe('b');
    });

    test('refuses anything outside My files', () => {
        expect(() => toMyFilesRelPath('/etc/passwd', SYNC)).toThrow();
        expect(() => toMyFilesRelPath('../x', SYNC, '/tmp')).toThrow();
        expect(() => toMyFilesRelPath('a/../../x', SYNC, '/tmp')).toThrow();
        expect(() => toMyFilesRelPath(`${SYNC}/../x`, SYNC)).toThrow();
        expect(() => toMyFilesRelPath('/my-files/../etc', SYNC)).toThrow();
        expect(() => toMyFilesRelPath(`${SYNC}-evil/a`, SYNC)).toThrow();
    });
});

async function fakeDaemon(result: AvailabilityResult | Error, backups: string[] = []) {
    const root = mkdtempSync(path.join(os.tmpdir(), 'pd-cli-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const calls: Array<[string, AvailabilityAction]> = [];
    const engine = {
        async setAvailability(relPath: string, action: AvailabilityAction) {
            calls.push([relPath, action]);
            if (result instanceof Error) throw result;
            return result;
        },
        async availabilityOf(relPath: string) {
            if (relPath === 'typo.txt') throw new Error(`Not in Proton Drive: ${relPath}`);
            if (relPath === 'Docs/link' || relPath.startsWith('Docs/link/')) return 'not synced' as const;
            return 'pinned' as const;
        },
    };
    const socketPath = path.join(root, 'd', 'control.sock');
    const server = await startControlServer({ socketPath, engine: engine as never, fileManager: { root: () => ({ syncDir: SYNC, mode: 'virtual', mounted: true }), states: () => null, events: { subscribe: () => () => {} }, backups: { folders: () => backups.map((path) => ({ path, engine: null as never })), onChange: () => () => {} } } });
    cleanups.push(() => server.stop());
    return { socketPath, calls };
}

function capture() {
    const out: string[] = [];
    const err: string[] = [];
    const log = spyOn(console, 'log').mockImplementation((...a) => void out.push(a.join(' ')));
    const error = spyOn(console, 'error').mockImplementation((...a) => void err.push(a.join(' ')));
    cleanups.push(() => {
        log.mockRestore();
        error.mockRestore();
    });
    return { out, err };
}

describe('runAvailabilityCommand', () => {
    test('prints the refusal and exits 1', async () => {
        const { socketPath, calls } = await fakeDaemon({
            state: 'downloaded',
            kept: [],
            refused: "Can't hide Docs: Docs/x.tmp exists only on this computer",
        });
        const { err } = capture();
        const code = await runAvailabilityCommand('hide', `${SYNC}/Docs/`, SYNC, socketPath);
        expect(code).toBe(1);
        expect(calls).toEqual([['Docs', 'hide']]);
        expect(err.join('\n')).toContain("Can't hide Docs: Docs/x.tmp exists only on this computer");
    });

    test('prints the new state and kept items and exits 0', async () => {
        const { socketPath } = await fakeDaemon({ state: 'online-only', kept: ['Docs/a.txt'], refused: null });
        const { out } = capture();
        expect(await runAvailabilityCommand('free', 'Docs', SYNC, socketPath)).toBe(0);
        expect(out[0]).toContain('Docs');
        expect(out.join('\n')).toContain('online-only');
        expect(out.join('\n')).toContain('Docs/a.txt');
    });

    test('status reads the state', async () => {
        const { socketPath } = await fakeDaemon({ state: 'pinned', kept: [], refused: null });
        const { out } = capture();
        expect(await runAvailabilityCommand('status', 'Docs', SYNC, socketPath)).toBe(0);
        expect(out.join('\n')).toContain('pinned');
    });

    test('status reports a symlink (and paths under it) as not synced (#590)', async () => {
        const { socketPath } = await fakeDaemon({ state: 'pinned', kept: [], refused: null });
        for (const p of ['Docs/link', 'Docs/link/a.txt']) {
            const { out } = capture();
            expect(await runAvailabilityCommand('status', p, SYNC, socketPath)).toBe(0);
            expect(out.join('\n')).toContain(`${p}: not synced`);
        }
    });

    test('status of a path that is not in Proton Drive says so and exits 1', async () => {
        const { socketPath } = await fakeDaemon({ state: 'pinned', kept: [], refused: null });
        const { out, err } = capture();
        expect(await runAvailabilityCommand('status', 'typo.txt', SYNC, socketPath)).toBe(1);
        expect(err.join('\n')).toContain('Not in Proton Drive: typo.txt');
        expect(out.join('\n')).not.toContain('pinned');
    });

    test('exits 2 with the not-running message when there is no socket', async () => {
        const { err } = capture();
        const code = await runAvailabilityCommand('pin', 'Docs', SYNC, path.join(os.tmpdir(), 'pd-nonexistent', 'c.sock'));
        expect(code).toBe(2);
        expect(err.join('\n')).toContain(`The Proton Drive daemon isn't running; start it with "protondrive daemon".`);
    });

    test('a path outside My files exits 1 without contacting the daemon', async () => {
        const { err } = capture();
        const code = await runAvailabilityCommand('pin', '/etc/passwd', SYNC, '/nonexistent.sock');
        expect(code).toBe(1);
        expect(err.join('\n')).toContain('outside');
    });
});

describe('runAvailabilityNotify (--notify, for the file managers with no terminal, #553)', () => {
    function notes() {
        const list: Array<[string, string]> = [];
        return { list, notify: (title: string, body: string) => void list.push([title, body]) };
    }

    test('success says what was done to which items, one request per item, in order', async () => {
        const { socketPath, calls } = await fakeDaemon({ state: 'pinned', kept: [], refused: null });
        const { list, notify } = notes();
        const code = await runAvailabilityNotify('pin', [`${SYNC}/Docs/a.txt`, `${SYNC}/Docs/b.txt`], SYNC, notify, socketPath);
        expect(code).toBe(0);
        expect(calls).toEqual([['Docs/a.txt', 'pin'], ['Docs/b.txt', 'pin']]);
        expect(list).toEqual([['Always kept on this device', 'a.txt, b.txt']]);
    });

    test('free and hide have their own success words', async () => {
        for (const [action, title] of [['free', 'Now online only'], ['hide', 'Hidden from this computer']] as const) {
            const { socketPath } = await fakeDaemon({ state: 'online-only', kept: [], refused: null });
            const { list, notify } = notes();
            expect(await runAvailabilityNotify(action, [`${SYNC}/x`], SYNC, notify, socketPath)).toBe(0);
            expect(list).toEqual([[title, 'x']]);
        }
    });

    test('a refused hide says why, as GNOME Files does, and is not reported as done', async () => {
        const reason = "Can't hide Docs: Docs/x.tmp exists only on this computer";
        const { socketPath } = await fakeDaemon({ state: 'downloaded', kept: [], refused: reason });
        const { list, notify } = notes();
        expect(await runAvailabilityNotify('hide', [`${SYNC}/Docs`], SYNC, notify, socketPath)).toBe(1);
        expect(list).toEqual([["Can't hide Docs", reason]]);
    });

    test('kept items are added up', async () => {
        const { socketPath } = await fakeDaemon({ state: 'downloaded', kept: ['x', 'y'], refused: null });
        const { list, notify } = notes();
        expect(await runAvailabilityNotify('free', [`${SYNC}/a`, `${SYNC}/b`], SYNC, notify, socketPath)).toBe(0);
        expect(list[0]).toEqual(['Kept 4 item(s) on this computer', "They aren't in Proton Drive yet."]);
    });

    test('a path outside the drive says Not in Proton Drive and never reaches the daemon', async () => {
        const { socketPath, calls } = await fakeDaemon({ state: 'pinned', kept: [], refused: null });
        const { list, notify } = notes();
        expect(await runAvailabilityNotify('pin', ['/home/u/Documents/a.txt'], SYNC, notify, socketPath)).toBe(1);
        expect(calls).toEqual([]);
        expect(list).toEqual([['Not in Proton Drive', "a.txt isn't in your Proton Drive folder"]]);
    });

    test('an item in a backed-up folder, or the folder itself, always stays here (#718)', async () => {
        const { socketPath, calls } = await fakeDaemon({ state: 'pinned', kept: [], refused: null }, ['/home/u/Documents']);
        const { list, notify } = notes();
        const paths = ['/home/u/Documents/Taxes/a.txt', '/home/u/Documents/', '/home/u/Documents-old/b.txt'];
        expect(await runAvailabilityNotify('free', paths, SYNC, notify, socketPath)).toBe(1);
        expect(calls).toEqual([]);
        expect(list).toEqual([
            ['Not in Proton Drive', "b.txt isn't in your Proton Drive folder"],
            ['Always on this computer', "Backed-up folders have no online-only files: nothing was changed for a.txt, Documents"],
        ]);
    });

    test('the drive folder itself and what the drive keeps for itself are never acted on', async () => {
        const { socketPath, calls } = await fakeDaemon({ state: 'pinned', kept: [], refused: null });
        const { list, notify } = notes();
        const code = await runAvailabilityNotify('hide', [SYNC, `${SYNC}/.Trash-1000`, `${SYNC}/ok.txt`], SYNC, notify, socketPath);
        expect(code).toBe(1);
        expect(calls).toEqual([['ok.txt', 'hide']]);
        expect(list).toEqual([
            ["Can't change the drive itself", 'Choose files or folders inside Proton Drive, not the drive itself'],
            ["Can't change Proton Drive's own files", '.Trash-1000 is kept by Proton Drive itself'],
            ['Hidden from this computer', 'ok.txt'],
        ]);
    });

    test('a failure names the item and gives the daemon message', async () => {
        const { socketPath } = await fakeDaemon(new Error('Not in Proton Drive: Docs/a.txt'));
        const { list, notify } = notes();
        const code = await runAvailabilityNotify('pin', [`${SYNC}/Docs/a.txt`], SYNC, notify, socketPath);
        expect(code).toBe(1);
        expect(list).toEqual([["Proton Drive couldn't change a.txt", 'Not in Proton Drive: Docs/a.txt']]);
    });

    test('with the daemon not running (no sync folder known) it says so once', async () => {
        const { list, notify } = notes();
        expect(await runAvailabilityNotify('pin', [`${SYNC}/a`, `${SYNC}/b`], null, notify)).toBe(2);
        expect(list).toEqual([["Proton Drive isn't running", 'Start Proton Drive, then try again.']]);
    });

    test('with no control socket it says the daemon is not running once, and tries no more items', async () => {
        const { list, notify } = notes();
        const code = await runAvailabilityNotify('pin', [`${SYNC}/a`, `${SYNC}/b`], SYNC, notify, path.join(os.tmpdir(), 'pd-nonexistent', 'c.sock'));
        expect(code).toBe(2);
        expect(list).toEqual([["Proton Drive isn't running", 'Start Proton Drive, then try again.']]);
    });
});

describe('notifications from the menus (#553 review)', () => {
    test('notify-send gets -- before the title and body, so a file named -h or --version is text', () => {
        const args = notifySendArgs({ title: 'Hidden from this computer', body: '-h' });
        expect(args.slice(-3)).toEqual(['--', 'Hidden from this computer', '-h']);
        expect(args.indexOf('--')).toBe(args.length - 3);
    });

    test("markup in names is escaped in the body: & < >; the title is plain text, which the desktop escapes itself (#606)", () => {
        expect(escapeMarkup('a<b>&c')).toBe('a&lt;b&gt;&amp;c');
        const sent: Array<{ title: string; body: string }> = [];
        const log = spyOn(console, 'log').mockImplementation(() => {});
        cleanups.push(() => log.mockRestore());
        desktopNotifier((n) => void sent.push({ title: n.title, body: n.body }))("Can't hide Tom & Jerry <b>", 'a<b>&c');
        // As said: the notification itself escapes it (#544)
        expect(sent).toEqual([{ title: "Can't hide Tom & Jerry <b>", body: 'a<b>&c' }]);
    });

    // #544: every desktop notification takes its body as text, whoever sends it: the daemon's, a name in them included
    test('every notification escapes the markup in its body, and only there', () => {
        expect(notifySendArgs({ title: 'Tom & <b>', body: 'Docs/<i>a&b</i> was kept' }).slice(-2)).toEqual([
            'Tom & <b>',
            'Docs/&lt;i&gt;a&amp;b&lt;/i&gt; was kept',
        ]);
        const args = actionNotifySendArgs({ title: 'T <b>', body: 'x<y', actions: [{ key: 'k', label: 'K' }] });
        expect(args.slice(-3)).toEqual(['--', 'T <b>', 'x&lt;y']);
        expect(args).toContain('--wait');
        expect(args).toContain('--action=k=K');
    });

    test('a refusal names the action asked for', async () => {
        for (const action of ['pin', 'free', 'hide'] as const) {
            const { socketPath } = await fakeDaemon({ state: 'pinned', kept: [], refused: 'because' });
            const list: Array<[string, string]> = [];
            await runAvailabilityNotify(action, [`${SYNC}/x`], SYNC, (t, b) => void list.push([t, b]), socketPath);
            expect(list).toEqual([[`Can't ${action} x`, 'because']]);
        }
    });

    test('an item named -h is reported with its name, intact', async () => {
        const { socketPath } = await fakeDaemon({ state: 'pinned', kept: [], refused: null });
        const list: Array<[string, string]> = [];
        await runAvailabilityNotify('pin', [`${SYNC}/-h`, `${SYNC}/a<&>`], SYNC, (t, b) => void list.push([t, b]), socketPath);
        expect(list).toEqual([['Always kept on this device', '-h, a<&>']]);
    });
});

describe('the CLI arguments of pin, free and hide (#553 review)', () => {
    test('--notify is a flag before --, and everything else is a path', () => {
        expect(parseAvailabilityArgs(['--notify', '/a', '/b'])).toEqual({ notify: true, targets: ['/a', '/b'] });
        expect(parseAvailabilityArgs(['/a', '--notify'])).toEqual({ notify: true, targets: ['/a'] });
        expect(parseAvailabilityArgs(['/a'])).toEqual({ notify: false, targets: ['/a'] });
        expect(parseAvailabilityArgs(['-x', '/a'])).toEqual({ notify: false, targets: ['-x', '/a'] });
        expect(parseAvailabilityArgs([])).toEqual({ notify: false, targets: [] });
    });

    test('after -- a path named --notify or -x is a path', () => {
        expect(parseAvailabilityArgs(['--notify', '--', '--notify', '-x'])).toEqual({ notify: true, targets: ['--notify', '-x'] });
        expect(parseAvailabilityArgs(['--', '--notify'])).toEqual({ notify: false, targets: ['--notify'] });
    });

    function cli(syncDir: string | null, socketPath?: string) {
        const list: Array<[string, string]> = [];
        return { list, deps: { syncDir: async () => syncDir, notify: (t: string, b: string) => void list.push([t, b]), socketPath } };
    }

    test('--notify with no path says so and exits 1', async () => {
        const { list, deps } = cli(SYNC);
        expect(await runAvailabilityCli('pin', ['--notify'], deps)).toBe(1);
        expect(list).toEqual([['Nothing chosen', 'Choose a file or folder to pin.']]);
    });

    test('--notify with the daemon not running exits 2 and notifies once', async () => {
        const { list, deps } = cli(null);
        expect(await runAvailabilityCli('free', ['--notify', `${SYNC}/a`, `${SYNC}/b`], deps)).toBe(2);
        expect(list).toEqual([["Proton Drive isn't running", 'Start Proton Drive, then try again.']]);
    });

    test('--notify filters the flag out and passes every path, a path named --notify after -- included', async () => {
        const { socketPath, calls } = await fakeDaemon({ state: 'pinned', kept: [], refused: null });
        const { list, deps } = cli(SYNC, socketPath);
        expect(await runAvailabilityCli('pin', ['--notify', '--', `${SYNC}/--notify`, `${SYNC}/-x`], deps)).toBe(0);
        expect(calls).toEqual([['--notify', 'pin'], ['-x', 'pin']]);
        expect(list).toEqual([['Always kept on this device', '--notify, -x']]);
    });

    test('without --notify it takes exactly one path, as before', async () => {
        const { deps } = cli(SYNC);
        const err: string[] = [];
        const error = spyOn(console, 'error').mockImplementation((...a) => void err.push(a.join(' ')));
        cleanups.push(() => error.mockRestore());
        expect(await runAvailabilityCli('pin', [], deps)).toBe(1);
        expect(await runAvailabilityCli('pin', ['/a', '/b'], deps)).toBe(1);
        expect(err).toEqual(['Usage: protondrive pin <path>', 'Usage: protondrive pin <path>']);
    });

    test('without --notify and no daemon it exits 2 with the terminal message', async () => {
        const { deps } = cli(null);
        const err: string[] = [];
        const error = spyOn(console, 'error').mockImplementation((...a) => void err.push(a.join(' ')));
        cleanups.push(() => error.mockRestore());
        expect(await runAvailabilityCli('hide', [`${SYNC}/a`], deps)).toBe(2);
        expect(err.join('\n')).toContain("isn't running");
    });

    test('a refused hide exits 1, a done one 0', async () => {
        const refused = await fakeDaemon({ state: 'pinned', kept: [], refused: 'no' });
        expect(await runAvailabilityCli('hide', ['--notify', `${SYNC}/a`], cli(SYNC, refused.socketPath).deps)).toBe(1);
        const ok = await fakeDaemon({ state: 'pinned', kept: [], refused: null });
        expect(await runAvailabilityCli('hide', ['--notify', `${SYNC}/a`], cli(SYNC, ok.socketPath).deps)).toBe(0);
    });
});
