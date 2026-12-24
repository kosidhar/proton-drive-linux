// #325: a file written to while it uploads must not leave a revision mixing two of its versions
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { closeSync, openSync, renameSync, unlinkSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { IntegrityError, NodeType, type ProtonDriveClient } from '@protontech/drive-sdk';
import { FileChangedWhileUploadingError, uploadLocalFileToDrive } from '../src/sdk/fileOps';
import { ProtonDriveSyncEngine } from '../src/sync/syncEngine';
import { SyncStateDatabase } from '../src/sync/syncStateDb';
import { uploadAtOnce } from './helpers/engineOptions';
import { makeMockDrive } from './helpers/mockDrive';
import { makeMockNode } from './helpers/mockNodes';

const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const OLD = 'A'.repeat(64);
const NEW = 'B'.repeat(64);

// An SDK that checks what it read against the size and SHA1 it was given, as the real one does before it commits
// (StreamUploader.verifyIntegrity, SmallFileUploader), and runs `duringRead` as the upload starts to read the file
function checkingSdk(duringRead: () => void) {
    const committed: string[] = [];
    const uploader = (metadata: { expectedSize: number; expectedSha1: string }) => ({
        uploadFromStream: async (stream: ReadableStream<Uint8Array>) => {
            duringRead();
            const read = Buffer.from(await new Response(stream).arrayBuffer());
            return {
                completion: async () => {
                    if (read.length !== metadata.expectedSize) {
                        throw new IntegrityError('Some file data failed to upload. Please try again.');
                    }
                    if (createHash('sha1').update(read).digest('hex') !== metadata.expectedSha1) {
                        throw new IntegrityError('The uploaded file does not match the original. Please try again.');
                    }
                    committed.push(read.toString('utf8'));
                    return { nodeUid: 'vol~f' };
                },
            };
        },
    });
    const sdk = {
        getNode: async () => makeMockNode({ uid: 'vol~f', parentUid: 'vol~root', nameStr: 'f.txt', type: NodeType.File, content: 'cloud' }),
        getFileRevisionUploader: async (_uid: string, metadata: { expectedSize: number; expectedSha1: string }) => uploader(metadata),
        getFileUploader: async (_parent: unknown, _name: string, metadata: { expectedSize: number; expectedSha1: string }) => uploader(metadata),
    };
    return { sdk: sdk as unknown as ProtonDriveClient, committed };
}

describe('uploadLocalFileToDrive and a file written to while it uploads (#325)', () => {
    let dir: string;
    let file: string;
    beforeEach(async () => {
        dir = await mkdtemp(path.join(tmpdir(), 'protondrive-torn-'));
        file = path.join(dir, 'f.txt');
        writeFileSync(file, OLD);
        const past = new Date(Date.now() - 3_600_000); // So that a write as it uploads changes its time
        utimesSync(file, past, past);
    });
    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });
    const upload = (sdk: ProtonDriveClient) =>
        uploadLocalFileToDrive({ sdk, logger: logger as never, parentNode: 'vol~root', localPath: file, existingNodeUid: 'vol~f' });

    test('one rewritten in place as it is read, half old and half new, is not committed', async () => {
        const { sdk, committed } = checkingSdk(() => {
            const fd = openSync(file, 'r+');
            writeSync(fd, NEW.slice(0, 32), 0); // An app's write, half done
            closeSync(fd);
        });
        await expect(upload(sdk)).rejects.toBeInstanceOf(FileChangedWhileUploadingError);
        expect(committed).toEqual([]);
    });

    test('one written to as it uploads is not committed, even when what it read matches what it hashed', async () => {
        // A write that both reads saw the same way, as when an app stops halfway through writing it: the bytes alone
        // can't tell, the file's times can
        const { sdk, committed } = checkingSdk(() => writeFileSync(file, OLD));
        await expect(upload(sdk)).rejects.toBeInstanceOf(FileChangedWhileUploadingError);
        expect(committed).toEqual([]);
    });

    test('one replaced by another file as it uploads is not committed', async () => {
        const { sdk, committed } = checkingSdk(() => {
            writeFileSync(`${file}.tmp`, OLD);
            renameSync(`${file}.tmp`, file); // A save through a temporary file
        });
        await expect(upload(sdk)).rejects.toBeInstanceOf(FileChangedWhileUploadingError);
        expect(committed).toEqual([]);
    });

    test('one written to and then deleted before it was read to the end is not committed', async () => {
        // The file read is asked, not its path: gone from its path, it still says it was written to
        const { sdk, committed } = checkingSdk(() => {
            writeFileSync(file, OLD);
            unlinkSync(file);
        });
        await expect(upload(sdk)).rejects.toMatchObject({ code: 'ENOENT' }); // Gone, as one deleted before it was read
        expect(committed).toEqual([]);
    });

    test('one growing as it is read is read no further than its size before, and is not committed', async () => {
        let read = 0;
        const { sdk, committed } = checkingSdk(() => {});
        const growing = {
            ...(sdk as unknown as Record<string, unknown>),
            getFileRevisionUploader: async () => ({
                uploadFromStream: async (stream: ReadableStream<Uint8Array>) => {
                    const reader = stream.getReader();
                    try {
                        while (true) {
                            writeFileSync(file, 'x'.repeat(1024), { flag: 'a' }); // Appended faster than it is read
                            const { done, value } = await reader.read();
                            if (done) break;
                            read += value.length;
                        }
                    } catch (error) {
                        return { completion: async () => Promise.reject(error) };
                    }
                    return { completion: async () => committed.push('committed') };
                },
            }),
        } as unknown as ProtonDriveClient;
        await expect(upload(growing)).rejects.toBeInstanceOf(FileChangedWhileUploadingError);
        expect(read).toBe(OLD.length);
        expect(committed).toEqual([]);
    });

    test('beforeCommit, asked once it is read to its end, can refuse it: nothing is committed (#331)', async () => {
        const { sdk, committed } = checkingSdk(() => {});
        let asked = 0;
        const refusal = new Error('held as cut short');
        const error = await uploadLocalFileToDrive({
            sdk,
            logger: logger as never,
            parentNode: 'vol~root',
            localPath: file,
            existingNodeUid: 'vol~f',
            beforeCommit: () => {
                asked += 1;
                throw refusal;
            },
        }).catch((e: unknown) => e);
        expect(error).toBe(refusal);
        expect(asked).toBe(1);
        expect(committed).toEqual([]);
    });

    test('one left alone uploads as before', async () => {
        const { sdk, committed } = checkingSdk(() => {});
        const result = await upload(sdk);
        expect(result.status).toBe('updated-revision');
        expect(committed).toEqual([OLD]);
    });

    test("the SDK's own refusal stays as it is when the file didn't change", async () => {
        // A refusal the file can't explain (say, a disk read gone wrong) is not taken for a change
        const { sdk } = checkingSdk(() => {});
        const failing = {
            ...(sdk as unknown as Record<string, unknown>),
            getFileRevisionUploader: async () => ({
                uploadFromStream: async (stream: ReadableStream<Uint8Array>) => {
                    await new Response(stream).arrayBuffer();
                    return {
                        completion: async () => {
                            throw new IntegrityError('The uploaded file does not match the original. Please try again.');
                        },
                    };
                },
            }),
        } as unknown as ProtonDriveClient;
        const error = await upload(failing).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(IntegrityError);
        expect(error).not.toBeInstanceOf(FileChangedWhileUploadingError);
    });
});

describe('a sync pass meeting a file written to while it uploads (#325)', () => {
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

    test('keeps the cloud copy whole, takes it for no failure, and uploads the finished file next time', async () => {
        const drive = makeMockDrive();
        const engine = new ProtonDriveSyncEngine(drive.sdk, drive.eventsManager, { isLoggedIn: () => true }, stateDb, drive.logger, uploadAtOnce);
        engines.push(engine);
        drive.add('Docs/a.txt', OLD);
        engine.availability.setPin(drive.root.uid, 'pinned', false);
        await engine.start();
        const local = path.join(stateDb.getSettings().syncDir, 'Docs/a.txt');
        const node = drive.uid('Docs/a.txt');

        await writeFile(local, 'C'.repeat(64));
        await utimes(local, new Date(), new Date(Date.now() + 5_000));
        drive.duringUploadRead(() => {
            const fd = openSync(local, 'r+');
            writeSync(fd, NEW.slice(0, 32), 0); // Rewritten as it uploads, half done
            closeSync(fd);
        });
        await engine.reconcileNow();
        expect(drive.nodes.get(node)?.content).toBe(OLD); // Nothing mixed was committed
        expect(stateDb.getItemByPath('Docs/a.txt')?.localSha1).not.toBe(createHash('sha1').update(NEW.slice(0, 32) + 'C'.repeat(32)).digest('hex'));
        expect(stateDb.listActivity(20).filter((entry) => entry.action === 'error')).toEqual([]);
        expect(engine.getStatus()).toMatchObject({ state: 'idle', lastError: null, keepsChanging: null });

        // The app finishes writing: the next pass, with no wait, uploads the whole new file
        await writeFile(local, NEW);
        await utimes(local, new Date(), new Date(Date.now() + 10_000));
        await engine.reconcileNow();
        expect(drive.nodes.get(node)?.content).toBe(NEW);
        expect(await readFile(local, 'utf8')).toBe(NEW);
        expect(stateDb.getItemByPath('Docs/a.txt')?.syncStatus).toBe('synced');
    });

    test('one written to through the next upload too gets there from a copy, as it was then (#702)', async () => {
        const drive = makeMockDrive();
        const engine = new ProtonDriveSyncEngine(drive.sdk, drive.eventsManager, { isLoggedIn: () => true }, stateDb, drive.logger, uploadAtOnce);
        engines.push(engine);
        drive.add('Docs/a.txt', OLD);
        engine.availability.setPin(drive.root.uid, 'pinned', false);
        await engine.start();
        const local = path.join(stateDb.getSettings().syncDir, 'Docs/a.txt');
        await writeFile(local, 'C'.repeat(64));
        await utimes(local, new Date(), new Date(Date.now() + 5_000));
        const rewrite = () => {
            const fd = openSync(local, 'r+');
            writeSync(fd, NEW.slice(0, 32), 0);
            closeSync(fd);
        };
        drive.duringUploadRead(rewrite);
        await engine.reconcileNow();
        expect(drive.nodes.get(drive.uid('Docs/a.txt'))?.content).toBe(OLD);
        const between = await readFile(local, 'utf8');
        drive.duringUploadRead(() => writeFileSync(local, NEW));
        await engine.reconcileNow();
        expect(drive.nodes.get(drive.uid('Docs/a.txt'))?.content).toBe(between);
        await engine.reconcileNow();
        expect(drive.nodes.get(drive.uid('Docs/a.txt'))?.content).toBe(NEW); // And what it became, after that
    });
});
