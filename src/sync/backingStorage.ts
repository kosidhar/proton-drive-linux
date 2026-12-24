import { randomUUID } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, rmdirSync, statfsSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { Logger } from '@protontech/drive-sdk';

import { readDriveLayout } from './driveMode';
import { emptyFolderNeeded, foldsCase, Mover, type MoveSeams, refuseCaseClashes, syncToDisk, unsafeFolderReason } from './layoutMigration';
import { mountsUnder, pathsOverlap, readMountInfo } from './mountPoint';
import type { SyncStateDatabase } from './syncStateDb';

// The setting stores the actual root. For a custom location the user picks its parent, and the app creates a private
// folder and a matching marker beside it. Even if a download recreates a folder after a disk goes away, it cannot
// recreate the marker. Nothing in the drive (including Free up space on the whole drive) can touch the marker.
export const BACKING_DIR = 'backingDir';
export const BACKING_DIR_MOVING = 'backingDirMoving';
const CUSTOM_NAME = /^\.protondrive-[0-9a-f-]{36}$/;

export function storageFolder(root: string, defaultRoot: string): string {
    return root === defaultRoot ? root : path.dirname(root);
}

export function checkStorage(root: string): void {
    try {
        if (CUSTOM_NAME.test(path.basename(root)) && realpathSync(root) === root &&
            lstatSync(root).isDirectory() && lstatSync(root + '.id').isFile()) return;
    } catch {
        // A missing disk, an unreadable folder and a different disk at the same path all need the same response.
    }
    throw new Error(`Your downloaded files are in ${path.dirname(root)}, on a disk that isn't there. Reconnect it, and the drive comes back by itself.`);
}

// Which folder the store is, so that a disk mounted again is told from the one a helper still holds
export function storageIdentity(root: string): string | null {
    const st = statSync(root, { bigint: true, throwIfNoEntry: false });
    return st ? `${st.dev}:${st.ino}` : null;
}

export function storageProblem(db: SyncStateDatabase): string | null {
    if (readDriveLayout(db) !== 'virtual') return null;
    const root = db.getMeta(BACKING_DIR);
    if (root === null) return null;
    try {
        checkStorage(root);
        return null;
    } catch (error) {
        return (error as Error).message;
    }
}

// As storageProblem, and either end of a move that is waiting to go on
export function storageMissing(db: SyncStateDatabase, defaultRoot: string): string | null {
    const problem = storageProblem(db);
    if (problem !== null) return problem;
    try {
        const move = pendingStorageMove(db);
        for (const root of move ? [move.from, move.to] : []) {
            if (root !== defaultRoot) checkStorage(root);
        }
        return null;
    } catch (error) {
        return (error as Error).message;
    }
}

interface StorageOptions {
    stateDb: SyncStateDatabase;
    appDir: string;
    backingDir: string; // the original store under appDir
    logger: Logger;
    otherFolders?: () => string[]; // backed up: the store in one would be uploaded with it
    moveSeams?: MoveSeams;
}

interface StorageMove {
    from: string;
    to: string;
}

export function pendingStorageMove(db: SyncStateDatabase): StorageMove | null {
    const raw = db.getMeta(BACKING_DIR_MOVING);
    if (raw === null) return null;
    const pair = JSON.parse(raw);
    if (!pair || typeof pair.from !== 'string' || typeof pair.to !== 'string' ||
        !path.isAbsolute(pair.from) || !path.isAbsolute(pair.to)) {
        throw new Error("Can't tell where the virtual drive storage was moving");
    }
    return { from: pair.from, to: pair.to };
}

function checkLocation(opts: StorageOptions, dir: string): void {
    const { stateDb, appDir, backingDir } = opts;
    if (pathsOverlap(dir, stateDb.getSettings().syncDir) || (dir !== backingDir && pathsOverlap(dir, appDir))) {
        throw new Error(`${dir} overlaps the drive or the app's own files. Choose another folder.`);
    }
    const other = dir === backingDir ? undefined : opts.otherFolders?.().find((folder) => pathsOverlap(dir, folder));
    if (other !== undefined) throw new Error(`${dir} and ${other}, which is backed up, are inside one another. Choose another folder.`);
    const unsafe = unsafeFolderReason(dir);
    if (unsafe) throw new Error(unsafe);
    if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${dir} is a symbolic link. Choose a folder instead.`);
}

// Validate both before releasing the mount and after waiting for the engine. Resolve existing parents so an alias
// cannot put the store in the drive or inside the app's data. Only the last component may be new.
export interface StorageDestination {
    dir: string;
    identity: string;
}

export function storageDestination(opts: StorageOptions, raw: string): StorageDestination {
    if (!path.isAbsolute(raw)) throw new Error('Choose an absolute path for virtual drive storage');
    const requested = path.resolve(raw);
    const dir = path.join(realpathSync(path.dirname(requested)), path.basename(requested));
    const current = storageFolder(opts.stateDb.getMeta(BACKING_DIR) ?? opts.backingDir, opts.backingDir);
    if (dir === current) return { dir, identity: '' };
    checkLocation(opts, dir);
    if (pathsOverlap(current, dir)) throw new Error(`${dir} overlaps the current storage folder. Choose another folder.`);
    const st = lstatSync(dir, { throwIfNoEntry: false, bigint: true });
    if (st && (!st.isDirectory() || readdirSync(dir).length)) throw new Error(emptyFolderNeeded(dir));
    const at = st ?? lstatSync(path.dirname(dir), { bigint: true });
    return { dir, identity: `${st ? 'folder' : 'parent'}:${at.dev}:${at.ino}` };
}

function checkPair(opts: StorageOptions, move: StorageMove): void {
    const { backingDir, stateDb } = opts;
    const active = stateDb.getMeta(BACKING_DIR) ?? backingDir;
    if (readDriveLayout(stateDb) !== 'virtual' || (active !== move.from && active !== move.to) ||
        pathsOverlap(storageFolder(move.from, backingDir), storageFolder(move.to, backingDir))) {
        throw new Error('The stored move does not match the current virtual drive storage');
    }
    const info = (opts.moveSeams?.readMountInfo ?? readMountInfo)();
    for (const root of [move.from, move.to]) {
        if (root !== backingDir) checkStorage(root);
        checkLocation(opts, storageFolder(root, backingDir));
        if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory() || mountsUnder(info, root).length) {
            throw new Error(`Storage unavailable or another file system is mounted inside ${root}. Reconnect the original disk and retry.`);
        }
    }
}

// Two items whose names differ only in case, or one with a name such as "a: b?", are nothing special in Proton Drive. On
// exFAT and FAT one would take the other's place, or couldn't be there at all; Linux's NTFS takes no colon.
function refuseDiskWithoutNames(root: string, seams: MoveSeams): void {
    const folds = (seams.destinationFoldsCase ?? (() => foldsCase(root)))();
    if (!folds && (seams.keepsNames ?? (() => keepsNames(root)))()) return;
    throw new Error(
        `${path.dirname(root)} is on a disk that can't hold every file name Proton Drive can. Most exFAT, FAT and NTFS disks can't. Choose a folder on a disk formatted as ext4, Btrfs or XFS.`,
    );
}

function keepsNames(root: string): boolean {
    const name = 'probe ?*:"<>|\\ .';
    try {
        writeFileSync(path.join(root, name), '', { flag: 'wx', mode: 0o600 });
        return readdirSync(root).includes(name);
    } catch {
        return false;
    } finally {
        try {
            unlinkSync(path.join(root, name));
        } catch {
            // never made
        }
    }
}

function bytesIn(dir: string): number {
    let bytes = 0;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) bytes += bytesIn(full);
        else bytes += lstatSync(full).size;
    }
    return bytes;
}

const freeBytes = (dir: string) => {
    const fs = statfsSync(dir);
    return fs.bavail * fs.bsize;
};

// Copying to another disk leaves the drive's reserve free there, as every download does
function refuseWithoutRoom(from: string, to: string, reserve: number, seams: MoveSeams): void {
    const deviceOf = seams.deviceOf ?? ((dir: string) => statSync(dir).dev);
    if (deviceOf(from) === deviceOf(to)) return;
    const [need, free] = [bytesIn(from), (seams.freeBytes ?? freeBytes)(to)];
    if (free - need >= reserve) return;
    const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;
    throw new Error(
        `Not enough room in ${path.dirname(to)}: your downloaded files take ${gb(need)}, ${gb(free)} is free, and Proton Drive keeps ${gb(reserve)} of it free. Free up space in the drive first, or choose another disk.`,
    );
}

function removeEmptyStore(root: string, opts: StorageOptions): void {
    if (root === opts.backingDir) return;
    try {
        rmdirSync(root); // never remove anything that appeared in the old store
        if (lstatSync(root + '.id').size === 0) unlinkSync(root + '.id');
    } catch (error) {
        opts.logger.warn(`Could not clean up the old storage folder ${root}: ${error}`);
    }
}

function removeIfEmpty(dir: string): void {
    try {
        rmdirSync(dir);
    } catch {
        // Something is in it
    }
}

// Called with the engine held and the mount released. A retry or reversal uses only the exact roots from the journal.
// In particular, never create either end of a move that has already started.
export type StorageAction = StorageDestination | 'retry' | 'move-back';

export function moveStorage(opts: StorageOptions, target: StorageAction, reserve = 0): void {
    const { stateDb, backingDir, logger } = opts;
    const seams = opts.moveSeams ?? {};
    const pending = pendingStorageMove(stateDb);
    let move: StorageMove;
    let made: string | null = null; // the folder chosen, when it wasn't there
    if (pending) {
        if (typeof target !== 'string') throw new Error('Finish moving the virtual drive storage first');
        move = target === 'retry' ? pending : { from: pending.to, to: pending.from };
    } else {
        if (typeof target === 'string') throw new Error('No storage move is waiting');
        const from = stateDb.getMeta(BACKING_DIR) ?? backingDir;
        const { dir, identity } = storageDestination(opts, target.dir);
        if (dir !== target.dir || identity !== target.identity) throw new Error('The storage folder changed. Choose it again.');
        if (!lstatSync(dir, { throwIfNoEntry: false })) {
            mkdirSync(dir, 0o700);
            made = dir;
        }
        const to = dir === backingDir ? dir : path.join(dir, `.protondrive-${randomUUID()}`);
        if (to !== backingDir) {
            mkdirSync(to, 0o700);
            closeSync(openSync(to + '.id', 'wx', 0o600));
        }
        move = { from, to };
    }
    const { from, to } = move;
    try {
        checkPair(opts, move);
        if (!pending && to !== backingDir) refuseDiskWithoutNames(to, seams);
        refuseCaseClashes(from, to, seams, logger);
        if (!pending) refuseWithoutRoom(from, to, reserve, seams);
        syncToDisk(path.dirname(to));
        stateDb.setMeta(BACKING_DIR_MOVING, JSON.stringify(move));
    } catch (error) {
        if (!pending) removeEmptyStore(to, opts);
        if (made !== null && to !== backingDir) removeIfEmpty(made);
        throw error;
    }
    const left = new Mover({ stateDb, logger, now: new Date(), allowCopy: true, seams, from, to }).moveAll();
    if (left.length) throw new Error(`Some files could not move from ${from}. Move back or retry after checking the disk.`);
    checkPair(opts, move);
    stateDb.connection.transaction(() => {
        if (to === backingDir) stateDb.deleteMeta(BACKING_DIR);
        else stateDb.setMeta(BACKING_DIR, to);
        stateDb.deleteMeta(BACKING_DIR_MOVING);
    })();
    removeEmptyStore(from, opts);
    logger.info(`Moved virtual drive storage from ${from} to ${to}`);
}
