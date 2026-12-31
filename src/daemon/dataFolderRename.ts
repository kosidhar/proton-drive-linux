import { Database } from 'bun:sqlite';
import { existsSync, renameSync, symlinkSync } from 'node:fs';
import path from 'node:path';

import { atOldName, DATA_FOLDER, dataFolder, type DataParents, OLD_DATA_FOLDER, RECORDS } from '../sdk/dataFolders';
import { BACKING_DIR_MOVING } from '../sync/backingStorage';
import { LAYOUT_MOVING, SYNC_DIR_MOVING } from '../sync/layoutMigration';
import { FILES_HOLD, PASS_ROOT } from '../sync/syncEngine';
import type { SyncStateDatabase } from '../sync/syncStateDb';

// Why the folders can't be renamed now, by the records; null when they can. A move of the files that is unfinished saved
// full paths, so it is finished first. Never makes a database; throws on one that can't be read.
function recordsBusy(records: string): string | null {
    if (!existsSync(records)) return null;
    const db = new Database(records, { create: false, readwrite: true });
    try {
        const moving = db.query('SELECT 1 FROM settings WHERE key IN (?, ?, ?)').get(LAYOUT_MOVING, SYNC_DIR_MOVING, BACKING_DIR_MOVING);
        if (moving !== null) return 'a move of the files is unfinished';
        // SQLite leaves WAL mode only for the one connection there is, so this throws while anything else has the records
        // open (a one-off sync, say). Whoever opens them next turns it on again (see SyncStateDatabase)
        db.run('PRAGMA journal_mode = DELETE');
        return null;
    } finally {
        db.close();
    }
}

/**
 * Renames the app's folders from their old name, once, before the service opens anything in them (#809). Each is one
 * rename, so it is either done or not, and an empty folder at the new name is replaced. Where it can't be done the old
 * folder stays, and stays in use (see dataFolder); a link of the user's own always does. Answers what to log.
 */
export async function renameDataFolders(parents: DataParents, serviceRuns: () => Promise<boolean>): Promise<string[]> {
    const left = [...new Set([parents.data, parents.cache, parents.state])].filter((parent) => atOldName(parent) === 'folder');
    if (left.length === 0 || (await serviceRuns())) return [];
    let busy: string | null;
    try {
        busy = recordsBusy(path.join(dataFolder(parents.data), RECORDS));
    } catch (error) {
        busy = `the sync records are in use, or can't be read (${String(error)})`;
    }
    return left.map((parent) => {
        const from = path.join(parent, OLD_DATA_FOLDER);
        const to = path.join(parent, DATA_FOLDER);
        if (dataFolder(parent) === to) return `${from} was made after the app's folder was renamed: the app uses ${to}`;
        if (busy !== null) return `${from} keeps its name for now: ${busy}`;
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
