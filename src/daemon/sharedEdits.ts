import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeSync } from 'node:fs';
import { copyFile, truncate, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Logger } from '@protontech/drive-sdk';

import { DriveOpError } from '../sync/driveOps';
import { LOCAL_RESERVE_BYTES } from '../sync/syncEngine';
import type { SharedDrive, SharedEntry } from './sharedDrive';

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
        /^\..+\.sw[pxo]$/.test(name) || // vim
        (name.length > 1 && name.endsWith('~')) // backups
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
}

export interface PendingEdit {
    rel: string;
    nodeUid?: string;
    parentUid?: string;
    baseRevision?: string;
}

export interface SharedEditsDeps {
    drive: Pick<SharedDrive, 'item' | 'servedRevision' | 'hydrate' | 'children'>;
    workDir: string;
    now(): number;
    freeBytes(dir: string): Promise<number>;
    logger: Logger;
    // The last writer closed an edit (the upload queue's cue)
    onClosed?: (edit: Edit) => void;
}

export interface SharedEdits {
    // An existing file's working copy for a writable open, made once: from the version cached (downloaded first) unless
    // the open truncates it. EROFS for anything the owner may only view
    write(rel: string, opts: { truncate: boolean }): Promise<{ path: string }>;
    // A new file's working copy: EEXIST where an item is, EROFS in a folder the owner may only view
    create(rel: string): Promise<{ path: string }>;
    // A writer let go; the last one queues the edit
    closed(rel: string): void;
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
}

const STORE = 'edits.json';

const dirOf = (rel: string) => {
    const at = rel.lastIndexOf('/');
    return at < 0 ? '' : rel.slice(0, at);
};

export function createSharedEdits(deps: SharedEditsDeps): SharedEdits {
    const { workDir } = deps;
    const edits = new Map<string, Edit>(); // by rel
    const writers = new Map<string, number>(); // open writers, by rel: in memory only
    const making = new Map<string, Promise<{ path: string }>>();

    for (const edit of load()) edits.set(edit.rel, edit);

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
            writeSync(fd, JSON.stringify({ edits: [...edits.values()] }));
            fsyncSync(fd);
        } finally {
            closeSync(fd);
        }
        renameSync(temp, path.join(workDir, STORE));
    }

    const fileOf = (edit: Edit) => path.join(workDir, edit.id);

    function opened(rel: string): void {
        writers.set(rel, (writers.get(rel) ?? 0) + 1);
        const edit = edits.get(rel);
        if (edit?.closed) {
            edit.closed = false;
            save();
        }
    }

    function add(edit: Edit): { path: string } {
        edits.set(edit.rel, edit);
        save();
        writers.set(edit.rel, 1);
        return { path: fileOf(edit) };
    }

    const newId = () => randomBytes(16).toString('hex');

    async function makeWorkingCopy(rel: string, truncateIt: boolean): Promise<{ path: string }> {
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
            await copyFile((await deps.drive.hydrate(rel)).path, file);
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

    return {
        async write(rel, { truncate: truncateIt }) {
            const edit = edits.get(rel);
            if (edit) {
                opened(rel);
                if (truncateIt) await truncate(fileOf(edit), 0);
                return { path: fileOf(edit) };
            }
            const running = making.get(rel);
            if (running) {
                const made = await running;
                opened(rel);
                if (truncateIt) await truncate(made.path, 0);
                return made;
            }
            const made = makeWorkingCopy(rel, truncateIt).finally(() => making.delete(rel));
            making.set(rel, made);
            return made;
        },

        async create(rel) {
            if (edits.has(rel) || making.has(rel)) throw new DriveOpError('EEXIST', 'Already exists');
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

        closed(rel) {
            const left = (writers.get(rel) ?? 1) - 1;
            if (left > 0) {
                writers.set(rel, left);
                return;
            }
            writers.delete(rel);
            const edit = edits.get(rel);
            if (!edit) return;
            edit.closed = true;
            save();
            deps.onClosed?.(edit);
        },

        readPath(rel) {
            const edit = edits.get(rel);
            return edit ? fileOf(edit) : null;
        },

        overlay(folderRel, entries) {
            const shown = new Map(entries.map((e) => [e.name, e]));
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
                .filter((e) => e.kind !== 'local')
                .map(({ rel, nodeUid, parentUid, baseRevision }) => {
                    const out: PendingEdit = { rel };
                    if (nodeUid) out.nodeUid = nodeUid;
                    if (parentUid) out.parentUid = parentUid;
                    if (baseRevision) out.baseRevision = baseRevision;
                    return out;
                });
        },

        all() {
            return [...edits.values()];
        },

        fileOf,
        save,

        forget(edit) {
            if (edits.get(edit.rel) === edit) edits.delete(edit.rel);
            writers.delete(edit.rel);
            save();
        },
    };
}
