import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { type RemoteOp, RemoteOpsJournal } from '../src/sync/remoteOps';
import { SyncStateDatabase } from '../src/sync/syncStateDb';

describe('RemoteOpsJournal', () => {
    let tempDir: string;
    let dbPath: string;
    let stateDb: SyncStateDatabase;

    beforeEach(async () => {
        tempDir = await mkdtemp(path.join(tmpdir(), 'proton-drive-remote-ops-'));
        dbPath = path.join(tempDir, 'state.sqlite');
        stateDb = new SyncStateDatabase(dbPath);
    });

    afterEach(async () => {
        stateDb.close();
        await rm(tempDir, { recursive: true, force: true });
    });

    test('operations come back in the order they were journalled, each with its own fields', () => {
        const journal = new RemoteOpsJournal(stateDb.connection);
        const first = journal.enqueue({ kind: 'trash', nodeUid: 'vol~b', path: 'Docs/b.txt' });
        const second = journal.enqueue({ kind: 'rename', nodeUid: 'vol~a', toPath: 'Docs/z.txt' });
        const third = journal.enqueue({ kind: 'move', nodeUid: 'vol~c', toPath: 'Other/c.txt' });

        expect(first < second && second < third).toBe(true);
        expect(journal.pending()).toEqual([
            { id: first, kind: 'trash', nodeUid: 'vol~b', path: 'Docs/b.txt', attempts: 0 },
            { id: second, kind: 'rename', nodeUid: 'vol~a', toPath: 'Docs/z.txt', attempts: 0 },
            { id: third, kind: 'move', nodeUid: 'vol~c', toPath: 'Other/c.txt', attempts: 0 },
        ]);
    });

    test("an rmdir's trash keeps onlyIfEmpty through a reopen and a snapshot restore, and an older table gets the column (#477)", () => {
        stateDb.connection.run(
            'CREATE TABLE remote_ops (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, nodeUid TEXT NOT NULL, path TEXT, toPath TEXT, createdAt INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, lastError TEXT)',
        );
        stateDb.connection.run("INSERT INTO remote_ops (kind, nodeUid, path, createdAt) VALUES ('trash', 'vol~old', 'Old', 1)");
        const journal = new RemoteOpsJournal(stateDb.connection);
        const rmdir = journal.enqueue({ kind: 'trash', nodeUid: 'vol~F', path: 'F', onlyIfEmpty: true });
        const plain = journal.enqueue({ kind: 'trash', nodeUid: 'vol~G', path: 'G', onlyIfEmpty: false });
        const ofRmdir: RemoteOp = { id: rmdir, kind: 'trash', nodeUid: 'vol~F', path: 'F', attempts: 0, onlyIfEmpty: true };
        expect(journal.pending().slice(1)).toEqual([ofRmdir, { id: plain, kind: 'trash', nodeUid: 'vol~G', path: 'G', attempts: 0 }]);
        expect(journal.pending()[0]).toMatchObject({ kind: 'trash', nodeUid: 'vol~old', path: 'Old' });
        expect(journal.pending()[0]).not.toHaveProperty('onlyIfEmpty');
        const rows = journal.snapshot();
        journal.complete(rmdir);
        journal.restore(rows);
        expect(new RemoteOpsJournal(stateDb.connection).get(rmdir)).toEqual(ofRmdir);
        stateDb.close();
        stateDb = new SyncStateDatabase(dbPath);
        expect(new RemoteOpsJournal(stateDb.connection).get(rmdir)).toEqual(ofRmdir);
    });

    test('pending operations survive a new journal on the same database, and the database being reopened', () => {
        const journal = new RemoteOpsJournal(stateDb.connection);
        journal.enqueue({ kind: 'rename', nodeUid: 'vol~a', toPath: 'Work' });
        journal.enqueue({ kind: 'trash', nodeUid: 'vol~b', path: 'b.txt' });
        const before = journal.pending();

        expect(new RemoteOpsJournal(stateDb.connection).pending()).toEqual(before);
        stateDb.close();
        stateDb = new SyncStateDatabase(dbPath);
        expect(new RemoteOpsJournal(stateDb.connection).pending()).toEqual(before);
    });

    // #435: whether an operation was journalled since a moment, even one that has completed since
    test('lastId is the id the latest operation journalled was given, whether or not it is still pending', () => {
        const journal = new RemoteOpsJournal(stateDb.connection);
        expect(journal.lastId()).toBe(0);
        const a = journal.enqueue({ kind: 'trash', nodeUid: 'vol~a', path: 'a.txt' });
        expect(journal.lastId()).toBe(a);
        const b = journal.enqueue({ kind: 'trash', nodeUid: 'vol~b', path: 'b.txt' });
        journal.complete(b);
        expect(journal.lastId()).toBe(b);
        journal.complete(a);
        expect(journal.pending()).toEqual([]);
        expect(journal.lastId()).toBe(b);
        expect(journal.enqueue({ kind: 'trash', nodeUid: 'vol~c', path: 'c.txt' })).toBe(b + 1);
    });

    test('complete removes an operation; failed keeps it pending, counting the attempt and keeping the error', () => {
        const journal = new RemoteOpsJournal(stateDb.connection);
        const a = journal.enqueue({ kind: 'rename', nodeUid: 'vol~a', toPath: 'A2' });
        const b = journal.enqueue({ kind: 'move', nodeUid: 'vol~b', toPath: 'X/b' });

        journal.failed(a, 'Network unreachable');
        journal.failed(a, 'Still unreachable');
        journal.complete(b);

        expect(journal.pending()).toEqual([{ id: a, kind: 'rename', nodeUid: 'vol~a', toPath: 'A2', attempts: 2 }]);
        const row = stateDb.connection.query('SELECT lastError FROM remote_ops WHERE id = $id').get({ $id: a }) as {
            lastError: string;
        };
        expect(row.lastError).toBe('Still unreachable');
        journal.complete(a);
        expect(journal.pending()).toEqual([]);
    });

    test('failed keeps the run of unmapped-code failures, which any other failure ends, and when to try again', () => {
        const journal = new RemoteOpsJournal(stateDb.connection);
        const a = journal.enqueue({ kind: 'rename', nodeUid: 'vol~a', toPath: 'A2' });
        expect(journal.failures(a)).toEqual({ firstFailedAt: null, unmappedFailures: 0, retryAfter: null });

        journal.failed(a, 'Network unreachable'); // not a run
        expect(journal.failures(a)).toEqual({ firstFailedAt: null, unmappedFailures: 0, retryAfter: null });

        const first = Date.now();
        journal.failed(a, 'Unknown', { retryAfter: first + 60_000, unmapped: true });
        journal.failed(a, 'Unknown', { retryAfter: first + 120_000, unmapped: true });
        const run = journal.failures(a);
        expect(run.firstFailedAt).toBeGreaterThanOrEqual(first);
        expect(run.unmappedFailures).toBe(2);
        expect(run.retryAfter).toBe(first + 120_000);
        // Kept through a snapshot and its restore
        const rows = journal.snapshot();
        journal.complete(a);
        journal.restore(rows);
        expect(journal.failures(a)).toEqual(run);

        journal.failed(a, 'Bad Gateway'); // ends the run
        expect(journal.failures(a)).toEqual({ firstFailedAt: null, unmappedFailures: 0, retryAfter: null });
    });

    test('hasLaterOn tells whether a later operation on the same node is pending', () => {
        const journal = new RemoteOpsJournal(stateDb.connection);
        const a = journal.enqueue({ kind: 'rename', nodeUid: 'vol~a', toPath: 'A2' });
        const b = journal.enqueue({ kind: 'rename', nodeUid: 'vol~b', toPath: 'B2' });
        const a2 = journal.enqueue({ kind: 'move', nodeUid: 'vol~a', toPath: 'X/A2' });

        expect(journal.hasLaterOn(a, 'vol~a')).toBe(true);
        expect(journal.hasLaterOn(a2, 'vol~a')).toBe(false);
        expect(journal.hasLaterOn(b, 'vol~b')).toBe(false);
        journal.complete(a2);
        expect(journal.hasLaterOn(a, 'vol~a')).toBe(false);
    });

    // #234: a later trash doesn't supersede a rename or move, which goes first
    test('hasLaterOn can look only at later renames and moves, or only at later trashes', () => {
        const journal = new RemoteOpsJournal(stateDb.connection);
        const a = journal.enqueue({ kind: 'rename', nodeUid: 'vol~a', toPath: 'A2' });
        const b = journal.enqueue({ kind: 'rename', nodeUid: 'vol~b', toPath: 'B2' });
        journal.enqueue({ kind: 'trash', nodeUid: 'vol~a', path: 'A2' });
        journal.enqueue({ kind: 'move', nodeUid: 'vol~b', toPath: 'X/B2' });

        expect(journal.hasLaterOn(a, 'vol~a', 'moves')).toBe(false);
        expect(journal.hasLaterOn(a, 'vol~a', 'trash')).toBe(true);
        expect(journal.hasLaterOn(b, 'vol~b', 'moves')).toBe(true);
        expect(journal.hasLaterOn(b, 'vol~b', 'trash')).toBe(false);
    });

    // #234: the rename runs before the trash after it, which then finds the node where the rename put it
    test('once a rename or move reaches Proton Drive, the operations on the node after it keep where it put the node', () => {
        const journal = new RemoteOpsJournal(stateDb.connection);
        const rename = journal.enqueue({ kind: 'rename', nodeUid: 'vol~a', toPath: 'Docs/b.txt', fromPath: 'Docs/a.txt' });
        const trash = journal.enqueue({ kind: 'trash', nodeUid: 'vol~a', path: 'Docs/b.txt' });
        const other = journal.enqueue({ kind: 'trash', nodeUid: 'vol~z', path: 'Docs/z.txt' });
        expect(journal.get(trash)).toMatchObject({ path: 'Docs/a.txt' });
        expect(journal.cloudPathOf(rename)).toBe('Docs/a.txt');
        const unknown = journal.enqueue({ kind: 'rename', nodeUid: 'vol~n', toPath: 'N2' });
        expect(journal.cloudPathOf(unknown)).toBeNull(); // not known
        journal.complete(unknown);

        journal.setCloudPathAfter(rename, 'vol~a', 'Docs/b.txt');
        journal.complete(rename);

        expect(journal.get(trash)).toMatchObject({ kind: 'trash', path: 'Docs/b.txt' });
        expect(journal.get(other)).toMatchObject({ kind: 'trash', path: 'Docs/z.txt' });
        expect(journal.guard().paths.sort()).toEqual(['Docs/b.txt', 'Docs/z.txt']);
    });

    test('setCloudPathAfter also updates later operations on descendants under the old cloud path', () => {
        const journal = new RemoteOpsJournal(stateDb.connection);
        const folder = journal.enqueue({ kind: 'rename', nodeUid: 'vol~docs', toPath: 'Papers', fromPath: 'Docs' });
        const child = journal.enqueue({ kind: 'trash', nodeUid: 'vol~a', path: 'Papers/a.txt' }, 'Docs/a.txt');
        const lookAlike = journal.enqueue({ kind: 'trash', nodeUid: 'vol~x', path: 'Docs2/x.txt' });
        expect(journal.get(child)).toMatchObject({ path: 'Docs/a.txt' });

        journal.setCloudPathAfter(folder, 'vol~docs', 'Papers (conflict)');
        journal.complete(folder);

        expect(journal.get(child)).toMatchObject({ kind: 'trash', path: 'Papers (conflict)/a.txt' });
        expect(journal.get(lookAlike)).toMatchObject({ kind: 'trash', path: 'Docs2/x.txt' });
    });

    test('a later local rename takes the targets of pending moves along, and leaves look-alike paths alone', () => {
        const journal = new RemoteOpsJournal(stateDb.connection);
        const intoNew = journal.enqueue({ kind: 'move', nodeUid: 'vol~x', toPath: 'New/x.txt' });
        const theFolder = journal.enqueue({ kind: 'rename', nodeUid: 'vol~n', toPath: 'New' });
        const lookAlike = journal.enqueue({ kind: 'move', nodeUid: 'vol~y', toPath: 'NewX/y.txt' });
        const trash = journal.enqueue({ kind: 'trash', nodeUid: 'vol~t', path: 'New/t.txt' });

        const changed = journal.retarget('New', 'Renamed');

        expect(changed.sort((p, q) => p.id - q.id)).toEqual([
            { id: intoNew, toPath: 'New/x.txt' },
            { id: theFolder, toPath: 'New' },
        ]);
        const targets = journal.pending().map((op) => (op.kind === 'trash' ? op.path : op.toPath));
        expect(targets).toEqual(['Renamed/x.txt', 'Renamed', 'NewX/y.txt', 'New/t.txt']);
        expect(journal.get(lookAlike)?.kind).toBe('move');
        expect(journal.get(trash)).toEqual({ id: trash, kind: 'trash', nodeUid: 'vol~t', path: 'New/t.txt', attempts: 0 });
    });

    // Review C2: once an earlier operation is superseded, the later one still says where the cloud has the node
    test('an operation keeps where the cloud has the node while earlier operations on it are pending', () => {
        const journal = new RemoteOpsJournal(stateDb.connection);
        const first = journal.enqueue({ kind: 'rename', nodeUid: 'vol~a', toPath: 'Docs/b.txt', fromPath: 'Docs/a.txt' });
        const second = journal.enqueue({ kind: 'rename', nodeUid: 'vol~a', toPath: 'Docs/c.txt', fromPath: 'Docs/b.txt' });
        const trash = journal.enqueue({ kind: 'trash', nodeUid: 'vol~a', path: 'Docs/c.txt' });
        const other = journal.enqueue({ kind: 'trash', nodeUid: 'vol~z', path: 'Docs/z.txt' });

        journal.complete(first);
        journal.complete(second);

        expect(journal.get(trash)).toMatchObject({ kind: 'trash', path: 'Docs/a.txt' });
        expect(journal.get(other)).toMatchObject({ kind: 'trash', path: 'Docs/z.txt' });
        expect(journal.guard().paths.sort()).toEqual(['Docs/a.txt', 'Docs/z.txt']);
    });

    test('a pending move also guards where the node is once moved but not yet renamed', () => {
        const journal = new RemoteOpsJournal(stateDb.connection);
        journal.enqueue({ kind: 'move', nodeUid: 'vol~x', toPath: 'B/y.txt', fromPath: 'A/x.txt' });

        expect(journal.guard().paths.sort()).toEqual(['A/x.txt', 'B/x.txt', 'B/y.txt']);
    });

    test('the paths and nodes pending operations are about, the old place of a move included', () => {
        const journal = new RemoteOpsJournal(stateDb.connection);
        journal.enqueue({ kind: 'move', nodeUid: 'vol~x', toPath: 'B/x.txt', fromPath: 'A/x.txt' });
        journal.enqueue({ kind: 'trash', nodeUid: 'vol~t', path: 'C/t.txt' });

        const guard = journal.guard();

        expect([...guard.uids].sort()).toEqual(['vol~t', 'vol~x']);
        expect(guard.paths.sort()).toEqual(['A/x.txt', 'B/x.txt', 'C/t.txt']);
    });
});
