import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, writeSync } from 'node:fs';
import { copyFile, mkdir, rename as renameFile, rm, truncate, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
    AbortError,
    ConnectionError,
    DecryptionError,
    IntegrityError,
    RateLimitedError,
    RevisionState,
    ServerError,
    ValidationError,
    type Logger,
    type ProtonDriveClient,
} from '@protontech/drive-sdk';

import { formatConflictFileName } from '../sync/conflictResolver';
import { DriveOpError } from '../sync/driveOps';
import { LOCAL_RESERVE_BYTES } from '../sync/syncEngine';
import type { SharedDrive, SharedEntry } from './sharedDrive';
import { linkIntoDownloads, type SharedWithMeService } from './sharedWithMe';

// Editing items shared with Editor or Admin access in the drive's Shared with me folder (#635). An app's writes go to a
// working copy in a folder of its own, never the backing store; once the app closes it, it is uploaded from a queue of
// its own (never the sync's), as a new version of the sharer's file, or as a new file in a shared folder.

// Files apps make beside the files they edit: never uploaded, listed on this computer only
export function isLocalOnlyName(name: string): boolean {
    return (
        name.startsWith('.proton-drive-tmp-') ||
        name.endsWith('.part') ||
        name.endsWith('.crdownload') ||
        /^\.~lock\..*#$/.test(name) || // LibreOffice
        name.startsWith('~$') || // Microsoft Office
        /^\..+\.sw[pxo]$/.test(name) || // vim
        (name.length > 1 && name.endsWith('~')) || // backups
        /^#.+#$/.test(name) || // emacs's auto-saves
        /^\..+\.kate-swp$/.test(name) // Kate's swap files
    );
}

// An edit: an existing item's working copy ('edit'), a new file to upload into its folder ('new'), or a file that stays
// on this computer ('local'). Its working copy is <workDir>/<id>, never named after the item
export interface Edit {
    id: string;
    // Its path in the Shared with me folder
    rel: string;
    kind: 'edit' | 'new' | 'local';
    nodeUid?: string;
    // The folder a new file goes into; none at the top of the folder
    parentUid?: string;
    // The version an edit started from: what the app opened, so a newer one is never replaced
    baseRevision?: string;
    // Every writer has closed it: an edit not closed at a restart was cut short
    closed: boolean;
    attempts: number;
    // Left from an account signed out of, as Downloads couldn't take it then: only ever saved there, never uploaded
    orphaned?: true;
    // A write to it was refused for room: it may be cut short, so it is saved to Downloads, never uploaded
    cutShort?: true;
}

export interface PendingEdit {
    rel: string;
    nodeUid?: string;
    parentUid?: string;
    baseRevision?: string;
}

// Whether an upload's failure lasts (no access, the item gone): then the edit is saved to Downloads, not retried
export function uploadFailureLasts(e: unknown): boolean {
    if (e instanceof ConnectionError || e instanceof RateLimitedError || e instanceof AbortError) return false;
    if (e instanceof ServerError) {
        const status = e.statusCode;
        // A 401 is an expired session: the edit waits for the user to sign in again
        return status !== undefined && status >= 400 && status < 500 && status !== 401 && status !== 408 && status !== 429;
    }
    return e instanceof ValidationError || e instanceof DecryptionError || e instanceof IntegrityError;
}

// A node as Proton has it now, for the conflict check: its folder from the node, and its active version asked of
// Proton itself. The SDK keeps its own copy of nodes, refreshed by events, which follow only the user's own drive:
// a sharer's new version would never show there, and a save would replace it (#635)
export async function currentNode(
    sdk: Pick<ProtonDriveClient, 'getNode' | 'iterateRevisions'>,
    uid: string,
): Promise<{ parentUid?: string; activeRevision?: string } | null> {
    try {
        const node = await sdk.getNode(uid);
        if (node.trashTime) return null;
        let activeRevision: string | undefined;
        for await (const revision of sdk.iterateRevisions(uid)) {
            if (revision.state === RevisionState.Active) activeRevision = revision.uid;
        }
        return { parentUid: node.parentUid, activeRevision };
    } catch (e) {
        if (e instanceof ValidationError) return null; // gone, or no longer shared with this account
        throw e;
    }
}

export interface SharedEditsDeps {
    drive: Pick<SharedDrive, 'item' | 'servedRevision' | 'hydrate' | 'children' | 'noteServed' | 'invalidate'>;
    workDir: string;
    now(): number;
    freeBytes(dir: string): Promise<number>;
    logger: Logger;
    // A file to Proton: a new version of existingNodeUid, else a new file, 'taken' when its name is
    upload(opts: { localPath: string; parentUid: string; name: string; existingNodeUid?: string }): Promise<{ nodeUid: string } | 'taken'>;
    // A node as Proton has it now; null when it is gone, or no longer the owner's to see
    getNode(uid: string): Promise<{ parentUid?: string; activeRevision?: string } | null>;
    renameNode(uid: string, name: string): Promise<void>;
    moveNode(uid: string, parentUid: string): Promise<void>;
    createFolder(parentUid: string, name: string): Promise<{ nodeUid: string }>;
    // Moves a node to its owner's trash in Proton, from which they can restore it (#654)
    trashNode(uid: string): Promise<void>;
    downloadsDir(): Promise<string>;
    notify(title: string, body: string): void;
    // An edit was uploaded (the drive's listings and file managers catch up)
    uploaded?: (rel: string) => void;
    // How long after its last close an edit waits, so a save's several closes upload once
    quietMs?: number;
    // The waits between tries of an upload that failed for now; the last repeats
    retryMs?: number[];
    // How long deletes are gathered into one notice
    noticeMs?: number;
    lasting?: (e: unknown) => boolean;
}

export interface SharedEdits {
    // An existing file's working copy for a writable open, made once: from the version cached (downloaded first) unless
    // the open truncates it. EROFS for anything the owner may only view
    write(rel: string, opts: { truncate: boolean }): Promise<Opened>;
    // A new file's working copy: EEXIST where an item is, EROFS in a folder the owner may only view
    create(rel: string): Promise<Opened>;
    // A writer let go, by its open's token (or the edit's path): the last one queues the edit. `refused` when a write
    // to it was refused for room
    closed(key: string, opts?: { refused?: boolean }): void;
    // An edited file's working copy, for an open that reads; null when it has none
    readPath(rel: string): string | null;
    // A folder's listing with its working copies over Proton's entries
    overlay(folderRel: string, entries: SharedEntry[]): SharedEntry[];
    // The edits to upload (not the local-only ones)
    pending(): PendingEdit[];
    // Every edit, for the queue
    all(): Edit[];
    // Where an edit's working copy is
    fileOf(edit: Edit): string;
    // The store changed outside write and create (the queue)
    save(): void;
    // An edit is done with: its record goes (its file is the caller's)
    forget(edit: Edit): void;
    // Uploads what is due, one at a time
    drain(): Promise<void>;
    // At start: what was cut short goes to Downloads, the rest is queued again
    recover(): Promise<void>;
    // Sign-out or another account: unsent edits go to Downloads, then the working folder is emptied
    rescueAll(): Promise<void>;
    // A rename or move in the folder (both paths in it): a save by rename, an alias, or Proton's rename or move
    rename(from: string, to: string, opts?: { noReplace?: boolean }): Promise<void>;
    // Removes what exists only on this computer, and moves to the sharer's trash an item the owner may change (#654):
    // unlink a file, rmdir (onlyIfEmpty) an empty folder, Move to Trash (trash) either, whole. EROFS at the top and for
    // what the owner may only view, EBUSY while an edit of it waits to upload. Never queued: offline it fails
    remove(rel: string, opts?: { onlyIfEmpty?: boolean; trash?: boolean }): Promise<void>;
    // A new folder in a folder the owner may change
    mkdir(rel: string): Promise<void>;
    // The item an alias shows (a local-only name an app gave it), for an open that reads it; null for no alias
    aliasOf(rel: string): string | null;
}

// The page's items with how many of their edits wait to upload, counted by the share each edit is in: its first name
// in the folder, the item's name there (#635)
export function withPendingEdits(
    page: SharedWithMeService,
    edits: Pick<SharedEdits, 'pending'>,
    topNames: () => Promise<Map<string, string>>,
): SharedWithMeService {
    return {
        ...page,
        async list(signal) {
            const listing = await page.list(signal);
            const pending = edits.pending();
            if (pending.length === 0) return listing;
            const names = await topNames().catch(() => null);
            if (!names) return listing;
            const counts = new Map<string, number>();
            for (const { rel } of pending) {
                const top = rel.split('/')[0]!;
                counts.set(top, (counts.get(top) ?? 0) + 1);
            }
            return {
                ...listing,
                items: listing.items.map((item) => {
                    const n = counts.get(names.get(item.uid) ?? '');
                    return n ? { ...item, pendingEdits: n } : item;
                }),
            };
        },
    };
}

// A working copy for an app's open, and the token its close names it by, whatever its path becomes
export interface Opened {
    path: string;
    token: string;
}

// An upload that can't succeed by trying again, with why, for the notice
class Lasting extends Error {}

const STORE = 'edits.json';

const dirOf = (rel: string) => {
    const at = rel.lastIndexOf('/');
    return at < 0 ? '' : rel.slice(0, at);
};

export function createSharedEdits(deps: SharedEditsDeps): SharedEdits {
    const { workDir } = deps;
    const edits = new Map<string, Edit>(); // by rel
    // Edits of an account signed out of (orphaned), by id: never listed, written or uploaded, only saved to Downloads
    const orphans = new Map<string, Edit>();
    const writers = new Map<string, number>(); // open writers, by edit id: in memory only
    // A token whose edit was folded into another's (a temporary file saved over an edited one): where its close goes
    const foldedInto = new Map<string, string>();
    const making = new Map<string, Promise<Opened>>();
    const quietMs = deps.quietMs ?? 2000;
    const retryMs = deps.retryMs ?? [5_000, 30_000, 120_000, 600_000];
    const lasting = deps.lasting ?? uploadFailureLasts;
    // When each queued edit may go next (real time): its quiet time, or its retry's
    const due = new Map<Edit, number>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let draining = false;
    let inFlight: Edit | null = null;
    // Written to again while it uploaded: it stays, building on what went up
    const changedDuring = new Set<Edit>();
    // Bumped by rescueAll: an upload of the account before it does nothing more
    let epoch = 0;
    // An item renamed to a local-only name in its folder (how emacs and vim move the original out of the way to save):
    // on this computer only, by its alias. Proton's item keeps its name, hidden here until a file is made there
    const aliases = new Map<string, { rel: string; nodeUid: string; baseRevision?: string }>();
    const aliased = (rel: string) => !edits.has(rel) && [...aliases.values()].some((a) => a.rel === rel);
    // What went to the sharers' trash lately, by name and share, for one notice (#654)
    let trashedLately: Array<{ name: string; share: string }> = [];
    let trashNotice: ReturnType<typeof setTimeout> | null = null;

    for (const edit of load()) {
        if (edit.orphaned) orphans.set(edit.id, edit);
        else edits.set(edit.rel, edit);
    }

    function load(): Edit[] {
        try {
            const stored = JSON.parse(readFileSync(path.join(workDir, STORE), 'utf8')) as { edits?: Edit[] };
            return Array.isArray(stored.edits) ? stored.edits : [];
        } catch (e) {
            if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') deps.logger.warn(`Shared with me: the edits store can't be read: ${String(e)}`);
            return [];
        }
    }

    function ensureDir(): void {
        mkdirSync(workDir, { recursive: true, mode: 0o700 });
        chmodSync(workDir, 0o700);
    }

    // Written whole to a temp file, flushed, then renamed into place: a crash leaves the old store or the new one
    function save(): void {
        ensureDir();
        const temp = path.join(workDir, `.${STORE}.${randomBytes(4).toString('hex')}`);
        const fd = openSync(temp, 'w', 0o600);
        try {
            writeSync(fd, JSON.stringify({ edits: [...edits.values(), ...orphans.values()] }));
            fsyncSync(fd);
        } finally {
            closeSync(fd);
        }
        renameSync(temp, path.join(workDir, STORE));
    }

    const fileOf = (edit: Edit) => path.join(workDir, edit.id);

    function opened(edit: Edit): Opened {
        writers.set(edit.id, (writers.get(edit.id) ?? 0) + 1);
        if (edit === inFlight) changedDuring.add(edit);
        if (edit.closed) {
            edit.closed = false;
            save();
        }
        return { path: fileOf(edit), token: edit.id };
    }

    function add(edit: Edit): Opened {
        edits.set(edit.rel, edit);
        save();
        writers.set(edit.id, 1);
        return { path: fileOf(edit), token: edit.id };
    }

    const newId = () => randomBytes(16).toString('hex');

    async function makeWorkingCopy(rel: string, truncateIt: boolean): Promise<Opened> {
        const item = await deps.drive.item(rel, false);
        if (!item || item.entry.type === 'folder') throw new DriveOpError('EISDIR', 'Not a file');
        if (!item.entry.writable) throw new DriveOpError('EROFS', 'Shared with you to view only');
        // What the app opened, before anything below asks Proton again
        const baseRevision = deps.drive.servedRevision(item.node.uid) ?? item.node.activeRevision?.uid;
        if (!baseRevision) throw new DriveOpError('EIO', 'The file has no content in Proton Drive');
        const edit: Edit = { id: newId(), rel, kind: 'edit', nodeUid: item.node.uid, baseRevision, closed: false, attempts: 0 };
        ensureDir();
        const file = fileOf(edit);
        if (truncateIt) {
            await writeFile(file, '', { flag: 'wx', mode: 0o600 });
        } else {
            if ((await deps.freeBytes(workDir)) - item.entry.size < LOCAL_RESERVE_BYTES) {
                throw new DriveOpError('ENOSPC', "Not enough room on this computer's disk");
            }
            const cached = (await deps.drive.hydrate(rel)).path;
            // The download took room of its own: the copy must still leave the reserve (#656)
            if ((await deps.freeBytes(workDir)) - item.entry.size < LOCAL_RESERVE_BYTES) {
                throw new DriveOpError('ENOSPC', "Not enough room on this computer's disk");
            }
            await copyFile(cached, file);
            chmodSync(file, 0o600);
        }
        return add(edit);
    }

    // A folder new files may go into: its node uid, or null at the top of the folder, where only a writable top item
    // makes room for an app's files beside it
    async function writableFolder(folderRel: string): Promise<string | null> {
        if (folderRel === '') {
            if ((await deps.drive.children('')).some((e) => e.writable)) return null;
            throw new DriveOpError('EROFS', 'Shared with you to view only');
        }
        const folder = await deps.drive.item(folderRel, false);
        if (!folder || folder.entry.type !== 'folder') throw new DriveOpError('ENOTDIR', 'Not a folder');
        if (!folder.entry.writable) throw new DriveOpError('EROFS', 'Shared with you to view only');
        return folder.node.uid;
    }

    function forget(edit: Edit): void {
        if (edits.get(edit.rel) === edit) edits.delete(edit.rel);
        orphans.delete(edit.id);
        writers.delete(edit.id);
        due.delete(edit);
        changedDuring.delete(edit);
        save();
    }

    function schedule(): void {
        if (timer) clearTimeout(timer);
        timer = null;
        const times = [...edits.values()].filter(queued).map((e) => due.get(e) ?? 0);
        if (times.length === 0) return;
        timer = setTimeout(() => {
            drain().catch((e: unknown) => deps.logger.error(`Shared with me: the upload queue stopped: ${String(e)}`));
        }, Math.max(0, Math.min(...times) - Date.now()));
        timer.unref?.();
    }

    // An edit held under an alias (its file moved out of the way by an editor saving) waits for the new file
    const queued = (e: Edit) => e.closed && e.kind !== 'local' && !e.orphaned && !e.cutShort && !writers.has(e.id) && !aliases.has(e.rel);

    async function drain(): Promise<void> {
        if (draining) return;
        draining = true;
        try {
            for (;;) {
                const now = Date.now();
                const next = [...edits.values()].find((e) => queued(e) && (due.get(e) ?? 0) <= now);
                if (!next) break;
                try {
                    await uploadOne(next);
                } catch (e) {
                    // Its store couldn't be written (a full disk, say): tried again later, the daemon running on
                    next.attempts++;
                    due.set(next, Date.now() + retryMs[retryMs.length - 1]!);
                    deps.logger.error(`Shared with me: an upload couldn't be recorded: ${e instanceof Error ? e.message : String(e)}`);
                }
            }
        } finally {
            draining = false;
        }
        schedule();
    }

    const nameOf = (edit: Edit) => path.posix.basename(edit.rel);

    // A new file in a folder; a name taken there by then keeps both, ours named as My files' conflict copies are
    async function uploadNew(localPath: string, parentUid: string, name: string, asCopy = false): Promise<{ nodeUid: string; name: string }> {
        for (let n = asCopy ? 0 : -1; n < 100; n++) {
            const tried = n < 0 ? name : formatConflictFileName(name, new Date(), undefined, n);
            const result = await deps.upload({ localPath, parentUid, name: tried });
            if (result !== 'taken') return { nodeUid: result.nodeUid, name: tried };
        }
        throw new Lasting('too many files of that name in the shared folder');
    }

    async function uploadOne(edit: Edit): Promise<void> {
        const born = epoch;
        const file = fileOf(edit);
        const snapshot = `${file}.up`;
        inFlight = edit;
        changedDuring.delete(edit);
        try {
            // What goes up is a copy: the app may write again while it uploads. Made only with room to spare, else
            // tried again later (#656)
            if ((await deps.freeBytes(workDir)) - statSync(file).size < LOCAL_RESERVE_BYTES) {
                throw new Error('not enough room on this computer to upload it yet');
            }
            await copyFile(file, snapshot);
            const name = nameOf(edit);
            let uploadedUid: string;
            let conflict = false;
            if (edit.kind === 'edit') {
                const node = await deps.getNode(edit.nodeUid!);
                if (!node) throw new Lasting('it is no longer in the shared folder, or no longer shared with you');
                if (node.activeRevision !== edit.baseRevision) {
                    // Someone saved a newer version meanwhile: never replaced, ours goes beside it. A file shared on its
                    // own has no folder to go beside it in
                    if (!node.parentUid) throw new Lasting('someone else changed it while you edited it');
                    const copy = await uploadNew(snapshot, node.parentUid, name, true);
                    uploadedUid = copy.nodeUid;
                    conflict = true;
                    deps.notify('Saved as a copy', `${name} was changed by someone else while you edited it, so your version was saved beside it as ${copy.name}.`);
                } else {
                    // A new version needs no folder: a file shared on its own has none
                    const done = await deps.upload({ localPath: snapshot, parentUid: node.parentUid ?? '', name, existingNodeUid: edit.nodeUid });
                    if (done === 'taken') throw new Error('Proton Drive refused the new version');
                    uploadedUid = edit.nodeUid!;
                }
            } else {
                if (!edit.parentUid) throw new Lasting("files can't be added to the top of Shared with me");
                uploadedUid = (await uploadNew(snapshot, edit.parentUid, name)).nodeUid;
            }
            if (born !== epoch) return;
            // The version it made, which the next save builds on: asked again after a blip, so a save never conflicts
            // with its own last one
            let revision: string | undefined;
            for (let tries = 0; tries < 3 && !revision; tries++) {
                if (tries > 0) await new Promise((resolve) => setTimeout(resolve, 500 * tries));
                revision = (await deps.getNode(uploadedUid).catch(() => null))?.activeRevision;
            }
            if (!conflict && revision) deps.drive.noteServed(uploadedUid, revision);
            deps.drive.invalidate();
            deps.uploaded?.(edit.rel);
            if (changedDuring.has(edit) || writers.has(edit.id) || !edit.closed) {
                // Saved again while it uploaded: that goes up next, as a version of what just went up (a conflict
                // keeps its old base, so it never replaces the sharer's version)
                if (!conflict && revision) {
                    edit.kind = 'edit';
                    edit.nodeUid = uploadedUid;
                    edit.baseRevision = revision;
                    delete edit.parentUid;
                }
                edit.attempts = 0;
                due.delete(edit);
                save();
            } else {
                forget(edit);
                await rm(file, { force: true });
            }
        } catch (e) {
            if (born !== epoch) return;
            if (e instanceof Lasting || lasting(e)) {
                await rescue(edit, e instanceof Lasting ? e.message : "you can't change it any more");
                return;
            }
            edit.attempts++;
            save();
            due.set(edit, Date.now() + retryMs[Math.min(edit.attempts, retryMs.length) - 1]!);
            deps.logger.warn(`Shared with me: an upload failed, tried again later: ${e instanceof Error ? e.message : String(e)}`);
        } finally {
            if (inFlight === edit) inFlight = null;
            await rm(snapshot, { force: true }).catch(() => {});
        }
    }

    // An edit that can't be uploaded is saved to Downloads, never lost; one that can't be saved there either is kept
    async function rescue(edit: Edit, why: string | null): Promise<boolean> {
        try {
            const dir = await deps.downloadsDir();
            await mkdir(dir, { recursive: true });
            const placed = await linkIntoDownloads(dir, fileOf(edit), nameOf(edit));
            if (why !== null) {
                deps.notify('Saved to Downloads', `${nameOf(edit)} couldn't be saved to the shared folder: ${why}. Your version is in Downloads as ${path.basename(placed)}.`);
            }
        } catch (e) {
            deps.logger.error(`Shared with me: an edit couldn't be saved to Downloads: ${e instanceof Error ? e.message : String(e)}`);
            edit.attempts++;
            due.set(edit, Date.now() + retryMs[retryMs.length - 1]!);
            save();
            return false;
        }
        forget(edit);
        await rm(fileOf(edit), { force: true });
        return true;
    }

    // A file made (or opened to write) where an editor moved the original out of the way: the original's next version,
    // empty. A save held under the alias becomes it, so the item uploads once, from the version the app opened. The
    // alias stays, showing Proton's version, until the editor removes it. Null when no alias moved an item from there
    async function takeAliasedPlace(rel: string): Promise<Opened | null> {
        if (edits.has(rel)) return null;
        const movedTo = [...aliases.entries()].find(([, a]) => a.rel === rel);
        if (!movedTo) return null;
        const held = edits.get(movedTo[0]);
        if (held) {
            // Only the edit moves back: the alias stays where it is
            edits.delete(held.rel);
            held.rel = rel;
            edits.set(rel, held);
            await truncate(fileOf(held), 0);
            return opened(held);
        }
        const moved = movedTo[1];
        const edit: Edit = { id: newId(), rel, kind: 'edit', nodeUid: moved.nodeUid, closed: false, attempts: 0 };
        if (moved.baseRevision) edit.baseRevision = moved.baseRevision;
        ensureDir();
        await writeFile(fileOf(edit), '', { flag: 'wx', mode: 0o600 });
        return add(edit);
    }

    // The share a path is in: its first name, or '' for the top of the folder itself
    const shareOf = (rel: string) => (rel.includes('/') ? rel.slice(0, rel.indexOf('/')) : '');

    async function lookup(rel: string) {
        return deps.drive.item(rel, false).catch((e: unknown) => {
            if (e instanceof DriveOpError && e.code === 'ENOENT') return null;
            throw e;
        });
    }

    // An edit's record (and its writers, and those of everything under it for a folder) under a new path
    function rekey(from: string, to: string): void {
        for (const edit of [...edits.values()]) {
            const under = edit.rel === from || edit.rel.startsWith(`${from}/`);
            if (!under) continue;
            const moved = to + edit.rel.slice(from.length);
            edits.delete(edit.rel);
            edit.rel = moved;
            edits.set(moved, edit);
        }
        for (const [aliasRel, alias] of [...aliases]) {
            if (alias.rel === from || alias.rel.startsWith(`${from}/`)) alias.rel = to + alias.rel.slice(from.length);
            if (aliasRel === from || aliasRel.startsWith(`${from}/`)) {
                aliases.delete(aliasRel);
                aliases.set(to + aliasRel.slice(from.length), alias);
            }
        }
    }

    function queueIfClosed(edit: Edit): void {
        save();
        if (!edit.closed || edit.kind === 'local' || writers.has(edit.id)) return;
        due.set(edit, Date.now() + quietMs);
        schedule();
    }

    // A file never uploaded (an app's temporary file) renamed over an item: it becomes that item's save
    async function saveOver(source: Edit, to: string): Promise<void> {
        const target = edits.get(to);
        if (target?.kind === 'edit') {
            await renameFile(fileOf(source), fileOf(target));
            // The source's writers write to the target's file now: their closes count for it
            const open = writers.get(source.id);
            if (open) {
                writers.set(target.id, (writers.get(target.id) ?? 0) + open);
                foldedInto.set(source.id, target.id);
            }
            forget(source);
            target.closed = source.closed && !open;
            if (target === inFlight) changedDuring.add(target);
            queueIfClosed(target);
            return;
        }
        const item = await lookup(to);
        if (!item || item.entry.type === 'folder' || !item.entry.writable) throw new DriveOpError('EROFS', 'Shared with you to view only');
        if (target) {
            forget(target);
            await rm(fileOf(target), { force: true });
        }
        const base = deps.drive.servedRevision(item.node.uid) ?? item.node.activeRevision?.uid;
        rekey(source.rel, to);
        source.kind = 'edit';
        source.nodeUid = item.node.uid;
        if (base) source.baseRevision = base;
        delete source.parentUid;
        queueIfClosed(source);
    }

    async function rename(from: string, to: string, opts: { noReplace?: boolean } = {}): Promise<void> {
        if (from === to) return;
        if (shareOf(from) !== shareOf(to)) throw new DriveOpError('EXDEV', 'Not in the same share');
        // mv -n, and renameat2's RENAME_NOREPLACE: nothing there may be replaced
        if (opts.noReplace && (edits.has(to) || aliases.has(to) || (await lookup(to)))) throw new DriveOpError('EEXIST', 'Already exists');
        const alias = aliases.get(from);
        if (alias) {
            // Back where it came from (an editor undoing its move): the alias goes
            if (to === alias.rel && !edits.has(to)) {
                aliases.delete(from);
                return;
            }
            throw new DriveOpError('EROFS', 'Shared with you: it can only go back to its own name');
        }
        const source = edits.get(from);
        if (source && source.kind !== 'edit') {
            if (source === inFlight) throw new DriveOpError('EROFS', 'It is being uploaded');
            if (aliases.has(to)) throw new DriveOpError('EROFS', 'Shared with you: it would replace a file');
            if (edits.get(to)?.kind === 'edit' || (await lookup(to))) return saveOver(source, to);
            // To a free name: it goes up from there
            const parentUid = await writableFolder(dirOf(to));
            const there = edits.get(to);
            if (there) {
                forget(there);
                await rm(fileOf(there), { force: true });
            }
            rekey(from, to);
            source.kind = isLocalOnlyName(path.posix.basename(to)) ? 'local' : 'new';
            if (parentUid !== null && source.kind === 'new') source.parentUid = parentUid;
            else delete source.parentUid;
            queueIfClosed(source);
            return;
        }
        // An item Proton has: never one at the top, and never over another (that would delete it)
        if (shareOf(from) === '' || !to.includes('/')) throw new DriveOpError('EROFS', "The top of Shared with me is the sharers' items");
        const item = await lookup(from);
        if (!item) throw new DriveOpError('ENOENT', 'Not in Shared with me');
        if (!item.entry.writable) throw new DriveOpError('EROFS', 'Shared with you to view only');
        if (edits.has(to) || aliases.has(to) || (await lookup(to))) throw new DriveOpError('EROFS', 'Shared with you: it would replace a file');
        if (isLocalOnlyName(path.posix.basename(to)) && dirOf(to) === dirOf(from) && item.entry.type === 'file') {
            // An editor moving the original out of the way to save: on this computer only. A save of it still waiting
            // to upload moves with it, held until the new file takes its place
            if (source === inFlight && source) throw new DriveOpError('EROFS', 'It is being uploaded');
            const baseRevision = source?.baseRevision ?? deps.drive.servedRevision(item.node.uid) ?? item.node.activeRevision?.uid;
            if (source) {
                rekey(from, to);
                save();
            }
            aliases.set(to, { rel: from, nodeUid: item.node.uid, baseRevision });
            return;
        }
        if (dirOf(to) !== dirOf(from)) {
            const parentUid = await writableFolder(dirOf(to));
            await deps.moveNode(item.node.uid, parentUid!);
        }
        if (path.posix.basename(to) !== path.posix.basename(from)) await deps.renameNode(item.node.uid, path.posix.basename(to));
        rekey(from, to);
        save();
        deps.drive.invalidate();
    }

    function noteTrashed(rel: string): void {
        trashedLately.push({ name: path.posix.basename(rel), share: shareOf(rel) });
        trashNotice ??= setTimeout(() => {
            const told = trashedLately;
            trashedLately = [];
            trashNotice = null;
            const who = new Set(told.map((t) => t.share)).size > 1 ? 'the people' : 'the person';
            deps.notify(
                "Moved to the sharer's trash",
                told.length === 1
                    ? `${told[0]!.name} is in the Proton Drive trash of ${who} who shared it with you. They can restore it from there.`
                    : `${told.length} items are in the Proton Drive trash of ${who} who shared them with you. They can restore them from there.`,
            );
        }, deps.noticeMs ?? 2000);
    }

    // An item Proton has, to its owner's trash: never deleted for good, never from the top, and never with an edit in it
    // still to upload. Online only: nothing is kept to delete later (#654)
    async function trashItem(rel: string, opts: { onlyIfEmpty?: boolean; trash?: boolean }): Promise<void> {
        if (!rel.includes('/')) throw new DriveOpError('EROFS', "The top of Shared with me is the sharers' items");
        const item = await lookup(rel);
        if (!item) throw new DriveOpError('ENOENT', 'Not in Shared with me');
        if (!item.entry.writable) throw new DriveOpError('EROFS', 'Shared with you to view only');
        const folder = item.entry.type === 'folder';
        if (folder && !opts.onlyIfEmpty && !opts.trash) throw new DriveOpError('EISDIR', 'Is a folder');
        if (!folder && opts.onlyIfEmpty) throw new DriveOpError('ENOTDIR', 'Not a folder');
        const under = (r: string) => r.startsWith(`${rel}/`);
        if (opts.onlyIfEmpty) {
            const here = [...edits.keys(), ...aliases.keys()].some(under);
            if (here || (await deps.drive.children(rel, { fresh: true })).length > 0) throw new DriveOpError('ENOTEMPTY', 'Not empty');
        }
        if ([...edits.values()].some((e) => under(e.rel) && e.kind !== 'local')) {
            throw new DriveOpError('EBUSY', 'Something in it is waiting to upload');
        }
        try {
            await deps.trashNode(item.node.uid);
        } catch (e) {
            if (e instanceof ValidationError) throw new DriveOpError('EACCES', `Proton Drive refused: ${e.message}`);
            throw e;
        }
        // An app's lock files in a folder that went go with it
        for (const edit of [...edits.values()].filter((e) => under(e.rel))) {
            forget(edit);
            await rm(fileOf(edit), { force: true });
        }
        for (const alias of [...aliases.keys()].filter(under)) aliases.delete(alias);
        deps.drive.invalidate();
        deps.logger.info(`Shared with me: moved a ${folder ? 'folder' : 'file'} to its owner's trash`);
        noteTrashed(rel);
    }

    return {
        rename,

        async remove(rel, opts = {}) {
            if (aliases.delete(rel)) return;
            const edit = edits.get(rel);
            if (!edit) return trashItem(rel, opts);
            if (edit.kind === 'edit' || edit === inFlight) throw new DriveOpError('EBUSY', 'It is waiting to upload');
            forget(edit);
            await rm(fileOf(edit), { force: true });
        },

        async mkdir(rel) {
            if (!rel.includes('/')) throw new DriveOpError('EROFS', "The top of Shared with me is the sharers' items");
            if (edits.has(rel) || aliases.has(rel) || (await lookup(rel))) throw new DriveOpError('EEXIST', 'Already exists');
            const parentUid = await writableFolder(dirOf(rel));
            await deps.createFolder(parentUid!, path.posix.basename(rel));
            deps.drive.invalidate();
        },

        aliasOf(rel) {
            return aliases.get(rel)?.rel ?? null;
        },

        async write(rel, { truncate: truncateIt }) {
            const edit = edits.get(rel);
            if (edit) {
                if (truncateIt) await truncate(fileOf(edit), 0);
                return opened(edit);
            }
            const taken = await takeAliasedPlace(rel);
            if (taken) return taken;
            const running = making.get(rel);
            if (running) {
                const made = await running;
                const edit = edits.get(rel);
                if (truncateIt) await truncate(made.path, 0);
                return edit ? opened(edit) : made;
            }
            const made = makeWorkingCopy(rel, truncateIt).finally(() => making.delete(rel));
            making.set(rel, made);
            return made;
        },

        async create(rel) {
            if (edits.has(rel) || making.has(rel) || aliases.has(rel)) throw new DriveOpError('EEXIST', 'Already exists');
            const taken = await takeAliasedPlace(rel);
            if (taken) return taken;
            const there = await deps.drive.item(rel, false).catch((e: unknown) => {
                if (e instanceof DriveOpError && e.code === 'ENOENT') return null;
                throw e;
            });
            if (there) throw new DriveOpError('EEXIST', 'Already exists');
            const parentUid = await writableFolder(dirOf(rel));
            const local = isLocalOnlyName(path.posix.basename(rel));
            const edit: Edit = { id: newId(), rel, kind: local ? 'local' : 'new', closed: false, attempts: 0 };
            if (parentUid !== null && !local) edit.parentUid = parentUid;
            ensureDir();
            await writeFile(fileOf(edit), '', { flag: 'wx', mode: 0o600 });
            return add(edit);
        },

        closed(key, opts = {}) {
            const id = foldedInto.get(key) ?? key;
            const edit = [...edits.values()].find((e) => e.id === id) ?? edits.get(key);
            if (!edit) return;
            if (opts.refused && !edit.cutShort) {
                edit.cutShort = true;
                save();
            }
            const left = (writers.get(edit.id) ?? 1) - 1;
            if (left > 0) {
                writers.set(edit.id, left);
                return;
            }
            writers.delete(edit.id);
            edit.closed = true;
            save();
            if (edit.kind === 'local') return;
            if (edit.cutShort) {
                // Half written for lack of room: the user's to look at, never the sharer's next version
                void rescue(edit, 'your disk was full while it was saved, so it may be incomplete');
                return;
            }
            due.set(edit, Date.now() + quietMs);
            schedule();
        },

        readPath(rel) {
            const edit = edits.get(rel);
            return edit ? fileOf(edit) : null;
        },

        overlay(folderRel, entries) {
            const shown = new Map(entries.map((e) => [e.name, e]));
            for (const [aliasRel, alias] of aliases) {
                if (dirOf(aliasRel) !== folderRel) continue;
                const original = shown.get(path.posix.basename(alias.rel));
                if (!original) continue;
                const name = path.posix.basename(aliasRel);
                shown.set(name, { ...original, name, writable: true });
                if (aliased(alias.rel)) shown.delete(original.name);
            }
            for (const edit of edits.values()) {
                if (dirOf(edit.rel) !== folderRel) continue;
                const stat = statSync(fileOf(edit), { throwIfNoEntry: false });
                if (!stat) continue;
                const name = path.posix.basename(edit.rel);
                shown.set(name, { name, type: 'file', size: stat.size, mtimeMs: stat.mtimeMs, shared: true, writable: true });
            }
            return [...shown.values()];
        },

        pending() {
            return [...edits.values()]
                .filter((e) => e.kind !== 'local' && !e.orphaned)
                .map(({ rel, nodeUid, parentUid, baseRevision }) => {
                    const out: PendingEdit = { rel };
                    if (nodeUid) out.nodeUid = nodeUid;
                    if (parentUid) out.parentUid = parentUid;
                    if (baseRevision) out.baseRevision = baseRevision;
                    return out;
                });
        },

        all() {
            return [...edits.values(), ...orphans.values()];
        },

        fileOf,
        save,

        forget(edit) {
            writers.delete(edit.rel);
            forget(edit);
        },

        drain,

        async recover() {
            for (const edit of [...orphans.values()]) await rescue(edit, 'you signed out before it was uploaded');
            for (const edit of [...edits.values()]) {
                if (edit.closed) continue;
                // Its app never closed it (a crash, or the power went): it may be half written, so it never goes up
                if (edit.kind === 'local') {
                    forget(edit);
                    await rm(fileOf(edit), { force: true });
                } else {
                    await rescue(edit, 'it was being saved when Proton Drive stopped');
                }
            }
            // Snapshots of uploads cut short
            for (const name of (() => {
                try {
                    return readdirSync(workDir);
                } catch {
                    return [] as string[];
                }
            })()) {
                if (name.endsWith('.up')) await rm(path.join(workDir, name), { force: true });
            }
            schedule();
        },

        async rescueAll() {
            epoch++;
            if (timer) clearTimeout(timer);
            timer = null;
            let saved = 0;
            for (const edit of [...edits.values()]) {
                if (edit.kind === 'local') continue;
                if (await rescue(edit, null)) saved++;
            }
            if (saved > 0) {
                deps.notify('Saved to Downloads', `${saved === 1 ? 'An edit' : `${saved} edits`} of files shared with you hadn't been uploaded yet, and ${saved === 1 ? 'is' : 'are'} in Downloads.`);
            }
            // An edit Downloads couldn't take is kept, with its file, and tried again; app clutter goes
            const kept = [...edits.values()].filter((e) => e.kind !== 'local');
            if (kept.length === 0) {
                edits.clear();
                writers.clear();
                foldedInto.clear();
                due.clear();
                await rm(workDir, { recursive: true, force: true });
            } else {
                for (const edit of [...edits.values()]) {
                    if (edit.kind === 'local') {
                        forget(edit);
                        await rm(fileOf(edit), { force: true });
                    } else {
                        edit.orphaned = true;
                        due.delete(edit);
                        edits.delete(edit.rel);
                        orphans.set(edit.id, edit);
                    }
                }
                save();
            }
        },
    };
}
