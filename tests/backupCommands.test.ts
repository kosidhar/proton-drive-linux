import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { runBackupCommand } from '../src/cli/backupCommands';
import { BackupRefused, type BackupStatus } from '../src/daemon/backupFolders';
import type { BackupSource } from '../src/daemon/backupRoutes';
import { startControlServer } from '../src/daemon/controlServer';
import { FilesMissingRefused } from '../src/sync/syncEngine';

// `protondrive backup` and its control socket routes (#716)
describe('protondrive backup', () => {
    let dir: string;
    let socketPath: string;
    let server: { stop(): void };
    let calls: string[];
    let folders: BackupStatus[];
    let failure: Error | null;
    let out: string[];
    const spies: Array<{ mockRestore(): void }> = [];

    const docs: BackupStatus = {
        path: '/home/me/Documents', name: 'Documents', state: 'error', lastError: 'It is missing', lastSyncAt: null, activeTransfers: [], items: 3, failedItems: 0, heldNames: 0, filesMissing: null, waitingForRoom: null, keepsChanging: null,
    };

    beforeEach(async () => {
        dir = await mkdtemp(path.join(tmpdir(), 'pdb-'));
        socketPath = path.join(dir, 'run', 'c.sock');
        calls = [];
        folders = [];
        failure = null;
        out = [];
        const backups: BackupSource = {
            list: () => folders,
            computer: () => 'laptop',
            renameComputer: async (name) => {
                calls.push(`rename ${name}`);
                if (failure) throw failure;
            },
            resolveFilesMissing: async (p, action, { root, names }) => {
                calls.push(`${action} ${p} ${root} ${names.join(',')}`);
                if (failure) throw failure;
                return { root, names, items: names.length, message: '' };
            },
            add: async (p) => {
                calls.push(`add ${p}`);
                if (failure) throw failure;
                return docs;
            },
            remove: async (p) => {
                calls.push(`remove ${p}`);
                if (failure) throw failure;
            },
        };
        server = await startControlServer({ socketPath, engine: {} as never, backups });
        for (const method of ['log', 'error'] as const) {
            spies.push(spyOn(console, method).mockImplementation((line: string) => void out.push(line)));
        }
    });
    afterEach(async () => {
        for (const spy of spies.splice(0)) spy.mockRestore();
        server.stop();
        await rm(dir, { recursive: true, force: true });
    });

    const run = (...args: string[]) => runBackupCommand(args, { socketPath, cwd: '/home/me' });
    const post = (route: string, body: unknown) =>
        fetch(`http://localhost${route}`, { unix: socketPath, method: 'POST', body: JSON.stringify(body) } as RequestInit);

    test('adds and removes a folder by its full path', async () => {
        expect(await run('add', 'Documents')).toBe(0);
        expect(await run('add', '~/Pictures')).toBe(0);
        expect(await run('remove', '/data/x/../y')).toBe(0);
        expect(calls).toEqual(['add /home/me/Documents', 'add ~/Pictures', 'remove /data/y']);
        expect(out[0]).toContain('under this computer');
        expect(out[2]).toContain('both stay');
    });

    test('lists the folders and what holds one', async () => {
        expect(await run()).toBe(0);
        expect(out.join('\n')).toContain('No other folder is backed up');
        folders = [docs];
        expect(await run('list')).toBe(0);
        expect(out.slice(1)).toEqual(['/home/me/Documents: Needs attention, 3 file(s)', '  It is missing']);
        folders = [{ ...docs, state: 'idle', lastError: null, waitingForRoom: { items: 2, bytes: 9 } }];
        out = [];
        expect(await run('list')).toBe(0);
        expect(out.at(-1)).toBe("  2 file(s) waiting to download until this computer's disk has room");
        folders = [{ ...docs, state: 'idle', lastError: null, keepsChanging: { items: 1, name: 'app.db' } }];
        expect(await run('list')).toBe(0);
        expect(out.at(-1)).toBe('  1 file(s) changing as they upload, so uploading less often until they stop');
    });

    test('says why a folder is refused, how it is used, and that the daemon is needed', async () => {
        failure = new BackupRefused('Already backed up');
        expect(await run('add', 'Documents')).toBe(1);
        expect(out).toEqual(['Already backed up']);
        for (const args of [['add'], ['remove'], ['list', 'x'], ['add', 'a', 'b'], ['delete', 'x']]) {
            expect(await run(...args)).toBe(1);
        }
        expect(calls).toHaveLength(1);
        server.stop();
        expect(await run('list')).toBe(2);
    });

    test('the routes take only a full path, by POST, and tell a refusal from a failure', async () => {
        for (const body of [{}, { path: 'Documents' }, { path: '~other/x' }, { path: 3 }, null]) {
            expect((await post('/backup/add', body)).status).toBe(400);
        }
        expect((await fetch('http://localhost/backup/add', { unix: socketPath } as RequestInit)).status).toBe(405);
        expect(calls).toEqual([]);
        failure = new BackupRefused('no');
        expect((await post('/backup/add', { path: '/x' })).status).toBe(409);
        failure = new Error('offline');
        expect((await post('/backup/remove', { path: '/x' })).status).toBe(500);
    });

    test('the routes name the computer, rename it, and pass on a choice about files missing', async () => {
        const shown = { path: '/home/me/Documents', root: '/home/me/Documents', names: ['b.txt'] };
        const got = await fetch('http://localhost/backup', { unix: socketPath } as RequestInit);
        expect(await got.json()).toEqual({ folders: [], computer: 'laptop' });
        for (const body of [{}, { name: 3 }, null]) {
            expect((await post('/backup/rename', body)).status).toBe(400);
        }
        for (const wrong of [{ action: 'keep-online-only' }, { action: 'delete-in-cloud', names: [] }, { action: 'delete-in-cloud', root: '' }, { action: 'delete-in-cloud', path: 'x' }]) {
            expect((await post('/backup/files-missing', { ...shown, ...wrong })).status).toBe(400);
        }
        expect(calls).toEqual([]);
        expect((await post('/backup/rename', { name: 'Desk' })).status).toBe(200);
        for (const action of ['delete-in-cloud', 'download-again']) {
            expect(await (await post('/backup/files-missing', { ...shown, action })).json()).toMatchObject({ ok: true, items: 1 });
        }
        expect(calls).toEqual([
            'rename Desk',
            'delete-in-cloud /home/me/Documents /home/me/Documents b.txt',
            'download-again /home/me/Documents /home/me/Documents b.txt',
        ]);
        failure = new FilesMissingRefused('it changed');
        expect((await post('/backup/files-missing', { ...shown, action: 'download-again' })).status).toBe(409);
    });
});
