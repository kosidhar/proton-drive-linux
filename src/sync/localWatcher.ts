import { existsSync, watch, type FSWatcher } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';

import { BUILTIN_IGNORE_PATTERNS } from './ignoreDefaults';

export type LocalFileChangeEvent = {
    relPath: string;
    fullPath: string;
    eventType: 'change' | 'rename';
};

// An ignore pattern as a plain glob, as in .gitignore: Bun.Glob would take a leading ! as negating the whole pattern and
// parentheses as extglobs (!(x), @(a|b), +(…), *(…)), which can match nearly anything, so no check of what a pattern
// hides could hold (#147). Those characters are taken literally instead; one the user escaped already is left as written.
function plainGlob(pattern: string): string {
    let out = '';
    let escaped = false; // the character before was an unescaped backslash
    for (const [i, c] of [...pattern].entries()) {
        if (!escaped && (c === '(' || c === ')' || (c === '!' && i === 0))) {
            out += `\\${c}`;
        } else {
            out += c;
        }
        escaped = !escaped && c === '\\';
    }
    return out;
}

// Whether a path is ignored: by the user's patterns, or by the app's own built-in ones, which always apply (they are not
// settings; see BUILTIN_IGNORE_PATTERNS). Every reader of the ignore list goes through this.
export function matchesIgnorePatterns(relPath: string, patterns: readonly string[]): boolean {
    return matchesPatternList(relPath, patterns) || matchesPatternList(relPath, BUILTIN_IGNORE_PATTERNS);
}

// Whether a path matches the patterns given, and no others: what the settings rules judge the user's list by
export function matchesPatternList(relPath: string, patterns: readonly string[]): boolean {
    const normalized = relPath.split(path.sep).join('/');
    if (!normalized || normalized === '.') {
        return false;
    }

    const segments = normalized.split('/');
    const baseName = segments[segments.length - 1]!;
    if (baseName.startsWith('.proton-drive-tmp-')) {
        return true;
    }

    for (const pattern of patterns) {
        // A trailing slash is as in .gitignore: build/ is a folder named build, so it matches as build does
        const trimmed = pattern.trim().replace(/(?<!\\)\/+$/, '');
        if (!trimmed) {
            continue;
        }
        if (trimmed === baseName || trimmed === normalized) {
            return true;
        }
        if (segments.includes(trimmed.replace(/\/\*\*$/, ''))) {
            return true;
        }
        const glob = new Bun.Glob(plainGlob(trimmed));
        if (glob.match(normalized) || glob.match(baseName)) {
            return true;
        }
    }

    return false;
}

// The computer's limits on watching, each for all of a user's programs together: the kernel setting that raises it
const WATCH_LIMITS: Record<string, string> = {
    EMFILE: 'fs.inotify.max_user_instances',
    ENOSPC: 'fs.inotify.max_user_watches',
};

export class LocalFolderWatcher {
    private watchers = new Map<string, FSWatcher>();
    // Folders that couldn't be watched, nor so anything in them, with the error's code: tried again by watchMissing (#766)
    private missing = new Map<string, string>();
    private missingSaid = new Set<string>();
    private debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private suppressedPaths = new Map<string, number>();
    private renamedPaths = new Set<string>();
    private reportablePaths = new Set<string>();
    private lastErrorLogged = new Map<string, string>();
    private running = false;

    constructor(
        private readonly getRootDir: () => string,
        // Paths whose changes are never reported and whose folders are not watched (ignore patterns, hidden items)
        private readonly shouldIgnore: (relPath: string) => boolean,
        private readonly onLocalChange: (event: LocalFileChangeEvent) => void | Promise<void>,
        private readonly debounceMs = 450,
        private readonly logger?: { warn(message: string): void },
        private readonly open: typeof watch = watch,
    ) {}

    suppressPath(relPath: string, durationMs = 3000): void {
        const normalized = relPath.split(path.sep).join('/');
        this.suppressedPaths.set(normalized, Date.now() + durationMs);
    }

    isSuppressed(relPath: string): boolean {
        const normalized = relPath.split(path.sep).join('/');
        const until = this.suppressedPaths.get(normalized);
        if (!until) {
            return false;
        }
        if (Date.now() > until) {
            this.suppressedPaths.delete(normalized);
            return false;
        }
        return true;
    }

    async start(): Promise<void> {
        if (this.running) {
            return;
        }
        this.running = true;
        await this.watchDirectoryTree(this.getRootDir());
    }

    // Whether some folder couldn't be watched
    missesSome(): boolean {
        return this.missing.size > 0;
    }

    // Watches the folders that couldn't be before. What changed in them meanwhile isn't reported: for a sync pass to call
    // as it begins, which then looks at everything.
    async watchMissing(): Promise<void> {
        for (const dirPath of [...this.missing.keys()]) {
            this.missing.delete(dirPath);
            if (!(await this.isOwnFolder(dirPath))) {
                continue;
            }
            const error = await this.watchDirectoryTree(dirPath);
            if (error !== null && error in WATCH_LIMITS) {
                return; // Still none left: the others would fail too
            }
        }
        const still = new Set(this.missing.values());
        for (const code of this.missingSaid) {
            if (!still.has(code)) {
                this.missingSaid.delete(code);
            }
        }
    }

    // Whether a folder is there, and neither a link nor reached through one: a link's folder is never watched (#540). The
    // root may be a link
    private async isOwnFolder(dirPath: string): Promise<boolean> {
        const rootDir = this.getRootDir();
        if (dirPath === rootDir) {
            return true;
        }
        try {
            const own = path.join(await realpath(rootDir), path.relative(rootDir, dirPath));
            return (await realpath(dirPath)) === own && (await lstat(dirPath)).isDirectory();
        } catch (error: unknown) {
            this.notWatched(dirPath, error);
            return false;
        }
    }

    // Kept for watchMissing, unless the folder is gone (the root is kept even so: it may be made anew)
    private notWatched(dirPath: string, error: unknown): string {
        const code = (error as NodeJS.ErrnoException)?.code ?? String(error);
        const gone = code === 'ENOENT' || code === 'ENOTDIR';
        if (!gone || dirPath === this.getRootDir()) {
            this.missing.set(dirPath, code);
        }
        if (!gone && !this.missingSaid.has(code)) {
            this.missingSaid.add(code);
            const limit = WATCH_LIMITS[code];
            this.logger?.warn(
                `Can't watch ${dirPath} for changes (${code}): they are found by the next full sync instead. ` +
                    (limit ? `The programs running use up what ${limit} allows` : 'Tried again then'),
            );
        }
        return code;
    }

    stop(): void {
        this.running = false;
        this.missing.clear();
        this.missingSaid.clear();
        for (const timer of this.debounceTimers.values()) {
            clearTimeout(timer);
        }
        this.debounceTimers.clear();
        this.renamedPaths.clear();
        this.reportablePaths.clear();
        this.lastErrorLogged.clear();
        for (const watcher of this.watchers.values()) {
            try {
                watcher.close();
            } catch {}
        }
        this.watchers.clear();
    }

    private unwatchTree(dirPath: string): void {
        for (const [watchedPath, watcher] of this.watchers) {
            if (watchedPath === dirPath || watchedPath.startsWith(`${dirPath}${path.sep}`)) {
                try {
                    watcher.close();
                } catch {}
                this.watchers.delete(watchedPath);
            }
        }
    }

    // `reportExisting`: the folder appeared while running (an event found it), so files saved into it before its watcher
    // attached raised no event of their own; those already in it are reported now (#13). Not at start: the first sync
    // pass looks at everything then.
    // Answers why the folder itself can't be watched, if so.
    private async watchDirectoryTree(dirPath: string, reportExisting = false): Promise<string | null> {
        if (!this.running) {
            return null;
        }
        const rootDir = this.getRootDir();
        const relDir = path.relative(rootDir, dirPath).split(path.sep).join('/');
        if (relDir && this.shouldIgnore(relDir)) {
            return null;
        }

        const newlyWatched = !this.watchers.has(dirPath);
        if (newlyWatched) {
            try {
                const watcher = this.open(dirPath, (eventType, filename) => {
                    if (!filename) {
                        return;
                    }
                    // A folder deleted reports itself to its own watcher, under its own name: joined onto its path that
                    // would be a phantom child (P/P). The parent's watcher reports the folder itself (#12). Not so for the
                    // sync folder, which has no parent watched: that report is how the engine learns at once that its
                    // files are missing (#45)
                    if (filename.toString() === path.basename(dirPath) && dirPath !== rootDir && !existsSync(dirPath)) {
                        return;
                    }
                    const fullPath = path.join(dirPath, filename.toString());
                    const relPath = path.relative(rootDir, fullPath).split(path.sep).join('/');
                    this.handleRawFsEvent(eventType, relPath, fullPath);
                });
                watcher.on('error', (error) => {
                    // Its subtree goes too, so a path without a watcher never has watched folders under it
                    if (this.watchers.get(dirPath) === watcher) {
                        this.unwatchTree(dirPath);
                        this.notWatched(dirPath, error);
                    }
                });
                this.watchers.set(dirPath, watcher);
            } catch (error: unknown) {
                return this.notWatched(dirPath, error);
            }
        }

        try {
            const entries = await readdir(dirPath, { withFileTypes: true });
            for (const entry of entries) {
                const childPath = path.join(dirPath, entry.name);
                if (entry.isDirectory()) {
                    await this.watchDirectoryTree(childPath, reportExisting);
                } else if (reportExisting && newlyWatched) {
                    // As if its watcher had seen it made: suppression and ignore rules apply to the file's own path
                    this.handleRawFsEvent('rename', path.relative(rootDir, childPath).split(path.sep).join('/'), childPath);
                }
            }
        } catch {}
        return null;
    }

    private handleRawFsEvent(eventType: 'change' | 'rename', relPath: string, fullPath: string): void {
        if (!this.running || !relPath || relPath.startsWith('..')) {
            return;
        }
        // Suppression and ignore rules only decide whether the change is reported. Keeping the watchers right has to
        // happen for every folder, including the ones the sync engine itself creates or deletes (it suppresses those).
        const reportable = !this.isSuppressed(relPath) && !this.shouldIgnore(relPath);
        if (!reportable && eventType !== 'rename' && !this.watchers.has(fullPath)) {
            return;
        }
        if (reportable) {
            this.reportablePaths.add(relPath);
        }
        if (eventType === 'rename') {
            this.renamedPaths.add(relPath);
        }
        const existingTimer = this.debounceTimers.get(relPath);
        if (existingTimer) {
            clearTimeout(existingTimer);
        }

        const timer = setTimeout(async () => {
            this.debounceTimers.delete(relPath);
            const renamed = this.renamedPaths.delete(relPath);
            const report = this.reportablePaths.delete(relPath) && !this.isSuppressed(relPath);
            if (!this.running) {
                return;
            }
            // A folder that went away, or was replaced, loses its watchers: a deleted folder's watcher just goes quiet
            // (no error event), so one recreated at the same path would otherwise never be watched again. Use lstat so
            // a symlink to a folder is never watched or traversed (#540).
            const st = await lstat(fullPath).catch(() => null);
            const isDirectory = st?.isDirectory() ?? false;
            if (this.watchers.has(fullPath) && (!isDirectory || renamed)) {
                this.unwatchTree(fullPath);
            }
            if (isDirectory) {
                // Its files are reported only if the folder itself is: one the engine made or moved is suppressed, and
                // its files, synced already, aren't each worth a look (a whole moved folder would be hashed file by file)
                await this.watchDirectoryTree(fullPath, report);
            }

            if (report) {
                try {
                    await this.onLocalChange({ relPath, fullPath, eventType });
                    this.lastErrorLogged.delete(relPath);
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    if (this.lastErrorLogged.get(relPath) !== message) {
                        if (this.lastErrorLogged.size >= 1024 && !this.lastErrorLogged.has(relPath)) {
                            const oldest = this.lastErrorLogged.keys().next().value;
                            if (oldest !== undefined) {
                                this.lastErrorLogged.delete(oldest);
                            }
                        }
                        this.lastErrorLogged.set(relPath, message);
                        this.logger?.warn(`Local watcher failed on ${relPath}: ${message}`);
                    }
                }
            }
        }, this.debounceMs);

        this.debounceTimers.set(relPath, timer);
    }
}
