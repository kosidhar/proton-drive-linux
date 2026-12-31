import { createHash, randomUUID } from 'node:crypto';
import { type Dirent, lstatSync, readdirSync, readlinkSync, renameSync, type Stats, statSync, unlinkSync, utimesSync } from 'node:fs';
import { lstat, mkdir, readdir, rm, rmdir, statfs, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
    AbortError,
    type DriveEvent,
    DriveEventType,
    type Logger,
    type NodeEntity,
    NodeType,
    NodeWithSameNameExistsValidationError,
    type ProtonDriveClient,
    type Revision,
    ValidationError,
} from '@protontech/drive-sdk';

import { sendActionNotification, sendDesktopNotification } from '../linux/notifications';
import type { Manager as EventsManager } from '../sdk/events/manager';
import {
    computeLocalFileSha1,
    createRemoteFolder,
    downloadDriveNodeToLocal,
    downloadRevisionToFile,
    FileChangedWhileUploadingError,
    isSameFileAs,
    isUnsupportedRemoteNode,
    listFolderChildren,
    NameTakenError,
    type UploadResult,
    uploadLocalFileToDrive,
} from '../sdk/fileOps';
import { getClaimedSize, getName, nodeNameProblem, quotedName, remoteNameProblem, syncableName } from '../sdk/node';
import { AvailabilityPolicy, type ItemAvailability } from './availability';
import { DownloadWatch } from './downloadWatch';
import { problemWithBlockedApps } from './settingsRules';
import { Slots } from './slots';
import { type CloudChangeWatch, watchCloudChanges } from './cloudChanges';
import { StateEvents } from './stateEvents';
import { PIN_ROOT_ON_FIRST_SYNC } from './availabilityMigration';
import { createLocalConflictCopy, formatConflictFileName, formatNotFullyWrittenName, formatVersionCopyName } from './conflictResolver';
import { cantReach, isTransient, lostConnection, permanentRefusal, unmappedApiCode } from './remoteErrors';
import { type CloudVersion, cloudChangedSince, type PastVersion, RecentOwnChanges } from './ownChanges';
import { homeTrash, type MoveToDesktopTrash } from './desktopTrash';
import { BACKING_DIR, BACKING_DIR_MOVING, storageProblem } from './backingStorage';
import { readDriveLayout } from './driveMode';
import { LAYOUT_MOVING, type MoveSeams, relocateFiles, SYNC_DIR_MOVING } from './layoutMigration';
import { DriveOpError, type VfsEntry } from './driveOps';
import { HYDRATE_STAGING_PREFIX, isEngineTempName, removeScannedEntries, type ScanEntry, scanLocalCopies } from './localCopies';
import { moveWithoutReplacing } from './localMove';
import { ensureNoSymlinkDir, findSymlinkInPath, isSafeRelPath, localPathIn, relPathProblem, SymlinkPathError } from './localPath';
import { LocalFolderWatcher, matchesIgnorePatterns } from './localWatcher';
import { pathsOverlap } from './mountPoint';
import { DocNodes, docRecordOf, placeholderContent, placeholderName, type DocRecord } from './docNodes';
import { entryFromNode, RemoteIndex, type RemoteIndexEntry } from './remoteIndex';
import { type RemoteOp, RemoteOpsJournal } from './remoteOps';
import { type RoomWatch, watchRoom } from './roomWatch';
import type { ConflictRecord, CutShortFile, EditBaseline, SyncedItemRecord, SyncSettings, SyncStateDatabase } from './syncStateDb';
import { forgetFailedThumbnail } from './thumbnailCache';
import { UnsafeNamedNodes } from './unsafeNamedNodes';

export { DriveOpError, type DriveOpErrorCode, type VfsEntry } from './driveOps';

// A sync folder path as the user typed it: '~' and '~/...' are the home folder
export function resolveSyncDirInput(raw: string): string {
    const home = os.homedir();
    const expanded = raw.startsWith('~/') ? path.join(home, raw.slice(2)) : raw === '~' ? home : raw;
    return path.resolve(expanded);
}

// What a backed-up folder (#514) syncs with, in place of My files. Unlike My files, its cloud folder can be deleted or
// moved in Proton Drive, and its local folder can be on a disk that isn't there: either holds it, and nothing is deleted
// on the other side.
export interface BackupRoot {
    // Its cloud folder as Proton Drive has it now, never the SDK's cached copy: a delete of the folder can be told of
    // after the deletes of what was in it. Throws BackupRootGone when it isn't there to sync with, and anything else when
    // that can't be told (offline).
    cloudRoot(): Promise<NodeEntity>;
    // Why the local folder can't be synced now (missing, its disk not mounted), or null
    localProblem(): string | null;
}

export class BackupRootGone extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'BackupRootGone';
    }
}

export interface ActiveTransfer {
    id: string;
    direction: 'upload' | 'download';
    relPath: string;
    bytesTransferred: number;
    totalBytes: number;
    startedAt: number;
}

// Meta key for a local move whose records (and journalled cloud change) are in place but whose file system step may not
// have happened yet: { from, to, replace }. Set and cleared around that step; found set only after a crash, and then
// finished (see recoverLocalMove).
export const LOCAL_MOVE_IN_PROGRESS = 'localMoveInProgress';
// Meta key for the account the records are of: its My files root's uid (see recordsAreOf, #35)
export const ACCOUNT_ROOT = 'accountRoot';
// Set while the records are found to be of another account than the one signed in to, so a start that can't check
// (offline) still holds them (#35)
export const ACCOUNT_MISMATCH = 'accountMismatch';
const ACCOUNT_MISMATCH_MESSAGE =
    'You signed in to a different Proton account than the files on this computer were synced with. Nothing is synced, ' +
    'deleted or uploaded until you choose: sign back in to that account, or start fresh, keeping the files on ' +
    'this computer and syncing them to this account as new files.';
const ACCOUNT_NOT_CHECKED = "Can't check which Proton account the files on this computer are synced with: try again once online";
// How many times a journalled change may fail for a reason other than the network or the server before it is given up
// on, so that it can't hold up everything after it for ever
const MAX_UNEXPECTED_FAILURES = 10;
// How many times an operation Proton Drive refuses for good (see permanentRefusal) is tried before it is given up on:
// such a refusal doesn't change, and the journal waits behind it meanwhile (#39)
const MAX_PERMANENT_REFUSALS = 3;
// An operation refused with an API code outside the 2xxx family, which a server outage or an expired session can answer
// with too, is tried again with backoff (up to an hour between tries) and given up on only after failing that way, and
// no other, for this long and at least this many times in a row (time offline, say, never counts)
const GIVE_UP_UNMAPPED_AFTER_MS = 24 * 60 * 60_000;
const MIN_UNMAPPED_FAILURES = 5;
const MAX_REPLAY_BACKOFF_MS = 60 * 60_000;
// How many fresh listings an rmdir asks for (#435): another is needed only when the folder changes while one is on its
// way, which happening again and again is refused with EIO
const RMDIR_LISTINGS = 2;
// An item that keeps failing in sync passes is tried again after 1 minute, doubling each time, up to this (#18)
const MAX_ITEM_BACKOFF_MS = 60 * 60_000;
// What a pass that found no connection says (#806)
const UNREACHABLE = "Can't reach Proton Drive. Syncing goes on once you are back online";
// A local file that changed uploads only once it has stayed as it is (size and times) this long, so that a copy that
// stalls (a slow disk, a network share, a paused cp) doesn't upload half a file (#51). One seen changing again waits
// twice as long each time, up to SETTLE_MAX_QUIET_MS.
const SETTLE_QUIET_MS = 2000;
// How many local changes are handled at once: enough to keep uploads going, few enough that a large folder copied in
// doesn't start thousands of hashes and uploads together (#90)
const LOCAL_CHANGE_CONCURRENCY = 6;
// How many listings of the subfolders a sync pass goes into next are fetched ahead of it, while it is busy with the one
// before them: each costs round trips, and a tree of many small folders (a show's episodes, a game) otherwise waits on
// one after another (#561). Fetching is all that happens ahead: each listing is recorded and acted on when the pass gets
// to its folder, in the pass's own order. Few, as each is held until then, and is of use only if it is still fresh then.
const LISTINGS_AHEAD = 4;
// A listing fetched ahead is used only if it was asked for at most this long before the pass gets to its folder, and no
// change of Proton Drive has been seen since (see freshListingAhead); otherwise the folder is listed again then. So it is
// at most this much older than one asked for then, as the listing a folder's last items are synced by is when its first
// take that long. A change made elsewhere whose event has yet to come in can still be missed within it (#591).
const LISTING_AHEAD_MAX_AGE_MS = 5_000;
// How many new files a sync pass downloads at once in one folder: a file Proton Drive has that this computer has neither
// a copy nor a record of. Each costs round trips before its first byte, so one at a time leaves the connection idle on
// folders of many small files (a game, a first sync). Everything else in a folder stays one at a time, in its order.
const NEW_DOWNLOAD_CONCURRENCY = 6;
const SETTLE_MAX_QUIET_MS = 16_000;
// A file that never stops changing (a log, say) uploads anyway after this long, and then at most this often
const SETTLE_MAX_WAIT_MS = 2 * 60_000;
// How long a file let through is remembered as it was then (see stillBeingWritten)
const SETTLED_KEPT_MS = 60_000;
// A file written to as it uploaded, time after time (#702), uploads less and less often: each time doubles the longest
// wait of SETTLE_MAX_WAIT_MS, up to the first of these. From the second time on it also counts as done being written only
// once quiet for longer, twice SETTLE_MAX_QUIET_MS and doubling, up to the other: an app that writes every few seconds is
// quiet for a moment each time (see settleWaits)
const CHANGING_MAX_WAIT_MS = 60 * 60_000;
const CHANGING_MAX_QUIET_MS = 5 * 60_000;
// The largest file copied to upload from the copy while an app goes on writing to it (see copyToUploadFrom): the copy
// takes room, and time in which the file must stay as it is
const COPY_TO_UPLOAD_MAX_BYTES = 1_000_000_000;
// A file being replaced through the virtual drive is held as long as the drive helper says it is open (#64; see
// writingMarks). The helper says it again every 30 s; a mark it hasn't said again for this long is gone (the helper died)
const DRIVE_MARK_EXPIRES_MS = 90_000;
// A file the drive's disk guard cut short is told of in Activity (#300), but no more than one in this long: a folder
// copy cut short holds hundreds at once, which Home lists
const CUT_SHORT_TOLD_EVERY_MS = 60_000;
// What the drive helper's guard keeps free on this computer's disk: a write through the drive that would leave less is
// refused (#295), and so is the download for an open that would (#301; see roomToDownload). Must stay equal to
// LOCAL_RESERVE in native-vfs/src/fs.rs.
export const LOCAL_RESERVE_BYTES = 5_000_000_000;
// How long the status says this computer's disk is almost full after the last refusal for room (#299). It stops sooner
// only once DISK_FULL_KEPT_MS have passed since the last refusal and the store's disk has the reserve free plus
// DISK_FULL_ROOM_BYTES, or plus the most any refusal of these 10 minutes asked for, if that is more (see diskFull)
const DISK_FULL_SHOWN_MS = 10 * 60_000;
const DISK_FULL_KEPT_MS = 2 * 60_000;
const DISK_FULL_ROOM_BYTES = 1_000_000_000;
// An open refused for room is logged no more than once in this long (#301; see roomToDownload), as the drive helper logs
// the writes its guard refuses: an app retrying, or walking a folder, would otherwise write a line for every try
const ROOM_REFUSAL_LOGGED_EVERY_MS = 30_000;
// A download of the sync's own that stopped as something else took its room (see watchRoom) is tried again only after
// this long, as each try can be gigabytes (#342)
const ROOM_RETRY_MS = 30 * 60_000;
// Uid prefix of the remote index entries that stand for folders made here that Proton Drive doesn't have yet, holding
// what a pending move puts in them (see applyPendingOpsToIndex). Never a node: never resolved, moved or trashed.
const PROVISIONAL = 'provisional:';
// What currentRemotePath answers for a node Proton Drive still has, under a name (its own, or a folder's above it) that
// can't be one on this computer (#536)
const UNSYNCABLE: unique symbol = Symbol('unsyncable name');
// How long a download for the virtual drive (an app opening an online-only file) may take before the user is told
// (those downloads are staged at the root of the backing store: see HYDRATE_STAGING_PREFIX in localCopies)
const SLOW_DOWNLOAD_NOTICE_MS = 2000;
// What everything that would touch the files answers while they move between the sync folder and the backing store
const BUSY_MOVING = 'Proton Drive is busy moving files';
// How long a start waits to check the account signed in to before going on as if offline (#35)
const START_ACCOUNT_CHECK_MS = 10_000;
// A download refused for room on this computer's disk (see roomToDownload), or stopped for it partway, with what the disk
// had free then (see watchRoom)
class NoRoomError extends DriveOpError {
    constructor(readonly stoppedAt: number | null = null) {
        super('ENOSPC', "Not enough room on this computer's disk");
    }
}
const RESERVE_TEXT = `${LOCAL_RESERVE_BYTES / 1_000_000_000} GB`;
// The bytes a file of Proton Drive's takes here. Without a claimed size, the stored size (encrypted, so never less)
// stands in
function sizeToDownload(node: NodeEntity): number {
    return node.activeRevision?.claimedSize ?? node.activeRevision?.storageSize ?? 0;
}
// hydrationSizes' key for a download of the sync's own: never a path, which can't hold a NUL
const syncDownloadKey = (relPath: string) => `sync\0${relPath}`;
// And for a large file kept as an app reads it in parts (see keepOpened)
const keepKey = (relPath: string) => `keep\0${relPath}`;
// And for the copy a file that keeps changing uploads from (see copyToUploadFrom)
const uploadCopyKey = (relPath: string) => `copy\0${relPath}`;
// A full download of a file an app reads in parts meanwhile (see keepOpened)
interface Keep {
    stop: AbortController;
    begun: boolean; // its content has started coming
    waitedFor: boolean; // an app wants the whole file: it waits for nothing any more
    run: Promise<unknown>;
}
// Whether a relative path is base itself or inside it
function isSameOrUnder(relPath: string, base: string): boolean {
    return relPath === base || relPath.startsWith(`${base}/`);
}
// The bytes an app (not root) can still write on the disk that holds dir: statfs(2)'s available blocks, by its block
// size. What the engine reads of the store's disk unless a test gives its own (see diskFull). The drive helper's guard
// reads f_bavail * f_frsize instead, the same on Linux file systems unless one says otherwise: Bun's StatFs has no frsize.
export async function diskFreeAt(dir: string): Promise<number> {
    const st = await statfs(dir);
    return st.bavail * st.bsize;
}

// The status, and what everything that would make something in the folder answers, while the files are missing from it
// (see filesGone): that all of them are missing from `where` (see missingPlace), or, when only some are, the one item
// missing or how many items are
export function filesMissingMessage(where: string, missing?: { names: readonly string[]; items: number; whole: boolean }): string {
    const what =
        !missing || missing.whole
            ? "Proton Drive's files are"
            : missing.names.length === 1
              ? `${missing.names[0]} is`
              : `${missing.items} items are`;
    return `${what} missing from ${where}. Nothing was deleted in Proton Drive.`;
}

// Where the files are missing from, in the user's terms: the sync folder, with ~ for the home folder; or, in the virtual
// layout (the files are kept in the backing store, which the user never sees), the drive's storage
export function missingPlace(syncDir: string, virtual: boolean, home: string = os.homedir()): string {
    if (virtual) {
        return "the drive's storage";
    }
    const homeDir = home.replace(/\/+$/, '');
    if (homeDir !== '' && (syncDir === homeDir || syncDir.startsWith(`${homeDir}/`))) {
        return `~${syncDir.slice(homeDir.length)}`;
    }
    return syncDir;
}

// How long what is missing while held is taken as known by what asks often (the status, local changes, the drive): a
// sync pass and a confirmation look afresh
const FILES_MISSING_CACHE_MS = 1000;

// Meta key for the files-missing hold (see filesGone), as JSON { root, names }: set when a hold begins, and kept after it
// ends until a sync pass has looked at what is still missing (see lookAfterHold). So the hold, and that look, survive a
// restart of the daemon, and a pass that fails or is cut short leaves the look to the next one.
export const FILES_HOLD = 'filesHold';

// Meta key for the local root as the last sync pass began, and which folder it was, as JSON { root, id }: one replaced
// while the app wasn't running is known too (see folderReplaced)
export const PASS_ROOT = 'passRoot';

// What the user can do about the files missing from the folder, besides waiting for them (POST /sync/files-missing):
// delete them from Proton Drive too (confirmFilesMissingDeleted), or keep them there, online-only
// (keepFilesMissingOnlineOnly)
export type FilesMissingAction = 'delete-in-cloud' | 'keep-online-only';
export const FILES_MISSING_ACTIONS: readonly string[] = ['delete-in-cloud', 'keep-online-only'] satisfies FilesMissingAction[];

// A choice about missing files (FilesMissingAction) with nothing missing, or not what the user was shown: 409
export class FilesMissingRefused extends Error {
    readonly status = 409;
    constructor(message: string) {
        super(message);
        this.name = 'FilesMissingRefused';
    }
}

const MAX_REMEMBERED_SKIPPED = 2048;
// How many links an Activity line about skipped links names (#579)
const MAX_SKIPPED_LINK_SAMPLES = 3;
// How many skipped links the user was last told of in a notification, across restarts (#579)
const SKIPPED_LINKS_TOLD_META = 'skippedSymlinksNotified';

// The symbolic links a pass (or an operation) skipped: how many, the first few, and whether records went for any (#579)
interface SkippedLinksBatch {
    count: number;
    samples: string[];
    dropped: boolean;
}
const MAX_SKIPPED_WARNINGS_PER_SUMMARY = 10;

interface SkippedUnsafeName {
    uid: string;
    kind: 'file' | 'folder';
    name: string;
    problem: string;
    folderRel?: string;
}

class SkippedNamesBatch {
    count = 0;
    hitCap = false;
    readonly samples: SkippedUnsafeName[] = [];
    // Track distinct known folders up to a cap so a flood across thousands of folders stays bounded too.
    private readonly folders = new Set<string>();
    private hasUnknownFolder = false;
    private foldersOverflowed = false;
    private singleFolderRel: string | undefined;

    add(entry: SkippedUnsafeName): void {
        this.count += 1;
        if (this.samples.length < MAX_SKIPPED_WARNINGS_PER_SUMMARY) {
            this.samples.push(entry);
        }
        if (entry.folderRel === undefined) {
            this.hasUnknownFolder = true;
            return;
        }
        if (!this.folders.has(entry.folderRel)) {
            if (this.folders.size === 0) {
                this.singleFolderRel = entry.folderRel;
            }
            if (this.folders.size < MAX_REMEMBERED_SKIPPED) {
                this.folders.add(entry.folderRel);
            } else {
                this.foldersOverflowed = true;
            }
        }
    }

    get folderCount(): number {
        return this.folders.size;
    }

    get hasOverflowedFolders(): boolean {
        return this.foldersOverflowed;
    }

    get isSingleKnownFolder(): boolean {
        return !this.hasUnknownFolder && this.folders.size === 1 && !this.foldersOverflowed;
    }

    get isMultiKnownFolders(): boolean {
        return !this.hasUnknownFolder && (this.folders.size > 1 || this.foldersOverflowed);
    }

    get onlyFolderRel(): string | undefined {
        return this.isSingleKnownFolder ? this.singleFolderRel : undefined;
    }
}

function formatSkippedFolderWhere(folderRel: string | undefined): string {
    if (folderRel === undefined) {
        return '';
    }
    return ` in ${folderRel === '' ? 'My files' : quotedName(folderRel)}`;
}

// Whether a folder is there. Any failure to look counts as not there: this only ever holds back.
function isFolderAt(dir: string): boolean {
    try {
        return statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;
    } catch {
        return false;
    }
}

// Which folder is at a path; null when there is none, or it can't be looked at
interface FolderIdentity {
    dev: string;
    ino: string;
    born: string | null; // when it was made, in ns; null where its file system doesn't say
}

function folderIdentity(dir: string): FolderIdentity | null {
    try {
        const st = statSync(dir, { bigint: true, throwIfNoEntry: false });
        return st?.isDirectory() ? { dev: `${st.dev}`, ino: `${st.ino}`, born: st.birthtimeNs > 0n ? `${st.birthtimeNs}` : null } : null;
    } catch {
        return null;
    }
}

// Whether two looks found the same folder, not one made anew or another disk's. A disk's number can change when the
// computer restarts, and an inode's can be used again: when the folder was made settles it, where that is known.
function sameFolder(a: FolderIdentity | null, b: FolderIdentity | null): boolean {
    if (a === null || b === null || a.ino !== b.ino) {
        return false;
    }
    return a.born !== null && b.born !== null ? a.born === b.born : a.dev === b.dev;
}

// Whether an error of looking at a path says that nothing is there; any other (EACCES, EIO, ENOTCONN) says nothing
function saysGone(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR';
}

// Whether an entry of a folder's listing is a symbolic link, by the type the listing gives; one it gives no type for (as
// some disks do) is looked at on its own
function isSymlinkEntry(folder: string, entry: Dirent): boolean {
    const typeKnown =
        entry.isFile() ||
        entry.isDirectory() ||
        entry.isSymbolicLink() ||
        entry.isFIFO() ||
        entry.isSocket() ||
        entry.isBlockDevice() ||
        entry.isCharacterDevice();
    return typeKnown ? entry.isSymbolicLink() : lstatSync(path.join(folder, entry.name), { throwIfNoEntry: false })?.isSymbolicLink() === true;
}

// Whether an item (a path relative to a folder that is there) is in it; a link counts as there. Any failure to look
// (ENOTDIR, EACCES, …), and a path that could lead outside the folder (#536), counts as not there: this only ever holds
// back.
function itemIn(root: string, relPath: string): boolean {
    try {
        return lstatSync(localPathIn(root, relPath), { throwIfNoEntry: false }) !== undefined;
    } catch {
        return false;
    }
}

// Names for a message: "a, b and c", "a, b, c and 2 more"
function listNames(names: readonly string[], shown = 3): string {
    if (names.length <= shown) {
        return names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
    }
    return `${names.slice(0, shown).join(', ')} and ${names.length - shown} more`;
}

// A hold saved in meta FILES_HOLD, or null for none (or one unreadable, which still makes the pass after it look)
function parseFilesHold(raw: string | null): { root: string; names: string[] } | null {
    try {
        const saved: unknown = JSON.parse(raw ?? 'null');
        const { root, names } = (saved ?? {}) as { root?: unknown; names?: unknown };
        if (typeof root === 'string' && Array.isArray(names) && names.every((name) => typeof name === 'string')) {
            return { root, names };
        }
    } catch {
        // Unreadable: no hold to take up
    }
    return null;
}

// A file the drive's disk guard cut short, held from uploading until the user decides (#300; see CutShortFile): whether
// it is an edit of an item Proton Drive has (which Put back can bring back), its size, and when it was found
export interface CutShortItem {
    relPath: string;
    existing: boolean;
    size: number;
    detectedAt: number;
}

// A conflict that can't be resolved now: 404 when there is no such conflict, 409 when it is already resolved (or being
// resolved), so that resolving never acts twice
export class ConflictRefusedError extends Error {
    constructor(
        readonly status: 404 | 409,
        message: string,
    ) {
        super(message);
        this.name = 'ConflictRefusedError';
    }
}
// How long moving the sync folder waits for what the engine is doing (an upload, a download) before giving up
const RELOCATE_HOLD_TIMEOUT_MS = 60_000;

export type EngineState = 'idle' | 'syncing' | 'paused' | 'unauthenticated' | 'error';

export type AvailabilityAction = 'pin' | 'free' | 'hide' | 'unhide';
const AVAILABILITY_ACTIONS: readonly string[] = ['pin', 'free', 'hide', 'unhide'] satisfies AvailabilityAction[];
// How often a sync pass also crawls the folders that are online-only here (see reconcilePasses)
const ONLINE_ONLY_CRAWL_EVERY = 10;
// The listing of a subfolder a sync pass goes into next, fetched ahead of it (see LISTINGS_AHEAD). `children` is null if
// it was never asked for (the pass got there first, moved on, or was paused or ended) or failed: the pass lists the folder
// itself then. `askedAt` and `changesAt` are the clocks and the count of changes to Proton Drive (cloudChangesSeen) when
// it was asked for.
interface ListingAhead {
    node: NodeEntity;
    started: boolean;
    cancelled: boolean;
    askedAt: ListingAheadClocks;
    changesAt: number;
    children: Promise<NodeEntity[] | null>;
}

// A listing fetched ahead is timed by two clocks (see freshListingAhead): the wall clock, which goes on while the computer
// sleeps but can be set back or on, and the monotonic one, which can't, but stands still while it sleeps
interface ListingAheadClocks {
    wall: number;
    monotonic: number;
}

// A remote folder absent from this computer, found by a sync pass
interface OnlineOnlyFolder {
    node: NodeEntity;
    relPath: string;
}

export interface AvailabilityResult {
    state: ItemAvailability;
    // What Free up space left on this computer (things not in Proton Drive yet, or the folders holding them); not what
    // a free with keepPinned leaves because it is marked Always keep
    kept: string[];
    // Why a hide was refused, or null
    refused: string | null;
}

// The account-wide events' scope (see sdk/events/manager.ts)
const CORE_SCOPE_ID = 'core';

// A move given up because a trash of the item came while it was on its way (#244): nothing more is sent to move it, and it
// goes to the trash from where Proton Drive has it. Never moved into the other folder, where it would be seen (by those
// the folder is shared with, say) until its trash lands.
class MoveGivenUpForTrash extends Error {
    constructor() {
        super('Not moved in Proton Drive: deleted here meanwhile');
    }
}

// Where Proton Drive has a node as far as a run of a move has moved or renamed it (see placeNode)
interface NodeWhere {
    parentUid: string | undefined;
    name: string;
}

export class ProtonDriveSyncEngine {
    private state: EngineState = 'idle';
    private currentAction: string | null = null;
    private lastSyncAt: number | null = null;
    private lastError: string | null = null;
    private rootNode: NodeEntity | null = null;
    private activeTransfers = new Map<string, ActiveTransfer>();
    // Local paths known to be waiting to upload (watcher, VFS writes, or sync pass scan), cleared once synced, deleted,
    // or cut short. Rolled up into folder emblems so ancestor folders show syncing while children wait to upload (#53).
    private readonly pendingUploads = new Set<string>();
    // Nodes whose move or rename was given up on (or refused), or whose trash was skipped because the node moved
    // elsewhere (#460), while the remote index has yet to follow Proton Drive: until the index reflects the cloud
    // again, an rmdir whose listing started while the op was pending still counts the child in its old folder (#466).
    private readonly givenUpMoves = new Set<string>();
    private watcher: LocalFolderWatcher;
    private unsubscribeDriveEvents: (() => void) | null = null;
    // My files' tree, whose events are the ones acted on: the daemon follows sharers' trees too, for the drive's Shared
    // with me folder (#655), and their events are none of the sync's business
    private ownScopeId: string | null = null;
    private reconcileRunning = false;
    private reconcileQueued = false;
    // Full sync passes since start(). Folders that aren't on this computer are listed for the remote index only on
    // some passes (ruling R17): the first after start, one after a TreeRefresh or FastForward event, and every
    // ONLINE_ONLY_CRAWL_EVERY-th pass. Between them, change events re-list just the folder they happen in.
    private reconcilePasses = 0;
    private onlineOnlyCrawlDue = true;
    private syncingFolders = new Set<string>();
    private localQueue = new Map<string, Promise<void>>();
    // Availability changes (setAvailability, and finishing pending hides) and removals after a cloud delete run one at a
    // time on this chain, and local change handling waits for them: a deletion seen while the records still exist would
    // read as the user deleting synced files.
    private availabilityRun: Promise<void> = Promise.resolve();
    // How many availability changes were asked for per node uid: a later one supersedes an earlier one on the same item
    // that is still waiting or running (an unhide stops a hide's removal, a pin stops a free's).
    private availabilityAsks = new Map<string, number>();
    // Local copies removed by Free up space, Hide or a cloud delete, or moved away to follow a cloud rename (see
    // recordSynced). While a removal runs, the paths it has dropped records for, and the subtrees it moved away, are in
    // runningRemovals; when it ends they become a batch numbered by localRemovals, the count of finished removals. A
    // batch is kept while some work that began before it is still running (workSince counts the running work by the
    // count it began at).
    private localRemovals = 0;
    private runningRemovals = new Set<TakenAway>();
    private removalBatches: Array<{ n: number; takenAway: TakenAway }> = [];
    private workSince = new Map<number, number>();
    private readonly index: RemoteIndex;
    private readonly docs: DocNodes;
    private readonly unsafeNamed: UnsafeNamedNodes;
    private readonly policy: AvailabilityPolicy;
    // What changed, for the file manager's emblems (see StateEvents and the control socket's /fm/events)
    readonly stateEvents: StateEvents;
    // Told of Proton's SharedWithMeUpdated event: the drive's Shared with me folder lists again (#629). Its failure is
    // its own, never the sync's
    onSharedWithMeUpdated: (() => void) | null = null;
    // Renames, moves and deletes made through the virtual drive that Proton Drive has yet to get, and the replay of them:
    // one at a time (replayRun), again when asked meanwhile (replayAgain), and, when asked during a sync pass, once its
    // walk is over (replayAfterPass): between two listings of its crawl of online-only folders, or after the pass (#235)
    private readonly journal: RemoteOpsJournal;
    private replayRun: Promise<void> | null = null;
    private replayAgain = false;
    private replayAfterPass = false;
    // Downloads for the virtual drive under way, by path: a second open of the same file waits for the same one
    private hydrations = new Map<string, Promise<void>>();
    // Large files that come here in full as an app reads them in parts, by path (see keepOpened). Not among the
    // hydrations: an app that opens one again reads it in parts again, rather than wait
    private readonly keeping = new Map<string, Keep>();
    // The size of each file being downloaded for an open, by path, from its room check to the download's end: the next
    // open's check counts them, since the disk as read has only what they have written so far (#301; see roomToDownload)
    private readonly hydrationSizes = new Map<string, number>();
    // A reading of the store's disk for an open failed, and was logged, with none working since (see roomToDownload)
    private hydrateDiskUnreadLogged = false;
    // When an open refused for room was last logged, by the settle clock (see roomToDownload)
    private roomRefusalLoggedAt: number | null = null;
    // Local changes handled at once, and the look of each path waiting for its turn (see handleLocalFileChange)
    private readonly localChangeSlots: Slots;
    // Listings of the subfolders a sync pass goes into next, fetched ahead of it (see LISTINGS_AHEAD): how many, at most
    // that many on their way at once (at any depth), and the clocks their age is told by
    private readonly listingsAhead: number;
    private readonly listingAheadSlots: Slots;
    private readonly listingAheadNow: () => ListingAheadClocks;
    // Changes to Proton Drive seen so far: each event come in from it, and the start and the end of each change this
    // engine makes to it (see watchCloudChanges), with how many of those are under way. A listing fetched ahead is not
    // asked for while one is, nor used once one has begun or ended, or an event come in, since it was (see
    // freshListingAhead): Proton Drive's own events come in every 30 s at best, too late to tell of what this engine did.
    private cloudChangesSeen = 0;
    private ownChangesRunning = 0;
    private readonly ownChanges: CloudChangeWatch = {
        began: () => {
            this.cloudChangesSeen += 1;
            this.ownChangesRunning += 1;
        },
        ended: () => {
            this.ownChangesRunning -= 1;
            this.cloudChangesSeen += 1;
        },
    };
    // What the engine reads from and changes in Proton Drive: the SDK's client, with its changes watched as above
    private readonly sdk: ProtonDriveClient;
    // New files a sync pass downloads at once (see NEW_DOWNLOAD_CONCURRENCY)
    private readonly newDownloadSlots: Slots;
    private readonly localWaiting = new Map<string, Promise<void>>();
    // Stopped: changes still waiting for their turn do nothing when it comes
    private stopped = false;
    // Downloads by app, to tell the user when one app downloads many files (see DownloadWatch)
    private readonly downloadWatch = new DownloadWatch();
    private hydrateStaging = new Set<string>(); // their staging files
    private slowDownloadNoticeMs = SLOW_DOWNLOAD_NOTICE_MS;
    // Held while the files move between the sync folder and the backing store (see holdForMove): nothing new starts, and
    // inFlight counts what started before, which the move waits for
    private held = false;
    private inFlight = 0;
    // The move marker last found set (see holding), so that it is logged once
    private markerSeen: string | null = null;
    // The files-missing hold (see filesGone): the local root, and the recorded items missing when it began (top-level
    // items, or, held again after a hold, the topmost missing items at any depth: see lookAfterHold). Saved in meta
    // FILES_HOLD too; a hold saved by an earlier run is looked at once (filesHoldResumed).
    private filesHold: { root: string; names: string[] } | null = null;
    // Of a backed-up folder (see BackupRoot): what holds it now, by the last look at its cloud folder and at its local one
    private cloudRootGone: string | null = null;
    private localRootProblem: string | null = null;
    // Told when a timed pause ended by itself: the backed-up folders' engines, paused with this one, sync again
    onPauseEnded: (() => void) | null = null;
    // The local root as the last pass began, and which folder it was (see deletesUncertain)
    // Saved in meta PASS_ROOT; undefined until read from there
    private passRoot: { root: string; id: FolderIdentity | null } | null | undefined;
    private filesHoldResumed = false;
    private filesGoneSaid: string | null = null; // where the hold was last told about, so it is said once
    // Signed in to another account than the records are of (see recordsAreOf): nothing is synced until the user chooses
    private accountMismatch: { message: string } | null = null;
    // Whether the account signed in to was checked to be the records' since the engine started: until then, local and
    // cloud changes and the journal wait for a pass, which checks it first (#35)
    private accountVerified = false;
    // Moved on at every stop and start: a root lookup begun before one never fills the cache, nor checks the account,
    // after it (a sign-out and a sign-in to another account may lie between)
    private accountGeneration = 0;
    private filesGoneError: string | null = null; // the lastError the hold set, which ending it clears
    private missingKnown: { hold: object; at: number; missing: MissingItems } | null = null; // see stillMissing
    // Missing items the user said were deleted on purpose, for the next sync pass to take for deletes
    private missingConfirmed: { root: string; names: Set<string> } | null = null;
    // Conflicts being resolved by hand right now, so that a second request for the same one is refused
    private readonly resolvingConflicts = new Set<number>();
    // The paths of conflicts being resolved right now, by hand or by the strategy in a sync pass: never both at once,
    // or the strategy would act against the user's choice and the row would say what didn't happen (#77)
    private readonly manualResolvingPaths = new Set<string>();
    private readonly strategyResolvingPaths = new Set<string>();
    // When each resolution ends (by its path), by hand or by the conflict setting, for a drive rename or delete of it to
    // wait for; and the paths a drive rename or delete is working on right now, which a resolution doesn't start on
    // (#112, #121)
    private readonly resolutionEnds = new Map<string, Promise<void>>();
    private readonly drivingPaths = new Map<string, number>();
    // The conflict copy a keep-both made of a file (by its path), and of what content, until that keep-both finishes or
    // the file's conflict is over some other way (resolved by hand, or the file synced): a retry after its download failed
    // goes on from it rather than make another (#25)
    // Files whose keep-both waits for them to stop changing, already said in the log (see handleFileConflict)
    private readonly keepBothDeferred = new Set<string>();
    private readonly keepBothCopies = new Map<string, { copyRelPath: string; sha1: string }>();
    // Items that keep failing in sync passes (#18), by path: the error last logged for each (logged once until it
    // changes), and how many times in a row each failed and when a pass tries it again (backoff). Both go when the item
    // syncs, or changes here.
    // What this computer changed in Proton Drive in the last few minutes, so that an answer from before it isn't taken
    // for a change made elsewhere (#567)
    private readonly recentOwnChanges = new RecentOwnChanges();
    private readonly loggedFailures = new Map<string, string>();
    private readonly failingItems = new Map<string, { message: string; failures: number; retryAt: number }>();
    // Items here that can't be put in Proton Drive, as something else there has their name (#763): nothing in them can
    // either. Looked at again by every pass, at no cost, until one of the two is renamed
    private readonly namesTaken = new Set<string>();
    // Downloads of the sync's own that wait for room on this computer's disk (#342; see onceThereIsRoom): what each needs,
    // the last pass that found it so (reconcilePasses), and when it may be tried again, by the settle clock
    private readonly waitingForRoom = new Map<string, { bytes: number; pass: number; retryAt: number }>();
    // Local files waiting to stay as they are before they upload (see stillBeingWritten): what they were at the last look
    // (size and times), since when (by the settle clock), how long they must stay so, and the next look
    // A file let through (settled) is kept a while with what it was then, so that looking at it again doesn't wait
    private readonly settlingFiles = new Map<
        string,
        {
            seen: string;
            since: number;
            quietMs: number;
            changingSince: number;
            settled: boolean;
            // Let through only because it had changed for SETTLE_MAX_WAIT_MS, not because it went quiet: still being
            // written, as far as anyone knows (see stillChangingWhenLetThrough)
            forced?: boolean;
            // Only on a file held by a replacing mark (#64): how long the run of changes it was in had lasted when
            // that writing began (by the settle clock), or null if it was in none. Its close goes on with that run from
            // there (see settleClosed): the time it was held never counts as changing, however early the run began (a
            // watcher's look can come before the helper's notice).
            heldRunMs?: number | null;
            cancel: () => void;
        }
    >();
    // Files written to as they uploaded, by how many uploads in a row (#702): what each upload read was refused, or was a
    // copy the file has moved on from. Always pending uploads too: forgotten with them, and once one uploads unchanged. A
    // write the watcher reports never clears it, as writing is what these files keep doing. In memory only.
    private readonly changedAsUploaded = new Map<string, number>();
    // Looks again at settling files that are running now (stop() waits for them)
    private readonly runningLooks = new Set<Promise<void>>();
    // Files open for writing through the virtual drive, by path, as the drive helper says (#64; driveWriting,
    // driveClosed): whether the writing replaces the file (a copy over it, a save, a new file: held until its last close)
    // or edits it in place (a log, a database: the 2-minute rule), and when the helper last said so (see
    // stillBeingWritten). Timed by the monotonic clock (markNow), which a suspend doesn't move, as it doesn't move the
    // helper's keepalives: a laptop asleep mid-copy wakes with the mark still on. In memory only: after a restart, the
    // helper's keepalives mark the files being replaced again.
    private readonly writingMarks = new Map<string, { replacing: boolean; at: number }>();
    // When a file cut short was last told of in Activity, by the settle clock (see tellCutShort)
    private cutShortToldAt: number | null = null;
    // The read of a file just held as cut short that tells whether it holds what Proton Drive has, by path, while one
    // runs (see checkCutShortLater)
    private readonly cutShortChecks = new Map<string, Promise<void>>();
    // Cancels the timer that ends a timed pause (see setPaused), while one is set
    private cancelPauseTimer: (() => void) | null = null;
    // When the drive last refused a write for lack of room on this computer's disk, by the settle clock, and the most
    // any refusal asked for since the 10 minutes it began were last over (#299; see driveRefused, diskFull)
    private lastRefusalAt: number | null = null;
    private mostRefusedBytes = 0;
    // The free bytes of the store's disk by the newest reading (see readDiskFree): null when it failed, or none has
    // answered since the last refusal. Readings are numbered as they start: diskReadsStarted is the last one's number,
    // diskReadKept the number of the one kept, or of the last one started before the last refusal (see driveRefused);
    // diskReadRunning that of the one started since the last refusal that hasn't answered, if any.
    private diskFreeBytes: number | null = null;
    private diskReadsStarted = 0;
    private diskReadKept = 0;
    private diskReadRunning: number | null = null;

    constructor(
        sdk: ProtonDriveClient,
        private readonly eventsManager: EventsManager,
        private readonly auth: { isLoggedIn(): boolean },
        private readonly stateDb: SyncStateDatabase,
        private readonly logger: Logger,
        private readonly options: {
            backingDir?: string;
            moveToDesktopTrash?: MoveToDesktopTrash;
            // Deletes GNOME's failed-thumbnail record of a file by its path under the mount (see thumbnailCache)
            forgetFailedThumbnail?: (mountFullPath: string) => Promise<void>;
            moveSeams?: MoveSeams; // for tests: moving the sync folder
            // How the user is asked about an app downloading many files (sendActionNotification; for tests)
            askWithActions?: typeof sendActionNotification;
            // How many local changes are handled at once (LOCAL_CHANGE_CONCURRENCY; for tests)
            localChangeConcurrency?: number;
            // Listings a sync pass fetches ahead (see LISTINGS_AHEAD): how many (0: none), and the clocks their age is
            // told by (Date.now and the monotonic performance.now by default); for tests
            listingsAhead?: { count?: number; now?: () => ListingAheadClocks };
            // How many new files a sync pass downloads at once in one folder (NEW_DOWNLOAD_CONCURRENCY; for tests)
            newDownloadConcurrency?: number;
            // For tests: when the coalesced state changes go out (see StateEvents)
            stateEventSchedule?: (run: () => void, delayMs: number) => () => void;
            // For tests: how long what is missing while held is taken as known (FILES_MISSING_CACHE_MS; see stillMissing)
            filesMissingCacheMs?: number;
            // How long a changed file must stay as it is before it uploads (see stillBeingWritten); quietMs 0 uploads
            // at once. For tests: the clock it is timed by, and how the look once it should have settled is scheduled.
            // markNow: the clock the drive's marks of files open for writing are timed by (see writingMarks); by
            // default now, if given, else the monotonic clock, as the drive helper's keepalives are.
            settle?: {
                quietMs?: number;
                maxQuietMs?: number;
                maxWaitMs?: number;
                now?: () => number;
                markNow?: () => number;
                schedule?: (run: () => Promise<void>, delayMs: number) => () => void;
            };
            // How the free bytes of the store's disk are read (see diskFull): diskFreeAt by default; for tests
            diskFree?: (dir: string) => Promise<number>;
            // A folder backed up under this computer (#514), in place of My files and the Proton Drive folder
            backup?: BackupRoot;
            // The engines of the other synced folders: all are told of every change to the user's cloud files, and one
            // that is only another's is left to it (see isAnothers)
            otherEngines?: () => Iterable<{ knowsNode(uid: string): boolean; roomPromised?(dev: number): number }>;
            // For tests: the clock a timed pause is timed by, and how its end is scheduled (see setPaused)
            pauseClock?: {
                now?: () => number;
                schedule?: (run: () => Promise<void>, delayMs: number) => () => void;
            };
        } = {},
    ) {
        this.sdk = watchCloudChanges(sdk, this.ownChanges);
        this.index = new RemoteIndex(this.stateDb.connection);
        this.docs = new DocNodes(this.stateDb.connection);
        this.unsafeNamed = new UnsafeNamedNodes(this.stateDb.connection);
        this.index.onFoldersRemoved = (uids) => {
            this.docs.removeInFolders(uids); // #436
            this.unsafeNamed.removeInFolders(uids);
        };
        this.policy = new AvailabilityPolicy(this.stateDb.connection, this.index);
        this.localChangeSlots = new Slots(options.localChangeConcurrency ?? LOCAL_CHANGE_CONCURRENCY);
        this.listingsAhead = options.listingsAhead?.count ?? LISTINGS_AHEAD;
        this.listingAheadSlots = new Slots(Math.max(1, this.listingsAhead));
        this.listingAheadNow = options.listingsAhead?.now ?? (() => ({ wall: Date.now(), monotonic: performance.now() }));
        this.newDownloadSlots = new Slots(options.newDownloadConcurrency ?? NEW_DOWNLOAD_CONCURRENCY);
        this.stateEvents = new StateEvents(options.stateEventSchedule ? { schedule: options.stateEventSchedule } : {});
        const changed = (relPath: string, subtree: boolean) =>
            subtree ? this.stateEvents.touchSubtree(relPath) : this.stateEvents.touch(relPath);
        this.index.onChange = changed;
        this.policy.onChange = changed;
        this.stateDb.onChange = changed;
        this.stateDb.onReset = () => this.stateEvents.reset();
        this.journal = new RemoteOpsJournal(this.stateDb.connection);
        this.watcher = new LocalFolderWatcher(
            () => this.localRoot(),
            (relPath) =>
                matchesIgnorePatterns(relPath, this.stateDb.getSettings().ignorePatterns) ||
                this.policy.hiddenBy(relPath)?.hide === 'hidden', // a folder being hidden still uploads its changes
            async (ev) => {
                await this.handleLocalFileChange(ev.relPath);
            },
            undefined,
            this.logger,
        );
    }

    // Where the engine keeps files: the backing store in the virtual layout, the sync folder otherwise.
    // User-facing code (status, GUI, CLI paths) keeps using the sync folder.
    localRoot(): string {
        if (this.inBackingStore() && this.options.backingDir) {
            return this.stateDb.getMeta(BACKING_DIR) ?? this.options.backingDir;
        }
        return this.stateDb.getSettings().syncDir;
    }

    // The path on disk of an item of the local root. Every path made from a record's, the remote index's or Proton
    // Drive's relative path comes through here (or localPathIn, with the root taken once): one that could lead outside the
    // root, or names no item in it, throws UnsafeLocalPathError (#536). Whoever asked skips the item, and the error is
    // logged: it is never taken for the item being gone, here or in Proton Drive.
    private localPath(relPath: string): string {
        return localPathIn(this.localRoot(), relPath);
    }

    // Whether a node's name can't be one on this computer (see remoteNameProblem, #536): such a node, and everything in
    // it, is left out of what is synced, indexed, listed in the drive and downloaded. Remembered in a bounded set (with
    // no eviction thrashing once full) and summarised per pass/operation so many bad names from a collaborator cannot
    // flood the activity log (#542).
    private skipsName(node: NodeEntity, folderRel?: string, batch?: SkippedNamesBatch): boolean {
        const name = getName(node);
        const problem = nodeNameProblem(node);
        if (problem === null) {
            return false;
        }
        if (this.unsafeNamesTold.has(node.uid)) {
            return true;
        }
        let hitCap = false;
        if (this.unsafeNamesTold.size < MAX_REMEMBERED_SKIPPED) {
            this.unsafeNamesTold.add(node.uid);
        } else if (this.unsafeNamesOverflowReported) {
            return true;
        } else {
            hitCap = true;
        }
        const entry: SkippedUnsafeName = {
            uid: node.uid,
            kind: node.type === NodeType.Folder ? 'folder' : 'file',
            name,
            problem,
            folderRel,
        };
        const target = batch ?? this.passSkippedNames;
        if (target !== null) {
            target.add(entry);
            if (hitCap) {
                target.hitCap = true;
            }
        } else {
            const single = new SkippedNamesBatch();
            single.add(entry);
            if (hitCap) {
                single.hitCap = true;
            }
            this.emitSkippedNamesSummary(single);
        }
        return true;
    }

    private enterSkippedNamesBatch(): void {
        if (this.skippedNamesDepth === 0) {
            this.passSkippedNames = new SkippedNamesBatch();
            this.passSkippedLinks = { count: 0, samples: [], dropped: false };
        }
        this.skippedNamesDepth += 1;
    }

    private exitSkippedNamesBatch(): void {
        if (this.skippedNamesDepth > 0) {
            this.skippedNamesDepth -= 1;
        }
        if (this.skippedNamesDepth === 0) {
            try {
                this.flushSkippedNames();
            } catch (error: unknown) {
                this.logger.warn(`Could not record skipped-name summary: ${error}`);
            }
        }
    }

    private async withSkippedNamesBatch<T>(fn: () => Promise<T>): Promise<T> {
        this.enterSkippedNamesBatch();
        try {
            return await fn();
        } finally {
            this.exitSkippedNamesBatch();
        }
    }

    private flushSkippedNames(): void {
        const pending = this.passSkippedNames;
        this.passSkippedNames = null;
        if (pending && pending.count > 0) {
            this.emitSkippedNamesSummary(pending);
        }
        const links = this.passSkippedLinks;
        this.passSkippedLinks = null;
        if (links && links.count > 0) {
            this.emitSkippedLinks(links);
        }
    }

    private emitSkippedNamesSummary(batch: SkippedNamesBatch): void {
        if (batch.count === 0) {
            return;
        }
        if (batch.hitCap) {
            this.unsafeNamesOverflowReported = true;
        }
        const first = batch.samples[0]!;
        for (const item of batch.samples) {
            const where = formatSkippedFolderWhere(item.folderRel);
            this.logger.warn(
                `Skipping a ${item.kind}${where} (${item.uid}) named ${quotedName(item.name)}: ${item.problem}, so it can't be a ${item.kind} on this computer. It stays in Proton Drive`,
            );
        }
        if (batch.count === 1) {
            this.stateDb.logActivity({
                action: 'error',
                localRelPath: first.folderRel || '/',
                details: `Not synced: a ${first.kind} in Proton Drive is named ${quotedName(first.name)}, which can't be a name on this computer (${first.problem}). It stays in Proton Drive; rename it there to sync it`,
            });
            return;
        }
        const localRelPath = batch.isSingleKnownFolder ? batch.onlyFolderRel || '/' : '/';
        const where = batch.isSingleKnownFolder
            ? formatSkippedFolderWhere(batch.onlyFolderRel)
            : batch.isMultiKnownFolders
              ? ` across ${batch.folderCount}${batch.hasOverflowedFolders ? '+' : ''} folders`
              : '';
        if (batch.count > batch.samples.length) {
            const extra = batch.count - batch.samples.length;
            this.logger.warn(
                extra === 1
                    ? `Skipping 1 more item${where} whose name can't be on this computer. It stays in Proton Drive`
                    : `Skipping ${extra} more items${where} whose names can't be on this computer. They stay in Proton Drive`,
            );
        }
        this.stateDb.logActivity({
            action: 'error',
            localRelPath,
            details: `Not synced: ${batch.count} items${where} in Proton Drive have names that can't be on this computer (for example ${quotedName(first.name)}: ${first.problem}). They stay in Proton Drive; rename them there to sync them`,
        });
    }

    // Notes a symbolic link skipped inside the sync folder once per path, in the log and in Activity (#540). What a sync
    // before that recorded through the link is no longer acted on, first (see dropRecordsAtLink, #578).
    private noteSkippedSymlink(relPath: string): void {
        const dropped = this.dropRecordsAtLink(relPath);
        if (this.removeStoreLink(relPath)) {
            return;
        }
        if (this.skippedSymlinksTold.has(relPath)) {
            return;
        }
        if (this.skippedSymlinksTold.size >= MAX_REMEMBERED_SKIPPED) {
            if (!this.skippedSymlinksOverflowReported) {
                this.skippedSymlinksOverflowReported = true;
                this.logger.warn("Skipping additional symbolic links: symbolic links aren't synced and stay on this computer");
                this.stateDb.logActivity({
                    action: 'error',
                    localRelPath: '/',
                    details: "Not synced: additional symbolic links in the sync folder were skipped. Symbolic links aren't synced and stay on this computer",
                });
            }
            return;
        }
        this.skippedSymlinksTold.add(relPath);
        this.logger.warn(`Skipping symbolic link ${quotedName(relPath)}: symbolic links aren't synced and stay on this computer`);
        // Summed up per pass (or operation), as names that can't be here are (#542): a node_modules or a venv full of links
        // makes one Activity line, not one per link at every start (#579)
        const batch = this.passSkippedLinks ?? { count: 0, samples: [], dropped: false };
        batch.count += 1;
        if (batch.samples.length < MAX_SKIPPED_LINK_SAMPLES) {
            batch.samples.push(relPath);
        }
        batch.dropped ||= dropped > 0;
        if (this.passSkippedLinks === null) {
            this.emitSkippedLinks(batch);
        }
    }

    // One Activity line for the links a pass (or an operation) skipped. The user is told once, in a notification, the
    // first time links are found, and again only when more are found than were told of before, across restarts (#579).
    private emitSkippedLinks(batch: SkippedLinksBatch): void {
        const first = batch.samples[0]!;
        const before = batch.dropped
            ? `. What was synced through ${batch.count === 1 ? 'it' : 'any of them'} before stays in Proton Drive as it is, no longer synced from here`
            : '';
        this.stateDb.logActivity({
            action: 'error',
            localRelPath: batch.count === 1 ? first : '/',
            details:
                batch.count === 1
                    ? `Not synced: ${quotedName(first)} is a symbolic link. Symbolic links aren't synced and stay on this computer${before}`
                    : `Not synced: ${batch.count} symbolic links in the sync folder, for example ${batch.samples.map(quotedName).join(', ')}. Symbolic links aren't synced and stay on this computer${before}`,
        });
        const known = this.skippedSymlinksTold.size;
        if (known <= Number(this.stateDb.getMeta(SKIPPED_LINKS_TOLD_META) ?? 0)) {
            return;
        }
        this.stateDb.setMeta(SKIPPED_LINKS_TOLD_META, String(known));
        sendDesktopNotification({
            title: "Proton Drive: symbolic links aren't synced",
            body:
                known === 1
                    ? `${quotedName(first)} is a symbolic link: it, and what it points to, stay on this computer and aren't synced to Proton Drive.`
                    : `${known} symbolic links in your Proton Drive folder, such as ${quotedName(first)}, aren't synced: they, and what they point to, stay on this computer. Activity has more.`,
            enabled: this.stateDb.getSettings().notificationsEnabled,
        });
    }

    // A symbolic link in the virtual drive's hidden store (#588): the drive can't make one (it refuses symlink and link),
    // so it is one a sync before #559 followed, or one put there by hand. The drive can't show it: Proton Drive's item
    // at its path showed instead, which couldn't be opened, and deleting that through the drive trashed it. So the link
    // is removed, after its records (dropRecordsAtLink): only the link, never what it points to, which Activity names.
    // Proton Drive's item then shows in the drive as any online-only item does, and nothing is trashed for it.
    private removeStoreLink(relPath: string): boolean {
        if (!this.inBackingStore()) {
            return false;
        }
        let target: string;
        try {
            const full = this.localPath(relPath);
            // Records go before files: one left (its drop failed) would read as the user deleting it once the link is gone
            if (!lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink() || this.stateDb.countItemsUnder(relPath) > 0) {
                return false;
            }
            target = readlinkSync(full);
            unlinkSync(full);
        } catch (error: unknown) {
            this.logger.warn(`Could not remove symbolic link ${quotedName(relPath)} from the drive's store: ${error}`);
            return false;
        }
        const details = `Removed ${quotedName(relPath)} from the drive's store: it was a symbolic link to ${quotedName(target)}, which the drive can't show. What it points to is left as it is, and what Proton Drive has at ${quotedName(relPath)} shows in the drive again`;
        this.logger.warn(details);
        this.stateDb.logActivity({ action: 'sync', localRelPath: relPath, details });
        return true;
    }

    // A symbolic link inside the local root at a recorded path, or above one (#578). A sync before #540 followed links,
    // and recorded what it synced through one as for any other item. Nothing syncs through a link any more, so those
    // records only mislead: the items read as synced, and once the link is removed or replaced, as the user deleting
    // what was synced, which trashes the cloud copies. So they are dropped, the first time the link is seen, before
    // anything acts on them. Only the records go: nothing on disk is touched (the link and what it leads to included),
    // and nothing in Proton Drive. What Proton Drive has there is new to this computer from then on, as anything never
    // synced here is: online only, or downloaded where it is kept here once the link is gone; never trashed for it.
    // Said once per link (its records are gone after), in the log. Answers how many records went.
    private dropRecordsAtLink(linkRel: string): number {
        let count = 0;
        try {
            count = this.stateDb.countItemsUnder(linkRel);
            if (
                (count === 0 && !this.stateDb.hasRowsBesideRecordsUnder(linkRel)) ||
                !lstatSync(this.localPath(linkRel), { throwIfNoEntry: false })?.isSymbolicLink()
            ) {
                return 0;
            }
            // With the records, what else was kept there: a conflict waiting at a path under the link would stay listed in
            // Needs attention, and a baseline or hold would be acted on (#587)
            this.stateDb.connection.transaction(() => {
                this.stateDb.removeItemByPath(linkRel);
                this.stateDb.dropRowsBesideRecordsUnder(linkRel);
            })();
        } catch (error: unknown) {
            this.logger.warn(`Could not drop the records under symbolic link ${quotedName(linkRel)}: ${error}`);
            return 0;
        }
        if (count === 0) {
            return 0;
        }
        if (this.linkRecordsDropsTold < MAX_REMEMBERED_SKIPPED) {
            this.linkRecordsDropsTold += 1;
            this.logger.warn(
                `Dropped the records of ${count} ${count === 1 ? 'item' : 'items'} at or under symbolic link ${quotedName(linkRel)}, synced through it before symbolic links were skipped: nothing on this computer or in Proton Drive was changed, and what Proton Drive has there stays as it is`,
            );
        } else if (this.linkRecordsDropsTold === MAX_REMEMBERED_SKIPPED) {
            this.linkRecordsDropsTold += 1;
            this.logger.warn(
                'Dropped the records under more symbolic links, synced through them before symbolic links were skipped: nothing on this computer or in Proton Drive was changed',
            );
        }
        return count;
    }

    // Each symbolic link inside the local root at a recorded path or above one, found from the records, has its records
    // dropped (see dropRecordsAtLink, #578), and is noted as skipped. At each start, before anything reads the records:
    // a link removed or replaced while the daemon was stopped is found no more, and the watcher's first report of it, or
    // the first pass, would take what was behind it for deleted. Also before the first pass of an engine that wasn't
    // started (the CLI's). Each folder on the records' paths is listed once, by the types its listing gives (no look at
    // each file: a start with many records stays quick); one that can't be listed (missing, not a folder) holds no link.
    private dropRecordsAtLinks(): void {
        this.linksLookedAt = true;
        const root = this.localRoot();
        const linksIn = new Map<string, Set<string> | null>(); // the names of the links in each folder listed
        const linkNamesIn = (folderRel: string): Set<string> | null => {
            let names = linksIn.get(folderRel);
            if (names === undefined) {
                names = null;
                try {
                    const folder = localPathIn(root, folderRel);
                    names = new Set();
                    for (const entry of readdirSync(folder, { withFileTypes: true })) {
                        if (isSymlinkEntry(folder, entry)) {
                            names.add(entry.name);
                        }
                    }
                } catch {
                    names = null; // Missing, not a folder, or can't be read: nothing below it is looked at
                }
                linksIn.set(folderRel, names);
            }
            return names;
        };
        const links = new Set<string>();
        let paths: string[];
        try {
            paths = this.stateDb.getAllItemPaths();
        } catch (error: unknown) {
            this.logger.warn(`Could not look for symbolic links at the records' paths: ${error}`);
            return;
        }
        for (const relPath of paths) {
            let folder = '';
            for (const name of relPath.split('/')) {
                const names = linkNamesIn(folder);
                if (names === null) {
                    break;
                }
                const rel = folder ? `${folder}/${name}` : name;
                if (names.has(name)) {
                    links.add(rel);
                    break;
                }
                folder = rel;
            }
        }
        for (const link of links) {
            this.noteSkippedSymlink(link);
        }
    }

    private symlinkIn(relPath: string): string | null {
        return findSymlinkInPath(this.localRoot(), relPath);
    }

    // Records, remote index entries and Docs records whose path or name can't be one on this computer, as a sync before
    // #536 could leave them (a folder in Proton Drive named `..`, say): dropped, so nothing ever acts on them. Only rows go:
    // nothing on disk is looked at or touched for them, and nothing in Proton Drive. Whatever they stood for that is still
    // in Proton Drive under a good name is synced afresh. Run before anything reads the records at a start and each pass.
    private dropUnsafePaths(): void {
        let records: SyncedItemRecord[] = [];
        let conflicts: ConflictRecord[] = [];
        let entries: RemoteIndexEntry[] = [];
        let docs: DocRecord[] = [];
        try {
            this.stateDb.connection.transaction(() => {
                records = this.stateDb.dropUnsafeItems();
                conflicts = this.stateDb.dropUnsafeConflicts();
                entries = this.index.dropUnsafe();
                docs = this.docs.dropUnsafe();
            })();
        } catch (error: unknown) {
            this.logger.warn(`Could not drop the records of paths that can't be on this computer: ${error}`);
            return;
        }
        for (const record of records) {
            this.logger.warn(
                `Dropped the record of ${quotedName(record.localRelPath)} (${record.nodeUid}): that path can't be inside ${this.localRoot()}, so nothing is done with it`,
            );
        }
        for (const conflict of conflicts) {
            this.logger.warn(
                `Dropped the conflict for ${quotedName(conflict.localRelPath)} (${conflict.nodeUid}): that path can't be inside ${this.localRoot()}, so nothing is done with it`,
            );
        }
        for (const entry of entries) {
            this.logger.warn(`Dropped ${quotedName(entry.relPath)} (${entry.uid}) from what is known of Proton Drive: its name can't be one on this computer`);
        }
        for (const doc of docs) {
            this.logger.warn(`Dropped the Proton ${doc.kind === 'doc' ? 'Doc' : 'Sheet'} ${quotedName(doc.name)} (${doc.uid}): its name can't be one on this computer`);
        }
    }

    // The file Proton Drive has at a path, as far as this computer knows: the node of its edit baseline, or else of its
    // index entry, if it is still there. A network failure isn't an answer: it throws.
    private async cloudFileAt(relPath: string): Promise<NodeEntity | null> {
        const edit = this.stateDb.getEditBaseline(relPath);
        const entry = this.liveIndexEntry(relPath);
        const known = [
            edit && { uid: edit.nodeUid, parentUid: edit.parentUid },
            entry?.type === 'file' && !isProvisional(entry.uid) && { uid: entry.uid, parentUid: entry.parentUid },
        ];
        for (const node of known) {
            const there = node ? await this.nodeStillAt(node.uid, node.parentUid, relPath) : null;
            if (there) {
                return there;
            }
        }
        return null;
    }

    // A file node, if Proton Drive still has it at that path; null when it doesn't (gone or moved).
    private async nodeStillAt(uid: string, parentUid: string | null, relPath: string): Promise<NodeEntity | null> {
        let node: NodeEntity;
        try {
            node = await this.sdk.getNode(uid);
        } catch (error: unknown) {
            if (isTransient(error)) {
                throw error;
            }
            return null;
        }
        const there = !node.trashTime && node.type === NodeType.File && node.parentUid === parentUid;
        return there && syncableName(node) === path.posix.basename(relPath) ? node : null;
    }

    getStatus() {
        const filesMissing = this.filesMissing(); // first: it can end the hold
        const settings = this.stateDb.getSettings();
        const stats = this.stateDb.getSummaryStats();
        const loggedIn = this.auth.isLoggedIn();
        return {
            state: !loggedIn
                ? ('unauthenticated' as EngineState)
                : settings.paused
                  ? ('paused' as EngineState)
                  : this.syncingFolders.size > 0
                    ? ('syncing' as EngineState)
                    : this.state,
            currentAction: this.currentAction,
            loggedIn,
            syncDir: settings.syncDir,
            lastSyncAt: this.lastSyncAt,
            lastError: this.lastError,
            activeTransfers: Array.from(this.activeTransfers.values()),
            syncingFolders: Array.from(this.syncingFolders),
            stats,
            settings,
            filesMissing,
            accountMismatch: this.accountMismatch,
            diskFull: this.diskFull(),
            waitingForRoom: this.roomWaitedFor(),
            keepsChanging: this.keepChanging(),
        };
    }

    // The files that upload less often as they keep changing (#702), with the first one's path; null for none. One written
    // to as it uploaded only once isn't told of: its next upload is as soon as any other's
    private keepChanging(): { items: number; name: string } | null {
        const paths = [...this.changedAsUploaded].filter(([, times]) => times > 1).map(([relPath]) => relPath);
        return paths.length === 0 ? null : { items: paths.length, name: paths[0]! };
    }

    // The files whose download waits for room on this computer's disk, and what they need together; null for none
    private roomWaitedFor(): { items: number; bytes: number } | null {
        let bytes = 0;
        for (const waiting of this.waitingForRoom.values()) {
            bytes += waiting.bytes;
        }
        return this.waitingForRoom.size === 0 ? null : { items: this.waitingForRoom.size, bytes };
    }

    // Whether the status says this computer's disk is almost full (#299): for DISK_FULL_SHOWN_MS after the drive's last
    // refusal for room. It stops sooner only when both hold: DISK_FULL_KEPT_MS have passed since the last refusal (an app
    // that deletes what it wrote once refused gives the room back at once, and the notice must still be seen), and the
    // newest reading of the store's disk since then has the reserve free plus DISK_FULL_ROOM_BYTES, or plus the most a
    // refusal of these 10 minutes asked for if that is more (a big file grown at once, or an open, refused with more than
    // that free). With no reading, only the 10 minutes apply. Read from what is known, never waiting: while the 10
    // minutes run, each call starts a reading of the disk unless one is running, and a later call goes by it.
    private diskFull(): { refusedAt: number } | null {
        const refusedAt = this.lastRefusalAt;
        if (refusedAt === null) {
            return null;
        }
        const since = this.settleNow() - refusedAt;
        if (since >= DISK_FULL_SHOWN_MS) {
            return null;
        }
        this.readDiskFree();
        const free = this.diskFreeBytes;
        const room = LOCAL_RESERVE_BYTES + Math.max(DISK_FULL_ROOM_BYTES, this.mostRefusedBytes);
        return since >= DISK_FULL_KEPT_MS && free !== null && free >= room ? null : { refusedAt };
    }

    // The free bytes of the store's disk now (options.diskFree, diskFreeAt by default); rejects when they can't be read.
    private diskFreeNow(): Promise<number> {
        try {
            return (this.options.diskFree ?? diskFreeAt)(this.localRoot());
        } catch (error: unknown) {
            return Promise.reject(error);
        }
    }

    // Starts a reading of the free bytes of the store's disk (see diskFreeNow), not waited on, unless one started since
    // the last refusal is still running: a disk that doesn't answer never piles them up. It is kept unless it began
    // before the last refusal (see driveRefused); one that fails leaves no reading, which is no proof of room.
    private readDiskFree(): void {
        if (this.diskReadRunning !== null) {
            return;
        }
        const reading = ++this.diskReadsStarted;
        this.diskReadRunning = reading;
        const answered = (bytes: number | null) => {
            if (this.diskReadRunning === reading) {
                this.diskReadRunning = null;
            }
            if (reading > this.diskReadKept) {
                this.diskReadKept = reading;
                this.diskFreeBytes = bytes;
            }
        };
        this.diskFreeNow().then(answered, () => answered(null));
    }

    async start(options: { backgroundInitialReconcile?: boolean } = {}): Promise<void> {
        this.stopped = false;
        if (this.holding()) {
            return; // Started again once the files have moved
        }
        await this.tracked(() => this.startNow(options));
    }

    private async startNow(options: { backgroundInitialReconcile?: boolean }): Promise<void> {
        this.resumeIfPauseEnded();
        this.dropUnsafePaths(); // Before anything reads the records: whether the files are there, say (#536)
        this.dropRecordsAtLinks(); // Before the watcher starts, and before any pass (#578)
        const settings = this.stateDb.getSettings();
        // Made only on a fresh install (no records): a missing folder with records is the files missing (see filesGone)
        if (!this.filesGone(true)) {
            await mkdir(this.localRoot(), { recursive: true });
        }
        this.recoverLocalMove();
        await this.sweepHydrateStaging();
        this.reconcilePasses = 0;
        this.onlineOnlyCrawlDue = true;

        if (!this.auth.isLoggedIn()) {
            this.state = 'unauthenticated';
            return;
        }

        // The account checked afresh at every start, as one may follow a sign-in to another (#35): another account's
        // records are never acted on. Not told (offline), nothing acts until it is checked (see verifyAccount), and a
        // mismatch found before still holds. The watcher and cloud events start either way: what they do waits for the
        // check (verifyAccount), and they are live once the user chooses (startFreshForThisAccount)
        this.forgetAccount();
        const generation = this.accountGeneration;
        // Bounded: the daemon waits for this start before it serves the app and the drive, and a connection that hangs
        // reads as offline (the first pass, or a change, checks once the lookup answers)
        let timer: ReturnType<typeof setTimeout> | undefined;
        const root = await Promise.race([
            this.getRootFolder().catch(() => null),
            new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), START_ACCOUNT_CHECK_MS))),
        ]).finally(() => clearTimeout(timer));
        let mismatched = false;
        if (generation !== this.accountGeneration) {
            return; // Stopped meanwhile
        } else if (root !== null) {
            mismatched = !this.recordsAreOf(root.uid);
            this.accountVerified = !mismatched;
        } else if (this.stateDb.getMeta(ACCOUNT_MISMATCH) !== null) {
            this.accountMismatch = { message: ACCOUNT_MISMATCH_MESSAGE };
            mismatched = true;
        }

        if (!this.unsubscribeDriveEvents) {
            this.unsubscribeDriveEvents = this.eventsManager.addEventListener(async (context, event) => {
                if (context === 'drive') {
                    await this.handleRemoteDriveEvent(event);
                }
            });
        }

        await this.watcher.start();
        void this.eventsManager.startSubscriptions?.()?.catch((err) => {
            this.logger.warn(`Failed starting event subscriptions: ${err}`);
        });

        if (mismatched) {
            this.state = 'error';
            this.lastError = this.accountMismatch!.message;
        } else if (!settings.paused) {
            if (options.backgroundInitialReconcile) {
                void this.reconcileNow();
            } else {
                await this.reconcileNow();
            }
        } else {
            this.state = 'paused';
        }
    }

    async stop(): Promise<void> {
        this.stopped = true;
        this.stopKeeping('');
        this.forgetAccount(); // signed out, maybe to sign in to another account: looked up again (#35)
        this.watcher.stop();
        for (const settling of this.settlingFiles.values()) {
            settling.cancel(); // The pass at the next start looks at them again
        }
        this.settlingFiles.clear();
        if (this.pendingUploads.size > 0) {
            this.pendingUploads.clear();
            this.changedAsUploaded.clear();
            this.stateEvents.reset();
        }
        this.clearPauseTimer(); // Set again at the next start, from the stored time
        // A look already running isn't waited for here: holdForMove waits for it (see idleForMove), as long as it
        // allows, and a caller about to close the database waits with waitForRunningLooks
        if (this.unsubscribeDriveEvents) {
            this.unsubscribeDriveEvents();
            this.unsubscribeDriveEvents = null;
        }
        this.state = 'idle';
    }

    // Stops the engine for a move of the files between the sync folder and the backing store, and waits until nothing
    // that touches them runs any more: a sync pass, a replay, a drive change or download, an availability change, a
    // local or cloud change being handled. Until releaseHold(), nothing new starts (start() does nothing, a pass or a
    // replay asked for doesn't run, a drive change or availability change is refused with BUSY_MOVING). Waiting longer
    // than timeoutMs gives up, throwing, with the hold released (the caller starts the engine again).
    async holdForMove(opts: { timeoutMs?: number } = {}): Promise<void> {
        this.held = true;
        const deadline = Date.now() + (opts.timeoutMs ?? Number.POSITIVE_INFINITY);
        for (;;) {
            await this.stop();
            const chainSettled = await settlesWithin(this.availabilityRun, Math.max(0, Math.min(deadline - Date.now(), 200)));
            if (chainSettled && this.idleForMove()) {
                await this.stop(); // A start that finished meanwhile started the watcher
                return;
            }
            if (Date.now() >= deadline) {
                this.held = false;
                throw new Error('Proton Drive is still busy syncing; try again in a moment');
            }
            await sleep(20);
        }
    }

    releaseHold(): void {
        this.held = false;
    }

    // Held for a move (holdForMove), or the files are moving now or a move was cut short (meta layoutMoving or
    // syncDirMoving): an engine that was never held, such as the CLI's own while the daemon is stopped, finds them half
    // moved, and the half not moved yet would read as deleted here. The daemon finishes such a move with its engine held
    // and starts it once the marker is gone. Said once per marker found.
    private holding(): boolean {
        if (this.held) {
            return true;
        }
        const unavailable = storageProblem(this.stateDb);
        if (unavailable) {
            this.state = 'error';
            this.lastError = unavailable;
            return true;
        }
        const marker = [LAYOUT_MOVING, SYNC_DIR_MOVING, BACKING_DIR_MOVING].find((key) => this.stateDb.getMeta(key) !== null) ?? null;
        if (marker !== null && marker !== this.markerSeen) {
            this.logger.warn(`Proton Drive is moving files (${marker} is set): not syncing until the Proton Drive app finishes the move`);
        }
        this.markerSeen = marker;
        return marker !== null;
    }

    // #45 / S39 / #46: records exist, but not one of their files is in the local root: the folder is missing (deleted,
    // moved away, a disk not mounted), or not one recorded top-level item is in it (an emptied store). That is never taken
    // for the user deleting everything. The engine holds: nothing that reads the folder runs (no sync pass, no local
    // change handling at all, so a file saved meanwhile waits rather than being uploaded and recorded; no cloud change
    // handling), nothing is made in it, and the status says what is missing. The hold is on the recorded top-level items
    // missing when it began (filesHold.names), so nothing new in the folder can end it. It ends when every one of them is
    // back (one whose records went meanwhile, deleted through the drive, no longer counts), when the local root changes,
    // or when the user confirms they were deleted on purpose (confirmFilesMissingDeleted). A top-level folder back is not
    // all of it back (a restore by copy makes the folder first): until a pass has looked at what is missing after a hold,
    // nothing missing is taken for a delete (see heldBack), and whatever recorded item is still missing then, at any
    // depth, is held again (see lookAfterHold). A partial loss with no hold before it (some recorded top-level item still
    // there) is the user deleting those items, as ever. The hold is saved (meta FILES_HOLD), so it outlives a restart.
    // Looked at each time, afresh with `fresh` (a sync pass), else at most once a second (see stillMissing); said once.
    private filesGone(fresh = false): boolean {
        if (this.backupFolderGone()) {
            return true;
        }
        if (storageProblem(this.stateDb)) return true;
        const root = this.localRoot();
        this.resumeSavedHold(root);
        if (this.filesHold !== null && this.filesHold.root !== root) {
            this.endFilesHold();
        }
        if (this.filesHold !== null) {
            const missing = this.stillMissing(fresh);
            if (missing.names.length > 0) {
                this.noteFilesGone(root, missing);
                return true;
            }
            this.endFilesHold();
            return false;
        }
        const names = this.stateDb.recordedTopLevelNames();
        if (names.length === 0 || (isFolderAt(root) && names.some((name) => itemIn(root, name)))) {
            return false;
        }
        const confirmed = this.missingConfirmed;
        if (confirmed?.root === root && names.every((name) => confirmed.names.has(name))) {
            return false; // the user said these were deleted on purpose: the pass takes them for deletes
        }
        this.filesGoneSaid = null; // A new loss: said again, even before the look after the last hold
        this.holdFiles(root, names);
        return true;
    }

    // Whether a backed-up folder's local folder can't be synced now (see BackupRoot): said once. Once it can again, what of
    // it is still missing is held for the user (meta FILES_HOLD, see lookAfterHold), never taken for deleted.
    private backupFolderGone(): boolean {
        const problem = this.options.backup?.localProblem() ?? null;
        const before = this.localRootProblem;
        this.localRootProblem = problem;
        if (problem !== null) {
            if (this.stateDb.getMeta(FILES_HOLD) === null && this.stateDb.recordedTopLevelNames().length > 0) {
                this.stateDb.setMeta(FILES_HOLD, JSON.stringify({ root: this.localRoot(), names: [] }));
            }
            this.holdBackup(problem, before !== problem);
            return true;
        }
        if (before !== null) {
            this.endBackupHold(before);
            this.watchAfresh(); // A folder that went away leaves its watchers quiet
        }
        return false;
    }

    private holdBackup(message: string, say: boolean): void {
        this.state = 'error';
        this.lastError = message;
        this.currentAction = null;
        if (!say) {
            return;
        }
        this.logger.warn(message);
        this.stateDb.logActivity({ action: 'error', localRelPath: '/', details: message });
        sendDesktopNotification({
            title: 'Proton Drive: a backed-up folder is waiting',
            body: message,
            urgency: 'critical',
            enabled: this.stateDb.getSettings().notificationsEnabled,
        });
    }

    private endBackupHold(message: string): void {
        if (this.lastError === message) {
            this.lastError = null;
            if (this.state === 'error') {
                this.state = 'idle';
            }
        }
    }

    private holdFiles(root: string, names: string[]): void {
        this.filesHold = { root, names };
        this.stateDb.setMeta(FILES_HOLD, JSON.stringify(this.filesHold));
        this.noteFilesGone(root, this.stillMissing(true));
    }

    // A hold saved by an earlier run (the daemon restarted, or the CLI's own engine runs while the daemon is stopped) is
    // taken up again, once, if it is on the same folder (filesGone then ends it if nothing is missing any more). One on
    // another folder isn't, but the pass after it still looks at what is missing (see lookAfterHold). Callers check
    // holding() first: while the files move, the folder is half moved.
    private resumeSavedHold(root: string): void {
        if (this.filesHoldResumed) {
            return;
        }
        this.filesHoldResumed = true;
        const saved = parseFilesHold(this.stateDb.getMeta(FILES_HOLD));
        // One that names nothing (see folderReplaced) is for the pass to look into (see lookAfterHold)
        if (this.filesHold === null && saved?.root === root && saved.names.length > 0) {
            this.filesHold = saved;
        }
    }

    // The hold's items still missing and still recorded, how many records are at and under them, and whether every
    // recorded item is missing (not one recorded top-level item is there). What asks often (the status, local changes,
    // the drive) takes what was found less than a second ago (filesMissingCacheMs); `fresh` looks again.
    private stillMissing(fresh = false): MissingItems {
        const hold = this.filesHold;
        if (hold === null) {
            return { names: [], items: 0, whole: false };
        }
        const cached = this.missingKnown;
        if (!fresh && cached?.hold === hold && Date.now() - cached.at < (this.options.filesMissingCacheMs ?? FILES_MISSING_CACHE_MS)) {
            return cached.missing;
        }
        const rootThere = isFolderAt(hold.root); // looked at once, not for every item
        const names: string[] = [];
        let items = 0;
        for (const name of hold.names) {
            const recorded = rootThere && itemIn(hold.root, name) ? 0 : this.stateDb.countItemsUnder(name);
            if (recorded > 0) {
                names.push(name);
                items += recorded;
            }
        }
        // All of them when not one recorded top-level item is there (those just found missing aren't looked at again)
        const known = new Set(names);
        const whole =
            !rootThere || !this.stateDb.recordedTopLevelNames().some((name) => !known.has(name) && itemIn(hold.root, name));
        const missing: MissingItems = { names, items, whole };
        this.missingKnown = { hold, at: Date.now(), missing };
        return missing;
    }

    // Whether the engine keeps the files in the backing store (the virtual layout), not in the sync folder
    private inBackingStore(): boolean {
        return readDriveLayout(this.stateDb) === 'virtual' && Boolean(this.options.backingDir);
    }

    // The status's root, which a confirmation names: the sync folder, in the virtual layout too
    private shownRoot(): string {
        return this.stateDb.getSettings().syncDir;
    }

    // Where the messages say the files are missing from, in the user's terms (see missingPlace)
    private shownPlace(): string {
        return missingPlace(this.stateDb.getSettings().syncDir, this.inBackingStore());
    }

    private noteFilesGone(root: string, missing: MissingItems): void {
        const message = filesMissingMessage(this.shownPlace(), missing);
        this.state = 'error';
        this.lastError = message;
        this.filesGoneError = message;
        this.currentAction = null;
        if (this.filesGoneSaid === root) {
            return;
        }
        this.filesGoneSaid = root;
        this.logger.warn(this.inBackingStore() ? `${message} (the virtual drive keeps them in ${root})` : message);
        this.stateDb.logActivity({ action: 'error', localRelPath: '/', details: message });
        sendDesktopNotification({
            title: 'Proton Drive: files missing',
            body: message,
            urgency: 'critical',
            enabled: this.stateDb.getSettings().notificationsEnabled,
        });
    }

    // Ends the hold, but not the look at what is missing after it (meta FILES_HOLD stays until a pass has looked)
    private endFilesHold(): void {
        const hold = this.filesHold;
        this.filesHold = null;
        this.missingKnown = null;
        if (hold === null) {
            return;
        }
        if (this.lastError !== null && this.lastError === this.filesGoneError) {
            this.lastError = null;
            if (this.state === 'error') {
                this.state = 'idle';
            }
        }
        this.filesGoneError = null;
        this.logger.info(`Proton Drive's files are back in ${hold.root}, or no longer waited for`);
        this.watchAfresh(); // A folder that went away leaves its watchers quiet
    }

    private watchAfresh(): void {
        if (this.unsubscribeDriveEvents) {
            this.watcher.stop();
            void this.watcher.start().catch(() => {});
        }
    }

    // Whether a recorded item missing here is left alone rather than taken for a delete, by a sync pass or by local
    // change handling: after a hold, until a pass has looked at what is missing (meta FILES_HOLD set, see lookAfterHold),
    // all but what the user confirmed are
    private heldBack(relPath: string): boolean {
        if (this.stateDb.getMeta(FILES_HOLD) === null) {
            return false;
        }
        const confirmed = this.missingConfirmed;
        return !(confirmed?.root === this.localRoot() && [...confirmed.names].some((name) => isWithin(relPath, name)));
    }

    // At the end of every sync pass after a hold (#46) until one has looked: whatever recorded item is still missing is
    // held again (the topmost of them, at any depth), for the user to bring back or confirm as deleted, and the user is
    // told, as for the first hold; with nothing missing, the hold is over. A restore by copy that has made a folder but not
    // yet copied all of it is held again on what it has yet to copy, however many passes that takes.
    private lookAfterHold(confirmation: { root: string; names: Set<string> } | null): void {
        if (this.filesHold !== null || this.stateDb.getMeta(FILES_HOLD) === null) {
            return; // No hold to look after, or held again meanwhile
        }
        if (this.missingConfirmed !== null && this.missingConfirmed !== confirmation) {
            return; // Confirmed as deleted while this pass ran: the next one takes them for deletes, then looks
        }
        const root = this.localRoot();
        const confirmed = confirmation?.root === root ? [...confirmation.names] : [];
        // What the user confirmed as deleted isn't held again, even if its trash failed: the next pass tries again
        const names = this.missingRecordedItems().filter((rel) => !confirmed.some((name) => isWithin(rel, name)));
        if (names.length === 0) {
            this.stateDb.deleteMeta(FILES_HOLD);
            this.filesGoneSaid = null;
            return;
        }
        const details = `${listNames(names)} ${names.length === 1 ? 'is' : 'are'} still missing from ${this.shownPlace()} after the files came back. Nothing was deleted in Proton Drive; Proton Drive waits for them.`;
        this.logger.warn(details);
        this.stateDb.logActivity({ action: 'error', localRelPath: '/', details });
        sendDesktopNotification({
            title: 'Proton Drive: files still missing',
            body: details,
            urgency: 'critical',
            enabled: this.stateDb.getSettings().notificationsEnabled,
        });
        this.filesGoneSaid = root; // Told above: not as everything missing again
        this.holdFiles(root, names);
    }

    // The topmost recorded items missing from the local root, leaving out those a pass leaves alone: ignored, hidden, or
    // with a rename, move or delete through the drive on its way to Proton Drive
    private missingRecordedItems(): string[] {
        const root = this.localRoot();
        const rootThere = isFolderAt(root); // looked at once, not for every record
        const ignorePatterns = this.stateDb.getSettings().ignorePatterns;
        const { uids, paths } = this.journal.guard();
        const missing = new Set<string>();
        const underMissing = (rel: string) => {
            for (let p = parentOf(rel); p !== ''; p = parentOf(p)) {
                if (missing.has(p)) {
                    return true;
                }
            }
            return false;
        };
        for (const item of this.stateDb.getAllItems()) {
            const rel = item.localRelPath; // parents come before what is in them
            if (
                underMissing(rel) ||
                (rootThere && itemIn(root, rel)) ||
                matchesIgnorePatterns(rel, ignorePatterns) ||
                this.policy.hiddenBy(rel)?.hide === 'hidden' ||
                uids.has(item.nodeUid) ||
                paths.some((p) => isWithin(rel, p))
            ) {
                continue;
            }
            missing.add(rel);
        }
        return [...missing];
    }

    // What is missing while the files are held as missing (see filesGone), for the status: the sync folder (the root a
    // confirmation names), the recorded items still missing, how many records are at and under them, and what the
    // status says about it (lastError). None while the files move between the sync folder and the backing store: the
    // folder is half moved, and is looked at once they have.
    filesMissing(fresh = false): FilesMissingStatus | null {
        // With a backed-up folder's disk gone, what was missing from it before can't be told: that is said instead
        if (this.holding() || this.backupFolderGone()) {
            return null;
        }
        this.resumeSavedHold(this.localRoot());
        if (this.filesHold === null || !this.filesGone(fresh)) {
            return null;
        }
        const missing = this.stillMissing();
        return {
            root: this.shownRoot(),
            names: missing.names,
            items: missing.items,
            message: filesMissingMessage(this.shownPlace(), missing),
        };
    }

    // The user says the missing files were deleted on purpose (the GUI's "Delete them from Proton Drive too", POST
    // /sync/files-missing {action: 'delete-in-cloud', root, names}): the hold ends, and the next sync pass takes those
    // items for deletes, moving them to the Proton Drive trash: through the tree, or by their recorded nodes where the
    // pass can't reach them (see trashConfirmedOutOfReach). That pass uses the confirmation up: anything else missing
    // after it is held again. `expected` is what the user was shown (filesMissing's root and names): it must still be
    // exactly what is missing, in any order, or the confirmation is refused, as what would be deleted is no longer what
    // the user agreed to. Answers what was confirmed. Throws FilesMissingRefused (409) when nothing is held, for a
    // mismatch, or while the files move between the sync folder and the backing store; DriveOpError (EIO) while the
    // account signed in to can't be checked to be the records' (offline), or is another's (#35).
    async confirmFilesMissingDeleted(expected: { root: string; names: string[] }): Promise<FilesMissingStatus> {
        await this.refuseUntilAccountChecked(); // about the records of the account they are of (#35)
        const { root, missing } = this.shownMissing(expected, 'nothing was deleted');
        this.missingConfirmed = { root, names: new Set(missing.names) };
        this.endFilesHold();
        const details = `The ${missing.items} item(s) missing from ${this.shownPlace()} (${listNames(missing.names)}) were deleted on purpose: they go to the Proton Drive trash`;
        this.logger.warn(details);
        this.stateDb.logActivity({ action: 'sync', localRelPath: '/', details });
        void this.reconcileNow();
        return missing;
    }

    // The user keeps the missing items in Proton Drive, online-only (the GUI's "Keep them online-only", POST
    // /sync/files-missing {action: 'keep-online-only', root, names}; #50): nothing is deleted, on this computer or in
    // Proton Drive. Their records go (records before files: there are no files), so nothing of them reads as deleted
    // later; and what of them was kept on this device stops being kept (an explicit unpin, as Free up space gives), so
    // nothing comes down again. They show as online-only, in the drive and in My files, and the hold ends. `expected` is
    // checked as for confirmFilesMissingDeleted. Answers what was kept. Throws FilesMissingRefused (409) when nothing is
    // held, for a mismatch, or while the files move between the sync folder and the backing store; DriveOpError (EIO)
    // while the account can't be checked to be the records', or is another's (#35).
    async keepFilesMissingOnlineOnly(expected: { root: string; names: string[] }): Promise<FilesMissingStatus> {
        await this.refuseUntilAccountChecked(); // about the records of the account they are of (#35)
        const { missing } = this.shownMissing(expected, 'nothing was changed');
        this.stateDb.connection.transaction(() => {
            for (const name of missing.names) {
                if (this.policy.isPinned(name) || this.policy.hasPinnedBelow(name)) {
                    const uid = this.stateDb.getItemByPath(name)?.nodeUid ?? this.index.getByPath(name)?.uid;
                    if (uid && !isProvisional(uid)) {
                        this.policy.setPin(uid, 'unpinned', true);
                    } else {
                        // Not in the listing kept here (nor recorded itself): each recorded item under it, by its own uid
                        for (const item of this.stateDb.getItemsUnder(name)) {
                            this.policy.setPin(item.nodeUid, 'unpinned', true);
                        }
                    }
                }
                this.stateDb.removeItemByPath(name);
            }
        })();
        this.endFilesHold();
        const details = `The ${missing.items} item(s) missing from ${this.shownPlace()} (${listNames(missing.names)}) stay in Proton Drive, online-only: nothing was deleted`;
        this.logger.info(details);
        this.stateDb.logActivity({ action: 'sync', localRelPath: '/', details });
        void this.reconcileNow();
        return missing;
    }

    // For a backed-up folder, which never has online-only files (#514): what is missing is downloaded again. Its records go
    // (records before files), the folder stays kept on this device, so the next pass takes it for new in Proton Drive.
    // `expected` is checked, and what it throws is, as for confirmFilesMissingDeleted.
    async downloadFilesMissing(expected: { root: string; names: string[] }): Promise<FilesMissingStatus> {
        await this.refuseUntilAccountChecked();
        const { missing } = this.shownMissing(expected, 'nothing was changed');
        this.stateDb.connection.transaction(() => {
            for (const name of missing.names) {
                this.stateDb.getItemsUnder(name).forEach((item) => this.keepWhole(item.nodeUid)); // Not one deleted here: it has no record
                this.stateDb.removeItemByPath(name);
            }
        })();
        this.endFilesHold();
        const details = `The ${missing.items} item(s) missing from ${this.shownPlace()} (${listNames(missing.names)}) are downloaded again: nothing was deleted`;
        this.logger.info(details);
        this.stateDb.logActivity({ action: 'sync', localRelPath: '/', details });
        void this.reconcileNow();
        return missing;
    }

    // The disk that held the drive's store is given up (#685), with the engine held: the records of what was on it go,
    // before anything looks for the files in the next store, so nothing of them reads as deleted. They stay in Proton
    // Drive, online-only, and what is kept on this device comes down again.
    forgetLocalFiles(): void {
        this.stateDb.connection.transaction(() => {
            for (const name of this.stateDb.recordedTopLevelNames()) {
                this.stateDb.removeItemByPath(name);
            }
        })();
        this.endFilesHold();
        this.stateDb.deleteMeta(FILES_HOLD);
    }

    // A folder deleted from a backed-up one that stays in Proton Drive for what never was here (a Doc, say) is marked as
    // not kept here (see trashForDeletedLocal). One that is here again loses the mark, so that it is synced whole.
    private keepWhole(uid: string): void {
        if (this.options.backup && this.policy.isMarkedUnpinned(uid)) {
            this.policy.setPin(uid, null, false);
        }
    }

    // What is missing now, checked against what the user was shown (`expected`, filesMissing's root and names) before
    // acting on it: the folder held, and the hold's names, in any order. Throws FilesMissingRefused (409) when nothing is
    // held, for a mismatch (saying `nothingDone`), or while the files move between the sync folder and the backing store.
    private shownMissing(expected: { root: string; names: string[] }, nothingDone: string): { root: string; missing: FilesMissingStatus } {
        if (this.holding()) {
            throw new FilesMissingRefused(BUSY_MOVING);
        }
        if (this.backupFolderGone()) {
            throw new FilesMissingRefused(`${this.localRootProblem}`);
        }
        this.resumeSavedHold(this.localRoot());
        const hold = this.filesGone(true) ? this.filesHold : null;
        const missing = hold === null ? null : this.filesMissing();
        if (hold === null || missing === null || missing.names.length === 0) {
            throw new FilesMissingRefused(`Nothing is missing from ${this.shownPlace()}`);
        }
        const sorted = (names: readonly string[]) => JSON.stringify([...names].sort());
        if (expected.root !== missing.root || sorted(expected.names) !== sorted(missing.names)) {
            throw new FilesMissingRefused(
                `What is missing from ${this.shownPlace()} has changed (now ${listNames(missing.names)}): ${nothingDone}; look again`,
            );
        }
        return { root: hold.root, missing };
    }

    // What would make something in the local root is refused while the files are missing from it
    private refuseWhileFilesGone(): void {
        if (this.filesGone()) {
            throw new DriveOpError('EIO', this.filesGoneError ?? filesMissingMessage(this.shownPlace()));
        }
    }

    private idleForMove(): boolean {
        return (
            this.inFlight === 0 &&
            !this.reconcileRunning &&
            this.replayRun === null &&
            this.localQueue.size === 0 &&
            this.hydrations.size === 0 &&
            this.keeping.size === 0 &&
            this.runningLooks.size === 0
        );
    }

    // Work that touches the files, counted for holdForMove
    private async tracked<T>(work: () => Promise<T>): Promise<T> {
        this.inFlight += 1;
        try {
            return await work();
        } finally {
            this.inFlight -= 1;
        }
    }

    // Pauses (until resumed, or with until, until then: the engine resumes by itself at that time) or resumes. The time
    // is stored with the settings (pausedUntil), so that a start after a restart resumes or sets the timer again
    // (resumeIfPauseEnded). Any earlier timer is cancelled.
    async setPaused(paused: boolean, until: number | null = null): Promise<void> {
        this.clearPauseTimer();
        const pausedUntil = paused ? until : null;
        this.stateDb.updateSettings({ paused, pausedUntil });
        if (paused) {
            this.state = 'paused';
            this.stateDb.logActivity({
                action: 'sync',
                localRelPath: '/',
                details: pausedUntil === null ? 'Synchronization paused by user' : `Synchronization paused until ${new Date(pausedUntil).toISOString()}`,
            });
            if (pausedUntil !== null) {
                this.schedulePauseEnd(pausedUntil);
            }
        } else {
            this.state = 'idle';
            this.stateDb.logActivity({
                action: 'sync',
                localRelPath: '/',
                details: 'Synchronization resumed by user',
            });
            await this.reconcileNow();
        }
    }

    private pauseNow(): number {
        return this.options.pauseClock?.now?.() ?? Date.now();
    }

    private clearPauseTimer(): void {
        this.cancelPauseTimer?.();
        this.cancelPauseTimer = null;
    }

    // Sets the timer that ends a pause at until (replacing any earlier one)
    private schedulePauseEnd(until: number): void {
        this.clearPauseTimer();
        const schedule =
            this.options.pauseClock?.schedule ??
            ((run: () => Promise<void>, delayMs: number) => {
                const timer = setTimeout(() => void run(), delayMs);
                timer.unref?.(); // Never what keeps a one-off run (the CLI's sync) going
                return () => clearTimeout(timer);
            });
        let cancelled = false;
        const cancel = schedule(async () => {
            if (cancelled) {
                return;
            }
            this.cancelPauseTimer = null;
            if (this.resumeIfPauseEnded()) {
                await this.reconcileNow();
            }
        }, Math.max(0, until - this.pauseNow()));
        this.cancelPauseTimer = () => {
            cancelled = true;
            cancel();
        };
    }

    // For the daemon's periodic check: a timer doesn't count time the machine spent asleep (nor a clock set forward), so a
    // timed pause whose time has come is also ended here, and syncing picks up again (true). Nothing else changes.
    async endPauseIfDue(): Promise<boolean> {
        if (!this.resumeIfPauseEnded()) {
            return false;
        }
        await this.reconcileNow();
        return true;
    }

    // A timed pause whose time has come is ended (true); one still to come gets its timer, if it has none. Only the
    // stored pause counts: a timer from a pause since changed or resumed finds nothing to end.
    private resumeIfPauseEnded(): boolean {
        if (this.options.backup) {
            return false; // The pause is the app's: My files' engine ends it, and tells (onPauseEnded)
        }
        const { paused, pausedUntil } = this.stateDb.getSettings();
        if (!paused || pausedUntil === null) {
            return false;
        }
        if (pausedUntil > this.pauseNow()) {
            if (this.cancelPauseTimer === null) {
                this.schedulePauseEnd(pausedUntil);
            }
            return false;
        }
        this.clearPauseTimer();
        this.stateDb.updateSettings({ paused: false, pausedUntil: null });
        if (this.state === 'paused') {
            this.state = 'idle';
        }
        this.stateDb.logActivity({
            action: 'sync',
            localRelPath: '/',
            details: 'Synchronization resumed (pause ended)',
        });
        this.onPauseEnded?.();
        return true;
    }

    async relocateSyncFolder(oldSyncDir: string, newSyncDirRaw: string): Promise<string> {
        const home = os.homedir();
        const resolvedNew = resolveSyncDirInput(newSyncDirRaw);
        const resolvedOld = path.resolve(oldSyncDir);

        if (resolvedNew === '/' || resolvedNew === home) {
            throw new Error('Cannot use root (/) or home (~) directory directly as the Proton Drive sync folder.');
        }

        if (resolvedNew === resolvedOld) {
            return resolvedNew;
        }

        // The files are in the backing store, not the sync folder: only the setting changes (the mount moves with it)
        if (readDriveLayout(this.stateDb) === 'virtual') {
            this.stateDb.updateSettings({ syncDir: resolvedNew });
            return resolvedNew;
        }
        if (pathsOverlap(resolvedNew, resolvedOld)) {
            throw new Error(`${resolvedNew} and ${resolvedOld} are inside one another; choose a folder outside the current Proton Drive folder`);
        }

        // Nothing may look at the files while they move: a half-moved folder reads as files deleted here. A move that
        // can't finish stays marked, with the engine held, for the next start to finish (see finishRelocation).
        try {
            await this.holdForMove({ timeoutMs: RELOCATE_HOLD_TIMEOUT_MS });
            this.recoverLocalMove();
            await relocateFiles({
                stateDb: this.stateDb,
                from: resolvedOld,
                to: resolvedNew,
                logger: this.logger,
                seams: this.options.moveSeams,
            });
        } catch (error: unknown) {
            if (this.stateDb.getMeta(SYNC_DIR_MOVING) === null) {
                this.releaseHold(); // Nothing moved
                await this.start({ backgroundInitialReconcile: true });
            }
            throw error;
        }
        this.releaseHold();
        this.stateDb.logActivity({
            action: 'sync',
            localRelPath: '/',
            details: `Relocated local sync folder from ${resolvedOld} to ${resolvedNew}`,
        });
        await this.start({ backgroundInitialReconcile: true });
        return resolvedNew;
    }

    // Whether a local file is exactly what Proton Drive holds, so removing its local copy loses nothing.
    private async isUnchangedSyncedCopy(
        relPath: string,
        fullPath: string,
        st: { size: number; mtimeMs: number; ctimeMs?: number },
    ): Promise<boolean> {
        const record = this.stateDb.getItemByPath(relPath);
        // What Proton Drive held when the record was made: the SHA1 it claims, or for a node that claims none, the SHA1
        // of what came down from it (a record with no SHA1 for the cloud side is only made by a download)
        const held = record?.remoteSha1 ?? record?.localSha1;
        if (!record || record.type !== 'file' || record.syncStatus !== 'synced' || !held) {
            return false;
        }
        // Size and mtime say unchanged only if nothing wrote to it since the record: the ctime, which the system sets on
        // every write, says so; an edit that keeps the size and puts the old mtime back (a container, cp -p) is hashed (#105)
        if (
            st.size === record.size &&
            Math.abs(st.mtimeMs - record.localMtimeMs) < 10 &&
            notWrittenSince(st, record) &&
            record.localSha1 === held
        ) {
            return true;
        }
        return (await computeLocalFileSha1(fullPath).catch(() => null)) === held;
    }

    markFoldersSyncing(folderNames: string[]): void {
        for (const name of folderNames) {
            const trimmed = name.trim().replace(/^\/+|\/+$/g, '');
            if (trimmed) {
                this.syncingFolders.add(trimmed);
            }
        }
        if (this.syncingFolders.size > 0 && this.auth.isLoggedIn() && !this.stateDb.getSettings().paused) {
            this.state = 'syncing';
        }
    }

    async reconcileNow(): Promise<void> {
        if (this.holding()) {
            return; // The pass after the move, at start(), looks at everything
        }
        if (!this.auth.isLoggedIn()) {
            this.state = 'unauthenticated';
            return;
        }
        const settings = this.stateDb.getSettings();
        if (settings.paused) {
            this.state = 'paused';
            return;
        }
        if (this.reconcileRunning) {
            this.reconcileQueued = true;
            return;
        }
        this.dropUnsafePaths(); // Before the pass reads the records (#536)
        if (!this.linksLookedAt) {
            this.dropRecordsAtLinks(); // An engine that wasn't started (the CLI's) looks before its first pass (#578)
        }
        if (this.filesGone(true)) {
            return; // Looked at again at the next pass
        }
        // This pass takes the items the user confirmed as deleted for deletes, and uses the confirmation up (unless an
        // item it touches failed: then the next pass does)
        const confirmation = this.missingConfirmed;
        let keepConfirmation = false;

        this.reconcileRunning = true;
        this.enterSkippedNamesBatch();
        this.state = 'syncing';
        this.currentAction = 'Starting sync...';
        this.lastError = null;
        this.reconcilePasses += 1;
        // Taken now, so a crawl asked for while this pass runs is left to the next one
        const crawl = this.onlineOnlyCrawlDue || this.reconcilePasses % ONLINE_ONLY_CRAWL_EVERY === 0;
        this.onlineOnlyCrawlDue = false;

        try {
            this.recoverLocalMove();
            if (!this.options.backup) {
                await mkdir(this.localRoot(), { recursive: true }); // A backed-up folder is the user's: never made anew
            }
            if (this.watcher.missesSome()) {
                await this.watcher.watchMissing(); // First: the pass then looks at what changed in them unseen (#766)
            }
            this.folderReplaced(); // Since the last pass: what is missing from it is held back in this one
            this.passRoot = { root: this.localRoot(), id: folderIdentity(this.localRoot()) };
            this.stateDb.setMeta(PASS_ROOT, JSON.stringify(this.passRoot));
            const generation = this.accountGeneration;
            const root = await this.getRootFolder({ afresh: true });
            if (generation !== this.accountGeneration) {
                // Stopped or started again meanwhile, maybe signed in to another account: this root checks nothing (#35)
                this.currentAction = null;
                return;
            }
            // Signed in to another account than the records are of: nothing of them is acted on (#35). The root the pass
            // works with is the one checked; one that can't be had (offline) fails the pass, as before, and checks nothing
            if (!this.recordsAreOf(root.uid)) {
                this.state = 'error';
                this.lastError = this.accountMismatch!.message;
                this.currentAction = null;
                return;
            }
            this.accountVerified = true;
            this.ownScopeId = root.treeEventScopeId;
            await this.eventsManager.subscribeDriveScope(root.treeEventScopeId);
            this.index.setRoot(root.uid);
            if (this.stateDb.getMeta(PIN_ROOT_ON_FIRST_SYNC) === '1') {
                // A fresh install syncs everything, as before
                this.stateDb.connection.transaction(() => {
                    this.policy.setPin(root.uid, 'pinned', false);
                    this.stateDb.deleteMeta(PIN_ROOT_ON_FIRST_SYNC);
                })();
            }
            await this.inAvailabilityRun(async () => {
                this.dropStaleEditBaselines();
                this.dropStaleCutShort();
                this.dropStaleNameHolds();
            });
            // Changes made through the drive reach Proton Drive before the pass looks at it
            await this.runReplay();

            // Sync folder-by-folder incrementally so files & folders appear in ~/ProtonDrive
            // and in the GUI dashboard immediately instead of waiting for a full tree scan.
            const remoteMap = new Map<string, NodeEntity>();
            const onlineOnly: OnlineOnlyFolder[] = [];
            const failed: SyncFailure[] = [];
            // Its walk fetches listings ahead: drive changes wait for it to be over (see replayRemoteOps), so none reaches
            // Proton Drive while a listing fetched ahead is held
            await this.observingLocal((since) =>
                this.reconcileDirectoryIncremental(root, '', remoteMap, this.stateDb.getSettings(), since, onlineOnly, failed, {
                    fetchAhead: true,
                }),
            );
            if (this.cloudRootGone !== null) {
                throw new BackupRootGone(this.cloudRootGone); // Gone meanwhile, which cut the walk short
            }
            // The user's confirmed deletes wait for a pass that got through everything they touch
            const confirmedTouchFailed =
                confirmation !== null &&
                failed.some((f) => [...confirmation.names].some((name) => isWithin(f.relPath, name) || isWithin(name, f.relPath)));
            if (confirmation !== null && !confirmedTouchFailed) {
                await this.trashConfirmedOutOfReach(confirmation);
            } else if (confirmedTouchFailed) {
                keepConfirmation = true;
            }
            // Hides that were waiting for uploads finish once those are done: not after a walk cut short as the folder went
            // away, which uploaded nothing of it (#714)
            if (!this.folderReplaced() && this.stateDb.getMeta(FILES_HOLD) === null) {
                await this.completePendingHides();
            }
            // Last, so nothing on this computer waits behind it; drive changes made meanwhile go between its listings
            if (crawl) {
                await this.crawlOnlineOnly(onlineOnly, true);
            }

            this.lastSyncAt = Date.now();
            this.loggedFailures.delete('/');
            for (const [relPath, waiting] of this.waitingForRoom) {
                if (waiting.pass !== this.reconcilePasses) {
                    this.forgetWaitingForRoom(relPath); // This pass had nothing to download there
                }
            }
            if (failed.length > 0) {
                // Everything else synced; these are tried again at the next pass
                const first = failed[0]!;
                this.lastError =
                    failed.length === 1
                        ? `Could not sync ${first.relPath}: ${first.message}`
                        : `Could not sync ${failed.length} items (${first.relPath}: ${first.message}, and others)`;
                this.currentAction = null;
                this.state = 'error';
            } else if (this.syncingFolders.size === 0) {
                this.currentAction = null;
                this.state = this.stateDb.getSettings().paused ? 'paused' : 'idle';
            }
        } catch (error: unknown) {
            if (crawl) {
                this.onlineOnlyCrawlDue = true; // The next pass crawls instead
            }
            if (error instanceof BackupRootGone) {
                this.holdBackup(error.message, false); // Said already (see getRootFolder)
                return;
            }
            const offline = cantReach(error);
            const msg = offline ? UNREACHABLE : error instanceof Error ? error.message : String(error);
            // A mismatch known is what the user needs to hear of, not that the pass couldn't reach Proton Drive (#35)
            this.lastError = this.accountMismatch?.message ?? msg;
            this.currentAction = null;
            this.state = 'error';
            this.logger.error('Reconcile failed', error);
            // Offline for hours, each pass ends so: said once, until one ends otherwise (#806)
            if (offline) {
                this.logFailureOnce('/', msg, `Sync error: ${msg}`);
            } else {
                this.loggedFailures.delete('/');
                this.stateDb.logActivity({ action: 'error', localRelPath: '/', details: `Sync error: ${msg}` });
            }
        } finally {
            this.reconcileRunning = false;
            this.exitSkippedNamesBatch();
            // Also after a pass that failed or was cut short: what is missing is looked at here, not in the pass
            try {
                this.lookAfterHold(confirmation);
            } catch (error: unknown) {
                this.logger.warn(`Could not look at what is missing after the files came back; the next pass looks again: ${error}`);
            }
            if (confirmation !== null && this.missingConfirmed === confirmation && !keepConfirmation) {
                this.missingConfirmed = null;
            }
            // Drive changes asked for during the pass that its crawl didn't send: it had none, or they came after its last
            // listing (or the pass ended before it)
            if (this.replayAfterPass) {
                this.replayAfterPass = false;
                void this.runReplay();
            }
            if (this.reconcileQueued) {
                this.reconcileQueued = false;
                void this.reconcileNow();
            }
        }
    }

    private async reconcileSinglePath(
        relPath: string,
        remoteNode: NodeEntity | undefined,
        localInfo: { isDirectory: boolean; size: number; mtimeMs: number; ctimeMs?: number } | undefined,
        dbRecord: SyncedItemRecord | undefined,
        remoteMap: Map<string, NodeEntity>,
        settings: SyncSettings,
        since: number,
    ): Promise<void> {
        if (this.awaitsRemoteOp(relPath, remoteNode?.uid)) {
            return; // A rename, move or delete through the drive is on its way to Proton Drive: looked at once it is there
        }
        if (remoteNode && this.recentOwnChanges.trashedRecently(remoteNode.uid)) {
            // Put in the Proton Drive trash from here minutes ago, and still listed: a late answer (#567). Never brought
            // back, nor taken for what is here now (a file or folder made again under its name); a later look decides
            this.logger.info(`Proton Drive still lists ${relPath}, which this computer put in its trash; looking again next sync`);
            return;
        }
        const localFullPath = this.localPath(relPath);
        const symlinkRel = this.symlinkIn(relPath);
        if (symlinkRel !== null) {
            // Symbolic links are never uploaded, followed, overwritten, or taken for a deleted item (#540)
            this.clearPendingUpload(relPath);
            this.noteSkippedSymlink(symlinkRel);
            return;
        }
        const hiddenBy = this.policy.hiddenBy(relPath);
        if (hiddenBy?.hide === 'hidden') {
            return; // Hidden: never downloaded, uploaded or trashed from here
        }
        // Being hidden: its local changes (edits, new files, deletes) sync as for a visible item, so the hide can
        // finish, but nothing new comes down from the cloud
        const hiding = hiddenBy !== null;
        // A file the drive's disk guard cut short is held until the user decides (#300): never uploaded, nor made a
        // conflict of, so its wait to settle is no matter. A change in Proton Drive to what it is an edit of puts that
        // version back at its path, the file kept beside it (see putBackNow), once nothing writes to it through the drive.
        // One gone from Proton Drive goes on below: followed where its item moved (its hold with it), or else kept in the
        // desktop Trash, as anything changed here is.
        if (localInfo && !localInfo.isDirectory && this.stateDb.getCutShort(relPath) && (remoteNode || !dbRecord)) {
            this.clearPendingUpload(relPath);
            if (
                remoteNode?.type === NodeType.File &&
                this.liveWritingMark(relPath) === undefined &&
                this.cloudMovedOnFromHeld(relPath, remoteNode, dbRecord)
            ) {
                await this.inAvailabilityRun(() => this.putBackNow(relPath, 'changed in Proton Drive'));
            }
            return;
        }
        // A file still being written is left alone (not uploaded, nor downloaded over) until it stays as it is; one being
        // replaced through the drive until it is closed, even as its record says (#64)
        if (localInfo && !localInfo.isDirectory && (changedSinceRecord(localInfo, dbRecord) || this.beingReplaced(relPath))) {
            const st = await lstat(localFullPath).catch(() => null);
            if (st?.isFile() && this.stillBeingWritten(relPath, st)) {
                return;
            }
        }

        // Case 1: Present remotely, not present locally
        if (remoteNode && !localInfo) {
            this.clearPendingUploadsWithin(relPath);
            if (dbRecord) {
                // Was previously synced, so user deleted it locally -> trash remotely. Look again first: the listing
                // can predate the record being dropped (e.g. by Free up space or Hide) or the item coming back; either
                // way the next pass, with a fresh listing, deals with it.
                const stillTracked = this.stateDb.getItemByPath(relPath) !== null;
                const backLocally = await lstat(localFullPath).then(
                    () => true,
                    () => false,
                );
                // Not after a hold, until a pass has looked at what is missing (#46): it may not be back yet. Nor when it
                // has moved on the web since the listing (#591): the next pass finds it where it is
                if (stillTracked && !backLocally && !this.heldBack(relPath) && (await this.stillWhereListed(remoteNode)) === true) {
                    await this.trashForDeletedLocal(relPath, remoteNode);
                }
                return;
            }
            // Renamed or moved in the cloud, with its local copy still at the old path: that copy moves here, rather
            // than a new one coming down
            const recorded = this.stateDb.getItemByNodeUid(remoteNode.uid);
            if (recorded?.localRelPath === relPath) {
                return; // Moved here earlier in this pass, after the listing was read: the next look at it syncs it
            }
            if (recorded && this.isResolving(recorded.localRelPath)) {
                return; // Moved in Proton Drive while its conflict is being resolved: the next pass follows it (#104, #140)
            }
            if (recorded && (await this.existsLocally(recorded.localRelPath))) {
                // Moved again on the web since the listing (#591): its copy isn't moved to where it no longer is, nor
                // downloaded there; the next pass finds it where it is. When Proton Drive can't say, the listing's word is
                // taken, as before: a wrong follow is undone by the next pass
                if ((await this.stillWhereListed(remoteNode)) === false) {
                    return;
                }
                if (await this.followRemoteMove(remoteNode.uid, recorded.localRelPath, relPath)) {
                    return;
                }
            }
            if (hiding) {
                return;
            }
            // New remote item: it comes to this computer only when pinned, and a folder also to hold something pinned
            // further down (it stays online-only itself). Hidden items never get here (checked above, as isPinned can
            // be true below a hidden folder).
            if (remoteNode.type === NodeType.Folder) {
                if (!this.policy.isPinned(relPath) && !this.policy.hasPinnedBelow(relPath)) {
                    return;
                }
                // As for a file below: never one deleted or renamed through the drive since this work began, nor one in
                // the Proton Drive trash now, as the listing it came from may predate that (#574)
                if (this.driveTouched(relPath, since) || !(await this.liveNode(remoteNode.uid))) {
                    return;
                }
                this.watcher.suppressPath(relPath);
                await ensureNoSymlinkDir(this.localRoot(), relPath);
                const st = await lstat(localFullPath);
                if (this.folderReplaced()) {
                    return; // Made in another folder: recorded, it would read as deleted once the right one is back (#714)
                }
                this.recordSynced({
                    localRelPath: relPath,
                    nodeUid: remoteNode.uid,
                    parentNodeUid: remoteNode.parentUid ?? null,
                    type: 'folder',
                    localSha1: null,
                    remoteSha1: null,
                    localMtimeMs: st.mtimeMs,
                    remoteMtimeMs: remoteNode.modificationTime.getTime(),
                    size: 0,
                    syncStatus: 'synced',
                    lastError: null,
                }, since);
                this.stateDb.logActivity({
                    action: 'mkdir',
                    localRelPath: relPath,
                    details: 'Created local folder from Proton Drive',
                });
            } else if (
                remoteNode.type === NodeType.File &&
                !isUnsupportedRemoteNode(remoteNode) &&
                this.policy.isPinned(relPath)
            ) {
                // Looked at again, as the listing was read a while ago: a download would replace whatever was put here
                // since (such as what stopped a move here); the next pass syncs it as something on both sides
                if (await this.existsLocally(relPath)) {
                    return;
                }
                // Never one the user deleted (or renamed) through the drive since this work began, nor one in the
                // Proton Drive trash now: the listing it came from may predate its delete, and downloading it would
                // bring back what was deleted, gigabytes of it for nothing (#179)
                if (this.driveTouched(relPath, since)) {
                    return;
                }
                await this.onceThereIsRoom(relPath, sizeToDownload(remoteNode), async () => {
                    const live = await this.liveNode(remoteNode.uid);
                    if (!live) {
                        return;
                    }
                    // And again once its bytes are in, before it is put in place: deleted while it downloaded, it stays gone
                    const stillWanted = async () =>
                        !this.driveTouched(relPath, since) && (await this.liveNode(live.uid).catch(() => live)) !== null;
                    // Placed only where nothing is: a file saved at its path meanwhile stays, and the next pass keeps both
                    await this.downloadRemoteToLocal(relPath, live, localFullPath, since, stillWanted, { noReplace: true });
                });
            }
            return;
        }

        // Case 2: Present locally, not present remotely
        if (localInfo && !remoteNode) {
            if (dbRecord) {
                // Was previously synced, so it was renamed or moved on Proton Drive, or deleted or trashed there
                await this.afterGoneFromCloudPath(relPath);
                return;
            }
            // A copy held after a rename to a name that can't be one here, or what is in it, waits for the user (#541)
            if (this.stateDb.nameHeld(relPath)) {
                this.clearPendingUpload(relPath);
                return;
            }
            if (this.goneFromHere(relPath)) {
                this.clearPendingUpload(relPath); // Moved away since it was listed: nothing is made for it (#768)
                return;
            }
            // New local item -> upload/create on Proton Drive
            const parentNode = await this.ensureParentFolderNode(relPath, remoteMap, since);
            if (localInfo.isDirectory) {
                const held = await this.trashHold(parentNode);
                if (held) {
                    // Its folder is in the Proton Drive trash: made there, it would be recorded as synced, and the folder's
                    // removal here would take it for an unchanged copy. Left here unrecorded, which that removal keeps (#160)
                    this.logger.warn(`Not making ${relPath} in Proton Drive: ${held}`);
                    this.clearPendingUpload(relPath);
                    return;
                }
                const { node: createdFolder, created } = await createRemoteFolder(this.sdk, parentNode, path.basename(relPath), relPath);
                remoteMap.set(relPath, createdFolder);
                this.indexCreatedFolder(createdFolder, relPath);
                const item: Omit<SyncedItemRecord, 'updatedAt'> = {
                    localRelPath: relPath,
                    nodeUid: createdFolder.uid,
                    parentNodeUid: createdFolder.parentUid ?? parentNode.uid,
                    type: 'folder',
                    localSha1: null,
                    remoteSha1: null,
                    localMtimeMs: localInfo.mtimeMs,
                    remoteMtimeMs: createdFolder.modificationTime.getTime(),
                    size: 0,
                    syncStatus: 'synced',
                    lastError: null,
                };
                if (!this.recordSynced(item, since) && created) {
                    this.adoptStrayNode(relPath, item, since);
                }
                this.stateDb.logActivity({
                    action: 'mkdir',
                    localRelPath: relPath,
                    details: 'Created folder on Proton Drive',
                });
                if (this.journal.hasPending()) {
                    void this.replayRemoteOps(); // A move into it may have been waiting for it
                }
            } else {
                // A file of that name that Proton Drive got after the listing is found by the upload being refused, and
                // judged as if listed (the conflict handling, or its edit baseline), never uploaded over as a revision
                const there = await this.uploadNewFile(relPath, localFullPath, parentNode, since);
                if (there) {
                    const dbRecordNow = this.recordOf(relPath, there.uid);
                    await this.reconcileSinglePath(relPath, there, localInfo, dbRecordNow, remoteMap, settings, since);
                }
            }
            return;
        }

        // Case 3: Deleted both locally and remotely, cleanup stale DB record
        if (!localInfo && !remoteNode && dbRecord) {
            this.clearPendingUpload(relPath);
            this.stateDb.removeItemByPath(relPath);
            return;
        }

        // Case 4: Present both locally and remotely
        if (localInfo && remoteNode) {
            if (localInfo.isDirectory && remoteNode.type === NodeType.Folder) {
                this.clearPendingUpload(relPath);
                if (isFolderAt(localFullPath)) {
                    this.keepWhole(remoteNode.uid); // Made anew here since it was deleted, and not deleted again meanwhile
                }
                if (!dbRecord) {
                    this.recordSynced({
                        localRelPath: relPath,
                        nodeUid: remoteNode.uid,
                        parentNodeUid: remoteNode.parentUid ?? null,
                        type: 'folder',
                        localSha1: null,
                        remoteSha1: null,
                        localMtimeMs: localInfo.mtimeMs,
                        remoteMtimeMs: remoteNode.modificationTime.getTime(),
                        size: 0,
                        syncStatus: 'synced',
                        lastError: null,
                    }, since);
                }
                return;
            }

            if (!localInfo.isDirectory && remoteNode.type === NodeType.File) {
                if (isUnsupportedRemoteNode(remoteNode)) {
                    this.clearPendingUpload(relPath);
                    if (!dbRecord) {
                        throw new NameTakenError(relPath, remoteNode);
                    }
                    return;
                }
                const remoteSha1 = remoteNode.activeRevision?.claimedDigests?.sha1 ?? null;
                const remoteMtimeMs = (
                    remoteNode.activeRevision?.claimedModificationTime ?? remoteNode.modificationTime
                ).getTime();

                // What the record says the cloud held when it was made (its size is the local one, the same then)
                const remoteAtSync: CloudVersion | null = dbRecord
                    ? { sha1: dbRecord.remoteSha1, mtimeMs: dbRecord.remoteMtimeMs, size: dbRecord.size }
                    : null;
                // A node that claims no size has none to compare: against a record, its size is no change (its time and
                // SHA1 still count); an edit baseline kept it as 0, as the remote index does
                const remoteNow: CloudVersion = {
                    sha1: remoteSha1,
                    mtimeMs: remoteMtimeMs,
                    size: getClaimedSize(remoteNode) ?? remoteAtSync?.size ?? 0,
                };
                // Proton Drive answering with a version this computer replaced minutes ago is a late answer, not a change
                // made elsewhere (#567): nothing is downloaded over the newer one, uploaded, made a conflict of, or
                // recorded as synced (a file here holding that version, an edit undone, is uploaded once it answers on
                // time); a later look decides
                if ((!remoteAtSync || cloudChangedSince(remoteAtSync, remoteNow)) && this.recentOwnChanges.isLateVersion(remoteNode.uid, remoteNow)) {
                    this.logger.info(`Proton Drive still answers with an earlier version of ${relPath}; looking again next sync`);
                    return;
                }

                // Fast path: the local file's time and size match the record, and the cloud hasn't changed since it: no
                // SHA1 recomputation needed
                // A conflict still waiting here is looked at in full, so that once both sides hold the same content
                // (synced by a download, say) it is closed (#68)
                if (
                    dbRecord &&
                    remoteAtSync &&
                    dbRecord.syncStatus === 'synced' &&
                    !this.stateDb.hasWaitingConflict(relPath) &&
                    notWrittenSince(localInfo, dbRecord) &&
                    Math.abs(localInfo.mtimeMs - dbRecord.localMtimeMs) < 10 &&
                    localInfo.size === dbRecord.size &&
                    !cloudChangedSince(remoteAtSync, remoteNow)
                ) {
                    this.clearPendingUpload(relPath);
                    return;
                }

                const hashedFrom = Date.now(); // a write from here on is newer than what the hash below reads
                const localSha1 = await computeLocalFileSha1(localFullPath).catch((error: unknown) => {
                    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                        this.logger.warn(`Could not read ${relPath} to compare it with Proton Drive: ${error}`);
                    }
                    return null;
                });
                if (localSha1 === null) {
                    return; // Gone (freed, say) or unreadable since it was listed: the next pass looks again
                }
                if (remoteSha1 && localSha1 === remoteSha1) {
                    const synced = this.recordSynced({
                        localRelPath: relPath,
                        nodeUid: remoteNode.uid,
                        parentNodeUid: remoteNode.parentUid ?? null,
                        type: 'file',
                        localSha1,
                        remoteSha1,
                        localMtimeMs: localInfo.mtimeMs,
                        remoteMtimeMs,
                        size: localInfo.size,
                        syncStatus: 'synced',
                        lastError: null,
                        contentReadAt: hashedFrom, // what the hash read: a write during it is newer (#109)
                    }, since);
                    // Both sides were just compared and hold the same content: a conflict waiting for the user here is
                    // over (#68). Only here: a record written as synced elsewhere (an upload by the watcher, say) says
                    // nothing about what the other side holds
                    if (synced && !this.manualResolvingPaths.has(relPath)) {
                        this.stateDb.closeWaitingConflict(relPath, 'in-sync');
                    }
                    return;
                }

                // With no record, a file the drive turned from online-only into local (POST /vfs/truncate) is an edit
                // of the version the drive showed then: a new revision of it if the cloud still has that, the conflict
                // handling if the cloud changed since or has another node there. Without a baseline it is a new file.
                const edit = dbRecord ? null : this.stateDb.getEditBaseline(relPath);
                const editOfThis = edit?.nodeUid === remoteNode.uid ? edit : null;
                const localChangedSinceSync = !dbRecord || localSha1 !== dbRecord.localSha1;
                const remoteChangedSinceSync = remoteAtSync
                    ? cloudChangedSince(remoteAtSync, remoteNow)
                    : !editOfThis || cloudChangedSince(editOfThis, remoteNow);

                if (localChangedSinceSync && !remoteChangedSinceSync) {
                    const parentNode = await this.ensureParentFolderNode(relPath, remoteMap, since);
                    await this.uploadLocalToRemote(relPath, localFullPath, parentNode, since, remoteNode.uid);
                } else if (!localChangedSinceSync && remoteChangedSinceSync) {
                    if (!hiding) {
                        await this.onceThereIsRoom(relPath, sizeToDownload(remoteNode), () =>
                            this.downloadRemoteToLocal(relPath, remoteNode, localFullPath, since),
                        );
                    } else {
                        this.clearPendingUpload(relPath);
                    }
                } else if (localChangedSinceSync && remoteChangedSinceSync) {
                    this.clearPendingUpload(relPath);
                    await this.handleFileConflict(
                        relPath,
                        localFullPath,
                        remoteNode,
                        localSha1,
                        remoteSha1,
                        localInfo.mtimeMs,
                        remoteMtimeMs,
                        remoteMap,
                        settings,
                        since,
                        dbRecord,
                    );
                } else if (dbRecord && localSha1 === dbRecord.localSha1) {
                    this.clearPendingUpload(relPath);
                    if (dbRecord.syncStatus === 'synced') {
                        // Neither side changed: only the ctime moved (a chmod, a rename, a layout move). The record is current
                        // as of before the hash, so the next pass's fast path applies again instead of hashing on every pass
                        // (a cloud file with no sha1 never reaches the equal-content branch that would re-record it, #105)
                        this.stateDb.touchItem(relPath, hashedFrom);
                        // And both sides hold what the record says, the cloud's version (synced by a download, say): a
                        // conflict still waiting here is over, as the equal-content branch closes one for a cloud with a
                        // sha1 (#68, #88)
                        if (!this.manualResolvingPaths.has(relPath)) {
                            this.stateDb.closeWaitingConflict(relPath, 'in-sync');
                        }
                    }
                }
                return;
            }
            // Local file vs remote folder (or vice versa): never uploaded as is
            this.clearPendingUpload(relPath);
            if (!dbRecord) {
                throw new NameTakenError(relPath, remoteNode);
            }
        }
    }

    private async handleFileConflict(
        relPath: string,
        localFullPath: string,
        remoteNode: NodeEntity,
        localSha1: string,
        remoteSha1: string | null,
        localMtimeMs: number,
        remoteMtimeMs: number,
        remoteMap: Map<string, NodeEntity>,
        settings: SyncSettings,
        since: number,
        // The record this conflict was found against: one written since (a resolution by hand, say) means the pass's view
        // of the file is out of date, and acting on it would undo what was done meanwhile (#77)
        recordSeen?: SyncedItemRecord,
    ): Promise<void> {
        const strategy = settings.conflictStrategy;
        if ((this.stateDb.getItemByPath(relPath)?.updatedAt ?? null) !== (recordSeen?.updatedAt ?? null)) {
            return; // The next pass decides, from what the file and its record are then
        }
        if (this.isResolving(relPath)) {
            // Being resolved right now: by the user by hand, whose choice is what happens to it (#77), or by the setting
            // in another look (a pass and a watcher look can reach one conflict at once), which holds the claim (#140)
            return;
        }
        if (this.driveTouched(relPath, since)) {
            // Renamed, deleted or replaced through the drive since this work read it: what was read is no longer what is
            // at this path, even with no record to say so (a file the drive made local has only an edit baseline; one a
            // rename put here, replacing it). The next pass decides, from what is there then (#139)
            return;
        }
        if (strategy === 'keep-both' && this.stillChangingWhenLetThrough(relPath)) {
            // Still being written: the cloud version would be downloaded only to be thrown away once the file changes
            // again (#67 keeps the newer local writes), every time it is let through. Nothing is touched; a pass once
            // it has gone quiet keeps both (#70). Said once in the log, so that a file that never stops is explained
            if (!this.keepBothDeferred.has(relPath)) {
                this.keepBothDeferred.add(relPath);
                this.logger.info(`Keeping both versions of ${relPath} once it stops changing: it is still being written`);
            }
            return;
        }
        this.keepBothDeferred.delete(relPath);
        const notify = () =>
            sendDesktopNotification({
                title: 'Proton Drive Sync Conflict',
                body: `Conflict detected on ${relPath} (strategy: ${strategy})`,
                urgency: 'normal',
                enabled: settings.notificationsEnabled,
            });

        if (strategy === 'prompt') {
            this.stateDb.setItemStatus(relPath, 'conflict', 'Both local and remote files were modified');
            // One already waiting there (each pass finds it again) is refreshed, and the user is told only once (#66)
            const { queued } = this.stateDb.queueConflict({
                localRelPath: relPath,
                nodeUid: remoteNode.uid,
                localSha1,
                remoteSha1,
                localMtimeMs,
                remoteMtimeMs,
            });
            if (queued) {
                notify();
                this.stateDb.logActivity({
                    action: 'conflict',
                    localRelPath: relPath,
                    details: 'Conflict queued for manual resolution',
                });
            }
            return;
        }
        if ([...this.drivingPaths.keys()].some((p) => isSameOrUnder(relPath, p))) {
            return; // Being renamed or deleted through the drive right now: the next pass decides, from what it leaves (#121)
        }
        notify();

        // Claimed until it is done: a manual resolution of it meanwhile is refused (#77), and a drive rename or delete of
        // it waits (#121)
        this.strategyResolvingPaths.add(relPath);
        let ended!: () => void;
        this.resolutionEnds.set(relPath, new Promise<void>((resolve) => (ended = resolve)));
        try {
            // keep-both: the only strategy that settles a conflict on its own, and it never replaces either side (#91)
            // With no room for the cloud's version and the copy, nothing is copied: a conflict that waits loses nothing
            let kept: { copyPath: string | null } | null = null;
            await this.onceThereIsRoom(relPath, sizeToDownload(remoteNode) + (await this.sizeHere(localFullPath)), async () => {
                kept = await this.keepBoth(relPath, localFullPath, localSha1, remoteNode, remoteMap, since);
            });
            if (kept === null) {
                return; // Changed meanwhile: the next pass keeps both again, and a conflict waiting there keeps waiting
            }
            const conflictCopyRelPath = (kept as { copyPath: string | null }).copyPath;

            this.stateDb.settleConflict({
                localRelPath: relPath,
                nodeUid: remoteNode.uid,
                localSha1,
                remoteSha1,
                localMtimeMs,
                remoteMtimeMs,
                resolution: 'keep-both',
                conflictCopyPath: conflictCopyRelPath,
            });
            this.stateDb.logActivity({
                action: 'conflict',
                localRelPath: relPath,
                // A copy moved or deleted before it uploaded is in the log already, from uploadConflictCopy
                details:
                    conflictCopyRelPath === null
                        ? 'Resolved conflict with keep-both'
                        : `Resolved conflict with keep-both: saved ${conflictCopyRelPath}`,
            });
        } finally {
            this.strategyResolvingPaths.delete(relPath);
            this.resolutionEnds.delete(relPath);
            ended();
        }
    }

    // Keeps both versions of a file in conflict: its local content as a conflict copy, uploaded as a new file, and the
    // cloud's version in its place. Returns where the copy ends up. One conflict makes one copy (#25): a retry after the
    // download failed goes on from the copy the earlier try made (see earlierKeepBothCopy), and nothing else is ever
    // taken for it. A copy nothing tracks yet is uploaded as made; refused (its name taken in Proton Drive), it stays as
    // it is and a new copy is made, so no file anything tracks is ever renamed.
    // copyPath is null when the user moved or deleted the copy before it uploaded (#122, #127): both were kept as asked,
    // but no copy is where it was made.
    // Returns null, with the local file left as it is, when it changed after its copy was taken (still being written,
    // say: #67): what was written since would be lost under the cloud's version. The next pass keeps both again, from
    // what it holds then; the copy made here stays, a new local file to that pass.
    private async keepBoth(
        relPath: string,
        localFullPath: string,
        localSha1: string,
        remoteNode: NodeEntity,
        remoteMap: Map<string, NodeEntity>,
        since: number,
    ): Promise<{ copyPath: string | null } | null> {
        const symlinkRel = this.symlinkIn(relPath);
        if (symlinkRel !== null) {
            this.noteSkippedSymlink(symlinkRel);
            return null;
        }
        // The local file as it was when copied: checked again just before the cloud's version replaces it
        const snapshot = async (sha1: string) => {
            const st = await lstat(localFullPath).catch(() => null);
            return st?.isFile() ? { size: st.size, mtimeMs: st.mtimeMs, sha1 } : null;
        };
        // Held as cut short since the caller's checks, or being replaced through the drive now (#335): what it holds may
        // be half written, so no copy of it uploads and it isn't replaced; it waits, as a held file does, for the user
        const heldSince = () => this.stateDb.getCutShort(relPath) !== null || this.beingReplaced(relPath);
        const unchangedSince = (copied: { size: number; mtimeMs: number; sha1: string } | null) => async () => {
            const asCopied = async () => {
                const st = await lstat(localFullPath).catch(() => null);
                return Boolean(copied && st?.isFile() && st.size === copied.size && st.mtimeMs === copied.mtimeMs);
            };
            if (heldSince() || !(await asCopied())) {
                return false;
            }
            const sha1 = await computeLocalFileSha1(localFullPath).catch(() => null);
            // Looked at again after reading it all: a write while it was being read is a change too
            return sha1 === copied!.sha1 && (await asCopied()) && !heldSince();
        };
        const changedMeanwhile = async (madeAs?: string, copySha1?: string) => {
            if (madeAs !== undefined && copySha1 !== undefined) {
                // The file itself still holds what the copy does: nothing is lost
                await this.dropUntrackedCopy(madeAs, copySha1);
                this.keepBothCopies.delete(relPath);
            }
            this.logger.info(
                heldSince()
                    ? `Not keeping both versions of ${relPath}: it wasn't fully written, and waits for you to choose what to do with it`
                    : `Keeping both versions of ${relPath} next time: it changed after its conflict copy was made`,
            );
            return null;
        };
        const earlier = await this.earlierKeepBothCopy(relPath, localSha1);
        let copyRelPath: string | null = null;
        if (earlier?.inCloud) {
            copyRelPath = earlier.relPath;
        } else if (earlier) {
            const parentNode = await this.ensureParentFolderNode(earlier.relPath, remoteMap, since);
            const fullPath = this.localPath(earlier.relPath);
            // Moved or deleted by the user as it uploads: no earlier copy then, and a new one is made below (#137)
            const gone = async () =>
                lstat(fullPath).then(
                    () => false,
                    (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
                );
            if (heldSince()) {
                // Its earlier copy holds what the file does, which may be half written: it goes, and the file waits (#335)
                return changedMeanwhile(earlier.relPath, localSha1);
            }
            if (await this.trashHold(parentNode)) {
                // In a folder in the Proton Drive trash: the copy stays here unrecorded, as uploadConflictCopy leaves one
                // (#160), and the folder's removal here keeps it
                copyRelPath = earlier.relPath;
            } else {
                const result = await this.uploadLocalToRemote(earlier.relPath, fullPath, parentNode, since, undefined, 'skip', gone).catch(
                    async (error: unknown) => {
                        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && (await gone())) {
                            this.keepBothCopies.delete(relPath);
                            return null;
                        }
                        throw error;
                    },
                );
                copyRelPath = result === null || result.status === 'skipped' ? null : earlier.relPath;
            }
        }
        if (copyRelPath !== null) {
            // The earlier copy holds localSha1: the local file must still be that
            const copied = await snapshot(localSha1);
            if (!(await this.downloadRemoteToLocal(relPath, remoteNode, localFullPath, since, unchangedSince(copied)))) {
                return changedMeanwhile(); // Uploaded already: that copy stays
            }
            this.keepBothCopies.delete(relPath);
            return { copyPath: copyRelPath };
        }
        const copyWhen = new Date();
        const copyHost = os.hostname();
        const madeAs = path.relative(this.localRoot(), await createLocalConflictCopy(localFullPath, copyWhen, copyHost)).split(path.sep).join('/');
        // What the copy holds, which may be newer than localSha1 (read before): the local file must still be that
        const copySha1 = await computeLocalFileSha1(this.localPath(madeAs));
        const copied = await snapshot(copySha1);
        this.keepBothCopies.set(relPath, { copyRelPath: madeAs, sha1: copySha1 });
        if (!(await this.downloadRemoteToLocal(relPath, remoteNode, localFullPath, since, unchangedSince(copied)))) {
            // The copy goes: the local file holds what it does, or newer. One copy per try would otherwise pile up (and
            // upload) for as long as the file keeps changing.
            return changedMeanwhile(madeAs, copySha1);
        }
        // Past the download no retry comes (the file now holds the cloud's version): a copy whose upload fails here is
        // a new local file to the next pass
        this.keepBothCopies.delete(relPath);
        return { copyPath: await this.uploadConflictCopy(madeAs, path.posix.basename(relPath), copyWhen, copyHost, remoteMap, since) };
    }

    // Removes a conflict copy just made, while nothing tracks it (no record, no index entry) and it still holds what it
    // was made with; otherwise it stays, as a file of its own
    private async dropUntrackedCopy(copyRelPath: string, sha1: string): Promise<void> {
        const fullPath = this.localPath(copyRelPath);
        if (this.stateDb.getItemByPath(copyRelPath) || this.index.getByPath(copyRelPath)) {
            return;
        }
        if ((await computeLocalFileSha1(fullPath).catch(() => null)) !== sha1) {
            return;
        }
        this.watcher.suppressPath(copyRelPath);
        await unlink(fullPath).catch(() => {});
    }

    // The copy an earlier, unfinished keep-both of this file made of this same content, if it can still be it: as made
    // (a file nothing tracks: no record and no index entry), or uploaded since, when Proton Drive holds that copy there
    // with that content now (inCloud: nothing more to upload). A copy of an earlier conflict, finished, is never in
    // keepBothCopies; one changed, moved or edited in the cloud since is no longer it.
    private async earlierKeepBothCopy(relPath: string, localSha1: string): Promise<{ relPath: string; inCloud: boolean } | null> {
        const earlier = this.keepBothCopies.get(relPath);
        if (!earlier || earlier.sha1 !== localSha1) {
            return null;
        }
        const copyRelPath = earlier.copyRelPath;
        const fullPath = this.localPath(copyRelPath);
        const st = lstatSync(fullPath, { throwIfNoEntry: false });
        if (!st?.isFile() || (await computeLocalFileSha1(fullPath).catch(() => null)) !== localSha1) {
            return null;
        }
        const record = this.stateDb.getItemByPath(copyRelPath);
        if (!record && !this.index.getByPath(copyRelPath)) {
            return { relPath: copyRelPath, inCloud: false };
        }
        if (record?.type !== 'file' || record.syncStatus !== 'synced' || record.localSha1 !== localSha1) {
            return null;
        }
        const there = await this.nodeStillAt(record.nodeUid, record.parentNodeUid, copyRelPath);
        return there?.activeRevision?.claimedDigests?.sha1 === localSha1 ? { relPath: copyRelPath, inCloud: true } : null;
    }

    // Uploads a conflict copy just made here as a new file, never over a cloud file that already has its name: refused,
    // the copy takes the next conflict name free here and tries again (a few times). Returns the path it ends up at.
    private async uploadConflictCopy(
        copyRelPath: string,
        originalBaseName: string,
        when: Date,
        host: string,
        remoteMap: Map<string, NodeEntity>,
        since: number,
    ): Promise<string | null> {
        const root = this.localRoot();
        const parentDir = parentOf(copyRelPath);
        let relPath = copyRelPath;
        let n = 0;
        while (n < 100 && joinRel(parentDir, formatConflictFileName(originalBaseName, when, host, n)) !== copyRelPath) {
            n += 1;
        }
        if (n === 100) {
            n = 0;
        }
        for (let attempt = 0; attempt < 10; attempt++) {
            const parentNode = await this.ensureParentFolderNode(relPath, remoteMap, since);
            const fullPath = localPathIn(root, relPath);
            // Only a copy that isn't there: one that can't be looked at (EACCES, EIO) is still the user's edit, uploaded
            const gone = async () =>
                lstat(fullPath).then(
                    () => false,
                    (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
                );
            // The user deleted or moved the copy meanwhile (through Files, say): theirs to do, and both were kept as asked.
            // A copy moved is a new local file wherever it went, which a later look uploads (#122)
            const leftByTheUser = () => {
                this.logger.info(`The conflict copy ${relPath} was moved or deleted before it uploaded; left as the user left it`);
                this.stateDb.logActivity({
                    action: 'conflict',
                    localRelPath: relPath,
                    details: `The conflict copy ${relPath} was moved or deleted before it uploaded; left as it is`,
                });
                return null;
            };
            if (await gone()) {
                return leftByTheUser();
            }
            const held = await this.trashHold(parentNode);
            if (held) {
                // Its folder is in the Proton Drive trash (trashed elsewhere meanwhile), or that couldn't be checked: put
                // there, the copy would be recorded as synced, and the folder's removal here would take the only copy of
                // the user's version as an unchanged one. Left here unrecorded instead: a file only on this computer,
                // which that removal keeps (#150)
                this.logger.warn(`The conflict copy ${relPath} stays on this computer: ${held}`);
                return relPath;
            }
            const result = await this.uploadLocalToRemote(relPath, fullPath, parentNode, since, undefined, 'skip', gone).catch(
                async (error: unknown) => {
                    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && (await gone())) {
                        return 'gone' as const;
                    }
                    throw error;
                },
            );
            if (result === 'gone') {
                return leftByTheUser();
            }
            if (result.status !== 'skipped') {
                return relPath;
            }
            let next: string;
            do {
                n += 1;
                next = joinRel(parentDir, formatConflictFileName(originalBaseName, when, host, n));
            } while (await this.existsLocally(next));
            this.watcher.suppressPath(relPath);
            this.watcher.suppressPath(next);
            if (moveWithoutReplacing(localPathIn(root, relPath), localPathIn(root, next))) {
                relPath = next;
            }
        }
        throw new Error(`No free name in Proton Drive for ${copyRelPath}`);
    }

    async resolveConflictManually(
        conflictId: number,
        choice: 'keep-both' | 'keep-local' | 'keep-remote',
    ): Promise<ConflictRecord> {
        if (this.holding()) {
            throw new Error(BUSY_MOVING);
        }
        this.refuseWhileFilesGone();
        await this.refuseUntilAccountChecked();
        if (this.holding()) {
            throw new Error(BUSY_MOVING); // again: a move of the files may have begun while it looked
        }
        return this.tracked(() => this.resolveConflictNow(conflictId, choice));
    }

    private async resolveConflictNow(
        conflictId: number,
        choice: 'keep-both' | 'keep-local' | 'keep-remote',
    ): Promise<ConflictRecord> {
        const conflict = this.stateDb.getConflictById(conflictId);
        if (!conflict) {
            throw new ConflictRefusedError(404, `Conflict #${conflictId} not found`);
        }
        if (conflict.resolved) {
            throw new ConflictRefusedError(409, `Conflict #${conflictId} is already resolved`);
        }
        this.refuseUnsafeConflictPath(conflict);
        if (this.resolvingConflicts.has(conflictId)) {
            throw new ConflictRefusedError(409, `Conflict #${conflictId} is being resolved`);
        }
        if (this.strategyResolvingPaths.has(conflict.localRelPath)) {
            throw new ConflictRefusedError(
                409,
                `Proton Drive is resolving ${conflict.localRelPath} by your conflict setting right now; try again in a moment`,
            );
        }
        if ([...this.drivingPaths.keys()].some((p) => isSameOrUnder(conflict.localRelPath, p))) {
            throw new ConflictRefusedError(
                409,
                `${conflict.localRelPath} is being renamed, moved or deleted on this computer right now; try again in a moment`,
            );
        }
        if (choice !== 'keep-remote') {
            this.refuseUploadOfHeld(conflict.localRelPath);
        }
        this.resolvingConflicts.add(conflictId);
        this.manualResolvingPaths.add(conflict.localRelPath);
        let ended!: () => void;
        this.resolutionEnds.set(conflict.localRelPath, new Promise<void>((resolve) => (ended = resolve)));
        try {
            await this.resolveUnresolvedConflict(conflict, choice);
        } finally {
            this.resolvingConflicts.delete(conflictId);
            this.manualResolvingPaths.delete(conflict.localRelPath);
            this.resolutionEnds.delete(conflict.localRelPath);
            ended();
        }
        return this.stateDb.getConflictById(conflictId)!;
    }

    private refuseUnsafeConflictPath(conflict: { id: number; localRelPath: string }): void {
        const pathProblem = conflict.localRelPath === '' ? 'it is the folder itself' : relPathProblem(conflict.localRelPath);
        if (pathProblem !== null) {
            throw new ConflictRefusedError(409, `Conflict #${conflict.id} has an unsafe path (${pathProblem})`);
        }
    }

    private async resolveUnresolvedConflict(
        conflict: ConflictRecord,
        choice: 'keep-both' | 'keep-local' | 'keep-remote',
    ): Promise<void> {
        const conflictId = conflict.id;
        this.refuseUnsafeConflictPath(conflict);
        const symlinkRel = this.symlinkIn(conflict.localRelPath);
        if (symlinkRel !== null) {
            this.noteSkippedSymlink(symlinkRel);
            throw new ConflictRefusedError(409, `${conflict.localRelPath} crosses symbolic link ${symlinkRel}, which isn't synced`);
        }
        const localFullPath = this.localPath(conflict.localRelPath);
        const remoteMap = new Map<string, NodeEntity>();

        await this.observingLocal(async (since) => {
            const remoteNode = await this.sdk.getNode(conflict.nodeUid);
            if (choice === 'keep-local') {
                const parentNode = await this.ensureParentFolderNode(conflict.localRelPath, remoteMap, since);
                const root = await this.getRootFolder().catch(() => null);
                if (!root || (parentNode.uid !== root.uid && (parentNode.trashTime || (await this.inTrashedFolder(parentNode))))) {
                    // The folder it goes in is in the Proton Drive trash (or that couldn't be checked): a file put
                    // there would be trash too, and the next pass would remove it here as deleted in the cloud (#111)
                    throw new ConflictRefusedError(
                        409,
                        `The folder holding ${conflict.localRelPath} is in the Proton Drive trash, or Proton Drive couldn't check: nothing was changed. Restore the folder there, or try again later`,
                    );
                }
                // Again, just before the upload: cut short, or opened to be replaced, while Proton Drive was asked
                this.refuseUploadOfHeld(conflict.localRelPath);
                if (remoteNode.trashTime || (await this.inTrashedFolder(remoteNode))) {
                    // In the Proton Drive trash: a revision would land there, and the next pass would take the file for
                    // deleted in the cloud and remove it here (#111). Kept as a new file at its place instead; a file
                    // made there meanwhile isn't overwritten
                    const result = await this.uploadLocalToRemote(conflict.localRelPath, localFullPath, parentNode, since, undefined, 'skip');
                    if (result.status !== 'uploaded') {
                        // Not uploaded (the trash still holds its name, say), or matched to a node that may be the
                        // trashed one: the file is let go of the trashed node, so the next pass takes it for a new file
                        // on this computer and keeps it, rather than for one deleted in the cloud
                        this.stateDb.removeItemByPath(conflict.localRelPath);
                        this.logger.warn(
                            `Keep Local: ${conflict.localRelPath} is in the Proton Drive trash; it stays on this computer and uploads as a new file once its name is free`,
                        );
                    }
                } else {
                    await this.uploadLocalToRemote(conflict.localRelPath, localFullPath, parentNode, since, remoteNode.uid);
                }
                this.stateDb.markConflictResolved(conflictId, 'keep-local');
            } else if (choice === 'keep-remote') {
                // The local file as the user chose to replace it: a save made while the cloud's version downloads is
                // newer than what they chose about, so it is never replaced (#104), as keep-both never does (#67)
                const chosenOver = await lstat(localFullPath).catch(() => null);
                const chosenSha1 = chosenOver?.isFile() ? await computeLocalFileSha1(localFullPath).catch(() => null) : null;
                const asChosen = async () => {
                    const st = await lstat(localFullPath).catch(() => null);
                    if (!chosenOver || !st?.isFile() || st.size !== chosenOver.size || st.mtimeMs !== chosenOver.mtimeMs) {
                        return !chosenOver && !st; // gone then and now: nothing to keep
                    }
                    return (await computeLocalFileSha1(localFullPath).catch(() => null)) === chosenSha1;
                };
                await this.refuseWithoutRoom(sizeToDownload(remoteNode));
                if (!(await this.downloadRemoteToLocal(conflict.localRelPath, remoteNode, localFullPath, since, asChosen))) {
                    throw new ConflictRefusedError(
                        409,
                        `${conflict.localRelPath} changed (saved, moved or deleted) while Proton Drive's version downloaded, so it was left as it is; try again`,
                    );
                }
                this.stateDb.markConflictResolved(conflictId, 'keep-remote');
                // What it held, as the user chose to replace it, is gone: so is a hold of it as cut short (#300)
                this.stateDb.dropCutShort(conflict.localRelPath);
            } else {
                const localSha1 = await computeLocalFileSha1(localFullPath);
                this.refuseUploadOfHeld(conflict.localRelPath); // Again, as it was read: its copy uploads
                await this.refuseWithoutRoom(sizeToDownload(remoteNode) + (await this.sizeHere(localFullPath))); // Before it is copied
                const kept = await this.keepBoth(conflict.localRelPath, localFullPath, localSha1, remoteNode, remoteMap, since);
                if (kept === null) {
                    this.refuseUploadOfHeld(conflict.localRelPath); // Held as it ran: said so (#335)
                    throw new ConflictRefusedError(409, `${conflict.localRelPath} changed while both were being kept; try again`);
                }
                // A null copy path leaves the row's as it is (COALESCE), which a waiting row never has set
                this.stateDb.markConflictResolved(conflictId, 'keep-both', kept.copyPath);
            }
            // Resolved, whichever way: a keep-both of it left unfinished before is over too (see keepBoth)
            this.keepBothCopies.delete(conflict.localRelPath);
        });
    }

    // With beforePlacing, the download replaces the local file only if it answers true just before (see keepBoth).
    // Answers whether the local file is now the cloud's version (or one the cloud's can't be).
    private async downloadRemoteToLocal(
        relPath: string,
        remoteNode: NodeEntity,
        localFullPath: string,
        since: number,
        beforePlacing?: () => Promise<boolean>,
        // A new file: placed only where nothing is (#575)
        opts: { noReplace?: boolean } = {},
    ): Promise<boolean> {
        const root = this.localRoot();
        const symlinkRel = findSymlinkInPath(root, relPath);
        if (symlinkRel !== null) {
            this.noteSkippedSymlink(symlinkRel);
            return false;
        }
        const transferId = `dl:${relPath}`;
        const promised = syncDownloadKey(relPath);
        const size = sizeToDownload(remoteNode);
        const room = this.watchRoom();
        this.watcher.suppressPath(relPath, 10000);
        this.activeTransfers.set(transferId, {
            id: transferId,
            direction: 'download',
            relPath,
            bytesTransferred: 0,
            totalBytes: remoteNode.activeRevision?.claimedSize ?? 0,
            startedAt: Date.now(),
        });
        this.stateEvents.touch(relPath);

        try {
            // Before anything is placed or hashed here: a write from then on is newer than what the record says (#109)
            const readFrom = Date.now();
            const result = await downloadDriveNodeToLocal({
                sdk: this.sdk,
                logger: this.logger,
                remoteNode,
                localPath: localFullPath,
                rootDir: root,
                onProgress: (downloadedBytes, totalBytes) => {
                    const current = this.activeTransfers.get(transferId);
                    if (current) {
                        current.bytesTransferred = downloadedBytes;
                        current.totalBytes = totalBytes;
                    }
                    if (!this.hydrationSizes.has(promised)) {
                        return; // Over already: a part that was still coming as it stopped
                    }
                    this.hydrationSizes.set(promised, Math.max(0, size - downloadedBytes)); // The rest is on the disk
                    room.onProgress(downloadedBytes);
                },
                beforeDownload: () => this.roomToDownload(promised, size),
                signal: room.signal,
                // Never in another folder than the one it is for (#714). Before the caller's check, which comes last
                beforePlacing: async () => !this.folderReplaced() && !storageProblem(this.stateDb) && (await (beforePlacing?.() ?? true)),
                noReplace: opts.noReplace,
            });
            if (result.status === 'skipped-changed') {
                return false;
            }
            if (result.status === 'downloaded' || result.status === 'skipped-identical') {
                const remoteMtimeMs = (
                    remoteNode.activeRevision?.claimedModificationTime ?? remoteNode.modificationTime
                ).getTime();
                this.recordSynced({
                    localRelPath: relPath,
                    nodeUid: remoteNode.uid,
                    parentNodeUid: remoteNode.parentUid ?? null,
                    type: 'file',
                    localSha1: result.sha1 ?? null,
                    // What the cloud claims, null when it claims none: never the SHA1 computed here in its place
                    remoteSha1: remoteNode.activeRevision?.claimedDigests?.sha1 ?? null,
                    localMtimeMs: result.mtimeMs,
                    remoteMtimeMs,
                    size: result.size,
                    syncStatus: 'synced',
                    lastError: null,
                    // A download written as it was placed has no ctime: not what was downloaded, so looked at again (#199)
                    contentReadAt:
                        result.status !== 'downloaded' ? readFrom : result.ctimeMs === undefined ? null : placedReadAt(result.ctimeMs, readFrom),
                }, since);

                if (result.status === 'downloaded') {
                    this.stateDb.logActivity({
                        action: 'download',
                        localRelPath: relPath,
                        details: `Downloaded from Proton Drive (${formatBytes(result.size)})`,
                        bytesTransferred: result.size,
                    });
                }
            }
            return true;
        } catch (error: unknown) {
            if (error instanceof SymlinkPathError) {
                this.noteSkippedSymlink(error.symlinkRelPath);
                return false;
            }
            if (error instanceof NoRoomError) {
                throw error; // Not a failure of the file: the caller has it wait
            }
            const msg = error instanceof Error ? error.message : String(error);
            this.stateDb.setItemStatus(relPath, 'error', msg);
            this.logFailureOnce(relPath, msg, `Download failed: ${msg}`);
            throw error;
        } finally {
            this.hydrationSizes.delete(promised);
            this.activeTransfers.delete(transferId);
            this.stateEvents.touch(relPath);
            this.watcher.suppressPath(relPath, 2500);
        }
    }

    private async uploadLocalToRemote(
        relPath: string,
        localFullPath: string,
        parentNode: NodeEntity,
        since: number,
        existingNodeUid?: string,
        collisionMode: 'new-revision' | 'skip' = 'new-revision',
        // Says whether a file that failed to upload is gone by the user's doing (by default, whether it is gone): the
        // caller reports that, not a failure
        leftByTheUser?: () => Promise<boolean>,
    ): Promise<UploadResult> {
        // Every look that would upload a file leaves one held as cut short alone (#300); this is for one held while that
        // look waited on Proton Drive, after it checked
        const notIfCutShort = () => {
            if (this.stateDb.getCutShort(relPath)) {
                throw new Error(`Not uploading ${relPath}: it wasn't fully written, and waits for you to choose what to do with it`);
            }
        };
        notIfCutShort();
        const timesChanged = this.changedAsUploaded.get(relPath) ?? 0;
        const symlinkRel = this.symlinkIn(relPath);
        if (symlinkRel !== null) {
            this.noteSkippedSymlink(symlinkRel);
            throw new SymlinkPathError(this.localRoot(), relPath, symlinkRel);
        }
        const transferId = `ul:${relPath}`;
        // Before the upload reads the file: a write from then on (as it uploads, which can take minutes) is newer than
        // what the record says it holds, so the next look hashes the file (#109)
        const readFrom = Date.now();
        const st = await lstat(localFullPath);
        if (!st.isFile()) {
            throw new Error(`Not a regular file: ${relPath}`);
        }
        this.activeTransfers.set(transferId, {
            id: transferId,
            direction: 'upload',
            relPath,
            bytesTransferred: 0,
            totalBytes: st.size,
            startedAt: Date.now(),
        });
        this.stateEvents.touch(relPath);

        try {
            const result = await uploadLocalFileToDrive({
                sdk: this.sdk,
                logger: this.logger,
                parentNode,
                localPath: localFullPath,
                rootDir: this.localRoot(),
                remoteName: path.basename(relPath),
                existingNodeUid,
                collisionMode,
                copyTo: timesChanged > 0 ? await this.copyToUploadFrom(relPath, st.size) : undefined,
                // Again once read, just before Proton Drive gets it: a session of it closed as cut short as it uploaded (#331)
                beforeCommit: notIfCutShort,
                onProgress: (uploadedBytes, totalBytes) => {
                    const current = this.activeTransfers.get(transferId);
                    if (current) {
                        current.bytesTransferred = uploadedBytes;
                        current.totalBytes = totalBytes;
                    }
                },
            });

            if (result.nodeUid && (result.status === 'uploaded' || result.status === 'updated-revision')) {
                this.indexUploaded(result.nodeUid, parentNode.uid, result.remoteName, result);
            }
            if (result.nodeUid && result.status === 'updated-revision') {
                this.recentOwnChanges.noteUploaded(result.nodeUid, { sha1: result.sha1, mtimeMs: Date.now(), size: result.size });
            }
            if (result.nodeUid && result.replaced) {
                // What Proton Drive had just before this revision: answering with it for a while is a late answer, whatever
                // the record said (a conflict kept as here replaces another device's version, say) (#567)
                this.recentOwnChanges.noteRecorded(result.nodeUid, result.replaced, { sha1: result.sha1, mtimeMs: Date.now(), size: result.size });
            }
            if (
                result.nodeUid &&
                result.status === 'skipped-identical' &&
                this.recentOwnChanges.isLateVersion(result.nodeUid, { sha1: result.sha1, mtimeMs: result.mtimeMs, size: result.size })
            ) {
                // Proton Drive said it already holds this content, but that is a version this computer replaced minutes
                // ago: a late answer. Not recorded as synced (an edit undone here would never upload); a later look decides
                return result;
            }
            // A name taken by another file (with 'skip') is left to the caller
            if (result.nodeUid && result.status !== 'skipped') {
                const item: Omit<SyncedItemRecord, 'updatedAt'> = {
                    localRelPath: relPath,
                    nodeUid: result.nodeUid,
                    parentNodeUid: parentNode.uid,
                    type: 'file',
                    localSha1: result.sha1,
                    remoteSha1: result.sha1,
                    localMtimeMs: result.mtimeMs,
                    remoteMtimeMs: Date.now(),
                    size: result.size,
                    syncStatus: 'synced',
                    lastError: null,
                    contentReadAt: readFrom,
                };
                if (!this.recordSynced(item, since) && result.status === 'uploaded') {
                    this.adoptStrayNode(relPath, item, since); // A new node, for a file renamed or deleted meanwhile
                }
            }

            if (result.status === 'uploaded' || result.status === 'updated-revision') {
                this.stateDb.logActivity({
                    action: 'upload',
                    localRelPath: relPath,
                    details: `${result.status === 'updated-revision' ? 'Updated revision' : 'Uploaded'} to Proton Drive (${formatBytes(result.size)})`,
                    bytesTransferred: result.size,
                });
            }
            if (result.changedSince) {
                this.noteChangedAsUploaded(relPath, timesChanged + 1);
            } else {
                this.changedAsUploaded.delete(relPath);
            }
            return result;
        } catch (error: unknown) {
            if (saysGone(error) && (leftByTheUser ? await leftByTheUser() : this.goneFromHere(relPath))) {
                throw error;
            }
            if (error instanceof FileChangedWhileUploadingError) {
                this.noteChangedAsUploaded(relPath, timesChanged + 1);
                throw error; // Not a failure of the file: it uploads once it has settled
            }
            const msg = error instanceof Error ? error.message : String(error);
            this.stateDb.setItemStatus(relPath, 'error', msg);
            this.stateDb.logActivity({
                action: 'error',
                localRelPath: relPath,
                details: `Upload failed: ${msg}`,
            });
            throw error;
        } finally {
            this.hydrationSizes.delete(uploadCopyKey(relPath));
            this.activeTransfers.delete(transferId);
            this.stateEvents.touch(relPath);
        }
    }

    // A file was written to as it uploaded, now `times` uploads in a row (#702; see settleWaits). Told of once in Activity
    private noteChangedAsUploaded(relPath: string, times: number): void {
        this.markPendingUpload(relPath);
        this.changedAsUploaded.set(relPath, times);
        if (times === 1) {
            return;
        }
        this.logger.info(`${relPath} changed while it was uploading, ${times} times in a row: it uploads less often until it stops`);
        if (times === 2) {
            const details = 'It changed while it was uploading, again: it uploads less often until it stops changing';
            this.stateDb.logActivity({ action: 'sync', localRelPath: relPath, details });
        }
    }

    // Where to copy a file to that changed as it uploaded, for its next upload to read the copy (#702), or undefined for
    // one too large, or with no room for the copy above the drive's reserve. The room counts until the upload ends. Staged
    // as a download for an open is, though the copy has a name for a moment only (see copyUnchanged)
    private async copyToUploadFrom(relPath: string, size: number): Promise<string | undefined> {
        if (size > COPY_TO_UPLOAD_MAX_BYTES || !this.leavesReserve(await this.diskFreeIfRead(), size)) {
            return undefined;
        }
        this.hydrationSizes.set(uploadCopyKey(relPath), size);
        return this.localPath(`${HYDRATE_STAGING_PREFIX}${randomUUID()}`);
    }

    // Uploads a local file with no record as a new file, never over a cloud file of that name (#21, #23): returns the
    // file whose name the upload was refused for, for the caller to judge as a pass would, or null once uploaded. One
    // trashed or gone by the time it is read holds that name no more: the upload is tried once again.
    private async uploadNewFile(
        relPath: string,
        localFullPath: string,
        parentNode: NodeEntity,
        since: number,
    ): Promise<NodeEntity | null> {
        const held = await this.trashHold(parentNode);
        if (held) {
            // Its folder is in the Proton Drive trash (trashed elsewhere, not yet removed here), or that couldn't be told:
            // put there, the file would be recorded as synced and the folder's removal here would take it for an
            // unchanged copy, leaving it only in the trash. Left here unrecorded: a file only on this computer, which
            // that removal keeps (#160)
            this.logger.warn(`Not uploading ${relPath}: ${held}`);
            this.clearPendingUpload(relPath);
            return null;
        }
        for (let attempt = 1; ; attempt++) {
            const result = await this.uploadLocalToRemote(relPath, localFullPath, parentNode, since, undefined, 'skip');
            if (result.status !== 'skipped' || !result.nodeUid) {
                return null;
            }
            const there = await this.liveNode(result.nodeUid);
            if (there) {
                return there;
            }
            if (attempt === 2) {
                this.logger.warn(`Not uploading ${relPath} yet: Proton Drive refuses its name for an item that is gone`);
                return null;
            }
        }
    }

    // Whether a node from a listing is still where it showed it: in that folder, by that name, and not in the trash. A
    // listing can be older than a move on the web (#591). Null when Proton Drive can't be asked: the caller decides
    private async stillWhereListed(listed: NodeEntity): Promise<boolean | null> {
        const now = await this.liveNode(listed.uid).then(
            (node) => ({ node }),
            () => null,
        );
        if (now === null) {
            return null;
        }
        const name = now.node === null ? null : syncableName(now.node);
        return name !== null && now.node!.parentUid === listed.parentUid && name === syncableName(listed);
    }

    // A node as Proton Drive has it now; null when it is gone or in its trash. A network failure isn't an answer: it
    // throws.
    private async liveNode(uid: string): Promise<NodeEntity | null> {
        try {
            const node = await this.sdk.getNode(uid);
            return node.trashTime ? null : node;
        } catch (error: unknown) {
            if (error instanceof ValidationError) {
                return null;
            }
            throw error;
        }
    }

    // The record at a path, if it stands for that node
    private recordOf(relPath: string, nodeUid: string): SyncedItemRecord | undefined {
        const record = this.stateDb.getItemByPath(relPath);
        return record?.nodeUid === nodeUid ? record : undefined;
    }

    // #50: what the user confirmed as deleted (confirmFilesMissingDeleted) that this pass couldn't reach through the tree.
    // A record whose folders above have none, as a file opened through the virtual drive has, sits under a folder the
    // pass doesn't go into (online-only here), so it was never looked at, and the hold came back for ever. Each such
    // item, still recorded and still missing, goes as the pass would have taken it (see trashForDeletedLocal), by its
    // recorded node; one gone from Proton Drive already just loses its records. Nothing outside what was confirmed. An
    // item goes only from where its record says it is, its whole path in Proton Drive now (see livePathOf): one moved
    // or renamed in the cloud meanwhile, or under a folder that was, isn't where the user deleted it, so it stays in
    // Proton Drive where it went, and only its records go, as when the pass finds an item moved away (so nothing holds on
    // it again). An item back here meanwhile keeps its records: the next pass syncs it as it finds it.
    private async trashConfirmedOutOfReach(confirmation: { root: string; names: Set<string> }): Promise<void> {
        if (confirmation.root !== this.localRoot()) {
            return;
        }
        const ignorePatterns = this.stateDb.getSettings().ignorePatterns;
        const rootUid = (await this.getRootFolder()).uid;
        const folders = new Map<string, NodeEntity | null>(); // the folders above them, each looked up once
        const left: SyncedItemRecord[] = [];
        for (const name of confirmation.names) {
            for (const record of this.stateDb.getItemsUnder(name)) {
                const rel = record.localRelPath; // parents come before what is in them
                if (
                    left.some((item) => isWithin(rel, item.localRelPath)) || // goes with its folder
                    matchesIgnorePatterns(rel, ignorePatterns) ||
                    this.policy.hiddenBy(rel)?.hide === 'hidden' ||
                    (await this.existsLocally(rel))
                ) {
                    continue;
                }
                left.push(record);
            }
        }
        for (const record of left) {
            const rel = record.localRelPath;
            if (this.stateDb.getItemByPath(rel)?.nodeUid !== record.nodeUid) {
                continue; // Changed meanwhile
            }
            const node = await this.liveNode(record.nodeUid);
            const livePath = node === null ? null : await this.livePathOf(node, rootUid, folders);
            if (this.options.backup && !(await this.backupRootThere())) {
                return; // As in trashForDeletedLocal; the records stay
            }
            if (await this.existsLocally(rel)) {
                continue; // Back meanwhile: it keeps its records, and the next pass syncs it
            }
            if (node === null) {
                this.stateDb.removeItemByPath(rel); // Gone from Proton Drive already, or in its trash
            } else if (livePath !== rel) {
                this.stateDb.removeItemByPath(rel);
                this.logger.warn(`Not trashing ${rel}: it moved in Proton Drive meanwhile, so it stays there`);
                this.stateDb.logActivity({
                    action: 'sync',
                    localRelPath: rel,
                    details: 'Not moved to the Proton Drive trash: it moved in Proton Drive meanwhile, so it stays there',
                });
            } else {
                await this.trashForDeletedLocal(rel, node);
            }
        }
    }

    // A node's path in My files now, from the root down, looking up each folder above it in Proton Drive (`folders`
    // keeps what was looked up, for the next item). Null when a folder above it is gone or in the trash, or the chain
    // doesn't reach the root. Null too when it or a folder above it has a name that can't be decrypted (#697) or can't be
    // one on this computer (#536): it is at no path here.
    private async livePathOf(node: NodeEntity, rootUid: string, folders: Map<string, NodeEntity | null>): Promise<string | null> {
        const names = [syncableName(node)];
        let parentUid = node.parentUid;
        for (let depth = 0; depth < 512 && parentUid; depth++) {
            if (parentUid === rootUid) {
                return names.some((name) => name === null) ? null : names.reverse().join('/');
            }
            let parent = folders.get(parentUid);
            if (parent === undefined) {
                parent = await this.liveNode(parentUid);
                folders.set(parentUid, parent);
            }
            if (parent === null) {
                return null;
            }
            names.push(syncableName(parent));
            parentUid = parent.parentUid;
        }
        return null;
    }

    // A trash Proton Drive refused for a node that is in its trash already, or gone: done, not a failure (#179)
    private async alreadyTrashed(uid: string, error: unknown): Promise<boolean> {
        return error instanceof ValidationError && (await this.liveNode(uid).catch(() => undefined)) === null;
    }

    private async trashRemoteNodeForDeletedLocal(relPath: string, remoteNode: NodeEntity): Promise<void> {
        if (this.deletesUncertain(relPath)) {
            return;
        }
        if (this.stateDb.getMeta(BACKING_DIR) !== null && this.localItemExists(relPath)) return;
        try {
            for await (const res of this.sdk.trashNodes([remoteNode])) {
                if (!res.ok && !(await this.alreadyTrashed(remoteNode.uid, res.error))) {
                    throw res.error;
                }
            }
            this.recentOwnChanges.noteTrashed(remoteNode.uid);
            this.stateDb.removeItemByPath(relPath);
            this.stateDb.logActivity({
                action: 'trash-remote',
                localRelPath: relPath,
                details: 'Moved remote item to Proton Drive Trash after local deletion',
            });
            this.index.removeSubtree(remoteNode.uid);
        } catch (error: unknown) {
            this.logger.warn(`Failed to trash remote node for ${relPath}: ${error}`);
        }
    }

    // Why nothing is to be put in a folder, or null when it may (the root always may): it is in the Proton Drive trash
    // (itself or by a folder above it), or whether it is couldn't be told (offline, say), which holds it all the same
    // until a later look (#166)
    private async trashHold(folder: NodeEntity): Promise<string | null> {
        const unchecked = "its folder couldn't be checked in Proton Drive just now; it is tried again later";
        const trashed = 'its folder is in the Proton Drive trash';
        const root = await this.getRootFolder().catch(() => null);
        if (!root) return unchecked;
        if (folder.uid === root.uid) return null;
        if (folder.trashTime) return trashed;
        const seen = new Set<string>();
        for (let uid = folder.parentUid; uid && uid !== root.uid; ) {
            if (seen.has(uid)) return unchecked;
            seen.add(uid);
            const above = await this.sdk.getNode(uid).catch(() => null);
            if (!above) return unchecked;
            if (above.trashTime) return trashed;
            uid = above.parentUid;
        }
        return null;
    }

    // Whether a conflict at the path is being resolved right now, by hand or by the conflict setting
    private isResolving(relPath: string): boolean {
        return this.manualResolvingPaths.has(relPath) || this.strategyResolvingPaths.has(relPath);
    }

    // The same, at the path or anywhere under it
    private isResolvingWithin(relPath: string): boolean {
        return [...this.manualResolvingPaths, ...this.strategyResolvingPaths].some((r) => isWithin(r, relPath));
    }

    // The user deleted a synced item locally, so its cloud copy goes to the Proton Drive trash. A folder can also hold
    // things that never were on this computer: online-only, ignored or hidden items, Proton Docs and Sheets, or a node
    // that replaced the one synced here. Those stay in the cloud: only the items that had local copies are trashed, and
    // the folder is left online-only.
    private async trashForDeletedLocal(relPath: string, remoteNode: NodeEntity): Promise<void> {
        const symlinkRel = this.symlinkIn(relPath);
        if (symlinkRel !== null) {
            // Nothing at or under a link is synced, so nothing there is ever taken for deleted: its records go (#578)
            this.noteSkippedSymlink(symlinkRel);
            return;
        }
        if (this.isResolvingWithin(relPath)) {
            // A conflict of it, or of something in it, is being resolved (by hand or by the setting, #140, #143): that
            // decides, and the next look after it sees the delete
            this.logger.info(`Not acting on ${relPath} gone here yet: its conflict is being resolved`);
            return;
        }
        // A rename, move or delete through the drive pending in it makes the remote index show it as it will be, not as
        // the cloud has it: nothing is trashed from that picture; the next look, once those have run, decides
        const { uids, paths } = this.journal.guard();
        if (uids.has(remoteNode.uid) || paths.some((p) => isWithin(p, relPath))) {
            this.logger.warn(`Not trashing ${relPath} yet: changes made through the drive in it are on their way`);
            return;
        }
        if (remoteNode.type !== NodeType.Folder) {
            // Only the node the record points at may be trashed: the listing is by name, so what it shows can be a
            // replacement (a Proton Doc, or a new upload) that never was on this computer
            const recordedUid = this.stateDb.getItemByPath(relPath)?.nodeUid;
            const recorded =
                recordedUid && recordedUid !== remoteNode.uid
                    ? await this.sdk.getNode(recordedUid).catch(() => null)
                    : null;
            if (this.options.backup && !(await this.backupRootThere())) {
                return; // Never trashed in a folder moved elsewhere in Proton Drive
            }
            // Checked last, as callers may have waited on the network since: the record is still there and the file
            // still missing
            const record = this.stateDb.getItemByPath(relPath);
            if (!record || !(await this.knownGone(relPath)) || this.deletesUncertain(relPath)) {
                return;
            }
            if (this.inQueuedConflict(relPath, record)) {
                // This computer's side of a conflict waiting for the user is what went (#63): the cloud has another
                // device's revision, never seen here, which stays, as a delete through the drive leaves it (#29)
                this.stateDb.removeItemByPath(relPath);
                this.endConflictsAsKeepRemote([relPath]);
                this.stateDb.logActivity({
                    action: 'delete-local',
                    localRelPath: relPath,
                    details: "Deleted on this computer while in conflict; the other device's version stays in Proton Drive",
                });
                return;
            }
            if (record.nodeUid === remoteNode.uid) {
                await this.trashRemoteNodeForDeletedLocal(relPath, remoteNode);
            } else if (recorded && !recorded.trashTime && recorded.uid === record.nodeUid) {
                await this.trashRemoteNodeForDeletedLocal(relPath, recorded);
            } else if (record.nodeUid === recordedUid) {
                // The recorded node is gone or already trashed: the replacement shows up as a new item next pass
                this.stateDb.removeItemByPath(relPath);
            }
            return;
        }
        // Decide from what the cloud holds right now; without the whole picture, trash nothing this time
        const holdsDocs = new Set<string>(); // folders holding Proton Docs or Sheets, which the index leaves out
        if (!(await this.indexRemoteSubtree(remoteNode, relPath, { unsupportedIn: holdsDocs }))) {
            this.logger.warn(`Not trashing ${relPath} yet: could not list everything in it`);
            return;
        }
        const entries = this.index.listSubtree(relPath);
        const recordsUnder = this.stateDb.getItemsUnder(relPath);
        // Files in a conflict waiting for the user are kept, as never on this computer: the cloud has another device's
        // revision of them (#63)
        const conflictPaths = new Set(this.stateDb.listConflicts().map((conflict) => conflict.localRelPath));
        const inConflict = recordsUnder
            .filter((item) => this.inQueuedConflict(item.localRelPath, item, conflictPaths))
            .map((item) => item.localRelPath);
        const syncedUid = new Map(
            recordsUnder.filter((item) => !inConflict.includes(item.localRelPath)).map((item) => [item.localRelPath, item.nodeUid]),
        );
        const hidden = this.policy.hiddenWithin(relPath);
        // Everything that never was on this computer, with every folder above it up to the deleted one
        const holdsCloudOnly = new Set<string>();
        const markWithAncestors = (from: string) => {
            let p = from;
            while (!holdsCloudOnly.has(p)) {
                holdsCloudOnly.add(p);
                const slash = p.lastIndexOf('/');
                if (p === relPath || slash === -1) {
                    break;
                }
                p = p.slice(0, slash);
            }
        };
        for (const entry of entries) {
            if (syncedUid.get(entry.relPath) !== entry.uid || hidden.some((h) => isWithin(entry.relPath, h))) {
                markWithAncestors(entry.relPath);
            }
        }
        for (const folder of holdsDocs) {
            markWithAncestors(folder);
        }
        if (this.options.backup && !(await this.backupRootThere())) {
            return; // As for a file above
        }
        if (!holdsCloudOnly.has(relPath)) {
            // Look again, as listing took a while: only while the record is still there and the folder still missing
            if (this.stateDb.getItemByPath(relPath)?.nodeUid === remoteNode.uid && (await this.knownGone(relPath))) {
                await this.trashRemoteNodeForDeletedLocal(relPath, remoteNode);
            }
            return;
        }

        // The topmost items that had local copies, along with everything in them (parents come before children)
        const trashRoots: RemoteIndexEntry[] = [];
        const rootPaths = new Set<string>();
        const underARoot = (p: string) => {
            for (let slash = p.lastIndexOf('/'); slash > 0; slash = p.lastIndexOf('/', slash - 1)) {
                if (rootPaths.has(p.slice(0, slash))) {
                    return true;
                }
            }
            return false;
        };
        for (const entry of entries) {
            if (!holdsCloudOnly.has(entry.relPath) && !underARoot(entry.relPath)) {
                trashRoots.push(entry);
                rootPaths.add(entry.relPath);
            }
        }
        const resolved: Array<{ relPath: string; node: NodeEntity }> = [];
        for (const entry of trashRoots) {
            const node = await this.sdk.getNode(entry.uid).catch(() => null);
            if (node) {
                resolved.push({ relPath: entry.relPath, node });
            }
        }
        if (this.options.backup && !(await this.backupRootThere())) {
            return; // Asked again, as looking those up took a while
        }
        // As for any trash, and checked last: only while the record is still there and the local item still missing
        const toTrash: Array<{ relPath: string; node: NodeEntity }> = [];
        for (const item of resolved) {
            if (
                this.stateDb.getItemByPath(item.relPath)?.nodeUid === item.node.uid &&
                (await this.knownGone(item.relPath))
            ) {
                toTrash.push(item);
            }
        }
        if (toTrash.length > 0) {
            await this.trashRemoteNodesForDeletedLocal(toTrash);
        }
        if (!(await this.knownGone(relPath)) || this.deletesUncertain(relPath)) {
            return; // Back meanwhile, or not known to be gone after all: the next pass syncs what is there
        }
        // Online-only from now on: no records, so nothing below reads as deleted later, and not pinned, so it isn't
        // downloaded again
        this.stateDb.removeItemByPath(relPath);
        this.endConflictsAsKeepRemote(inConflict);
        if (this.policy.isPinned(relPath) || this.policy.hasPinnedBelow(relPath)) {
            this.policy.setPin(remoteNode.uid, 'unpinned', true);
        }
        this.stateDb.logActivity({
            action: 'sync',
            localRelPath: relPath,
            details:
                'Deleted on this computer, so only what was downloaded went to Proton Drive Trash; the folder stays in Proton Drive, online only, with the items that were never on this computer',
        });
    }

    // Several locally deleted items in one trash call; each one that went loses its records and its index entries.
    private async trashRemoteNodesForDeletedLocal(items: Array<{ relPath: string; node: NodeEntity }>): Promise<void> {
        if (this.deletesUncertain(items.map((item) => item.relPath).join(', '))) {
            return;
        }
        // A batch can span several awaited lookups. The disk may have returned after an earlier lookup missed.
        if (this.stateDb.getMeta(BACKING_DIR) !== null && items.some(({ relPath }) => this.localItemExists(relPath))) return;
        const byUid = new Map(items.map((item) => [item.node.uid, item]));
        try {
            for await (const res of this.sdk.trashNodes(items.map((item) => item.node))) {
                const item = byUid.get(res.uid);
                if (!item) {
                    continue;
                }
                if (!res.ok && !(await this.alreadyTrashed(res.uid, res.error))) {
                    this.logger.warn(`Failed to trash remote node for ${item.relPath}: ${res.error}`);
                    continue;
                }
                this.recentOwnChanges.noteTrashed(res.uid);
                this.stateDb.removeItemByPath(item.relPath);
                this.stateDb.logActivity({
                    action: 'trash-remote',
                    localRelPath: item.relPath,
                    details: 'Moved remote item to Proton Drive Trash after local deletion',
                });
                this.index.removeSubtree(res.uid);
            }
        } catch (error: unknown) {
            this.logger.warn(`Failed to trash remote nodes for ${items.map((item) => item.relPath).join(', ')}: ${error}`);
        }
    }

    // Writes a sync record for work that began when `since` removals of local copies had finished (see observingLocal).
    // Work that looked at a file before Free up space, Hide or a cloud delete removed it, or before a cloud rename moved
    // its folder away (an upload, a download, a hash), can finish after that, and a record left without its file reads
    // as the user deleting it, which trashes the cloud copy. So the record is not written for a path:
    // - that a running removal has taken away (dropped its record, or moved away the subtree it is in): its file is
    //   about to go, or has gone;
    // - that a removal finished since the work began took away, if it is still gone.
    // Anything else is written as usual, a missing file included: that is the user deleting or renaming it while it
    // synced, which the next look at it takes to the cloud. Checked and written with nothing able to run in between.
    // Says whether it wrote the record.
    private recordSynced(item: Omit<SyncedItemRecord, 'updatedAt'>, since: number): boolean {
        // A transfer can finish after the storage disk went away. Never record a file on a different disk or
        // signal a concurrent user deletion to the upload's caller.
        const unavailable = storageProblem(this.stateDb);
        if (unavailable) throw new Error(unavailable);
        const relPath = item.localRelPath;
        for (const takenAway of this.runningRemovals) {
            if (isTakenAway(takenAway, relPath)) {
                return false;
            }
        }
        if (
            this.removalBatches.some((batch) => batch.n > since && isTakenAway(batch.takenAway, relPath)) &&
            !this.localItemExists(relPath)
        ) {
            return false;
        }
        if (item.type === 'file') {
            // The version its record (else the drive's edit baseline) held is replaced: Proton Drive answering with it for
            // a while is a late answer (#567)
            const atPath = this.stateDb.getItemByPath(relPath);
            const before = atPath?.nodeUid === item.nodeUid ? atPath : this.stateDb.getItemByNodeUid(item.nodeUid);
            const edit = before ? null : this.stateDb.getEditBaseline(relPath);
            const was: CloudVersion | null =
                before?.type === 'file'
                    ? { sha1: before.remoteSha1, mtimeMs: before.remoteMtimeMs, size: before.size }
                    : edit?.nodeUid === item.nodeUid
                      ? edit
                      : null;
            if (was) {
                this.recentOwnChanges.noteRecorded(item.nodeUid, was, { sha1: item.remoteSha1, mtimeMs: item.remoteMtimeMs, size: item.size });
            }
        }
        this.folderReplaced(); // Of a file in another folder, it is held once the right one is back, not trashed (#714)
        this.stateDb.upsertItem(item);
        if (item.type === 'folder' && !isProvisional(item.nodeUid)) {
            this.stateDb.setParentOfChildren(relPath, item.nodeUid);
        }
        // Synced: whatever conflict it was in is over, and a keep-both of it left unfinished with it (see keepBoth)
        this.keepBothCopies.delete(relPath);
        this.clearPendingUpload(relPath);
        this.forgetFailure(relPath);
        return true;
    }

    // Whether a rename or delete through the drive since `since` took the item at this path away, or put another there
    // (renamed onto it, or into a folder above it)
    private driveTouched(relPath: string, since: number): boolean {
        const changes = [
            ...this.removalBatches.filter((batch) => batch.n > since).map((batch) => batch.takenAway),
            ...this.runningRemovals,
        ];
        return changes.some(
            ({ drive }) => drive !== undefined && (isWithin(relPath, drive.from) || (drive.to !== null && isWithin(relPath, drive.to))),
        );
    }

    // Where a rename or delete through the drive took an item that work begun when `since` removals had finished was
    // about: its path now (following renames in order), null when deleted (or replaced by the user), undefined when no
    // drive change took it (Free up space, Hide or a cloud delete may have).
    private driveDestination(relPath: string, since: number): string | null | undefined {
        const changes = [
            ...this.removalBatches.filter((batch) => batch.n > since).map((batch) => batch.takenAway),
            ...this.runningRemovals,
        ];
        let current = relPath;
        let moved = false;
        for (const { drive } of changes) {
            if (!drive || !isWithin(current, drive.from)) {
                continue;
            }
            if (drive.to === null) {
                return null;
            }
            current = drive.to + current.slice(drive.from.length);
            moved = true;
        }
        return moved ? current : undefined;
    }

    // A node that work begun before a rename or delete through the drive just made in Proton Drive, for an item that
    // is no longer at its path (its record was refused): left alone, it would come back as a stray copy. It follows the
    // item, recorded at its new path with a journalled rename or move; or goes to the trash with it when the item was
    // deleted or replaced by the user (or, for a file, when its new place already holds another copy). A node taken
    // away by anything else (Free up space, Hide, a cloud delete) is left as before.
    private adoptStrayNode(relPath: string, item: Omit<SyncedItemRecord, 'updatedAt'>, since: number): void {
        const now = this.driveDestination(relPath, since);
        if (now === undefined || (now !== null && matchesIgnorePatterns(now, this.stateDb.getSettings().ignorePatterns))) {
            return;
        }
        const follows = now !== null && !this.stateDb.getItemByPath(now) && this.localItemExists(now);
        if (!follows && now !== null && item.type === 'folder') {
            this.logger.warn(`A folder made in Proton Drive for ${relPath} was left there: ${now} already has its own`);
            return;
        }
        try {
            this.stateDb.connection.transaction(() => {
                if (follows) {
                    // Its record's cloud parent is where the move puts it, as renameItemPath does (#103)
                    this.folderReplaced(); // As in recordSynced
                    this.stateDb.upsertItem({ ...item, localRelPath: now, parentNodeUid: this.cloudParentOf(now) ?? item.parentNodeUid });
                    this.journal.enqueue({
                        kind: parentOf(relPath) === parentOf(now) ? 'rename' : 'move',
                        nodeUid: item.nodeUid,
                        toPath: now,
                        fromPath: relPath,
                    });
                } else {
                    this.journal.enqueue({ kind: 'trash', nodeUid: item.nodeUid, path: relPath });
                }
                this.applyPendingOpsToIndex();
            })();
        } catch (error: unknown) {
            this.logger.warn(`Could not follow up ${relPath} in Proton Drive after it was renamed or deleted: ${error}`);
            return;
        }
        this.clearPendingUpload(follows ? now : relPath);
        void this.replayRemoteOps();
    }

    // A folder of this computer that Proton Drive now has (made for it, or found there under its name): recorded, so it
    // is known as synced (a rename of it then renames it there too), and put in the remote index. One made now for a
    // folder that a rename or delete through the drive took away meanwhile is followed up (see adoptStrayNode).
    private recordFolderMadeFor(relPath: string, folder: NodeEntity, created: boolean, since: number): void {
        this.indexCreatedFolder(folder, relPath);
        if (this.stateDb.getItemByPath(relPath)) {
            return;
        }
        const local = lstatSync(this.localPath(relPath), { throwIfNoEntry: false });
        const item: Omit<SyncedItemRecord, 'updatedAt'> = {
            localRelPath: relPath,
            nodeUid: folder.uid,
            parentNodeUid: folder.parentUid ?? null,
            type: 'folder',
            localSha1: null,
            remoteSha1: null,
            localMtimeMs: local?.mtimeMs ?? 0,
            remoteMtimeMs: folder.modificationTime.getTime(),
            size: 0,
            syncStatus: 'synced',
            lastError: null,
        };
        if ((!local?.isDirectory() || !this.recordSynced(item, since)) && created) {
            this.adoptStrayNode(relPath, item, since);
        }
    }

    // Any failure to look (ENOTDIR, EACCES, …) counts as gone: this only ever decides against writing a record. A path
    // that could lead outside the local root throws (#536).
    private localItemExists(relPath: string): boolean {
        const fullPath = this.localPath(relPath);
        try {
            return lstatSync(fullPath, { throwIfNoEntry: false }) !== undefined;
        } catch {
            return false;
        }
    }

    // Whether an item is gone from here for certain: one that can't be looked at (EACCES, EIO) isn't
    private goneFromHere(relPath: string): boolean {
        try {
            return lstatSync(this.localPath(relPath), { throwIfNoEntry: false }) === undefined;
        } catch (error: unknown) {
            return saysGone(error);
        }
    }

    // Runs work that looks at local files and may record them, giving it the count of finished removals to pass to
    // recordSynced.
    private async observingLocal<T>(work: (since: number) => Promise<T>): Promise<T> {
        const since = this.localRemovals;
        this.workSince.set(since, (this.workSince.get(since) ?? 0) + 1);
        try {
            return await work(since);
        } finally {
            const left = (this.workSince.get(since) ?? 1) - 1;
            if (left > 0) {
                this.workSince.set(since, left);
            } else {
                this.workSince.delete(since);
            }
            this.pruneRemovalBatches();
        }
    }

    // A batch matters only to work that began before it ended
    private pruneRemovalBatches(): void {
        const oldest = this.workSince.size > 0 ? Math.min(...this.workSince.keys()) : Number.POSITIVE_INFINITY;
        if (this.removalBatches.length > 0) {
            this.removalBatches = this.removalBatches.filter((batch) => batch.n > oldest);
        }
    }

    // Runs a removal of local copies. Its `drop` drops a record just before the file goes, noting the path for
    // recordSynced and keeping the record so that one whose file stayed after all can be put back with `putBack`.
    // `dropSubtree` notes a whole subtree whose local copy moved away, dropping any record left in it (none put back).
    private async whileRemoving<T>(
        removal: (records: {
            drop(relPath: string): void;
            dropSubtree(relPath: string): void;
            noteSubtree(relPath: string): void;
            putBack(stayed: string[]): Promise<void>;
        }) => Promise<T>,
        drive?: DriveChange,
    ): Promise<T> {
        const takenAway: TakenAway = { paths: new Set(), subtrees: new Set(), drive };
        this.runningRemovals.add(takenAway);
        try {
            return await removal(this.recordDropper(takenAway));
        } finally {
            this.runningRemovals.delete(takenAway);
            this.localRemovals += 1;
            if (takenAway.paths.size > 0 || takenAway.subtrees.size > 0) {
                this.removalBatches.push({ n: this.localRemovals, takenAway });
            }
            this.pruneRemovalBatches();
        }
    }

    private existsLocally(relPath: string): Promise<boolean> {
        return lstat(this.localPath(relPath)).then(
            () => true,
            () => false,
        );
    }

    // Whether an item is known to be gone from here: what can't be looked at (no permission, an I/O error of a disk or
    // network share dropping out) is not
    private knownGone(relPath: string): Promise<boolean> {
        return lstat(this.localPath(relPath)).then(() => false, saysGone);
    }

    // Whether an item missing here can't be told from the folder itself having gone while a pass or a change was under way
    // (a disk unmounted, the folder moved away): every file missing holds, as at the start of a pass (see filesGone), and
    // so does a folder replaced by another one. Asked last, right before anything goes to the Proton Drive trash for
    // having been deleted here (#714).
    private deletesUncertain(what: string): boolean {
        if (this.cloudRootGone !== null) {
            this.logger.warn(`Not trashing ${what}: ${this.cloudRootGone}`);
            return true;
        }
        if (!this.filesGone(true) && !this.folderReplaced()) {
            return false;
        }
        this.logger.warn(`Not trashing ${what}: the folder it was in is missing, or was replaced by another one`);
        return true;
    }

    // Whether the local root is no longer the folder the last pass began with: gone, an unmounted disk's mount point, one
    // made anew. That says nothing about what was in the other one, so what is missing from it is held back until a pass
    // has looked, and then held for the user (see heldBack, lookAfterHold).
    private folderReplaced(): boolean {
        const root = this.localRoot();
        if (this.passRoot === undefined) {
            const saved = this.stateDb.getMeta(PASS_ROOT);
            this.passRoot = saved === null ? null : (JSON.parse(saved) as { root: string; id: FolderIdentity | null });
        }
        if (this.passRoot?.root !== root || sameFolder(this.passRoot.id, folderIdentity(root))) {
            return false;
        }
        if (this.stateDb.getMeta(FILES_HOLD) === null && this.stateDb.recordedTopLevelNames().length > 0) {
            this.logger.warn(`The folder ${root} is missing, or was replaced by another one, since the last sync began`);
            this.stateDb.setMeta(FILES_HOLD, JSON.stringify({ root, names: [] }));
        }
        return true;
    }

    private async handleLocalFileChange(relPath: string): Promise<void> {
        this.noteLocalChangePending(relPath);
        this.stateEvents.touch(relPath); // a new file shows as waiting to upload; a removed one goes
        this.failingItems.delete(relPath); // Changed here: the next pass looks at it again at once
        if (this.nameTakenAbove(relPath)) {
            return; // Its folder can't be made in Proton Drive: said once, for the folder
        }
        // A report for a path whose look hasn't started yet joins it: it will see the file as it is when it runs
        const waiting = this.localWaiting.get(relPath);
        if (waiting) {
            return waiting;
        }
        const look = (async () => {
            // One already running for the path is waited for before a turn is taken, not while holding one: a file busy
            // uploading would otherwise hold every turn and keep all other changes waiting (#90)
            await this.localQueue.get(relPath)?.catch(() => {});
            // A few at a time: a large folder copied in reports thousands of files within milliseconds, and each hashes
            // and uploads (#90). The stop, hold and sign-in checks come once its turn has come: they may have changed
            await this.localChangeSlots.run(async () => {
                if (this.localWaiting.get(relPath) === look) {
                    this.localWaiting.delete(relPath); // Started: a report from now on is for a later look
                }
                if (this.stopped || this.holding() || !this.auth.isLoggedIn() || !(await this.verifyAccount())) {
                    return; // Not unless the account is checked to be the records' (#35): the pass after catches up
                }
                if (this.filesGone()) {
                    return; // Not a change to sync: the files are missing from the folder (see filesGone); the pass after catches up
                }
                try {
                    await this.tracked(() => this.handleLocalFileChangeNow(relPath));
                    if (this.namesTaken.has(relPath) && !this.localItemExists(relPath)) {
                        this.forgetNamesTakenWithin(relPath);
                    }
                } catch (error: unknown) {
                    if (error instanceof FileChangedWhileUploadingError) {
                        return; // It waits to settle again (see noteChangedAsUploaded): the write that did it is reported too
                    }
                    if (!(error instanceof NameTakenError)) {
                        throw error;
                    }
                    this.nameIsTaken(error); // Said now: the pass under way may have been past it, for minutes yet
                }
            });
        })();
        this.localWaiting.set(relPath, look);
        try {
            await look;
        } finally {
            if (this.localWaiting.get(relPath) === look) {
                this.localWaiting.delete(relPath);
            }
        }
    }

    private async handleLocalFileChangeNow(relPath: string): Promise<void> {
        const settings = this.stateDb.getSettings();
        if (settings.paused) {
            return;
        }
        if (
            matchesIgnorePatterns(relPath, settings.ignorePatterns) ||
            this.policy.hiddenBy(relPath)?.hide === 'hidden' ||
            (this.stateDb.nameHeld(relPath) && !this.stateDb.getItemByPath(relPath))
        ) {
            // A copy held after a rename to a name that can't be one here, or what is new in it, waits for the user (#541)
            this.clearPendingUpload(relPath);
            return;
        }

        await this.availabilityRun;
        // Looked at again: a hide may have finished meanwhile. One still waiting syncs local changes as usual.
        if (this.policy.hiddenBy(relPath)?.hide === 'hidden') {
            this.clearPendingUpload(relPath);
            return;
        }
        // A rename, move or delete through the drive that Proton Drive hasn't got yet is about it: left to the sync after
        // that, as an upload now could land on the old item, which still has this name there
        if (this.awaitsRemoteOp(relPath)) {
            return;
        }
        // Every look already running for the path first, one after another: looks that found the same one running would
        // otherwise all go on together once it ends (#108). Nothing awaits between the last check and taking the place
        let waited = false;
        for (let running = this.localQueue.get(relPath); running; running = this.localQueue.get(relPath)) {
            waited = true;
            await running.catch(() => {});
        }
        // Waited out earlier looks, possibly many: what was checked above may have changed meanwhile
        if (
            waited &&
            (this.stopped || this.holding() || this.policy.hiddenBy(relPath)?.hide === 'hidden' || this.awaitsRemoteOp(relPath))
        ) {
            if (this.policy.hiddenBy(relPath)?.hide === 'hidden') {
                this.clearPendingUpload(relPath);
            }
            return;
        }

        const task = this.observingLocal(async (since) => {
            const fullPath = this.localPath(relPath);
            const symlinkRel = this.symlinkIn(relPath);
            if (symlinkRel !== null) {
                this.forgetSettling(relPath);
                this.clearPendingUpload(relPath);
                this.noteSkippedSymlink(symlinkRel);
                return;
            }
            // One that can't be looked at isn't gone: the error is logged, and the next pass looks again
            const st = await lstat(fullPath).catch((error: unknown) => {
                if (saysGone(error)) return null;
                throw error;
            });
            const dbRecord = this.stateDb.getItemByPath(relPath);

            if (!st?.isFile()) {
                this.forgetSettling(relPath);
            } else if (this.stateDb.getCutShort(relPath)) {
                // Cut short by the drive's disk guard (#300): held until the user decides, with no wait to settle, as it
                // isn't uploaded either way; a sync pass sees a change in Proton Drive
                this.clearPendingUpload(relPath);
                return;
            } else if (
                dbRecord?.type === 'file' &&
                dbRecord.syncStatus === 'synced' &&
                !changedSinceRecord(st, dbRecord) &&
                notWrittenSince(st, dbRecord)
            ) {
                // As it was recorded, and not written since (a spurious report, an app opening it read-write): nothing here
                // to upload, so no hash and no look at Proton Drive; a sync pass compares it with the cloud (#89). The ctime
                // is the system's, set by every write, so an edit that keeps the size and puts the old mtime back (a
                // container, cp -p, touch -r) still goes on to be hashed and uploaded
                this.clearPendingUpload(relPath);
                return;
            } else if ((changedSinceRecord(st, dbRecord) || this.beingReplaced(relPath)) && this.stillBeingWritten(relPath, st)) {
                return; // Looked at again once it has stayed as it is (one being replaced through the drive, once closed)
            }

            if (!st) {
                this.clearPendingUploadsWithin(relPath);
                // Not a delete of this item: every file is missing from the folder; or the files came back after a hold
                // and no pass has looked at what is still missing yet (a copy cancelled part-way removes what it wrote)
                if (this.filesGone() || this.folderReplaced() || this.heldBack(relPath)) {
                    return;
                }
                if (this.options.backup && !(await this.backupRootThere())) {
                    return; // Never trashed in a folder moved elsewhere in Proton Drive
                }
                // Local item was deleted: an edit baseline there stands for nothing any more, nor a hold of what was cut
                // short (#300)
                this.stateDb.dropEditBaselines(relPath);
                this.stateDb.dropCutShort(relPath);
                if (dbRecord) {
                    try {
                        const remoteNode = await this.sdk.getNode(dbRecord.nodeUid);
                        await this.trashForDeletedLocal(relPath, remoteNode);
                    } catch {
                        this.stateDb.removeItemByPath(relPath);
                    }
                }
                return;
            }

            const remoteMap = new Map<string, NodeEntity>();
            const parentNode = await this.ensureParentFolderNode(relPath, remoteMap, since);

            if (st.isDirectory()) {
                const held = await this.trashHold(parentNode);
                if (held) {
                    // Its folder is in the Proton Drive trash: made there, it would be recorded as synced, and the folder's
                    // removal here would take it for an unchanged copy. Left here unrecorded, which that removal keeps (#160)
                    this.logger.warn(`Not making ${relPath} in Proton Drive: ${held}`);
                    this.clearPendingUpload(relPath);
                    return;
                }
                const { node: folder, created } = await createRemoteFolder(this.sdk, parentNode, path.basename(relPath), relPath);
                this.indexCreatedFolder(folder, relPath);
                const item: Omit<SyncedItemRecord, 'updatedAt'> = {
                    localRelPath: relPath,
                    nodeUid: folder.uid,
                    parentNodeUid: parentNode.uid,
                    type: 'folder',
                    localSha1: null,
                    remoteSha1: null,
                    localMtimeMs: st.mtimeMs,
                    remoteMtimeMs: folder.modificationTime.getTime(),
                    size: 0,
                    syncStatus: 'synced',
                    lastError: null,
                };
                if (!this.recordSynced(item, since) && created) {
                    this.adoptStrayNode(relPath, item, since);
                }
                if (this.journal.hasPending()) {
                    void this.replayRemoteOps(); // A move into it may have been waiting for it
                }
            } else if (st.isFile() && dbRecord) {
                // The cloud may have moved on since the record: another device's edit that no event has brought yet, or
                // one an event brought while this file was being written (#51 left it alone then). That is a conflict,
                // decided as a sync pass decides it, never an upload over the newer version (#72); so is a conflict
                // already waiting here. Whatever can't be told from here (the node can't be looked at, is in the trash,
                // or is no longer where this file is) is left to the sync pass, never uploaded over: a node gone from
                // Proton Drive would make the upload land on whatever now has that name.
                const node = await this.sdk.getNode(dbRecord.nodeUid).catch(() => null);
                if (!(await lstat(fullPath).catch(() => null))?.isFile()) {
                    this.clearPendingUpload(relPath);
                    return; // Gone while Proton Drive was asked (freed, deleted): the next look at it decides
                }
                if (!node || node.trashTime || node.type !== NodeType.File || (await this.inTrashedFolder(node))) {
                    return;
                }
                // Moved in Proton Drive: the sync pass follows the move (#16), then compares. Where the file is now in
                // the cloud is told by the folder it is in here, not by the record's parent, which a move leaves as it was
                if (syncableName(node) !== path.posix.basename(relPath) || node.parentUid !== parentNode.uid) {
                    return;
                }
                // Read again: a sync pass may have recorded an upload of this file while Proton Drive was asked
                const record = this.stateDb.getItemByPath(relPath);
                if (!record || record.nodeUid !== node.uid) {
                    return; // Its record went, or names another node, meanwhile: a pass decided about it; the next look sees
                }
                const cloudMovedOn =
                    record.syncStatus === 'conflict' ||
                    cloudChangedSince(
                        { sha1: record.remoteSha1, mtimeMs: record.remoteMtimeMs, size: record.size },
                        {
                            sha1: node.activeRevision?.claimedDigests?.sha1 ?? null,
                            mtimeMs: (node.activeRevision?.claimedModificationTime ?? node.modificationTime).getTime(),
                            size: getClaimedSize(node) ?? record.size,
                        },
                    );
                if (cloudMovedOn) {
                    const localInfo = { isDirectory: false, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs };
                    await this.reconcileSinglePath(relPath, node, localInfo, record, remoteMap, this.stateDb.getSettings(), since);
                } else {
                    await this.uploadLocalToRemote(relPath, fullPath, parentNode, since, record.nodeUid);
                }
            } else if (st.isFile()) {
                // No record: where Proton Drive has a file of that name, it is decided as a sync pass decides it (an
                // edit of what the drive showed, with a baseline; the conflict handling otherwise), never by uploading
                // over it. Such a file found only by its upload being refused goes the same way.
                const localInfo = { isDirectory: false, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs };
                const there =
                    (await this.cloudFileAt(relPath)) ?? (await this.uploadNewFile(relPath, fullPath, parentNode, since));
                if (there) {
                    const now = this.stateDb.getSettings();
                    const dbRecordNow = this.recordOf(relPath, there.uid); // Recorded meanwhile, by a pass
                    await this.reconcileSinglePath(relPath, there, localInfo, dbRecordNow, remoteMap, now, since);
                }
            } else {
                // Neither a regular file nor a directory (e.g. symlink): never uploaded
                this.clearPendingUpload(relPath);
            }
        });

        this.localQueue.set(relPath, task);
        try {
            await task;
        } finally {
            if (this.localQueue.get(relPath) === task) {
                this.localQueue.delete(relPath); // Only its own place, should another look ever have taken it
            }
        }
    }

    // Whether a local file that changed is still being written, by what it was at earlier looks (#51): its size and
    // times must stay the same for a while (SETTLE_QUIET_MS, longer each time it is seen changing again) before it
    // uploads. Until then it is left alone, and looked at again (as the watcher reports a change) once it should have
    // settled. A file whose ctime (set by the system as it changes, unlike an mtime, which cp -a or rsync can put
    // anywhere) is older than that has settled already: such files (edited while the daemon was down, say) upload at the
    // first look, without a wait each. A file that keeps changing is let through anyway once it has for
    // SETTLE_MAX_WAIT_MS, and then at most that often: it uploads as it is (a change during the upload uploads again),
    // and its path is never kept from syncing for long. A file let through stays so while it is as it was then, so the
    // look after the one that settled it (as handling it goes on) never waits again.
    // Through the virtual drive, the drive helper says which files are open for writing (#64; see writingMarks). One
    // being replaced is held until its last writer closes it (driveClosed), however long that takes: no 2-minute
    // exception, since a copy cut short after that must not have replaced what Proton Drive has. One edited in place
    // waits as above, except that going quiet doesn't let it through: until it is closed it uploads only once it has
    // changed for SETTLE_MAX_WAIT_MS, and then at most that often. Once closed, either settles as any other file.
    // One written to upload after upload waits longer, both ways (#702; see settleWaits); going quiet for that long lets
    // it through even while it is open for editing in place, as it may stay open for days.
    private stillBeingWritten(relPath: string, st: Stats): boolean {
        const { quietMs: baseQuietMs, maxQuietMs, maxWaitMs } = this.settleWaits(relPath);
        const now = this.settleNow();
        const seen = seenAs(st);
        const mark = this.liveWritingMark(relPath);
        if (mark?.replacing) {
            // Looked at again meanwhile, so that it settles as any other once the mark is gone without a close. It
            // keeps the run of changes it was in before this writing began (written in sessions more often than it
            // settles: see settleClosed)
            const held = this.settlingFiles.get(relPath);
            const heldRunMs =
                !held || held.settled ? null : held.heldRunMs !== undefined ? held.heldRunMs : Math.max(now - held.changingSince, 0);
            this.forgetSettling(relPath);
            const cancel = this.scheduleLook(relPath, baseQuietMs > 0 ? baseQuietMs : SETTLE_QUIET_MS);
            this.settlingFiles.set(relPath, { seen, since: now, quietMs: baseQuietMs, changingSince: now, settled: false, heldRunMs, cancel });
            return true;
        }
        if (baseQuietMs <= 0) {
            return false;
        }
        for (const [rel, entry] of this.settlingFiles) {
            if (entry.settled && now - entry.since > SETTLED_KEPT_MS) {
                this.settlingFiles.delete(rel); // Long settled: its ctime says so by now
            }
        }
        let earlier = this.settlingFiles.get(relPath);
        if (earlier?.heldRunMs !== undefined) {
            // Held by a replacing mark that went without a close (it lapsed: the helper died; the helper started again;
            // a rename replaced the file): it settles over from now, by the settle clock, never let through as having
            // changed for SETTLE_MAX_WAIT_MS, nor as quiet since a look while it was held. Its ctime still counts, by the
            // system clock: a file not written for SETTLE_QUIET_MS is quiet at the first look (a helper that died
            // mid-copy left it so: accepted, see the design)
            this.forgetSettling(relPath);
            earlier = undefined;
        }
        if (earlier?.settled && earlier.seen === seen) {
            if (earlier.forced && (now - earlier.since >= earlier.quietMs || Date.now() - st.ctimeMs >= earlier.quietMs)) {
                earlier.forced = false; // Let through while it changed, and quiet since: settled after all
            }
            return false;
        }
        earlier?.cancel();
        // A file let through that changes again starts over
        const ongoing = earlier && !earlier.settled ? earlier : null;
        const same = ongoing?.seen === seen;
        const quietMs = !ongoing
            ? baseQuietMs
            : same
              ? ongoing.quietMs
              : Math.min(ongoing.quietMs * 2, maxQuietMs);
        const since = ongoing && same ? ongoing.since : now;
        const changingSince = ongoing?.changingSince ?? now;
        // ctime is by the system clock: so is Date.now(), whatever clock the looks are timed by
        const quiet = now - since >= quietMs || Date.now() - st.ctimeMs >= quietMs;
        // Open for writing in place through the drive (mark, not replacing): quiet doesn't let it through
        const inPlace = mark !== undefined && (this.changedAsUploaded.get(relPath) ?? 0) < 2;
        if ((quiet && !inPlace) || now - changingSince >= maxWaitMs) {
            this.settlingFiles.set(relPath, { seen, since: now, quietMs, changingSince: now, settled: true, forced: !quiet, cancel: () => {} });
            return false;
        }
        const lookAt = inPlace ? changingSince + maxWaitMs : Math.min(since + quietMs, changingSince + maxWaitMs);
        const cancel = this.scheduleLook(relPath, lookAt - now);
        this.settlingFiles.set(relPath, { seen, since, quietMs, changingSince, settled: false, cancel });
        return true;
    }

    // How long a changed file must stay as it is before it uploads, at first and at most, and how long it can keep changing
    // before it uploads anyway (see stillBeingWritten): longer for one written to upload after upload (#702)
    private settleWaits(relPath: string): { quietMs: number; maxQuietMs: number; maxWaitMs: number } {
        const settle = this.options.settle ?? {};
        const quietMs = settle.quietMs ?? SETTLE_QUIET_MS;
        const maxQuietMs = settle.maxQuietMs ?? SETTLE_MAX_QUIET_MS;
        const maxWaitMs = settle.maxWaitMs ?? SETTLE_MAX_WAIT_MS;
        const doublings = (this.changedAsUploaded.get(relPath) ?? 0) - 1;
        if (doublings < 1 || quietMs <= 0) {
            return { quietMs, maxQuietMs, maxWaitMs };
        }
        const longerQuietMs = Math.min(maxQuietMs * 2 ** doublings, CHANGING_MAX_QUIET_MS);
        return { quietMs: longerQuietMs, maxQuietMs: longerQuietMs, maxWaitMs: Math.min(maxWaitMs * 2 ** doublings, CHANGING_MAX_WAIT_MS) };
    }

    // The clock the waits of files still being written are timed by (see stillBeingWritten; tests move it on)
    private settleNow(): number {
        return (this.options.settle?.now ?? Date.now)();
    }

    // Looks at a local file again after delayMs by the settle clock (see stillBeingWritten); answers what calls it off
    private scheduleLook(relPath: string, delayMs: number): () => void {
        return this.scheduleSettling(() => this.lookAgain(relPath), delayMs);
    }

    // Runs a look at a settling file after delayMs by the settle clock; answers what calls it off
    private scheduleSettling(run: () => Promise<void>, delayMs: number): () => void {
        const schedule =
            this.options.settle?.schedule ??
            ((run: () => Promise<void>, delayMs: number) => {
                const timer = setTimeout(() => void run(), delayMs);
                timer.unref?.(); // Never what keeps a one-off run (the CLI's sync) going
                return () => clearTimeout(timer);
            });
        return schedule(run, delayMs);
    }

    // Looks at a local file again, once written, counted among the running looks (which waitForRunningLooks and
    // holdForMove wait for). The promise never rejects.
    private lookAgain(relPath: string): Promise<void> {
        const look = this.handleLocalFileChange(relPath).catch((error: unknown) => {
            this.logger.warn(`Could not look at ${relPath} again once written: ${error}`);
        });
        this.runningLooks.add(look);
        return look.finally(() => {
            this.runningLooks.delete(look);
        });
    }

    // The clock the drive's marks are timed by (see writingMarks): the monotonic one, which a suspend doesn't move (as
    // performance.now() is in Bun: CLOCK_MONOTONIC); tests move it on
    private markNow(): number {
        const settle = this.options.settle;
        return (settle?.markNow ?? settle?.now ?? (() => performance.now()))();
    }

    // A file's mark as open for writing through the drive (see writingMarks), if it has a live one: a replacing mark the
    // helper hasn't said again for DRIVE_MARK_EXPIRES_MS (by the mark clock) is gone
    private liveWritingMark(relPath: string): { replacing: boolean; at: number } | undefined {
        const mark = this.writingMarks.get(relPath);
        if (mark?.replacing && this.markNow() - mark.at > DRIVE_MARK_EXPIRES_MS) {
            this.writingMarks.delete(relPath);
            return undefined;
        }
        return mark;
    }

    // Whether a file is being replaced through the drive right now: never uploaded while it is (see stillBeingWritten)
    private beingReplaced(relPath: string): boolean {
        return this.liveWritingMark(relPath)?.replacing === true;
    }

    // For a one-off sync (the CLI's): waits, up to timeoutMs, for the files still being written to settle and be looked
    // at again. Answers how many are still waiting. A look already running when the time is up (an upload, say) is
    // waited for without limit, as a sync pass's upload is.
    async waitForSettling(timeoutMs: number): Promise<number> {
        const deadline = Date.now() + timeoutMs;
        const waiting = () => [...this.settlingFiles.values()].filter((entry) => !entry.settled).length;
        while ((waiting() > 0 || this.runningLooks.size > 0) && Date.now() < deadline) {
            await Bun.sleep(Math.min(100, deadline - Date.now()));
        }
        await Promise.all(this.runningLooks);
        return waiting();
    }

    // Waits for the looks at settling files that are running now (after stop(), before the database is closed), up to
    // timeoutMs if given. Answers whether none is still running.
    async waitForRunningLooks(timeoutMs?: number): Promise<boolean> {
        const running = Promise.all(this.runningLooks);
        if (timeoutMs === undefined) {
            await running;
            return true;
        }
        return settlesWithin(running, timeoutMs);
    }

    // Whether a node sits in a folder that is in the Proton Drive trash (trashing a folder marks only the folder), up to
    // the root of My files. When that can't be told, it counts as in one: the caller leaves the item to the sync pass.
    private async inTrashedFolder(node: NodeEntity): Promise<boolean> {
        const root = await this.getRootFolder().catch(() => null);
        if (!root) {
            return true;
        }
        const seen = new Set<string>();
        for (let uid = node.parentUid; uid && uid !== root.uid; ) {
            if (seen.has(uid)) {
                return true;
            }
            seen.add(uid);
            const folder = await this.sdk.getNode(uid).catch(() => null);
            if (!folder || folder.trashTime) {
                return true;
            }
            uid = folder.parentUid;
        }
        return false;
    }

    // Whether a file was let through only because it kept changing for SETTLE_MAX_WAIT_MS, and hasn't gone quiet since:
    // it uploads as it is, but anything that would replace it (keep-both downloading the cloud version) waits (#70)
    private stillChangingWhenLetThrough(relPath: string): boolean {
        const entry = this.settlingFiles.get(relPath);
        return entry?.settled === true && entry.forced === true;
    }

    private forgetSettling(relPath: string): void {
        this.settlingFiles.get(relPath)?.cancel();
        this.settlingFiles.delete(relPath);
    }

    // A change to Proton Drive made in this process outside the engine, straight through the SDK (a folder made from the
    // control socket): seen as one of its own, from its start until it is over (see cloudChangesSeen)
    async changingProtonDrive<T>(change: () => Promise<T>): Promise<T> {
        this.ownChanges.began();
        try {
            return await change();
        } finally {
            this.ownChanges.ended();
        }
    }

    // Whether a node is one of this engine's: its root, or one it lists or has a record of
    knowsNode(uid: string): boolean {
        return (
            this.rootNode?.uid === uid ||
            this.stateDb.getMeta(ACCOUNT_ROOT) === uid ||
            this.index.getByUid(uid) !== null ||
            this.stateDb.getItemByNodeUid(uid) !== null
        );
    }

    // Whether a change is only of another synced folder (#514): nothing of it here, and the item is in that folder now (or,
    // deleted, was). One in a folder that no engine knows (not listed yet) is looked at by all, as it may be moving out of
    // the other folder into this one, and a move between two by both.
    private isAnothers(event: DriveEvent): boolean {
        const others = this.options.otherEngines?.();
        if (!others || !('nodeUid' in event)) {
            return false;
        }
        const parent = 'parentNodeUid' in event && event.parentNodeUid ? event.parentNodeUid : null;
        if (this.knowsNode(event.nodeUid) || (parent !== null && this.knowsNode(parent))) {
            return false;
        }
        return [...others].some((other) => other.knowsNode(parent ?? event.nodeUid));
    }

    // The user restored an earlier version of a file, from here (#733): it comes to this computer as a change made
    // elsewhere does (kept in both versions where the file here has changes that haven't synced), at once, even when this
    // computer replaced that version a moment ago
    async versionRestored(node: { uid: string; parentUid: string | null }, version: PastVersion, others: PastVersion[]): Promise<void> {
        this.recentOwnChanges.noteRestored(node.uid, version, others);
        await this.handleRemoteDriveEvent({
            type: DriveEventType.NodeUpdated,
            nodeUid: node.uid,
            parentNodeUid: node.parentUid ?? undefined,
            isTrashed: false,
            isShared: false,
            treeEventScopeId: this.ownScopeId ?? '',
            eventId: '',
        });
    }

    // Saves an earlier version of the file at relPath as a new file beside it, over nothing here or in Proton Drive, and
    // answers where (#733). It then syncs as any new file does
    async saveVersionCopy(relPath: string, node: NodeEntity, revision: Revision): Promise<string> {
        await this.refuseUntilAccountChecked();
        return this.tracked(() => this.saveVersionCopyNow(relPath, node, revision));
    }

    private async saveVersionCopyNow(relPath: string, node: NodeEntity, revision: Revision): Promise<string> {
        const refuseIfAway = () => {
            if (this.stopped || this.holding()) throw new DriveOpError('EIO', BUSY_MOVING);
            this.refuseWhileFilesGone();
            if (this.folderReplaced()) throw new DriveOpError('EIO', filesMissingMessage(this.shownPlace()));
        };
        const taken = (copy: string) => Boolean(this.index.getByPath(copy) || this.stateDb.getItemByPath(copy));
        const name = path.posix.basename(relPath);
        for (let n = 0; n < 1000; n++) {
            refuseIfAway();
            const copy = joinRel(parentOf(relPath), formatVersionCopyName(name, revision.creationTime, n));
            if (taken(copy) || (await this.existsLocally(copy))) {
                continue;
            }
            const size = Math.max(revision.claimedSize ?? 0, revision.storageSize);
            await this.roomToDownload(copy, size);
            const room = this.watchRoom();
            const result = await downloadDriveNodeToLocal({
                sdk: this.sdk,
                logger: this.logger,
                remoteNode: node,
                revision,
                forApp: true,
                localPath: this.localPath(copy),
                rootDir: this.localRoot(),
                noReplace: true,
                signal: room.signal,
                onProgress: room.onProgress,
                // Never in another folder than the one it is for, nor in the way of an item that came meanwhile
                beforePlacing: async () => {
                    refuseIfAway();
                    return !taken(copy);
                },
            })
                .catch((error: unknown) => {
                    this.noteStoppedForRoom(error, `finish saving ${copy}`, size);
                    throw error;
                })
                .finally(() => this.hydrationSizes.delete(copy));
            if (result.status === 'skipped-unsupported') {
                throw new DriveOpError('EIO', 'Proton Docs and Sheets can only be opened in the browser');
            }
            if (result.status === 'skipped-changed') {
                continue; // The name was taken as it downloaded
            }
            // At once, not once the watcher sees it: its folder may be too new to be watched yet
            void this.handleLocalFileChange(copy).catch((error: unknown) => {
                this.logger.warn(`${copy} uploads with the next sync: ${error instanceof Error ? error.message : String(error)}`);
            });
            return copy;
        }
        throw new DriveOpError('EEXIST', `No free name for a copy of ${relPath}`);
    }

    // Whether a backed-up folder's cloud folder is where it was, asked of Proton Drive now: what is deleted here goes to
    // the trash only then, never in a folder moved elsewhere there. False too when it can't be told (offline): the next
    // pass decides.
    private async backupRootThere(): Promise<boolean> {
        return this.getRootFolder({ afresh: true }).then(
            () => true,
            (error: unknown) => {
                this.logger.info(`Not looking at what was deleted here: ${error instanceof Error ? error.message : String(error)}`);
                return false;
            },
        );
    }

    private async handleRemoteDriveEvent(event: DriveEvent): Promise<void> {
        // Another tree's (a sharer's, followed for Shared with me): nothing of it is in My files (#655). Account-wide
        // events (the core scope: what is shared with the user) are the sync's as before
        if (this.ownScopeId && event.treeEventScopeId !== this.ownScopeId && event.treeEventScopeId !== CORE_SCOPE_ID) {
            return;
        }
        if (this.isAnothers(event)) {
            return;
        }
        // Counted as soon as it comes in, whatever is done with it: Proton Drive changed, so no listing fetched before it
        // is used (see freshListingAhead)
        this.cloudChangesSeen += 1;
        if (this.holding()) {
            return; // The pass after the move, at start(), catches up
        }
        if (this.options.backup && 'nodeUid' in event && event.nodeUid === this.stateDb.getMeta(ACCOUNT_ROOT)) {
            // The backed-up folder's cloud folder itself, deleted, moved or back: known at once, so that nothing more goes
            // into it, and synced again once it is there (what follows is refused while it isn't: see verifyAccount)
            await this.backupRootThere();
            await this.reconcileNow();
            return;
        }
        if (!(await this.verifyAccount())) {
            return; // The account not checked to be the records' (#35): the pass, which checks it, catches up
        }
        if (this.filesGone()) {
            return; // The pass once the files are back catches up
        }
        await this.tracked(() => this.handleRemoteDriveEventNow(event));
    }

    private async handleRemoteDriveEventNow(event: DriveEvent): Promise<void> {
        const settings = this.stateDb.getSettings();
        if (settings.paused || !this.auth.isLoggedIn()) {
            return;
        }

        if (
            event.type === DriveEventType.TreeRefresh ||
            event.type === DriveEventType.FastForward ||
            event.type === DriveEventType.SharedWithMeUpdated
        ) {
            if (event.type !== DriveEventType.SharedWithMeUpdated) {
                this.onlineOnlyCrawlDue = true; // Changes may have been missed anywhere, online-only folders included
            } else {
                try {
                    this.onSharedWithMeUpdated?.();
                } catch (e) {
                    this.logger.warn(`Shared with me: ${e instanceof Error ? e.message : String(e)}`);
                }
            }
            await this.reconcileNow();
            return;
        }

        if (event.type === DriveEventType.NodeDeleted) {
            this.forgetHeldNodes(event.nodeUid);
            this.givenUpMoves.delete(event.nodeUid);
            this.index.removeSubtree(event.nodeUid);
            this.touchDocFolders([this.docs.remove(event.nodeUid)]);
            this.unsafeNamed.remove(event.nodeUid);
            const tracked = this.stateDb.getItemByNodeUid(event.nodeUid);
            // One with a rename or move through the drive on its way is left to its replay, which keeps its local copy
            if (tracked && !this.awaitsRemoteOp(tracked.localRelPath, event.nodeUid)) {
                await this.removeAfterCloudDelete(tracked.localRelPath, 'deleted');
            }
            return;
        }

        if (event.type === DriveEventType.NodeCreated || event.type === DriveEventType.NodeUpdated) {
            if (event.isTrashed) {
                this.forgetHeldNodes(event.nodeUid);
                this.givenUpMoves.delete(event.nodeUid);
                this.index.removeSubtree(event.nodeUid);
                this.touchDocFolders([this.docs.remove(event.nodeUid)]);
                this.unsafeNamed.remove(event.nodeUid);
                const tracked = this.stateDb.getItemByNodeUid(event.nodeUid);
                if (tracked && !this.awaitsRemoteOp(tracked.localRelPath, event.nodeUid)) {
                    await this.removeAfterCloudDelete(tracked.localRelPath, 'trashed');
                }
                return;
            }

            if (event.parentNodeUid) {
                await this.indexChangeInOnlineOnlyFolder(event.parentNodeUid);
            }
            // Trigger incremental reconcile
            await this.reconcileNow();
        }
    }

    // A node is gone from Proton Drive (deleted, or moved to its trash), with everything in it: a file cut short (#300) held
    // as an edit of one of them that no record tracks (a copy over an online-only file has only an edit baseline) is held
    // on as a new file, as Proton Drive has no version of it left to put back. One a record tracks is seen to by the
    // removal that follows (see holdsAfterRemoval). Before the remote index forgets the node, which says what was in it.
    private forgetHeldNodes(nodeUid: string): void {
        const entry = this.index.getByUid(nodeUid);
        const gone = new Set([nodeUid, ...(entry ? this.index.listSubtree(entry.relPath).map((e) => e.uid) : [])]);
        for (const hold of this.stateDb.listCutShort()) {
            if (
                hold.nodeUid !== null &&
                gone.has(hold.nodeUid) &&
                this.stateDb.getItemByPath(hold.relPath)?.nodeUid !== hold.nodeUid
            ) {
                this.stateDb.holdCutShort({ ...hold, nodeUid: null });
            }
        }
    }

    // The cloud copy of a synced item is gone: deleted, or moved to the Proton Drive trash. Its local copy goes too, but
    // only where that loses nothing: unchanged synced copies are removed as Free up space removes them, each record just
    // before its file. Anything that exists only on this computer (ignored, not a regular file, new or edited) is moved
    // to the desktop Trash, and the user is told; what can't be moved there stays where it is and uploads again as a new
    // item. No record under the path is left either way: a record without its file reads as the user deleting it, which
    // would trash something in the cloud.
    // It takes its turn on availabilityRun, so it never interleaves with Free up space or Hide (whose putBack could bring
    // back a record that this then leaves without its file), and local change handling waits for it.
    private async removeAfterCloudDelete(relPath: string, reason: 'deleted' | 'trashed'): Promise<void> {
        if (relPath === '') {
            return; // Never the whole sync folder
        }
        if (this.options.backup) {
            // Gone with the whole backed-up folder, deleted in Proton Drive: that never deletes what is here (#514). When
            // it can't be told (offline), the next pass decides
            const root = await this.getRootFolder({ afresh: true }).catch((error: unknown) => {
                this.logger.info(`Not removing ${relPath} here: ${error instanceof Error ? error.message : String(error)}`);
                return null;
            });
            if (root === null) {
                return;
            }
        }
        await this.inAvailabilityRun(async () => {
            if (this.isResolvingWithin(relPath)) {
                // A conflict of it, or of something in it, is being resolved: removing it now would pull the files and
                // records out from under that. The next pass finds it gone and removes it then (#150)
                this.logger.info(`Not removing ${relPath} here yet: a conflict in it is being resolved`);
                return;
            }
            if (this.stateDb.getItemByPath(relPath)) {
                await this.removeLocalCopyAfterCloudDelete(relPath, reason);
            }
            // Otherwise dealt with meanwhile (by another removal, say): whatever is left syncs as usual
        });
    }

    private async removeLocalCopyAfterCloudDelete(relPath: string, reason: 'deleted' | 'trashed'): Promise<void> {
        const settings = this.stateDb.getSettings();
        const root = this.localRoot();
        this.watcher.suppressPath(relPath);
        const scan = await scanLocalCopies({
            syncDir: root,
            relPath,
            ignorePatterns: settings.ignorePatterns,
            stopAtFirst: false,
            isUnchangedSyncedCopy: (rel, fullPath, st) => this.isUnchangedSyncedCopy(rel, fullPath, st),
        });
        const { moved, stayed } = await this.whileRemoving(async (records) => {
            const { kept } = await removeScannedEntries({
                syncDir: root,
                entries: scan.entries,
                keep: new Set(scan.localOnly.map((item) => item.relPath)),
                mode: 'keep-changed',
                dropRecord: records.drop,
                shouldContinue: () => true, // Stopping halfway would leave synced copies behind, unrecorded, to upload
            });
            // The cloud copy is gone, so nothing under the path stays recorded, kept things included: dropped before
            // any of them is moved or removed. Every scanned path is dropped too, recorded or not, so recordSynced
            // won't record any of them while this runs, nor afterwards once it is gone: a new item still uploading
            // would otherwise be recorded after going to the desktop Trash, and taken for a local delete.
            for (const item of this.stateDb.getItemsUnder(relPath)) {
                records.drop(item.localRelPath);
            }
            for (const entry of scan.entries) {
                records.drop(entry.relPath);
            }
            return this.clearKeptAfterCloudDelete(root, relPath, scan.entries, kept);
        }).finally(() => {
            this.clearMissingPendingUploadsWithin(relPath);
            this.holdsAfterRemoval(relPath);
        });
        const told: string[] = [];
        if (moved > 0) {
            told.push(`${moved} item(s) that existed only on this computer were moved to your Trash.`);
        }
        if (stayed > 0) {
            told.push(this.keptHere(stayed, relPath));
        }
        if (told.length === 0) {
            this.stateDb.logActivity({
                action: 'delete-local',
                localRelPath: relPath,
                details:
                    reason === 'trashed'
                        ? 'Removed local item after it was moved to the Proton Drive Trash'
                        : 'Removed local item after it was deleted on Proton Drive',
            });
            return;
        }
        const notice = `${relPath} was removed from Proton Drive. ${told.join(' ')}`;
        this.stateDb.logActivity({ action: 'delete-local', localRelPath: relPath, details: notice });
        sendDesktopNotification({
            title: 'Proton Drive: items only on this computer were kept',
            body: notice,
            urgency: 'normal',
            enabled: settings.notificationsEnabled,
        });
    }

    // After a removal of what is at and under relPath (a cloud delete, a drive delete or Move to Trash), with its records
    // and its item in Proton Drive gone: the holds of files cut short (#300) that went with the rest go too, and those of
    // files that stayed here (the desktop Trash refused them, or the removal failed part-way) are held on, as new files,
    // as nothing in Proton Drive is left for them to be an edit of. Run whether the removal finished or not.
    private holdsAfterRemoval(relPath: string): void {
        this.stateDb.dropStaleCutShort((rel) => !isWithin(rel, relPath) || this.localFileExists(rel));
        for (const hold of this.stateDb.listCutShort()) {
            if (isWithin(hold.relPath, relPath) && hold.nodeUid !== null) {
                this.stateDb.holdCutShort({ ...hold, nodeUid: null });
            }
        }
    }

    // What the user is told of the items a removal kept at relPath (the desktop Trash refused them), where they see them
    // (never the virtual drive's backing store): they upload again, as new items, except files cut short (#300), which
    // stay held here until the user chooses on Home (see holdsAfterRemoval)
    private keptHere(stayed: number, relPath: string): string {
        const where = localPathIn(this.stateDb.getSettings().syncDir, relPath);
        const held = this.stateDb.listCutShort().filter((hold) => isWithin(hold.relPath, relPath)).length;
        return held === 0
            ? `${stayed} item(s) that existed only on this computer were kept at ${where} and will upload again.`
            : `${stayed} item(s) that existed only on this computer were kept at ${where}. The ${held} file(s) there that ` +
                  "weren't fully written stay on this computer until you choose what to do with them on Home; anything " +
                  'else kept will upload again.';
    }

    // Clears what a removal after a cloud delete left in relPath (see removeAfterCloudDelete), with its records already
    // dropped, and says how many things went to the desktop Trash and how many stayed.
    // - Our own downloads still being written are deleted: what they were fetching is no longer in the cloud.
    // - The topmost kept things go to the desktop Trash: one with nothing kept inside it, or a folder kept along with
    //   everything in it, but not a folder that also held removed things and stayed only for what it still holds.
    // - Folders left empty are removed, one at a time, never recursively.
    private async clearKeptAfterCloudDelete(
        root: string,
        relPath: string,
        entries: ScanEntry[],
        kept: string[],
    ): Promise<{ moved: number; stayed: number }> {
        const scannedAsFile = new Set(entries.filter((e) => e.signature.startsWith('file:')).map((e) => e.relPath));
        const isOurDownload = (rel: string) => scannedAsFile.has(rel) && isEngineTempName(path.posix.basename(rel));
        for (const rel of kept.filter(isOurDownload)) {
            await unlink(localPathIn(root, rel)).catch(() => {});
        }
        const stillKept = new Set(kept.filter((rel) => !isOurDownload(rel)));
        // The folders above `rel`, up to and including relPath (everything scanned is relPath or inside it)
        const foldersAbove = function* (rel: string) {
            for (let p = rel; p.length > relPath.length; ) {
                p = p.slice(0, p.lastIndexOf('/'));
                yield p;
            }
        };
        const holdsRemoved = new Set<string>();
        const holdsKept = new Set<string>();
        for (const entry of entries) {
            for (const folder of foldersAbove(entry.relPath)) {
                (stillKept.has(entry.relPath) ? holdsKept : holdsRemoved).add(folder);
            }
        }
        const candidates = new Set([...stillKept].filter((rel) => !holdsKept.has(rel) || !holdsRemoved.has(rel)));
        const topmost = [...candidates].filter((rel) => !Array.from(foldersAbove(rel)).some((p) => candidates.has(p)));
        let moved = 0;
        let stayed = 0;
        for (const rel of topmost.sort()) {
            const fullPath = localPathIn(root, rel);
            const st = await lstat(fullPath).catch(() => null);
            if (!st || (st.isDirectory() && (await readdir(fullPath).catch(() => null))?.length === 0)) {
                continue; // Gone meanwhile, or an empty folder: nothing in it to keep
            }
            let wasMoved = false;
            // In the virtual layout the item is in the hidden store, but the user knows it under the drive (#40)
            const shownPath = this.inBackingStore() ? localPathIn(this.stateDb.getSettings().syncDir, rel) : undefined;
            try {
                wasMoved = await this.moveToDesktopTrash(fullPath, shownPath);
            } catch {
                // Counts as not moved
            }
            if (wasMoved) {
                moved += 1;
            } else {
                stayed += 1;
            }
        }
        // Folders left empty, deepest first (kept lists what is in a folder before the folder)
        for (const rel of kept) {
            const fullPath = localPathIn(root, rel);
            if ((await lstat(fullPath).catch(() => null))?.isDirectory()) {
                await rmdir(fullPath).catch(() => {}); // Fails, as it should, while anything is still in it
            }
        }
        return { moved, stayed };
    }

    private get moveToDesktopTrash(): MoveToDesktopTrash {
        return this.options.moveToDesktopTrash ?? homeTrash();
    }

    // A synced item the cloud no longer lists at its path. Renamed or moved there, its local copy follows; deleted or
    // trashed (a listing can't tell which), or moved where its local copy can't follow (something is already there,
    // say), it goes as after a cloud delete.
    private async afterGoneFromCloudPath(relPath: string): Promise<void> {
        // Looked at again: earlier in this pass it may have been moved away already, found from its new path
        const record = this.stateDb.getItemByPath(relPath);
        if (!record) {
            return;
        }
        if (this.isResolvingWithin(relPath)) {
            // A conflict of it, or of something in it, is being resolved: the next pass decides where it went, or that it
            // went (#104, #140, #150)
            return;
        }
        const now = await this.currentRemotePath(record.nodeUid, relPath);
        if (now === undefined || now === relPath) {
            // The cloud couldn't be asked (offline, say), or still has it here after all (a listing that missed it):
            // left as it is for the next pass, as removing it could lose what that one would follow
            return;
        }
        if (now === UNSYNCABLE) {
            await this.keepAfterUnsyncableName(relPath, record.nodeUid);
            return;
        }
        if (now !== null && (await this.followRemoteMove(record.nodeUid, relPath, now))) {
            return;
        }
        await this.removeAfterCloudDelete(relPath, 'deleted');
    }

    // A synced item that Proton Drive now has under a name that can't be one on this computer, or in a folder that has one
    // (#536): renamed or moved there by someone the folder is shared with, say. Its local copy can't follow it, and it is
    // never removed for it: it stays where it is, and its records go (records before files, and no file goes), so it is
    // no longer that node's, and syncs from where it is as a new item. Both are kept; nothing here or in Proton Drive is
    // moved, deleted or trashed. In its turn on availabilityRun, like the removals, and only while its record is still
    // that node's.
    private async keepAfterUnsyncableName(relPath: string, nodeUid: string): Promise<void> {
        const kept = await this.inAvailabilityRun(async () => {
            if (this.stateDb.getItemByPath(relPath)?.nodeUid !== nodeUid) {
                return false; // Changed meanwhile: the next look decides
            }
            const type = lstatSync(this.localPath(relPath), { throwIfNoEntry: false })?.isDirectory() ? 'folder' : 'file';
            await this.whileRemoving(async (records) => {
                // Held in the same step as its records go: it never looks like a new item to upload (#541)
                this.stateDb.connection.transaction(() => {
                    records.dropSubtree(relPath);
                    this.stateDb.holdForName({ relPath, type, detectedAt: Date.now(), nodeUid });
                })();
            });
            return true;
        });
        if (!kept) {
            return;
        }
        this.logger.warn(
            `${relPath} (${nodeUid}) was renamed or moved in Proton Drive to a name that can't be one on this computer: it stays here, held until the user chooses`,
        );
        this.stateDb.logActivity({
            action: 'sync',
            localRelPath: relPath,
            details: "Renamed or moved in Proton Drive to a name that can't be used on this computer, or one that can't be decrypted: kept here, and not uploaded until you choose on Home. Nothing was deleted",
        });
    }

    // Where a node is in My files now, for one the listing of `notAt`'s folder no longer shows there: from the remote
    // index, or else from the cloud, as the index drops a node whose old folder was listed before its new one. Null when
    // it is gone (the cloud says it isn't there, or that it is trashed), or its folder is one the index doesn't hold;
    // undefined when the cloud couldn't say (offline, rate limited, unreadable). UNSYNCABLE when its name, or the name of
    // a folder above it that the index doesn't hold, can't be one on this computer (#536): it is still in Proton Drive,
    // at no path here.
    private async currentRemotePath(uid: string, notAt: string): Promise<string | null | undefined | typeof UNSYNCABLE> {
        const indexed = this.index.getByUid(uid);
        if (indexed && indexed.relPath !== notAt) {
            return relPathProblem(indexed.relPath) === null ? indexed.relPath : UNSYNCABLE;
        }
        let node: NodeEntity;
        try {
            node = await this.sdk.getNode(uid);
        } catch (error: unknown) {
            // The SDK says ValidationError when the API has no such node; failing to load one is another error
            if (error instanceof ValidationError) {
                return null;
            }
            this.logger.warn(`Could not ask Proton Drive where ${notAt} went; looking again next sync: ${error}`);
            return undefined;
        }
        if (node.trashTime) {
            return null;
        }
        const name = syncableName(node);
        if (name === null) {
            this.skipsName(node);
            return UNSYNCABLE;
        }
        const parent = node.parentUid ? this.index.getByUid(node.parentUid) : null;
        if (!parent) {
            return node.parentUid ? this.underUnsyncableName(node.parentUid) : null;
        }
        if (parent.type !== 'folder') {
            return null;
        }
        return childRel(parent.relPath, name);
    }

    // For a node in a folder the index doesn't hold: UNSYNCABLE when that folder, or one above it up to the first the
    // index holds, has a name that can't be one on this computer (#536); otherwise null, as for any folder the index
    // doesn't hold (gone from where this computer can follow); undefined when the cloud couldn't say.
    private async underUnsyncableName(folderUid: string): Promise<null | undefined | typeof UNSYNCABLE> {
        const seen = new Set<string>();
        for (let uid: string | undefined = folderUid; uid && !this.index.getByUid(uid); ) {
            if (seen.has(uid) || seen.size >= 512) {
                return null;
            }
            seen.add(uid);
            let folder: NodeEntity;
            try {
                folder = await this.sdk.getNode(uid);
            } catch (error: unknown) {
                return error instanceof ValidationError ? null : undefined;
            }
            if (folder.trashTime) {
                return null;
            }
            if (syncableName(folder) === null) {
                this.skipsName(folder);
                return UNSYNCABLE;
            }
            uid = folder.parentUid;
        }
        return null;
    }

    // A synced item renamed or moved in the cloud: its local copy moves to match, with everything in it (ignored and
    // unsynced things included), and its records with it, so nothing is downloaded again or lost. Its pin and hide flags
    // follow the node by themselves. Returns false, having moved nothing, when its local copy isn't at fromRel, something
    // is already at toRel (on disk or in the records), or toRel is no place for a local copy: hidden, ignored, or in a
    // folder the remote index doesn't hold. A folder above toRel that isn't on this computer (an online-only one) is
    // created to hold it; the next pass records it.
    // It takes its turn on availabilityRun, like the removals, so it never interleaves with one on the same items, and
    // local change handling waits for it.
    // A path that could lead outside the local root (#536) throws UnsafeLocalPathError, moving nothing: false would have
    // the caller take the item for gone.
    private async followRemoteMove(nodeUid: string, fromRel: string, toRel: string): Promise<boolean> {
        this.localPath(fromRel);
        this.localPath(toRel);
        if (fromRel === '' || toRel === '' || toRel === fromRel || toRel.startsWith(`${fromRel}/`)) {
            return false;
        }
        return this.inAvailabilityRun(async () => {
            if (
                this.stateDb.getItemByPath(fromRel)?.nodeUid !== nodeUid ||
                this.stateDb.hasItemsUnder(toRel) ||
                matchesIgnorePatterns(toRel, this.stateDb.getSettings().ignorePatterns) ||
                this.policy.hiddenBy(toRel)?.hide === 'hidden' ||
                !(await this.existsLocally(fromRel)) ||
                (await this.existsLocally(toRel))
            ) {
                return false;
            }
            const root = this.localRoot();
            const parentRel = path.posix.dirname(toRel);
            if (parentRel !== '.' && !(await this.existsLocally(parentRel))) {
                if (this.index.getByPath(parentRel)?.type !== 'folder') {
                    return false;
                }
                for (let slash = toRel.indexOf('/'); slash !== -1; slash = toRel.indexOf('/', slash + 1)) {
                    this.watcher.suppressPath(toRel.slice(0, slash));
                }
                try {
                    await ensureNoSymlinkDir(root, parentRel);
                } catch (error: unknown) {
                    this.logger.warn(`Could not make ${parentRel} to move ${fromRel} into: ${error}`);
                    return false;
                }
            }
            const symlinkRel = findSymlinkInPath(root, fromRel) ?? findSymlinkInPath(root, toRel);
            if (symlinkRel !== null) {
                this.noteSkippedSymlink(symlinkRel); // A record at or under a link goes (#578): nothing follows it
                return false;
            }
            const fromPath = localPathIn(root, fromRel);
            const toPath = localPathIn(root, toRel);
            this.watcher.suppressPath(fromRel);
            this.watcher.suppressPath(toRel);
            const moved = await this.whileRemoving(async (records) => {
                // The item and its records move together, with nothing able to run in between: neither path is ever
                // seen with a record but no file, which reads as the user deleting it. Something that appeared at toRel
                // since the look above is never replaced.
                try {
                    if (!moveWithoutReplacing(fromPath, toPath)) {
                        return false;
                    }
                } catch (error: unknown) {
                    this.logger.warn(`Could not move ${fromRel} to ${toRel} to follow Proton Drive: ${error}`);
                    return false;
                }
                // A hold of a file cut short in it goes with it (#300): left behind, the file would upload from there. So does
                // a hold of a copy kept after a rename to a name that can't be one here (#541): a collaborator renaming the
                // folder it is in would otherwise have it upload
                this.stateDb.moveCutShort(fromRel, toRel);
                this.stateDb.moveNameHolds(fromRel, toRel);
                try {
                    this.stateDb.renameItemPath(fromRel, toRel, this.cloudParentOf(toRel));
                } catch (error: unknown) {
                    this.logger.warn(`Could not move the records of ${fromRel} to ${toRel}, so it goes back: ${error}`);
                    let back = false;
                    try {
                        back = moveWithoutReplacing(toPath, fromPath);
                    } catch {
                        // Counts as not back
                    }
                    if (back) {
                        this.stateDb.moveCutShort(toRel, fromRel);
                        this.stateDb.moveNameHolds(toRel, fromRel);
                    } else {
                        // Stuck at toRel: its records can't stay at fromRel without it, so it syncs from there as new
                        records.dropSubtree(fromRel);
                        this.movePendingUploads(fromRel, toRel);
                    }
                    return false;
                }
                // Work still under way anywhere in the old subtree (a new file still uploading, say) must not record its
                // old path once done: that record would have no file
                records.dropSubtree(fromRel);
                return true;
            });
            if (moved) {
                this.movePendingUploads(fromRel, toRel);
                this.stateDb.logActivity({
                    action: 'sync',
                    localRelPath: toRel,
                    details: `Moved locally to follow a rename in Proton Drive: ${fromRel} → ${toRel}`,
                });
            }
            return moved;
        });
    }

    // The sync pass lists only the folders on this computer, and the crawl of the others runs only now and then, so a
    // change inside a folder that isn't here re-lists just that folder for the index: an item added in the cloud can
    // then be pinned at once. Hidden folders are never listed.
    private async indexChangeInOnlineOnlyFolder(parentUid: string): Promise<void> {
        const parent = this.index.getByUid(parentUid);
        if (
            !parent ||
            parent.relPath === '' ||
            parent.type !== 'folder' ||
            this.policy.hiddenBy(parent.relPath)?.hide === 'hidden' ||
            (await this.existsLocally(parent.relPath))
        ) {
            return;
        }
        try {
            const node = await this.sdk.getNode(parentUid);
            this.recordListing(node, parent.relPath, await listFolderChildren(this.sdk, node));
        } catch (error: unknown) {
            this.logger.warn(`Could not list ${parent.relPath} for the remote index: ${error}`);
        }
    }

    // Records the subtrees of folders found online-only during a pass, one after another. In the sync pass's own crawl
    // (ofPass), drive changes asked for during the pass reach Proton Drive between two listings (see indexRemoteSubtree).
    private async crawlOnlineOnly(folders: OnlineOnlyFolder[], ofPass = false): Promise<void> {
        for (const folder of folders) {
            if (this.stateDb.getSettings().paused) {
                return;
            }
            this.currentAction = `Listing /my-files/${folder.relPath}`;
            await this.indexRemoteSubtree(folder.node, folder.relPath, { replayFirst: ofPass });
        }
    }

    // Drive changes asked for while a sync pass runs (replayAfterPass) are sent from its crawl of online-only folders,
    // before the next listing, rather than once the whole crawl is over (#235). Nothing of the pass is under way then:
    // its walk is over, and no listing is on its way.
    private async replayAskedDuringPass(): Promise<void> {
        if (this.replayAfterPass) {
            this.replayAfterPass = false;
            await this.runReplay();
        }
    }

    // Renames or moves an item of My files through the virtual drive. It happens here at once (its local copy if it has
    // one, its records, and the remote index, so listings show it), and in Proton Drive from the journal of remote
    // operations (see replayRemoteOps), so it also works offline. Replacing an existing file (an editor's atomic save)
    // keeps the replaced file's identity: the new content uploads as a new revision of it, and the file that replaced it
    // goes to the Proton Drive trash if it was ever uploaded. Only a file on this computer can replace, and only a file.
    // Moving into an ignored name takes the item out of what is synced: Proton Drive keeps it where it was. With
    // noReplace, nothing that is at toRel (here or only in Proton Drive) is ever replaced.
    // With deadlineMs, a rename whose turn comes after it is refused with `Timed out waiting: <path>` (EIO), changing
    // nothing (deleteItem and truncateItem take it too).
    // Rejects with a DriveOpError: `Not found: <path>` (ENOENT), `Already exists: <path>` (EEXIST), `Hidden: <path>`
    // (EACCES), or EXDEV for an online-only file replacing another (it has no local copy to put there: mv then copies it,
    // which downloads it, and deletes it); with `Invalid path: <path>` for a path that climbs out of My files.
    async renameItem(
        fromRel: string,
        toRel: string,
        opts: { noReplace?: boolean; deadlineMs?: number } = {},
    ): Promise<void> {
        this.refuseWhileHeld();
        this.refuseWhileFilesGone();
        const from = normalizeDrivePath(fromRel);
        const to = normalizeDrivePath(toRel);
        if (from === '' || to === '') {
            throw new Error("The whole of Proton Drive can't be renamed or replaced");
        }
        if (from === to) {
            return;
        }
        if (to.startsWith(`${from}/`)) {
            throw new Error(`Can't move ${from} into itself`);
        }
        this.refusePlaceholder(from);
        this.refusePlaceholder(to);
        await this.afterResolutions([from, to], opts.deadlineMs);
        await this.inAvailabilityRun(() => {
            this.refuseWhileHeld(); // again: a move of the files may have begun while it waited
            this.inTime(opts.deadlineMs, from);
            return this.drivingAt([from, to], () => this.renameLocally(from, to, opts.noReplace === true));
        });
        void this.replayRemoteOps();
    }

    // Deletes an item of My files through the virtual drive: its local copy (everything in it, things that exist only on
    // this computer included, as the user asked), its records and its index entries go at once, and Proton Drive moves it
    // to its trash from the journal, downloading nothing. An ignored item is only ever local, so only its local copy goes.
    // With onlyIfEmpty (rmdir), only a folder that holds nothing, here or in Proton Drive, is deleted: one Proton Drive
    // has is listed there first (#435). With trash (Move to Trash through the drive), what exists only on this computer
    // (never uploaded, or changed since) goes to the desktop Trash rather than away, as after a cloud delete, and the user
    // is told.
    // Rejects with a DriveOpError: `Not found: <path>` (ENOENT), `Hidden: <path>` (EACCES), with onlyIfEmpty `Not empty:
    // <path>` (ENOTEMPTY), `Not a folder: <path>` (EIO), or EIO when the folder can't be listed in Proton Drive; without
    // either, `Is a folder: <path>` (EISDIR); or with `Invalid path: <path>`.
    async deleteItem(
        relPath: string,
        opts: { onlyIfEmpty?: boolean; trash?: boolean; deadlineMs?: number } = {},
    ): Promise<void> {
        this.refuseWhileHeld();
        const rel = normalizeDrivePath(relPath);
        if (rel === '') {
            throw new Error("The whole of Proton Drive can't be deleted");
        }
        this.refusePlaceholder(rel);
        await this.afterResolutions([rel], opts.deadlineMs);
        // An rmdir that would trash a cloud folder needs a fresh listing of it (#435). The listing is asked for between
        // two turns, never during one, and the next turn looks at the folder afresh: it may have changed meanwhile, and
        // then need a listing of another node.
        let listing: RmdirListing | null = null;
        for (let listed = 0; ; listed += 1) {
            const toList = await this.inAvailabilityRun(() => {
                this.refuseWhileHeld(); // again: a move of the files may have begun while it waited
                this.inTime(opts.deadlineMs, rel);
                return this.drivingAt([rel], () => this.deleteLocally(rel, opts.onlyIfEmpty === true, opts.trash === true, listing));
            });
            if (toList === null) {
                break;
            }
            if (listed === RMDIR_LISTINGS) {
                throw new DriveOpError('EIO', `Changed while being looked at: ${rel}`);
            }
            listing = await this.listForRmdir(toList, rel);
        }
        void this.replayRemoteOps();
    }

    // A drive rename or delete of a file being resolved, by hand or by the conflict setting (or of a folder holding one),
    // waits for that to finish: done meanwhile, it would end the conflict and drop the record under the resolution, whose
    // upload could still land (#112, #121). Waits no longer than the drive op's deadline, which then refuses it
    private async afterResolutions(paths: string[], deadlineMs?: number): Promise<void> {
        for (;;) {
            const ends = [...this.resolutionEnds].filter(([r]) => paths.some((p) => isSameOrUnder(r, p))).map(([, end]) => end);
            if (ends.length === 0) {
                return;
            }
            const left = deadlineMs === undefined ? null : deadlineMs - Date.now();
            if (left !== null && left <= 0) {
                return; // inTime refuses it
            }
            await (left === null ? Promise.all(ends) : Promise.race([Promise.all(ends), Bun.sleep(left)]));
        }
    }

    // Runs a drive rename or delete with its paths marked, so that a resolution by hand doesn't start on them meanwhile;
    // one that started since the wait above (its turn came while this one queued) refuses this one instead (#112)
    private async drivingAt<T>(paths: string[], work: () => Promise<T>): Promise<T> {
        const resolving = [...this.manualResolvingPaths, ...this.strategyResolvingPaths].find((r) =>
            paths.some((p) => isSameOrUnder(r, p)),
        );
        if (resolving !== undefined) {
            throw new DriveOpError('EIO', `Busy resolving a conflict: ${resolving}`);
        }
        for (const p of paths) {
            this.drivingPaths.set(p, (this.drivingPaths.get(p) ?? 0) + 1);
        }
        try {
            return await work();
        } finally {
            for (const p of paths) {
                const left = (this.drivingPaths.get(p) ?? 1) - 1;
                if (left > 0) {
                    this.drivingPaths.set(p, left);
                } else {
                    this.drivingPaths.delete(p);
                }
            }
        }
    }

    // Turns an online-only file into an empty local one for the virtual drive (an app opened it with O_TRUNC, or cut it
    // to nothing), downloading nothing. What the drive showed of it, its index entry, is kept as the baseline that the
    // file's new content is an edit of (see EditBaseline): a new revision of that node while the cloud still has that
    // version, the conflict handling once it doesn't. The empty file is never put over anything that appeared meanwhile.
    // Rejects with a DriveOpError: `Not found: <path>` (ENOENT) for anything but an online-only file, `Hidden: <path>`
    // (EACCES), `Already exists: <path>` (EEXIST) when it is on this computer; or with `Invalid path: <path>`.
    async truncateItem(relPath: string, opts: { deadlineMs?: number } = {}): Promise<void> {
        this.refuseWhileHeld();
        this.refuseWhileFilesGone();
        const rel = normalizeDrivePath(relPath);
        this.refusePlaceholder(rel);
        await this.inAvailabilityRun(() => {
            this.inTime(opts.deadlineMs, rel);
            return this.truncateLocally(rel);
        });
    }

    // The drive helper says a file is open for writing through the drive (#64): at its first writer, as its writing
    // turns into a replace (cut to nothing), and every 30 s while it replaces it. A file being replaced isn't uploaded
    // until its last writer closes it (driveClosed); one edited in place keeps the 2-minute rule (see stillBeingWritten).
    // Never refused, and never waits: a path that isn't one of My files changes nothing.
    driveWriting(relPath: string, replacing: boolean): void {
        const rel = drivePathOrNull(relPath);
        if (rel) {
            this.writingMarks.set(rel, { replacing, at: this.markNow() });
            const settings = this.stateDb.getSettings();
            if (!matchesIgnorePatterns(rel, settings.ignorePatterns) && this.policy.hiddenBy(rel)?.hide !== 'hidden') {
                this.markPendingUpload(rel);
            }
        }
    }

    // The drive helper says the last writer of a file closed it (#64): with refused, the drive refused a write to it for
    // room, so it may be cut short; with replaced, its writing replaced it. Its session is over: it settles as any other
    // file (see settleClosed), unless it was cut short, which holds it (#300, see holdIfCutShort). A close that replaced
    // it whole, nothing refused (the copy run again), lifts such a hold. Answers at once, never waiting for a look, an
    // upload or a read of the file: the helper's other notices wait behind it; a hold is written before it answers.
    // Never refused: a path never marked, gone, or not one of My files is harmless, and the same close twice is the same
    // as once.
    async driveClosed(relPath: string, opts: { refused: boolean; replaced: boolean }): Promise<void> {
        const rel = drivePathOrNull(relPath);
        if (!rel) {
            return;
        }
        this.writingMarks.delete(rel);
        if (opts.refused) {
            this.holdIfCutShort(rel);
            return;
        }
        if (opts.replaced && this.stateDb.getCutShort(rel)) {
            this.stateDb.dropCutShort(rel); // Written again in full: it uploads as any other file
        }
        await this.settleClosed(rel);
    }

    // A file a write to which the drive refused for room (#300): what is here may be only part of what was being written
    // (a copy that stopped once the disk was nearly full), so it is held from uploading (see CutShortFile) until the user
    // decides, unless it holds just what Proton Drive has (an open whose write was refused before anything changed, say).
    // An existing item (with a record, or an edit baseline: a copy over an online-only file) is held as an edit of its
    // node, anything else as a new file; told of in Activity. Decided and written at once, with nothing waited on: so
    // before the close is answered, and before any look at the file could upload it. Where only reading the whole file
    // can tell it from Proton Drive's version, it is held all the same, and that read runs in the background (see
    // checkCutShortLater), which lets it go again if they match. A file held already (the same close again, or another
    // refused session) is held as it is now, at once, with no read: it keeps when it was found, and the hold stays.
    private holdIfCutShort(rel: string): void {
        this.forgetSettling(rel); // Held, not looked at once settled
        this.clearPendingUpload(rel);
        const fullPath = this.localPath(rel);
        let st: Stats | undefined;
        try {
            st = lstatSync(fullPath, { throwIfNoEntry: false });
        } catch {
            st = undefined; // Can't be looked at: nothing to hold (a look at it can't upload it either)
        }
        if (!st?.isFile() || matchesIgnorePatterns(rel, this.stateDb.getSettings().ignorePatterns)) {
            return; // Gone, or never uploaded anyway
        }
        // Read before anything could upload it: an upload's record would consume the edit baseline
        const record = this.stateDb.getItemByPath(rel) ?? null;
        const edit = record ? null : this.stateDb.getEditBaseline(rel);
        const earlier = this.stateDb.getCutShort(rel);
        if (earlier) {
            this.stateDb.holdCutShort({
                ...earlier,
                nodeUid: record?.nodeUid ?? edit?.nodeUid ?? earlier.nodeUid,
                size: st.size,
                mtimeMs: st.mtimeMs,
            });
            return;
        }
        const verdict = asProtonDriveHasIt(st, record, edit);
        if (verdict === 'same') {
            return;
        }
        this.stateDb.holdCutShort({
            relPath: rel,
            nodeUid: record?.nodeUid ?? edit?.nodeUid ?? null,
            size: st.size,
            mtimeMs: st.mtimeMs,
            detectedAt: Date.now(),
        });
        if (verdict === 'hash') {
            const held = record ? (record.remoteSha1 ?? record.localSha1) : (edit?.sha1 ?? null);
            this.checkCutShortLater(rel, fullPath, held, this.stateDb.getCutShort(rel)!);
            return;
        }
        this.tellCutShort(rel);
    }

    // Whether a file just held as cut short holds just what Proton Drive has after all (sha1 `held`), which only reading
    // all of it can tell (see holdIfCutShort). In the background, so that the close is answered at once (the helper gives
    // up on a post after 5 s and sends it again, and its other notices, the keepalives of files being copied in included,
    // wait behind it). The hold stays meanwhile, so nothing uploads. It goes if the file matches and is still as it was
    // held (not written, not held again or carried away since); otherwise the file stays held and is told of in Activity.
    // One read at a time per path (a later one waits for the earlier), counted among the running looks, which the daemon
    // waits for before it closes the database and a move of the files waits for. Never rejects.
    private checkCutShortLater(rel: string, fullPath: string, held: string | null, written: CutShortFile): void {
        const before = this.cutShortChecks.get(rel) ?? Promise.resolve();
        const check = before.then(async () => {
            const sha1 = held === null ? null : await computeLocalFileSha1(fullPath).catch(() => null);
            const now = this.stateDb.getCutShort(rel);
            if (!now) {
                return; // Let go of meanwhile (written in full, uploaded, gone, moved away): that decided
            }
            let st: Stats | undefined;
            try {
                st = lstatSync(fullPath, { throwIfNoEntry: false });
            } catch {
                st = undefined;
            }
            const asHeld =
                JSON.stringify(now) === JSON.stringify(written) &&
                st?.isFile() === true &&
                st.size === written.size &&
                Math.round(st.mtimeMs) === written.mtimeMs;
            if (asHeld && sha1 !== null && sha1 === held) {
                this.stateDb.dropCutShort(rel); // Just what Proton Drive has: nothing was cut short of it
                return;
            }
            this.tellCutShort(rel);
        }).catch((error: unknown) => {
            this.logger.warn(`Could not tell whether ${rel} holds what Proton Drive has; it stays held: ${error}`);
        });
        this.cutShortChecks.set(rel, check);
        this.runningLooks.add(check);
        void check.finally(() => {
            this.runningLooks.delete(check);
            if (this.cutShortChecks.get(rel) === check) {
                this.cutShortChecks.delete(rel);
            }
        });
    }

    // Activity says a file was cut short (#300), for the first of a burst only: none for CUT_SHORT_TOLD_EVERY_MS after
    // one, by the settle clock. Home lists them all.
    private tellCutShort(rel: string): void {
        const now = this.settleNow();
        if (this.cutShortToldAt !== null && now - this.cutShortToldAt < CUT_SHORT_TOLD_EVERY_MS) {
            return;
        }
        this.cutShortToldAt = now;
        this.stateDb.logActivity({
            action: 'error',
            localRelPath: rel,
            details: `Not uploaded: ${rel} wasn't fully written (disk nearly full)`,
        });
    }

    // The files the drive's disk guard cut short, held from uploading until the user decides (#300), in the order they
    // were found
    listCutShort(): CutShortItem[] {
        return this.stateDb
            .listCutShort()
            .map(({ relPath, nodeUid, size, detectedAt }) => ({ relPath, existing: nodeUid !== null, size, detectedAt }));
    }

    // The copies held after a collaborator renamed their items to names that can't be ones here, waiting for the user
    // (#541): Upload as new or Keep only here
    listNameHolds(): Array<{ relPath: string; type: 'file' | 'folder'; detectedAt: number }> {
        return this.stateDb.listNameHolds().map(({ relPath, type, detectedAt }) => ({ relPath, type, detectedAt }));
    }

    // Upload as new (#541): each held copy is let go of and looked at as a new item, with what is in it. Answers once each
    // is let go of, not waiting for the uploads. A path that isn't held is skipped.
    async uploadNameHeld(paths: string[]): Promise<void> {
        const held = new Map(this.stateDb.listNameHolds({ kept: true }).map((h) => [h.relPath, h]));
        const released: string[] = [];
        for (const relPath of paths) {
            const rel = drivePathOrNull(relPath);
            if (rel !== null && held.has(rel)) {
                this.stateDb.dropNameHolds(rel);
                released.push(rel);
            }
        }
        // Each looked at in turn, a folder before what is in it, as the watcher would have reported them when made
        const look = (async () => {
            for (const rel of released) {
                for (const p of this.localTreeOf(rel)) {
                    await this.lookAgain(p);
                }
            }
        })();
        this.runningLooks.add(look);
        void look.finally(() => this.runningLooks.delete(look));
    }

    // A local item's path and, for a folder, the paths of everything in it, each folder before its contents; links are
    // neither followed nor listed (#540)
    private localTreeOf(relPath: string): string[] {
        const paths = [relPath];
        for (let i = 0; i < paths.length; i++) {
            let entries: Dirent[];
            try {
                entries = readdirSync(this.localPath(paths[i]!), { withFileTypes: true });
            } catch {
                continue; // A file, or gone
            }
            for (const entry of entries) {
                if (entry.isFile() || entry.isDirectory()) {
                    paths.push(childRel(paths[i]!, entry.name));
                }
            }
        }
        return paths;
    }

    // Keep only here (#541): each held copy stays on this computer, held, and leaves the list. Moving or renaming it, or a
    // folder it is in, lets it upload from there. A path that isn't held is skipped.
    async keepNameHeld(paths: string[]): Promise<void> {
        for (const relPath of paths) {
            const rel = drivePathOrNull(relPath);
            if (rel !== null) {
                this.stateDb.keepNameHold(rel);
            }
        }
    }

    // Upload this version (#300): each file held as cut short is let go of and looked at as any change, which uploads it
    // as it is once it has settled: a new revision of its item, or a new file (a change in Proton Drive since is a
    // conflict, as ever, never uploaded over). Answers once each is let go of, not waiting for the uploads. A path that
    // isn't held is skipped.
    async uploadCutShort(paths: string[]): Promise<void> {
        for (const relPath of paths) {
            const rel = drivePathOrNull(relPath);
            if (rel === null || !this.stateDb.getCutShort(rel)) {
                continue;
            }
            this.stateDb.dropCutShort(rel);
            void this.lookAgain(rel);
        }
    }

    // Put back the Proton Drive version (#300) of each file held as cut short (see putBackNow), one after another.
    // Refused before anything is done: with EINVAL, a file Proton Drive has no version of (a new file, or one an earlier
    // put back kept), which only uploading can let go of; with EIO, one being written through the drive right now
    // (moved now, its writer would go on writing the copy), and while the files move or the account isn't checked. A
    // path that isn't held is skipped.
    async putBackCutShort(paths: string[]): Promise<void> {
        this.refuseWhileHeld();
        this.refuseWhileFilesGone();
        const held: string[] = [];
        for (const relPath of paths) {
            const rel = drivePathOrNull(relPath);
            const hold = rel === null ? null : this.stateDb.getCutShort(rel);
            if (rel === null || hold === null) {
                continue;
            }
            if (hold.nodeUid === null) {
                throw new DriveOpError('EINVAL', `Proton Drive has no version of ${rel} to put back: it can only be uploaded`);
            }
            if (this.liveWritingMark(rel) !== undefined) {
                throw new DriveOpError('EIO', `${rel} is being written right now: try again once it is saved`);
            }
            held.push(rel);
        }
        await this.tracked(async () => {
            for (const rel of held) {
                await this.inAvailabilityRun(async () => {
                    this.refuseWhileHeld(); // again: a move of the files may have begun while it waited
                    await this.putBackNow(rel, 'asked');
                });
            }
        });
    }

    // Puts back Proton Drive's version of a file held as cut short (#300), in its turn on availabilityRun: the file is
    // kept beside its path, held there as a new file, under the name a conflict copy would have with "not fully written"
    // in place of "conflict" (formatNotFullyWrittenName, with -<n> while that is taken), and its path is left online-only:
    // listed as Proton Drive has it, downloaded when opened. Nothing is downloaded now (the disk is nearly full) or
    // uploaded, and nothing in Proton Drive is touched. The path's record and edit baseline go, so the file gone from it
    // never reads as a delete; a conflict waiting there is over, both versions kept. Records before files: the record
    // goes, and the copy's hold is written, before the file moves, and the path's own hold goes once it has; a file that
    // can't be moved keeps its record and its hold. Answers where the file went, or null when it was no longer held, or
    // gone.
    private async putBackNow(rel: string, why: 'asked' | 'changed in Proton Drive'): Promise<string | null> {
        const hold = this.stateDb.getCutShort(rel);
        const root = this.localRoot();
        if (findSymlinkInPath(root, rel) !== null) {
            return null;
        }
        const fullPath = localPathIn(root, rel);
        if (!hold || !lstatSync(fullPath, { throwIfNoEntry: false })?.isFile()) {
            return null;
        }
        const when = new Date();
        const copyRel = await this.whileRemoving(async (records) => {
            for (let n = 0; n <= 10; n++) {
                const candidate = joinRel(parentOf(rel), formatNotFullyWrittenName(path.posix.basename(rel), when, undefined, n));
                if (
                    this.localItemExists(candidate) ||
                    this.index.getByPath(candidate) !== null ||
                    this.stateDb.getItemByPath(candidate) ||
                    this.stateDb.getCutShort(candidate) !== null
                ) {
                    continue;
                }
                this.watcher.suppressPath(rel);
                this.watcher.suppressPath(candidate);
                this.stateDb.connection.transaction(() => {
                    records.drop(rel);
                    this.stateDb.holdCutShort({ ...hold, relPath: candidate, nodeUid: null });
                })();
                let moved = false;
                let failure: unknown = null;
                try {
                    moved = moveWithoutReplacing(fullPath, localPathIn(root, candidate));
                } catch (error: unknown) {
                    failure = error;
                }
                if (!moved) {
                    this.stateDb.dropCutShort(candidate);
                    if (failure === null) {
                        continue; // Taken since the look: the next name
                    }
                    await records.putBack([rel]);
                    throw failure;
                }
                this.stateDb.connection.transaction(() => {
                    this.stateDb.dropEditBaselines(rel);
                    this.stateDb.dropCutShort(rel);
                    for (const conflict of this.unresolvedConflictsAt(rel)) {
                        this.stateDb.markConflictResolved(conflict.id, 'keep-both', candidate);
                    }
                })();
                return candidate;
            }
            await records.putBack([rel]);
            return null;
        });
        if (copyRel === null) {
            throw new Error(`No free name beside ${rel} to keep it under: nothing was changed`);
        }
        this.forgetSettling(rel);
        this.keepBothCopies.delete(rel);
        this.stateDb.logActivity({
            action: 'sync',
            localRelPath: rel,
            details:
                why === 'asked'
                    ? `Put back the Proton Drive version; the file that wasn't fully written is kept as ${copyRel}`
                    : `Changed in Proton Drive while it waited: that version is back, and the file that wasn't fully written is kept as ${copyRel}`,
        });
        return copyRel;
    }

    // Whether Proton Drive changed a file held as cut short (#300) since what the file is an edit of (its record, or its
    // edit baseline), or has another node at its path: then its version is put back (see putBackNow), rather than the two
    // made a conflict. A new file (neither) is an edit of nothing: never.
    private cloudMovedOnFromHeld(relPath: string, remoteNode: NodeEntity, dbRecord: SyncedItemRecord | undefined): boolean {
        const now = (sizeIfUnclaimed: number): CloudVersion => ({
            sha1: remoteNode.activeRevision?.claimedDigests?.sha1 ?? null,
            mtimeMs: (remoteNode.activeRevision?.claimedModificationTime ?? remoteNode.modificationTime).getTime(),
            size: getClaimedSize(remoteNode) ?? sizeIfUnclaimed,
        });
        if (dbRecord) {
            return (
                dbRecord.nodeUid !== remoteNode.uid ||
                (cloudChangedSince({ sha1: dbRecord.remoteSha1, mtimeMs: dbRecord.remoteMtimeMs, size: dbRecord.size }, now(dbRecord.size)) &&
                    !this.recentOwnChanges.isLateVersion(remoteNode.uid, now(dbRecord.size))) // A late answer is no move on (#567)
            );
        }
        const edit = this.stateDb.getEditBaseline(relPath);
        return edit !== null && (edit.nodeUid !== remoteNode.uid || cloudChangedSince(edit, now(0)));
    }

    // Keep Local and Keep Both upload what is here (#300): refused, before anything is done, for a file held as cut short
    // (which waits for the user's own choice about it: Upload this version, or Put back), and for one being replaced
    // through the drive right now, which would upload half written (#64)
    private refuseUploadOfHeld(relPath: string): void {
        if (this.stateDb.getCutShort(relPath)) {
            throw new ConflictRefusedError(
                409,
                `${relPath} wasn't fully written (your computer's disk was nearly full): choose Upload this version or Put back first`,
            );
        }
        if (this.beingReplaced(relPath)) {
            throw new ConflictRefusedError(409, `${relPath} is still being written: try again once it is saved`);
        }
    }

    // The drive's guard refused a write for lack of room on this computer's disk (#299; the helper says so at most every
    // 30 s, with the bytes asked and what the disk had): the status says the disk is almost full, for DISK_FULL_SHOWN_MS
    // (see diskFull), with the most a refusal asked for since those 10 minutes were last over. What the disk was read
    // to have before is no proof of room now: the readings under way are no news, and a new one starts, not waited on.
    // An open refused for room (#301) is recorded here too (see roomToDownload). Never refused, and never waits.
    driveRefused(needed: number, _available: number): void {
        const now = this.settleNow();
        const stillRunning = this.lastRefusalAt !== null && now - this.lastRefusalAt < DISK_FULL_SHOWN_MS;
        this.mostRefusedBytes = stillRunning ? Math.max(this.mostRefusedBytes, needed) : needed;
        this.lastRefusalAt = now;
        this.diskFreeBytes = null;
        this.diskReadKept = this.diskReadsStarted;
        this.diskReadRunning = null;
        this.readDiskFree();
    }

    // The drive helper (re)started: no file is open for writing through it any more, and those that were settle as any
    // other (see stillBeingWritten)
    clearDriveWriting(): void {
        const paths = [...this.writingMarks.keys()];
        this.writingMarks.clear();
        for (const rel of paths) {
            this.noteLocalChangePending(rel);
        }
    }

    // A file whose last writer closed it settles as any other (see stillBeingWritten), from what it is at the close: it
    // is looked at once it should have settled (SETTLE_QUIET_MS), and uploads then if it has stayed so and changed. Not
    // at once: an editor saving through a temp file renames it over the file right after closing it, and the temp file,
    // gone by that look, never uploads (only the file does, once). A file that isn't there isn't looked at: a close is
    // never what reads as a delete (the watcher's report of it going, and the sync pass, decide).
    // A file written again before it settled (in sessions more often than every SETTLE_QUIET_MS: a status file rewritten
    // every second, a log opened for each line) goes on with the run of changes it was in, so that it uploads once it
    // has changed for SETTLE_MAX_WAIT_MS, as any file that never stops changing does: looked at as soon as that is due,
    // between two sessions, never while one replaces it. The time a replacing session held it isn't part of a run: a
    // copy that took 10 minutes starts its run at its close.
    private async settleClosed(rel: string): Promise<void> {
        if (this.symlinkIn(rel) !== null) {
            this.forgetSettling(rel);
            this.clearPendingUpload(rel);
            return;
        }
        const st = await lstat(this.localPath(rel)).catch(() => null);
        const earlier = this.settlingFiles.get(rel);
        this.forgetSettling(rel); // its wait, and one that a report began meanwhile
        if (!st?.isFile()) {
            this.clearPendingUpload(rel);
            return;
        }
        const dbRecord = this.stateDb.getItemByPath(rel);
        if (
            dbRecord?.type === 'file' &&
            dbRecord.syncStatus === 'synced' &&
            !changedSinceRecord(st, dbRecord) &&
            notWrittenSince(st, dbRecord)
        ) {
            this.clearPendingUpload(rel);
        }
        const now = this.settleNow();
        const { quietMs, maxWaitMs } = this.settleWaits(rel);
        // The run it was in: as it began, if nothing held it since (an in-place session's writing counts); or resumed
        // from now with what it had lasted when a replacing session began holding it
        const changingSince =
            !earlier || earlier.settled
                ? now
                : earlier.heldRunMs === undefined
                  ? earlier.changingSince
                  : now - (earlier.heldRunMs ?? 0);
        const entry = { seen: seenAs(st), since: now, quietMs, changingSince, settled: false, cancel: () => {} };
        entry.cancel = this.scheduleSettling(async () => {
            await this.lookAgain(rel);
            // A look that never weighed it (the file as recorded, or gone) leaves nothing settling: kept, it would count
            // as changing since the close at a later change, and let that through as having changed for 2 minutes
            if (this.settlingFiles.get(rel) === entry) {
                this.settlingFiles.delete(rel);
            }
        }, Math.max(Math.min(quietMs, changingSince + maxWaitMs - now), 0));
        this.settlingFiles.set(rel, entry);
    }

    // Drive changes and availability changes made while the files move would touch a half-moved tree
    private refuseWhileHeld(): void {
        if (this.holding()) {
            throw new DriveOpError('EIO', BUSY_MOVING);
        }
        this.refuseForAnotherAccount();
    }

    // Whether the records are of the account signed in to (its My files root): remembered on the first pass, and checked
    // at every pass after. Records of another (signed out of, and another signed in to) are never acted on: their nodes
    // aren't in this account, which would read as cloud deletes of the files here, or upload them under the old
    // structure (#35). The user chooses (startFreshForThisAccount, or signing back in to that account)
    private recordsAreOf(rootUid: string): boolean {
        const recorded = this.stateDb.getMeta(ACCOUNT_ROOT);
        if (recorded === null) {
            // Records from before this was remembered: this account's only if what they say is at the top is in its root
            const top = this.stateDb.getAllItems().filter((item) => !item.localRelPath.includes('/') && item.parentNodeUid !== null);
            if (top.length === 0 || top.some((item) => item.parentNodeUid === rootUid)) {
                this.stateDb.setMeta(ACCOUNT_ROOT, rootUid);
                this.accountMatches();
                return true;
            }
        } else if (recorded === rootUid) {
            this.accountMatches();
            return true;
        }
        if (!this.accountMismatch) {
            this.logger.warn('Signed in to a different Proton account than this computer synced with: not syncing until the user chooses');
        }
        this.accountMismatch = { message: ACCOUNT_MISMATCH_MESSAGE };
        this.stateDb.setMeta(ACCOUNT_MISMATCH, '1');
        this.state = 'error'; // however it was found (a pass, a change, the journal): the status says so
        this.lastError = ACCOUNT_MISMATCH_MESSAGE;
        return false;
    }

    private accountMatches(): void {
        if (this.accountMismatch && this.lastError === this.accountMismatch.message) {
            this.lastError = null;
        }
        this.accountMismatch = null;
        if (this.stateDb.getMeta(ACCOUNT_MISMATCH) !== null) {
            this.stateDb.deleteMeta(ACCOUNT_MISMATCH);
        }
    }

    // What is known of the account signed in to is dropped (its root, whether it was checked, a mismatch found), and a
    // lookup still running is kept from filling it in (see accountGeneration)
    private forgetAccount(): void {
        this.accountGeneration += 1;
        this.rootNode = null;
        this.accountVerified = false;
        if (this.accountMismatch) {
            if (this.lastError === this.accountMismatch.message) this.lastError = null; // said again, if it still holds
            this.accountMismatch = null;
        }
    }

    // Whether the account signed in to is checked to be the records': at once when it was since the engine started, or
    // by looking up its root now; false when that can't be told (offline), so nothing acts on unchecked records (#35)
    private async verifyAccount(): Promise<boolean> {
        if (this.accountMismatch || this.cloudRootGone !== null) return false; // A pass looks whether it is back
        if (this.accountVerified) return true;
        const generation = this.accountGeneration;
        const root = await this.getRootFolder().catch(() => null);
        if (root === null || generation !== this.accountGeneration || !this.recordsAreOf(root.uid)) return false;
        this.accountVerified = true;
        return true;
    }

    private refuseForAnotherAccount(): void {
        if (this.accountMismatch) {
            throw new DriveOpError('EIO', this.accountMismatch.message);
        }
    }

    // For what changes the records or the files they are of at once (availability, the files-missing choices, a
    // resolution by hand): refused until the account is checked to be the records', looking it up now if need be (#35)
    private async refuseUntilAccountChecked(): Promise<void> {
        if (!(await this.verifyAccount())) {
            throw new DriveOpError('EIO', this.accountMismatch?.message ?? ACCOUNT_NOT_CHECKED);
        }
    }

    // Start fresh with the account signed in to: the records, index, availability, journal, conflicts and edit baselines
    // of the other account go, and the files on this computer stay, to be synced to this account as new files (a fresh
    // install's first sync). Nothing is deleted or trashed, here or in either account (#35)
    async startFreshForThisAccount(): Promise<void> {
        if (this.holding()) {
            throw new Error(BUSY_MOVING);
        }
        if (!this.accountMismatch) {
            throw new Error('The files on this computer are synced with the same Proton account: there is nothing to start fresh from');
        }
        const generation = this.accountGeneration;
        const root = await this.getRootFolder();
        const changedMeanwhile = () => generation !== this.accountGeneration || !this.accountMismatch || this.holding();
        if (changedMeanwhile()) {
            throw new Error('Signed out, or the files began to move, meanwhile: nothing was changed');
        }
        // Checked against the account signed in to now, never only by what is remembered: a mismatch kept from before
        // (see ACCOUNT_MISMATCH) may be over, signed back in to the records' account, and starting fresh then would
        // drop their records and the drive changes still to be sent
        if (this.recordsAreOf(root.uid)) {
            this.accountVerified = true;
            throw new Error('The files on this computer are synced with the same Proton account: there is nothing to start fresh from');
        }
        await this.inAvailabilityRun(async () => {
            if (changedMeanwhile()) {
                throw new Error('Signed out, or the files began to move, meanwhile: nothing was changed');
            }
            this.stateDb.connection.transaction(() => {
                for (const table of ['synced_items', 'conflicts', 'drive_edit_baselines', 'remote_nodes', 'remote_ops', 'availability']) {
                    this.stateDb.connection.run(`DELETE FROM ${table}`);
                }
                // Files cut short (#300) stay held, as new files: the nodes they were edits of are the other account's,
                // and what is here is still only part of them
                this.stateDb.connection.run('UPDATE cut_short_files SET nodeUid = NULL');
                this.stateDb.setMeta(PIN_ROOT_ON_FIRST_SYNC, '1'); // syncs everything, as a fresh install does
                this.stateDb.setMeta(ACCOUNT_ROOT, root.uid);
                this.stateDb.deleteMeta(ACCOUNT_MISMATCH);
            })();
            this.keepBothCopies.clear(); // the index, journal and policy are read from their tables: nothing else to drop
            this.pendingUploads.clear();
            this.changedAsUploaded.clear();
            this.givenUpMoves.clear();
        });
        this.accountMismatch = null;
        this.accountVerified = true;
        this.lastError = null;
        this.state = 'idle';
        this.stateDb.logActivity({
            action: 'auth',
            localRelPath: '/',
            details: 'Started fresh with this Proton account: the files on this computer sync to it as new files',
        });
    }

    // A drive change carries the time the helper stops waiting for it (it has told the app EIO by then): one whose turn
    // comes later is refused, before it touches anything, rather than done behind the app's back.
    private inTime(deadlineMs: number | undefined, relPath: string): void {
        if (deadlineMs !== undefined && Date.now() > deadlineMs) {
            throw new DriveOpError('EIO', `Timed out waiting: ${relPath}`);
        }
    }

    private async truncateLocally(rel: string): Promise<void> {
        if (rel !== '' && this.policy.hiddenBy(rel) !== null) {
            throw new DriveOpError('EACCES', `Hidden: ${rel}`);
        }
        const symlinkRel = this.symlinkIn(rel);
        if (symlinkRel !== null) {
            this.noteSkippedSymlink(symlinkRel);
            throw new DriveOpError('EPERM', `Symbolic links aren't synced: ${symlinkRel}`);
        }
        const fullPath = this.localPath(rel);
        if (rel !== '' && lstatSync(fullPath, { throwIfNoEntry: false })) {
            throw new DriveOpError('EEXIST', `Already exists: ${rel}`);
        }
        const ignored = matchesIgnorePatterns(rel, this.stateDb.getSettings().ignorePatterns);
        const entry = rel === '' || ignored ? null : this.liveIndexEntry(rel);
        if (!entry || entry.type !== 'file' || isProvisional(entry.uid)) {
            throw new DriveOpError('ENOENT', `Not found: ${rel}`);
        }
        const parentRel = parentOf(rel);
        await ensureNoSymlinkDir(this.localRoot(), parentRel);
        // First, so that whoever sees the file (the watcher, a pass) finds what it is an edit of
        this.stateDb.recordEditBaseline({
            relPath: rel,
            nodeUid: entry.uid,
            parentUid: entry.parentUid,
            sha1: entry.sha1,
            mtimeMs: entry.mtimeMs,
            size: entry.size,
        });
        try {
            await writeFile(fullPath, '', { flag: 'wx' });
        } catch (error: unknown) {
            this.stateDb.dropEditBaselines(rel);
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
                throw new DriveOpError('EEXIST', `Already exists: ${rel}`, { cause: error });
            }
            throw error;
        }
    }

    // A hold of a file cut short (#300) whose file has gone (deleted outside the drive, say, or moved there) holds nothing
    // any more: a file put there later is another. Not one missing after a hold of the files, until a pass has looked at
    // what is missing (see heldBack): it may yet come back. Takes its turn on availabilityRun, as Put back does.
    // Holds of copies kept after a rename to a name that can't be one here (#541) whose copy is gone from here: deleted or
    // moved by the user, who can then do with it what they like. Not while the files are missing (#46)
    private dropStaleNameHolds(): void {
        if (this.filesGone()) {
            return;
        }
        this.stateDb.dropStaleNameHolds((rel) => this.heldBack(rel) || lstatSync(this.localPath(rel), { throwIfNoEntry: false }) !== undefined);
    }

    private dropStaleCutShort(): void {
        this.stateDb.dropStaleCutShort((rel) => this.heldBack(rel) || this.localFileExists(rel));
    }

    // Whether a path of the local root is a file. Any failure to look counts as not, as does a path that could lead
    // outside the local root (#536)
    private localFileExists(relPath: string): boolean {
        try {
            return lstatSync(this.localPath(relPath), { throwIfNoEntry: false })?.isFile() === true;
        } catch {
            return false;
        }
    }

    // A baseline whose file has gone (deleted outside the drive, say) stands for nothing any more: a file put there later
    // is a new one. Takes its turn on availabilityRun, so it never races truncateItem.
    private dropStaleEditBaselines(): void {
        for (const baseline of this.stateDb.listEditBaselines()) {
            if (!isSafeRelPath(baseline.relPath) || !this.localItemExists(baseline.relPath)) {
                this.stateDb.dropEditBaselines(baseline.relPath);
            }
        }
    }

    // The Proton Doc or Sheet that the virtual drive shows as a read-only placeholder at rel, or null. Only the virtual
    // drive has them, and only in a folder it lists (not hidden, not ignored), under a name that no real item (in Proton
    // Drive or on this computer) has: a real item wins, and is then not a placeholder.
    private placeholderAt(rel: string): DocRecord | null {
        const slash = rel.lastIndexOf('/');
        const parentRel = slash < 0 ? '' : rel.slice(0, slash);
        const name = rel.slice(slash + 1);
        if (!this.inBackingStore() || name === '') {
            return null;
        }
        const parent = this.liveIndexEntry(parentRel);
        if (!parent || parent.type !== 'folder') {
            return null;
        }
        const ignorePatterns = this.stateDb.getSettings().ignorePatterns;
        if (
            matchesIgnorePatterns(parentRel, ignorePatterns) ||
            this.policy.hiddenBy(parentRel) !== null ||
            matchesIgnorePatterns(rel, ignorePatterns) ||
            this.policy.hiddenBy(rel) !== null
        ) {
            return null;
        }
        const doc = this.docNodes.listChildren(parent.uid).find((d) => placeholderName(d) === name);
        if (!doc || this.liveIndexEntry(rel) || (this.localChildNames(parentRel) ?? []).includes(name)) {
            return null;
        }
        return doc;
    }

    // Tells the file manager that the documents of these folders changed (their placeholders came, went or changed). A
    // folder the index doesn't know is the top, which the index doesn't hold.
    private touchDocFolders(uids: Array<string | null>, known: Map<string, string> = new Map()): void {
        for (const uid of uids) {
            if (uid !== null) {
                this.stateEvents.touch(known.get(uid) ?? this.index.getByUid(uid)?.relPath ?? '');
            }
        }
    }

    // The documents of a folder whose placeholders the drive shows: not those whose name a real item holds (logged once per
    // path: the user may wonder where a document went) nor those an ignore pattern leaves out
    private shownPlaceholders(folderUid: string, rel: string, taken: Set<string>, ignorePatterns: string[]): DocRecord[] {
        const shown: DocRecord[] = [];
        for (const doc of this.docNodes.listChildren(folderUid)) {
            if (remoteNameProblem(doc.name) !== null || remoteNameProblem(placeholderName(doc)) !== null) {
                continue; // Never recorded since #536: one a listing before it recorded is dropped at the next pass
            }
            const path = childRel(rel, placeholderName(doc));
            if (taken.has(placeholderName(doc))) {
                if (!this.loggedPlaceholderClashes.has(path)) {
                    this.loggedPlaceholderClashes.add(path);
                    this.logger.info(`A file named ${path} hides the placeholder of the Proton ${doc.kind === 'doc' ? 'Doc' : 'Sheet'} ${quotedName(doc.name)}`);
                }
            } else if (!matchesIgnorePatterns(path, ignorePatterns)) {
                shown.push(doc);
            }
        }
        return shown;
    }

    private readonly loggedPlaceholderClashes = new Set<string>();
    // Nodes skipped for a name that can't be one on this computer, already said (see skipsName)
    private readonly unsafeNamesTold = new Set<string>();
    private unsafeNamesOverflowReported = false;
    private readonly skippedSymlinksTold = new Set<string>();
    private skippedSymlinksOverflowReported = false;
    // How many links' records were dropped and said in the log (see dropRecordsAtLink)
    private linkRecordsDropsTold = 0;
    // Whether the records' paths were looked at for links since this engine was made (see dropRecordsAtLinks)
    private linksLookedAt = false;
    private passSkippedNames: SkippedNamesBatch | null = null;
    private passSkippedLinks: SkippedLinksBatch | null = null;
    private skippedNamesDepth = 0;

    private refusePlaceholder(rel: string): void {
        if (this.placeholderAt(rel)) {
            throw new DriveOpError('EPERM', "Proton Docs and Sheets open in the browser; they can't be changed here");
        }
    }

    // A folder's listing for the virtual drive: what the remote index holds in it, as this computer sees it, online-only
    // and downloaded items alike (the helper merges it with the backing store), sorted by name. Left out are hidden items
    // (and those being hidden), ignored names, and entries that a pending rename, move or delete takes away from there
    // (see liveIndexEntry); Proton Docs and Sheets aren't indexed, and are listed in the virtual drive as read-only placeholders
    // (see placeholderAt). A folder made here that Proton Drive doesn't have yet
    // is listed as the folder it is. A folder the index doesn't hold lists nothing.
    vfsChildren(relPath: string): VfsEntry[] {
        this.refuseWhileHeld();
        const rel = normalizeDrivePath(relPath);
        const ignorePatterns = this.stateDb.getSettings().ignorePatterns;
        const folder = this.liveIndexEntry(rel);
        if (
            !folder ||
            folder.type !== 'folder' ||
            matchesIgnorePatterns(rel, ignorePatterns) ||
            this.policy.hiddenBy(rel) !== null
        ) {
            return [];
        }
        // The folder is where its entry is, so only a child's own pending operation can take the child away
        const latest = new Map(this.latestOpPerNode().map((op) => [op.nodeUid, op]));
        const localNames = new Set(this.localChildNames(rel) ?? []);
        const conflictPaths = new Set(this.stateDb.listConflicts().map((conflict) => conflict.localRelPath));
        const entries: VfsEntry[] = [];
        // A real item holds its name even when hidden or ignored (placeholderAt agrees): no placeholder takes its place
        const taken = new Set(localNames);
        for (const child of this.index.listChildren(rel)) {
            if (remoteNameProblem(child.name) !== null) {
                continue; // Never indexed since #536: one a listing before it recorded is dropped at the next pass
            }
            if (!takesAway(latest.get(child.uid), child)) {
                taken.add(child.name);
            }
            if (
                takesAway(latest.get(child.uid), child) ||
                matchesIgnorePatterns(child.relPath, ignorePatterns) ||
                this.policy.hiddenBy(child.relPath) !== null
            ) {
                continue;
            }
            // Where a local file and another cloud file collide, the local one is what the drive shows (#29)
            const local = localNames.has(child.name) ? this.unresolvedCollision(child.relPath, child, conflictPaths) : null;
            entries.push(
                local
                    ? { name: child.name, type: 'file', size: local.size, mtimeMs: local.mtimeMs }
                    : { name: child.name, type: child.type, size: child.size, mtimeMs: child.mtimeMs },
            );
        }
        if (this.inBackingStore()) {
            for (const doc of this.shownPlaceholders(folder.uid, rel, taken, ignorePatterns)) {
                const name = placeholderName(doc);
                const content = placeholderContent(doc);
                entries.push({
                    name,
                    type: 'file',
                    size: Buffer.byteLength(content),
                    mtimeMs: doc.mtimeMs,
                    placeholder: { kind: doc.kind, content },
                });
            }
        }
        return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    }

    // What the file manager shows on a folder and each of its children, in a fixed number of queries (see
    // AvailabilityPolicy.childStates): the availability, and a transfer under way, an error or a conflict at the item or
    // anywhere below it, as recorded. A child that is a local item matching an ignore pattern gets null (no emblem); one not in Proton
    // Drive yet is waiting to upload (syncing). Hidden items are left out, as the drive leaves them out. A symbolic link
    // gets null too, whatever Proton Drive has at its name: it isn't synced (#540, #586). Null when the path isn't a
    // folder of the drive, or is a link or under one, or while the files are moving.
    itemStates(relPath: string): FolderStates | null {
        let rel: string;
        try {
            rel = normalizeDrivePath(relPath);
        } catch {
            return null;
        }
        if (this.holding()) {
            return null;
        }
        const ignorePatterns = this.stateDb.getSettings().ignorePatterns;
        if (rel !== '' && (matchesIgnorePatterns(rel, ignorePatterns) || this.policy.hiddenBy(rel) !== null)) {
            return null;
        }
        try {
            if (this.symlinkIn(rel) !== null) {
                return null;
            }
        } catch {
            return null;
        }
        const local = this.localChildren(rel);
        const localNames = local?.names ?? null;
        const links = local?.links ?? new Set<string>();
        const folder = this.liveIndexEntry(rel);
        if (!folder || folder.type !== 'folder') {
            // A folder made here and not uploaded yet: everything in it waits to upload, but what was cut short (#300)
            if (localNames === null || folder) {
                return null;
            }
            const held = this.transfersBelow(rel);
            const children: Record<string, ItemState | null> = {};
            let below: Transfer = this.namesTaken.has(rel) || this.nameTakenAbove(rel) ? 'error' : 'syncing';
            for (const name of localNames) {
                children[name] = this.localOnlyState(childRel(rel, name), ignorePatterns, held.get(name));
                below = worseTransfer(below, children[name]?.transfer ?? null);
            }
            return { self: { availability: 'downloaded', transfer: below }, children };
        }

        const availability = this.policy.childStates(rel);
        const transfers = this.transfersBelow(rel);
        const latest = new Map(this.latestOpPerNode().map((op) => [op.nodeUid, op]));
        const children: Record<string, ItemState | null> = {};
        for (const child of this.index.listChildren(rel)) {
            const state = availability.get(child.name);
            if (
                remoteNameProblem(child.name) !== null ||
                takesAway(latest.get(child.uid), child) ||
                matchesIgnorePatterns(child.relPath, ignorePatterns) ||
                state === undefined ||
                state === 'hidden' ||
                state === 'hiding'
            ) {
                continue;
            }
            // A link here at its name isn't that item, however Proton Drive's is kept: no state (#586)
            children[child.name] = links.has(child.name) ? null : { availability: state, transfer: transfers.get(child.name) ?? null };
        }
        for (const name of localNames ?? []) {
            if (!(name in children) && !availability.has(name)) {
                // Local-only item waiting to upload (syncing), or worse if cut short (#300); pending uploads seen by
                // the watcher, VFS writes, or a sync pass also roll up to ancestor folders via transfersBelow (#53)
                children[name] = this.localOnlyState(childRel(rel, name), ignorePatterns, transfers.get(name));
            }
        }
        // Docs and Sheets are listed as placeholders, which no action applies to: no state, so the menu offers nothing
        if (folder && folder.type === 'folder' && this.inBackingStore()) {
            const taken = new Set(localNames ?? []);
            for (const child of this.index.listChildren(rel)) {
                if (!takesAway(latest.get(child.uid), child)) {
                    taken.add(child.name);
                }
            }
            for (const doc of this.shownPlaceholders(folder.uid, rel, taken, ignorePatterns)) {
                children[placeholderName(doc)] = null;
            }
        }
        let below: Transfer = this.pendingUploads.has(rel) || this.hasActiveTransferAt(rel) ? 'syncing' : null;
        for (const transfer of transfers.values()) {
            below = worseTransfer(below, transfer);
        }
        const selfState = this.policy.stateOf(rel);
        const self =
            rel === '' || selfState === 'hidden' || selfState === 'hiding' ? null : { availability: selfState, transfer: below };
        return { self, children };
    }

    private markPendingUpload(relPath: string): void {
        if (!relPath || this.pendingUploads.has(relPath)) {
            return;
        }
        this.pendingUploads.add(relPath);
        this.stateEvents.touch(relPath);
    }

    private dropPendingUpload(relPath: string): boolean {
        this.changedAsUploaded.delete(relPath);
        return this.pendingUploads.delete(relPath);
    }

    private clearPendingUpload(relPath: string): void {
        if (this.dropPendingUpload(relPath)) {
            this.stateEvents.touch(relPath);
        }
    }

    private clearPendingUploadsWithin(relPath: string): void {
        let cleared = false;
        for (const p of [...this.pendingUploads]) {
            if (relPath === '' || isWithin(p, relPath)) {
                this.dropPendingUpload(p);
                cleared = true;
            }
        }
        if (cleared) {
            this.stateEvents.touchSubtree(relPath);
        }
    }

    private clearMissingPendingUploadsWithin(relPath: string): void {
        let cleared = false;
        for (const p of [...this.pendingUploads]) {
            if ((relPath === '' || isWithin(p, relPath)) && (!isSafeRelPath(p) || !this.localItemExists(p))) {
                this.dropPendingUpload(p);
                cleared = true;
            }
        }
        if (cleared) {
            this.stateEvents.touchSubtree(relPath);
        }
    }

    private movePendingUploads(fromRel: string, toRel: string): void {
        this.forgetNamesTakenWithin(fromRel);
        const moved: Array<{ rel: string; timesChanged: number | undefined }> = [];
        let changed = false;
        for (const rel of [...this.pendingUploads]) {
            if (isSameOrUnder(rel, toRel)) {
                this.dropPendingUpload(rel);
                changed = true;
            } else if (isSameOrUnder(rel, fromRel)) {
                moved.push({ rel: toRel + rel.slice(fromRel.length), timesChanged: this.changedAsUploaded.get(rel) });
                this.dropPendingUpload(rel);
                changed = true;
            }
        }
        for (const { rel, timesChanged } of moved) {
            this.pendingUploads.add(rel);
            if (timesChanged !== undefined) {
                this.changedAsUploaded.set(rel, timesChanged);
            }
        }
        if (changed) {
            this.stateEvents.touchSubtree(fromRel);
            this.stateEvents.touchSubtree(toRel);
        }
    }

    private hasActiveTransferAt(relPath: string): boolean {
        if (!relPath) {
            return false;
        }
        for (const transfer of this.activeTransfers.values()) {
            if (transfer.relPath === relPath) {
                return true;
            }
        }
        return false;
    }

    // Notes a local path reported by the watcher as pending upload (or clears it if deleted, ignored, hidden, cut short,
    // or already synced unchanged) before it waits for a localChangeSlots turn (#53).
    private noteLocalChangePending(relPath: string): void {
        const settings = this.stateDb.getSettings();
        if (
            !relPath ||
            matchesIgnorePatterns(relPath, settings.ignorePatterns) ||
            this.policy.hiddenBy(relPath)?.hide === 'hidden'
        ) {
            this.clearPendingUpload(relPath);
            return;
        }
        let st: Stats | undefined;
        try {
            if (this.symlinkIn(relPath) !== null) {
                this.clearPendingUpload(relPath);
                return;
            }
            st = lstatSync(this.localPath(relPath), { throwIfNoEntry: false });
        } catch {
            this.clearPendingUploadsWithin(relPath);
            return;
        }
        if (!st) {
            this.clearPendingUploadsWithin(relPath);
            return;
        }
        if (st.isDirectory()) {
            if (!this.liveIndexEntry(relPath)) {
                this.markPendingUpload(relPath);
            }
            return;
        }
        if (!st.isFile() || this.stateDb.getCutShort(relPath)) {
            this.clearPendingUpload(relPath);
            return;
        }
        const dbRecord = this.stateDb.getItemByPath(relPath);
        const unchanged =
            dbRecord?.type === 'file' &&
            dbRecord.syncStatus === 'synced' &&
            !changedSinceRecord(st, dbRecord) &&
            notWrittenSince(st, dbRecord) &&
            !this.beingReplaced(relPath);
        if (unchanged) {
            this.clearPendingUpload(relPath);
        } else {
            this.markPendingUpload(relPath);
        }
    }

    // The names in a folder of the local root (engine temp files left out), or null when it isn't a folder here
    private localChildNames(rel: string): string[] | null {
        return this.localChildren(rel)?.names ?? null;
    }

    // The same, with which of them are symbolic links
    private localChildren(rel: string): { names: string[]; links: Set<string> } | null {
        try {
            if (this.symlinkIn(rel) !== null) {
                return null;
            }
            const folder = this.localPath(rel);
            const names: string[] = [];
            const links = new Set<string>();
            for (const entry of readdirSync(folder, { withFileTypes: true })) {
                if (isEngineTempName(entry.name)) {
                    continue;
                }
                names.push(entry.name);
                if (isSymlinkEntry(folder, entry)) {
                    links.add(entry.name);
                }
            }
            return { names, links };
        } catch {
            return null;
        }
    }

    // An item here only, as it waits to upload (syncing), or worse as recorded at or below it (below: see transfersBelow).
    // Symbolic links aren't synced and get no emblem (#540).
    private localOnlyState(rel: string, ignorePatterns: string[], below: Transfer = null): ItemState | null {
        // Ignored, or held for the user after a rename to a name that can't be one here (#541): not waiting to upload
        if (matchesIgnorePatterns(rel, ignorePatterns) || this.stateDb.nameHeld(rel)) {
            return null;
        }
        try {
            if (this.symlinkIn(rel) !== null) {
                return null;
            }
        } catch {
            return null;
        }
        const taken = this.namesTaken.has(rel) || this.nameTakenAbove(rel);
        return { availability: 'downloaded', transfer: worseTransfer(taken ? 'error' : 'syncing', below) };
    }

    // The worst transfer at or below each child of a folder, by the child's name: uploads and downloads under way,
    // pending local uploads (#53), opens of online-only files (syncing), errors and files cut short by the drive's disk
    // guard (#300), and unresolved conflicts
    private transfersBelow(folderRel: string): Map<string, Transfer> {
        const prefix = folderRel === '' ? '' : `${folderRel}/`;
        const below = (column: string) => (folderRel === '' ? `${column} != ''` : `(${column} >= $lo AND ${column} < $hi)`);
        const params = { $prefix: prefix, ...(folderRel === '' ? {} : { $lo: prefix, $hi: `${folderRel}0` }) };
        const firstSegment = (column: string) =>
            `CASE WHEN instr(substr(${column}, length($prefix) + 1), '/') > 0
                  THEN substr(substr(${column}, length($prefix) + 1), 1, instr(substr(${column}, length($prefix) + 1), '/') - 1)
                  ELSE substr(${column}, length($prefix) + 1) END`;
        const rows = this.stateDb.connection
            .query(
                `SELECT ${firstSegment('localRelPath')} AS name,
                        CASE WHEN syncStatus = 'error' THEN 'error' ELSE 'syncing' END AS transfer
                   FROM synced_items
                  WHERE syncStatus IN ('uploading', 'downloading', 'error') AND ${below('localRelPath')}
                 UNION ALL
                 SELECT ${firstSegment('localRelPath')} AS name, 'conflict' AS transfer
                   FROM conflicts WHERE resolved = 0 AND ${below('localRelPath')}
                 UNION ALL
                 SELECT ${firstSegment('relPath')} AS name, 'error' AS transfer
                   FROM cut_short_files WHERE ${below('relPath')}`,
            )
            .all(params) as { name: string; transfer: Exclude<Transfer, null> }[];
        const out = new Map<string, Transfer>();
        for (const row of rows) {
            out.set(row.name, worseTransfer(out.get(row.name) ?? null, row.transfer));
        }
        const ignorePatterns = this.stateDb.getSettings().ignorePatterns;
        const mark = (relPath: string, as: Exclude<Transfer, null> = 'syncing') => {
            if (!relPath || relPath === folderRel || !relPath.startsWith(prefix)) {
                return;
            }
            if (matchesIgnorePatterns(relPath, ignorePatterns) || this.policy.hiddenBy(relPath)?.hide === 'hidden') {
                return;
            }
            const name = relPath.slice(prefix.length).split('/')[0]!;
            out.set(name, worseTransfer(out.get(name) ?? null, as));
        };
        for (const opening of [...this.hydrations.keys(), ...this.keeping.keys()]) {
            mark(opening);
        }
        for (const transfer of this.activeTransfers.values()) {
            mark(transfer.relPath);
        }
        for (const pending of this.pendingUploads) {
            mark(pending);
        }
        for (const waiting of this.waitingForRoom.keys()) {
            mark(waiting);
        }
        for (const taken of this.namesTaken) {
            if (this.localItemExists(taken)) {
                mark(taken, 'error');
            }
        }
        return out;
    }

    // Downloads an online-only file into the backing store, for the virtual drive to open it (an app opened it). Calls for
    // the same path while one runs get that one; a file already here resolves at once. Nothing waits for the download,
    // and whatever happens to the item meanwhile wins (see hydrateFile). The user is told when the download takes over
    // 2 s, and when it fails; once the file is here, GNOME's failed-thumbnail record of it goes, so its thumbnail shows.
    // A rename, delete or cloud move of it meanwhile makes it reject with ENOENT. Rejects with a DriveOpError:
    // `Hidden: <path>` (EACCES) for an item hidden or being hidden, `Not in Proton Drive: <path>` (ENOENT), `Not a file:
    // <path>` (EIO), `Not enough room on this computer's disk` (ENOSPC) for a download that would leave the disk with
    // less than the reserve (see roomToDownload), or the download's error (EIO); with `Invalid path: <path>` for a path
    // that climbs out of My files.
    hydrate(relPath: string, opts: { opener?: string } = {}): Promise<void> {
        let rel: string;
        try {
            // An app the user blocked is refused first, quietly: it may be walking a whole folder
            if (opts.opener !== undefined && this.stateDb.getSettings().blockedApps.includes(opts.opener)) {
                throw new DriveOpError('EACCES', `Blocked: ${opts.opener}`);
            }
            this.refuseWhileHeld();
            this.refuseWhileFilesGone();
            rel = normalizeDrivePath(relPath);
            this.refusePlaceholder(rel);
        } catch (error: unknown) {
            return Promise.reject(error);
        }
        const running = this.hydrations.get(rel);
        if (running) {
            return running;
        }
        const run = this.hydrateNow(rel, opts.opener).finally(() => {
            this.hydrations.delete(rel);
            this.stateEvents.touch(rel);
        });
        this.hydrations.set(rel, run);
        this.stateEvents.touch(rel); // shown as syncing while it opens
        return run;
    }

    // A large file that an app reads in parts (#516) comes here in full meanwhile, as the user chose in Settings (#795): a
    // download like that of an open (see hydrateFile), but one nobody waits for. It goes in the sync's line rather than
    // the apps', begins no further part of the file while `wait` answers true or syncing is paused, and says nothing to
    // the user. A later choice about the file (Free up space, say), its going elsewhere, or the switch turned off ends
    // it, and so does stop().
    // Never rejects: answers false for one that may be tried again later (no room, no connection, paused), true for
    // one that is settled: here now, on its way already, or not to be had.
    async keepOpened(relPath: string, opts: { uid: string; opener?: string; wait: () => boolean }): Promise<boolean> {
        const rel = normalizeDrivePath(relPath);
        const { uid } = opts;
        if (this.keeping.has(rel)) {
            return true;
        }
        const keep: Keep = { stop: new AbortController(), begun: false, waitedFor: false, run: Promise.resolve() };
        const waits = () => {
            try {
                if (this.hydratableEntry(rel).uid !== uid) throw new DriveOpError('ENOENT', `Not in Proton Drive: ${rel}`);
            } catch (error: unknown) {
                keep.stop.abort(error); // Renamed, deleted or hidden: it wouldn't be put in place
            }
            if (keep.waitedFor) return false;
            const { keepLargeFiles, paused } = this.stateDb.getSettings();
            if (!keepLargeFiles) keep.stop.abort(new DriveOpError('EIO', `No longer kept as it is read: ${rel}`));
            return paused || opts.wait();
        };
        const download = async (): Promise<boolean> => {
            const file = await this.streamable(rel, { opener: opts.opener }).catch(() => null);
            if (file?.uid !== uid || keep.stop.signal.aborted) return true;
            if (this.stateDb.getSettings().paused) return false;
            const { signal } = keep.stop;
            if (await this.observingLocal((since) => this.hydrateFile(rel, since, () => (keep.begun = true), { signal, waits }))) {
                await this.forgetFailedThumbnailOf(rel);
            }
            return true;
        };
        const run = download()
            .catch((error: unknown) => {
                if (keep.stop.signal.aborted) return true;
                this.logger.info(`${rel} isn't kept here for now: ${messageOf(error)}`);
                return error instanceof DriveOpError && error.code !== 'EIO' && error.code !== 'ENOSPC';
            })
            .finally(() => {
                this.keeping.delete(rel);
                this.stateEvents.touch(rel);
            });
        keep.run = run;
        this.keeping.set(rel, keep); // at once, so that whatever is to end it finds it
        this.stateEvents.touch(rel);
        return run;
    }

    // Ends the downloads of files kept as they are read (see keepOpened), at a path or inside it
    private stopKeeping(relPath: string): void {
        for (const [rel, keep] of this.keeping) {
            if (relPath === '' || isSameOrUnder(rel, relPath)) {
                keep.stop.abort(new DriveOpError('EIO', `No longer kept as it is read: ${rel}`));
            }
        }
    }

    // Tells the user that a file an app opened couldn't come from Proton Drive
    openFailed(rel: string, cause: unknown, message = messageOf(cause)): void {
        const name = path.posix.basename(rel);
        sendDesktopNotification({
            title: `Couldn't open ${name}`,
            body:
                lostConnection(cause) || cause instanceof AbortError
                    ? `${name} can't be downloaded while Proton Drive is unreachable. Try again once you are back online.`
                    : `${name} could not be downloaded: ${message}`,
            urgency: 'normal',
            enabled: this.stateDb.getSettings().notificationsEnabled,
        });
    }

    // The file an app may read in parts as they come (#516): its entry, or null when it is to be opened whole, as hydrate
    // does: here already, on its way here, or marked Always keep on this device. Refuses what hydrate refuses.
    async streamable(relPath: string, opts: { opener?: string } = {}): Promise<{ rel: string; uid: string; size: number } | null> {
        if (opts.opener !== undefined && this.stateDb.getSettings().blockedApps.includes(opts.opener)) {
            throw new DriveOpError('EACCES', `Blocked: ${opts.opener}`);
        }
        this.refuseWhileHeld();
        this.refuseWhileFilesGone();
        const rel = normalizeDrivePath(relPath);
        this.refusePlaceholder(rel);
        if (this.symlinkIn(rel) !== null || this.hydrations.has(rel) || (await this.existsLocally(rel))) {
            return null;
        }
        const { uid, size } = this.hydratableEntry(rel);
        if (!this.auth.isLoggedIn()) {
            throw new DriveOpError('EIO', 'Sign in to Proton Drive to download it');
        }
        return this.policy.isPinned(rel) ? null : { rel, uid, size };
    }

    // A download began for this app, in My files or the drive's Shared with me folder: one app downloading many files in a
    // minute is noticed (#632)
    countDownload(opener: string | undefined): void {
        const count = this.downloadWatch.record(opener);
        if (count !== null && opener !== undefined) {
            this.noticeMassDownload(opener, count);
        }
    }

    // One app downloaded many files in the last minute: the user is told, and can block it from the notification. Without
    // buttons (an old notify-send), the notification says where to block it instead.
    private noticeMassDownload(app: string, count: number): void {
        const enabled = this.stateDb.getSettings().notificationsEnabled;
        if (!enabled) {
            return;
        }
        const title = `${app} is downloading many files from Proton Drive`;
        const body = `It has downloaded ${count} files in the last minute.`;
        this.logger.info(`${title} (${count} in the last minute)`);
        const ask = this.options.askWithActions ?? sendActionNotification;
        void ask({ title, body, actions: [{ key: 'block', label: 'Block this app' }], enabled })
            .then((choice) => {
                if (choice === 'block') {
                    this.blockApp(app);
                } else if (choice === 'unsupported') {
                    sendDesktopNotification({ title, body: `${body} You can block it in Proton Drive's Settings.`, enabled });
                }
            })
            .catch(() => {});
    }

    // Adds an app to the blocklist (the user chose Block this app), unless it is there already or the list is full
    private blockApp(app: string): void {
        const current = this.stateDb.getSettings().blockedApps;
        const next = current.includes(app) ? current : [...current, app];
        if (problemWithBlockedApps(next) !== null) {
            this.logger.warn(`Can't block ${app}: ${problemWithBlockedApps(next)}`);
            return;
        }
        if (next !== current) {
            this.stateDb.updateSettings({ blockedApps: next });
            this.logger.info(`Blocked ${app} from downloading files from Proton Drive`);
        }
        sendDesktopNotification({
            title: `${app} is blocked`,
            body: "It can't download files from Proton Drive any more. Unblock it in Settings.",
            enabled: this.stateDb.getSettings().notificationsEnabled,
        });
    }

    private async hydrateNow(rel: string, opener: string | undefined): Promise<void> {
        const name = path.posix.basename(rel);
        // Counted from when the download itself starts: a refusal, or a slow look-up before it, says nothing
        let slowNotice: ReturnType<typeof setTimeout> | undefined;
        const downloadStarted = () => {
            if (slowNotice === undefined) {
                this.countDownload(opener);
            }
            slowNotice ??= setTimeout(() => {
                sendDesktopNotification({
                    title: `Downloading ${name}…`,
                    body: 'It opens once it is on this computer.',
                    urgency: 'low',
                    enabled: this.stateDb.getSettings().notificationsEnabled,
                });
            }, this.slowDownloadNoticeMs);
        };
        try {
            const keep = this.keeping.get(rel);
            if (keep?.begun) {
                downloadStarted(); // Coming here already, and faster now
                keep.waitedFor = true;
            } else {
                keep?.stop.abort(new DriveOpError('EIO', `Downloaded for an app: ${rel}`));
            }
            await keep?.run; // Over, it holds no room either. Should it not be here then, it is downloaded now
            if (await this.observingLocal((since) => this.hydrateFile(rel, since, downloadStarted))) {
                await this.forgetFailedThumbnailOf(rel);
            }
        } catch (error: unknown) {
            const failure = error instanceof DriveOpError ? error : new DriveOpError('EIO', messageOf(error), { cause: error });
            // A download that failed (not a refusal: hidden, not there, or not a file)
            if (failure.code === 'EIO' && !failure.message.startsWith('Not a file:')) {
                this.logger.warn(`Could not download ${rel} for an app to open it: ${failure.message}`);
                this.openFailed(rel, failure.cause ?? error, failure.message);
            }
            throw failure;
        } finally {
            clearTimeout(slowNotice);
        }
    }

    // The download runs outside availabilityRun, into a staging file at the root of the backing store (where a rename of
    // a folder above the item can't take it), so nothing waits for it: renames, deletes, availability changes, other
    // opens and local change handling all go on meanwhile. Only placing it takes a turn there, for a moment, and whatever
    // happened meanwhile wins: a rename, delete or hide, a cloud move followed here, or a file written at the path (never
    // replaced). The staging file goes whatever happens. A download that wouldn't leave the disk its reserve is refused
    // before anything is asked of Proton Drive, by the size the index has, and again once the node is read if Proton
    // Drive says it is bigger (see roomToDownload). Returns whether it placed the file (false when a local copy is there
    // instead, which is what opens).
    private async hydrateFile(
        rel: string,
        since: number,
        downloadStarted: () => void,
        keep?: { signal: AbortSignal; waits: () => boolean }, // nobody waits for it (see keepOpened)
    ): Promise<boolean> {
        const symlinkRel = this.symlinkIn(rel);
        if (symlinkRel !== null) {
            this.noteSkippedSymlink(symlinkRel);
            throw new DriveOpError('EPERM', `Symbolic links aren't synced: ${symlinkRel}`);
        }
        if (await this.existsLocally(rel)) {
            return false;
        }
        const entry = this.hydratableEntry(rel);
        if (!this.auth.isLoggedIn()) {
            throw new DriveOpError('EIO', 'Sign in to Proton Drive to download it');
        }
        const promised = keep ? keepKey(rel) : rel;
        await this.roomToDownload(promised, entry.size);
        try {
            return await this.downloadForOpen(rel, entry, since, downloadStarted, keep);
        } finally {
            this.hydrationSizes.delete(promised);
        }
    }

    // Whether this computer's disk has room for a download for an open (#301): the store's disk, as read now, must keep
    // the drive's reserve (LOCAL_RESERVE_BYTES, as the helper's guard does for writes, #295) once `size` bytes, and the
    // whole of each other download for an open under way, are on it. If not, it is refused with ENOSPC (the app is told
    // "No space left on device"), as a refusal for room the status tells of (see driveRefused), and logged, no more than
    // once every ROOM_REFUSAL_LOGGED_EVERY_MS. If it has room, the download counts as `size` (hydrationSizes) until it
    // ends, for the next check. Checked again with a bigger size (Proton Drive's, once the node is read), with the bytes
    // it already counts as `counted`, the count goes up to it, or the download is refused. A size of 0 has nothing to
    // make room for, as the guard never refuses what doesn't grow a file: it isn't checked (a file whose size the index
    // doesn't have, which it says is 0, is checked once the node is read). A disk that can't be read refuses nothing, as
    // before the check: that is logged, once until a reading works again. Nothing runs between the reading and the
    // count, so two opens at once can't both squeeze into the room of one. What else is written meanwhile isn't counted
    // here (the drive helper's guard doesn't know of these downloads either): watchRoom stops the download then (#771).
    // A download no app waits for is refused the same way, under a key of its own (syncDownloadKey, keepKey), with
    // nothing said: its caller has it wait (see onceThereIsRoom, #342, and keepOpened).
    private async roomToDownload(rel: string, size: number, counted = 0): Promise<void> {
        const available = size === 0 ? null : await this.diskFreeIfRead();
        if (this.leavesReserve(available, size, counted)) {
            this.hydrationSizes.set(rel, size); // At once: nothing may run between the reading and the count
            return;
        }
        if (!rel.includes('\0')) {
            this.driveRefused(size, available!);
            this.logRoomRefusal(`download ${rel} for an app to open it`, size, available!);
        }
        throw new NoRoomError();
    }

    // Looks at the store's disk as a download runs, and stops it with a NoRoomError once the reserve is gone
    private watchRoom(): RoomWatch {
        return watchRoom(() => this.diskFreeNow(), LOCAL_RESERVE_BYTES, (free) => new NoRoomError(free));
    }

    // A download an app or the user waits for that stopped partway for room (#771) is told of as one refused before it
    // began: by the status, and in the log
    private noteStoppedForRoom(error: unknown, what: string, size: number): void {
        if (error instanceof NoRoomError && error.stoppedAt !== null) {
            this.driveRefused(size, error.stoppedAt);
            this.logRoomRefusal(what, size, error.stoppedAt);
        }
    }

    // The free bytes of the store's disk now, or null if they can't be read
    private async diskFreeIfRead(): Promise<number | null> {
        try {
            const available = await this.diskFreeNow();
            this.hydrateDiskUnreadLogged = false;
            return available;
        } catch (error: unknown) {
            if (!this.hydrateDiskUnreadLogged) {
                this.hydrateDiskUnreadLogged = true;
                this.logger.warn(`Couldn't read the free space of this computer's disk before a download: ${messageOf(error)}`);
            }
            return null;
        }
    }

    // Whether the store's disk, with `available` bytes free by a reading just made, keeps the reserve once `size` more and
    // the downloads under way are on it, those of the other engines (the backed-up folders) on the same disk included. True
    // when it couldn't be read, or there is nothing to make room for. Never waits (see roomToDownload)
    private leavesReserve(available: number | null, size: number, counted = 0): boolean {
        if (available === null || size === 0) {
            return true;
        }
        const dev = this.storeDisk();
        let underWay = -counted;
        for (const bytes of this.hydrationSizes.values()) {
            underWay += bytes;
        }
        if (dev !== null) {
            for (const other of this.options.otherEngines?.() ?? []) {
                underWay += other.roomPromised?.(dev) ?? 0;
            }
        }
        return available - (size + underWay) >= LOCAL_RESERVE_BYTES;
    }

    // Whether there is room for a download now, which counts nothing: the download itself is checked again as it begins
    private async hasRoomFor(size: number): Promise<boolean> {
        return this.leavesReserve(await this.diskFreeIfRead(), size);
    }

    // The disk the store is on, by its device number
    private storeDisk(): number | null {
        try {
            return statSync(this.localRoot()).dev;
        } catch {
            return null;
        }
    }

    // What this engine's downloads under way are still to put on that disk (see leavesReserve)
    roomPromised(dev: number): number {
        let bytes = 0;
        for (const size of this.hydrationSizes.values()) {
            bytes += size;
        }
        return bytes > 0 && this.storeDisk() === dev ? bytes : 0;
    }

    private async sizeHere(fullPath: string): Promise<number> {
        return (await lstat(fullPath).catch(() => null))?.size ?? 0;
    }

    // Runs a download of the sync's own if this computer's disk has room for it (#342). If not, or if the disk filled up as
    // it ran, it waits, which is no failure: nothing here changes, the status counts it, and the next passes try again
    // until there is room.
    private async onceThereIsRoom(relPath: string, size: number, download: () => Promise<unknown>): Promise<void> {
        const before = this.waitingForRoom.get(relPath);
        let stopped = false;
        if (!before || this.settleNow() >= before.retryAt) {
            if (await this.hasRoomFor(size)) {
                try {
                    await download();
                    this.forgetWaitingForRoom(relPath);
                    return;
                } catch (error: unknown) {
                    if (!(error instanceof NoRoomError)) {
                        this.forgetWaitingForRoom(relPath); // It fails for another reason now, which is what is said
                        throw error;
                    }
                    stopped = error.stoppedAt !== null;
                }
            }
        }
        const retryAt = stopped ? this.settleNow() + ROOM_RETRY_MS : (before?.retryAt ?? 0);
        if (this.waitingForRoom.size === 0) {
            // The first of a shortage: the status counts them all
            const details = `Waiting for room on this computer's disk: Proton Drive keeps ${RESERVE_TEXT} free on it`;
            this.stateDb.logActivity({ action: 'sync', localRelPath: relPath, details });
        }
        this.waitingForRoom.set(relPath, { bytes: size, pass: this.reconcilePasses, retryAt });
        if (!before) {
            this.logger.info(`${relPath} waits for room to download: Proton Drive keeps ${RESERVE_TEXT} free on this computer's disk (${size} bytes asked)`);
            this.stateEvents.touch(relPath);
        }
    }

    private forgetWaitingForRoom(relPath: string): void {
        if (this.waitingForRoom.delete(relPath)) {
            this.stateEvents.touch(relPath);
        }
    }

    private forgetWaitingForRoomWithin(relPath: string): void {
        for (const waiting of [...this.waitingForRoom.keys()]) {
            if (relPath === '' || isWithin(waiting, relPath)) {
                this.forgetWaitingForRoom(waiting);
            }
        }
    }

    // A conflict the user settles by hand, with no room for Proton Drive's version: said before anything is done
    private async refuseWithoutRoom(size: number): Promise<void> {
        if (!(await this.hasRoomFor(size))) {
            throw new ConflictRefusedError(
                409,
                `Not enough room on this computer's disk for Proton Drive's version: Proton Drive keeps ${RESERVE_TEXT} free on it. Free up some space, then try again`,
            );
        }
    }

    // The log's line for an open refused for room (see roomToDownload), unless one was written in the last
    // ROOM_REFUSAL_LOGGED_EVERY_MS: the status says the disk is almost full, and this is where the user finds which
    // file, and how much it asked for
    private logRoomRefusal(what: string, size: number, available: number): void {
        const now = this.settleNow();
        const last = this.roomRefusalLoggedAt;
        if (last !== null && now >= last && now - last < ROOM_REFUSAL_LOGGED_EVERY_MS) {
            return;
        }
        this.roomRefusalLoggedAt = now;
        this.logger.info(
            `Not enough room to ${what}: Proton Drive keeps ${RESERVE_TEXT} free on this computer's disk (${size} bytes asked, ${available} available)`,
        );
    }

    // hydrateFile's download, once there is room for it
    private async downloadForOpen(
        rel: string,
        entry: RemoteIndexEntry,
        since: number,
        downloadStarted: () => void,
        keep?: { signal: AbortSignal; waits: () => boolean },
    ): Promise<boolean> {
        let node: NodeEntity;
        try {
            node = await this.sdk.getNode(entry.uid);
        } catch (error: unknown) {
            if (error instanceof ValidationError) {
                throw new DriveOpError('ENOENT', `Not in Proton Drive: ${rel}`, { cause: error });
            }
            throw new DriveOpError('EIO', messageOf(error), { cause: error });
        }
        if (node.trashTime) {
            throw new DriveOpError('ENOENT', `Not in Proton Drive: ${rel}`);
        }
        if (node.type !== NodeType.File || isUnsupportedRemoteNode(node)) {
            throw new DriveOpError('EIO', `Not a file: ${rel}`);
        }
        // Proton Drive's own size, which the index may not have had: a file whose size it doesn't claim (0 in the
        // index), or a newer version, bigger. Without a claimed size, the stored size (encrypted, so never less) stands in.
        const size = node.activeRevision?.claimedSize ?? node.activeRevision?.storageSize ?? 0;
        const promised = keep ? keepKey(rel) : rel;
        const counted = this.hydrationSizes.get(promised) ?? 0;
        if (size > counted) {
            await this.roomToDownload(promised, size, counted);
        }
        const room = this.watchRoom();
        const staging = this.localPath(`${HYDRATE_STAGING_PREFIX}${randomUUID()}`);
        const transferId = `${keep ? 'keep' : 'dl'}:${rel}`;
        this.hydrateStaging.add(staging);
        this.activeTransfers.set(transferId, {
            id: transferId,
            direction: 'download',
            relPath: rel,
            bytesTransferred: 0,
            totalBytes: node.activeRevision?.claimedSize ?? 0,
            startedAt: Date.now(),
        });
        try {
            let downloaded: { sha1: string; size: number; mtimeMs: number };
            try {
                downloaded = await downloadRevisionToFile({
                    sdk: this.sdk,
                    logger: this.logger,
                    remoteNode: node,
                    filePath: staging,
                    forApp: !keep,
                    onStart: downloadStarted,
                    signal: keep ? AbortSignal.any([room.signal, keep.signal]) : room.signal,
                    waits: keep?.waits,
                    onProgress: (bytes, total) => {
                        room.onProgress(bytes);
                        if (keep && this.hydrationSizes.has(promised)) {
                            this.hydrationSizes.set(promised, Math.max(0, size - bytes)); // It takes long: the rest is on the disk
                        }
                        const transfer = this.activeTransfers.get(transferId);
                        if (transfer) {
                            transfer.bytesTransferred = bytes;
                            transfer.totalBytes = total;
                        }
                    },
                });
            } catch (error: unknown) {
                if (keep?.signal.aborted) {
                    throw error;
                }
                if (error instanceof NoRoomError) {
                    if (!keep) this.noteStoppedForRoom(error, `finish downloading ${rel} for an app to open it`, size);
                    throw error; // "No space left on device", as for one refused before it began
                }
                if (!keep) this.stateDb.logActivity({ action: 'error', localRelPath: rel, details: `Download failed: ${messageOf(error)}` });
                throw new DriveOpError('EIO', messageOf(error), { cause: error });
            }
            return await this.inAvailabilityRun(() => this.placeHydrated(rel, node, staging, downloaded, since, keep?.signal));
        } finally {
            this.activeTransfers.delete(transferId);
            await unlink(staging).catch(() => {});
            this.hydrateStaging.delete(staging);
        }
    }

    // The index entry of a file hydrate can download: `Hidden: <path>` (EACCES) for an item hidden or being hidden; `Not
    // in Proton Drive: <path>` (ENOENT) for an ignored name, or one with no entry here, or an entry that a pending
    // operation takes elsewhere (a second copy of that node would come down); `Not a file: <path>` (EIO) for a folder,
    // provisional ones included, whose uid is never asked about.
    private hydratableEntry(rel: string): RemoteIndexEntry {
        if (this.policy.hiddenBy(rel) !== null) {
            throw new DriveOpError('EACCES', `Hidden: ${rel}`);
        }
        const entry = matchesIgnorePatterns(rel, this.stateDb.getSettings().ignorePatterns) ? null : this.liveIndexEntry(rel);
        if (!entry) {
            throw new DriveOpError('ENOENT', `Not in Proton Drive: ${rel}`);
        }
        if (isProvisional(entry.uid) || entry.type !== 'file') {
            throw new DriveOpError('EIO', `Not a file: ${rel}`);
        }
        return entry;
    }

    // Puts a downloaded file in place, in its turn on availabilityRun, if the path still leads to its node (see
    // hydrateFile), making the folders above it that aren't on this computer. From the last look to the record nothing
    // can run in between, and something put at the path meanwhile is never replaced.
    private async placeHydrated(
        rel: string,
        node: NodeEntity,
        staging: string,
        downloaded: { sha1: string; mtimeMs: number },
        since: number,
        stop?: AbortSignal,
    ): Promise<boolean> {
        this.recoverLocalMove();
        const stillThere = () => {
            stop?.throwIfAborted(); // Freed, say, after the last of it came (checking a large file takes a while)
            const unavailable = storageProblem(this.stateDb);
            if (unavailable) throw new DriveOpError('EIO', unavailable);
            if (this.hydratableEntry(rel).uid !== node.uid) {
                throw new DriveOpError('ENOENT', `Not in Proton Drive: ${rel}`);
            }
        };
        if (this.localItemExists(rel)) {
            return false;
        }
        stillThere();
        const root = this.localRoot();
        const symlinkRel = findSymlinkInPath(root, rel);
        if (symlinkRel !== null) {
            this.noteSkippedSymlink(symlinkRel);
            throw new DriveOpError('EPERM', `Symbolic links aren't synced: ${symlinkRel}`);
        }
        const target = localPathIn(root, rel);
        const madeFrom = await this.firstMissingAncestor(rel);
        for (let slash = rel.indexOf('/'); slash !== -1; slash = rel.indexOf('/', slash + 1)) {
            this.watcher.suppressPath(rel.slice(0, slash));
        }
        this.watcher.suppressPath(rel);
        let placed = false;
        let size = 0;
        try {
            if (madeFrom !== null) {
                await ensureNoSymlinkDir(root, parentOf(rel));
            }
            const readFrom = Date.now(); // before it is placed (see placedReadAt)
            // Its time set, and looked at, before it is placed: set after, a write between the placing and the setting
            // (by the app that opened it) would get the cloud's time and pass for the download (#199)
            const mtime = new Date(downloaded.mtimeMs);
            try {
                utimesSync(staging, mtime, mtime);
            } catch {
                // Keeps the time it was written at
            }
            const placing = lstatSync(staging);
            if (!this.localItemExists(rel)) {
                stillThere();
                if (findSymlinkInPath(root, rel) !== null) {
                    throw new DriveOpError('EPERM', `Symbolic links aren't synced: ${rel}`);
                }
                placed = moveWithoutReplacing(staging, target);
            }
            if (placed) {
                const st = lstatSync(target);
                size = placing.size;
                this.recordSynced(
                    {
                        localRelPath: rel,
                        nodeUid: node.uid,
                        parentNodeUid: node.parentUid ?? null,
                        type: 'file',
                        localSha1: downloaded.sha1,
                        remoteSha1: node.activeRevision?.claimedDigests?.sha1 ?? null, // as the cloud claims it
                        localMtimeMs: placing.mtimeMs,
                        remoteMtimeMs: (node.activeRevision?.claimedModificationTime ?? node.modificationTime).getTime(),
                        size: placing.size,
                        syncStatus: 'synced',
                        lastError: null,
                        // Written meanwhile: not what was downloaded, so looked at again
                        contentReadAt: isSameFileAs(st, placing) ? placedReadAt(st.ctimeMs, readFrom) : null,
                    },
                    since,
                );
            }
        } catch (error: unknown) {
            if (!placed && madeFrom !== null) {
                await this.removeEmptyFolders(parentOf(rel), madeFrom);
            }
            throw error instanceof DriveOpError ? error : new DriveOpError('EIO', messageOf(error), { cause: error });
        }
        if (!placed) {
            if (madeFrom !== null) {
                await this.removeEmptyFolders(parentOf(rel), madeFrom);
            }
            // Something was put there meanwhile, and it is what opens; or the move left the file where it was
            if (this.localItemExists(rel)) {
                return false;
            }
            throw new DriveOpError('EIO', `${rel} could not be put in place`);
        }
        this.stateDb.logActivity({
            action: 'download',
            localRelPath: rel,
            details: `Downloaded from Proton Drive (${formatBytes(size)})`,
            bytesTransferred: size,
        });
        return true;
    }

    // Staging files of hydrates that a crash or a kill interrupted (see hydrateFile), at the root of the backing store
    private async sweepHydrateStaging(): Promise<void> {
        const root = this.localRoot();
        for (const name of await readdir(root).catch(() => [] as string[])) {
            if (!name.startsWith(HYDRATE_STAGING_PREFIX)) {
                continue;
            }
            const fullPath = localPathIn(root, name);
            if (!this.hydrateStaging.has(fullPath)) {
                await unlink(fullPath).catch(() => {});
            }
        }
    }

    // The topmost folder above relPath missing on this computer, or null when they are all here
    private async firstMissingAncestor(relPath: string): Promise<string | null> {
        for (let slash = relPath.indexOf('/'); slash !== -1; slash = relPath.indexOf('/', slash + 1)) {
            const folder = relPath.slice(0, slash);
            if (!(await this.existsLocally(folder))) {
                return folder;
            }
        }
        return null;
    }

    // Removes the folders from `from` up to `upTo` (both included) while they are empty
    private async removeEmptyFolders(from: string, upTo: string): Promise<void> {
        for (let folder = from; isWithin(folder, upTo); folder = parentOf(folder)) {
            try {
                await rmdir(this.localPath(folder));
            } catch {
                return; // Not empty (something was put there meanwhile), or gone already
            }
            if (folder === upTo) {
                return;
            }
        }
    }

    private async forgetFailedThumbnailOf(rel: string): Promise<void> {
        try {
            const mountFullPath = localPathIn(this.stateDb.getSettings().syncDir, rel);
            await (this.options.forgetFailedThumbnail ?? forgetFailedThumbnail)(mountFullPath);
        } catch (error: unknown) {
            this.logger.warn(`Could not clear the failed thumbnail of ${rel}: ${error}`);
        }
    }

    // Sends the journalled renames, moves and deletes to Proton Drive, in the order they were made (spec §5.2). A network
    // or server error leaves the operation pending and stops until the next time; nothing runs while paused. It never runs
    // alongside a sync pass's walk or one of its listings, which it would make out of date: asked during a pass, it runs
    // once the walk is over, between two listings of the pass's crawl of online-only folders (see indexRemoteSubtree), or
    // once the pass is over when it has no crawl or the crawl is done (#235).
    async replayRemoteOps(): Promise<void> {
        if (this.reconcileRunning) {
            this.replayAfterPass = true;
            return;
        }
        await this.runReplay();
    }

    private runReplay(): Promise<void> {
        if (this.holding()) {
            return Promise.resolve(); // Sent after the move, by the pass at start()
        }
        if (this.accountMismatch) {
            return Promise.resolve(); // Its changes are for the other account's nodes: never sent to this one (#35)
        }
        if (this.replayRun) {
            this.replayAgain = true; // What was journalled meanwhile goes too
            return this.replayRun;
        }
        const run = (async () => {
            try {
                if (!(await this.verifyAccount())) {
                    return; // Never sent before the account is checked to be the records' (#35): the next pass sends it
                }
                do {
                    this.replayAgain = false;
                    await this.replayPending();
                } while (this.replayAgain);
            } catch (error: unknown) {
                this.logger.warn(`Could not send changes made through the drive to Proton Drive; trying again later: ${error}`);
            } finally {
                this.replayRun = null;
            }
        })();
        this.replayRun = run;
        return run;
    }

    private async replayPending(): Promise<void> {
        this.recoverLocalMove();
        if (this.stateDb.getMeta(LOCAL_MOVE_IN_PROGRESS) !== null) {
            return; // Kept while the files are missing: what the move journalled waits until it is settled (#334)
        }
        let previousId = -1;
        let runsLeft = 0;
        for (;;) {
            if (this.stateDb.getSettings().paused || !this.auth.isLoggedIn()) {
                return;
            }
            const op = this.journal.pending()[0];
            if (!op) {
                return;
            }
            // Every step settles its operation, stops, or asks to run it again (a few times at most): one coming back
            // otherwise would be a bug, never a reason to loop
            if (op.id === previousId) {
                if (runsLeft === 0) {
                    return;
                }
                runsLeft -= 1;
            } else {
                runsLeft = 3;
            }
            previousId = op.id;
            const { retryAfter } = this.journal.failures(op.id);
            if (retryAfter !== null && Date.now() < retryAfter) {
                return; // Backing off (see replayFailed): everything after it waits, keeping the order
            }
            const next = op.kind === 'trash' ? await this.replayTrash(op) : await this.replayMove(op);
            if (next === 'stop') {
                return;
            }
            if (next !== 'again') {
                runsLeft = 0;
            }
        }
    }

    private async renameLocally(fromRel: string, toRel: string, noReplace: boolean): Promise<void> {
        this.recoverLocalMove();
        for (const p of [fromRel, toRel]) {
            if (this.policy.hiddenBy(p)?.hide === 'hidden') {
                throw new DriveOpError('EACCES', `Hidden: ${p}`);
            }
        }
        const root = this.localRoot();
        const fromAncestorLink = findSymlinkInPath(root, parentOf(fromRel));
        if (fromAncestorLink !== null) {
            this.noteSkippedSymlink(fromAncestorLink);
            throw new DriveOpError('EPERM', `Symbolic links aren't synced: ${fromAncestorLink}`);
        }
        const toLink = findSymlinkInPath(root, toRel);
        if (toLink !== null) {
            this.noteSkippedSymlink(toLink);
            throw new DriveOpError('EPERM', `Symbolic links aren't synced: ${toLink}`);
        }
        const ignorePatterns = this.stateDb.getSettings().ignorePatterns;
        const ignoredFrom = matchesIgnorePatterns(fromRel, ignorePatterns);
        const ignoredTo = matchesIgnorePatterns(toRel, ignorePatterns);
        const source = lstatSync(localPathIn(root, fromRel), { throwIfNoEntry: false });
        // An ignored item is never in Proton Drive, whatever the cloud holds at its path; and an entry that a pending
        // operation takes elsewhere isn't what is at its path here
        const sourceEntry = ignoredFrom ? null : this.liveIndexEntry(fromRel);
        if (source?.isSymbolicLink() && !sourceEntry) {
            this.noteSkippedSymlink(fromRel);
            throw new DriveOpError('EPERM', `Symbolic links aren't synced: ${fromRel}`);
        }
        if (!source && !sourceEntry) {
            throw new DriveOpError('ENOENT', `Not found: ${fromRel}`);
        }
        // A file being edited through the drive with no record yet is an edit of its baseline's node: the index may hold
        // another node at its path since (another device's), which isn't the one this file stands for
        // A local file in an unresolved collision stands for no node: the cloud file at its path is another device's,
        // which stays where it is (#29)
        const sourceCollides = !ignoredFrom && source?.isFile() === true && (await this.collidingLocalFile(fromRel, sourceEntry)) !== null;
        // A local item of the other kind than the cloud item at its path (see otherKindAt) stands for no node of that
        // item, whatever its record or edit baseline says: only it moves, as a new item, and the cloud item stays where it
        // is, listed again there once the local one has gone (#453, as a delete, #447). A record of another node is
        // still what it was synced as.
        const sourceOtherKind = otherKindAt(source, sourceEntry);
        const sourceOwnUid =
            this.stateDb.getItemByPath(fromRel)?.nodeUid ??
            this.stateDb.getEditBaseline(fromRel)?.nodeUid ??
            nodeUidOf(sourceOtherKind ? null : sourceEntry);
        const sourceDisowned = sourceOtherKind !== null && sourceOwnUid !== null && this.isAtOrIn(sourceOwnUid, sourceOtherKind);
        // A recorded (or baselined) node another device has moved away from fromRel is not the item here (#461, as a
        // delete, #454): neither trashed on a replace nor renamed back. Only the local item moves, as a new item.
        const sourceMovedAway = sourceOwnUid !== null && this.movedAwayFrom(sourceOwnUid, fromRel);
        const sourceUid = ignoredFrom || sourceCollides || sourceDisowned || sourceMovedAway ? null : sourceOwnUid;
        // A local item of the other kind with no cloud node of its own (unrecorded, disowned, colliding or moved away):
        // no record, edit baseline, cut-short nodeUid or queued move under fromRel follows it (#453, #463)
        const sourceOtherUnowned = sourceOtherKind !== null && sourceUid === null;
        // A local file over a cloud folder can never have real children under fromRel/, even if recorded as another file
        // node: any stale record, baseline, cut-short hold or queued move strictly under fromRel/ stays behind (#463)
        const sourceOverCloudFolder = sourceOtherKind?.type === 'folder';
        // But a local folder of the other kind with no node of its own can hold what this computer moved or renamed into
        // it, still queued (see ownQueuedUnder). That is no stale record: it goes on with the folder to toRel, with its
        // records, queued operations, edit baselines and cut-short holds, as before #485. Dropped, the move was given up
        // and the item came back at its old place, with a copy of it uploading at the new one (#490). Only what is stale
        // stays behind. A local file over a cloud folder holds nothing, and into an ignored name nothing follows.
        const ownQueued =
            sourceOtherKind !== null && sourceUid === null && !ignoredTo && source?.isDirectory() === true
                ? this.ownQueuedUnder(fromRel, sourceOtherKind.uid).map((from) => ({ from, to: toRel + from.slice(fromRel.length) }))
                : [];
        const target = lstatSync(localPathIn(root, toRel), { throwIfNoEntry: false });
        const targetRecord = this.stateDb.getItemByPath(toRel);
        const targetEntry = ignoredTo ? null : this.liveIndexEntry(toRel);
        // Nor is a local item that is replaced the cloud item of the other kind at its path (only a file replaces: a file
        // here where Proton Drive has a folder). What replaces it takes none of that item's identity, and is a new item,
        // as over a file only here (#453). A record of another node is still the replaced file's.
        const targetOtherKind = otherKindAt(target, targetEntry);
        const targetOwnUid = targetRecord?.nodeUid ?? nodeUidOf(targetOtherKind ? null : targetEntry);
        const targetDisowned = targetOtherKind !== null && targetOwnUid !== null && this.isAtOrIn(targetOwnUid, targetOtherKind);
        // Nor is a recorded node another device has moved away from toRel the file replaced here (#480): it stays where
        // it is now, with its content, and what replaces it is a new item (or the source, moved onto the name)
        const targetMovedAway = targetOwnUid !== null && this.movedAwayFrom(targetOwnUid, toRel);
        const parentRel = parentOf(toRel);
        const parent = parentRel === '' ? null : lstatSync(localPathIn(root, parentRel), { throwIfNoEntry: false });
        if (parentRel !== '' && (parent ? !parent.isDirectory() : this.liveIndexEntry(parentRel)?.type !== 'folder')) {
            throw new DriveOpError('ENOENT', `Not found: ${parentRel}`);
        }
        const replacing = Boolean(target || targetRecord || targetEntry);
        if (replacing && noReplace) {
            throw new DriveOpError('EEXIST', `Already exists: ${toRel}`);
        }
        // Nor does a target in an unresolved collision: what replaces it stays unrecorded, for the conflict handling to
        // decide, rather than turning into a new revision of the other device's file (#29). Only something with no node
        // of its own replaces it, as an editor's save does: one with a node would be moved onto that file's name.
        const targetCollides = replacing && !ignoredTo && target?.isFile() === true && (await this.collidingLocalFile(toRel, targetEntry)) !== null;
        if (targetCollides && sourceUid !== null) {
            throw new DriveOpError('EEXIST', `Already exists: ${toRel}`);
        }
        const targetUid = !replacing || ignoredTo || targetCollides || targetDisowned || targetMovedAway ? null : targetOwnUid;
        if (replacing) {
            // Only a file on this computer replaces, and only a file
            const targetIsFile = target ? target.isFile() : (targetRecord?.type ?? targetEntry?.type) === 'file';
            if (!source && sourceEntry?.type === 'file' && targetIsFile) {
                // Online-only, it has no local copy to put in the target's place: mv copies it instead (downloading it)
                throw new DriveOpError('EXDEV', `Can't replace ${toRel} with ${fromRel}, which isn't on this computer`);
            }
            if (!source?.isFile() || !targetIsFile) {
                throw new DriveOpError('EEXIST', `Already exists: ${toRel}`);
            }
        }
        if (source && parentRel !== '' && !parent) {
            // Into a folder only Proton Drive has (online-only): made here to hold the local copy; the next sync records it
            for (let slash = toRel.indexOf('/'); slash !== -1; slash = toRel.indexOf('/', slash + 1)) {
                this.watcher.suppressPath(toRel.slice(0, slash));
            }
            await ensureNoSymlinkDir(root, parentRel);
        }
        // The user's replace of a file with an identity in Proton Drive keeps that identity: the replacing file's own node
        // goes to the trash. Otherwise the item itself moves to toRel.
        const keepsTarget = replacing && targetUid !== null;
        // A folder with no node of its own (made here) can still hold items Proton Drive has: they move with it there
        const pendingUids = new Set(this.journal.pending().map((op) => op.nodeUid));
        const carried =
            sourceUid === null && !keepsTarget && !ignoredFrom && !ignoredTo && !sourceOtherKind && !sourceMovedAway && source?.isDirectory()
                ? this.topmostRecordedUnder(fromRel).filter(
                      (item) => item.localRelPath !== fromRel && !pendingUids.has(item.nodeUid) && !this.movedAwayFrom(item.nodeUid, item.localRelPath),
                  )
                : [];
        this.watcher.suppressPath(fromRel);
        if (
            ownQueued.length > 0 ||
            (!keepsTarget &&
                !sourceCollides &&
                !sourceOtherUnowned &&
                !sourceMovedAway &&
                (sourceUid !== null || this.stateDb.getItemsUnder(fromRel).some((i) => !this.movedAwayFrom(i.nodeUid, i.localRelPath))))
        ) {
            this.watcher.suppressPath(toRel); // Its records go with it: reported as something new, it would upload again
        }
        // Not toRel when the target is kept: its new content is reported, and uploads as a new revision
        const kept = this.keptForPendingOps();
        const movedCutShorts = new Set(
            this.stateDb
                .listCutShort()
                .filter((hold) => isSameOrUnder(hold.relPath, fromRel) && hold.nodeUid !== null && this.movedAwayFrom(hold.nodeUid, hold.relPath))
                .map((hold) => toRel + hold.relPath.slice(fromRel.length)),
        );
        const droppedBaselines = this.stateDb
            .listEditBaselines()
            .filter(
                (baseline) =>
                    isSameOrUnder(baseline.relPath, fromRel) &&
                    ((sourceOverCloudFolder && baseline.relPath !== fromRel) || this.movedAwayFrom(baseline.nodeUid, baseline.relPath)),
            )
            .map((baseline) => baseline.relPath);
        await this.whileRemoving(
            async (records) => {
                const snapshot = this.snapshotLocalStep([fromRel, toRel], sourceUid === null ? [] : [sourceUid]);
                // Records, journal and index first, in one transaction with a note of the move, then the item itself, with
                // nothing able to run in between; a crash between the two is finished on the next start (recoverLocalMove)
                this.stateDb.connection.transaction(() => {
                    if (keepsTarget) {
                        // The replaced file keeps its identity, marked as changed here, so the next look uploads its new
                        // content as a new revision of it. A target being edited through the drive with no record yet
                        // keeps its edit baseline instead: what the drive showed decides, not the index, which may
                        // have moved on to another device's change since, or to another node altogether (which the
                        // baseline then doesn't match: the conflict handling)
                        const edit = targetRecord ? null : this.stateDb.getEditBaseline(toRel);
                        this.stateDb.removeItemByPath(fromRel);
                        if (!edit) {
                            const base =
                                targetRecord?.nodeUid === targetUid ? targetRecord : recordFromIndexEntry(targetEntry!, toRel);
                            this.folderReplaced(); // As in recordSynced
                            this.stateDb.upsertItem({
                                ...base,
                                localSha1: null,
                                localMtimeMs: 0,
                                syncStatus: 'synced',
                                lastError: null,
                                updatedAt: undefined,
                                contentReadAt: null, // what is here now was never read (#109)
                            });
                        }
                        if (sourceUid !== null && sourceUid !== targetUid) {
                            this.journal.enqueue(
                                { kind: 'trash', nodeUid: sourceUid, path: fromRel },
                                this.cloudPathInPending(sourceUid, fromRel) ?? undefined,
                            );
                        }
                    } else {
                        this.stateDb.removeItemByPath(toRel); // Only something that exists only here (or nothing) is there
                        if (sourceCollides) {
                            // Its record (one of a conflict) stands for the cloud file, which stays: the local file goes
                            // on as a new one, and the conflict is over, both kept
                            this.stateDb.removeItemByPath(fromRel);
                            for (const conflict of this.unresolvedConflictsAt(fromRel)) {
                                this.stateDb.markConflictResolved(conflict.id, 'keep-both');
                            }
                        } else if (sourceOtherUnowned || sourceMovedAway) {
                            // Local item of the other kind with no cloud node of its own (#453, #463), or whose
                            // recorded node moved away (#461): drop any records at or under fromRel so stale records
                            // never follow it to toRel. What this computer queued into it goes on, with the records
                            // under it that have their item here (#490)
                            for (const own of ownQueued) {
                                for (const item of this.stateDb.getItemsUnder(own.from)) {
                                    if (!this.hasItsLocalItem(item) || this.movedAwayFrom(item.nodeUid, item.localRelPath)) {
                                        this.stateDb.removeItemByPath(item.localRelPath);
                                    }
                                }
                                this.stateDb.renameItemPath(own.from, own.to);
                            }
                            this.stateDb.removeItemByPath(fromRel);
                        } else if (ignoredTo || !source) {
                            // Into an ignored name nothing follows it; and records with no local copy would read as deletes
                            this.stateDb.removeItemByPath(fromRel);
                        } else {
                            for (const item of this.stateDb.getItemsUnder(fromRel)) {
                                if (
                                    (sourceOverCloudFolder && item.localRelPath !== fromRel) ||
                                    this.movedAwayFrom(item.nodeUid, item.localRelPath)
                                ) {
                                    this.stateDb.removeItemByPath(item.localRelPath);
                                }
                            }
                            this.stateDb.renameItemPath(fromRel, toRel, this.cloudParentOf(toRel));
                        }
                        if (!sourceOtherUnowned && !sourceOverCloudFolder) {
                            this.journal.retarget(fromRel, toRel);
                        } else if (sourceUid !== null) {
                            // Local file over a cloud folder recorded as another node: only a pending move of that node
                            // itself at fromRel follows to toRel, never queued moves aimed under fromRel/ (#463)
                            for (const op of this.journal.pending()) {
                                if (op.kind !== 'trash' && op.nodeUid === sourceUid && op.toPath === fromRel) {
                                    this.journal.setTarget(op.id, toRel);
                                }
                            }
                        } else {
                            // Local folder of the other kind with no node of its own: only what this computer queued into
                            // it follows, as its records do (#490)
                            for (const own of ownQueued) {
                                this.journal.retarget(own.from, own.to);
                            }
                        }
                        if (!ignoredTo) {
                            if (sourceUid !== null) {
                                this.journal.enqueue(
                                    {
                                        kind: parentOf(fromRel) === parentRel ? 'rename' : 'move',
                                        nodeUid: sourceUid,
                                        toPath: toRel,
                                        fromPath: fromRel,
                                    },
                                    this.cloudPathInPending(sourceUid, fromRel) ?? undefined,
                                );
                            }
                            for (const item of carried) {
                                this.journal.enqueue(
                                    {
                                        kind: 'move',
                                        nodeUid: item.nodeUid,
                                        toPath: toRel + item.localRelPath.slice(fromRel.length),
                                        fromPath: item.localRelPath,
                                    },
                                    this.cloudPathInPending(item.nodeUid, item.localRelPath) ?? undefined,
                                );
                            }
                        }
                    }
                    // A hold of a file cut short goes with it (#300), with its record, before it moves: never left behind
                    // for the file to upload from its new path. One at what it replaces goes: that content is gone. A
                    // file that now stands for the replaced one's node is an edit of it; a colliding, disowned or
                    // moved-away one, of none. One in what this computer queued into a local folder of the other kind
                    // is still an edit of its node (#490)
                    this.stateDb.moveCutShort(fromRel, toRel);
                    // A copy held after a rename to a name that can't be one here is let go of by the user's own rename or
                    // move of it, or of a folder it is in: it uploads as new from its new place (#541)
                    this.stateDb.dropNameHolds(fromRel);
                    this.stateDb.dropNameHolds(toRel);
                    for (const hold of this.stateDb.listCutShort()) {
                        if (!isSameOrUnder(hold.relPath, toRel)) {
                            continue;
                        }
                        const inOwnQueued = ownQueued.some((own) => isSameOrUnder(hold.relPath, own.to));
                        if (sourceOverCloudFolder && hold.relPath !== toRel) {
                            this.stateDb.dropCutShort(hold.relPath);
                        } else if (keepsTarget && hold.relPath === toRel) {
                            this.stateDb.holdCutShort({ ...hold, nodeUid: targetUid });
                        } else if (
                            (!inOwnQueued && (sourceCollides || sourceOtherUnowned || sourceMovedAway)) ||
                            movedCutShorts.has(hold.relPath)
                        ) {
                            this.stateDb.holdCutShort({ ...hold, nodeUid: null });
                        }
                    }
                    if (source) {
                        const step = { before: snapshot, uids: sourceUid === null ? [] : [sourceUid] };
                        this.stateDb.setMeta(LOCAL_MOVE_IN_PROGRESS, this.moveIntent(fromRel, toRel, replacing, step));
                    }
                })();
                if (source) {
                    this.moveLocalOrUndo(fromRel, toRel, replacing, snapshot, () => records.dropSubtree(fromRel));
                }
                // Work still under way anywhere in the old subtree (an upload, say) must not record its old path once
                // done; a node it makes follows the item (see adoptStrayNode). Noted as soon as the item has moved, so that
                // the rename is seen by such work even if a step after this fails (#145)
                records.dropSubtree(fromRel);
                // An edit baseline follows its file, unless the file now stands for the target (its record) or leaves
                // what is synced
                // A colliding file goes on as a new one: what it was an edit of stays where it is (#65). A colliding target
                // keeps its own baseline, if any: what replaces it is judged by it, as an edit of what the drive showed
                if (keepsTarget || ignoredTo || sourceCollides || sourceOtherUnowned || sourceMovedAway || targetCollides) {
                    // But what this computer queued into a local folder of the other kind keeps its own, as its records
                    // do (#490)
                    for (const own of ownQueued) {
                        for (const relPath of droppedBaselines.filter((p) => isSameOrUnder(p, own.from))) {
                            this.stateDb.dropEditBaselines(relPath);
                        }
                        this.stateDb.moveEditBaselines(own.from, own.to);
                    }
                    this.stateDb.dropEditBaselines(fromRel);
                } else {
                    for (const relPath of droppedBaselines) {
                        this.stateDb.dropEditBaselines(relPath);
                    }
                    this.stateDb.moveEditBaselines(fromRel, toRel);
                }
                this.moveWritingMarks(fromRel, toRel);
                if (ignoredTo) {
                    this.clearPendingUploadsWithin(fromRel);
                } else {
                    this.movePendingUploads(fromRel, toRel);
                }
                // What was settling at the old path went with what the rename took away: a file made there next (a
                // save through a temp file of a fixed name) starts afresh, never in the run of the one before (#64)
                for (const rel of [...this.settlingFiles.keys()]) {
                    if (isSameOrUnder(rel, fromRel)) {
                        this.forgetSettling(rel);
                    }
                }
            },
            { from: fromRel, to: keepsTarget ? null : toRel },
        );
        // Once the item is where it goes, so a folder made here is found holding it
        this.applyPendingOpsToIndex(kept);
        const renamed = keepsTarget ? `Replaced on this computer by ${fromRel}` : `Renamed on this computer: ${fromRel} → ${toRel}`;
        this.stateDb.logActivity({
            action: 'sync',
            localRelPath: toRel,
            details: sourceOtherKind ? `${renamed}; the ${sourceOtherKind.type} Proton Drive has at ${fromRel} stays` : renamed,
        });
    }

    // Whether a node is the cloud item at entry's path, or anything in it, as the index has them
    private isAtOrIn(uid: string, entry: RemoteIndexEntry): boolean {
        const node = this.index.getByUid(uid);
        return node !== null && isSameOrUnder(node.relPath, entry.relPath);
    }

    // What this computer itself put into a local folder of the other kind with no node of its own, its rename or move
    // still queued (#490): the topmost records strictly under folderRel whose node's latest pending rename or move puts it
    // right there, with its item here, of the kind recorded. That is the user's own work, not a stale record (#463): it
    // goes on with the folder when it is renamed, as before #485. The cloud item at folderRel (cloudUid) never does.
    private ownQueuedUnder(folderRel: string, cloudUid: string): string[] {
        const latest = new Map(this.latestOpPerNode().map((op) => [op.nodeUid, op]));
        const roots: string[] = [];
        // In path order, so a folder comes before what is in it
        for (const item of this.stateDb.getItemsUnder(folderRel)) {
            if (item.localRelPath === folderRel || roots.some((root) => isSameOrUnder(item.localRelPath, root))) {
                continue;
            }
            const op = latest.get(item.nodeUid);
            if (op && op.kind !== 'trash' && op.toPath === item.localRelPath && item.nodeUid !== cloudUid && this.hasItsLocalItem(item)) {
                roots.push(item.localRelPath);
            }
        }
        return roots;
    }

    // Whether a record's item is here, of the kind recorded. Any failure to look (ENOTDIR, EACCES, …) counts as not, as
    // does a path that could lead outside the local root (#536).
    private hasItsLocalItem(item: SyncedItemRecord): boolean {
        try {
            const local = lstatSync(this.localPath(item.localRelPath), { throwIfNoEntry: false });
            return item.type === 'folder' ? local?.isDirectory() === true : local?.isFile() === true;
        } catch {
            return false;
        }
    }

    // A drive rename of a file open for writing through the drive, or of a folder holding some (#64): each keeps its mark
    // under its new path, which its close names. A mark at what it replaced goes: that file is gone, and its writers'
    // close is never said.
    private moveWritingMarks(fromRel: string, toRel: string): void {
        const moved: Array<[string, { replacing: boolean; at: number }]> = [];
        for (const [rel, mark] of this.writingMarks) {
            if (isSameOrUnder(rel, toRel)) {
                this.writingMarks.delete(rel);
            } else if (isSameOrUnder(rel, fromRel)) {
                this.writingMarks.delete(rel);
                moved.push([toRel + rel.slice(fromRel.length), mark]);
            }
        }
        for (const [rel, mark] of moved) {
            this.writingMarks.set(rel, mark);
        }
    }

    // Resolves to null once done, or, for an rmdir, to the uid of the cloud folder it has to have a fresh listing of
    // before it goes on (nothing has changed then): see deleteItem.
    private async deleteLocally(
        relPath: string,
        onlyIfEmpty: boolean,
        trash: boolean,
        listing: RmdirListing | null = null,
    ): Promise<string | null> {
        this.recoverLocalMove();
        if (this.policy.hiddenBy(relPath)?.hide === 'hidden') {
            throw new DriveOpError('EACCES', `Hidden: ${relPath}`);
        }
        const root = this.localRoot();
        const ancestorLink = findSymlinkInPath(root, parentOf(relPath));
        if (ancestorLink !== null) {
            this.noteSkippedSymlink(ancestorLink);
            throw new DriveOpError('EPERM', `Symbolic links aren't synced: ${ancestorLink}`);
        }
        const fullPath = localPathIn(root, relPath);
        const ignored = matchesIgnorePatterns(relPath, this.stateDb.getSettings().ignorePatterns);
        const local = lstatSync(fullPath, { throwIfNoEntry: false });
        const entry = ignored ? null : this.liveIndexEntry(relPath);
        if (!local && !entry) {
            throw new DriveOpError('ENOENT', `Not found: ${relPath}`);
        }
        // Only a file or a folder here counts: the drive doesn't show anything else of its backing store (a symlink, say),
        // and shows the cloud item at that name instead, which is then what the user deletes. The folder checks below
        // go by the item the drive shows, not by what lstat finds, or a link over a cloud folder is refused as "not a
        // folder" (#456). The link is never followed.
        const shown = local && (local.isFile() || local.isDirectory()) ? local : null;
        // An unlink (neither flag) is what the drive sends for a file, and for a folder it is refused as unlink(2) does,
        // before any trash is journalled or anything is removed here (#432). rmdir and Move to Trash take folders.
        if (!onlyIfEmpty && !trash && (shown ? shown.isDirectory() : entry?.type === 'folder')) {
            throw new DriveOpError('EISDIR', `Is a folder: ${relPath}`);
        }
        // A local item of the other kind than the cloud item at its path (see otherKindAt): the drive shows the local
        // one, and only it goes. The cloud item stays, in Proton Drive and in the index, with everything in it, and is
        // listed again once the local one is gone (#447). When unsure, keep both.
        const otherKind = otherKindAt(local, entry);
        const ownEntry = otherKind ? null : entry;
        // Another cloud node sits at relPath when this computer's local record (or edit baseline) names a different
        // node (#462): that other device's node and its subtree are neither trashed nor dropped from the index.
        const otherNode =
            ownEntry !== null && !isProvisional(ownEntry.uid) && this.ownNodeAt(relPath, ownEntry) !== ownEntry.uid ? ownEntry : null;
        if (onlyIfEmpty) {
            if (shown ? !shown.isDirectory() : entry?.type !== 'folder') {
                throw new DriveOpError('EIO', `Not a folder: ${relPath}`);
            }
            if (await this.holdsAnything(relPath, Boolean(shown), entry)) {
                throw new DriveOpError('ENOTEMPTY', `Not empty: ${relPath}`);
            }
            // What this computer knows of the cloud folder can be behind (#435): Docs and Sheets not recorded yet, an item
            // added since the last listing. The folder goes to the Proton Drive trash with whatever it holds there, so
            // it goes only once a listing of it, asked for after this turn's look, finds nothing more.
            const cloudFolder = ignored ? null : this.cloudFolderOfRmdir(relPath, ownEntry);
            if (cloudFolder !== null) {
                if (!listing || listing.uid !== cloudFolder) {
                    return cloudFolder;
                }
                if (this.listingHoldsAnything(relPath, listing)) {
                    this.recordRmdirListing(relPath, listing);
                    throw new DriveOpError('ENOTEMPTY', `Not empty: ${relPath}`);
                }
            }
        }
        // A local file in an unresolved collision is what the drive shows there (#29): only it goes, and the other file
        // Proton Drive has at that name stays (with the folders it is in), listed again once the local one is gone.
        // Everything else in a folder being deleted goes to the Proton Drive trash, item by item.
        const collisions = ignored || onlyIfEmpty ? [] : await this.collisionsAt(relPath, entry, local);
        const collision = collisions.length > 0;
        // What the drive never showed, as its name can't be one here (#536), stays in Proton Drive with the folders it is
        // in, as in a plain sync folder (#545): the user never saw it
        const keptForNames = ignored || onlyIfEmpty || otherKind || otherNode ? [] : this.foldersHoldingUnsafeNames(relPath);
        const toTrash =
            ignored || (collision && otherNode)
                ? new Map<string, string>()
                : collision || keptForNames.length > 0
                  ? this.trashTargetsKeeping(relPath, collisions, keptForNames)
                  : this.trashTargets(relPath, otherNode ? null : ownEntry);
        const keptCloud = otherKind ?? otherNode;
        for (const kept of keptCloud ? this.index.listSubtree(keptCloud.relPath) : []) {
            toTrash.delete(kept.uid);
        }
        // Note where Proton Drive still keeps any recorded/baselined node(s) skipped because another device moved them
        // away (#454, #465), before the transaction below drops the local records and edit baselines.
        const trashedInCloud = (uid: string): boolean => {
            if (toTrash.has(uid)) {
                return true;
            }
            for (let e = this.index.getByUid(uid); e; e = e.parentUid ? this.index.getByUid(e.parentUid) : null) {
                if (toTrash.has(e.uid)) {
                    return true;
                }
            }
            return false;
        };
        const rawMovedPlaces: string[] = [];
        if (!ignored) {
            const addMoved = (uid: string, atRel: string) => {
                if (trashedInCloud(uid) || (otherKind !== null && this.isAtOrIn(uid, otherKind))) {
                    return;
                }
                const at = this.movedAwayTo(uid, atRel);
                if (at !== null && !rawMovedPlaces.includes(at)) {
                    rawMovedPlaces.push(at);
                }
            };
            const own = this.ownNodeAt(relPath, otherNode ? null : ownEntry);
            if (own !== null) {
                addMoved(own, relPath);
            }
            for (const item of this.stateDb.getItemsUnder(relPath)) {
                addMoved(item.nodeUid, item.localRelPath);
            }
            for (const baseline of this.stateDb.listEditBaselines()) {
                if (isSameOrUnder(baseline.relPath, relPath)) {
                    addMoved(baseline.nodeUid, baseline.relPath);
                }
            }
        }
        const movedPlaces = rawMovedPlaces.filter((p) => !rawMovedPlaces.some((q) => q !== p && isSameOrUnder(p, q)));
        this.watcher.suppressPath(relPath);
        // For a Move to Trash, what is only here is told apart from unchanged synced copies while the records still say
        // which those are
        const scan =
            trash && local
                ? await scanLocalCopies({
                      syncDir: root,
                      relPath,
                      ignorePatterns: this.stateDb.getSettings().ignorePatterns,
                      stopAtFirst: false,
                      isUnchangedSyncedCopy: (rel, fullPath, st) => this.isUnchangedSyncedCopy(rel, fullPath, st),
                  })
                : null;
        let kept = { moved: 0, stayed: 0 };
        let removed = false; // its records gone, and its trash journalled: what is left of it here is seen to after
        await this.whileRemoving(
            async (records) => {
                // Records first, in one transaction with the index and the journalled trash: a crash before the files
                // are gone leaves them unrecorded, to upload again as new items (nothing lost), never recorded without
                // their files
                this.stateDb.connection.transaction(() => {
                    const cloudPaths = new Map([...toTrash].map(([uid, where]) => [uid, this.cloudPathInPending(uid, where) ?? undefined]));
                    this.stateDb.removeItemByPath(relPath);
                    this.stateDb.dropEditBaselines(relPath);
                    // Not the holds of files cut short (#300): a Move to Trash keeps here what the desktop Trash refuses,
                    // which must stay held. They are seen to once the files have gone (see holdsAfterRemoval)
                    if (collision) {
                        // Nothing is left of this computer's side: what stays is the cloud's version
                        this.endConflictsAsKeepRemote(collisions);
                    }
                    // Drop only nodes actually being trashed: another node the index holds at relPath (e.g. made by
                    // another device after this item's recorded node moved away) is neither trashed nor dropped from
                    // the index, so it doesn't vanish and come back (#462). Unneeded provisional folders are cleaned
                    // up by applyPendingOpsToIndex below.
                    for (const uid of toTrash.keys()) {
                        this.index.removeSubtree(uid);
                    }
                    for (const [uid, where] of toTrash) {
                        this.journal.enqueue(
                            { kind: 'trash', nodeUid: uid, path: where, ...(onlyIfEmpty ? { onlyIfEmpty: true } : {}) },
                            cloudPaths.get(uid),
                        );
                    }
                    this.applyPendingOpsToIndex();
                })();
                // Noted for work under way once it has happened: a transaction that threw rolled everything back, and no
                // delete is there to see (#154). Nothing runs between the commit and this, which writes nothing (the
                // records went in the transaction), so it can't fail after the delete committed
                records.noteSubtree(relPath);
                removed = true;
                if (local && !shown && onlyIfEmpty) {
                    // The cloud folder is what goes (trashed above); of the backing store only the link itself, not its
                    // target (#456)
                    await rm(fullPath, { force: true });
                } else if (local && onlyIfEmpty) {
                    // Never what was put in it since the look above: that stays, and syncs as new, folder and all
                    await rmdir(fullPath).catch((error: NodeJS.ErrnoException) => {
                        throw error.code === 'ENOTEMPTY' || error.code === 'EEXIST'
                            ? new DriveOpError('ENOTEMPTY', `Not empty: ${relPath}`, { cause: error })
                            : error;
                    });
                } else if (scan) {
                    // Unchanged synced copies go (their records already have), the rest to the desktop Trash
                    const removal = await removeScannedEntries({
                        syncDir: root,
                        entries: scan.entries,
                        keep: new Set(scan.localOnly.map((item) => item.relPath)),
                        mode: 'keep-changed',
                        dropRecord: () => {},
                        shouldContinue: () => true,
                    });
                    kept = await this.clearKeptAfterCloudDelete(root, relPath, scan.entries, removal.kept);
                } else if (local) {
                    await rm(fullPath, { recursive: true, force: true });
                }
            },
            { from: relPath, to: null },
        ).finally(() => {
            if (removed) {
                this.clearPendingUploadsWithin(relPath);
                this.holdsAfterRemoval(relPath);
            }
        });
        const told: string[] = [];
        if (kept.moved > 0) {
            told.push(`${kept.moved} item(s) that existed only on this computer were moved to your Trash.`);
        }
        if (kept.stayed > 0) {
            told.push(this.keptHere(kept.stayed, relPath));
        }
        const notes: string[] = [];
        if (toTrash.size > 0) {
            notes.push('it goes to Proton Drive Trash');
        }
        if (movedPlaces.length > 0) {
            notes.push(
                toTrash.size > 0
                    ? `Proton Drive keeps ${listNames(movedPlaces)}`
                    : `Proton Drive keeps ${movedPlaces.length === 1 ? 'it' : 'them'} at ${listNames(movedPlaces)}`,
            );
        }
        if (keptForNames.length > 0) {
            notes.push("what in it has a name this computer can't use stays in Proton Drive, with the folders it is in");
        }
        if (otherKind) {
            notes.push(`the ${otherKind.type} Proton Drive has at that name stays`);
        } else if (otherNode) {
            notes.push(`the other ${otherNode.type} Proton Drive has at that name stays`);
        } else if (collision) {
            notes.push(
                collisions.includes(relPath)
                    ? 'the other file Proton Drive has at that name stays'
                    : collisions.length === 1
                      ? `the other file Proton Drive has at ${collisions[0]} stays`
                      : `the other files Proton Drive has at ${listNames(collisions)} stay`,
            );
        }
        const deleted = notes.length > 0 ? `Deleted on this computer; ${notes.join('; ')}` : 'Deleted on this computer';
        this.stateDb.logActivity({
            action: 'delete-local',
            localRelPath: relPath,
            details: told.length > 0 ? `${deleted}. ${told.join(' ')}` : deleted,
        });
        if (told.length > 0) {
            sendDesktopNotification({
                title: 'Proton Drive: items only on this computer were kept',
                body: `${relPath} was moved to the Trash. ${told.join(' ')}`,
                urgency: 'normal',
                enabled: this.stateDb.getSettings().notificationsEnabled,
            });
        }
        return null;
    }

    // The local file at a path in an unresolved collision (#29), or null: a file made or changed here and another file,
    // or another version, in Proton Drive at that path, with neither chosen yet. That is a conflict waiting for the user
    // (prompt), a local file with no record and no edit baseline where the remote index has a file, which the conflict
    // handling has yet to see (see uploadNewFile), or a file edited through the drive whose node has changed since (#65).
    // The drive shows the local file there (vfsChildren), and a delete through it removes only that (deleteLocally): the
    // cloud file is the other device's, never seen here.
    // conflictPaths: the paths of the unresolved conflicts, when the caller has them already (a listing looks at many)
    private unresolvedCollision(relPath: string, entry: RemoteIndexEntry | null, conflictPaths?: Set<string>): Stats | null {
        if (!entry || entry.type !== 'file' || isProvisional(entry.uid)) {
            return null;
        }
        const local = lstatSync(this.localPath(relPath), { throwIfNoEntry: false });
        if (!local?.isFile()) {
            return null;
        }
        const record = this.stateDb.getItemByPath(relPath);
        if (record) {
            return this.inQueuedConflict(relPath, record, conflictPaths) ? local : null;
        }
        // A file edited through the drive is an edit of its baseline: a collision once the node it is an edit of has
        // changed in the cloud since, as far as the index knows (#65). Another node at its path since is left to the
        // baseline's own node (see trashTargets).
        const edit = this.stateDb.getEditBaseline(relPath);
        const colliding = !edit || (edit.nodeUid === entry.uid && cloudChangedSince(edit, entry));
        return colliding ? local : null;
    }

    // The local file a delete or rename through the drive finds in an unresolved collision, or null. With no record, a
    // local file with the very content of the cloud file (by its SHA1) is that file, not recorded yet: it goes, or moves,
    // as a synced file does. One whose content can't be compared stays a collision, so the cloud file is kept.
    private async collidingLocalFile(
        relPath: string,
        entry: RemoteIndexEntry | null,
        conflictPaths?: Set<string>,
    ): Promise<Stats | null> {
        const local = this.unresolvedCollision(relPath, entry, conflictPaths);
        if (!local || !entry?.sha1 || this.stateDb.getItemByPath(relPath)) {
            return local;
        }
        const localSha1 = await computeLocalFileSha1(this.localPath(relPath)).catch(() => null);
        return localSha1 === entry.sha1 ? null : local;
    }

    // The local files at or under relPath that are in an unresolved collision (see collidingLocalFile)
    private async collisionsAt(relPath: string, entry: RemoteIndexEntry | null, local: Stats | undefined): Promise<string[]> {
        if (!local) {
            return [];
        }
        if (!local.isDirectory()) {
            return (await this.collidingLocalFile(relPath, entry)) ? [relPath] : [];
        }
        const ignorePatterns = this.stateDb.getSettings().ignorePatterns;
        const conflictPaths = new Set(this.stateDb.listConflicts().map((conflict) => conflict.localRelPath));
        const found: string[] = [];
        const walk = async (dirRel: string) => {
            const children = await readdir(this.localPath(dirRel), { withFileTypes: true }).catch(() => []);
            for (const child of children) {
                const rel = `${dirRel}/${child.name}`;
                if (isEngineTempName(child.name) || matchesIgnorePatterns(rel, ignorePatterns)) {
                    continue;
                }
                if (child.isDirectory()) {
                    await walk(rel);
                } else if (child.isFile() && (await this.collidingLocalFile(rel, this.liveIndexEntry(rel), conflictPaths))) {
                    found.push(rel);
                }
            }
        };
        await walk(relPath);
        return found;
    }

    // What goes to the Proton Drive trash for a delete of relPath that keeps the cloud files of the collisions in it, and
    // the folders they are in: everything else in those folders, item by item (as trashTargets otherwise), and whatever
    // a pending move puts in it
    private trashTargetsKeeping(relPath: string, collisions: string[], keptFolders: string[] = []): Map<string, string> {
        const targets = new Map<string, string>();
        const latest = new Map(this.latestOpPerNode().map((op) => [op.nodeUid, op]));
        const holdsCollision = (folderRel: string) =>
            collisions.some((rel) => rel.startsWith(`${folderRel}/`)) || keptFolders.some((rel) => isSameOrUnder(rel, folderRel));
        const root = this.localRoot();
        const visit = (folderRel: string) => {
            for (const child of this.index.listChildren(folderRel)) {
                if (takesAway(latest.get(child.uid), child) || collisions.includes(child.relPath)) {
                    continue;
                }
                // Judged as a delete of it alone would be (#484): a cloud item that isn't what the drive showed here (one of
                // the other kind than the local item, or another node than the one recorded here, as when another device
                // moved that away and put a new one in its place) stays, with what it holds. This computer's own node
                // goes, unless it is in what stays or another device moved it away (trashTargets).
                const otherKind = otherKindAt(lstatSync(localPathIn(root, child.relPath), { throwIfNoEntry: false }), child);
                if (otherKind || (!isProvisional(child.uid) && this.ownNodeAt(child.relPath, child) !== child.uid)) {
                    for (const [uid, where] of this.trashTargets(child.relPath, null)) {
                        if (!this.isAtOrIn(uid, child) && !collisions.includes(where) && !holdsCollision(where)) {
                            targets.set(uid, where);
                        }
                    }
                    continue;
                }
                if (child.type === 'folder' && holdsCollision(child.relPath)) {
                    visit(child.relPath);
                    continue;
                }
                const uid = nodeUidOf(child);
                if (uid !== null) {
                    targets.set(uid, child.relPath);
                }
            }
        };
        visit(relPath);
        for (const op of latest.values()) {
            if (op.kind === 'trash' || !op.toPath.startsWith(`${relPath}/`) || targets.has(op.nodeUid)) {
                continue;
            }
            // Not one that is, or holds, what stays: visit went into it already, as the index has it where it is going (#484)
            if (!collisions.includes(op.toPath) && !holdsCollision(op.toPath)) {
                targets.set(op.nodeUid, op.toPath);
            }
        }
        return targets;
    }

    // The folders at or under relPath, as the remote index has them, that hold a node left out for its name (#536, #545)
    private foldersHoldingUnsafeNames(relPath: string): string[] {
        const kept: string[] = [];
        for (const uid of this.unsafeNamed.foldersHolding()) {
            const at = this.index.getByUid(uid);
            if (at && at.type === 'folder' && isSameOrUnder(at.relPath, relPath)) {
                kept.push(at.relPath);
            }
        }
        return kept;
    }

    // Whether a recorded item is in a conflict waiting for the user (prompt)
    private inQueuedConflict(relPath: string, record: SyncedItemRecord, conflictPaths?: Set<string>): boolean {
        return (
            record.syncStatus === 'conflict' ||
            (conflictPaths ? conflictPaths.has(relPath) : this.unresolvedConflictsAt(relPath).length > 0)
        );
    }

    // This computer's side of the conflicts waiting at these paths is gone: what stays is the cloud's version
    private endConflictsAsKeepRemote(paths: string[]): void {
        if (paths.length === 0) {
            return;
        }
        const ending = new Set(paths);
        for (const conflict of this.stateDb.listConflicts()) {
            if (ending.has(conflict.localRelPath)) {
                this.stateDb.markConflictResolved(conflict.id, 'keep-remote');
            }
        }
    }

    // The uid of the cloud folder a path is in, as the remote index has it now, or undefined while that isn't known (a
    // folder not in Proton Drive yet has only a provisional uid): what a moved item's record names as its parent (#80)
    private cloudParentOf(relPath: string): string | undefined {
        const parent = this.index.getByPath(parentOf(relPath));
        return parent && parent.type === 'folder' && !isProvisional(parent.uid) ? parent.uid : undefined;
    }

    private unresolvedConflictsAt(relPath: string): ConflictRecord[] {
        return this.stateDb.listConflicts().filter((conflict) => conflict.localRelPath === relPath);
    }

    // Whether a folder holds anything: on this computer, in Proton Drive as this computer sees it (hidden and ignored items
    // included, not what a pending operation takes elsewhere), or what a pending move puts in it
    private async holdsAnything(relPath: string, local: boolean, entry: RemoteIndexEntry | null): Promise<boolean> {
        if (local && (await readdir(this.localPath(relPath))).length > 0) {
            return true;
        }
        const latest = new Map(this.latestOpPerNode().map((op) => [op.nodeUid, op]));
        if (entry && this.index.listChildren(relPath).some((child) => !takesAway(latest.get(child.uid), child))) {
            return true;
        }
        // Proton Docs and Sheets in it (the index leaves them out) are something too: a folder of only those isn't empty
        if (entry && this.docNodes.anyChildren(entry.uid)) {
            return true;
        }
        return [...latest.values()].some((op) => op.kind !== 'trash' && op.toPath.startsWith(`${relPath}/`));
    }

    // The cloud folder an rmdir of relPath sends to the Proton Drive trash as the item itself, if any: the node trashTargets
    // trashes for it, given the same entry (ownNodeAt, unless another device moved that node away since). A folder only
    // on this computer has none, nor does one whose node is elsewhere now (only the local folder goes then), nor a file
    // node (nothing is in it).
    private cloudFolderOfRmdir(relPath: string, entry: RemoteIndexEntry | null): string | null {
        const own = this.ownNodeAt(relPath, entry);
        if (own === null || isProvisional(own) || this.movedAwayFrom(own, relPath)) {
            return null;
        }
        // Not indexed: the record's node, as it says, or else an edit baseline's, a file
        const record = this.stateDb.getItemByPath(relPath);
        const type = this.index.getByUid(own)?.type ?? (record?.nodeUid === own ? record.type : 'file');
        return type === 'folder' ? own : null;
    }

    // A fresh listing of the cloud folder an rmdir would trash (#435), with the journal as it was just before it was asked
    // for. A listing that fails (offline, say) refuses the rmdir with EIO, which the drive's helper passes on for an rmdir
    // (an app may try again): while what is in the folder isn't known, nothing is trashed.
    private async listForRmdir(uid: string, relPath: string): Promise<RmdirListing> {
        const pending = this.journal.pending();
        const before = {
            latestOpBefore: new Map(pending.map((op) => [op.nodeUid, op])), // in journal order: the latest of each node wins
            opsBefore: pending.map((op) => op.id),
            lastOpBefore: this.journal.lastId(),
        };
        try {
            const node = await this.sdk.getNode(uid);
            return { uid, node, children: await listFolderChildren(this.sdk, node), ...before };
        } catch (error: unknown) {
            throw new DriveOpError('EIO', `Could not list ${relPath} in Proton Drive to see that it is empty: ${messageOf(error)}`, {
                cause: error,
            });
        }
    }

    // Whether a fresh listing of the folder at relPath has anything in it that is to stay there: a Proton Doc or Sheet, or
    // any item that no trash or move elsewhere through the drive takes away. Such an operation can still be pending, or
    // can have been pending when the listing was asked for and have reached Proton Drive since (the listing may still
    // have the item then): that item counts only while the remote index still has it in the folder, or while a given-up
    // move has yet to put the index back (#466).
    private listingHoldsAnything(relPath: string, listing: RmdirListing): boolean {
        const latest = new Map(this.latestOpPerNode().map((op) => [op.nodeUid, op]));
        const takesOut = (op: RemoteOp | undefined) => op !== undefined && (op.kind === 'trash' || !op.toPath.startsWith(`${relPath}/`));
        return listing.children.some((child) => {
            const now = latest.get(child.uid);
            if (now) {
                return !takesOut(now);
            }
            if (takesOut(listing.latestOpBefore.get(child.uid))) {
                return this.givenUpMoves.has(child.uid) || this.index.getByUid(child.uid)?.parentUid === listing.uid;
            }
            return true;
        });
    }

    // Records the listing an rmdir was refused for, so the remote index and the recorded Docs and Sheets catch up and the
    // drive shows what is in the folder. Not when an operation of the journal reached Proton Drive (or was given up on)
    // while the listing was on its way: the listing may be older than what that put in the index (#235). The next listing
    // of the folder records it then.
    private recordRmdirListing(relPath: string, listing: RmdirListing): void {
        const pending = new Set(this.journal.pending().map((op) => op.id));
        const lastOp = this.journal.lastId();
        let overtaken = listing.opsBefore.some((id) => !pending.has(id));
        for (let id = listing.lastOpBefore + 1; id <= lastOp && !overtaken; id += 1) {
            overtaken = !pending.has(id);
        }
        if (!overtaken) {
            this.recordListing(listing.node, relPath, listing.children);
        }
    }

    // What goes to the Proton Drive trash for a delete of relPath: the item itself if Proton Drive has it, and whatever was
    // moved into it whose move hasn't reached Proton Drive yet (it isn't in the item there yet). A folder made here that
    // never reached Proton Drive holds only such things, or things that are still where they were there. A pending move
    // to relPath itself is no reason: its node is the item (then it is that already), or is hidden behind it, as the
    // cloud has another node at that name, which is what the user deleted. A recorded node another device has moved away
    // from where it is recorded is not the item there (see movedAwayFrom, #454).
    private trashTargets(relPath: string, entry: RemoteIndexEntry | null): Map<string, string> {
        const targets = new Map<string, string>();
        const own = this.ownNodeAt(relPath, entry);
        if (own !== null) {
            if (!this.movedAwayFrom(own, relPath)) {
                targets.set(own, relPath);
            }
        } else {
            for (const item of this.topmostRecordedUnder(relPath)) {
                if (!this.movedAwayFrom(item.nodeUid, item.localRelPath)) {
                    targets.set(item.nodeUid, item.localRelPath);
                }
            }
        }
        for (const op of this.latestOpPerNode()) {
            if (op.kind !== 'trash' && op.toPath.startsWith(`${relPath}/`) && !targets.has(op.nodeUid)) {
                targets.set(op.nodeUid, op.toPath);
            }
        }
        return targets;
    }

    // The node a delete of relPath takes as the item itself (see trashTargets, and cloudFolderOfRmdir for an rmdir), null
    // for none: the one its record names, else its edit baseline's (a file being edited through the drive with no record
    // yet stands for that node, not for another node the index may hold at its path since), else the index's node there
    private ownNodeAt(relPath: string, entry: RemoteIndexEntry | null): string | null {
        return this.stateDb.getItemByPath(relPath)?.nodeUid ?? this.stateDb.getEditBaseline(relPath)?.nodeUid ?? nodeUidOf(entry);
    }

    // Where the remote index has a recorded (or baselined) node when another device moved it away from relPath (#454,
    // #465), or null when it is still at relPath (including via this computer's own pending move) or not indexed:
    // another device renamed or moved it, or a folder it is in, and the index has heard before the local copy followed.
    // A delete through the drive at relPath is then of the local copy only, which is all the drive shows there:
    // trashing the node would trash it at its new place, with whatever the other device put in it (#454). When unsure,
    // keep both. A node the index has no entry for is gone from Proton Drive or not indexed yet, and is trashed as
    // before. Nor has a node moved away that this computer's own pending rename or move (of it, or of a folder above
    // it) puts at relPath: the index keeps it where the cloud has it while another node holds that place (see
    // applyPendingOpsToIndex), but the replay takes it there all the same. Left alone, it would come back under a
    // conflict name, undoing the delete (#454).
    private movedAwayTo(uid: string, relPath: string): string | null {
        const now = this.index.getByUid(uid);
        if (now === null || now.relPath === relPath) {
            return null;
        }
        const pending = this.pendingPlaceOf(now);
        if (pending === relPath) {
            return null;
        }
        return pending ?? now.relPath;
    }

    private movedAwayFrom(uid: string, relPath: string): boolean {
        return this.movedAwayTo(uid, relPath) !== null;
    }

    // Where this computer's pending renames and moves put an indexed node once they reach Proton Drive: the target of
    // its own latest one, or else of the nearest folder above it with one, with the node's path below that folder there
    // (null: none of them is pending)
    private pendingPlaceOf(entry: RemoteIndexEntry): string | null {
        const latest = new Map(this.latestOpPerNode().map((op) => [op.nodeUid, op]));
        for (let e: RemoteIndexEntry | null = entry; e; e = e.parentUid ? this.index.getByUid(e.parentUid) : null) {
            const op = latest.get(e.uid);
            if (op !== undefined && op.kind !== 'trash') {
                return op.toPath + entry.relPath.slice(e.relPath.length);
            }
        }
        return null;
    }

    // Where Proton Drive currently has `uid` when a pending rename or move of it (or of a folder above it) hasn't
    // reached Proton Drive yet; null when neither it nor any ancestor has a pending move with a known cloud path.
    private cloudPathInPending(uid: string, localRelPath?: string): string | null {
        const latest = new Map(this.latestOpPerNode().map((op) => [op.nodeUid, op]));
        const ownOp = latest.get(uid);
        if (ownOp !== undefined && ownOp.kind !== 'trash') {
            const cloudAt = this.journal.cloudPathOf(ownOp.id);
            if (cloudAt !== null) {
                return cloudAt;
            }
        }
        const entry = this.index.getByUid(uid);
        if (entry) {
            for (let e: RemoteIndexEntry | null = entry; e; e = e.parentUid ? this.index.getByUid(e.parentUid) : null) {
                const op = latest.get(e.uid);
                if (op !== undefined && op.kind !== 'trash') {
                    const cloudAt = this.journal.cloudPathOf(op.id);
                    if (cloudAt !== null) {
                        return cloudAt + entry.relPath.slice(e.relPath.length);
                    }
                }
            }
            return null;
        }
        if (localRelPath === undefined) {
            return null;
        }
        // Not in the remote index (dropped between listings, say): fall back to the deepest pending folder move above it
        let best: { toPath: string; cloudAt: string } | null = null;
        for (const op of latest.values()) {
            if (op.kind === 'trash' || !isWithin(localRelPath, op.toPath)) {
                continue;
            }
            const cloudAt = this.journal.cloudPathOf(op.id);
            if (cloudAt !== null && (best === null || op.toPath.length > best.toPath.length)) {
                best = { toPath: op.toPath, cloudAt };
            }
        }
        return best ? best.cloudAt + localRelPath.slice(best.toPath.length) : null;
    }

    // The records at or under a path that aren't under another of them
    private topmostRecordedUnder(relPath: string): SyncedItemRecord[] {
        const topmost: SyncedItemRecord[] = [];
        for (const item of this.stateDb.getItemsUnder(relPath)) {
            if (!topmost.some((t) => item.localRelPath.startsWith(`${t.localRelPath}/`))) {
                topmost.push(item);
            }
        }
        return topmost;
    }

    private latestOpPerNode(): RemoteOp[] {
        const latest = new Map<string, RemoteOp>();
        for (const op of this.journal.pending()) {
            latest.set(op.nodeUid, op);
        }
        return [...latest.values()];
    }

    // Whether a pending remote operation is about this path (or one above it), or about the cloud node found at it: the
    // sync pass and local change handling leave those alone until it has run, as they would otherwise undo it here (a
    // local copy moved back to where the cloud still has it), or do it twice (a new file uploaded onto the old item).
    private awaitsRemoteOp(relPath: string, remoteUid?: string): boolean {
        const { uids, paths } = this.journal.guard();
        return (remoteUid !== undefined && uids.has(remoteUid)) || paths.some((p) => isWithin(relPath, p));
    }

    // The remote index is a copy of the cloud, written from its listings; with renames, moves and deletes through the
    // drive pending, it shows them as done (see applyPendingOpsToIndex). Every write of it goes through here: the entries
    // of nodes with pending renames and moves are kept aside first (a listing of the folder they were put in drops them),
    // and the pending operations applied again after.
    private indexWrite(write: () => void): void {
        const kept = this.keptForPendingOps();
        write();
        this.applyPendingOpsToIndex(kept);
    }

    private keptForPendingOps(): Map<string, RemoteIndexEntry[]> {
        const kept = new Map<string, RemoteIndexEntry[]>();
        for (const op of this.latestOpPerNode()) {
            const entry = op.kind === 'trash' ? null : this.index.getByUid(op.nodeUid);
            if (entry) {
                kept.set(op.nodeUid, this.index.listSubtree(entry.relPath).filter((e) => !isProvisional(e.uid)));
            }
        }
        return kept;
    }

    // The remote index as it will be once the pending operations reach Proton Drive, so listings show the result at once
    // (spec §5.2), whatever a listing of the cloud put back meanwhile:
    // - a node deleted here is left out;
    // - a renamed or moved node is at its new path, unless the cloud has another node there or its folder isn't there
    //   (then it stays where it was, if that is still free, or is left out until a listing puts it back; either way it
    //   is no longer anything at that path here: see liveIndexEntry);
    // - a folder made here that Proton Drive doesn't have yet is a provisional entry holding what was moved into it.
    // Nothing the cloud has is removed for it but what was deleted here, and provisional entries go once no pending move
    // needs them. `kept` has the entries of nodes a write just dropped, to put back at their new paths.
    // Deletes go first, as the name one frees can be what a rename takes. Then every node with a pending rename or move
    // that isn't in place yet is taken out of the tree, with what is under it, so that none is in the way of another (a
    // name one frees can be what another takes, at any depth, or two can swap names), and each goes to the target of
    // its latest operation, folders before what goes in them: targets are where the items are here now, which a later
    // rename of a folder above takes along (see RemoteOpsJournal.retarget).
    private applyPendingOpsToIndex(kept = new Map<string, RemoteIndexEntry[]>()): void {
        try {
            this.stateDb.connection.transaction(() => {
                const pending = this.journal.pending();
                for (const op of pending) {
                    if (op.kind === 'trash') {
                        this.index.removeSubtree(op.nodeUid);
                    }
                }
                const latest = new Map<string, RemoteOp>(pending.map((op) => [op.nodeUid, op]));
                const moves = [...latest.values()]
                    .filter((op): op is Exclude<RemoteOp, { kind: 'trash' }> => op.kind !== 'trash')
                    .sort((a, b) => depthOf(a.toPath) - depthOf(b.toPath) || a.id - b.id);
                // In place: at its target, in the folder the cloud has there (one in a folder made here is placed afresh,
                // as a node renamed to that folder's name may take its place)
                const was = new Map<string, string>();
                const outOfPlace: string[] = [];
                for (const op of moves) {
                    const entry = this.index.getByUid(op.nodeUid);
                    if (!entry) {
                        continue;
                    }
                    was.set(op.nodeUid, entry.relPath);
                    const parent = entry.parentUid ? this.index.getByUid(entry.parentUid) : null;
                    const inPlace =
                        entry.relPath === op.toPath &&
                        parent !== null &&
                        !isProvisional(parent.uid) &&
                        parent.relPath === parentOf(op.toPath);
                    if (!inPlace) {
                        outOfPlace.push(op.nodeUid);
                    }
                }
                // Only once every place is noted: a detach takes along what is under the node
                for (const uid of outOfPlace) {
                    this.index.detach(uid);
                }
                const needed = new Set<string>();
                const stuck: RemoteIndexEntry[] = [];
                for (const op of moves) {
                    const parent = this.indexedFolderFor(parentOf(op.toPath), needed);
                    const occupant = this.index.getByPath(op.toPath);
                    const entry = this.index.getByUid(op.nodeUid);
                    // A provisional folder at the target is only a stand-in for what goes there
                    if (!parent || (occupant && occupant.uid !== op.nodeUid && !isProvisional(occupant.uid))) {
                        if (entry) {
                            stuck.push(entry);
                        }
                        continue;
                    }
                    const name = path.posix.basename(op.toPath);
                    if (entry) {
                        if (entry.relPath !== op.toPath || entry.parentUid !== parent.uid) {
                            this.index.upsert({ ...entry, parentUid: parent.uid, relPath: op.toPath, name });
                        }
                        continue;
                    }
                    const [top, ...below] = kept.get(op.nodeUid) ?? [];
                    if (top) {
                        this.index.upsert({ ...top, parentUid: parent.uid, relPath: op.toPath, name });
                        for (const e of below) {
                            this.index.upsert({ ...e, relPath: op.toPath + e.relPath.slice(top.relPath.length) });
                        }
                    }
                }
                // One that can't go to its target goes back where it was, folders before what was in them, unless another
                // has taken that place
                stuck.sort((a, b) => depthOf(was.get(a.uid) ?? '') - depthOf(was.get(b.uid) ?? ''));
                for (const entry of stuck) {
                    const parent = entry.parentUid ? this.index.getByUid(entry.parentUid) : null;
                    const back = parent && !this.index.isDetached(parent) ? joinRel(parent.relPath, entry.name) : null;
                    const there = back === null ? null : this.index.getByPath(back);
                    if (back !== null && (!there || there.uid === entry.uid)) {
                        this.index.upsert({ ...entry, relPath: back });
                    } else {
                        this.index.removeSubtree(entry.uid);
                    }
                }
                for (const uid of this.index.uidsWithPrefix(PROVISIONAL)) {
                    if (!needed.has(uid)) {
                        this.index.removeSubtree(uid);
                    }
                }
            })();
        } catch (error: unknown) {
            this.logger.warn(`Failed to show pending changes in the remote index: ${error}`);
        }
    }

    // The index folder at a path, for a pending move into it: one the cloud has, or a provisional one (made now if need
    // be) for a folder of this computer that Proton Drive doesn't have yet. Provisional ones used are noted in `needed`.
    private indexedFolderFor(relPath: string, needed: Set<string>): RemoteIndexEntry | null {
        const entry = this.index.getByPath(relPath);
        if (entry) {
            for (let e: RemoteIndexEntry | null = entry; e && isProvisional(e.uid); e = e.parentUid ? this.index.getByUid(e.parentUid) : null) {
                needed.add(e.uid);
            }
            return entry.type === 'folder' ? entry : null;
        }
        if (relPath === '' || matchesIgnorePatterns(relPath, this.stateDb.getSettings().ignorePatterns)) {
            return null;
        }
        const local = lstatSync(this.localPath(relPath), { throwIfNoEntry: false });
        const parent = local?.isDirectory() ? this.indexedFolderFor(parentOf(relPath), needed) : null;
        if (!local || !parent) {
            return null;
        }
        const provisional: RemoteIndexEntry = {
            uid: `${PROVISIONAL}${randomUUID()}`,
            parentUid: parent.uid,
            relPath,
            name: path.posix.basename(relPath),
            type: 'folder',
            size: 0,
            mtimeMs: local.mtimeMs,
            sha1: null,
        };
        this.index.upsert(provisional);
        needed.add(provisional.uid);
        return provisional;
    }

    // The index entry at a path as this computer sees it. None for a node (or what is in one) that a pending operation
    // deletes or takes elsewhere, left where the cloud has it because its new place is taken there: deleting or moving
    // that would act on the item at its new place.
    private liveIndexEntry(relPath: string): RemoteIndexEntry | null {
        const entry = this.index.getByPath(relPath);
        if (!entry) {
            return null;
        }
        const latest = new Map(this.latestOpPerNode().map((op) => [op.nodeUid, op]));
        if (latest.size > 0) {
            for (let node: RemoteIndexEntry | null = entry; node; node = node.parentUid ? this.index.getByUid(node.parentUid) : null) {
                if (takesAway(latest.get(node.uid), node)) {
                    return null;
                }
                if (node.relPath === '') {
                    break;
                }
            }
        }
        return entry;
    }

    // A node's index entry from what Proton Drive says, for one a replayed operation just changed
    private indexFromCloud(node: NodeEntity): void {
        const parent = node.parentUid ? this.index.getByUid(node.parentUid) : null;
        const entry = parent?.type === 'folder' && !node.trashTime ? entryFromNode(node, parent.relPath) : null;
        try {
            this.indexWrite(() => {
                if (entry) {
                    this.index.upsert(entry);
                } else {
                    this.index.removeSubtree(node.uid);
                }
            });
            if (entry || node.trashTime) {
                this.givenUpMoves.delete(node.uid);
            }
        } catch (error: unknown) {
            this.logger.warn(`Failed to update the remote index for ${node.uid}: ${error}`);
        }
    }

    // A folder just made in Proton Drive for a local one goes into the remote index at once (in place of a provisional
    // entry), so a move into it can find it and listings show it without waiting for its parent to be listed again.
    private indexCreatedFolder(folder: NodeEntity, relPath: string): void {
        const parent = this.index.getByPath(parentOf(relPath));
        const entry = parent && parent.uid === folder.parentUid ? entryFromNode(folder, parent.relPath) : null;
        if (!entry || entry.relPath !== relPath) {
            return;
        }
        try {
            this.indexWrite(() => this.index.upsert(entry));
        } catch (error: unknown) {
            this.logger.warn(`Failed to add ${relPath} to the remote index: ${error}`);
        }
    }

    // A file just uploaded, as a new node or a new revision, goes into the remote index at once, as a listing of its folder
    // would put it there (#47): Free up space, status, the drive's listings and an open then see it without waiting for
    // the next pass to list that folder. Its size, time and checksum are what the upload claimed. A new revision updates
    // the node's entry where it is (it doesn't rename the node), and only while the index has it: one dropped meanwhile,
    // deleted in the cloud, isn't put back. A new node goes into its folder, if the index has that folder (if not, the
    // listing that adds the folder adds the file too).
    private indexUploaded(uid: string, parentUid: string, name: string, result: UploadResult): void {
        const claimed = { size: result.size, mtimeMs: new Date(result.mtimeMs).getTime(), sha1: result.sha1 };
        const known = this.index.getByUid(uid);
        const parent = known || result.status !== 'uploaded' ? null : this.index.getByUid(parentUid);
        let entry: RemoteIndexEntry;
        if (known) {
            entry = { ...known, ...claimed };
        } else if (parent?.type === 'folder') {
            entry = { uid, parentUid, relPath: joinRel(parent.relPath, name), name, type: 'file', ...claimed };
        } else {
            return;
        }
        try {
            this.indexWrite(() => this.index.upsert(entry));
        } catch (error: unknown) {
            this.logger.warn(`Failed to add ${entry.relPath} to the remote index: ${error}`);
        }
    }

    // What a local move or replacement can change in the state database (records and holds of files cut short at and
    // under both paths, the journal, and the index entries of the moving node and at both paths), taken just before it,
    // to put back exactly as it was if the file system step then fails.
    private snapshotLocalStep(paths: string[], uids: string[]): LocalStepSnapshot {
        const records = paths.flatMap((p) => this.stateDb.getItemsUnder(p));
        const cutShort = this.stateDb.listCutShort().filter((hold) => paths.some((p) => isSameOrUnder(hold.relPath, p)));
        const indexRoots: string[] = [];
        const index: RemoteIndexEntry[] = [];
        const keep = (entry: RemoteIndexEntry | null) => {
            if (entry) {
                indexRoots.push(entry.uid);
                index.push(...this.index.listSubtree(entry.relPath));
            }
        };
        for (const uid of uids) {
            keep(this.index.getByUid(uid));
        }
        for (const p of paths) {
            keep(this.index.getByPath(p));
        }
        return { paths, records, cutShort, ops: this.journal.snapshot(), indexRoots, index };
    }

    // A record or an index entry of a path that can't be one on this computer (#536), which the snapshot can hold only if
    // one got past the drop at the start of the pass, isn't put back: refused, it would undo the whole restore.
    private restoreLocalStep(snapshot: LocalStepSnapshot): void {
        this.stateDb.connection.transaction(() => {
            for (const p of snapshot.paths) {
                this.stateDb.removeItemByPath(p);
            }
            for (const record of snapshot.records) {
                if (isSafeRelPath(record.localRelPath)) {
                    this.stateDb.upsertItem(record);
                }
            }
            for (const p of snapshot.paths) {
                this.stateDb.dropCutShort(p);
            }
            for (const hold of snapshot.cutShort) {
                this.stateDb.holdCutShort(hold);
            }
            this.journal.restore(snapshot.ops);
            for (const uid of snapshot.indexRoots) {
                this.index.removeSubtree(uid);
            }
            for (const p of snapshot.paths) {
                const occupant = this.index.getByPath(p);
                if (occupant) {
                    this.index.removeSubtree(occupant.uid);
                }
            }
            for (const entry of snapshot.index) {
                if (!isProvisional(entry.uid) && (entry.relPath === '' || (isSafeRelPath(entry.relPath) && remoteNameProblem(entry.name) === null))) {
                    this.index.upsert(entry);
                }
            }
            this.applyPendingOpsToIndex();
            this.stateDb.deleteMeta(LOCAL_MOVE_IN_PROGRESS);
        })();
    }

    // The file system half of a local move, once its records went in one transaction with the note of it: a replacing
    // rename(2) when the user asked to replace, otherwise a move that never replaces what is there. If it fails, the state
    // database is put back as it was and the error is thrown (`Already exists: <path>` for something now at toRel).
    // onMoved runs as soon as the item is where it goes, before anything after that can fail (#145)
    private moveLocalOrUndo(
        fromRel: string,
        toRel: string,
        replace: boolean,
        snapshot: LocalStepSnapshot,
        onMoved?: () => void,
    ): void {
        const root = this.localRoot();
        let moved = false;
        let failure: unknown = null;
        try {
            // Made inside the try: a path that could lead outside the root (#536) or crosses a symlink (#540) fails
            // the step, which puts the records back
            const fromAncestorLink = findSymlinkInPath(root, parentOf(fromRel));
            if (fromAncestorLink !== null) {
                throw new SymlinkPathError(root, fromRel, fromAncestorLink);
            }
            const toLink = findSymlinkInPath(root, toRel);
            if (toLink !== null) {
                throw new SymlinkPathError(root, toRel, toLink);
            }
            const from = localPathIn(root, fromRel);
            const to = localPathIn(root, toRel);
            if (replace) {
                renameSync(from, to);
                moved = true;
            } else {
                moved = moveWithoutReplacing(from, to);
            }
        } catch (error: unknown) {
            failure = error;
        }
        if (!moved) {
            this.restoreLocalStep(snapshot);
            throw driveOpErrorOf(failure, toRel);
        }
        onMoved?.();
        this.stateDb.deleteMeta(LOCAL_MOVE_IN_PROGRESS);
    }

    // A crash between a local move's transaction (records moved, cloud change journalled) and the move itself leaves the
    // records at the new path without the item: once the change reached Proton Drive, they would read as the user
    // deleting it there, which trashes it. So the move is finished on the next start, and before the files move between
    // the sync folder and the backing store. Whatever happens, no record is left where nothing is: if the item can't be
    // put there, it syncs as a new one from where it is (nothing lost or trashed).
    // What a local move is about to do, for recoverLocalMove: with the item it moves (inode and birth time, which a rename
    // keeps, and which a new file never has both of), so that a move found done already is never done again over what
    // was put at its old path since (#153)
    // A replacing move also carries how things were before it (#334): what it replaces is there whether or not it
    // happened, so only the source still being where it was tells, and a move that still can't be done is then undone
    // exactly as a failed one is, rather than counted as done. With a fingerprint of how things were just after its
    // records went in, so that it is undone only if nothing changed since: never over what later syncing did, were the
    // marker to outlive its move (#153)
    private moveIntent(
        fromRel: string,
        toRel: string,
        replace: boolean,
        step?: { before: LocalStepSnapshot; uids: string[] },
    ): string {
        const st = lstatSync(this.localPath(fromRel), { throwIfNoEntry: false, bigint: true });
        return JSON.stringify({
            from: fromRel,
            to: toRel,
            replace,
            ...(st ? { ino: st.ino.toString(), born: st.birthtimeNs.toString() } : {}),
            ...(replace && step
                ? { before: step.before, uids: step.uids, after: this.localStepDigest(step.before.paths, step.uids) }
                : {}),
        });
    }

    private localStepDigest(paths: string[], uids: string[]): string {
        return createHash('sha1').update(JSON.stringify(this.snapshotLocalStep(paths, uids))).digest('hex');
    }

    // The state from before a replacing move, if the marker has one and nothing changed since the move's records went in
    private undoOfMove(intent: { before?: unknown; uids?: unknown; after?: unknown }): LocalStepSnapshot | null {
        const { before, uids, after } = intent;
        if (
            !isLocalStepSnapshot(before) ||
            !Array.isArray(uids) ||
            !uids.every((uid) => typeof uid === 'string') ||
            typeof after !== 'string'
        ) {
            return null;
        }
        return this.localStepDigest(before.paths, uids) === after ? before : null;
    }

    recoverLocalMove(): void {
        const raw = this.stateDb.getMeta(LOCAL_MOVE_IN_PROGRESS);
        if (raw === null) {
            return;
        }
        if (this.filesHold !== null) {
            // The files are missing (a disk not mounted, say): neither the move nor where its item is can be told, so
            // the marker stays, for when they are back (#334)
            return;
        }
        let intent: {
            from?: unknown;
            to?: unknown;
            replace?: unknown;
            ino?: unknown;
            born?: unknown;
            before?: unknown;
            uids?: unknown;
            after?: unknown;
        } = {};
        try {
            intent = JSON.parse(raw) as typeof intent;
        } catch {
            // Unreadable: nothing to finish
        }
        if (typeof intent.from === 'string' && typeof intent.to === 'string' && intent.from && intent.to) {
            const root = this.localRoot();
            let from: string;
            let to: string;
            try {
                from = localPathIn(root, intent.from);
                to = localPathIn(root, intent.to);
                const fromAncestorLink = findSymlinkInPath(root, parentOf(intent.from));
                if (fromAncestorLink !== null) {
                    throw new SymlinkPathError(root, intent.from, fromAncestorLink);
                }
                const toLink = findSymlinkInPath(root, intent.to);
                if (toLink !== null) {
                    throw new SymlinkPathError(root, intent.to, toLink);
                }
            } catch (error: unknown) {
                // Never a move made through the drive, whose paths are checked (#536): nothing is moved or dropped for it
                this.logger.warn(`Not finishing a move after an interruption: ${error}`);
                this.stateDb.deleteMeta(LOCAL_MOVE_IN_PROGRESS);
                return;
            }
            const exists = (fullPath: string) => lstatSync(fullPath, { throwIfNoEntry: false }) !== undefined;
            // The item the move was about is at its target already: the move happened, and only clearing the marker
            // didn't. Whatever is at the source now was put there since, and is never moved over it. Only this firm sign
            // stops a move: an identity that doesn't match (a marker from before #153, an inode renumbered by a remount)
            // leaves recovery as it always was, as a move not finished is undone in the cloud too otherwise
            const movedAlready = () => {
                if (typeof intent.ino !== 'string' || typeof intent.born !== 'string') {
                    return false;
                }
                const st = lstatSync(to, { throwIfNoEntry: false, bigint: true });
                return st !== undefined && st.ino.toString() === intent.ino && st.birthtimeNs.toString() === intent.born;
            };
            try {
                if (movedAlready()) {
                    // Nothing to finish
                } else if (intent.replace === true) {
                    // The replaced file is there either way: the source still being there says the rename didn't happen
                    if (exists(from)) {
                        renameSync(from, to);
                    }
                } else if (exists(from) && !exists(to)) {
                    moveWithoutReplacing(from, to);
                }
            } catch (error: unknown) {
                this.logger.warn(`Could not finish moving ${intent.from} to ${intent.to}: ${error}`);
            }
            // The item the move was about is still at its source, by the same firm sign (#153)
            const stillAtSource = () => {
                if (typeof intent.ino !== 'string' || typeof intent.born !== 'string') {
                    return false;
                }
                const st = lstatSync(from, { throwIfNoEntry: false, bigint: true });
                return st !== undefined && st.ino.toString() === intent.ino && st.birthtimeNs.toString() === intent.born;
            };
            const undo = intent.replace === true && stillAtSource() && !movedAlready() ? this.undoOfMove(intent) : null;
            if (undo !== null) {
                // Still at its source: the records, holds, journal and index go back to how they were before the move,
                // so the source is neither trashed in Proton Drive nor uploaded as new, and the target keeps its own
                this.restoreLocalStep(undo);
                this.stateDb.logActivity({
                    action: 'sync',
                    localRelPath: intent.from,
                    details: `Could not finish replacing ${intent.to} with ${intent.from} after an interruption; both stay as they were`,
                });
                return;
            }
            const finished = exists(to);
            if (!finished) {
                this.stateDb.removeItemByPath(intent.to);
                if (exists(from)) {
                    this.stateDb.moveCutShort(intent.to, intent.from); // Its holds went ahead of it (#300): back with it
                }
            }
            this.stateDb.logActivity({
                action: 'sync',
                localRelPath: intent.to,
                details: finished
                    ? `Finished moving ${intent.from} to ${intent.to} after an interruption`
                    : `Could not finish moving ${intent.from} to ${intent.to} after an interruption; it syncs from where it is`,
            });
        }
        this.stateDb.deleteMeta(LOCAL_MOVE_IN_PROGRESS);
    }

    private async replayTrash(op: Extract<RemoteOp, { kind: 'trash' }>): Promise<'next' | 'stop'> {
        // Before trashing, confirm the node is still in Proton Drive at the path the op was journalled for (#460):
        // another device may have moved or renamed it while the index had dropped it between listings or had not heard
        // of the move at all. A node already gone or trashed completes as today (#179); one that moved stays where it is.
        let rootUid = this.resolveFolderUid('');
        if (rootUid === null) {
            try {
                rootUid = (await this.getRootFolder()).uid;
            } catch (error: unknown) {
                return this.replayFailed(op, op.path, error);
            }
        }
        let node: NodeEntity | null;
        let livePath: string | null = null;
        try {
            node = await this.liveNode(op.nodeUid);
            if (node !== null) {
                livePath = await this.livePathOf(node, rootUid, new Map());
            }
        } catch (error: unknown) {
            return this.replayFailed(op, op.path, error);
        }
        if (node === null) {
            this.journal.complete(op.id);
            this.givenUpMoves.delete(op.nodeUid);
            this.indexWrite(() => this.index.removeSubtree(op.nodeUid));
            this.stateDb.logActivity({
                action: 'trash-remote',
                localRelPath: op.path,
                details: 'Already in Proton Drive Trash',
            });
            return 'next';
        }
        if (livePath !== op.path) {
            if (livePath !== null) {
                this.givenUpMoves.add(op.nodeUid);
            } else {
                this.givenUpMoves.delete(op.nodeUid);
            }
            this.journal.complete(op.id);
            this.onlineOnlyCrawlDue = true;
            if (livePath !== null) {
                this.indexFromCloud(node);
            } else {
                this.indexWrite(() => this.index.removeSubtree(op.nodeUid));
            }
            this.logger.warn(
                livePath !== null
                    ? `Not trashing ${op.path}: it is now at ${livePath} in Proton Drive, so it stays there`
                    : `Not trashing ${op.path}: it is no longer at that path in Proton Drive`,
            );
            this.stateDb.logActivity({
                action: 'sync',
                localRelPath: op.path,
                details:
                    livePath !== null
                        ? `Not moved to Proton Drive Trash: it is now at ${livePath} in Proton Drive, so it stays there`
                        : 'Not moved to Proton Drive Trash: it is no longer at that path in Proton Drive',
            });
            return 'next';
        }
        // A folder an rmdir took away was empty then, but only with what was queued before it: a move out of it given up
        // on since leaves its item in it (#477), and another device can have added one. Never trashed with something in
        // it: it stays, shown again with what it holds.
        if (op.onlyIfEmpty && node.type === NodeType.Folder) {
            let children: NodeEntity[];
            try {
                children = await listFolderChildren(this.sdk, node);
            } catch (error: unknown) {
                return this.replayFailed(op, op.path, error);
            }
            if (children.length > 0) {
                this.journal.complete(op.id);
                this.onlineOnlyCrawlDue = true;
                this.indexFromCloud(node);
                this.recordListing(node, op.path, children);
                this.logger.warn(`Not trashing ${op.path}: it isn't empty in Proton Drive, so it stays there`);
                this.stateDb.logActivity({
                    action: 'sync',
                    localRelPath: op.path,
                    details: "Not moved to Proton Drive Trash: it isn't empty in Proton Drive, so it stays there",
                });
                return 'next';
            }
        }
        try {
            for await (const result of this.sdk.trashNodes([op.nodeUid])) {
                if (result.uid === op.nodeUid && !result.ok) {
                    throw result.error;
                }
            }
        } catch (error: unknown) {
            if (await this.alreadyTrashed(op.nodeUid, error)) {
                // In the Proton Drive trash already, or gone (a trash sent before a restart, say): done (#179)
                this.journal.complete(op.id);
                this.givenUpMoves.delete(op.nodeUid);
                this.indexWrite(() => this.index.removeSubtree(op.nodeUid));
                this.stateDb.logActivity({
                    action: 'trash-remote',
                    localRelPath: op.path,
                    details: 'Already in Proton Drive Trash',
                });
                return 'next';
            }
            if (error instanceof ValidationError) {
                // Not allowed, say: nothing more to do for it
                this.journal.complete(op.id);
                this.stateDb.logActivity({
                    action: 'sync',
                    localRelPath: op.path,
                    details: `Not moved to Proton Drive Trash: ${messageOf(error)}`,
                });
                return 'next';
            }
            return this.replayFailed(op, op.path, error);
        }
        this.recentOwnChanges.noteTrashed(op.nodeUid);
        this.journal.complete(op.id);
        this.givenUpMoves.delete(op.nodeUid);
        this.indexWrite(() => this.index.removeSubtree(op.nodeUid));
        this.stateDb.logActivity({
            action: 'trash-remote',
            localRelPath: op.path,
            details: 'Moved to Proton Drive Trash after it was deleted or replaced on this computer',
        });
        return 'next';
    }

    private async replayMove(queued: Exclude<RemoteOp, { kind: 'trash' }>): Promise<'next' | 'stop' | 'again'> {
        if (this.isSuperseded(queued)) {
            this.journal.complete(queued.id);
            return 'next';
        }
        if (this.resolveFolderUid('') === null) {
            try {
                await this.getRootFolder();
            } catch (error: unknown) {
                return this.replayFailed(queued, queued.toPath, error);
            }
        }
        let node: NodeEntity | null = null;
        try {
            node = await this.sdk.getNode(queued.nodeUid);
        } catch (error: unknown) {
            // The SDK says ValidationError when the API has no such node
            if (!(error instanceof ValidationError)) {
                return this.replayFailed(queued, queued.toPath, error);
            }
        }
        // As it is now: a rename here while the cloud was asked may have moved its target, or superseded it. From here to
        // the decision below nothing waits, so nothing can change it in between.
        const op = this.journal.get(queued.id);
        if (!op || op.kind === 'trash') {
            return 'next';
        }
        if (this.isSuperseded(op)) {
            this.journal.complete(op.id);
            return 'next';
        }
        if (!node || node.trashTime) {
            return this.afterMoveSourceGone(op);
        }
        if (this.trashFollows(op)) {
            return this.renameBeforeTrash(op, node);
        }
        const parentRel = parentOf(op.toPath);
        const parentUid = this.resolveFolderUid(parentRel);
        if (parentUid === null) {
            // Folders made here that Proton Drive doesn't have yet are made there now, rather than waiting for the sync
            // pass or the watcher, which leave alone what is under a pending rename (and that may be waiting on this)
            const missing = this.missingCloudFolders(parentRel);
            if (missing === null) {
                // Its folder is gone from here since, or is never synced (ignored): Proton Drive keeps it where it is
                this.givenUpMoves.add(op.nodeUid);
                this.journal.complete(op.id);
                this.indexFromCloud(node);
                this.stateDb.logActivity({
                    action: 'sync',
                    localRelPath: op.toPath,
                    details: `Not moved in Proton Drive: ${parentRel} isn't synced`,
                });
                return 'next';
            }
            try {
                await this.makeCloudFolders(missing);
            } catch (error: unknown) {
                return this.replayFailed(op, op.toPath, error);
            }
            return 'again'; // Looked at afresh: a rename here meanwhile may have moved where it goes
        }
        // Deleted here while this runs (a trash of it follows now), the item takes no conflict name, which the user never
        // gave it, and a refusal of it isn't told: given up on (see replayFailed), it goes to the trash as Proton Drive has it
        let placedAs: string;
        const where: NodeWhere = { parentUid: node.parentUid, name: getName(node) };
        try {
            placedAs = await this.placeNode(node, parentUid, op.toPath, () => this.trashFollows(op), where);
        } catch (error: unknown) {
            // Deleted here while its move was on its way (#244). Renamed by this run in the folder it had, and not moved:
            // its trash takes it from there under that name, whatever stopped the run, once the move is over (not kept for
            // a try after the network)
            const renamedInPlace = where.parentUid === node.parentUid && where.name !== getName(node) ? where.name : null;
            if (error instanceof MoveGivenUpForTrash) {
                return renamedInPlace === null ? this.renameBeforeTrash(op, node) : this.renamedBeforeTrash(op, renamedInPlace);
            }
            if (renamedInPlace !== null && this.trashFollows(op) && !(isTransient(error) && !permanentRefusal(error) && !unmappedApiCode(error))) {
                return this.renamedBeforeTrash(op, renamedInPlace);
            }
            if (error instanceof ValidationError && !(error instanceof NodeWithSameNameExistsValidationError) && !this.trashFollows(op)) {
                const gone = await this.isGoneFromCloud(op.nodeUid);
                if (gone === true) {
                    return this.afterMoveSourceGone(op);
                }
                if (gone === false) {
                    // Refused (a name Proton Drive doesn't take, say): the next sync puts the local copy back where the
                    // cloud has it
                    this.givenUpMoves.add(op.nodeUid);
                    this.journal.complete(op.id);
                    this.indexFromCloud(node);
                    this.tellUser(
                        'sync',
                        'Proton Drive: rename not applied',
                        op.toPath,
                        `${op.toPath} could not be renamed or moved in Proton Drive: ${messageOf(error)}`,
                    );
                    return 'next';
                }
            }
            return this.replayFailed(op, op.toPath, error);
        }
        await this.afterMoveReplayed(op, parentUid, placedAs);
        return 'next';
    }

    // The folders at and above relPath that Proton Drive doesn't have yet, top down, all of them folders of this computer
    // that are synced (not ignored or hidden); null when one of them isn't, so there is nowhere to move into.
    private missingCloudFolders(relPath: string): string[] | null {
        const missing: string[] = [];
        for (let p = relPath; p !== '' && this.resolveFolderUid(p) === null; p = parentOf(p)) {
            const local = lstatSync(this.localPath(p), { throwIfNoEntry: false });
            if (
                !local?.isDirectory() ||
                matchesIgnorePatterns(p, this.stateDb.getSettings().ignorePatterns) ||
                this.policy.hiddenBy(p)?.hide === 'hidden' ||
                this.stateDb.nameHeld(p)
            ) {
                return null;
            }
            missing.unshift(p);
        }
        return missing;
    }

    // Makes those folders in Proton Drive, each recorded and put in the remote index on its turn (one renamed or deleted
    // here meanwhile is followed up instead: see recordFolderMadeFor).
    private async makeCloudFolders(missing: string[]): Promise<void> {
        await this.observingLocal(async (since) => {
            for (const relPath of missing) {
                const parentUid = this.resolveFolderUid(parentOf(relPath));
                if (parentUid === null) {
                    return; // Renamed or deleted here meanwhile: the operation is looked at again
                }
                const { node, created } = await createRemoteFolder(this.sdk, parentUid, path.posix.basename(relPath), relPath);
                await this.inAvailabilityRun(async () => this.recordFolderMadeFor(relPath, node, created, since));
            }
        });
    }

    // A later rename or move of the same item decides where it ends up: an earlier one has nothing left to do. A later
    // trash doesn't: the new name goes first, so the item is in the Proton Drive trash under the name the user last gave
    // it (#234, see renameBeforeTrash).
    private isSuperseded(op: RemoteOp): boolean {
        return this.journal.hasLaterOn(op.id, op.nodeUid, 'moves');
    }

    // Whether a trash of the item follows a rename or move of it
    private trashFollows(op: RemoteOp): boolean {
        return op.kind !== 'trash' && this.journal.hasLaterOn(op.id, op.nodeUid, 'trash');
    }

    // A rename or move of an item deleted here since (a trash of it follows) brings Proton Drive only its new name, in the
    // folder Proton Drive has it in, so it goes to the trash under the name the user last gave it (#234). It is never
    // moved into another folder first, where it would be seen (by those the folder is shared with, say) until its trash
    // lands, which the network can hold up for long; nor is a folder made for it. A move alone has nothing left to do,
    // and a name taken there gives no conflict name: the refusal gives the rename up (see replayFailed).
    private async renameBeforeTrash(op: Exclude<RemoteOp, { kind: 'trash' }>, node: NodeEntity): Promise<'next' | 'stop'> {
        const name = path.posix.basename(op.toPath);
        if (getName(node) !== name) {
            try {
                await this.sdk.renameNode(node.uid, name);
            } catch (error: unknown) {
                return this.replayFailed(op, op.toPath, error);
            }
        }
        // Also when it had that name already: a run of this move cut short may have renamed it there (#244)
        return this.renamedBeforeTrash(op, name);
    }

    // The item is named `nameThere` in the folder Proton Drive had it in before `op`, and not moved: what follows (its
    // trash) names it there. One moved elsewhere meanwhile isn't found there, and so isn't trashed (#460).
    private renamedBeforeTrash(op: Exclude<RemoteOp, { kind: 'trash' }>, nameThere: string): 'next' {
        const at = this.journal.cloudPathOf(op.id);
        this.stateDb.connection.transaction(() => {
            if (at !== null) {
                this.journal.setCloudPathAfter(op.id, op.nodeUid, joinRel(parentOf(at), nameThere));
            }
            this.journal.complete(op.id);
        })();
        return 'next';
    }

    // A failed operation stays pending and replay stops, keeping the order; one that keeps failing for a reason that
    // isn't the network or the server is given up on in the end, and the user told (the next sync then follows what the
    // cloud has).
    // Refusals Proton Drive answers with are ServerErrors too, yet not all are trouble a later try gets past (#39): a
    // permanent one (see permanentRefusal) is given up on after MAX_PERMANENT_REFUSALS tries; an API code outside the
    // 2xxx family, which an outage or an expired session can answer with, only after GIVE_UP_UNMAPPED_AFTER_MS of
    // failing in a row (MIN_UNMAPPED_FAILURES times at least), tried again with backoff meanwhile; a failure of any other
    // kind ends that run. Network failures, 5xx, 401 and rate limits are never given up on.
    // A rename that a trash of the item follows (see renameBeforeTrash) keeps the order only for the network, an aborted
    // request, or a server error a later try may get past (a 5xx, 401, 408 or 429, a rate limit). Any other failure gives
    // it up at once, so the trash isn't held up for a name (#234): a permanent refusal, a name taken there, and an API
    // code outside the 2xxx family too, though an outage can answer with one. The item goes to the trash under the name
    // Proton Drive has, as it was deleted here anyway. Only noted in the activity: there is nothing for the user to do.
    private async replayFailed(op: RemoteOp, where: string, error: unknown): Promise<'next' | 'stop'> {
        const message = messageOf(error);
        const now = Date.now();
        const keep = (opts: { retryAfter?: number; unmapped?: boolean } = {}): 'stop' => {
            this.journal.failed(op.id, message, opts);
            this.logger.warn(`Could not apply a change to ${where} in Proton Drive yet; trying again later: ${message}`);
            return 'stop';
        };
        if (this.trashFollows(op)) {
            if (isTransient(error) && !permanentRefusal(error) && !unmappedApiCode(error)) {
                return keep();
            }
            this.journal.complete(op.id);
            this.stateDb.logActivity({
                action: 'sync',
                localRelPath: where,
                details: `Not renamed or moved in Proton Drive before going to its trash: ${message}`,
            });
            return 'next';
        }
        if (permanentRefusal(error)) {
            if (op.attempts + 1 < MAX_PERMANENT_REFUSALS) {
                return keep();
            }
        } else if (unmappedApiCode(error)) {
            const run = this.journal.failures(op.id);
            const firstFailedAt = run.firstFailedAt ?? now;
            if (now - firstFailedAt < GIVE_UP_UNMAPPED_AFTER_MS || run.unmappedFailures + 1 < MIN_UNMAPPED_FAILURES) {
                const retryAfter = now + Math.min(2 ** run.unmappedFailures * 60_000, MAX_REPLAY_BACKOFF_MS);
                return keep({ retryAfter, unmapped: true });
            }
        } else if (isTransient(error) || op.attempts + 1 < MAX_UNEXPECTED_FAILURES) {
            return keep();
        }
        if (op.kind !== 'trash') {
            this.givenUpMoves.add(op.nodeUid);
        }
        this.journal.complete(op.id);
        this.tellUser(
            'error',
            'Proton Drive: change not applied',
            where,
            `A change to ${where} could not be made in Proton Drive, and was given up on: ${message}. The next sync follows what Proton Drive has`,
        );
        await this.followCloudAfterGivingUp(op);
        return 'next';
    }

    // After an operation is given up on, this computer follows what Proton Drive has of its node: its index entry goes
    // back to where the cloud has it now (a local copy follows at the next pass, as for a move made in the cloud), and the
    // next pass crawls the online-only folders, so listings show the item where it is (#39). Nothing is deleted: a
    // rename or move given up on leaves the item under its old name, a delete given up on brings it back.
    private async followCloudAfterGivingUp(op: RemoteOp): Promise<void> {
        this.onlineOnlyCrawlDue = true;
        try {
            this.indexFromCloud(await this.sdk.getNode(op.nodeUid));
        } catch (error: unknown) {
            this.logger.warn(`Could not look up ${op.nodeUid} in Proton Drive after giving up on a change to it; the next crawl does: ${error}`);
        }
    }

    private async isGoneFromCloud(uid: string): Promise<boolean | undefined> {
        try {
            return Boolean((await this.sdk.getNode(uid)).trashTime);
        } catch (error: unknown) {
            return error instanceof ValidationError ? true : undefined;
        }
    }

    // The node of the folder at a path here, for a move into it: from its record, from a pending rename or move that put
    // it there, or from the remote index (at that path, or under a folder found one of those ways, as a listing can put
    // the index back to where the cloud still has a renamed folder). Null for a folder Proton Drive doesn't have yet.
    private resolveFolderUid(relPath: string): string | null {
        if (relPath === '') {
            return this.index.getByPath('')?.uid ?? this.rootNode?.uid ?? null;
        }
        const record = this.stateDb.getItemByPath(relPath);
        if (record) {
            return record.type === 'folder' ? record.nodeUid : null;
        }
        for (const op of this.latestOpPerNode()) {
            if (op.kind !== 'trash' && op.toPath === relPath) {
                return op.nodeUid;
            }
        }
        const entry = this.liveIndexEntry(relPath);
        if (entry && !isProvisional(entry.uid)) {
            return entry.type === 'folder' ? entry.uid : null;
        }
        const parentUid = this.resolveFolderUid(parentOf(relPath));
        const parent = parentUid === null ? null : this.index.getByUid(parentUid);
        if (!parent) {
            return null;
        }
        const child = this.liveIndexEntry(joinRel(parent.relPath, path.posix.basename(relPath)));
        return child && !isProvisional(child.uid) && child.type === 'folder' && child.parentUid === parentUid ? child.uid : null;
    }

    // Puts a node into its new folder under its new name, as far as Proton Drive lets it, and returns the name it got: a
    // conflict name when the one asked for is taken there. It looks at where the node is first, so running it again after
    // an interruption carries on from there. `where` follows what it got done, a move or a rename at a time. When
    // `trashFollows` says a trash of the item came while it was on its way (#244), nothing more is sent to move it
    // (MoveGivenUpForTrash), and one already in its new folder takes no conflict name (that refusal is thrown, #704).
    private async placeNode(
        node: NodeEntity,
        parentUid: string,
        toPath: string,
        trashFollows: () => boolean,
        where: NodeWhere,
    ): Promise<string> {
        const name = path.posix.basename(toPath);
        const currentName = getName(node);
        const givenUpIfTrashed = (): void => {
            if (trashFollows()) {
                throw new MoveGivenUpForTrash();
            }
        };
        if (node.parentUid !== parentUid) {
            try {
                await this.moveNodeTo(node.uid, parentUid);
                where.parentUid = parentUid;
            } catch (error: unknown) {
                if (!(error instanceof NodeWithSameNameExistsValidationError)) {
                    throw error;
                }
                givenUpIfTrashed();
                // Its present name is taken in the new folder, which the new name may not be: renamed first, then moved
                if (currentName === name) {
                    return this.placeUnderConflictName(node.uid, parentUid, toPath, false, givenUpIfTrashed, where);
                }
                try {
                    await this.sdk.renameNode(node.uid, name);
                    where.name = name;
                    givenUpIfTrashed();
                    await this.moveNodeTo(node.uid, parentUid);
                    where.parentUid = parentUid;
                    return name;
                } catch (retryError: unknown) {
                    if (!(retryError instanceof NodeWithSameNameExistsValidationError)) {
                        throw retryError;
                    }
                    givenUpIfTrashed();
                    return this.placeUnderConflictName(node.uid, parentUid, toPath, false, givenUpIfTrashed, where);
                }
            }
        }
        if (currentName !== name) {
            try {
                await this.sdk.renameNode(node.uid, name);
                where.name = name;
            } catch (error: unknown) {
                if (!(error instanceof NodeWithSameNameExistsValidationError)) {
                    throw error;
                }
                // In its new folder already: a trash of it that came meanwhile gives no conflict name, and that refusal is
                // thrown (where its trash then looks for it: #704)
                if (trashFollows()) {
                    throw error;
                }
                return this.placeUnderConflictName(node.uid, parentUid, toPath, true, () => {}, where);
            }
        }
        return name;
    }

    // The name being taken in Proton Drive, the item gets the usual conflict name there instead (one free here too)
    // `beforeMove` runs once the item has the conflict name, before a move into its new folder: it throws
    // MoveGivenUpForTrash when a trash of the item came meanwhile (#244), and the item stays where it is under that name.
    // `where` follows what it got done (see placeNode).
    private async placeUnderConflictName(
        uid: string,
        parentUid: string,
        toPath: string,
        inParent: boolean,
        beforeMove: () => void,
        where: NodeWhere,
    ): Promise<string> {
        const parentRel = parentOf(toPath);
        const baseName = path.posix.basename(toPath);
        const when = new Date();
        for (let attempt = 0; attempt < 10; attempt++) {
            const candidate = formatConflictFileName(baseName, when, undefined, attempt);
            const candidatePath = joinRel(parentRel, candidate);
            if (
                (await this.existsLocally(candidatePath)) ||
                this.stateDb.getItemByPath(candidatePath) ||
                this.index.getByPath(candidatePath)
            ) {
                continue;
            }
            try {
                await this.sdk.renameNode(uid, candidate);
                where.name = candidate;
                if (!inParent) {
                    beforeMove();
                    await this.moveNodeTo(uid, parentUid);
                    where.parentUid = parentUid;
                }
                return candidate;
            } catch (error: unknown) {
                if (!(error instanceof NodeWithSameNameExistsValidationError)) {
                    throw error;
                }
            }
        }
        throw new Error(`No free name for ${toPath} in Proton Drive`);
    }

    private async moveNodeTo(uid: string, parentUid: string): Promise<void> {
        for await (const result of this.sdk.moveNodes([uid], parentUid)) {
            if (result.uid === uid && !result.ok) {
                throw result.error;
            }
        }
    }

    // The rename or move is in Proton Drive: `op` is as it was when it was sent, and placedAs the name it got there. When
    // that is a conflict name, its local copy, records and pending operations take that name too (unless it was renamed
    // again here meanwhile, which a later operation brings to the cloud), and the user is told. The operations on the
    // node after it (a trash, say) take where it put the node, not where the node has gone here since. Then the remote
    // index takes what the cloud says.
    private async afterMoveReplayed(op: Exclude<RemoteOp, { kind: 'trash' }>, parentUid: string, placedAs: string): Promise<void> {
        const wanted = path.posix.basename(op.toPath);
        const conflict = await this.inAvailabilityRun(async () => {
            // As it is now: a folder above it may have been renamed here meanwhile
            const fresh = this.journal.get(op.id);
            let renamed: { from: string; to: string } | null = null;
            if (placedAs !== wanted && fresh && fresh.kind !== 'trash' && path.posix.basename(fresh.toPath) === wanted) {
                renamed = { from: fresh.toPath, to: joinRel(parentOf(fresh.toPath), placedAs) };
                try {
                    await this.moveLocalToConflictName(op.nodeUid, renamed.from, renamed.to);
                } catch (error: unknown) {
                    this.logger.warn(`Could not rename ${renamed.from} to ${renamed.to} here as in Proton Drive: ${error}`);
                }
            }
            const rootUid = this.resolveFolderUid('');
            const freshParent = parentOf(fresh && fresh.kind !== 'trash' ? fresh.toPath : op.toPath);
            const cloudParent = parentUid === rootUid ? '' : (this.cloudPathInPending(parentUid, freshParent) ?? parentOf(op.toPath));
            this.stateDb.connection.transaction(() => {
                this.journal.setCloudPathAfter(op.id, op.nodeUid, joinRel(cloudParent, placedAs));
                this.journal.complete(op.id);
            })();
            this.givenUpMoves.delete(op.nodeUid);
            return renamed;
        });
        try {
            this.indexFromCloud(await this.sdk.getNode(op.nodeUid));
        } catch (error: unknown) {
            this.logger.warn(`Could not read ${op.toPath} back from Proton Drive for the remote index: ${error}`);
        }
        // Not told of an item deleted here meanwhile (a trash of it follows): that name is only the one it is trashed under
        if (conflict && !this.trashFollows(op)) {
            this.tellUser(
                'conflict',
                'Proton Drive: name already taken',
                conflict.to,
                `${conflict.from} already exists in Proton Drive, so it was renamed to ${path.posix.basename(conflict.to)}`,
            );
        }
    }

    private async moveLocalToConflictName(uid: string, fromRel: string, toRel: string): Promise<void> {
        const record = this.stateDb.getItemByPath(fromRel);
        const hasLocalCopy =
            record?.nodeUid === uid &&
            (await this.existsLocally(fromRel)) &&
            !(await this.existsLocally(toRel)) &&
            !this.stateDb.hasItemsUnder(toRel);
        if (!hasLocalCopy) {
            // Online-only (or not where it was): only what leads to it moves
            this.journal.retarget(fromRel, toRel);
            return;
        }
        this.watcher.suppressPath(fromRel);
        this.watcher.suppressPath(toRel);
        await this.whileRemoving(async (records) => {
            const snapshot = this.snapshotLocalStep([fromRel, toRel], [uid]);
            this.stateDb.connection.transaction(() => {
                this.stateDb.renameItemPath(fromRel, toRel, this.cloudParentOf(toRel));
                this.journal.retarget(fromRel, toRel);
                this.stateDb.setMeta(LOCAL_MOVE_IN_PROGRESS, this.moveIntent(fromRel, toRel, false));
            })();
            this.moveLocalOrUndo(fromRel, toRel, false, snapshot, () => records.dropSubtree(fromRel));
        }, { from: fromRel, to: toRel });
    }

    // The item was deleted or trashed in Proton Drive before its rename or move reached it. A local copy stays and
    // uploads as a new item from where it is now, so nothing is lost; an online-only one has nothing left to move, and
    // the user is told, unless it was deleted here too (a trash of it follows), which is all the user wanted of it.
    private async afterMoveSourceGone(op: Exclude<RemoteOp, { kind: 'trash' }>): Promise<'next'> {
        await this.inAvailabilityRun(async () => {
            const trashFollows = this.trashFollows(op);
            const fresh = this.journal.get(op.id);
            const toPath = fresh && fresh.kind !== 'trash' ? fresh.toPath : op.toPath;
            const record = this.stateDb.getItemByPath(toPath);
            const hasLocalCopy = record?.nodeUid === op.nodeUid && (await this.existsLocally(toPath));
            this.stateDb.connection.transaction(() => {
                if (record?.nodeUid === op.nodeUid) {
                    this.stateDb.removeItemByPath(toPath);
                }
                this.journal.complete(op.id);
                this.indexWrite(() => this.index.removeSubtree(op.nodeUid));
            })();
            this.givenUpMoves.delete(op.nodeUid);
            if (hasLocalCopy) {
                this.stateDb.logActivity({
                    action: 'sync',
                    localRelPath: toPath,
                    details: `${toPath} was deleted from Proton Drive before its rename reached it, so it uploads again as a new item`,
                });
            } else if (!trashFollows) {
                this.tellUser(
                    'sync',
                    'Proton Drive: rename not applied',
                    toPath,
                    `${toPath} could not be renamed or moved in Proton Drive: it was deleted there`,
                );
            }
        });
        return 'next';
    }

    private tellUser(action: 'sync' | 'conflict' | 'error', title: string, relPath: string, notice: string): void {
        this.stateDb.logActivity({ action, localRelPath: relPath, details: notice });
        sendDesktopNotification({
            title,
            body: notice,
            urgency: 'normal',
            enabled: this.stateDb.getSettings().notificationsEnabled,
        });
    }

    get remoteIndex(): RemoteIndex {
        return this.index;
    }

    // The account's Docs and Sheets, for the virtual drive's placeholders (they are not in the remote index)
    get docNodes(): DocNodes {
        return this.docs;
    }

    get availability(): AvailabilityPolicy {
        return this.policy;
    }

    // Pin, free, hide or unhide an item of My files by its path ('' is the whole drive, for pin and free only). The
    // changes run one at a time on availabilityRun, in the order asked; asking again about the same item supersedes
    // what is still waiting or running for it. A pin's download runs after its turn, so other changes and local change
    // handling don't wait for it. Rejects with `Not in Proton Drive: <path>` for a path the remote index doesn't hold.
    // keepPinned (a free only): what is marked Always keep below the item keeps its mark and its files (#296).
    async setAvailability(
        relPath: string,
        action: AvailabilityAction,
        opts: { keepPinned?: boolean } = {},
    ): Promise<AvailabilityResult> {
        if (this.holding()) {
            throw new Error(BUSY_MOVING);
        }
        await this.refuseUntilAccountChecked();
        if (this.holding()) {
            throw new Error(BUSY_MOVING); // again: a move of the files may have begun while it looked
        }
        this.refuseWhileFilesGone();
        return this.tracked(() => this.setAvailabilityNow(relPath, action, opts.keepPinned === true));
    }

    private async setAvailabilityNow(
        relPath: string,
        action: AvailabilityAction,
        keepPinned: boolean,
    ): Promise<AvailabilityResult> {
        if (!AVAILABILITY_ACTIONS.includes(action)) {
            throw new Error(`Unknown availability action: ${action}`);
        }
        if (keepPinned && action !== 'free') {
            throw new Error(`keepPinned goes only with free, not ${action}`);
        }
        if (relPath === '' && (action === 'hide' || action === 'unhide')) {
            throw new Error(`Can't ${action} the whole of Proton Drive: only pin and free apply to it`);
        }
        const asked = this.askAvailability(this.index.getByPath(relPath)?.uid);
        const pinned: { stillAsked: (() => boolean) | null } = { stillAsked: null };
        const result = await this.inAvailabilityRun(async () => {
            const entry = this.index.getByPath(relPath);
            if (!entry || isProvisional(entry.uid)) {
                throw new Error(`Not in Proton Drive: ${relPath}`);
            }
            // The path may lead to another node by now (a move in the cloud); then this ask is about that one
            const ask = asked && asked.uid === entry.uid ? asked.n : this.askAvailability(entry.uid)!.n;
            const current = () => this.availabilityAsks.get(entry.uid) === ask;
            if (!current()) {
                return this.availabilityResult(relPath); // Asked again since: the later ask decides
            }
            this.stopKeeping(relPath); // What is chosen now counts, and a pin downloads it itself
            switch (action) {
                case 'pin':
                    this.stateDb.connection.transaction(() => {
                        if (relPath === '') {
                            this.stateDb.deleteMeta(PIN_ROOT_ON_FIRST_SYNC); // An explicit choice wins over the default
                        }
                        this.policy.setPin(entry.uid, 'pinned', true);
                    })();
                    pinned.stillAsked = current;
                    return this.availabilityResult(relPath);
                case 'free':
                    this.forgetWaitingForRoomWithin(relPath); // What is still kept in it waits again from the next pass on
                    return this.freeUpSpace(relPath, entry.uid, current, keepPinned);
                case 'hide':
                    this.forgetWaitingForRoomWithin(relPath);
                    return this.hide(relPath, entry.uid, current, false);
                case 'unhide':
                    return this.unhide(relPath, entry.uid);
            }
        });
        if (!pinned.stillAsked?.()) {
            return result; // Not a pin, or asked again since (a free, say): no download
        }
        await this.downloadPinned(relPath);
        return this.availabilityResult(relPath);
    }

    // For the app's Free up space (#296): how many items below the top level are marked Always keep, and whether the
    // whole drive is, by its own mark or by the one a fresh install's first sync is still to make. Reads only.
    pinnedSummary(): { items: number; wholeDrive: boolean } {
        const { items, wholeDrive } = this.policy.pinnedSummary();
        return { items, wholeDrive: wholeDrive || this.stateDb.getMeta(PIN_ROOT_ON_FIRST_SYNC) === '1' };
    }

    // What is hidden from this computer, for the app's list with Unhide: each hidden item by its path, sorted, a hide
    // still waiting on uploads as hiding. Reads only.
    hiddenItems(): Array<{ path: string; state: 'hidden' | 'hiding' }> {
        return this.policy
            .hiddenItems()
            .map(({ relPath, hide }) => ({ path: relPath, state: hide === 'pending' ? 'hiding' : 'hidden' }));
    }

    // The availability of an item of My files by its path, for `status <path>`. A path the remote index doesn't hold
    // resolves through its nearest indexed folder only while it exists on this computer (new local items aren't indexed
    // until they are uploaded, ruling R3); otherwise this rejects with `Not in Proton Drive: <path>`.
    // A symbolic link (or anything inside one) isn't synced, whatever Proton Drive has at its name (#540, #590).
    async availabilityOf(relPath: string): Promise<ItemAvailability | 'not synced'> {
        if (relPath !== '') {
            let link: string | null = null;
            try {
                link = this.symlinkIn(relPath);
            } catch {
                // Unsafe path: falls through to Not in Proton Drive below
            }
            if (link !== null) {
                return 'not synced';
            }
        }
        if (!this.index.getByPath(relPath) && !(await this.existsInSyncFolder(relPath))) {
            throw new Error(`Not in Proton Drive: ${relPath}`);
        }
        return this.policy.stateOf(relPath);
    }

    // Like existsLocally, for a path from outside the engine: one that could lead out of the sync folder is not in it.
    private async existsInSyncFolder(relPath: string): Promise<boolean> {
        let fullPath: string;
        try {
            fullPath = this.localPath(relPath);
        } catch {
            return false;
        }
        return lstat(fullPath).then(
            () => true,
            () => false,
        );
    }

    private askAvailability(uid: string | undefined): { uid: string; n: number } | null {
        if (!uid) {
            return null;
        }
        const n = (this.availabilityAsks.get(uid) ?? 0) + 1;
        this.availabilityAsks.set(uid, n);
        return { uid, n };
    }

    private inAvailabilityRun<T>(step: () => Promise<T>): Promise<T> {
        const run = this.availabilityRun.then(step);
        this.availabilityRun = run.then(
            () => {},
            () => {},
        );
        return run;
    }

    private availabilityResult(relPath: string, kept: string[] = [], refused: string | null = null): AvailabilityResult {
        return { state: this.policy.stateOf(relPath), kept, refused };
    }

    // Drops records for a removal of local copies (each just before its file goes). The records are kept aside so
    // that one whose file stayed after all, because it changed at the very last moment, can be put back: without it an
    // edit would read as a conflict on the next sync, kept as a conflict copy beside the cloud version.
    private recordDropper(takenAway: TakenAway) {
        const dropped = new Map<string, SyncedItemRecord>();
        return {
            drop: (relPath: string) => {
                const record = this.stateDb.getItemByPath(relPath);
                if (record) {
                    dropped.set(relPath, record);
                }
                takenAway.paths.add(relPath);
                this.stateDb.removeItemByPath(relPath);
            },
            dropSubtree: (relPath: string) => {
                takenAway.subtrees.add(relPath);
                this.stateDb.removeItemByPath(relPath);
            },
            // Only notes a subtree whose records are gone already
            noteSubtree: (relPath: string) => {
                takenAway.subtrees.add(relPath);
            },
            putBack: async (stayed: string[]) => {
                for (const relPath of stayed) {
                    const record = dropped.get(relPath);
                    if (record && !this.stateDb.getItemByPath(relPath) && (await this.existsLocally(relPath))) {
                        this.stateDb.upsertItem(record);
                    }
                }
            },
        };
    }

    // Drops the records at or below relPath whose local copies are gone: any of them would read as the user deleting
    // that item, and trash it in the cloud.
    private async dropRecordsWithoutFiles(relPath: string): Promise<void> {
        for (const item of this.stateDb.getItemsUnder(relPath)) {
            if (!(await this.existsLocally(item.localRelPath))) {
                this.stateDb.removeItemByPath(item.localRelPath);
            }
        }
    }

    // Brings a just pinned item down now: its folders as plain local folders (online-only in the app) and then the
    // item, or its whole subtree. It is marked as syncing meanwhile, so the full sync leaves it alone. A failure is
    // logged; the pin stands and the next sync tries again.
    private async downloadPinned(relPath: string): Promise<void> {
        const settings = this.stateDb.getSettings();
        if (settings.paused || !this.auth.isLoggedIn()) {
            return; // The next sync brings it down
        }
        if (relPath === '') {
            await this.reconcileNow();
            return;
        }
        // The exact path (names can end in a space), so the full sync skips it and the finally below clears it
        this.syncingFolders.add(relPath);
        this.state = 'syncing';
        try {
            const entry = this.index.getByPath(relPath);
            if (!entry) {
                return;
            }
            const node = await this.sdk.getNode(entry.uid);
            for (let slash = relPath.indexOf('/'); slash !== -1; slash = relPath.indexOf('/', slash + 1)) {
                this.watcher.suppressPath(relPath.slice(0, slash));
            }
            const localFullPath = this.localPath(relPath);
            const symlinkRel = this.symlinkIn(relPath);
            if (symlinkRel !== null) {
                this.noteSkippedSymlink(symlinkRel);
                return;
            }
            await ensureNoSymlinkDir(this.localRoot(), parentOf(relPath));
            const st = await lstat(localFullPath).catch(() => null);
            const localInfo =
                st && (st.isDirectory() || st.isFile())
                    ? { isDirectory: st.isDirectory(), size: st.isDirectory() ? 0 : st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs }
                    : undefined;
            const remoteMap = new Map<string, NodeEntity>([[relPath, node]]);
            const onlineOnly: OnlineOnlyFolder[] = [];
            this.currentAction = `Syncing ${relPath}`;
            await this.withSkippedNamesBatch(async () => {
                await this.observingLocal(async (since) => {
                    await this.reconcileSinglePath(
                        relPath,
                        node,
                        localInfo,
                        this.stateDb.getItemByPath(relPath) ?? undefined,
                        remoteMap,
                        settings,
                        since,
                    );
                    const isLocalFolder = await lstat(localFullPath).then(
                        (s) => s.isDirectory(),
                        () => false,
                    );
                    if (node.type === NodeType.Folder && isLocalFolder) {
                        await this.reconcileDirectoryIncremental(node, relPath, remoteMap, settings, since, onlineOnly);
                    }
                });
                // A pin always reads its own subtree in full
                await this.crawlOnlineOnly(onlineOnly);
            });
        } catch (error: unknown) {
            this.logger.warn(`Could not download ${relPath} now; the next sync tries again: ${error}`);
        } finally {
            this.syncingFolders.delete(relPath);
            if (!this.reconcileRunning && this.syncingFolders.size === 0) {
                this.currentAction = null;
                this.state = this.stateDb.getSettings().paused ? 'paused' : 'idle';
            }
        }
    }

    // Free up space: the item becomes online-only, and its local copies go where they are exactly what Proton Drive
    // holds. Anything else (ignored, not a regular file, new or edited, or changed while this runs) stays, with its
    // record, and the user is told. Without keepPinned the marks below the item go too; with it (#296) they stay, and
    // what they keep is left alone, untouched: a free inside a kept folder still frees there.
    private async freeUpSpace(
        relPath: string,
        uid: string,
        current: () => boolean,
        keepPinned: boolean,
    ): Promise<AvailabilityResult> {
        this.stateDb.connection.transaction(() => {
            if (relPath === '') {
                this.stateDb.deleteMeta(PIN_ROOT_ON_FIRST_SYNC); // An explicit choice wins over the default
            }
            this.policy.setPin(uid, 'unpinned', !keepPinned);
        })();
        const settings = this.stateDb.getSettings();
        const scan = await scanLocalCopies({
            syncDir: this.localRoot(),
            relPath,
            ignorePatterns: settings.ignorePatterns,
            stopAtFirst: false,
            isUnchangedSyncedCopy: (rel, fullPath, st) => this.isUnchangedSyncedCopy(rel, fullPath, st),
        });
        if (!current()) {
            return this.availabilityResult(relPath); // Asked again while it was being looked at: that ask decides
        }
        // With keepPinned, what is still marked Always keep is left out of the removal, so nothing of it is touched, its
        // records included. Leaving it out, rather than adding it to `keep`, matters: `keep` also keeps everything inside
        // a kept folder, and a file freed by hand inside a kept folder is to go. The folders that hold something kept
        // stay, as they aren't empty.
        const entries = keepPinned ? scan.entries.filter((entry) => !this.policy.isPinned(entry.relPath)) : scan.entries;
        const holdingKept = new Set<string>();
        if (entries.length < scan.entries.length) {
            const removing = new Set(entries.map((entry) => entry.relPath));
            for (const { relPath: keptPath } of scan.entries) {
                if (!removing.has(keptPath)) {
                    for (let slash = keptPath.lastIndexOf('/'); slash > 0; slash = keptPath.lastIndexOf('/', slash - 1)) {
                        holdingKept.add(keptPath.slice(0, slash));
                    }
                }
            }
        }
        const removal = await this.whileRemoving(async (records) => {
            const result = await removeScannedEntries({
                syncDir: this.localRoot(),
                entries,
                keep: new Set(scan.localOnly.map((item) => item.relPath)),
                mode: 'keep-changed',
                dropRecord: records.drop,
                shouldContinue: () => current() && !this.policy.isPinned(relPath),
            });
            await records.putBack(result.kept);
            return result;
        });
        this.clearMissingPendingUploadsWithin(relPath);
        // A folder left because it holds something kept isn't what the user is told stayed: only what isn't in Proton
        // Drive yet is
        const kept = removal.kept.filter((p) => !holdingKept.has(p));
        if (entries.length > removal.kept.length) {
            this.stateDb.logActivity({
                action: 'free-up',
                localRelPath: relPath || '/',
                details: 'Freed up space (removed the local copies; kept in Proton Drive)',
            });
        }
        // The kept things themselves, not the folders holding them, and not the engine's own downloads in progress
        const stayed = kept
            .filter((p) => !isEngineTempName(path.posix.basename(p)) && !kept.some((q) => q.startsWith(`${p}/`)))
            .sort();
        if (stayed.length > 0) {
            const message = `${stayed.length} item(s) in ${relPath || 'your Proton Drive folder'} stayed on this computer because they aren't in Proton Drive yet (e.g. ${stayed[0]})`;
            this.stateDb.logActivity({ action: 'sync', localRelPath: relPath || '/', details: message });
            sendDesktopNotification({
                title: 'Proton Drive: some items stayed on this computer',
                body: message,
                urgency: 'normal',
                enabled: settings.notificationsEnabled,
            });
        }
        return this.availabilityResult(relPath, kept);
    }

    // Hide: refused while the item holds something that can never be uploaded (ignored, or not a regular file); waits
    // as 'hiding' while it holds new or edited files, which keep uploading; otherwise it is flagged hidden and its local
    // copies go, all or nothing. `rerun` is a pending hide being tried again after a sync.
    private async hide(
        relPath: string,
        uid: string,
        current: () => boolean,
        rerun: boolean,
    ): Promise<AvailabilityResult> {
        if (this.policy.hiddenBy(relPath)?.hide === 'hidden') {
            return this.availabilityResult(relPath); // Already hidden, by itself or by a folder above
        }
        const settings = this.stateDb.getSettings();
        const scan = await scanLocalCopies({
            syncDir: this.localRoot(),
            relPath,
            ignorePatterns: settings.ignorePatterns,
            stopAtFirst: false,
            isUnchangedSyncedCopy: (rel, fullPath, st) => this.isUnchangedSyncedCopy(rel, fullPath, st),
        });
        // Looked at again, as the scan took a while: asked again (an unhide, say), moved, or no longer waiting to be
        // hidden means it stops here, having changed nothing
        if (
            !current() ||
            this.index.getByUid(uid)?.relPath !== relPath ||
            (rerun && !this.hasOwnHide(relPath, 'pending'))
        ) {
            return this.availabilityResult(relPath);
        }
        const blocker = scan.localOnly.find((item) => item.reason !== 'not-in-cloud');
        if (blocker) {
            const refused = `Can't hide ${relPath}: ${blocker.relPath} exists only on this computer`;
            if (this.hasOwnHide(relPath)) {
                this.policy.setHide(uid, null); // A hide that was waiting can no longer happen
            }
            this.stateDb.logActivity({ action: 'error', localRelPath: relPath, details: refused });
            if (rerun) {
                sendDesktopNotification({
                    title: 'Proton Drive: folder not hidden',
                    body: refused,
                    urgency: 'normal',
                    enabled: settings.notificationsEnabled,
                });
            }
            return this.availabilityResult(relPath, [], refused);
        }
        if (scan.localOnly.length > 0) {
            this.policy.setHide(uid, 'pending'); // Waits for the uploads; the sync after them finishes it
            return this.availabilityResult(relPath);
        }
        this.policy.setHide(uid, 'hidden');
        const removal = await this.whileRemoving(async (records) => {
            const result = await removeScannedEntries({
                syncDir: this.localRoot(),
                entries: scan.entries,
                keep: new Set(),
                mode: 'all-or-nothing',
                dropRecord: records.drop,
                shouldContinue: () =>
                    current() && this.index.getByUid(uid)?.relPath === relPath && this.hasOwnHide(relPath, 'hidden'),
            });
            await records.putBack(result.kept);
            return result;
        });
        if (!removal.complete) {
            // Something changed, or it was called off: what is left waits as hiding, and is looked at again later
            if (this.hasOwnHide(relPath, 'hidden')) {
                this.policy.setHide(uid, 'pending');
            }
            return this.availabilityResult(relPath);
        }
        // Its local copy is gone, so no record under it may be left (say, for a file deleted while it was hiding)
        this.clearPendingUploadsWithin(relPath);
        await this.dropRecordsWithoutFiles(relPath);
        // Emit again after local removal completes so listeners (e.g. VFS) observe the finished hide even if removal took >250ms (#408)
        this.stateEvents.touchSubtree(relPath);
        this.stateDb.logActivity({
            action: 'hide',
            localRelPath: relPath,
            details: 'Hidden from this computer (removed the local copy; kept in Proton Drive)',
        });
        return this.availabilityResult(relPath);
    }

    // Whether the item itself (not a folder above it) carries a hide flag, of the given kind if one is given.
    private hasOwnHide(relPath: string, hide?: 'pending' | 'hidden'): boolean {
        const hidden = this.policy.hiddenBy(relPath);
        return hidden !== null && hidden.relPath === relPath && (hide === undefined || hidden.hide === hide);
    }

    // Unhide: the item comes back online-only. Records whose local copies are gone are dropped first: once the flag is
    // cleared they would read as the user deleting those files, and trash them in the cloud. Nothing listed it while it
    // was hidden, so its part of the remote index is read again.
    private async unhide(relPath: string, uid: string): Promise<AvailabilityResult> {
        if (!this.hasOwnHide(relPath)) {
            return this.availabilityResult(relPath); // Not hidden, or hidden by a folder above, which is what to unhide
        }
        await this.dropRecordsWithoutFiles(relPath);
        this.stateDb.connection.transaction(() => {
            this.policy.setHide(uid, null);
            if (this.policy.isPinned(relPath)) {
                this.policy.setPin(uid, 'unpinned', true); // Online-only, even inside a pinned folder
            }
        })();
        try {
            await this.indexRemoteSubtree(await this.sdk.getNode(uid), relPath);
        } catch (error: unknown) {
            this.logger.warn(`Could not read ${relPath} again for the remote index: ${error}`);
        }
        // Emit after re-indexing completes so VFS sees the unhidden entry even if getNode/index took >250ms (#408)
        this.stateEvents.touchSubtree(relPath);
        return this.availabilityResult(relPath);
    }

    // Tries again every hide that was waiting for uploads, once a sync has run.
    private async completePendingHides(): Promise<void> {
        // Counted now, before waiting for a turn: a request about one of them made meanwhile (an unhide) supersedes it
        const askedBefore = new Map<string, number | undefined>();
        for (const relPath of this.policy.pendingHides()) {
            const uid = this.index.getByPath(relPath)?.uid;
            if (uid) {
                askedBefore.set(uid, this.availabilityAsks.get(uid));
            }
        }
        if (askedBefore.size === 0) {
            return;
        }
        await this.inAvailabilityRun(async () => {
            for (const relPath of this.policy.pendingHides()) {
                const uid = this.index.getByPath(relPath)?.uid;
                if (!uid || !askedBefore.has(uid) || this.stateDb.getSettings().paused) {
                    continue; // Pending only since this was asked for: tried after the next sync
                }
                const ask = askedBefore.get(uid);
                try {
                    await this.hide(relPath, uid, () => this.availabilityAsks.get(uid) === ask, true);
                } catch (error: unknown) {
                    this.logger.warn(`Could not finish hiding ${relPath}; trying again after the next sync: ${error}`);
                }
            }
        });
    }

    // The cloud folder synced with: My files' root, or a backed-up folder's (see BackupRoot), which `afresh` asks Proton
    // Drive for again, as it can be gone since: then BackupRootGone is thrown, and the folder holds until it is back.
    private async getRootFolder(opts: { afresh?: boolean } = {}): Promise<NodeEntity> {
        const { backup } = this.options;
        if (this.rootNode && !(backup && opts.afresh)) {
            return this.rootNode;
        }
        const generation = this.accountGeneration;
        let root: NodeEntity;
        if (backup) {
            try {
                root = await backup.cloudRoot();
            } catch (error: unknown) {
                if (error instanceof BackupRootGone && generation === this.accountGeneration) {
                    const before = this.cloudRootGone;
                    this.rootNode = null;
                    this.cloudRootGone = error.message;
                    this.holdBackup(error.message, before !== error.message);
                }
                throw error;
            }
            if (this.cloudRootGone !== null && generation === this.accountGeneration) {
                this.endBackupHold(this.cloudRootGone);
                this.cloudRootGone = null;
            }
        } else {
            root = await this.sdk.getMyFilesRootFolder();
        }
        if (generation === this.accountGeneration) {
            this.rootNode = root; // Not when stopped or started again meanwhile: it may be another account's (#35)
        }
        return root;
    }

    // The cloud folder that relPath goes into, made (with any missing above it) where Proton Drive doesn't have it. Each
    // one made or found by name for a folder of this computer is recorded (see recordFolderMadeFor): unrecorded, it
    // would be renamed or deleted here without its node.
    private async ensureParentFolderNode(
        relPath: string,
        remoteMap: Map<string, NodeEntity>,
        since: number,
    ): Promise<NodeEntity> {
        const dirRel = path.posix.dirname(relPath);
        const root = await this.getRootFolder();
        if (!dirRel || dirRel === '.') {
            return root;
        }

        const cached = remoteMap.get(dirRel);
        if (cached) {
            return cached;
        }

        const dbItem = this.stateDb.getItemByPath(dirRel);
        if (dbItem && dbItem.type === 'folder') {
            const existing = await this.sdk.getNode(dbItem.nodeUid).catch(() => null);
            if (existing) {
                remoteMap.set(dirRel, existing);
                return existing;
            }
        }

        // Down from the root, each folder: as the listing had it, as its record names it, or made by name. A recorded
        // folder whose node is gone from Proton Drive (deleted for good elsewhere, not yet removed here) is never made
        // again by name, at any depth, or the folder the other device deleted would come back: refused, and what was to
        // go in it stays here unrecorded, which that folder's removal keeps (#161). One of that name made since in the
        // cloud stands in for it, so a stale record never holds anything up for good
        const segments = dirRel.split('/').filter(Boolean);
        let currentParent = root;
        let currentRel = '';

        for (const seg of segments) {
            currentRel = currentRel ? `${currentRel}/${seg}` : seg;
            const foundInMap = remoteMap.get(currentRel);
            if (foundInMap) {
                currentParent = foundInMap;
                continue;
            }
            const recorded = this.stateDb.getItemByPath(currentRel);
            if (recorded?.type === 'folder') {
                const node = await this.sdk.getNode(recorded.nodeUid).then(
                    (found) => found,
                    (error: unknown) => {
                        if (error instanceof ValidationError) return null;
                        throw error;
                    },
                );
                if (node && !node.trashTime) {
                    remoteMap.set(currentRel, node);
                    currentParent = node;
                    continue;
                }
                if (!node) {
                    const parentUid = currentParent.uid;
                    const madeSince = (await listFolderChildren(this.sdk, currentParent)).find(
                        (child) => child.type === NodeType.Folder && syncableName(child) === seg && child.parentUid === parentUid,
                    );
                    if (!madeSince) {
                        throw new Error(`${currentRel} is gone from Proton Drive: nothing is put there`);
                    }
                    remoteMap.set(currentRel, madeSince);
                    currentParent = madeSince;
                    continue;
                }
                // In the Proton Drive trash: as it is (the callers that put things in it check that, #160)
                remoteMap.set(currentRel, node);
                currentParent = node;
                continue;
            }
            const { node: ensured, created } = await createRemoteFolder(this.sdk, currentParent, seg, currentRel);
            remoteMap.set(currentRel, ensured);
            this.recordFolderMadeFor(currentRel, ensured, created, since);
            currentParent = ensured;
        }

        return currentParent;
    }

    private indexEntries(children: NodeEntity[], parentRelPath: string) {
        return children.flatMap((child) => {
            const entry = entryFromNode(child, parentRelPath);
            return entry ? [entry] : [];
        });
    }

    // The index is a cache: a listing is written only for a folder the index still holds at that path (so no orphan rows),
    // and a failed write is logged without aborting the sync.
    // A child whose name can't be one on this computer is left out, as entryFromNode and docRecordOf leave it out, and said
    // once (#536).
    private recordListing(folder: NodeEntity, relPath: string, children: NodeEntity[]): boolean {
        try {
            if (relPath !== '' && this.index.getByUid(folder.uid)?.relPath !== relPath) {
                return false;
            }
            let docFolders: string[] = [];
            this.indexWrite(() => {
                this.index.replaceChildren(folder.uid, relPath, this.indexEntries(children, relPath));
                // Docs and Sheets are not synced files, so the index leaves them out; they are recorded beside it, keyed by uid
                // (a document listed under a new folder leaves its old one), for the virtual drive's placeholders.
                docFolders = this.docs.replaceChildren(
                    folder.uid,
                    children.flatMap((child) => {
                        const rec = docRecordOf(child, folder.uid);
                        return rec ? [rec] : [];
                    }),
                );
                // And what has a name that can't be one here, which a delete through the drive keeps (#545)
                this.unsafeNamed.replaceChildren(
                    folder.uid,
                    children.filter((child) => syncableName(child) === null).map((child) => child.uid),
                );
            });
            const batch = this.passSkippedNames === null ? new SkippedNamesBatch() : undefined;
            for (const child of children) {
                this.skipsName(child, relPath, batch);
            }
            if (batch && batch.count > 0) {
                this.emitSkippedNamesSummary(batch);
            }
            for (const child of children) {
                this.givenUpMoves.delete(child.uid);
            }
            // A change among the documents shows in an open file manager window like any other (#408)
            this.touchDocFolders(docFolders, new Map([[folder.uid, relPath]]));
            return true;
        } catch (error: unknown) {
            this.logger.warn(`Failed to update the remote index for ${relPath || '/'}: ${error}`);
            return false;
        }
    }

    // Lists and records a remote folder's subtree in the index without touching disk or sync state. Returns whether the
    // whole subtree was recorded: false when paused, when the folder is not indexed at relPath, or when a listing failed
    // (that is logged, and the rest is still crawled). Nothing is listed below a hidden folder. The index leaves out
    // Proton Docs and Sheets, and nodes whose name can't be one on this computer (with what is in them, #536), so the
    // folders whose listing holds one are added to `unsupportedIn` when given.
    // With replayFirst (the sync pass's crawl of online-only folders), the drive changes asked for during the pass are sent
    // before each folder is listed: between two listings, never while one is on its way, so no listing asked for before a
    // change is sent is recorded after it (#235). As one may have renamed, moved or deleted the folder, it is then taken
    // where the index has it now, by its uid, and skipped if the index no longer has it. Its listing is looked up that way
    // again once it is in: a rename or move through the drive meanwhile changed only where this computer has the folder
    // (none reached Proton Drive while the listing was out), so the listing is still the folder's own, recorded at its
    // new path; one deleted or hidden meanwhile is not recorded.
    private async indexRemoteSubtree(
        node: NodeEntity,
        relPath: string,
        opts: { unsupportedIn?: Set<string>; replayFirst?: boolean } = {},
    ): Promise<boolean> {
        return this.withSkippedNamesBatch(async () => {
            const { unsupportedIn, replayFirst = false } = opts;
            if (replayFirst) {
                await this.replayAskedDuringPass();
                relPath = this.index.getByUid(node.uid)?.relPath ?? relPath;
            }
            if (this.stateDb.getSettings().paused || this.index.getByUid(node.uid)?.relPath !== relPath) {
                return false;
            }
            if (this.policy.hiddenBy(relPath)?.hide === 'hidden') {
                return true;
            }
            let children: NodeEntity[];
            try {
                children = await listFolderChildren(this.sdk, node);
            } catch (error: unknown) {
                this.logger.warn(`Could not list ${relPath} for the remote index: ${error}`);
                return false;
            }
            if (replayFirst) {
                const now = this.index.getByUid(node.uid)?.relPath;
                if (now === undefined) {
                    return false;
                }
                if (this.policy.hiddenBy(now)?.hide === 'hidden') {
                    return true;
                }
                relPath = now;
            }
            if (!this.recordListing(node, relPath, children)) {
                return false;
            }
            // A child whose name can't be one on this computer (#536) is left out like a Doc: what holds one is never all here
            if (unsupportedIn && children.some((child) => entryFromNode(child, relPath) === null)) {
                unsupportedIn.add(relPath);
            }
            let complete = true;
            for (const child of children) {
                const name = syncableName(child);
                if (child.type === NodeType.Folder && name !== null) {
                    complete = (await this.indexRemoteSubtree(child, childRel(relPath, name), opts)) && complete;
                }
            }
            return complete;
        });
    }

    // Syncs a folder that is on this computer and, depth first, its subfolders that are too. Remote folders that aren't
    // here are added to `onlineOnly`, for the caller to crawl (or not) once the whole local pass is done.
    // With fetchAhead (a sync pass's walk, not a pin's own sync), the listings of the next subfolders are fetched ahead
    // of it (see LISTINGS_AHEAD); `fetched` is this folder's, fetched so by the folder above.
    private async reconcileDirectoryIncremental(
        folderNode: NodeEntity,
        prefix: string,
        remoteMap: Map<string, NodeEntity>,
        _initialSettings: SyncSettings,
        since: number,
        onlineOnly: OnlineOnlyFolder[],
        failed: SyncFailure[] = [],
        walk: { fetchAhead: boolean; fetched?: ListingAhead } = { fetchAhead: false },
    ): Promise<void> {
        const liveSettings = this.stateDb.getSettings();
        if (liveSettings.paused || this.cloudRootGone !== null || this.folderReplaced()) {
            return; // Gone since the pass began: nothing is looked for or made in what is there now (#714)
        }
        if (
            prefix &&
            (matchesIgnorePatterns(prefix, liveSettings.ignorePatterns) || this.policy.hiddenBy(prefix)?.hide === 'hidden')
        ) {
            return;
        }

        const localDirFullPath = this.localPath(prefix);
        const symlinkPrefix = this.symlinkIn(prefix);
        if (symlinkPrefix !== null) {
            this.noteSkippedSymlink(symlinkPrefix);
            return;
        }
        this.watcher.suppressPath(prefix || '.');
        await ensureNoSymlinkDir(this.localRoot(), prefix);

        this.currentAction = `Listing /my-files/${prefix || ''}`;
        let remoteChildren: NodeEntity[] | null = null;
        if (walk.fetched?.started) {
            const children = await walk.fetched.children;
            remoteChildren = this.freshListingAhead(walk.fetched, folderNode, children);
        } else if (walk.fetched) {
            walk.fetched.cancelled = true; // Still waiting for its turn: listed here at once instead
        }
        // Listed here unless one fetched ahead is fresh: nothing comes in between that look and the record below
        remoteChildren ??= await listFolderChildren(this.sdk, folderNode);
        // Record the whole listing (ignored children too) before any child is reconciled
        const recorded = this.recordListing(folderNode, prefix, remoteChildren);
        const fallbackBatch = !recorded && this.passSkippedNames === null ? new SkippedNamesBatch() : undefined;
        const freshSettings = this.stateDb.getSettings();
        const remoteChildByName = new Map<string, NodeEntity>();
        for (const child of remoteChildren) {
            // Never synced, nor anything in it: its name would lead elsewhere than an item of this folder (#536). Like
            // anything else Proton Drive has that isn't here, it never reads as gone from here either
            if (recorded ? syncableName(child) === null : this.skipsName(child, prefix, fallbackBatch)) {
                continue;
            }
            const name = getName(child);
            const relPath = prefix ? `${prefix}/${name}` : name;
            if (!matchesIgnorePatterns(relPath, freshSettings.ignorePatterns)) {
                remoteChildByName.set(name, child);
                remoteMap.set(relPath, child);
            }
        }
        if (fallbackBatch && fallbackBatch.count > 0) {
            this.emitSkippedNamesSummary(fallbackBatch);
        }

        const localEntries = await readdir(localDirFullPath, { withFileTypes: true }).catch(() => []);

        const localChildByName = new Map<string, { isDirectory: boolean; size: number; mtimeMs: number; ctimeMs: number }>();
        for (const entry of localEntries) {
            const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
            if (matchesIgnorePatterns(relPath, freshSettings.ignorePatterns)) {
                continue;
            }
            const fullPath = localPathIn(localDirFullPath, entry.name);
            const st = await lstat(fullPath).catch(() => null);
            if (st?.isSymbolicLink()) {
                this.clearPendingUpload(relPath);
                this.noteSkippedSymlink(relPath);
                continue;
            }
            if (st && (st.isDirectory() || st.isFile())) {
                localChildByName.set(entry.name, {
                    isDirectory: st.isDirectory(),
                    size: st.isDirectory() ? 0 : st.size,
                    mtimeMs: st.mtimeMs,
                    ctimeMs: st.ctimeMs,
                });
            }
        }

        // Direct children previously tracked in DB under this prefix (only those: reading every record for each folder
        // made a pass over many folders slower with every record)
        const dbChildByName = new Map<string, SyncedItemRecord>();
        for (const item of this.stateDb.getChildItems(prefix)) {
            if (relPathProblem(item.localRelPath) !== null) {
                continue; // Never acted on (#536): dropped at the start of the pass
            }
            if (!matchesIgnorePatterns(item.localRelPath, freshSettings.ignorePatterns)) {
                dbChildByName.set(path.posix.basename(item.localRelPath), item);
            }
        }

        const childNames = Array.from(
            new Set([...remoteChildByName.keys(), ...localChildByName.keys(), ...dbChildByName.keys()]),
        ).sort((a, b) => a.localeCompare(b));

        // Prune any stale pending upload entries under this folder whose local entry is gone, and mark local-only or
        // modified local entries as pending upload so folders show syncing immediately during a pass (#53)
        const dirPrefix = prefix ? `${prefix}/` : '';
        for (const pending of [...this.pendingUploads]) {
            if (pending !== prefix && pending.startsWith(dirPrefix)) {
                const seg = pending.slice(dirPrefix.length).split('/')[0]!;
                if (
                    !localChildByName.has(seg) &&
                    (matchesIgnorePatterns(pending, freshSettings.ignorePatterns) || !this.localItemExists(pending))
                ) {
                    this.clearPendingUpload(pending);
                }
            }
        }
        for (const [name, localChild] of localChildByName) {
            const relPath = prefix ? `${prefix}/${name}` : name;
            if (this.policy.hiddenBy(relPath)?.hide === 'hidden') {
                continue;
            }
            if (!localChild.isDirectory && this.stateDb.getCutShort(relPath)) {
                this.clearPendingUpload(relPath);
                continue;
            }
            const remoteChild = remoteChildByName.get(name);
            const dbRecord = dbChildByName.get(name);
            if (
                (!remoteChild && !dbRecord) ||
                (!localChild.isDirectory &&
                    remoteChild &&
                    (!dbRecord ||
                        dbRecord.syncStatus !== 'synced' ||
                        changedSinceRecord(localChild, dbRecord) ||
                        !notWrittenSince(localChild, dbRecord)))
            ) {
                this.markPendingUpload(relPath);
            }
        }

        // marked: its record says it failed, in an earlier pass or before a restart
        const subFoldersToRecurse: Array<{ node: NodeEntity; relPath: string; newlyCreated: boolean; marked: boolean }> = [];
        // New files being downloaded alongside each other, all done before what comes after them in this folder, and
        // before the pass is over, however it ends: none is left running after it. Each one's failure is recorded on its
        // own; the first that would end the pass (offline, a 5xx, a rate limit: see itemFailed) is kept here, no other
        // starts after it, and it ends the pass once those going are done.
        const newDownloads: Promise<void>[] = [];
        let temporaryError: { error: unknown } | null = null;
        const newDownloadsDone = async (): Promise<void> => {
            await Promise.allSettled(newDownloads.splice(0));
            if (temporaryError) {
                throw temporaryError.error;
            }
        };

        try {
            for (const name of childNames) {
                const stepSettings = this.stateDb.getSettings();
                if (stepSettings.paused || temporaryError || this.cloudRootGone !== null || this.folderReplaced()) {
                    await newDownloadsDone(); // Those already going finish; a temporary error of one ends the pass
                    return;
                }
                const relPath = prefix ? `${prefix}/${name}` : name;
                if (matchesIgnorePatterns(relPath, stepSettings.ignorePatterns)) {
                    continue;
                }
                if (this.policy.hiddenBy(relPath)?.hide === 'hidden') {
                    continue; // Skipped entirely: not downloaded, uploaded or trashed, and its listing is not fetched
                }
                if (this.syncingFolders.has(relPath)) {
                    // Being synced on its own right now (just pinned); avoid concurrent duplicate work
                    continue;
                }
                if (this.awaitsRemoteOp(relPath, remoteChildByName.get(name)?.uid)) {
                    continue; // Nor what is in it: a rename, move or delete through the drive is on its way to Proton Drive
                }

                const listedChild = remoteChildByName.get(name);
                if (listedChild && this.recentOwnChanges.trashedRecently(listedChild.uid)) {
                    // Put in the Proton Drive trash from here minutes ago, still listed: a late answer, nothing of it (nor
                    // in it) is brought back, nor what is here now taken for it (#567); a later pass decides
                    continue;
                }
                const backingOff = this.failingItems.get(relPath);
                if (backingOff && Date.now() < backingOff.retryAt) {
                    failed.push({ relPath, message: backingOff.message }); // Still failing, as far as this pass knows
                    continue;
                }

                this.currentAction = `Syncing ${relPath}`;
                const remoteChild = remoteChildByName.get(name);
                const localChild = localChildByName.get(name);
                const dbRecord = dbChildByName.get(name);

                // A new file: in Proton Drive, and nothing of it here, neither a copy nor a record. Its download decides
                // nothing about anything else (it only ever adds a file where there was none), so several go at once.
                // Anything else (an edit on either side, a move, a delete, a collision, a folder) waits until everything
                // before it in this folder is done, new files included: it is reached as it was when all went one by one.
                // The pass goes on once this one has its turn, not before: only one at a time waits for a slot, so a pause, a
                // hold for a move or a pin's own downloads wait for those going, not for the whole folder. Paused, held or
                // ended while it waited, it doesn't start: the next pass downloads it.
                if (remoteChild && remoteChild.type !== NodeType.Folder && !localChild && !dbRecord) {
                    let turn!: () => void;
                    const started = new Promise<void>((resolve) => (turn = resolve));
                    newDownloads.push(
                        this.newDownloadSlots.run(async () => {
                            turn();
                            try {
                                if (temporaryError || this.holding() || this.cloudRootGone !== null || this.stateDb.getSettings().paused) {
                                    return;
                                }
                                await this.reconcileSinglePath(relPath, remoteChild, localChild, dbRecord, remoteMap, stepSettings, since);
                                this.forgetFailure(relPath);
                            } catch (error: unknown) {
                                try {
                                    this.itemFailed(relPath, error, failed);
                                } catch (ending: unknown) {
                                    temporaryError ??= { error: ending }; // Kept before its slot is handed on: no other starts
                                }
                            }
                        }),
                    );
                    await started;
                    continue;
                }

                await newDownloadsDone();
                try {
                    await this.reconcileSinglePath(relPath, remoteChild, localChild, dbRecord, remoteMap, stepSettings, since);
                } catch (error: unknown) {
                    if (localChild && saysGone(error) && this.goneFromHere(relPath)) {
                        // Moved or deleted here since this pass listed it: no failure (#768), and no proof of a delete
                        // either. The next pass finds it missing, and decides as it does for anything missing
                        this.clearPendingUpload(relPath);
                        continue;
                    }
                    this.itemFailed(relPath, error, failed);
                    continue; // Nor what is in it, this pass
                }

                const resolvedFolderNode = remoteMap.get(relPath) ?? remoteChild;
                const localStillExists = await lstat(this.localPath(relPath))
                    .then((s) => s.isDirectory())
                    .catch(() => false);
                if (resolvedFolderNode && resolvedFolderNode.type === NodeType.Folder && localStillExists) {
                    const newlyCreated = !remoteChild;
                    if (newlyCreated) {
                        // Keep newly created folders marked syncing until their subtree has been scanned and uploaded (#53)
                        this.markPendingUpload(relPath);
                    }
                    const marked = dbRecord?.type === 'folder' && dbRecord.syncStatus === 'error';
                    subFoldersToRecurse.push({ node: resolvedFolderNode, relPath, newlyCreated, marked }); // Its failure is forgotten once listed
                    continue;
                }
                this.forgetFailure(relPath);
                if (resolvedFolderNode && resolvedFolderNode.type === NodeType.Folder) {
                    onlineOnly.push({ node: resolvedFolderNode, relPath });
                }
            }
        } finally {
            // Whatever ends the loop, a check that throws included: none is left running after the pass, and none's own
            // failure takes the place of what ended it
            await Promise.allSettled(newDownloads.splice(0));
        }

        await newDownloadsDone();

        // The listings of the next LISTINGS_AHEAD subfolders are fetched while the pass is in the one before them (by
        // position in subFoldersToRecurse), and those not used yet are held to that many: none is left running once this
        // folder is done, however that ends, as the folder above waits for none
        const ahead = new Map<number, ListingAhead>();
        const onTheirWay = new Set<Promise<unknown>>();
        let aheadUpTo = 0; // Those before it were fetched ahead, or the pass got to them first
        try {
            for (const [i, sub] of subFoldersToRecurse.entries()) {
                const fetched = ahead.get(i);
                ahead.delete(i);
                try {
                    const nextSettings = this.stateDb.getSettings();
                    if (nextSettings.paused) {
                        return;
                    }
                    if (
                        matchesIgnorePatterns(sub.relPath, nextSettings.ignorePatterns) ||
                        this.policy.hiddenBy(sub.relPath)?.hide === 'hidden'
                    ) {
                        if (sub.newlyCreated) {
                            this.clearPendingUpload(sub.relPath);
                        }
                        continue;
                    }
                    if (walk.fetchAhead) {
                        for (aheadUpTo = Math.max(aheadUpTo, i + 1); aheadUpTo <= i + this.listingsAhead; aheadUpTo += 1) {
                            const next = subFoldersToRecurse[aheadUpTo];
                            if (!next) {
                                break;
                            }
                            const listing = this.fetchListingAhead(next.node, next.relPath);
                            ahead.set(aheadUpTo, listing);
                            onTheirWay.add(listing.children);
                            void listing.children.then(() => onTheirWay.delete(listing.children));
                        }
                    }
                    try {
                        await this.reconcileDirectoryIncremental(
                            sub.node,
                            sub.relPath,
                            remoteMap,
                            nextSettings,
                            since,
                            onlineOnly,
                            failed,
                            { fetchAhead: walk.fetchAhead, fetched },
                        );
                    } catch (error: unknown) {
                        this.itemFailed(sub.relPath, error, failed); // Its listing, say: nothing in it is looked at this pass
                        continue;
                    } finally {
                        if (sub.newlyCreated && !this.stateDb.getSettings().paused) {
                            this.clearPendingUpload(sub.relPath);
                        }
                    }
                    this.forgetFailure(sub.relPath);
                    if (sub.marked) {
                        // Nothing else writes the record of a folder that is in both places, so it would stay marked for
                        // good (#805). What is in it has records, and marks, of its own
                        this.stateDb.setItemStatus(sub.relPath, 'synced');
                    }
                } finally {
                    if (fetched) {
                        fetched.cancelled = true; // Not asked for now, if its turn hasn't come yet
                    }
                }
            }
        } finally {
            for (const listing of ahead.values()) {
                listing.cancelled = true;
            }
            await Promise.allSettled(onTheirWay);
        }
    }

    // Asks for the listing of a subfolder a sync pass goes into next, ahead of it (see LISTINGS_AHEAD), once one of the
    // LISTINGS_AHEAD turns is free. Not if, by then, the pass has got there or gone past it, is paused, or has ended, nor
    // if the engine is stopping or held, the folder is now ignored or hidden, or a change of this engine's to Proton Drive
    // is under way: then, as when it fails (a rate limit, say, which may well be over when the pass gets there), there is
    // none, and the pass lists the folder itself.
    private fetchListingAhead(node: NodeEntity, relPath: string): ListingAhead {
        const listing: ListingAhead = {
            node,
            started: false,
            cancelled: false,
            askedAt: { wall: 0, monotonic: 0 },
            changesAt: 0,
            children: Promise.resolve(null),
        };
        listing.children = this.listingAheadSlots.run(async () => {
            try {
                const settings = this.stateDb.getSettings();
                if (
                    listing.cancelled ||
                    this.stopped ||
                    this.holding() ||
                    settings.paused ||
                    matchesIgnorePatterns(relPath, settings.ignorePatterns) ||
                    this.policy.hiddenBy(relPath)?.hide === 'hidden' ||
                    this.ownChangesRunning > 0 // It couldn't be used (see freshListingAhead)
                ) {
                    return null;
                }
                listing.started = true;
                listing.askedAt = this.listingAheadNow();
                listing.changesAt = this.cloudChangesSeen;
                return await listFolderChildren(this.sdk, node);
            } catch (error: unknown) {
                this.logger.debug(`Could not list ${relPath} ahead; listed again when the pass gets there: ${error}`);
                return null;
            }
        });
        return listing;
    }

    // A listing fetched ahead, if it may be used as the folder's listing now: of this very folder, and asked for at most
    // LISTING_AHEAD_MAX_AGE_MS ago, with no change of Proton Drive seen since: no event come in, and no change of this
    // engine's begun or ended (none was under way when it was asked for, so none ran meanwhile). Anything else may have
    // changed in it since: an item moved elsewhere, trashed, or deleted or renamed here and so trashed there, which an old
    // listing would have the pass trash, move back, or bring back here with a record.
    // Its age is the larger of the two clocks' (a sleep of the computer moves only the wall clock, and events from while it
    // slept come in after it wakes), and one the wall clock was set back across is taken as too old.
    private freshListingAhead(listing: ListingAhead, folder: NodeEntity, children: NodeEntity[] | null): NodeEntity[] | null {
        const now = this.listingAheadNow();
        const wallAge = now.wall - listing.askedAt.wall;
        const monotonicAge = now.monotonic - listing.askedAt.monotonic;
        if (
            children === null ||
            listing.node.uid !== folder.uid ||
            listing.changesAt !== this.cloudChangesSeen ||
            wallAge < 0 ||
            Math.max(wallAge, monotonicAge) > LISTING_AHEAD_MAX_AGE_MS
        ) {
            return null;
        }
        return children;
    }

    // An item a sync pass couldn't sync (#18): marked as failed, logged, and left for the next pass to try again, while
    // this one goes on with the rest. Nothing is decided about it, or about what is in it, this pass. A failure of the
    // network or the server (offline, a 5xx, a rate limit) would fail every item alike: it ends the pass, as before. A
    // refusal of this one request (see permanentRefusal and unmappedApiCode) is this item's failure: an outage ends the
    // pass all the same, as the SDK answers with a plain ServerError once its requests keep failing.
    private itemFailed(relPath: string, error: unknown, failed: SyncFailure[]): void {
        if (error instanceof NameTakenError) {
            this.nameIsTaken(error);
            failed.push({ relPath: error.relPath, message: error.message });
            return;
        }
        if (error instanceof FileChangedWhileUploadingError) {
            this.failingItems.delete(relPath);
            return; // Written to as it uploaded: no failure, it waits to settle again (see noteChangedAsUploaded)
        }
        // A connection lost midway may be of this item alone (a big upload that is cut each time, say): it ends no pass, or
        // nothing after the item would ever sync
        const itsOwn = lostConnection(error) && !cantReach(error);
        if (isTransient(error) && !itsOwn && !permanentRefusal(error) && !unmappedApiCode(error)) {
            throw error;
        }
        const message = messageOf(error);
        const failures = (this.failingItems.get(relPath)?.failures ?? 0) + 1;
        const waitMs = Math.min(2 ** (failures - 1) * 60_000, MAX_ITEM_BACKOFF_MS);
        this.failingItems.set(relPath, { message, failures, retryAt: Date.now() + waitMs });
        this.logger.warn(`Could not sync ${relPath}; trying again in ${Math.round(waitMs / 60_000)} min: ${message}`);
        if (this.stateDb.getItemByPath(relPath)) {
            this.stateDb.setItemStatus(relPath, 'error', message);
        }
        this.logFailureOnce(relPath, message, `Could not sync: ${message}; trying again later`);
        failed.push({ relPath, message });
    }

    // An item's failure goes to the activity log once, until its error changes: one that keeps failing pass after
    // pass would otherwise fill the log
    private logFailureOnce(relPath: string, message: string, details: string): void {
        if (this.loggedFailures.get(relPath) === message) {
            return;
        }
        this.loggedFailures.set(relPath, message);
        this.stateDb.logActivity({ action: 'error', localRelPath: relPath, details });
    }

    private forgetFailure(relPath: string): void {
        this.loggedFailures.delete(relPath);
        this.failingItems.delete(relPath);
        if (this.namesTaken.delete(relPath)) {
            this.stateEvents.touchSubtree(relPath);
        }
    }

    // Gone from here: what comes to a path of it later is another matter
    private forgetNamesTakenWithin(relPath: string): void {
        for (const taken of [...this.namesTaken]) {
            if (isWithin(taken, relPath)) {
                this.namesTaken.delete(taken);
                this.stateEvents.touchSubtree(taken);
            }
        }
    }

    private nameIsTaken({ relPath, message }: NameTakenError): void {
        this.clearPendingUploadsWithin(relPath);
        if (!this.namesTaken.has(relPath)) {
            this.namesTaken.add(relPath);
            this.stateEvents.touchSubtree(relPath);
            this.logger.warn(`Could not sync ${relPath}: ${message}`);
        }
        this.logFailureOnce(relPath, message, `Could not sync: ${message}`);
    }

    private nameTakenAbove(relPath: string): boolean {
        for (let above = parentOf(relPath); above !== ''; above = parentOf(above)) {
            if (this.namesTaken.has(above)) {
                return true;
            }
        }
        return false;
    }
}

// An item a sync pass couldn't sync, and why (see itemFailed)
interface SyncFailure {
    relPath: string;
    message: string;
}

// What is missing while held (see stillMissing)
interface MissingItems {
    names: string[];
    items: number;
    whole: boolean;
}

// What the status says while held (see filesMissing)
export interface FilesMissingStatus {
    root: string;
    names: string[];
    items: number;
    message: string;
}

// A fresh listing of a cloud folder for an rmdir (#435): the uid it was asked for, the node and its children in Proton
// Drive, and the journal just before the listing was asked for (the latest pending operation of each node, the ids of
// those pending, and the latest id given)
interface RmdirListing {
    uid: string;
    node: NodeEntity;
    children: NodeEntity[];
    latestOpBefore: Map<string, RemoteOp>;
    opsBefore: number[];
    lastOpBefore: number;
}

// What one removal of local copies took away: paths whose records it dropped, and whole subtrees it moved away (a move
// can't list everything in them: an ignored node_modules can be huge).
interface TakenAway {
    paths: Set<string>;
    subtrees: Set<string>;
    // For a rename or delete through the drive: where the subtree went (null when deleted, or replaced by the user)
    drive?: DriveChange;
}

interface DriveChange {
    from: string;
    to: string | null;
}

// The state database as it was before a local move or replacement (see snapshotLocalStep)
interface LocalStepSnapshot {
    paths: string[];
    records: SyncedItemRecord[];
    cutShort: CutShortFile[];
    ops: unknown[];
    indexRoots: string[];
    index: RemoteIndexEntry[];
}

// A snapshot read back from a move marker (#334): only one of the shape a move wrote is put back
function isLocalStepSnapshot(value: unknown): value is LocalStepSnapshot {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const v = value as Record<string, unknown>;
    return (
        Array.isArray(v.paths) &&
        v.paths.every((p) => typeof p === 'string') &&
        Array.isArray(v.records) &&
        Array.isArray(v.cutShort) &&
        Array.isArray(v.ops) &&
        Array.isArray(v.indexRoots) &&
        Array.isArray(v.index)
    );
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// Whether the promise settled within ms; its timer never outlives it
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise.then(() => true),
            new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), ms))),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

// A path from the virtual drive as a path of My files: no slash at either end, and no empty, '.' or '..' segment, so
// it can't climb out of it.
export type Transfer = 'syncing' | 'error' | 'conflict' | null;
export interface ItemState {
    availability: 'pinned' | 'downloaded' | 'partial' | 'online-only';
    transfer: Transfer;
    // Shared with the user (the drive's Shared with me folder): the file managers offer none of the drive's actions (#648)
    readOnly?: true;
}
export interface FolderStates {
    self: ItemState | null; // null for the root
    children: Record<string, ItemState | null>; // null: no emblem (a local item matching an ignore pattern)
    // At the top: the drive's Shared with me folder, which Files shows with the Public folder's icon (#651)
    sharedFolder?: string;
}

const TRANSFER_RANK: Record<string, number> = { syncing: 1, error: 2, conflict: 3 };

// A conflict shows over an error, and an error over a transfer under way
function worseTransfer(a: Transfer, b: Transfer): Transfer {
    return (b ? TRANSFER_RANK[b] : 0) > (a ? TRANSFER_RANK[a] : 0) ? b : a;
}

function childRel(parentRel: string, name: string): string {
    return parentRel === '' ? name : `${parentRel}/${name}`;
}

function normalizeDrivePath(relPath: string): string {
    const trimmed = relPath.replace(/^\/+|\/+$/g, '');
    if (relPathProblem(trimmed) !== null) {
        throw new Error(`Invalid path: ${relPath}`);
    }
    return trimmed;
}

// A drive path of an item of My files, or null for the top or a path that isn't one (see normalizeDrivePath)
export function drivePathOrNull(relPath: string): string | null {
    try {
        return normalizeDrivePath(relPath) || null;
    } catch {
        return null;
    }
}

function isProvisional(uid: string): boolean {
    return uid.startsWith(PROVISIONAL);
}

// Whether a node's latest pending operation takes it away from where its index entry is: deleted, or moved elsewhere
function takesAway(op: RemoteOp | undefined, entry: RemoteIndexEntry): boolean {
    return op !== undefined && (op.kind === 'trash' || op.toPath !== entry.relPath);
}

// Why the file system step of a local move failed, as a drive operation error where its errno means something to the
// drive (null is something having taken toRel since the look at it)
function driveOpErrorOf(failure: unknown, toRel: string): unknown {
    const code = (failure as NodeJS.ErrnoException | null)?.code;
    if (failure === null || code === 'EEXIST' || code === 'ENOTEMPTY') {
        return new DriveOpError('EEXIST', `Already exists: ${toRel}`, { cause: failure ?? undefined });
    }
    if (code === 'ENOENT') {
        return new DriveOpError('ENOENT', messageOf(failure), { cause: failure });
    }
    return failure;
}

// Whether nothing has written to a file since the content its record holds was read, by its ctime, which the system
// sets on every write (unlike the mtime, which cp -p, touch -r or an encrypted container can put back). Measured from
// when the content was read, not when the record was written, as a write in between (during an upload, say) is one the
// record knows nothing of (#109). The system's ctime may run up to a clock tick behind (CTIME_TICK_MS): a write that
// close to the read counts as one after it. Without a ctime or a read time it can't be told, which counts as written:
// the caller then compares contents (#105).
function notWrittenSince(local: { ctimeMs?: number }, record: SyncedItemRecord): boolean {
    const readAt = record.contentReadAt;
    return local.ctimeMs !== undefined && readAt !== null && readAt !== undefined && local.ctimeMs + CTIME_TICK_MS < readAt;
}
const CTIME_TICK_MS = 20;

// The read time for a file just placed by a download: the ctime its placing gave it, as seen at once after, so that
// what placed it isn't taken for a write after (which would have the watcher upload the download back). Just above it
// (notWrittenSince then holds for a ctime no newer than the one seen, and not for any later one, however close): only
// a write within the same clock tick as that stat, keeping the size and the old mtime, is left unseen. A file written
// between its placing and that stat (#199) gets no read time instead, and is looked at again
function placedReadAt(placedCtimeMs: number, readFrom: number): number {
    return Math.max(readFrom, placedCtimeMs + CTIME_TICK_MS + PLACED_CTIME_EPSILON_MS);
}
// Above the rounding of a ctime in ms at today's dates (about 0.0002 ms), below any later ctime the system gives
const PLACED_CTIME_EPSILON_MS = 0.001;

// Whether a local file differs from its record by size or time (as a pass's fast path tells), or has none: an upload
// is what it would come to
function changedSinceRecord(local: { size: number; mtimeMs: number }, record: SyncedItemRecord | null | undefined): boolean {
    return !record || local.size !== record.size || Math.abs(local.mtimeMs - record.localMtimeMs) >= 10;
}

// What a file still being written was seen as at a look (see stillBeingWritten): its size and times
function seenAs(st: Stats): string {
    return `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
}

// The node an index entry stands for; none for a provisional one
function nodeUidOf(entry: RemoteIndexEntry | null): string | null {
    return entry && !isProvisional(entry.uid) ? entry.uid : null;
}

// The cloud item at a path when the local item there is of the other kind (a file here where Proton Drive has a folder,
// made by another device before the file uploaded, or the reverse), else null. That cloud item, and everything in it, is
// not the local item, whatever a record says: a delete or rename through the drive is of the local one only (#447, #453).
// Only a file or a folder here counts: the drive doesn't show anything else of its backing store (a symlink, say), and
// shows the cloud item at that name instead, which is then what the user acts on.
function otherKindAt(local: Stats | undefined, entry: RemoteIndexEntry | null): RemoteIndexEntry | null {
    const shown = local !== undefined && (local.isFile() || local.isDirectory());
    return shown && entry && local.isDirectory() !== (entry.type === 'folder') ? entry : null;
}

function parentOf(relPath: string): string {
    const slash = relPath.lastIndexOf('/');
    return slash === -1 ? '' : relPath.slice(0, slash);
}

// How many folders down a path is: a folder's path is less deep than anything in it
function depthOf(relPath: string): number {
    return relPath.split('/').length;
}

function joinRel(parentRel: string, name: string): string {
    return parentRel === '' ? name : `${parentRel}/${name}`;
}

function isWithin(relPath: string, dir: string): boolean {
    return relPath === dir || relPath.startsWith(`${dir}/`);
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

// Whether a local file holds what Proton Drive has of it, as far as can be told without reading it (#300): 'same',
// 'differs', or 'hash' when only its content can tell. By its record (what Proton Drive held when the record was made),
// else by its edit baseline (what the drive showed); a file with neither is new, of which Proton Drive has nothing. Any
// doubt is 'differs': the file is then held, which loses nothing.
function asProtonDriveHasIt(st: Stats, record: SyncedItemRecord | null, edit: EditBaseline | null): 'same' | 'differs' | 'hash' {
    if (record) {
        const held = record.remoteSha1 ?? record.localSha1;
        if (record.type !== 'file' || st.size !== record.size || !held) {
            return 'differs';
        }
        const unwritten =
            record.syncStatus === 'synced' &&
            Math.abs(st.mtimeMs - record.localMtimeMs) < 10 &&
            notWrittenSince(st, record) &&
            record.localSha1 === held;
        return unwritten ? 'same' : 'hash';
    }
    if (edit) {
        return st.size !== edit.size || !edit.sha1 ? 'differs' : 'hash';
    }
    return 'differs';
}

// A record for a file only the remote index knows (online-only), as replaced through the drive: its node, and what the
// cloud holds, so the new local content reads as an edit of it
function recordFromIndexEntry(entry: RemoteIndexEntry, relPath: string): Omit<SyncedItemRecord, 'updatedAt'> {
    return {
        localRelPath: relPath,
        nodeUid: entry.uid,
        parentNodeUid: entry.parentUid,
        type: 'file',
        localSha1: null,
        remoteSha1: entry.sha1,
        localMtimeMs: 0,
        remoteMtimeMs: entry.mtimeMs,
        size: entry.size,
        syncStatus: 'synced',
        lastError: null,
    };
}

function isTakenAway(takenAway: TakenAway, relPath: string): boolean {
    if (takenAway.paths.has(relPath)) {
        return true;
    }
    for (const subtree of takenAway.subtrees) {
        if (relPath === subtree || relPath.startsWith(`${subtree}/`)) {
            return true;
        }
    }
    return false;
}

export function formatBytes(bytes: number): string {
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = bytes / 1024;
    let unitIndex = 0;
    while (value >= 1024 && unitIndex < units.length - 1) {
        value /= 1024;
        unitIndex++;
    }
    return `${value.toFixed(1)} ${units[unitIndex]}`;
}
