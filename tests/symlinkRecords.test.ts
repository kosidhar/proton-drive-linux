// #578: since #559 (#540) a symbolic link inside the sync folder is skipped, never followed. A user who synced through a
// link before that keeps the records a sync made through it: the folder or file behind the link read as synced, and once
// the link was removed or replaced, those records read as the user deleting what was synced, which trashed the cloud
// copies. The first time the engine sees a link at a recorded path, or above one, it drops those records and touches
// nothing else: what Proton Drive has there is then new to this computer, and nothing of it is trashed.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { lstatSync, readdirSync, readFileSync, readlinkSync, renameSync, symlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { ProtonDriveSyncEngine } from '../src/sync/syncEngine';
import { SyncStateDatabase } from '../src/sync/syncStateDb';
import { roomyDisk, uploadAtOnce } from './helpers/engineOptions';
import { makeMockDrive } from './helpers/mockDrive';

describe('records a sync before #559 made through a symbolic link (#578)', () => {
    let tempDir: string;
    let stateDb: SyncStateDatabase;

    beforeEach(async () => {
        tempDir = await mkdtemp(path.join(tmpdir(), 'protondrive-link-records-'));
        stateDb = new SyncStateDatabase(path.join(tempDir, 'state.sqlite'));
        stateDb.updateSettings({ syncDir: path.join(tempDir, 'ProtonDrive'), notificationsEnabled: false });
    });

    afterEach(async () => {
        stateDb.close();
        await rm(tempDir, { recursive: true, force: true });
    });

    // Everything under dir but the database, each link with where it leads and each file with its content
    const snapshot = (dir: string): string[] => {
        const out: string[] = [];
        const walk = (cur: string) => {
            for (const name of readdirSync(cur).sort()) {
                const full = path.join(cur, name);
                if (cur === tempDir && name.startsWith('state.sqlite')) continue;
                const st = lstatSync(full);
                const rel = path.relative(dir, full);
                if (st.isSymbolicLink()) {
                    out.push(`${rel} -> ${readlinkSync(full)}`);
                } else if (st.isDirectory()) {
                    out.push(`${rel}/`);
                    walk(full);
                } else {
                    out.push(`${rel}: ${readFileSync(full, 'utf8')}`);
                }
            }
        };
        walk(dir);
        return out;
    };

    for (const layout of ['plain', 'virtual'] as const) {
        describe(`${layout} layout`, () => {
            // A user who synced Shared/Sub (a folder) and Shared/note.txt (a file) through links before #559: a sync made
            // their records, and their content is behind the links, outside the root. `pinned`: the whole drive is
            // marked Always keep, as a fresh install's first sync marks it. The engine returned is the upgraded one,
            // not started yet.
            const upgrade = async (opts: { pinned: boolean; signedIn?: () => boolean }) => {
                if (layout === 'virtual') stateDb.setMeta('driveLayout', 'virtual');
                const backingDir = path.join(tempDir, 'files');
                const root = layout === 'virtual' ? backingDir : stateDb.getSettings().syncDir;
                const drive = makeMockDrive({ slashFreeUids: true });
                const makeEngine = (signedIn: () => boolean) =>
                    new ProtonDriveSyncEngine(drive.sdk, drive.eventsManager, { isLoggedIn: signedIn }, stateDb, drive.logger, {
                        ...uploadAtOnce,
                        ...roomyDisk,
                        ...(layout === 'virtual' ? { backingDir } : {}),
                        moveToDesktopTrash: async () => false,
                        forgetFailedThumbnail: async () => {},
                    });

                await mkdir(path.join(root, 'Shared', 'Sub'), { recursive: true });
                for (const name of ['a.txt', 'b.txt', 'c.txt']) {
                    await writeFile(path.join(root, 'Shared', 'Sub', name), `cloud ${name}`);
                }
                await writeFile(path.join(root, 'Shared', 'keep.txt'), 'keep');
                await writeFile(path.join(root, 'Shared', 'note.txt'), 'note');
                const before = makeEngine(() => true);
                if (opts.pinned) before.availability.setPin(drive.root.uid, 'pinned', false);
                await before.reconcileNow();
                await before.stop();
                expect(drive.calls.uploads.sort()).toEqual([
                    'Shared/Sub/a.txt',
                    'Shared/Sub/b.txt',
                    'Shared/Sub/c.txt',
                    'Shared/keep.txt',
                    'Shared/note.txt',
                ]);
                expect(stateDb.getItemsUnder('Shared/Sub').map((i) => i.localRelPath)).toEqual([
                    'Shared/Sub',
                    'Shared/Sub/a.txt',
                    'Shared/Sub/b.txt',
                    'Shared/Sub/c.txt',
                ]);

                // The content goes behind links, as it was before #559: the records stay as that sync left them
                const target = path.join(tempDir, 'Photos');
                const noteTarget = path.join(tempDir, 'note.txt');
                await rename(path.join(root, 'Shared', 'Sub'), target);
                await symlink(target, path.join(root, 'Shared', 'Sub'));
                await rename(path.join(root, 'Shared', 'note.txt'), noteTarget);
                await symlink(noteTarget, path.join(root, 'Shared', 'note.txt'));
                drive.calls.uploads.length = 0;

                const engine = makeEngine(opts.signedIn ?? (() => true));
                const local = (rel: string) => path.join(root, rel);
                const handleLocal = (rel: string) =>
                    (engine as unknown as { handleLocalFileChange(rel: string): Promise<void> }).handleLocalFileChange(rel);
                const cloudPath = (uid: string): string => {
                    const node = drive.nodes.get(uid);
                    if (!node || uid === drive.root.uid || !node.parentUid) return '';
                    const parent = cloudPath(node.parentUid);
                    return parent ? `${parent}/${drive.nameOf(node)}` : drive.nameOf(node);
                };
                const cloudHas = (rel: string) => [...drive.nodes.keys()].some((uid) => cloudPath(uid) === rel);
                return { ...drive, engine, root, target, noteTarget, local, handleLocal, cloudHas };
            };

            // What the disk holds once the engine has seen the links: in the virtual drive's store they are removed (#588),
            // never what they point to; elsewhere they stay as they are
            // and Proton Drive's items show there again (downloaded where kept here), so only what is outside it is compared
            const afterStoreLinks = (lines: string[]) => (layout === 'virtual' ? lines.filter((l) => !l.startsWith('files/')) : lines);

            const cloudItems = ['Shared/Sub', 'Shared/Sub/a.txt', 'Shared/Sub/b.txt', 'Shared/Sub/c.txt', 'Shared/note.txt'];

            for (const pinned of [false, true]) {
                test(`a pass and a change through the link upload nothing, drop its records, change nothing anywhere, and the links show no state${pinned ? ' (the whole drive kept here)' : ''}`, async () => {
                    const d = await upgrade({ pinned });
                    await writeFile(path.join(d.target, 'a.txt'), 'edited through the link');
                    const disk = snapshot(tempDir);

                    // The edit reported first, then a pass, then the edit again
                    await d.handleLocal('Shared/Sub/a.txt');
                    await d.handleLocal('Shared/Sub');
                    await d.handleLocal('Shared/note.txt');
                    await d.engine.reconcileNow();
                    await d.handleLocal('Shared/Sub/a.txt');

                    expect(d.calls.uploads).toEqual([]);
                    expect(d.calls.trashed).toEqual([]);
                    expect(cloudItems.filter((rel) => !d.cloudHas(rel))).toEqual([]);
                    expect(afterStoreLinks(snapshot(tempDir))).toEqual(afterStoreLinks(disk));
                    if (layout === 'virtual') {
                        // #588: the drive can't show a link, so it goes from the store: only the link, never what it points
                        // to. Proton Drive's items then show as any do, and Activity says where each link pointed
                        expect(lstatSync(d.local('Shared/Sub'), { throwIfNoEntry: false })?.isSymbolicLink() ?? false).toBe(false);
                        expect(lstatSync(d.local('Shared/note.txt'), { throwIfNoEntry: false })?.isSymbolicLink() ?? false).toBe(false);
                        expect(readFileSync(path.join(d.target, 'a.txt'), 'utf8')).toBe('edited through the link');
                        expect(readFileSync(d.noteTarget, 'utf8')).toBe('note');
                        const shared = d.engine.itemStates('Shared')!;
                        expect(shared.children.Sub?.availability).toBe(pinned ? 'pinned' : 'online-only');
                        expect(shared.children['note.txt']?.availability).toBe(pinned ? 'pinned' : 'online-only');
                        for (const [link, target] of [
                            ['Shared/Sub', d.target],
                            ['Shared/note.txt', d.noteTarget],
                        ]) {
                            const activity = stateDb.listActivity(50).filter((a) => a.localRelPath === link && a.details.startsWith('Removed'));
                            expect([link, activity.length]).toEqual([link, 1]);
                            expect(activity[0]!.details).toContain(`"${target}"`);
                        }
                        expect(stateDb.listActivity(50).filter((a) => a.details.startsWith('Not synced'))).toEqual([]);
                        await d.engine.stop();
                        return;
                    }
                    // The records at and under the links are gone; the others stay
                    expect(stateDb.getItemsUnder('Shared/Sub')).toEqual([]);
                    expect(stateDb.getItemByPath('Shared/note.txt')).toBeNull();
                    expect(stateDb.getItemByPath('Shared')).not.toBeNull();
                    expect(stateDb.getItemByPath('Shared/keep.txt')).not.toBeNull();
                    // Nothing reads as synced any more: a link, and what is under it, get no state (no emblem, no actions), even
                    // where the whole drive is kept here (#586)
                    const shared = d.engine.itemStates('Shared')!;
                    expect(shared.children.Sub).toBeNull();
                    expect(shared.children['note.txt']).toBeNull();
                    expect(shared.children['keep.txt']).toEqual({ availability: pinned ? 'pinned' : 'downloaded', transfer: null });
                    expect(d.engine.itemStates('Shared/Sub')).toBeNull();
                    // CLI `status <path>` agrees: a link (and anything under it) is reported as not synced (#590)
                    expect(await d.engine.availabilityOf('Shared/Sub')).toBe('not synced');
                    expect(await d.engine.availabilityOf('Shared/Sub/a.txt')).toBe('not synced');
                    expect(await d.engine.availabilityOf('Shared/note.txt')).toBe('not synced');
                    expect(await d.engine.availabilityOf('Shared/keep.txt')).toBe(pinned ? 'pinned' : 'downloaded');
                    await symlink(d.noteTarget, d.local('Shared/local-only-link.txt'));
                    expect(await d.engine.availabilityOf('Shared/local-only-link.txt')).toBe('not synced');
                    await rm(d.local('Shared/local-only-link.txt'));
                    // Said once per link, in the log and in Activity
                    for (const link of ['Shared/Sub', 'Shared/note.txt']) {
                        const said = d.warnings.filter((w) => w.includes(`"${link}"`) && w.includes('records'));
                        expect([link, said.length]).toEqual([link, 1]);
                        const activity = stateDb.listActivity(50).filter((a) => a.localRelPath === link && a.details.includes('symbolic link'));
                        expect([link, activity.length]).toEqual([link, 1]);
                        expect(activity[0]!.details).toContain('stays in Proton Drive as it is');
                    }
                    await d.engine.stop();
                });
            }

            // #588: a link left in the drive's store after its records went (a version with #578 ran before this one) is
            // found by the next pass and removed: only the link. Nothing is trashed, and the folder shows from Proton Drive.
            test('a link in the store with no records left is removed by the next pass, and nothing is trashed (#588)', async () => {
                const d = await upgrade({ pinned: false });
                const first = d.engine;
                await first.reconcileNow(); // #578: the records go (and in the store, #588, the links)
                await first.stop();
                if (layout === 'virtual') {
                    // As a version with #578 but not #588 left it: the links still there, their records gone
                    await symlink(d.target, d.local('Shared/Sub'));
                }
                expect(stateDb.getItemsUnder('Shared/Sub')).toEqual([]);
                const again = new ProtonDriveSyncEngine(d.sdk, d.eventsManager, { isLoggedIn: () => true }, stateDb, d.logger, {
                    ...uploadAtOnce,
                    ...roomyDisk,
                    ...(layout === 'virtual' ? { backingDir: path.join(tempDir, 'files') } : {}),
                    moveToDesktopTrash: async () => false,
                    forgetFailedThumbnail: async () => {},
                });
                await again.reconcileNow();
                expect(lstatSync(d.local('Shared/Sub'), { throwIfNoEntry: false })?.isSymbolicLink() ?? false).toBe(layout === 'plain');
                expect(readdirSync(d.target).sort()).toEqual(['a.txt', 'b.txt', 'c.txt']);
                expect(d.calls.trashed).toEqual([]);
                expect(d.calls.uploads).toEqual([]);
                if (layout === 'virtual') {
                    expect(again.itemStates('Shared')!.children.Sub?.availability).toBe('online-only');
                }
                await again.stop();
            });

            // #587: what else a sync kept at a path (a conflict waiting for the user, an edit baseline, a cut-short hold, a name
            // hold) goes with the records at and under a link, the first time the link is seen; one under a link with no
            // records too. What isn't under a link stays, and a conflict already settled stays in the history.
            test('conflicts waiting, edit baselines, cut-short and name holds at or under a link are dropped with its records (#587)', async () => {
                const d = await upgrade({ pinned: false });
                const conflict = (rel: string, resolved = false) =>
                    stateDb.recordConflict({
                        localRelPath: rel,
                        nodeUid: `n-${rel}`,
                        localSha1: 'l',
                        remoteSha1: 'r',
                        localMtimeMs: 1,
                        remoteMtimeMs: 2,
                        resolved,
                        resolution: resolved ? 'keep-both' : null,
                    });
                const baseline = (rel: string) =>
                    stateDb.recordEditBaseline({ relPath: rel, nodeUid: `n-${rel}`, parentUid: null, sha1: null, mtimeMs: 1, size: 1 });
                const cutShort = (rel: string) => stateDb.holdCutShort({ relPath: rel, nodeUid: null, size: 1, mtimeMs: 1, detectedAt: 1 });
                const nameHold = (rel: string) => stateDb.holdForName({ relPath: rel, type: 'file', detectedAt: 1 });
                conflict('Shared/Sub/a.txt');
                conflict('Shared/Sub/b.txt', true);
                baseline('Shared/note.txt');
                cutShort('Shared/Sub/b.txt');
                nameHold('Shared/Sub/c.txt');
                // A link with no records, only a conflict waiting under it
                await mkdir(path.join(tempDir, 'Lone'), { recursive: true });
                await writeFile(path.join(tempDir, 'Lone', 'x.txt'), 'x');
                await symlink(path.join(tempDir, 'Lone'), d.local('Shared/Lone'));
                conflict('Shared/Lone/x.txt');
                // Not under a link: stays
                conflict('Shared/keep.txt');
                baseline('Shared/keep.txt');
                cutShort('Shared/keep.txt');

                await d.engine.reconcileNow();

                const waiting = stateDb.listConflicts().map((c) => c.localRelPath);
                expect(waiting).toEqual(['Shared/keep.txt']);
                expect(stateDb.listConflicts(true).map((c) => c.localRelPath).sort()).toEqual(['Shared/Sub/b.txt', 'Shared/keep.txt']);
                expect(stateDb.listEditBaselines().map((b) => b.relPath)).toEqual(['Shared/keep.txt']);
                expect(stateDb.listCutShort().map((c) => c.relPath)).toEqual(['Shared/keep.txt']);
                expect(stateDb.listNameHolds({ kept: true }).map((h) => h.relPath)).toEqual([]);
                expect(d.calls.trashed).toEqual([]);
                expect(d.calls.uploads).toEqual([]);
                await d.engine.stop();
            });

            test('a link above recorded items, with no record of its own, has their records dropped at start', async () => {
                let signedIn = false;
                const d = await upgrade({ pinned: layout === 'plain', signedIn: () => signedIn });
                // All of Shared behind one link, with no record for Shared itself
                await rm(d.local('Shared/Sub'), { force: true }); // the drive's store has none any more (#588)
                await rename(d.target, d.local('Shared/Sub'));
                const sharedTarget = path.join(tempDir, 'Shared');
                await rename(d.local('Shared'), sharedTarget);
                await symlink(sharedTarget, d.local('Shared'));
                stateDb.connection.query("DELETE FROM synced_items WHERE localRelPath = 'Shared'").run();
                const disk = snapshot(tempDir);

                await d.engine.start({ backgroundInitialReconcile: false });

                expect(stateDb.getItemsUnder('Shared')).toEqual([]);
                expect(afterStoreLinks(snapshot(tempDir))).toEqual(afterStoreLinks(disk));
                signedIn = true;
                await rm(d.local('Shared'), { force: true }); // the drive's store has none any more (#588)
                await d.handleLocal('Shared');
                await d.handleLocal('Shared/keep.txt');
                await d.engine.reconcileNow();
                expect(d.calls.trashed).toEqual([]);
                expect(d.calls.uploads).toEqual([]);
                expect(await readFile(path.join(sharedTarget, 'keep.txt'), 'utf8')).toBe('keep');
                await d.engine.stop();
            });

            test('the folder link replaced by a real folder: nothing is trashed, and what Proton Drive has comes back', async () => {
                const d = await upgrade({ pinned: layout === 'plain' });
                await d.engine.reconcileNow(); // the upgraded engine's first pass sees the links
                const target = snapshot(d.target);

                await rm(d.local('Shared/Sub'), { force: true }); // the drive's store has none any more (#588)
                await mkdir(d.local('Shared/Sub'));
                await d.handleLocal('Shared/Sub');
                for (const name of ['a.txt', 'b.txt', 'c.txt']) {
                    await d.handleLocal(`Shared/Sub/${name}`);
                }
                await d.engine.reconcileNow();

                expect(d.calls.trashed).toEqual([]);
                expect(cloudItems.filter((rel) => !d.cloudHas(rel))).toEqual([]);
                expect(snapshot(d.target)).toEqual(target);
                expect(lstatSync(d.local('Shared/Sub')).isDirectory()).toBe(true);
                if (layout === 'plain') {
                    for (const name of ['a.txt', 'b.txt', 'c.txt']) {
                        expect(await readFile(d.local(`Shared/Sub/${name}`), 'utf8')).toBe(`cloud ${name}`);
                    }
                } else {
                    expect(readdirSync(d.local('Shared/Sub'))).toEqual([]);
                    const sub = d.engine.itemStates('Shared/Sub')!;
                    for (const name of ['a.txt', 'b.txt', 'c.txt']) {
                        expect([name, sub.children[name]]).toEqual([name, { availability: 'online-only', transfer: null }]);
                    }
                }
                await d.engine.stop();
            });

            test('the file link removed: nothing is trashed, and the file in Proton Drive stays', async () => {
                const d = await upgrade({ pinned: layout === 'plain' });
                await d.engine.reconcileNow();

                await rm(d.local('Shared/note.txt'), { force: true }); // the drive's store has none any more (#588)
                await d.handleLocal('Shared/note.txt');
                await d.engine.reconcileNow();

                expect(d.calls.trashed).toEqual([]);
                expect(d.cloudHas('Shared/note.txt')).toBe(true);
                expect(await readFile(d.noteTarget, 'utf8')).toBe('note');
                if (layout === 'plain') {
                    expect(await readFile(d.local('Shared/note.txt'), 'utf8')).toBe('note');
                } else {
                    expect(d.engine.itemStates('Shared')!.children['note.txt']).toEqual({ availability: 'online-only', transfer: null });
                }
                await d.engine.stop();
            });

            test('a synced folder and file moved out and linked back while it runs: replacing the links later trashes nothing', async () => {
                const d = await upgrade({ pinned: layout === 'plain' });
                // Put back as they were, synced, before the engine first looks at them
                await rm(d.local('Shared/Sub'), { force: true }); // the drive's store has none any more (#588)
                await rename(d.target, d.local('Shared/Sub'));
                await rm(d.local('Shared/note.txt'), { force: true }); // the drive's store has none any more (#588)
                await rename(d.noteTarget, d.local('Shared/note.txt'));
                await d.engine.reconcileNow();
                expect(stateDb.getItemsUnder('Shared/Sub').length).toBe(4);

                // Moved out of the folder, and linked back in its place, at once (the watcher reports the path once)
                await rename(d.local('Shared/Sub'), d.target);
                await symlink(d.target, d.local('Shared/Sub'));
                await rename(d.local('Shared/note.txt'), d.noteTarget);
                await symlink(d.noteTarget, d.local('Shared/note.txt'));
                await d.handleLocal('Shared/Sub'); // the folder link seen by local change handling
                await d.engine.reconcileNow(); // the file link seen by the pass
                expect(stateDb.getItemsUnder('Shared/Sub')).toEqual([]);
                expect(stateDb.getItemByPath('Shared/note.txt')).toBeNull();

                await rm(d.local('Shared/Sub'), { force: true }); // the drive's store has none any more (#588)
                await mkdir(d.local('Shared/Sub'));
                await rm(d.local('Shared/note.txt'), { force: true }); // the drive's store has none any more (#588)
                for (const rel of ['Shared/Sub', 'Shared/Sub/a.txt', 'Shared/Sub/b.txt', 'Shared/Sub/c.txt', 'Shared/note.txt']) {
                    await d.handleLocal(rel);
                }
                await d.engine.reconcileNow();

                expect(d.calls.trashed).toEqual([]);
                expect(cloudItems.filter((rel) => !d.cloudHas(rel))).toEqual([]);
                expect(await readFile(path.join(d.target, 'a.txt'), 'utf8')).toBe('cloud a.txt');
                expect(await readFile(d.noteTarget, 'utf8')).toBe('note');
                await d.engine.stop();
            });

            // Real files back where the links are, synced, as the engine first sees them: it has looked for links already
            const putBack = async (d: Awaited<ReturnType<typeof upgrade>>) => {
                await rm(d.local('Shared/Sub'), { force: true }); // the drive's store has none any more (#588)
                await rename(d.target, d.local('Shared/Sub'));
                await rm(d.local('Shared/note.txt'), { force: true }); // the drive's store has none any more (#588)
                await rename(d.noteTarget, d.local('Shared/note.txt'));
                await d.engine.reconcileNow();
                expect(stateDb.getItemsUnder('Shared/Sub').length).toBe(4);
                expect(stateDb.getItemByPath('Shared/note.txt')).not.toBeNull();
            };

            test('a delete that reaches the cloud trash once its folder has become a link trashes nothing', async () => {
                const d = await upgrade({ pinned: layout === 'plain' });
                await putBack(d);
                // a.txt deleted here; while Proton Drive is asked about it, its folder is moved out and linked back
                const aUid = stateDb.getItemByPath('Shared/Sub/a.txt')!.nodeUid;
                await rm(d.local('Shared/Sub/a.txt'));
                const sdk = d.sdk as unknown as { getNode(uid: string): Promise<unknown> };
                const getNode = sdk.getNode;
                let linked = false;
                sdk.getNode = async (uid: string) => {
                    if (uid === aUid && !linked) {
                        linked = true;
                        renameSync(d.local('Shared/Sub'), d.target);
                        symlinkSync(d.target, d.local('Shared/Sub'));
                    }
                    return getNode(uid);
                };

                await d.handleLocal('Shared/Sub/a.txt');

                expect(linked).toBe(true);
                expect(d.calls.trashed).toEqual([]);
                expect(d.cloudHas('Shared/Sub/a.txt')).toBe(true);
                expect(stateDb.getItemsUnder('Shared/Sub')).toEqual([]);
                expect(lstatSync(d.local('Shared/Sub'), { throwIfNoEntry: false })?.isSymbolicLink() ?? false).toBe(layout === 'plain');
                await d.engine.stop();
            });

            test('a cloud move followed from a path that is now a link drops its record, so removing the link trashes nothing', async () => {
                const d = await upgrade({ pinned: false });
                d.add('Dest'); // an empty folder in Proton Drive, online only here
                await putBack(d);
                expect(d.engine.remoteIndex.getByPath('Dest')).not.toBeNull();
                // note.txt replaced here by a link to it (its report not handled yet), and moved to Dest in Proton Drive
                const noteUid = stateDb.getItemByPath('Shared/note.txt')!.nodeUid;
                await rename(d.local('Shared/note.txt'), d.noteTarget);
                await symlink(d.noteTarget, d.local('Shared/note.txt'));
                const note = d.nodes.get(noteUid)!;
                d.nodes.set(noteUid, { ...note, parentUid: d.engine.remoteIndex.getByPath('Dest')!.uid });

                // Kept here: Dest comes down, and its note.txt, recorded at the link, is a cloud move to follow
                await d.engine.setAvailability('Dest', 'pin');
                expect(stateDb.getItemByPath('Shared/note.txt')).toBeNull();
                expect(await readFile(d.local('Dest/note.txt'), 'utf8')).toBe('note');

                await rm(d.local('Shared/note.txt'), { force: true }); // the drive's store has none any more (#588)
                await d.handleLocal('Shared/note.txt');
                await d.engine.reconcileNow();

                expect(d.calls.trashed).toEqual([]);
                expect(d.cloudHas('Dest/note.txt')).toBe(true);
                expect(await readFile(d.noteTarget, 'utf8')).toBe('note');
                await d.engine.stop();
            });

            test('upgraded while the daemon was off, the links replaced before its first pass: nothing is trashed', async () => {
                // Started signed out: no pass runs, nor does the watcher, until the user signs in
                let signedIn = false;
                const d = await upgrade({ pinned: layout === 'plain', signedIn: () => signedIn });
                await d.engine.start({ backgroundInitialReconcile: false });

                await rm(d.local('Shared/Sub'), { force: true }); // the drive's store has none any more (#588)
                await mkdir(d.local('Shared/Sub'));
                await rm(d.local('Shared/note.txt'), { force: true }); // the drive's store has none any more (#588)
                signedIn = true;
                // The watcher's first reports, before any pass
                await d.handleLocal('Shared/Sub');
                for (const name of ['a.txt', 'b.txt', 'c.txt']) {
                    await d.handleLocal(`Shared/Sub/${name}`);
                }
                await d.handleLocal('Shared/note.txt');
                expect(d.calls.trashed).toEqual([]);
                await d.engine.reconcileNow();
                await d.engine.waitForRunningLooks();

                expect(d.calls.trashed).toEqual([]);
                expect(cloudItems.filter((rel) => !d.cloudHas(rel))).toEqual([]);
                expect(await readFile(path.join(d.target, 'a.txt'), 'utf8')).toBe('cloud a.txt');
                expect(await readFile(d.noteTarget, 'utf8')).toBe('note');
                if (layout === 'plain') {
                    expect(await readFile(d.local('Shared/Sub/a.txt'), 'utf8')).toBe('cloud a.txt');
                    expect(await readFile(d.local('Shared/note.txt'), 'utf8')).toBe('note');
                }
                await d.engine.stop();
            });
        });
    }
});
