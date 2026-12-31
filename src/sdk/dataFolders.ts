import { existsSync, lstatSync, readlinkSync } from 'node:fs';
import path from 'node:path';

/** What the app's data, cache and log folders are called, each in its XDG folder. */
export const DATA_FOLDER = 'proton-drive-linux';
/** What they were called up to 0.3.0. The service renames them once and leaves a link there (#809). */
export const OLD_DATA_FOLDER = 'proton-drive-ubuntu';

/** The sync records, in the data folder. */
export const RECORDS = 'ubuntu-sync-state.sqlite';

/** The XDG folders the app's own folders are in. */
export interface DataParents {
    data: string;
    cache: string;
    state: string;
}

/**
 * What an XDG folder has at the old name: a folder, a link of the user's own to one (even on a disk that isn't there),
 * or null for nothing of the app's, such as the link that a rename leaves.
 */
export function atOldName(parent: string): 'folder' | 'link' | null {
    const old = path.join(parent, OLD_DATA_FOLDER);
    const st = lstatSync(old, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) return path.resolve(parent, readlinkSync(old)) === path.resolve(parent, DATA_FOLDER) ? null : 'link';
    return st?.isDirectory() ? 'folder' : null;
}

/**
 * The app's folder in an XDG folder: at the old name until it is renamed. Once the records are at the new name they are
 * the ones, whatever an older version, or a command begun before the rename, makes at the old name afterwards.
 * packaging/linux/install.sh, the AppImage's AppRun and the Files and Nemo extensions follow the same rule.
 */
export function dataFolder(parent: string): string {
    const renamed = path.join(parent, DATA_FOLDER);
    return atOldName(parent) === null || existsSync(path.join(renamed, RECORDS)) ? renamed : path.join(parent, OLD_DATA_FOLDER);
}
