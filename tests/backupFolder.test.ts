import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { localFolderProblem, mountOf, refusalToBackUp } from '../src/sync/backupFolder';

// Which folders can be backed up, and when one waits (#514)
describe('a backed-up local folder', () => {
    let home: string;
    let docs: string;
    const line = (at: string, type = 'ext4') => `36 35 98:0 / ${at.replaceAll(' ', '\\040')} rw,noatime master:1 - ${type} /dev/x rw`;
    const mounts = (...lines: string[]) => [line('/'), ...lines].join('\n');

    beforeEach(() => {
        home = realpathSync(mkdtempSync(path.join(tmpdir(), 'protondrive-folder-')));
        docs = path.join(home, 'My Documents');
        mkdirSync(docs);
        mkdirSync(path.join(home, 'ProtonDrive'));
        mkdirSync(path.join(home, 'app', 'files'), { recursive: true });
    });
    afterEach(() => rmSync(home, { recursive: true, force: true }));

    const refusal = (dir: string, opts: { others?: string[]; mountinfo?: string } = {}) =>
        refusalToBackUp(dir, {
            syncDirs: [path.join(home, 'ProtonDrive')],
            ownDirs: [path.join(home, 'app')],
            others: opts.others ?? [],
            mountinfo: opts.mountinfo ?? mounts(),
        });

    test('names the mount a folder is on: the longest path, the last one mounted there', () => {
        const info = mounts(line('/home'), line('/home/me/My Disk', 'vfat'), line('/home/me/My Disk', 'exfat'));
        expect(mountOf(info, '/home/me/My Disk/x')).toEqual({ at: '/home/me/My Disk', type: 'exfat' });
        expect(mountOf(info, '/home/me/My Disks')).toEqual({ at: '/home', type: 'ext4' });
        expect(mountOf(info, '/etc')).toEqual({ at: '/', type: 'ext4' });
        expect(mountOf('', '/etc')).toBeNull();
    });

    test('takes an ordinary folder, and refuses what overlaps the drive, the app or another one', () => {
        expect(refusal(docs)).toBeNull();
        expect(refusal(home)).toContain('inside one another');
        expect(refusal(path.join(home, 'ProtonDrive'))).toContain('inside one another');
        mkdirSync(path.join(home, 'ProtonDrive', 'Sub'));
        expect(refusal(path.join(home, 'ProtonDrive', 'Sub'))).toContain('inside one another');
        expect(refusal(path.join(home, 'app', 'files'))).toContain('keeps its own files');
        expect(refusal(docs, { others: [docs] })).toContain('already backed up');
        mkdirSync(path.join(docs, 'Taxes'));
        expect(refusal(path.join(docs, 'Taxes'), { others: [docs] })).toContain('which is backed up');
        expect(refusal(docs, { others: [path.join(docs, 'Taxes')] })).toContain('which is backed up');
        expect(refusal(path.join(home, 'nope'))).toContain("doesn't exist");
        writeFileSync(path.join(home, 'file'), '');
        expect(refusal(path.join(home, 'file'))).toContain("isn't a folder");
    });

    test('refuses a folder others can change, one on a network drive and one with a disk mounted in it', () => {
        expect(refusal(docs, { mountinfo: mounts(line(home, 'nfs4')) })).toContain('nfs4');
        expect(refusal(docs, { mountinfo: mounts(line(home, 'fuse.sshfs')) })).toContain('fuse.sshfs');
        expect(refusal(docs, { mountinfo: mounts(line(home, 'fuseblk')) })).toBeNull();
        expect(refusal(docs, { mountinfo: mounts(line(docs)) })).toBeNull();
        expect(refusal(docs, { mountinfo: mounts(line(path.join(docs, 'usb'))) })).toContain('mounted inside');
        expect(refusal(docs, { mountinfo: '' })).toContain("can't tell");
        chmodSync(docs, 0o777);
        expect(refusal(docs)).toContain('other users');
    });

    test('waits while it is missing, a link, off its disk, on another one, or has one mounted in it', () => {
        const folder = { path: docs, mount: '/' };
        expect(localFolderProblem(folder, mounts())).toBeNull();
        expect(localFolderProblem(folder, mounts(line(path.join(docs, 'usb'))))).toContain('mounted inside');
        expect(localFolderProblem(folder, mounts(line(docs)))).toContain('another disk');
        expect(localFolderProblem({ path: docs, mount: home }, mounts(line(home)))).toBeNull();
        expect(localFolderProblem({ path: docs, mount: home }, mounts())).toContain("isn't mounted");
        expect(localFolderProblem(folder, '')).toContain("can't tell");
        renameSync(docs, `${docs}-moved`);
        expect(localFolderProblem(folder, mounts())).toContain('is missing');
        symlinkSync(`${docs}-moved`, docs);
        expect(localFolderProblem(folder, mounts())).toContain('is missing');
    });
});
