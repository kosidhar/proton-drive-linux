// #579: a skipped symbolic link made one Activity line per link at every start, so a pnpm node_modules or a Python venv in
// the sync folder flooded Activity. Links skipped in a pass now make one line, and the user is told once, in a
// notification, that links aren't synced: again only when more are found than before, across restarts.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import * as notifications from '../src/linux/notifications';
import { ProtonDriveSyncEngine } from '../src/sync/syncEngine';
import { SyncStateDatabase } from '../src/sync/syncStateDb';
import { roomyDisk, uploadAtOnce } from './helpers/engineOptions';
import { makeMockDrive } from './helpers/mockDrive';

describe('skipped symbolic links are summed up, and told of once (#579)', () => {
    let tempDir: string;
    let stateDb: SyncStateDatabase;
    let syncDir: string;

    beforeEach(async () => {
        tempDir = await mkdtemp(path.join(tmpdir(), 'protondrive-skipped-links-'));
        syncDir = path.join(tempDir, 'ProtonDrive');
        await mkdir(syncDir, { recursive: true });
        stateDb = new SyncStateDatabase(path.join(tempDir, 'state.sqlite'));
        stateDb.updateSettings({ syncDir, notificationsEnabled: true });
    });

    afterEach(async () => {
        stateDb.close();
        await rm(tempDir, { recursive: true, force: true });
    });

    const drive = makeMockDrive();
    const engine = () =>
        new ProtonDriveSyncEngine(drive.sdk, drive.eventsManager, { isLoggedIn: () => true }, stateDb, drive.logger, {
            ...uploadAtOnce,
            ...roomyDisk,
            moveToDesktopTrash: async () => false,
            forgetFailedThumbnail: async () => {},
        });
    const linkLines = () => stateDb.listActivity(10_000).filter((a) => a.details.includes('symbolic link'));
    const run = async () => {
        const e = engine();
        await e.reconcileNow();
        await e.stop();
    };

    test('1,000 links make one Activity line per pass and one notification, not repeated after a restart', async () => {
        const target = path.join(tempDir, 'store');
        await mkdir(target, { recursive: true });
        await writeFile(path.join(syncDir, 'readme.txt'), 'r');
        await mkdir(path.join(syncDir, 'vendor'), { recursive: true });
        for (let i = 0; i < 1000; i += 1) {
            await symlink(target, path.join(syncDir, 'vendor', `pkg${String(i).padStart(4, '0')}`));
        }
        const told: Array<{ title: string; body: string }> = [];
        const notify = spyOn(notifications, 'sendDesktopNotification').mockImplementation((n) => {
            told.push({ title: n.title, body: n.body });
        });
        try {
            await run();
            expect(linkLines()).toHaveLength(1);
            expect(linkLines()[0]!.details).toContain('1000 symbolic links');
            expect(linkLines()[0]!.localRelPath).toBe('/');
            const aboutLinks = () => told.filter((n) => n.title.includes('symbolic links'));
            expect(aboutLinks()).toHaveLength(1);
            expect(aboutLinks()[0]!.body).toContain('1000 symbolic links');

            // A restart: one line again, and no new notification
            await run();
            expect(linkLines()).toHaveLength(2);
            expect(aboutLinks()).toHaveLength(1);

            // One more link: told again
            await symlink(target, path.join(syncDir, 'vendor', 'pkg-new'));
            await run();
            expect(linkLines()).toHaveLength(3);
            expect(aboutLinks()).toHaveLength(2);
            expect(aboutLinks()[1]!.body).toContain('1001 symbolic links');
            expect(drive.calls.uploads).toEqual(['readme.txt']);
        } finally {
            notify.mockRestore();
        }
    });

    test('a single link says its name, in Activity and in the notification', async () => {
        await symlink(path.join(tempDir, 'elsewhere'), path.join(syncDir, 'venv'));
        const told: string[] = [];
        const notify = spyOn(notifications, 'sendDesktopNotification').mockImplementation((n) => {
            told.push(n.body);
        });
        try {
            await run();
            expect(linkLines().map((a) => [a.localRelPath, a.details.startsWith('Not synced: "venv" is a symbolic link')])).toEqual([['venv', true]]);
            expect(told.filter((b) => b.includes('"venv"'))).toHaveLength(1);
        } finally {
            notify.mockRestore();
        }
    });
});
