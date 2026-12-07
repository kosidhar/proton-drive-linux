import type { Database } from 'bun:sqlite';

// The nodes a folder's listing left out because their names can't be ones on this computer (#536), each with the folder
// it is in: what the drive never shows. A folder moved to the trash through the drive keeps them in Proton Drive, with
// the folders they are in, as a folder deleted in a plain sync folder does (#545).
export class UnsafeNamedNodes {
    constructor(private readonly db: Database) {
        this.db.run('CREATE TABLE IF NOT EXISTS unsafe_named_nodes (uid TEXT PRIMARY KEY, parentUid TEXT NOT NULL)');
        this.db.run('CREATE INDEX IF NOT EXISTS idx_unsafe_named_nodes_parent ON unsafe_named_nodes(parentUid)');
    }

    // Makes `uids` what the folder's listing left out. Each is keyed by uid, so one listed here leaves any other folder.
    replaceChildren(parentUid: string, uids: string[]): void {
        this.db.transaction(() => {
            this.db.query('DELETE FROM unsafe_named_nodes WHERE parentUid = $parentUid').run({ $parentUid: parentUid });
            const upsert = this.db.query(
                `INSERT INTO unsafe_named_nodes (uid, parentUid) VALUES ($uid, $parentUid)
                 ON CONFLICT(uid) DO UPDATE SET parentUid = $parentUid`,
            );
            for (const uid of uids) {
                upsert.run({ $uid: uid, $parentUid: parentUid });
            }
        })();
    }

    // Forgets what was left out of folders that have left the index
    removeInFolders(parentUids: string[]): void {
        const del = this.db.query('DELETE FROM unsafe_named_nodes WHERE parentUid = $parentUid');
        this.db.transaction(() => {
            for (const parentUid of parentUids) {
                del.run({ $parentUid: parentUid });
            }
        })();
    }

    // Forgets a node gone from Proton Drive
    remove(uid: string): void {
        this.db.query('DELETE FROM unsafe_named_nodes WHERE uid = $uid').run({ $uid: uid });
    }

    // The folders that hold such a node
    foldersHolding(): Set<string> {
        const rows = this.db.query('SELECT DISTINCT parentUid FROM unsafe_named_nodes').all() as Array<{ parentUid: string }>;
        return new Set(rows.map((row) => row.parentUid));
    }
}
