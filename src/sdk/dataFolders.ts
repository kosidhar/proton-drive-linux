import { lstatSync, readlinkSync } from 'node:fs';
import path from 'node:path';

/** What the app's data, cache and log folders are called, each in its XDG folder. */
export const DATA_FOLDER = 'proton-drive-linux';
/** What they were called up to 0.3.0. The service renames them once and leaves a link there (#809). */
export const OLD_DATA_FOLDER = 'proton-drive-ubuntu';

/** The XDG folders the app's own folders are in. */
export interface DataParents {
    data: string;
    cache: string;
    state: string;
}

/**
 * Whether an XDG folder still has the app's folder under its old name: a folder, or a link of the user's own to one
 * (even to a disk that isn't there), but not the link that a rename leaves.
 */
export function hasOldDataFolder(parent: string): boolean {
    const old = path.join(parent, OLD_DATA_FOLDER);
    const st = lstatSync(old, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) return path.resolve(parent, readlinkSync(old)) !== path.join(path.resolve(parent), DATA_FOLDER);
    return st?.isDirectory() ?? false;
}

/**
 * The app's folder in an XDG folder: the old one for as long as it hasn't been renamed, whatever is at the new name.
 * packaging/linux/install.sh, the AppImage's AppRun and the Files and Nemo extensions follow the same rule.
 */
export function dataFolder(parent: string): string {
    return path.join(parent, hasOldDataFolder(parent) ? OLD_DATA_FOLDER : DATA_FOLDER);
}
