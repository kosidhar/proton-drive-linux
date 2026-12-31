import { readdirSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { daemonRunning } from '../cli/daemonProbe';
import { syncLoginEntry } from '../linux/autostart';
import { ensureSystemTrayIndicator, getSystemdServiceStatus, sendDesktopNotification } from '../linux/notifications';
import {
    DEFAULT_APP_VERSION,
    DEFAULT_CLIENT_UID_PREFIX,
    DEFAULT_SDK_VERSION,
    uploadLocalFileToDrive,
    getClaimedSize,
    getName,
    init as initSdkRuntime,
    listFolderChildren,
    openBrowserUrl,
    PathType,
    sessionFields,
    THIRD_PARTY_DISCLOSURE,
} from '../sdk';
import { dataParents } from '../sdk/config';
import { migrateExcludedFolders } from '../sync/availabilityMigration';
import { checkStorage } from '../sync/backingStorage';
import { copyingMove } from '../sync/layoutMigration';
import { DriveOpError } from '../sync/driveOps';
import { backingDirFor, virtualDriveWanted } from '../sync/driveMode';
import { drivePathOrNull, ProtonDriveSyncEngine } from '../sync/syncEngine';
import { SyncStateDatabase } from '../sync/syncStateDb';
import { NodeWithSameNameExistsValidationError, RevisionState, type Logger, type Revision } from '@protontech/drive-sdk';
import { BackupFolders } from './backupFolders';
import { defaultControlSocketPath, startControlServer } from './controlServer';
import { controlServerOptions } from './controlWiring';
import { followDataFolder, renameDataFolders } from './dataFolderRename';
import { resolveDownloadsDir } from './downloadsDir';
import { DriveController } from './driveController';
import { pauseRoute } from './pauseRoute';
import { withAvailability } from './remoteListing';
import { isTrustedLocalRequest } from './requestGuard';
import { createSharedDrive, refreshingShared, sharedCacheDir, sharedRootName, sharedFileFetcher, sharedWorkDir, sweepAndTell, withDrivePaths } from './sharedDrive';
import { createStreams, streamCacheDir } from './streams';
import { createSharedEdits, currentNode, withPendingEdits } from './sharedEdits';
import { createSharedWithMeService, redactingLogger } from './sharedWithMe';
import { createShareService } from './shareService';
import { createVersionService, versionPlaces } from './versions';
import { refuseOnTcp } from './tcpRefusals';
import { createStatusRoute } from './statusRoute';
import { findHelper, fuseAvailable, mergeStrayInto, VfsSupervisor } from './vfsSupervisor';

// How long the shutdown waits for a look at a file just written that is uploading it (see waitForRunningLooks)
const SHUTDOWN_LOOK_WAIT_MS = 5000;

export const DEFAULT_DAEMON_PORT = Number(process.env.PROTON_DRIVE_DAEMON_PORT || 49152);
export const DEFAULT_DAEMON_HOST = '127.0.0.1';

export interface ProtonAccountInfo {
    name: string;
    displayName: string;
    email: string;
    initials: string;
    usedSpace: number;
    maxSpace: number;
    usedDriveSpace: number;
}

function computeInitials(displayName: string, email: string): string {
    const source = (displayName || email.split('@')[0] || 'PD').trim();
    const parts = source.split(/[\s._-]+/).filter(Boolean);
    if (parts.length >= 2) {
        return `${parts[0]![0] ?? ''}${parts[parts.length - 1]![0] ?? ''}`.toUpperCase();
    }
    return source.slice(0, 2).toUpperCase();
}

function prettifyName(rawName: string, email: string): string {
    const trimmed = rawName.trim();
    if (trimmed && trimmed.includes(' ')) {
        return trimmed;
    }
    const candidate = trimmed || email.split('@')[0] || 'Proton User';
    return candidate
        .split(/[\s._-]+/)
        .filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join(' ');
}

// The engine logs as [sync], and every decision it records in the activity log goes to the log file too: started
// detached by the app, the daemon has no other record of why it did what it did (#180). Returns the engine's logger
export function wireSyncLogging(runtime: { getLogger(name: string): Logger }, stateDb: SyncStateDatabase): Logger {
    const syncLogger = runtime.getLogger('sync');
    stateDb.onActivity = (entry) => syncLogger.info(activityLogLine(entry));
    return syncLogger;
}

// An activity log entry as a line of the daemon's log file
export function activityLogLine(entry: { action: string; localRelPath: string; details: string }): string {
    return `${entry.action} ${entry.localRelPath}: ${entry.details}`;
}

export async function startSyncDaemon(options: {
    port?: number;
    host?: string;
    enableConsoleLog?: boolean;
} = {}) {
    const port = options.port ?? DEFAULT_DAEMON_PORT;
    const host = options.host ?? DEFAULT_DAEMON_HOST;

    // Before anything in them is opened (#809)
    const parents = dataParents();
    const renames = parents === null
        ? []
        : await renameDataFolders(parents, () =>
              daemonRunning({ socketPath: defaultControlSocketPath(), statusUrl: `http://${host}:${port}/api/status` }));

    const runtime = await initSdkRuntime({
        appVersion: DEFAULT_APP_VERSION,
        sdkVersion: DEFAULT_SDK_VERSION,
        clientUidPrefix: DEFAULT_CLIENT_UID_PREFIX,
        enablePersistedEvents: true,
        enableConsoleLog: options.enableConsoleLog ?? false,
        enableMetrics: false,
    });

    const appDir = runtime.config.appDir;
    const stateDbPath = path.join(appDir, 'ubuntu-sync-state.sqlite');
    const stateDb = new SyncStateDatabase(stateDbPath);
    for (const line of renames) runtime.logger.info(line);
    followDataFolder(stateDb, appDir);

    const defaultBackingDir = backingDirFor(appDir);
    const syncLogger = wireSyncLogging(runtime, stateDb);
    const engine: ProtonDriveSyncEngine = new ProtonDriveSyncEngine(
        runtime.sdk,
        runtime.eventsManager,
        runtime.auth,
        stateDb,
        syncLogger,
        { backingDir: defaultBackingDir, otherEngines: () => backups.engines() },
    );
    // The other folders backed up under this computer (#514), each with an engine of its own
    const backups: BackupFolders = new BackupFolders({
        sdk: runtime.sdk,
        freshNode: runtime.freshNode,
        eventsManager: runtime.eventsManager,
        auth: runtime.auth,
        stateDb,
        syncFolders: () => drive.syncFolders(),
        dir: path.join(runtime.config.appDir, 'backups'),
        ownDirs: [runtime.config.appDir, runtime.config.cacheDir, runtime.config.logDir],
        hostname: os.hostname(),
        logger: runtime.getLogger('backup'),
        myFiles: engine,
    });
    engine.onPauseEnded = () => backups.sync();

    // The drive: the files move between the sync folder and the backing store to match the mode, and the helper runs
    // while they are in the store. FUSE and the helper are looked for once, here, so /api/status stays cheap.
    const helperPath = findHelper();
    const drive: DriveController = new DriveController({
        stateDb,
        engine,
        appDir,
        backingDir: defaultBackingDir,
        logger: runtime.logger,
        fuseOk: fuseAvailable(helperPath),
        otherFolders: () => backups.paths(),
        makeSupervisor: (mountpoint, backingDir) => {
            const strayMove = copyingMove({ stateDb, logger: runtime.logger, from: mountpoint, to: backingDir });
            return new VfsSupervisor({
                mountpoint,
                backingDir,
                checkBacking: backingDir === defaultBackingDir ? undefined : () => checkStorage(backingDir),
                appDir,
                socketPath: defaultControlSocketPath(),
                helperPath: helperPath ?? 'protondrive-vfs', // spawned only when FUSE and the helper were found
                logPath: path.join(appDir, 'vfs.log'),
                logger: runtime.logger,
                nudge: true, // so Files shows the drive in its sidebar as soon as it mounts (#49)
                // A file saved into the bare folder while the drive was down: the engine uploads it as a new local file
                mergeStray: async (fullPath) => {
                    for (const renamed of mergeStrayInto(fullPath, mountpoint, backingDir, { move: strayMove })) {
                        runtime.logger.warn(`A stray in ${mountpoint} took a name already in the drive; kept it as ${renamed}`);
                    }
                },
                // A new helper has no file open for writing (#64)
                onHelperStart: () => engine.clearDriveWriting(),
                // What Files, Nemo and Dolphin show starts over: states only while the drive is mounted (#582)
                onMountedChange: () => engine.stateEvents.reset(),
            });
        },
    });

    // The drive's read-only Shared with me folder (#629): listed live, its opened files in a cache of their own, never in
    // the backing store or the sync folder
    const freeBytes = async (dir: string) => {
        const fs = await statfs(dir);
        return Number(fs.bavail) * Number(fs.bsize);
    };
    const fetchSharedFile = sharedFileFetcher(runtime.sdk, redactingLogger(runtime.logger));
    // The shares' trees the daemon follows, so the SDK hears of sharers' changes (#655)
    const sharedScopes = new Set<string>();
    const sharedDrive = createSharedDrive({
        sdk: runtime.sdk,
        now: Date.now,
        cacheDir: sharedCacheDir(appDir),
        fetchFile: fetchSharedFile,
        freeBytes,
        blockedApps: () => stateDb.getSettings().blockedApps,
        downloadStarted: (opener) => engine.countDownload(opener),
        logger: redactingLogger(runtime.logger),
        // Asked of Proton at each open: the SDK's copy of a sharer's node may be old (#655)
        currentRevision: async (uid) => {
            let active: Revision | null = null;
            for await (const revision of runtime.sdk.iterateRevisions(uid)) {
                if (revision.state === RevisionState.Active) active = revision;
            }
            return active;
        },
        watchScope: (scope) => {
            sharedScopes.add(scope);
            void runtime.eventsManager.subscribeDriveScope(scope).catch((e: unknown) => runtime.logger.warn(`Shared with me: a share's changes can't be followed: ${String(e)}`));
        },
    });
    // Large online-only files read in parts (#516), in a cache of their own; what a daemon before left there goes
    const streams = createStreams({
        sdk: runtime.sdk,
        engine,
        cacheDir: streamCacheDir(appDir),
        freeBytes,
        logger: redactingLogger(runtime.logger),
        keep: {
            wanted: () => stateDb.getSettings().keepLargeFiles,
            start: (relPath, opts) => engine.keepOpened(relPath, opts),
        },
    });
    const clearStreams = () => streams.clear().catch((e: unknown) => runtime.logger.warn(`Emptying the cache of streamed files failed: ${String(e)}`));
    await clearStreams();
    // The names at the top of the backing store: one only here keeps its name against the folder too
    const localTopNames = () => {
        try {
            return readdirSync(engine.localRoot());
        } catch {
            return [];
        }
    };
    // The folder's name at the top of the drive: numbered when My files has an item of that name
    const sharedRoot = () => sharedRootName(new Set([...engine.vfsChildren('').map((e) => e.name), ...localTopNames()]));
    // Whether a drive path is the Shared with me folder or in it, while the drive shows it
    const inSharedFolder = (relPath: string) => {
        const rel = drivePathOrNull(relPath);
        if (rel === null || !runtime.auth.isLoggedIn() || !stateDb.getSettings().sharedInDrive) return false;
        try {
            const root = sharedRoot();
            return rel === root || rel.startsWith(`${root}/`);
        } catch {
            return false;
        }
    };
    // The folder lists again, and the file manager and the helper are told it changed
    const refreshShared = () => {
        sharedDrive.invalidate();
        try {
            engine.stateEvents.touchSubtree(sharedRoot());
        } catch {
            // The engine can't list now: the helper lists the folder again within a minute
        }
    };
    engine.onSharedWithMeUpdated = refreshShared;
    // A sharer changed something: the folder lists again, at most once a second (#655)
    let sharedChanged: ReturnType<typeof setTimeout> | null = null;
    runtime.eventsManager.addEventListener((context, event) => {
        if (context !== 'drive' || !sharedScopes.has(event.treeEventScopeId) || sharedChanged) return;
        sharedChanged = setTimeout(() => {
            sharedChanged = null;
            refreshShared();
        }, 1000);
        sharedChanged.unref?.();
    });
    // Files it removed go back to online-only in the file managers (#637)
    const sweepShared = () =>
        void sweepAndTell(
            sharedDrive,
            () => engine.stateEvents.touchSubtree(sharedRoot()),
            (line) => runtime.logger.warn(line),
        );
    sweepShared();
    setInterval(sweepShared, 86_400_000).unref();

    // Editing items shared with Editor access (#635): working copies apart from My files, uploaded from a queue of
    // their own; whatever can't be uploaded is saved to Downloads
    const sharedLogger = redactingLogger(runtime.logger);
    // A name taken in Proton is EEXIST to the app, as in My files
    const named = async <T>(work: () => Promise<T>): Promise<T> => {
        try {
            return await work();
        } catch (e) {
            if (e instanceof NodeWithSameNameExistsValidationError) throw new DriveOpError('EEXIST', 'Already exists');
            throw e;
        }
    };
    const sharedEdits = createSharedEdits({
        drive: sharedDrive,
        workDir: sharedWorkDir(appDir),
        now: Date.now,
        freeBytes,
        logger: sharedLogger,
        upload: async ({ localPath, parentUid, name, existingNodeUid }) => {
            const result = await uploadLocalFileToDrive({
                sdk: runtime.sdk,
                logger: sharedLogger,
                parentNode: parentUid,
                localPath,
                remoteName: name,
                existingNodeUid,
                collisionMode: existingNodeUid ? 'new-revision' : 'skip',
            });
            if (result.status === 'skipped') return 'taken';
            const nodeUid = result.nodeUid ?? existingNodeUid;
            if (!nodeUid) throw new Error('Proton Drive named no item for the upload');
            return { nodeUid };
        },
        // The active version asked of Proton, not the SDK's own copy, which nothing refreshes for a sharer's drive
        getNode: (uid) => currentNode(runtime.sdk, uid),
        renameNode: (uid, name) => named(async () => void (await runtime.sdk.renameNode(uid, name))),
        moveNode: (uid, parentUid) =>
            named(async () => {
                for await (const result of runtime.sdk.moveNodes([uid], parentUid)) {
                    if (!result.ok) throw result.error;
                }
            }),
        createFolder: (parentUid, name) => named(async () => ({ nodeUid: (await runtime.sdk.createFolder(parentUid, name)).uid })),
        trashNode: async (uid) => {
            for await (const result of runtime.sdk.trashNodes([uid])) {
                if (!result.ok) throw result.error;
            }
        },
        downloadsDir: () => resolveDownloadsDir(),
        notify: (title, body) => sendDesktopNotification({ title, body, enabled: stateDb.getSettings().notificationsEnabled }),
        uploaded: (rel) => {
            try {
                engine.stateEvents.touch(`${sharedRoot()}/${rel}`);
            } catch {
                // The icons catch up at the next change
            }
        },
    });
    void sharedEdits.recover().catch((e: unknown) => runtime.logger.warn(`Shared with me: unsent edits couldn't be looked at: ${String(e)}`));
    const rescueEdits = () => sharedEdits.rescueAll().catch((e: unknown) => runtime.logger.warn(`Shared with me: unsent edits couldn't be saved: ${String(e)}`));

    let cachedAccount: ProtonAccountInfo | null = null;
    let lastAccountFetchMs = 0;
    let accountFetchPromise: Promise<ProtonAccountInfo | null> | null = null;

    const refreshAccountInfo = async (force = false): Promise<ProtonAccountInfo | null> => {
        if (!runtime.auth.isLoggedIn()) {
            cachedAccount = null;
            return null;
        }
        const now = Date.now();
        if (!force && cachedAccount && now - lastAccountFetchMs < 60_000) {
            return cachedAccount;
        }
        if (accountFetchPromise) {
            return accountFetchPromise;
        }
        accountFetchPromise = (async () => {
            try {
                const res = (await runtime.apiClient.authenticatedRequest
                    .get(`${runtime.apiClient.baseUrlWithProtocol}/core/v4/users`)
                    .json()) as {
                    User?: {
                        Name?: string | null;
                        DisplayName?: string | null;
                        Email?: string | null;
                        UsedSpace?: number;
                        MaxSpace?: number;
                        ProductUsedSpace?: { Drive?: number };
                    };
                };
                const user = res.User;
                if (!user) {
                    return cachedAccount;
                }
                let email = (user.Email ?? '').trim();
                let rawDisplayName = (user.DisplayName ?? '').trim();
                const name = (user.Name ?? '').trim();
                if (!email) {
                    try {
                        const primary = await runtime.addresses.getOwnPrimaryAddress();
                        email = primary.email;
                    } catch {
                        // ignore
                    }
                }
                const displayName = rawDisplayName || prettifyName(name, email);
                const initials = computeInitials(displayName, email);
                const usedSpace = Number(user.UsedSpace ?? 0);
                const maxSpace = Number(user.MaxSpace ?? 0);
                const usedDriveSpace = Number(user.ProductUsedSpace?.Drive ?? usedSpace);
                cachedAccount = {
                    name: name || email.split('@')[0] || 'user',
                    displayName,
                    email,
                    initials,
                    usedSpace,
                    maxSpace,
                    usedDriveSpace,
                };
                lastAccountFetchMs = Date.now();
                return cachedAccount;
            } catch (err) {
                runtime.logger.debug(`Failed to fetch user quota info: ${String(err)}`);
                return cachedAccount;
            } finally {
                accountFetchPromise = null;
            }
        })();
        return accountFetchPromise;
    };

    void refreshAccountInfo(true);

    interface CachedRemoteItem {
        uid: string;
        name: string;
        type: string;
        size: number;
        modificationTime: string;
    }
    const remoteListCache = new Map<string, { items: CachedRemoteItem[]; updatedAt: number }>();

    const fetchRemotePathItems = async (remotePath: string): Promise<CachedRemoteItem[]> => {
        const node = await runtime.paths.getNode(remotePath, [
            PathType.MyFiles,
            PathType.SharedWithMe,
            PathType.Devices,
        ]);
        const children = await listFolderChildren(runtime.sdk, node);
        const items = children.map((child) => ({
            uid: child.uid,
            name: getName(child),
            type: child.type,
            size: getClaimedSize(child) ?? 0,
            modificationTime: (
                child.activeRevision?.claimedModificationTime ?? child.modificationTime
            ).toISOString(),
        }));
        remoteListCache.set(remotePath, { items, updatedAt: Date.now() });
        return items;
    };

    // What the remote index last saw in a My files folder, for answering before a live listing arrives
    const buildFallbackFromIndex = (remotePath: string): CachedRemoteItem[] => {
        if (remotePath !== '/my-files' && !remotePath.startsWith('/my-files/')) {
            return [];
        }
        const relDir = remotePath.replace(/^\/my-files\/?/, '').replace(/^\/+|\/+$/g, '');
        return engine.remoteIndex.listChildren(relDir).map((entry) => ({
            uid: entry.uid,
            name: entry.name,
            type: entry.type,
            size: entry.size,
            modificationTime: entry.mtimeMs > 0 ? new Date(entry.mtimeMs).toISOString() : '',
        }));
    };

    if (runtime.auth.isLoggedIn()) {
        void fetchRemotePathItems('/my-files').catch(() => {});
    }

    // Sign in and out: called only through the control socket (POST /auth/login, /auth/logout), never from the TCP API
    const signIn = async () => {
        let signInUrlResolver: ((url: string) => void) | null = null;
        const signInUrlPromise = new Promise<string>((resolve) => {
            signInUrlResolver = resolve;
        });

        // Run authViaWeb in background and resolve signInUrl as soon as ready
        const signingIn = runtime.auth
            .authViaWeb((signInUrl) => {
                void openBrowserUrl(signInUrl).then((r) => {
                    if (!r.ok) {
                        runtime.logger.warn(`Could not open the browser for sign-in: ${r.reason}`);
                    }
                });
                signInUrlResolver?.(signInUrl);
            })
            .then(async () => {
                // Signed in, maybe to another account than the engine knew: what it knew of the last one (its root, that
                // it was checked) goes before anything runs under this session, and start() checks it afresh (#35)
                // Unsent edits of the account before go to Downloads first, before anything else can upload them
                // under this session (#635)
                const backupsStopped = backups.stop(); // At once: a folder being added is not added to this account
                await rescueEdits();
                await Promise.all([engine.stop(), backupsStopped]);
                // What was shared with the account before goes too, listings and files (#630)
                await sharedDrive.clearCache().catch((e: unknown) => runtime.logger.warn(`Shared with me: emptying the cache failed: ${String(e)}`));
                await clearStreams();
                await runtime.eventsManager.startSubscriptions();
                stateDb.logActivity({
                    action: 'auth',
                    localRelPath: '/',
                    details: 'Signed in to Proton Drive via web authentication',
                });
                sendDesktopNotification({
                    title: 'Proton Drive Connected',
                    body: 'Successfully signed in and started two-way folder sync.',
                    enabled: stateDb.getSettings().notificationsEnabled,
                });
                await engine.start({ backgroundInitialReconcile: true });
                void refreshAccountInfo(true);
                void fetchRemotePathItems('/my-files').catch(() => {});
                ensureSystemTrayIndicator();
            })
            .catch((err: unknown) => {
                runtime.logger.error('Web authentication failed', err);
            })
            // Whatever came of it: stopped above, they go on with the account signed in to
            .then(() => backups.goOn());
        backups.signingIn(signingIn);

        const signInUrl = await Promise.race([
            signInUrlPromise,
            new Promise<string>((resolve) => setTimeout(() => resolve(''), 3000)),
        ]);
        return { signInUrl, disclosure: THIRD_PARTY_DISCLOSURE };
    };

    const signOut = async () => {
        await Promise.all([engine.stop(), backups.stop()]);
        await runtime.auth.logout();
        await runtime.clearCaches();
        // What was shared with this account leaves this computer with it; unsent edits go to Downloads first (#635)
        await rescueEdits();
        await sharedDrive.clearCache().catch((e: unknown) => runtime.logger.warn(`Shared with me: emptying the cache failed: ${String(e)}`));
        await clearStreams();
        cachedAccount = null;
        engine.stateEvents.reset(); // the file manager's emblems start over
        stateDb.logActivity({
            action: 'auth',
            localRelPath: '/',
            details: 'Signed out and cleared local crypto/entity caches',
        });
    };

    // Called only through the control socket (POST /remote/mkdir), never from the TCP API
    const makeRemoteFolder = async (parentPath: string, name: string) => {
        const parentNode = await runtime.paths.getNode(parentPath, [PathType.MyFiles, PathType.SharedWithMe, PathType.Devices]);
        // A change to Proton Drive the sync engine is told of, as of one of its own (see changingProtonDrive)
        const created = await engine.changingProtonDrive(() => runtime.sdk.createFolder(parentNode, name));
        remoteListCache.delete(parentPath);
        void fetchRemotePathItems(parentPath).catch(() => {});
        return { uid: created.uid, name: getName(created) };
    };

    const syncAll = () => {
        void engine.reconcileNow();
        backups.sync();
    };

    const settings = stateDb.getSettings();
    let controlServer: { stop(): void } | null = null;
    const reconcileTimer = setInterval(() => {
        const s = stateDb.getSettings();
        if (s.paused && s.pausedUntil !== null) {
            // A timed pause ends here too, so a machine asleep past its time picks up syncing within one check (#205);
            // endPauseIfDue syncs when it ends one
            void engine.endPauseIfDue();
        }
        if (runtime.auth.isLoggedIn()) {
            void refreshAccountInfo();
            if (!s.paused) {
                syncAll();
            }
        }
    }, Math.max(30, settings.reconcileIntervalSec) * 1000);

    // Unmounts first, while the daemon still answers the helper; bounded, so it never holds up the shutdown
    const stop = async () => {
        clearInterval(reconcileTimer);
        await drive.stop();
        server.stop();
        controlServer?.stop();
        await Promise.all([engine.stop(), backups.close(SHUTDOWN_LOOK_WAIT_MS)]);
        // A file being uploaded once written gets a few seconds to finish; the shutdown never waits longer
        if (!(await engine.waitForRunningLooks(SHUTDOWN_LOOK_WAIT_MS))) {
            runtime.logger.warn('Shutting down with an upload of a file still under way; it uploads again at the next start');
        }
        stateDb.close();
        await runtime.dispose();
    };

    // Listening before any file moves: a second daemon fails here (the port is taken) instead of moving files too, and
    // the app sees this one answer, busy, rather than starting another
    let lastRejectionLogAt = 0;
    // Asked once asynchronously at start so a hanging helper never delays startup (#96, #625)
    const statusRoute = createStatusRoute({
        helperPath,
        logDir: runtime.config.logDir,
        appVersion: runtime.config.appVersion,
        sdkVersion: runtime.config.sdkVersion,
        disclosure: THIRD_PARTY_DISCLOSURE,
        getEngineStatus: () => engine.getStatus() as unknown as Record<string, unknown>,
        getBackups: () => backups.list(),
        getComputer: () => backups.computer(),
        getVfsStatus: () => drive.status(),
        defaultBackingDir,
        getBackingDir: () => (drive.status().mode === 'virtual' ? drive.backingDir() : undefined),
        getVirtualDriveWanted: () => virtualDriveWanted(stateDb),
        getAccount: async () => {
            if (!cachedAccount && runtime.auth.isLoggedIn()) {
                await Promise.race([
                    refreshAccountInfo(),
                    new Promise((resolve) => setTimeout(resolve, 600)),
                ]);
            } else if (runtime.auth.isLoggedIn()) {
                void refreshAccountInfo();
            }
            return cachedAccount;
        },
        // Where the session is kept: 'keyring' or 'file' (with its path), null when signed out (#537)
        getSessionFields: () => sessionFields(runtime.auth.isLoggedIn() ? runtime.credentials.sessionLocation() : null),
        getSystemdStatus: getSystemdServiceStatus,
    });

    const server = Bun.serve({
        hostname: host,
        port,
        // Every endpoint must be served from fetch() so this check runs; Bun.serve `routes` or `static` would skip it
        async fetch(req, srv) {
            if (!isTrustedLocalRequest(req, srv.port ?? port)) {
                const now = Date.now();
                if (now - lastRejectionLogAt > 60_000) {
                    lastRejectionLogAt = now;
                    runtime.logger.warn(
                        `Rejected daemon API request (host=${JSON.stringify(req.headers.get('host'))}, origin=${req.headers.has('origin')}, sec-fetch-site=${req.headers.has('sec-fetch-site')})`,
                    );
                }
                return Response.json(
                    { error: 'Forbidden: the daemon API only accepts local, non-browser clients on 127.0.0.1' },
                    { status: 403 },
                );
            }
            const refused = refuseOnTcp(req);
            if (refused) return refused;
            const url = new URL(req.url);
            const pathname = url.pathname;

            try {
                if (req.method === 'GET' && (pathname === '/' || pathname === '/dashboard')) {
                    return Response.json({
                        service: 'protondrive-daemon',
                        status: engine.getStatus().state,
                    });
                }

                if (req.method === 'GET' && pathname === '/api/status') {
                    return statusRoute.handle();
                }

                if (req.method === 'POST' && pathname === '/api/quit') {
                    setTimeout(() => {
                        void stop().finally(() => {
                            process.exit(0);
                        });
                    }, 150);
                    return Response.json({ ok: true });
                }

                if (req.method === 'GET' && pathname === '/api/activity') {
                    const limit = Number(url.searchParams.get('limit') || 50);
                    return Response.json(stateDb.listActivity(limit));
                }

                if (req.method === 'POST' && pathname === '/api/sync') {
                    syncAll();
                    return Response.json({ ok: true, message: 'Reconciliation triggered' });
                }

                if (req.method === 'POST' && pathname === '/api/pause') {
                    return pauseRoute(
                        await req.json().catch(() => ({})),
                        {
                            setPaused: async (paused, until) => {
                                const done = engine.setPaused(paused, until); // Stored at once; resuming, it then syncs
                                backups.sync();
                                await done;
                            },
                            getStatus: () => engine.getStatus(),
                        },
                        Date.now(),
                    );
                }

                if (req.method === 'GET' && pathname === '/api/conflicts') {
                    const conflicts = stateDb.listConflicts(true);
                    return Response.json(conflicts);
                }

                // Remote browser endpoints
                if (req.method === 'GET' && pathname === '/api/remote/list') {
                    if (!runtime.auth.isLoggedIn()) {
                        return Response.json({ error: 'Not signed in' }, { status: 401 });
                    }
                    const remotePath = url.searchParams.get('path') || '/my-files';
                    const forceRefresh = url.searchParams.get('refresh') === '1';
                    const cached = remoteListCache.get(remotePath);
                    if (cached && !forceRefresh) {
                        if (Date.now() - cached.updatedAt > 15_000) {
                            void fetchRemotePathItems(remotePath).catch(() => {});
                        }
                        return Response.json({ path: remotePath, items: withAvailability(engine.availability, remotePath, cached.items) });
                    }
                    const livePromise = fetchRemotePathItems(remotePath);
                    const fallbackItems = buildFallbackFromIndex(remotePath);
                    if (fallbackItems.length > 0 && !forceRefresh) {
                        const items = await Promise.race([
                            livePromise.catch(() => fallbackItems),
                            new Promise<CachedRemoteItem[]>((resolve) =>
                                setTimeout(() => resolve(fallbackItems), 900),
                            ),
                        ]);
                        return Response.json({ path: remotePath, items: withAvailability(engine.availability, remotePath, items) });
                    }
                    const items = await livePromise;
                    return Response.json({ path: remotePath, items: withAvailability(engine.availability, remotePath, items) });
                }

                // Nautilus file status lookup endpoint
                if (req.method === 'GET' && pathname === '/api/file-status') {
                    const localPath = url.searchParams.get('path') || '';
                    const syncDir = stateDb.getSettings().syncDir;
                    if (!localPath.startsWith(syncDir)) {
                        return Response.json({ tracked: false, status: 'outside' });
                    }
                    const relPath = path.relative(syncDir, localPath).split(path.sep).join('/');
                    if (!relPath || relPath === '.') {
                        return Response.json({
                            tracked: true,
                            status: engine.getStatus().state === 'syncing' ? 'syncing' : 'synced',
                        });
                    }
                    const item = stateDb.getItemByPath(relPath);
                    if (!item) {
                        return Response.json({ tracked: false, status: 'untracked' });
                    }
                    return Response.json({
                        tracked: true,
                        status: item.syncStatus,
                        nodeUid: item.nodeUid,
                        size: item.size,
                        updatedAt: item.updatedAt,
                    });
                }

                return Response.json({ error: 'Not found' }, { status: 404 });
            } catch (error: unknown) {
                const msg = error instanceof Error ? error.message : String(error);
                return Response.json({ error: msg }, { status: 500 });
            }
        },
    });

    // A move cut short is finished, then the files move to match the mode, all before the engine starts. The
    // availability migration runs in between, on a whole tree, before the first sync with the availability policy (so
    // what is synced today stays downloaded); its failure stops the start, as syncing unmigrated would leave old Cloud
    // only records that read as local deletions.
    await drive.settleAtStart(async () => {
        if ((await migrateExcludedFolders(stateDb, engine.availability, stateDbPath, engine.localRoot())) === 'migrated') {
            runtime.logger.info('Migrated Cloud only folders to the availability policy');
        }
    });
    await engine.start({ backgroundInitialReconcile: true }); // does nothing while a move that stopped holds it
    void backups.start();
    ensureSystemTrayIndicator();

    // The only way to pin, free, hide or unhide, to change settings or the drive folder or the virtual drive, to sign in
    // or out, to resolve a conflict or to make a cloud folder: a user-only Unix socket, never the TCP API above
    try {
        controlServer = await startControlServer(
            controlServerOptions({
                socketPath: defaultControlSocketPath(),
                engine,
                backups,
                drive,
                stateDb,
                signIn,
                signOut,
                makeRemoteFolder,
                share: createShareService({
                    sdk: runtime.sdk,
                    nodeFor: (relPath) => {
                        // Dolphin's Share is offered everywhere in the drive (#648)
                        if (inSharedFolder(relPath)) return { refused: "Shared with you: it can't be shared from this computer" };
                        if (engine.availability.hiddenBy(relPath)) {
                            return { refused: 'Hidden from this computer: unhide it in Settings to share it' };
                        }
                        const entry = engine.remoteIndex.getByPath(relPath);
                        if (!entry) return { refused: 'Not uploaded yet: Proton Drive can share it once it has uploaded' };
                        return { uid: entry.uid, name: entry.name };
                    },
                    placeOf: (uid) => {
                        const entry = engine.remoteIndex.getByUid(uid);
                        return entry ? { relPath: entry.relPath, hidden: Boolean(engine.availability.hiddenBy(entry.relPath)) } : null;
                    },
                    logActivity: (entry) => stateDb.logActivity(entry),
                    now: Date.now,
                }),
                versions: createVersionService({
                    sdk: runtime.sdk,
                    placeOf: versionPlaces({ engine, syncDir: () => stateDb.getSettings().syncDir, backups, inSharedFolder }),
                }),
                // Each item's path in the drive while the folder shows it, for the page's Show in Files (#636)
                sharedWithMe: withPendingEdits(
                    withDrivePaths(
                        refreshingShared(
                            createSharedWithMeService({
                                sdk: runtime.sdk,
                                logActivity: (entry) => stateDb.logActivity(entry),
                                now: Date.now,
                                downloadsDir: () => resolveDownloadsDir(),
                                freeBytes,
                                fetchFile: fetchSharedFile,
                                logError: (line) => runtime.logger.error(line),
                            }),
                            refreshShared,
                        ),
                        async () => {
                            if (!drive.status().mounted || !stateDb.getSettings().sharedInDrive || !runtime.auth.isLoggedIn()) return null;
                            const root = sharedRoot();
                            return new Map([...(await sharedDrive.topNames())].map(([uid, name]) => [uid, `${root}/${name}`]));
                        },
                    ),
                    sharedEdits,
                    () => sharedDrive.topNames(),
                ),
                sharedDrive,
                streams,
                sharedEdits,
                localTopNames,
                // Hidden: what was downloaded from it goes, as nothing opens from it any more (#638)
                onSharedInDriveChanged: (on) => {
                    if (!on) {
                        void (async () => {
                            await rescueEdits();
                            await sharedDrive.clearCache().catch((e: unknown) => runtime.logger.warn(`Shared with me: emptying the cache failed: ${String(e)}`));
                        })();
                    }
                    refreshShared();
                },
                shareSignedIn: () => runtime.auth.isLoggedIn(),
                shareLog: (line) => runtime.logger.error(line),
                // The drive's size (#181): what the account uses of its storage, from what the app shows (asked of the
                // API at most once a minute)
                space: async () => {
                    const account = await refreshAccountInfo();
                    return account && account.maxSpace > 0 ? { usedSpace: account.usedSpace, maxSpace: account.maxSpace } : null;
                },
            }),
        );
    } catch (err) {
        runtime.logger.error(`Control socket unavailable, so the app can't pin or free files, change settings, sign in or out, resolve conflicts or make folders: ${String(err)}`);
    }
    // The login entry as the setting asks, from this binary (it may have moved since): on for a new install (#92). Only
    // by the daemon that has the control socket: a second one, about to stop, never points it elsewhere
    if (controlServer !== null) {
        try {
            const result = syncLoginEntry(stateDb);
            if (result === 'turned-off-by-user') {
                syncLogger.info('Start at login was turned off outside the app (the login entry was disabled or deleted): left off');
            }
        } catch (error: unknown) {
            syncLogger.warn(`Could not set Proton Drive to start at login: ${String(error)}`);
        }
    }
    await drive.startDrive(controlServer !== null);

    return {
        url: `http://${host}:${server.port}`,
        port: server.port,
        engine,
        stateDb,
        runtime,
        stop,
    };
}
