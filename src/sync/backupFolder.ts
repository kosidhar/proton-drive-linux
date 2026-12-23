import { accessSync, constants, lstatSync } from 'node:fs';

import { unsafeFolderReason } from './layoutMigration';
import { canonicalPath, mountsUnder, pathsOverlap, readMountInfo } from './mountPoint';
import { missingPlace } from './syncEngine';

// The local side of a backed-up folder (#514): which folders can be, and whether one can be synced now. Unlike the Proton
// Drive folder it is any folder of the user's, so it may be on a disk that comes and goes, or have one mounted inside it;
// files that are out of sight for that must never read as deleted.

const shown = (dir: string) => missingPlace(dir, false);

// The mount a folder is on: its mount point and file system type
export function mountOf(mountinfo: string, dir: string): { at: string; type: string } | null {
    let found: { at: string; type: string } | null = null;
    for (const [at, type] of mountsUnder(mountinfo, '')) {
        const holds = at === '/' || at === dir || dir.startsWith(`${at}/`);
        // The last mounted on the longest path is the one seen
        if (holds && (found === null || at.length >= found.at.length)) {
            found = { at, type };
        }
    }
    return found;
}

// What is mounted somewhere inside a folder, not at it
function mountInside(mountinfo: string, dir: string): string | null {
    return mountsUnder(mountinfo, dir).find(([at]) => at !== dir)?.[0] ?? null;
}

// Why a folder can't be synced now, or null: it is missing, or a link now; the disk it was on when added (mount) isn't
// mounted, or another one is there; or something is mounted inside it, whose files would read as deleted once it no
// longer is.
export function localFolderProblem(folder: { path: string; mount: string }, mountinfo: string = readMountInfo()): string | null {
    const at = shown(folder.path);
    const mount = mountOf(mountinfo, folder.path);
    if (mount === null) {
        return `${at} is waiting: Proton Drive can't tell which disks are mounted. Nothing was deleted in Proton Drive.`;
    }
    if (mount.at !== folder.mount) {
        return mountOf(mountinfo, folder.mount)?.at === folder.mount
            ? `${at} is on another disk than when you added it. Nothing was deleted in Proton Drive. If that's right, remove it from backup and add it again.`
            : `${at} is waiting for its disk, which isn't mounted (${folder.mount}). Nothing was deleted in Proton Drive.`;
    }
    if (canonicalPath(folder.path) !== folder.path || lstatSync(folder.path, { throwIfNoEntry: false })?.isDirectory() !== true) {
        return `${at} is missing. Nothing was deleted in Proton Drive. Put it back, or remove it from backup.`;
    }
    const inside = mountInside(mountinfo, folder.path);
    if (inside !== null) {
        return `${at} is waiting: another disk is mounted inside it, at ${shown(inside)}. It syncs again once that is unmounted.`;
    }
    return null;
}

// File systems whose files are elsewhere, or served by another program: one that stops answering would stop the whole
// app with it, and changes made elsewhere aren't told of
function isRemote(type: string): boolean {
    return type.startsWith('fuse.') || /^(nfs\d*|cifs|smb\d*|smbfs|afs|ceph|9p|davfs|ncpfs|glusterfs)$/.test(type);
}

// Why a folder (its canonical path) can't be backed up, or null
export function refusalToBackUp(
    dir: string,
    opts: { syncDirs: readonly string[]; ownDirs: readonly string[]; others: readonly string[]; mountinfo?: string },
): string | null {
    const mountinfo = opts.mountinfo ?? readMountInfo();
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (!st) return `${shown(dir)} doesn't exist`;
    if (!st.isDirectory()) return `${shown(dir)} isn't a folder`;
    if (opts.others.some((other) => canonicalPath(other) === dir)) return `${shown(dir)} is already backed up`;
    const syncDir = opts.syncDirs.find((s) => pathsOverlap(dir, s));
    if (syncDir !== undefined) {
        return `${shown(dir)} and the Proton Drive folder (${shown(syncDir)}) are inside one another: choose a folder apart from it`;
    }
    const other = opts.others.find((o) => pathsOverlap(dir, o));
    if (other !== undefined) return `${shown(dir)} and ${shown(other)}, which is backed up, are inside one another`;
    if (opts.ownDirs.some((own) => pathsOverlap(dir, own))) {
        return `${shown(dir)} is, or holds, where the Proton Drive app keeps its own files: choose another folder`;
    }
    const unsafe = unsafeFolderReason(dir);
    if (unsafe !== null) return unsafe;
    try {
        accessSync(dir, constants.R_OK | constants.W_OK | constants.X_OK);
    } catch {
        return `${shown(dir)} can't be read and changed by you`;
    }
    const mount = mountOf(mountinfo, dir);
    if (mount === null) return "Proton Drive can't tell which disk that folder is on";
    if (isRemote(mount.type)) return `${shown(dir)} is on a network or virtual drive (${mount.type}), which can't be backed up`;
    const inside = mountInside(mountinfo, dir);
    if (inside !== null) return `Another disk is mounted inside ${shown(dir)}, at ${shown(inside)}: choose a folder without one`;
    return null;
}
