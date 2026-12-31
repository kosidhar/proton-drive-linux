import { Database } from 'bun:sqlite';
import { existsSync, renameSync, symlinkSync } from 'node:fs';
import path from 'node:path';

import { DATA_FOLDER, type DataParents, hasOldDataFolder, OLD_DATA_FOLDER } from '../sdk/dataFolders';
import { BACKING_DIR_MOVING } from '../sync/backingStorage';
import { LAYOUT_MOVING, SYNC_DIR_MOVING } from '../sync/layoutMigration';
import { FILES_HOLD, PASS_ROOT } from '../sync/syncEngine';
import type { SyncStateDatabase } from '../sync/syncStateDb';

// Whether the records say that a move of the files is unfinished: what it saved names full paths, so it is finished
// first. Never makes a database; throws on one that can't be read.
function moveUnfinished(dbPath: string): boolean {
    if (!existsSync(dbPath)) return false;
    const db = new Database(dbPath, { create: false, readwrite: true });
    try {
        return db.query('SELECT 1 FROM settings WHERE key IN (?, ?, ?)').get(LAYOUT_MOVING, SYNC_DIR_MOVING, BACKING_DIR_MOVING) !== null;
    } finally {
        db.close();
    }
}

/**
 * Renames the app's folders from their old name, once, before the service opens anything in them (#809). Each is one
 * rename, so it is either done or not, and an empty folder at the new name is replaced. Where it can't be done the old
 * folder stays, and stays in use (see dataFolder). Answers what to log.
 */
export async function renameDataFolders(parents: DataParents, serviceRuns: () => Promise<boolean>): Promise<string[]> {
    const left = [parents.data, parents.cache, parents.state].filter(hasOldDataFolder);
    if (left.length === 0 || (await serviceRuns())) return [];
    const data = path.join(parents.data, OLD_DATA_FOLDER);
    try {
        if (moveUnfinished(path.join(data, 'ubuntu-sync-state.sqlite'))) {
            return [`${data} keeps its name for now: a move of the files is unfinished`];
        }
    } catch (error) {
        return [`${data} keeps its name: its records can't be read (${String(error)})`];
    }
    return left.map((parent) => {
        const from = path.join(parent, OLD_DATA_FOLDER);
        const to = path.join(parent, DATA_FOLDER);
        // A user's own link to a disk that isn't there: left until it is back
        if (!existsSync(from)) return `${from} keeps its name: what it links to isn't there`;
        try {
            renameSync(from, to);
        } catch (error) {
            return `${from} keeps its name: it can't be renamed to ${to} (${String(error)})`;
        }
        try {
            symlinkSync(DATA_FOLDER, from); // For an older version installed again, and extensions already loaded
        } catch (error) {
            return `${from} is now ${to}, with no link at the old name (${String(error)})`;
        }
        return `${from} is now ${to}`;
    });
}

/**
 * Has what the records say of the store's place follow the rename: a folder that went missing, and the files held
 * then, are told by it. Done at each start, as the one after the rename may have been cut short.
 */
export function followDataFolder(stateDb: Pick<SyncStateDatabase, 'getMeta' | 'setMeta'>, appDir: string): void {
    if (path.basename(appDir) !== DATA_FOLDER) return;
    const old = path.join(path.dirname(appDir), OLD_DATA_FOLDER) + path.sep;
    for (const key of [PASS_ROOT, FILES_HOLD]) {
        let saved: { root?: unknown } | null;
        try {
            saved = JSON.parse(stateDb.getMeta(key) ?? 'null') as { root?: unknown } | null;
        } catch {
            continue;
        }
        if (typeof saved?.root !== 'string' || !saved.root.startsWith(old)) continue;
        stateDb.setMeta(key, JSON.stringify({ ...saved, root: path.join(appDir, saved.root.slice(old.length)) }));
    }
}
