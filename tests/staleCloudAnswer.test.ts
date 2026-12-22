// #567, reported with the first three tests below
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { NodeType } from '@protontech/drive-sdk';
import { ProtonDriveSyncEngine } from '../src/sync/syncEngine';
import { SyncStateDatabase } from '../src/sync/syncStateDb';
import { uploadAtOnce } from './helpers/engineOptions';
import { makeMockDrive } from './helpers/mockDrive';
import { makeMockNode } from './helpers/mockNodes';

// Right after a change, Proton's servers can still answer with the state from before it. A sync pass that lists a folder
// in that moment must not take that for a change made elsewhere.
describe("a pass meeting Proton Drive's answer from before this computer's own change", () => {
    let tempDir: string;
    let stateDb: SyncStateDatabase;
    const engines: ProtonDriveSyncEngine[] = [];

    beforeEach(async () => {
        tempDir = await mkdtemp(path.join(tmpdir(), 'protondrive-test-'));
        stateDb = new SyncStateDatabase(path.join(tempDir, 'state.sqlite'));
        stateDb.updateSettings({ syncDir: path.join(tempDir, 'ProtonDrive'), notificationsEnabled: false });
    });

    afterEach(async () => {
        while (engines.length) await engines.pop()!.stop();
        stateDb.close();
        await rm(tempDir, { recursive: true, force: true });
    });

    const setup = async () => {
        const drive = makeMockDrive();
        const engine = new ProtonDriveSyncEngine(drive.sdk, drive.eventsManager, { isLoggedIn: () => true }, stateDb, drive.logger, uploadAtOnce);
        engines.push(engine);
        drive.add('Docs/a.txt', 'original');
        drive.add('Docs/other.txt', 'other');
        engine.availability.setPin(drive.root.uid, 'pinned', false);
        await engine.start();
        const local = (relPath: string) => path.join(stateDb.getSettings().syncDir, relPath);
        const editHere = async (content: string) => {
            await writeFile(local('Docs/a.txt'), content);
            await utimes(local('Docs/a.txt'), new Date(), new Date(Date.now() + 5_000));
            await engine.reconcileNow();
            expect(drive.nodes.get(drive.uid('Docs/a.txt'))?.content).toBe(content);
        };
        return { ...drive, engine, local, editHere };
    };

    test('an earlier upload of its own, answered after a later one, is downloaded over the later one', async () => {
        const d = await setup();
        await d.editHere('first edit');
        const first = { ...d.nodes.get(d.uid('Docs/a.txt'))! };
        await d.editHere('second edit');
        d.nodes.set(first.uid, first as never); // The server still answers with the first upload
        d.calls.downloads.length = 0;
        await d.engine.reconcileNow();
        expect(await readFile(d.local('Docs/a.txt'), 'utf8')).toBe('second edit'); // Fails on main: 'first edit'
        expect(d.calls.downloads).not.toContain('Docs/a.txt');
    });

    test('a file it just trashed for a delete here, still listed, is downloaded again', async () => {
        const d = await setup();
        const node = { ...d.nodes.get(d.uid('Docs/other.txt'))! };
        await rm(d.local('Docs/other.txt'));
        await d.engine.reconcileNow();
        expect(d.calls.trashed.flat()).toContain(node.uid);
        d.nodes.set(node.uid, node as never); // The server still lists it, as before the trash
        await d.engine.reconcileNow();
        expect(await stat(d.local('Docs/other.txt')).catch(() => null)).toBeNull(); // Fails on main: it is back
    });

    test("a late answer after its own download of a change made elsewhere isn't downloaded over it", async () => {
        const d = await setup();
        const before = { ...d.nodes.get(d.uid('Docs/a.txt'))! };
        const changed = makeMockNode({ uid: before.uid, parentUid: before.parentUid, nameStr: 'a.txt', type: NodeType.File, content: 'edited elsewhere' });
        d.nodes.set(changed.uid, { ...changed, activeRevision: { ...changed.activeRevision!, uid: `${before.uid}~rev9` } } as never);
        await d.engine.reconcileNow();
        expect(await readFile(d.local('Docs/a.txt'), 'utf8')).toBe('edited elsewhere');
        d.nodes.set(before.uid, before as never); // The server still answers with the version before that change
        d.calls.downloads.length = 0;
        await d.engine.reconcileNow();
        expect(await readFile(d.local('Docs/a.txt'), 'utf8')).toBe('edited elsewhere');
        expect(d.calls.downloads).toEqual([]);
    });

    test('edited here again while Proton Drive answers late: no conflict copy, and the edit uploads once it catches up', async () => {
        const d = await setup();
        await d.editHere('first edit');
        const first = { ...d.nodes.get(d.uid('Docs/a.txt'))! };
        await d.editHere('second edit');
        const second = { ...d.nodes.get(d.uid('Docs/a.txt'))! };
        d.nodes.set(first.uid, first as never); // The server still answers with the first upload
        await writeFile(d.local('Docs/a.txt'), 'third edit');
        await utimes(d.local('Docs/a.txt'), new Date(), new Date(Date.now() + 10_000));
        d.calls.uploads.length = 0;
        await d.engine.reconcileNow();
        expect(await readFile(d.local('Docs/a.txt'), 'utf8')).toBe('third edit');
        expect(d.calls.uploads).toEqual([]); // Not over a state Proton Drive no longer has
        expect(stateDb.listConflicts()).toEqual([]);
        expect(readdirSync(d.local('Docs')).sort()).toEqual(['a.txt', 'other.txt']); // No conflict copy
        d.nodes.set(second.uid, second as never); // Caught up
        await d.engine.reconcileNow();
        expect(d.calls.uploads).toEqual(['Docs/a.txt']);
        expect(d.nodes.get(d.uid('Docs/a.txt'))?.content).toBe('third edit');
        expect(await readFile(d.local('Docs/a.txt'), 'utf8')).toBe('third edit');
    });

    test('an edit here undone while Proton Drive answers with what it undid to: the undo uploads, nothing is downloaded over it', async () => {
        const d = await setup();
        const original = { ...d.nodes.get(d.uid('Docs/a.txt'))! };
        await d.editHere('first edit');
        const edited = { ...d.nodes.get(d.uid('Docs/a.txt'))! };
        d.nodes.set(original.uid, original as never); // The server still answers with the version before the edit
        await writeFile(d.local('Docs/a.txt'), 'original'); // and the user undoes the edit here, back to that version
        await utimes(d.local('Docs/a.txt'), new Date(), new Date(Date.now() + 10_000));
        await d.engine.reconcileNow();
        d.nodes.set(edited.uid, edited as never); // Caught up
        d.calls.downloads.length = 0;
        await d.engine.reconcileNow();
        expect(await readFile(d.local('Docs/a.txt'), 'utf8')).toBe('original');
        expect(d.nodes.get(d.uid('Docs/a.txt'))?.content).toBe('original'); // The undo reached Proton Drive
        expect(d.calls.downloads).toEqual([]);
    });

    test('a file made again here, where one it just trashed is still listed, is neither replaced nor bound to the trashed one', async () => {
        const d = await setup();
        const node = { ...d.nodes.get(d.uid('Docs/other.txt'))! };
        await rm(d.local('Docs/other.txt'));
        await d.engine.reconcileNow();
        expect(d.calls.trashed.flat()).toContain(node.uid);
        d.nodes.set(node.uid, node as never); // Still listed, as before the trash
        await writeFile(d.local('Docs/other.txt'), 'made again');
        await d.engine.reconcileNow();
        expect(await readFile(d.local('Docs/other.txt'), 'utf8')).toBe('made again');
        expect(readdirSync(d.local('Docs')).sort()).toEqual(['a.txt', 'other.txt']); // No conflict copy
        expect(stateDb.getItemByPath('Docs/other.txt')?.nodeUid ?? null).not.toBe(node.uid);
        d.nodes.delete(node.uid); // Caught up: in the trash
        await d.engine.reconcileNow();
        expect(await readFile(d.local('Docs/other.txt'), 'utf8')).toBe('made again');
        expect(stateDb.getItemByPath('Docs/other.txt')?.nodeUid).not.toBe(node.uid);
        expect(d.calls.uploads).toContain('Docs/other.txt');
    });

    test('a folder made again here, while what it just trashed from it is still listed, gets none of that back', async () => {
        const d = await setup();
        d.add('Docs/Sub/s.txt', 's');
        await d.engine.reconcileNow();
        expect(await readFile(d.local('Docs/Sub/s.txt'), 'utf8')).toBe('s');
        const before = [d.uid('Docs/Sub'), d.uid('Docs/Sub/s.txt')].map((uid) => ({ ...d.nodes.get(uid)! }));
        await rm(d.local('Docs/Sub'), { recursive: true });
        await d.engine.reconcileNow();
        expect(d.calls.trashed.flat().length).toBeGreaterThan(0);
        for (const n of before) d.nodes.set(n.uid, n as never); // Still listed, as before the trash
        await mkdir(d.local('Docs/Sub'));
        await writeFile(d.local('Docs/Sub/new.txt'), 'new');
        d.calls.downloads.length = 0;
        await d.engine.reconcileNow();
        expect(readdirSync(d.local('Docs/Sub')).sort()).toEqual(['new.txt']);
        expect(d.calls.downloads).toEqual([]);
    });

    test("Keep this computer's version over a change made elsewhere: that change, answered late, isn't downloaded over it", async () => {
        const d = await setup();
        stateDb.updateSettings({ conflictStrategy: 'prompt' });
        const old = d.nodes.get(d.uid('Docs/a.txt'))!;
        const elsewhere = makeMockNode({ uid: old.uid, parentUid: old.parentUid, nameStr: 'a.txt', type: NodeType.File, content: 'edited elsewhere' });
        const theirs = { ...elsewhere, activeRevision: { ...elsewhere.activeRevision!, uid: `${old.uid}~rev9` } };
        d.nodes.set(theirs.uid, theirs as never);
        await writeFile(d.local('Docs/a.txt'), 'edited here');
        await utimes(d.local('Docs/a.txt'), new Date(), new Date(Date.now() + 10_000));
        await d.engine.reconcileNow();
        const [conflict] = stateDb.listConflicts();
        expect(conflict?.localRelPath).toBe('Docs/a.txt');
        await d.engine.resolveConflictManually(conflict!.id, 'keep-local');
        expect(d.nodes.get(d.uid('Docs/a.txt'))?.content).toBe('edited here');
        d.nodes.set(theirs.uid, theirs as never); // The server still answers with the other device's version
        d.calls.downloads.length = 0;
        await d.engine.reconcileNow();
        expect(await readFile(d.local('Docs/a.txt'), 'utf8')).toBe('edited here');
        expect(d.calls.downloads).toEqual([]);
    });

    test('(control) a change made elsewhere after its own uploads still comes down', async () => {
        const d = await setup();
        await d.editHere('first edit');
        const old = d.nodes.get(d.uid('Docs/a.txt'))!;
        const node = makeMockNode({ uid: old.uid, parentUid: old.parentUid, nameStr: 'a.txt', type: NodeType.File, content: 'edited elsewhere' });
        d.nodes.set(node.uid, { ...node, activeRevision: { ...node.activeRevision!, uid: `${old.uid}~rev9` } } as never);
        await d.engine.reconcileNow();
        expect(await readFile(d.local('Docs/a.txt'), 'utf8')).toBe('edited elsewhere');
    });
});
