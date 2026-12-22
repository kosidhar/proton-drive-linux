// #567, reported with the first three tests below
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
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
