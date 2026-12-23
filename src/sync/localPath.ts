import { lstatSync, realpathSync } from 'node:fs';
import { lstat, mkdir } from 'node:fs/promises';
import path from 'node:path';

import { remoteNameProblem } from '../sdk/node';

// The one way a path on disk is made from a relative path of the sync folder or the backing store (a record's, the
// remote index's, or one made of names from Proton Drive): localPathIn refuses any that could lead elsewhere (#536).
// Remote names are checked where they come in (see remoteNameProblem); this is what stops one that got past that, or a
// bad path a sync before #536 left in the records, from ever reaching the disk.

// A relative path that would lead outside its root, or to no item in it. Callers skip the item and log it: it is never
// a reason to delete anything, nor taken for something deleted here or in Proton Drive.
export class UnsafeLocalPathError extends Error {
    readonly code = 'EUNSAFEPATH';

    constructor(
        readonly root: string,
        readonly relPath: string,
        reason: string,
    ) {
        super(`Not a path inside ${root}: ${JSON.stringify(relPath)} (${reason})`);
        this.name = 'UnsafeLocalPathError';
    }
}

// A path inside the sync folder that hits a symbolic link at the item itself or an ancestor folder (#540). Symbolic
// links are never followed, uploaded, or written through.
export class SymlinkPathError extends Error {
    readonly code = 'ESYMLINK';

    constructor(
        readonly root: string,
        readonly relPath: string,
        readonly symlinkRelPath: string,
    ) {
        super(`Path ${JSON.stringify(relPath)} crosses symbolic link ${JSON.stringify(symlinkRelPath)} inside ${root}`);
        this.name = 'SymlinkPathError';
    }
}

// Why a relative path can't name an item inside its root, or null when it can. '' is the root itself. Anything else is
// names joined by single slashes, none of them empty, `.` or `..`, and no NUL anywhere.
export function relPathProblem(relPath: string): string | null {
    if (relPath === '') {
        return null;
    }
    if (relPath.startsWith('/')) {
        return 'it is absolute';
    }
    for (const segment of relPath.split('/')) {
        const problem = remoteNameProblem(segment);
        if (problem !== null) {
            return problem === 'it is empty' ? 'it has an empty name in it' : `a name in it: ${problem}`;
        }
    }
    return null;
}

export function isSafeRelPath(relPath: string): boolean {
    return relPathProblem(relPath) === null;
}

// The path on disk of the item at relPath inside root ('' is root). Throws UnsafeLocalPathError for an absolute path, an
// empty, `.` or `..` name, a NUL, or anything that resolves outside root.
export function localPathIn(root: string, relPath: string): string {
    const problem = relPathProblem(relPath);
    if (problem !== null) {
        throw new UnsafeLocalPathError(root, relPath, problem);
    }
    const full = path.join(root, relPath);
    const back = path.relative(root, full);
    if (back === '..' || back.startsWith(`..${path.sep}`) || path.isAbsolute(back) || back.includes('\0')) {
        throw new UnsafeLocalPathError(root, relPath, 'it leads outside');
    }
    return full;
}

// An SQL condition that holds for every non-empty relative path in `column` that relPathProblem refuses: a `.` or `..`
// name, an empty one (a path that starts or ends with '/', or holds '//'), a NUL, or a path long enough to hold a
// segment over 255 UTF-8 bytes. Only the rows it finds are read, and each is checked again with relPathProblem.
export const UNSAFE_PATH_SQL = (column: string) =>
    `(${column} IN ('.', '..') OR ${column} LIKE './%' OR ${column} LIKE '../%' OR ${column} LIKE '%/.' OR ${column} LIKE '%/..'
      OR ${column} LIKE '%/./%' OR ${column} LIKE '%/../%' OR ${column} LIKE '%//%' OR ${column} LIKE '/%' OR ${column} LIKE '%/'
      OR instr(${column}, char(0)) > 0 OR length(CAST(${column} AS BLOB)) > 255)`;

// Checks every path component of `relPath` below `root` with lstat without following symlinks (#540). Returns the
// relative path of the first symbolic link encountered (ancestor or leaf), or null if none of the existing components
// is a symbolic link. Stops when an ancestor is a non-directory (avoiding ENOTDIR). A symlinked `root` itself is
// allowed: only links inside `root` are refused.
export function findSymlinkInPath(root: string, relPath: string): string | null {
    localPathIn(root, relPath);
    if (relPath === '') {
        return null;
    }
    const segments = relPath.split('/');
    let curFull = root;
    let curRel = '';
    for (const seg of segments) {
        curFull = path.join(curFull, seg);
        curRel = curRel ? `${curRel}/${seg}` : seg;
        const st = lstatSync(curFull, { throwIfNoEntry: false });
        if (!st) {
            return null;
        }
        if (st.isSymbolicLink()) {
            return curRel;
        }
        if (!st.isDirectory()) {
            return null;
        }
    }
    return null;
}

function isRealPathInside(realRoot: string, candidate: string): boolean {
    const rel = path.relative(realRoot, candidate);
    return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

// Creates `relDir` inside `root` one directory component at a time, refusing to traverse or create under any symbolic
// link (#540) and confirming the final directory has no symlink segments and stays inside `realpath(root)`.
// Never makes `root` itself: one that is missing may be a disk that isn't mounted, or have just gone (#714).
export async function ensureNoSymlinkDir(root: string, relDir: string): Promise<string> {
    const full = localPathIn(root, relDir);
    if (relDir === '') {
        return full;
    }
    const segments = relDir.split('/');
    let curFull = root;
    let curRel = '';
    for (const seg of segments) {
        curFull = path.join(curFull, seg);
        curRel = curRel ? `${curRel}/${seg}` : seg;
        const existing = await lstat(curFull).catch(() => null);
        if (existing) {
            if (existing.isSymbolicLink()) {
                throw new SymlinkPathError(root, relDir, curRel);
            }
            if (!existing.isDirectory()) {
                const err = new Error(`Not a directory: ${curFull}`) as NodeJS.ErrnoException;
                err.code = 'ENOTDIR';
                throw err;
            }
            continue;
        }
        try {
            await mkdir(curFull);
        } catch (error: unknown) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
                throw error;
            }
            const now = await lstat(curFull).catch(() => null);
            if (now?.isSymbolicLink()) {
                throw new SymlinkPathError(root, relDir, curRel);
            }
            if (!now?.isDirectory()) {
                const err = new Error(`Not a directory: ${curFull}`) as NodeJS.ErrnoException;
                err.code = 'ENOTDIR';
                throw err;
            }
        }
    }
    const raced = findSymlinkInPath(root, relDir);
    if (raced !== null) {
        throw new SymlinkPathError(root, relDir, raced);
    }
    const realRoot = realpathSync(root);
    const realTarget = realpathSync(full);
    if (!isRealPathInside(realRoot, realTarget)) {
        throw new SymlinkPathError(root, relDir, relDir);
    }
    return full;
}
