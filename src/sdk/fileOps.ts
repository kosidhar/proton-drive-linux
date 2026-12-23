import { randomUUID } from 'node:crypto';
import { type BigIntStats, constants as fsConstants, lstatSync } from 'node:fs';
import { type FileHandle, lstat, mkdir, open, rename, unlink, utimes } from 'node:fs/promises';
import path from 'node:path';

import {
    IntegrityError,
    type Logger,
    type NodeEntity,
    NodeType,
    NodeWithSameNameExistsValidationError,
    type ProtonDriveClient,
    type Revision,
} from '@protontech/drive-sdk';
import { isProtonDocument, isProtonSheet } from '@protontech/drive-sdk/internal/nodes/mediaTypes';

import { ensureNoSymlinkDir, findSymlinkInPath, SymlinkPathError } from '../sync/localPath';
import { moveWithoutReplacing } from '../sync/localMove';
import { downloadPlaces } from './downloadPlaces';
import { getName, quotedName } from './node';

export const THIRD_PARTY_DISCLOSURE = 'This is a third-party application not officially supported by Proton.';
export const DEFAULT_APP_VERSION = process.env.PROTON_DRIVE_APP_VERSION || 'external-drive-ubuntu_sync@0.1.0-alpha';
export const DEFAULT_SDK_VERSION = 'js@0.0.1';
export const DEFAULT_CLIENT_UID_PREFIX = 'ubuntu-sync';

const MIME_BY_EXT: Record<string, string> = {
    '.txt': 'text/plain',
    '.md': 'text/markdown',
    '.json': 'application/json',
    '.pdf': 'application/pdf',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.mp4': 'video/mp4',
    '.mkv': 'video/x-matroska',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.zip': 'application/zip',
    '.tar': 'application/x-tar',
    '.gz': 'application/gzip',
    '.csv': 'text/csv',
    '.html': 'text/html',
    '.css': 'text/css',
    '.js': 'text/javascript',
    '.ts': 'text/typescript',
    '.py': 'text/x-python',
    '.sh': 'application/x-sh',
};

export function detectMediaType(localPath: string): string {
    const ext = path.extname(localPath).toLowerCase();
    if (MIME_BY_EXT[ext]) {
        return MIME_BY_EXT[ext];
    }
    const bunType = Bun.file(localPath).type;
    if (bunType && bunType !== 'application/octet-stream') {
        return bunType.split(';')[0]!.trim();
    }
    return 'application/octet-stream';
}

export async function computeLocalFileSha1(localPath: string): Promise<string> {
    const file = Bun.file(localPath);
    const hasher = new Bun.CryptoHasher('sha1');
    const stream = file.stream();
    const reader = stream.getReader();
    while (true) {
        const { done, value } = await reader.read();
        if (done) {
            break;
        }
        if (value) {
            hasher.update(value);
        }
    }
    return hasher.digest('hex');
}

export function isUnsupportedRemoteNode(node: NodeEntity): boolean {
    return isProtonDocument(node.mediaType) || isProtonSheet(node.mediaType);
}

// Something else in the same folder of Proton Drive has the name of an item here, which so can't be put there (#763).
// Often a document: on this computer it goes by another name (test.protondoc), so its own looks free
export class NameTakenError extends Error {
    constructor(
        // The item here that can't have its name
        readonly relPath: string,
        holder: NodeEntity,
        options?: ErrorOptions,
    ) {
        const what = isProtonDocument(holder.mediaType)
            ? 'document'
            : isProtonSheet(holder.mediaType)
              ? 'spreadsheet'
              : holder.type === NodeType.Folder
                ? 'folder'
                : 'file';
        super(`Proton Drive has a ${what} called ${quotedName(path.posix.basename(relPath))} in the same place. Rename one of them`, options);
        this.name = 'NameTakenError';
    }
}

export type UploadCollisionMode = 'new-revision' | 'rename' | 'skip';

// The file was written to while an upload read it: what was read may mix two of its versions, so nothing was committed,
// and a later look uploads it as it is then (#325)
export class FileChangedWhileUploadingError extends Error {
    override name = 'FileChangedWhileUploadingError';
    constructor(options?: { cause?: unknown }) {
        super("the file changed while it was uploading, so that upload wasn't kept", options);
    }
}

// The file an upload reads, open once (#325). Closed only once no read of it is under way: the SDK can still be reading
// a stream it gave up on, and nothing reads it after that
interface OpenFile {
    handle: FileHandle;
    closed: boolean;
    reading: Promise<unknown>;
}

async function closeFile(file: OpenFile): Promise<void> {
    file.closed = true;
    await file.reading;
    await file.handle.close().catch(() => {});
}

// Whether the open file was written to since `before`: its size, and modification and change times to the nanosecond.
// Asked of the file read, not of its path, so a file written to and then renamed or deleted as it uploads is caught too:
// a rename or a delete changes its change time as well, and is taken as a change
async function changedSince(file: OpenFile, before: BigIntStats): Promise<boolean> {
    const now = await file.handle.stat({ bigint: true });
    return now.size !== before.size || now.mtimeNs !== before.mtimeNs || now.ctimeNs !== before.ctimeNs;
}

const READ_CHUNK = 1024 * 1024;

// Reads the open file from its start, a chunk at a time, up to the size it had before it was read: one that grows as it
// is read ends there, and is then found changed, never read on and on
async function* chunksOf(file: OpenFile, size: number): AsyncGenerator<Uint8Array> {
    let position = 0;
    while (position < size) {
        if (file.closed) {
            throw new Error('the upload of this file has ended');
        }
        const buffer = new Uint8Array(Math.min(READ_CHUNK, size - position));
        const read = file.handle.read(buffer, 0, buffer.length, position);
        file.reading = read.catch(() => {});
        const { bytesRead } = await read;
        if (bytesRead === 0) {
            return; // Shorter now: found changed
        }
        position += bytesRead;
        yield buffer.subarray(0, bytesRead);
    }
}

async function sha1Of(file: OpenFile, size: number): Promise<string> {
    const hasher = new Bun.CryptoHasher('sha1');
    for await (const chunk of chunksOf(file, size)) {
        hasher.update(chunk);
    }
    return hasher.digest('hex');
}

// The file's bytes for the SDK, ending in an error rather than their end if the file changed since `before`: the SDK
// reads to the end before it commits, so nothing read then is committed (#325). The SDK's own check that what it read
// is what was hashed misses a write both reads saw alike, as one an app stopped halfway through.
function readUnchanged(
    file: OpenFile,
    before: BigIntStats,
    onChanged: () => void,
    beforeCommit: () => void,
    onRefused: (error: unknown) => void,
): ReadableStream<Uint8Array> {
    const chunks = chunksOf(file, Number(before.size));
    return new ReadableStream<Uint8Array>({
        async pull(controller) {
            const { done, value } = await chunks.next();
            if (!done) {
                controller.enqueue(value);
                return;
            }
            if (await changedSince(file, before)) {
                onChanged();
                controller.error(new FileChangedWhileUploadingError());
                return;
            }
            try {
                beforeCommit();
            } catch (error: unknown) {
                onRefused(error);
                controller.error(error);
                return;
            }
            controller.close();
        },
        async cancel() {
            await chunks.return(undefined);
        },
    });
}

export interface UploadResult {
    status: 'uploaded' | 'updated-revision' | 'skipped-identical' | 'skipped';
    nodeUid?: string;
    remoteName: string;
    sha1: string;
    size: number;
    mtimeMs: number;
    // For a new revision: the version Proton Drive answered it had just before, as far as it could be asked (#567)
    replaced?: { sha1: string | null; mtimeMs: number; size: number };
}

type UploadOptions = {
    sdk: ProtonDriveClient;
    logger: Logger;
    parentNode: NodeEntity | string;
    localPath: string;
    // When set, refuses to follow any symbolic link at or above `localPath` inside `rootDir` (#540).
    rootDir?: string;
    remoteName?: string;
    existingNodeUid?: string;
    collisionMode?: UploadCollisionMode;
    onProgress?: (uploadedBytes: number, totalBytes: number) => void;
    // Asked once the file is read to its end, before the SDK can commit it: throws to have nothing committed, the upload
    // failing with what it threw (#331)
    beforeCommit?: () => void;
};

export async function uploadLocalFileToDrive(options: UploadOptions): Promise<UploadResult> {
    const { localPath, rootDir } = options;
    if (rootDir) {
        const relInRoot = path.relative(rootDir, localPath).split(path.sep).join('/');
        const link = findSymlinkInPath(rootDir, relInRoot);
        if (link !== null) {
            throw new SymlinkPathError(rootDir, relInRoot, link);
        }
    }
    if (!(await lstat(localPath)).isFile()) {
        throw new Error(`Not a regular file: ${localPath}`);
    }
    // Read through one open file from here: its stat, its hash and its upload all see the same file, even one renamed
    // or deleted as it uploads (#325). Never a link put there since, nor a pipe to wait on.
    const handle = await open(localPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const file: OpenFile = { handle, closed: false, reading: Promise.resolve() };
    try {
        return await uploadOpenFile(file, options);
    } finally {
        await closeFile(file);
    }
}

async function uploadOpenFile(file: OpenFile, options: UploadOptions): Promise<UploadResult> {
    const { sdk, logger, parentNode, localPath, collisionMode = 'new-revision', onProgress, beforeCommit = () => {} } = options;
    // As it is before anything reads it (#325)
    const before = await file.handle.stat({ bigint: true });
    const st = await file.handle.stat();
    if (!st.isFile()) {
        throw new Error(`Not a regular file: ${localPath}`);
    }
    const expectedSha1 = await sha1Of(file, Number(before.size));
    const mediaType = detectMediaType(localPath);
    const mtimeMs = st.mtimeMs || Date.now();

    let targetName = options.remoteName ?? path.basename(localPath);
    let revisionTargetNodeUid = options.existingNodeUid;
    let replaced: UploadResult['replaced'];

    if (revisionTargetNodeUid) {
        try {
            const existing = await sdk.getNode(revisionTargetNodeUid);
            const existingSha1 = existing.activeRevision?.claimedDigests?.sha1;
            replaced = {
                sha1: existingSha1 ?? null,
                mtimeMs: (existing.activeRevision?.claimedModificationTime ?? existing.modificationTime).getTime(),
                size: existing.activeRevision?.claimedSize ?? 0,
            };
            if (existingSha1 && existingSha1 === expectedSha1) {
                return {
                    status: 'skipped-identical',
                    nodeUid: existing.uid,
                    remoteName: getName(existing),
                    sha1: expectedSha1,
                    size: st.size,
                    mtimeMs,
                };
            }
        } catch {
            revisionTargetNodeUid = undefined;
        }
    }

    const metadata = {
        mediaType,
        expectedSize: st.size,
        expectedSha1,
        modificationTime: new Date(mtimeMs),
    };

    while (true) {
        let changed = false;
        let refused: { error: unknown } | null = null;
        try {
            const uploader = revisionTargetNodeUid
                ? await sdk.getFileRevisionUploader(revisionTargetNodeUid, metadata)
                : await sdk.getFileUploader(parentNode, targetName, metadata);

            const controller = await uploader.uploadFromStream(
                readUnchanged(
                    file,
                    before,
                    () => (changed = true),
                    beforeCommit,
                    (error) => (refused = { error }),
                ),
                [],
                onProgress
                    ? (uploadedBytes: number) => {
                          onProgress(Math.min(uploadedBytes, st.size), st.size);
                      }
                    : undefined,
            );

            const completionResult = await controller.completion();
            const uploadedNodeUid =
                completionResult && typeof completionResult === 'object' && 'nodeUid' in completionResult
                    ? String((completionResult as { nodeUid: string }).nodeUid)
                    : revisionTargetNodeUid;

            return {
                status: revisionTargetNodeUid ? 'updated-revision' : 'uploaded',
                nodeUid: uploadedNodeUid,
                remoteName: targetName,
                sha1: expectedSha1,
                size: st.size,
                mtimeMs,
                ...(revisionTargetNodeUid && replaced ? { replaced } : {}),
            };
        } catch (error: unknown) {
            // Refused before the commit by beforeCommit, as it threw, whatever the SDK made of it (#331)
            if (refused !== null) {
                throw (refused as { error: unknown }).error;
            }
            // Refused by the SDK as not what was hashed (#325): written to meanwhile, if the file says so
            if (changed || (error instanceof IntegrityError && (await changedSince(file, before)))) {
                // Gone from its path meanwhile, deleted or moved: said so, as a file gone before it was read is, for the
                // caller to judge as it always has
                const gone = await lstat(localPath).then(
                    () => null,
                    (e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? e : null),
                );
                if (gone) {
                    throw gone;
                }
                throw error instanceof FileChangedWhileUploadingError ? error : new FileChangedWhileUploadingError({ cause: error });
            }
            if (!(error instanceof NodeWithSameNameExistsValidationError)) {
                throw error;
            }
            const conflictingUid = error.existingNodeUid;
            if (!conflictingUid) {
                throw error;
            }

            const existingNode = await sdk.getNode(conflictingUid);
            const existingSha1 = existingNode.activeRevision?.claimedDigests?.sha1;
            if (existingSha1 && existingSha1 === expectedSha1) {
                logger.debug(`Skipping upload for ${targetName}: remote SHA1 matches local SHA1`);
                return {
                    status: 'skipped-identical',
                    nodeUid: existingNode.uid,
                    remoteName: getName(existingNode),
                    sha1: expectedSha1,
                    size: st.size,
                    mtimeMs,
                };
            }

            if (collisionMode === 'skip') {
                return {
                    status: 'skipped',
                    nodeUid: existingNode.uid,
                    remoteName: getName(existingNode),
                    sha1: expectedSha1,
                    size: st.size,
                    mtimeMs,
                };
            }

            if (collisionMode === 'rename') {
                targetName = await sdk.getAvailableName(parentNode, targetName, NodeType.File);
                revisionTargetNodeUid = undefined;
                continue;
            }

            // Never over a document, nor a folder
            if (isUnsupportedRemoteNode(existingNode) || existingNode.type !== NodeType.File) {
                const relPath = options.rootDir ? path.relative(options.rootDir, localPath).split(path.sep).join('/') : targetName;
                throw new NameTakenError(relPath, existingNode, { cause: error });
            }

            // Default: create a new revision on the existing file node
            revisionTargetNodeUid = conflictingUid;
        }
    }
}

export interface DownloadResult {
    // skipped-changed: beforePlacing said no, and the local file was left as it is
    status: 'downloaded' | 'skipped-unsupported' | 'skipped-identical' | 'skipped-changed';
    localPath: string;
    sha1?: string;
    size: number;
    mtimeMs: number;
    // Downloaded only: the placed file's ctime, as seen just after it was placed, when it was still what was downloaded
    // (the same file, size and mtime as just before placing). Unset when something wrote it in between (#199): its
    // content is then not what the sha1 says, and the caller has it looked at again
    ctimeMs?: number;
}

export async function downloadDriveNodeToLocal(options: {
    sdk: ProtonDriveClient;
    logger: Logger;
    remoteNode: NodeEntity;
    localPath: string;
    // When set, refuses to follow or traverse any symbolic link at or above `localPath` inside `rootDir` (#540).
    rootDir?: string;
    revision?: Revision;
    onProgress?: (downloadedBytes: number, totalBytes: number) => void;
    // Asked once the download is complete, just before it replaces what is at localPath: false leaves that as it is
    beforePlacing?: () => Promise<boolean>;
    // A new file: placed only where nothing is, never over what was saved there while it downloaded (skipped-changed)
    // (#575)
    noReplace?: boolean;
    // An app or the user waits for it (see downloadRevisionToFile)
    forApp?: boolean;
    // Asked once it is known that something has to be downloaded, before anything is made for it: throws to refuse it
    beforeDownload?: () => Promise<void>;
    // Stops the download: its reason is what is thrown
    signal?: AbortSignal;
}): Promise<DownloadResult> {
    const { sdk, logger, remoteNode, localPath, rootDir, onProgress } = options;

    if (isUnsupportedRemoteNode(remoteNode)) {
        return {
            status: 'skipped-unsupported',
            localPath,
            size: 0,
            mtimeMs: Date.now(),
        };
    }

    const revision = options.revision ?? remoteNode.activeRevision;
    if (!revision) {
        throw new Error(`Remote file ${quotedName(getName(remoteNode))} (${remoteNode.uid}) has no active revision`);
    }
    const expectedSha1 = revision.claimedDigests?.sha1;

    const relInRoot = rootDir ? path.relative(rootDir, localPath).split(path.sep).join('/') : null;
    if (rootDir && relInRoot !== null) {
        const link = findSymlinkInPath(rootDir, relInRoot);
        if (link !== null) {
            throw new SymlinkPathError(rootDir, relInRoot, link);
        }
    }

    // Check if local file already exists with identical SHA1 (lstat: never follow a symlink)
    const existingStat = await lstat(localPath).catch(() => null);
    if (existingStat?.isSymbolicLink()) {
        throw new SymlinkPathError(rootDir ?? path.dirname(localPath), relInRoot ?? path.basename(localPath), relInRoot ?? path.basename(localPath));
    }
    if (existingStat && existingStat.isFile() && expectedSha1) {
        const currentSha1 = await computeLocalFileSha1(localPath).catch(() => '');
        if (currentSha1 === expectedSha1) {
            return {
                status: 'skipped-identical',
                localPath,
                sha1: expectedSha1,
                size: existingStat.size,
                mtimeMs: existingStat.mtimeMs,
            };
        }
    }

    await options.beforeDownload?.();

    const parentDir = path.dirname(localPath);
    if (rootDir && relInRoot !== null) {
        const parentRel = path.posix.dirname(relInRoot);
        await ensureNoSymlinkDir(rootDir, parentRel === '.' ? '' : parentRel);
    } else {
        await mkdir(parentDir, { recursive: true });
    }

    const tempPath = path.join(parentDir, `.proton-drive-tmp-${process.pid}-${randomUUID()}`);
    const downloaded = await downloadRevisionToFile({ sdk, logger, remoteNode, revision, filePath: tempPath, forApp: options.forApp, onProgress, signal: options.signal });
    // Its time is set, and it is looked at, before it is placed: what it is then is what was downloaded. Set after, a
    // write between the placing and the setting would get the cloud's time and pass for the download (#199). Before
    // beforePlacing too: between its check that the file here is unchanged and the placing, nothing may wait, or a
    // save there would be overwritten
    let placing: Awaited<ReturnType<typeof lstat>>;
    try {
        const mtimeDate = new Date(downloaded.mtimeMs);
        await utimes(tempPath, mtimeDate, mtimeDate).catch(() => {});
        placing = await lstat(tempPath);
    } catch (error) {
        await unlink(tempPath).catch(() => {});
        throw error;
    }
    if (options.beforePlacing && !(await options.beforePlacing().catch(() => false))) {
        await unlink(tempPath).catch(() => {});
        return { status: 'skipped-changed', localPath, size: 0, mtimeMs: 0 };
    }
    if (rootDir && relInRoot !== null) {
        const link = findSymlinkInPath(rootDir, relInRoot);
        if (link !== null) {
            await unlink(tempPath).catch(() => {});
            throw new SymlinkPathError(rootDir, relInRoot, link);
        }
    } else if (lstatSync(localPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
        await unlink(tempPath).catch(() => {});
        throw new SymlinkPathError(path.dirname(localPath), path.basename(localPath), path.basename(localPath));
    }
    try {
        if (!options.noReplace) {
            await rename(tempPath, localPath);
        } else if (!moveWithoutReplacing(tempPath, localPath)) {
            await unlink(tempPath).catch(() => {});
            return { status: 'skipped-changed', localPath, size: 0, mtimeMs: 0 };
        }
    } catch (error) {
        logger.error(`Failed downloading ${quotedName(getName(remoteNode))} to ${localPath}`, error);
        await unlink(tempPath).catch(() => {});
        throw error;
    }

    const finalStat = await lstat(localPath);
    return {
        status: 'downloaded',
        localPath,
        sha1: downloaded.sha1,
        size: placing.size,
        mtimeMs: placing.mtimeMs,
        ctimeMs: isSameFileAs(finalStat, placing) ? finalStat.ctimeMs : undefined,
    };
}

// Whether a file looked at again is still the one looked at before, unwritten as far as its size and mtime tell (a
// write that keeps both, and puts the old mtime back, can't be told from here)
export function isSameFileAs(
    now: { dev: number; ino: number; size: number; mtimeMs: number },
    before: { dev: number; ino: number; size: number; mtimeMs: number },
): boolean {
    return now.dev === before.dev && now.ino === before.ino && now.size === before.size && now.mtimeMs === before.mtimeMs;
}

// Downloads a revision of a file into exactly `filePath`, a new file it creates, and checks it against the SHA1 the
// revision claims (when verified), without putting it anywhere: the caller places it. `onStart` is called once the
// content has started coming. Returns its SHA1 (the claimed one when there is one, as the records keep it), its size,
// and the modified time the cloud gives it, for the caller to set once it is placed. On any failure the file goes and
// the error is thrown.
export async function downloadRevisionToFile(options: {
    sdk: ProtonDriveClient;
    logger: Logger;
    remoteNode: NodeEntity;
    filePath: string;
    revision?: Revision;
    // An app or the user waits for it: it goes before the sync's own (see DownloadPlaces)
    forApp?: boolean;
    onStart?: () => void;
    onProgress?: (downloadedBytes: number, totalBytes: number) => void;
    // Stops the download: its reason is what is thrown
    signal?: AbortSignal;
}): Promise<{ sha1: string; size: number; mtimeMs: number }> {
    const { sdk, logger, remoteNode, filePath, forApp = false, onStart, onProgress, signal } = options;
    if (isUnsupportedRemoteNode(remoteNode)) {
        throw new Error(`${quotedName(getName(remoteNode))} is a Proton Docs or Sheets document, which only opens on the web`);
    }
    const revision = options.revision ?? remoteNode.activeRevision;
    if (!revision) {
        throw new Error(`Remote file ${quotedName(getName(remoteNode))} (${remoteNode.uid}) has no active revision`);
    }
    const expectedSha1 = revision.claimedDigests?.sha1;
    const sha1Verified = Boolean(revision.claimedDigests?.sha1Verified);
    const expectedSize = revision.claimedSize ?? 0;
    const claimedMtime = revision.claimedModificationTime ?? remoteNode.modificationTime;
    const mtimeMs = claimedMtime instanceof Date ? claimedMtime.getTime() : Date.now();

    // The file first: a downloader holds one of the SDK's few download slots until its download ends, so it is asked
    // for only once there is a file to download into (a file that can't be opened would otherwise keep the slot for
    // ever, and enough of those stop every download). Failing after this, the file goes again (see the catch).
    const writer = Bun.file(filePath).writer();

    const writableStream: WritableStream = {
        // @ts-expect-error Bun FileSink writer compatibility with WritableStream
        getWriter: () => writer,
        close: async () => {
            await writer.end();
        },
        abort: async () => {
            await writer.end();
            await unlink(filePath).catch(() => {});
        },
        locked: false,
    };

    let givePlaceBack: (() => void) | undefined;
    try {
        givePlaceBack = await downloadPlaces(sdk).take({ forApp, size: revision.claimedSize ?? revision.storageSize ?? 0 }, signal);
        const downloader = await sdk.getFileRevisionDownloader(revision.uid, signal);
        const controller = downloader.downloadToStream(writableStream, (downloadedBytes) => {
            onProgress?.(downloadedBytes, expectedSize);
        });
        onStart?.();
        await controller.completion();
        givePlaceBack();
        await writer.end();

        const actualSha1 = await computeLocalFileSha1(filePath);
        if (expectedSha1 && actualSha1 !== expectedSha1 && sha1Verified) {
            throw new IntegrityError('Downloaded file SHA1 mismatch', {
                computedSha1: actualSha1,
                expectedSha1,
            });
        }
        return { sha1: expectedSha1 ?? actualSha1, size: (await lstat(filePath)).size, mtimeMs };
    } catch (error) {
        if (!signal?.aborted) {
            logger.error(`Failed downloading ${quotedName(getName(remoteNode))} to ${filePath}`, error);
        }
        try {
            await writer.end(); // closes the file if the stream left it open
        } catch {
            // Closed already
        }
        await unlink(filePath).catch(() => {});
        throw signal?.aborted ? signal.reason : error;
    } finally {
        givePlaceBack?.();
    }
}

export async function ensureRemoteFolder(
    sdk: ProtonDriveClient,
    parentNode: NodeEntity | string,
    folderName: string,
): Promise<NodeEntity> {
    return (await createRemoteFolder(sdk, parentNode, folderName)).node;
}

// Like ensureRemoteFolder, also saying whether the folder was made now (false when one of that name was already there)
export async function createRemoteFolder(
    sdk: ProtonDriveClient,
    parentNode: NodeEntity | string,
    folderName: string,
    relPath = folderName,
): Promise<{ node: NodeEntity; created: boolean }> {
    try {
        return { node: await sdk.createFolder(parentNode, folderName), created: true };
    } catch (error: unknown) {
        if (error instanceof NodeWithSameNameExistsValidationError && error.existingNodeUid) {
            const existing = await sdk.getNode(error.existingNodeUid);
            // Never one in the Proton Drive trash (it holds its name there, say): syncing against it would bring its
            // contents back from the trash, and the next pass remove them again (#165). Nor a file: recorded as the
            // folder, a local delete of the folder would trash that file. Refused instead: what was to go in it stays
            // where it is, unrecorded. A pass or the watcher tries again later; a journalled move into it is given up on
            // after its tries, and the move is undone here (see #170)
            if (existing.trashTime) {
                throw new Error(`${folderName} can't be made in Proton Drive yet: an item in its trash still holds the name`, {
                    cause: error,
                });
            }
            if (existing.type !== NodeType.Folder) {
                throw new NameTakenError(relPath, existing, { cause: error });
            }
            return { node: existing, created: false };
        }
        throw error;
    }
}

export async function listFolderChildren(sdk: ProtonDriveClient, folderNode: NodeEntity | string): Promise<NodeEntity[]> {
    const children: NodeEntity[] = [];
    for await (const child of sdk.iterateFolderChildren(folderNode)) {
        if (!child.trashTime) {
            children.push(child);
        }
    }
    return children;
}
