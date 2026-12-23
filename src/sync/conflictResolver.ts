import { constants } from 'node:fs';
import { copyFile, lstat } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { localTime } from './localTime';

export function formatConflictFileName(originalName: string, date = new Date(), host = hostname(), n = 0): string {
    return markedName(originalName, `${conflictMark(date, host)}${n > 0 ? `-${n}` : ''}`, NAME_MAX);
}

// The name a file the drive's disk guard cut short is kept under beside Proton Drive's version, once the user puts
// that back (#300): the conflict copy's name, with "not fully written" in place of "conflict", and -<n> after it for the
// n-th taken. Its stem is shortened to keep the name within NAME_MAX bytes, never splitting a character, as the file is
// renamed to it here.
export function formatNotFullyWrittenName(originalName: string, date = new Date(), host = hostname(), n = 0): string {
    return markedName(originalName, `${nameMark('not fully written', date, host)}${n > 0 ? `-${n}` : ''}`, NAME_MAX);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// How a version of a file is named to the user: "12 Nov 2026 14:05"
export function versionTime(date: Date): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    const at = localTime(date);
    return `${at.day} ${MONTHS[at.month - 1]} ${at.year} ${pad(at.hours)}:${pad(at.minutes)}`;
}

// The name an earlier version of a file is saved under beside it (#733). No colon, which Windows takes in no name.
export function formatVersionCopyName(originalName: string, date: Date, n = 0): string {
    return markedName(originalName, ` (version of ${versionTime(date).replace(':', '-')})${n > 0 ? `-${n}` : ''}`, NAME_MAX);
}

// The longest name a Linux file system takes, in bytes
const NAME_MAX = 255;

// What a conflict name adds between the stem and the extension: " (conflict <date time> <host>)"
export function conflictMark(date = new Date(), host = hostname()): string {
    return nameMark('conflict', date, host);
}

// " (<word> <date time> <host>)", which a copy's name adds between the stem and the extension
function nameMark(word: string, date: Date, host: string): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    const at = localTime(date);
    const stamp = `${at.year}-${pad(at.month)}-${pad(at.day)} ${pad(at.hours)}-${pad(at.minutes)}-${pad(at.seconds)}`;
    const safeHost = host.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'ubuntu';
    return ` (${word} ${stamp} ${safeHost})`;
}

// The name with the mark between its stem and its extension; with maxBytes, its stem shortened to fit (an extension too
// long to keep then counts as part of the stem)
function markedName(originalName: string, mark: string, maxBytes?: number): string {
    const dotIndex = originalName.lastIndexOf('.');
    const hasExt = dotIndex > 0 && dotIndex < originalName.length - 1;
    let stem = hasExt ? originalName.slice(0, dotIndex) : originalName;
    let ext = hasExt ? originalName.slice(dotIndex) : '';
    if (maxBytes !== undefined) {
        const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
        if (bytes(mark) + bytes(ext) >= maxBytes) {
            [stem, ext] = [originalName, ''];
        }
        // By whole characters (code points), so none is ever split
        const chars = Array.from(stem);
        while (chars.length > 0 && bytes(chars.join('')) + bytes(mark) + bytes(ext) > maxBytes) {
            chars.pop();
        }
        stem = chars.join('');
    }
    return `${stem}${mark}${ext}`;
}

export async function createLocalConflictCopy(
    localFullPath: string,
    date = new Date(),
    host = hostname(),
): Promise<string> {
    const srcStat = await lstat(localFullPath);
    if (!srcStat.isFile()) {
        throw new Error(`Not a regular file: ${localFullPath}`);
    }
    const dir = path.dirname(localFullPath);
    const baseName = path.basename(localFullPath);
    for (let counter = 0; counter < 1000; counter++) {
        const candidatePath = path.join(dir, formatConflictFileName(baseName, date, host, counter));
        if (await fileExists(candidatePath)) {
            continue;
        }
        try {
            // COPYFILE_EXCL prevents racing with a symlink or file created at candidatePath between the check and copy (#540)
            await copyFile(localFullPath, candidatePath, constants.COPYFILE_EXCL);
            return candidatePath;
        } catch (error: unknown) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
                continue;
            }
            throw error;
        }
    }
    throw new Error(`No free conflict copy name for ${localFullPath}`);
}

async function fileExists(p: string): Promise<boolean> {
    try {
        await lstat(p);
        return true;
    } catch {
        return false;
    }
}
