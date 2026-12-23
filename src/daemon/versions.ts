import path from 'node:path';

import { type NodeEntity, type ProtonDriveClient, type Revision, RevisionState } from '@protontech/drive-sdk';

import { DriveOpError } from '../sync/driveOps';
import type { PastVersion } from '../sync/ownChanges';
import type { ProtonDriveSyncEngine } from '../sync/syncEngine';
import type { BackupFolders } from './backupFolders';
import { driveRelPath } from './fileManagerRoutes';
import { localFailure } from './sharedWithMe';
import { plainError, ShareError } from './shareService';

export interface FileVersion {
    id: string; // The revision's uid
    savedAt: number; // When Proton Drive got it
    size: number;
    by: string | null; // Who made it, as far as Proton Drive says
    byVerified: boolean;
    current: boolean;
}

/** A file's earlier versions in Proton Drive (#733), by the file's full path on this computer. */
export interface VersionService {
    /** Newest first. */
    list(fullPath: string, signal?: AbortSignal): Promise<{ path: string; versions: FileVersion[] }>;
    /** Makes a version the current one. The one it replaces stays among the versions. */
    restore(fullPath: string, id: string): Promise<{ restored: FileVersion }>;
    /** Saves a version as a new file beside the file, and answers where. */
    copy(fullPath: string, id: string): Promise<{ path: string }>;
}

type VersionEngine = Pick<ProtonDriveSyncEngine, 'versionRestored' | 'saveVersionCopy'>;

/** Where a file is: the folder it syncs in, and its node. `refused` is why it has no versions to show, in plain words. */
export type VersionPlace = { engine: VersionEngine; root: string; relPath: string; uid: string; parentUid: string | null } | { refused: string };

export function versionPlaces(deps: {
    engine: ProtonDriveSyncEngine;
    syncDir: () => string;
    backups: Pick<BackupFolders, 'folders'>;
    inSharedFolder: (relPath: string) => boolean;
}): (fullPath: string) => VersionPlace {
    return (fullPath) => {
        const backup = deps.backups.folders().find((folder) => driveRelPath(folder.path, fullPath) !== null);
        const root = path.resolve(backup?.path ?? deps.syncDir());
        const engine = backup?.engine ?? deps.engine;
        const relPath = driveRelPath(root, fullPath);
        if (relPath === null) return { refused: 'Not in Proton Drive' };
        if (!backup && deps.inSharedFolder(relPath)) return { refused: 'Shared with you: see its versions on drive.proton.me' };
        if (relPath !== '' && engine.availability.hiddenBy(relPath)) return { refused: 'Hidden from this computer: unhide it in Settings first' };
        const entry = relPath === '' ? null : engine.remoteIndex.getByPath(relPath);
        if (relPath === '' || entry?.type === 'folder') return { refused: 'Only files have versions' };
        if (!entry) return { refused: 'Not in Proton Drive yet: a file has versions once it has uploaded' };
        return { engine, root, relPath, uid: entry.uid, parentUid: entry.parentUid };
    };
}

export function createVersionService(deps: {
    sdk: Pick<ProtonDriveClient, 'iterateRevisions' | 'restoreRevision' | 'getNode'>;
    placeOf: (fullPath: string) => VersionPlace;
}): VersionService {
    const { sdk } = deps;

    // Every failure as words for the user
    async function run<T>(fullPath: string, op: (place: Exclude<VersionPlace, { refused: string }>) => Promise<T>): Promise<T> {
        const place = deps.placeOf(fullPath);
        if ('refused' in place) throw new ShareError(place.refused);
        try {
            return await op(place);
        } catch (error) {
            // The sync's own refusal, or this disk's, not Proton Drive's
            if (error instanceof DriveOpError) throw new ShareError(error.message);
            if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
                throw new ShareError("Couldn't save the copy: its folder was moved or renamed meanwhile");
            }
            throw localFailure(error, "Couldn't save the copy")?.error ?? plainError(error);
        }
    }

    // Asked of Proton Drive each time: only a version it lists for this very file is ever restored or copied
    async function find(uid: string, id: string): Promise<{ revision: Revision; others: Revision[] }> {
        const revisions = await Array.fromAsync(sdk.iterateRevisions(uid));
        const revision = revisions.find((r) => r.uid === id);
        if (!revision) throw new ShareError("That version isn't there any more");
        return { revision, others: revisions.filter((r) => r !== revision) };
    }

    return {
        list: (fullPath, signal) =>
            run(fullPath, async (place) => ({
                path: path.join(place.root, place.relPath),
                versions: (await Array.fromAsync(sdk.iterateRevisions(place.uid, signal))).map(toVersion),
            })),

        restore: (fullPath, id) =>
            run(fullPath, async (place) => {
                const { revision, others } = await find(place.uid, id);
                if (revision.state === RevisionState.Active) throw new ShareError('This is already the current version');
                await sdk.restoreRevision(id);
                // Not waited for: Proton Drive has it by now, and a sync may take long. One that fails is made up for by
                // the next
                void place.engine
                    .versionRestored({ uid: place.uid, parentUid: place.parentUid }, asSynced(revision), others.map(asSynced))
                    .catch(() => {});
                return { restored: toVersion(revision) };
            }),

        copy: (fullPath, id) =>
            run(fullPath, async (place) => {
                const { revision } = await find(place.uid, id);
                const node: NodeEntity = await sdk.getNode(place.uid);
                return { path: path.join(place.root, await place.engine.saveVersionCopy(place.relPath, node, revision)) };
            }),
    };
}

// As the sync tells a file's versions apart (see reconcileSinglePath)
function asSynced(revision: Revision): PastVersion {
    return {
        sha1: revision.claimedDigests?.sha1 ?? null,
        mtimeMs: revision.claimedModificationTime?.getTime() ?? null,
        size: revision.claimedSize ?? 0,
    };
}

function toVersion(revision: Revision): FileVersion {
    const author = revision.contentAuthor;
    return {
        id: revision.uid,
        savedAt: revision.creationTime.getTime(),
        size: revision.claimedSize ?? revision.storageSize,
        by: author.ok ? author.value : (author.error.claimedAuthor ?? null),
        byVerified: author.ok,
        current: revision.state === RevisionState.Active,
    };
}
