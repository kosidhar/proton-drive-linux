import type { Database } from 'bun:sqlite';

import { selfOrDescendant, selfOrDescendantWhere } from './pathRange';

// A change made through the virtual drive that Proton Drive has yet to get. Renames and moves name the node and the path
// it now has here (the new folder and name are worked out from it when the operation runs); a trash names the node and
// the path Proton Drive has it at (where it was deleted here, unless renames or moves of it before were still pending:
// then where the cloud has it until they run, and where they put it once they have).
export type RemoteOp =
    | { id: number; kind: 'rename'; nodeUid: string; toPath: string; attempts: number }
    | { id: number; kind: 'move'; nodeUid: string; toPath: string; attempts: number } // toPath gives the new parent and name
    | { id: number; kind: 'trash'; nodeUid: string; path: string; attempts: number; onlyIfEmpty?: true };

// What enqueue takes: an operation without its id and attempts. A rename or move may also say where the node was here.
// Each operation keeps, in its `path`, where Proton Drive has the node: the path given, or, while earlier operations on
// the same node are pending, the one the earliest of them kept (those haven't run, so the cloud still has it there).
// One of them that runs leaves the node elsewhere: those after it then keep that place (see setCloudPathAfter).
// The sync pass and local change handling leave that path alone too, even once an earlier operation is superseded.
export type NewRemoteOp =
    | { kind: 'rename' | 'move'; nodeUid: string; toPath: string; fromPath?: string }
    | { kind: 'trash'; nodeUid: string; path: string; onlyIfEmpty?: boolean };

interface RemoteOpRow {
    id: number;
    kind: RemoteOp['kind'];
    nodeUid: string;
    path: string | null;
    toPath: string | null;
    attempts: number;
    onlyIfEmpty: number;
}

// The persistent, ordered journal of those changes, in the state database: it survives a crash or a restart, and its
// operations run in the order they were made (spec §5.2).
export class RemoteOpsJournal {
    constructor(private readonly db: Database) {
        this.db.run(`
            CREATE TABLE IF NOT EXISTS remote_ops (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                kind TEXT NOT NULL,
                nodeUid TEXT NOT NULL,
                path TEXT,
                toPath TEXT,
                createdAt INTEGER NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0,
                lastError TEXT
            )
        `);
        this.db.run('CREATE INDEX IF NOT EXISTS remote_ops_node ON remote_ops (nodeUid, id)');
        // The run of failures with an unmapped API code an operation is in (when it began, how many), and when it may be
        // tried again (null: at once); added to older databases
        const columns = new Set((this.db.query('PRAGMA table_info(remote_ops)').all() as Array<{ name: string }>).map((c) => c.name));
        for (const [column, type] of [
            ['firstFailedAt', 'INTEGER'],
            ['retryAfter', 'INTEGER'],
            ['unmappedFailures', 'INTEGER NOT NULL DEFAULT 0'],
            // A folder's trash from an rmdir: sent only while Proton Drive still has the folder empty (#477)
            ['onlyIfEmpty', 'INTEGER NOT NULL DEFAULT 0'],
        ] as const) {
            if (!columns.has(column)) {
                this.db.run(`ALTER TABLE remote_ops ADD COLUMN ${column} ${type}`);
            }
        }
    }

    enqueue(op: NewRemoteOp, cloudPath?: string): number {
        const earliest = this.db
            .query('SELECT path FROM remote_ops WHERE nodeUid = $nodeUid AND path IS NOT NULL ORDER BY id ASC LIMIT 1')
            .get({ $nodeUid: op.nodeUid }) as { path: string } | null;
        const given = cloudPath ?? (op.kind === 'trash' ? op.path : (op.fromPath ?? null));
        const result = this.db
            .query(
                `INSERT INTO remote_ops (kind, nodeUid, path, toPath, createdAt, onlyIfEmpty)
                 VALUES ($kind, $nodeUid, $path, $toPath, $createdAt, $onlyIfEmpty)`,
            )
            .run({
                $kind: op.kind,
                $nodeUid: op.nodeUid,
                $path: earliest?.path ?? given,
                $toPath: op.kind === 'trash' ? null : op.toPath,
                $createdAt: Date.now(),
                $onlyIfEmpty: op.kind === 'trash' && op.onlyIfEmpty === true ? 1 : 0,
            });
        return Number(result.lastInsertRowid);
    }

    // In the order they were journalled
    pending(): RemoteOp[] {
        const rows = this.db
            .query('SELECT id, kind, nodeUid, path, toPath, attempts, onlyIfEmpty FROM remote_ops ORDER BY id ASC')
            .all() as RemoteOpRow[];
        return rows.map(toOp);
    }

    get(id: number): RemoteOp | null {
        const row = this.db
            .query('SELECT id, kind, nodeUid, path, toPath, attempts, onlyIfEmpty FROM remote_ops WHERE id = $id')
            .get({ $id: id }) as RemoteOpRow | null;
        return row ? toOp(row) : null;
    }

    // Whether a later operation on the same node is pending: of any kind, only a rename or move (`moves`: it decides where
    // the node ends up, so an earlier rename or move has nothing left to do), or only a trash (`trash`)
    hasLaterOn(id: number, nodeUid: string, only?: 'moves' | 'trash'): boolean {
        const kind = only === 'moves' ? " AND kind != 'trash'" : only === 'trash' ? " AND kind = 'trash'" : '';
        return (
            this.db.query(`SELECT 1 FROM remote_ops WHERE nodeUid = $nodeUid AND id > $id${kind} LIMIT 1`).get({ $nodeUid: nodeUid, $id: id }) !==
            null
        );
    }

    // Where Proton Drive has an operation's node, as the operation keeps it (null: not known)
    cloudPathOf(id: number): string | null {
        const row = this.db.query('SELECT path FROM remote_ops WHERE id = $id').get({ $id: id }) as { path: string | null } | null;
        return row?.path ?? null;
    }

    // A rename or move that reached Proton Drive put the node at `path` there: the operations on it after that one keep
    // it as where Proton Drive has the node (a trash after a rename, say, is of the item under its new name), and any
    // later operations on descendants that kept its old cloud path move with it too.
    setCloudPathAfter(id: number, nodeUid: string, path: string): void {
        const oldPath = this.cloudPathOf(id);
        this.db.query('UPDATE remote_ops SET path = $path WHERE nodeUid = $nodeUid AND id > $id').run({ $nodeUid: nodeUid, $id: id, $path: path });
        if (oldPath !== null && oldPath !== path) {
            const { $lo, $hi } = selfOrDescendant(oldPath);
            this.db
                .query(
                    `UPDATE remote_ops SET path = $path || substr(path, length($oldPath) + 1)
                     WHERE id > $id AND path IS NOT NULL AND path >= $lo AND path < $hi`,
                )
                .run({ $id: id, $oldPath: oldPath, $path: path, $lo, $hi });
        }
    }

    // The id the latest operation journalled was given, pending or not (0 before any). Ids only grow, so an operation with
    // a higher one was journalled after this was read.
    lastId(): number {
        const row = this.db.query("SELECT seq FROM sqlite_sequence WHERE name = 'remote_ops'").get() as { seq: number } | null;
        return row?.seq ?? 0;
    }

    hasPending(): boolean {
        return this.db.query('SELECT 1 FROM remote_ops LIMIT 1').get() !== null;
    }

    complete(id: number): void {
        this.db.query('DELETE FROM remote_ops WHERE id = $id').run({ $id: id });
    }

    // Counts a failed attempt, keeping its error. A failure with an unmapped API code (`unmapped`) continues the run of
    // them, or begins one now; any other failure ends the run. With retryAfter, the operation isn't tried again before
    // then.
    failed(id: number, error: string, opts: { retryAfter?: number | null; unmapped?: boolean } = {}): void {
        this.db
            .query(
                `UPDATE remote_ops SET attempts = attempts + 1, lastError = $error, retryAfter = $retryAfter,
                     firstFailedAt = CASE WHEN $unmapped THEN COALESCE(firstFailedAt, $now) ELSE NULL END,
                     unmappedFailures = CASE WHEN $unmapped THEN unmappedFailures + 1 ELSE 0 END
                 WHERE id = $id`,
            )
            .run({ $id: id, $error: error, $now: Date.now(), $retryAfter: opts.retryAfter ?? null, $unmapped: opts.unmapped ? 1 : 0 });
    }

    // The run of unmapped-code failures an operation is in: when it began (null: none) and how many; and when it may be
    // tried again (null: at once)
    failures(id: number): { firstFailedAt: number | null; unmappedFailures: number; retryAfter: number | null } {
        const row = this.db.query('SELECT firstFailedAt, unmappedFailures, retryAfter FROM remote_ops WHERE id = $id').get({ $id: id }) as {
            firstFailedAt: number | null;
            unmappedFailures: number;
            retryAfter: number | null;
        } | null;
        return row ?? { firstFailedAt: null, unmappedFailures: 0, retryAfter: null };
    }

    // A local rename of fromRel to toRel takes along the targets of pending renames and moves at or under it, so they
    // still lead to the same folder or item (say, a move into a folder that has since been renamed here). Returns what
    // they were, for putting back.
    retarget(fromRel: string, toRel: string): Array<{ id: number; toPath: string }> {
        const changed = this.db
            .query(
                `SELECT id, toPath FROM remote_ops WHERE kind != 'trash' AND toPath IS NOT NULL
                     AND (${selfOrDescendantWhere('toPath')})`,
            )
            .all(selfOrDescendant(fromRel)) as Array<{ id: number; toPath: string }>;
        this.db
            .query(
                `UPDATE remote_ops SET toPath = $toRel || substr(toPath, length($fromRel) + 1)
                 WHERE kind != 'trash' AND toPath IS NOT NULL AND (${selfOrDescendantWhere('toPath')})`,
            )
            .run({ $toRel: toRel, $fromRel: fromRel, ...selfOrDescendant(fromRel) });
        return changed;
    }

    setTarget(id: number, toPath: string): void {
        this.db.query("UPDATE remote_ops SET toPath = $toPath WHERE id = $id AND kind != 'trash'").run({ $id: id, $toPath: toPath });
    }

    // Every row as it is, and putting them all back exactly so: undoes journal changes made in one step whose local part
    // then failed.
    snapshot(): unknown[] {
        return this.db.query('SELECT * FROM remote_ops ORDER BY id ASC').all();
    }

    restore(rows: unknown[]): void {
        this.db.transaction(() => {
            this.db.run('DELETE FROM remote_ops');
            const insert = this.db.query(
                `INSERT INTO remote_ops (id, kind, nodeUid, path, toPath, createdAt, attempts, lastError, firstFailedAt, retryAfter,
                     unmappedFailures, onlyIfEmpty)
                 VALUES ($id, $kind, $nodeUid, $path, $toPath, $createdAt, $attempts, $lastError, $firstFailedAt, $retryAfter,
                     $unmappedFailures, $onlyIfEmpty)`,
            );
            for (const row of rows as Array<Record<string, unknown>>) {
                insert.run({
                    $id: row.id as number,
                    $kind: row.kind as string,
                    $nodeUid: row.nodeUid as string,
                    $path: row.path as string | null,
                    $toPath: row.toPath as string | null,
                    $createdAt: row.createdAt as number,
                    $attempts: row.attempts as number,
                    $lastError: row.lastError as string | null,
                    $firstFailedAt: (row.firstFailedAt as number | null | undefined) ?? null,
                    $retryAfter: (row.retryAfter as number | null | undefined) ?? null,
                    $unmappedFailures: (row.unmappedFailures as number | undefined) ?? 0,
                    $onlyIfEmpty: (row.onlyIfEmpty as number | undefined) ?? 0,
                });
            }
        })();
    }

    // The nodes pending operations are about, and the paths they touch: where a node is going, where Proton Drive has it,
    // and, for a move, where it is once moved but not yet renamed (an interrupted replay can leave it there). Until they
    // have run, the sync pass and local change handling leave these alone.
    guard(): { uids: Set<string>; paths: string[] } {
        const rows = this.db.query('SELECT kind, nodeUid, path, toPath FROM remote_ops').all() as Array<{
            kind: RemoteOp['kind'];
            nodeUid: string;
            path: string | null;
            toPath: string | null;
        }>;
        const uids = new Set<string>();
        const paths = new Set<string>();
        for (const row of rows) {
            uids.add(row.nodeUid);
            for (const p of [row.path, row.toPath]) {
                if (p !== null) {
                    paths.add(p);
                }
            }
            if (row.kind === 'move' && row.path !== null && row.toPath !== null) {
                const slash = row.toPath.lastIndexOf('/');
                const name = row.path.slice(row.path.lastIndexOf('/') + 1);
                paths.add(slash === -1 ? name : `${row.toPath.slice(0, slash)}/${name}`);
            }
        }
        return { uids, paths: [...paths] };
    }
}

function toOp(row: RemoteOpRow): RemoteOp {
    if (row.kind === 'trash') {
        const op: RemoteOp = { id: row.id, kind: 'trash', nodeUid: row.nodeUid, path: row.path ?? '', attempts: row.attempts };
        return row.onlyIfEmpty ? { ...op, onlyIfEmpty: true } : op;
    }
    return { id: row.id, kind: row.kind, nodeUid: row.nodeUid, toPath: row.toPath ?? '', attempts: row.attempts };
}
