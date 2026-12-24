import { createHash, randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { chmod, lstat, mkdir, readdir, rename, rm, rmdir, utimes } from 'node:fs/promises';
import path from 'node:path';

import { NodeType, type Logger, type NodeEntity, type ProtonDriveClient, type Revision } from '@protontech/drive-sdk';

import { downloadDriveNodeToLocal } from '../sdk/fileOps';
import { remoteNameProblem, syncableName } from '../sdk/node';
import { loadSharedWithMe } from '../sdk/paths';
import { docRecordOf, placeholderContent, placeholderName } from '../sync/docNodes';
import { DriveOpError, type VfsEntry } from '../sync/driveOps';
import { type RoomWatch, watchRoom } from '../sync/roomWatch';
import { LOCAL_RESERVE_BYTES, type FolderStates, type ItemState } from '../sync/syncEngine';
import { ShareError } from './shareService';
import { downloadNames, TEMP_PREFIX, type SharedWithMeService } from './sharedWithMe';

// The virtual drive's read-only Shared with me folder (#629): what others share with the owner, as the Shared with me
// page lists it, listed live from Proton and kept in memory for a minute. Nothing here touches the sync: no index, no
// record, nothing in the backing store. Opened files are downloaded into a cache of their own.

// Where opened shared files are kept: never inside the backing store or the sync folder
export const sharedCacheDir = (appDir: string) => path.join(appDir, 'shared-cache');

// Where edits of items shared with Editor access are kept until they upload (#635): apart from the cache, never swept
export const sharedWorkDir = (appDir: string) => path.join(appDir, 'shared-work');

// What was shared with an account leaves this computer at every sign-in and sign-out, the CLI's too (#630)
export async function forgetSharedCache(appDir: string): Promise<void> {
    await rm(sharedCacheDir(appDir), { recursive: true, force: true });
}

export const SHARED_ROOT_NAME = 'Shared with me';
const LISTING_TTL_MS = 60_000;
// A cached file not opened for this long is removed
const UNUSED_MS = 30 * 86_400_000;
const CACHE_TEMP_PREFIX = `${TEMP_PREFIX}shared-`;

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

// A cached file's name: from the node's uid and its revision's, never the item's name (someone else's text). A node's
// revisions share the first part, so a new one finds the old ones to remove
export function cacheFileName(nodeUid: string, revisionUid: string): string {
    return `${sha256(nodeUid)}-${sha256(revisionUid).slice(0, 16)}`;
}

// The folder's name at the top of the drive: a real item of My files keeps its name, and the folder is numbered
export function sharedRootName(taken: ReadonlySet<string>): string {
    if (!taken.has(SHARED_ROOT_NAME)) return SHARED_ROOT_NAME;
    for (let n = 1; ; n++) {
        const name = `${SHARED_ROOT_NAME} (${n})`;
        if (!taken.has(name)) return name;
    }
}

// The Shared with me page's service, with its Accept, Decline and Leave refreshing the folder once they succeed, so Files
// shows the change at once
export function refreshingShared(page: SharedWithMeService, refresh: () => void): SharedWithMeService {
    const then =
        <A extends unknown[]>(op: (...args: A) => Promise<void>) =>
        async (...args: A) => {
            await op(...args);
            refresh();
        };
    return { ...page, accept: then(page.accept), decline: then(page.decline), leave: then(page.leave) };
}

// The page's items with their paths in the drive, by uid, when `paths` knows them: null while the folder isn't there
// (the drive not mounted, the folder hidden). Asked while the page lists, and waited for only `graceMs` after it: a
// failure or a slow answer leaves the paths out, never holding the page (#636)
export function withDrivePaths(
    page: SharedWithMeService,
    paths: () => Promise<Map<string, string> | null>,
    graceMs = 1000,
): SharedWithMeService {
    return {
        ...page,
        async list(signal) {
            const known = paths().catch(() => null);
            const listing = await page.list(signal);
            let timer: ReturnType<typeof setTimeout> | undefined;
            const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), graceMs)));
            const at = await Promise.race([known, late]);
            clearTimeout(timer);
            if (!at) return listing;
            return { ...listing, items: listing.items.map((item) => (at.has(item.uid) ? { ...item, drivePath: at.get(item.uid) } : item)) };
        },
    };
}

// The daily sweep of the cache: the files it removed go back to online-only in the file managers (#637). A telling
// that fails (the engine can't list yet, at start) is not the sweep's failure: the icons catch up at the next change
export async function sweepAndTell(drive: Pick<SharedDrive, 'sweep'>, tell: () => void, warn: (line: string) => void): Promise<void> {
    let removed: number;
    try {
        removed = await drive.sweep();
    } catch (e) {
        warn(`Shared with me: the cache sweep failed: ${String(e)}`);
        return;
    }
    if (removed === 0) return;
    try {
        tell();
    } catch {
        // Told at the next change instead
    }
}

export interface SharedEntry extends VfsEntry {
    shared: true;
    // The owner may change it: an Editor's or Admin's item, never a Doc or Sheet (#635)
    writable?: true;
}

// The owner's role on a shared item: null when it can't be worked out, which is read-only (#635)
export type Role = 'viewer' | 'editor' | 'admin';

// How a file shared with the owner is downloaded, for its opening and for the Shared with me page's Download
export function sharedFileFetcher(sdk: ProtonDriveClient, logger: Logger): SharedDriveDeps['fetchFile'] {
    return async (node, toPath, revision, room) => {
        const result = await downloadDriveNodeToLocal({
            sdk,
            logger,
            remoteNode: node,
            localPath: toPath,
            revision,
            forApp: true,
            signal: room?.signal,
            onProgress: room?.onProgress,
        });
        if (result.status !== 'downloaded') throw new ShareError('This file can only be opened on drive.proton.me');
    };
}

export interface SharedDriveDeps {
    sdk: Pick<ProtonDriveClient, 'iterateSharedWithMeNodeUids' | 'iterateNodes' | 'iterateFolderChildren'>;
    now(): number;
    // Where opened files are downloaded: never inside the backing store or the sync folder
    cacheDir: string;
    // Downloads the file to toPath, a path nothing is at: the given version, else the node's active one. `room` is told
    // how far it is, and stops it
    fetchFile(node: NodeEntity, toPath: string, revision?: Revision, room?: RoomWatch): Promise<void>;
    // The file's active version as Proton has it now, not the SDK's own copy, which may be old (#655); null when it
    // can't be had (the listing's is used then)
    currentRevision?: (nodeUid: string) => Promise<Revision | null>;
    freeBytes(dir: string): Promise<number>;
    // A download began, for this app if known: it counts toward the notice that an app downloads many files (#632)
    downloadStarted: (opener: string | undefined) => void;
    // The apps the user blocked from downloading files by opening them (Settings)
    blockedApps(): string[];
    // Through redactingLogger: no addresses
    logger: Logger;
    // A share's tree, to follow its events: the SDK keeps its own copy of nodes, which only events refresh (#655)
    watchScope?: (scopeId: string) => void;
}

export interface SharedDrive {
    // A folder's entries; rel is relative to the shared folder, '' its top. Rejects with a DriveOpError: ENOENT for a
    // path that isn't there, ENOTDIR for a file on the way, EIO when Proton can't be asked and nothing was listed before.
    // fresh: the folder's own listing asked of Proton now, never a kept one (an rmdir's check that it is empty, #654)
    children(rel: string, opts?: { fresh?: boolean }): Promise<SharedEntry[]>;
    // Downloads a file into the cache, unless the cache holds its current revision, and answers the cached file's path
    hydrate(rel: string, opener?: string): Promise<{ path: string }>;
    // Forgets every listing: the next ask goes to Proton
    invalidate(): void;
    // Empties the cache and forgets every listing (sign-out)
    clearCache(): Promise<void>;
    // Removes cached files not opened for 30 days, and temps a stopped download left
    // Answers how many cached files it removed
    sweep(): Promise<number>;
    // The file managers' status icons for a folder (its path in the folder, '' for the folder itself), from the
    // listings in memory only: null for a folder not listed yet (#637)
    states(rel: string): FolderStates | null;
    // Each top item's name in the folder, by node uid (#636)
    topNames(): Promise<Map<string, string>>;
    // The item at a path in the folder (null for the folder itself), as itemAt walks to it (#635)
    item(rel: string, fresh: boolean): Promise<SharedItem | null>;
    // The version hydrate last answered for a node: what an app opened, which an edit starts from (#635)
    servedRevision(nodeUid: string): string | undefined;
    // An edit was uploaded as this version: the next save starts from it (#635)
    noteServed(nodeUid: string, revisionUid: string): void;
}

export interface SharedItem {
    entry: SharedEntry;
    node: NodeEntity;
    role: Role | null;
}
type Item = SharedItem;

// A role as Proton gives it: its own, or for 'inherited' its folder's. Anything else can't be worked out
function roleOf(given: string | undefined, parent: Role | null): Role | null {
    if (given === 'viewer' || given === 'editor' || given === 'admin') return given;
    return given === 'inherited' ? parent : null;
}

function withRole(entry: SharedEntry, role: Role | null): SharedEntry {
    return (role === 'editor' || role === 'admin') && !entry.placeholder ? { ...entry, writable: true } : entry;
}

interface Listing {
    at: number;
    items: Map<string, Item>;
    // Dropped by invalidate (a share accepted or left): the next ask waits for Proton
    invalid: boolean;
    // Which fetch made it: one that began later always wins, whichever ends first (#631)
    seq: number;
}

const TOP = 'top';

const mtimeOf = (node: NodeEntity) => (node.activeRevision?.claimedModificationTime ?? node.modificationTime).getTime();

// A node as an entry under the name it has here, or null when it can't have one (an undecryptable or unsafe name)
function entryOf(node: NodeEntity, parentUid: string): SharedEntry | null {
    if (!node.name.ok) return null;
    const doc = docRecordOf(node, parentUid);
    if (doc) {
        const content = placeholderContent(doc);
        return {
            name: placeholderName(doc),
            type: 'file',
            size: Buffer.byteLength(content),
            mtimeMs: doc.mtimeMs,
            placeholder: { kind: doc.kind, content },
            shared: true,
        };
    }
    const name = syncableName(node);
    if (name === null) return null;
    if (node.type === NodeType.Folder) return { name, type: 'folder', size: 0, mtimeMs: mtimeOf(node), shared: true };
    if (node.type !== NodeType.File) return null;
    return { name, type: 'file', size: node.activeRevision?.claimedSize ?? 0, mtimeMs: mtimeOf(node), shared: true };
}

// The top: the page's items, by share date (an inherited item has none and comes last), then uid. Two of one name are
// numbered as Downloads names are, so the older keeps the plain name
function topItems(nodes: NodeEntity[]): Map<string, Item> {
    const sharedAt = (n: NodeEntity) => n.membership?.inviteTime.getTime() ?? Number.POSITIVE_INFINITY;
    const sorted = [...nodes].sort((a, b) => sharedAt(a) - sharedAt(b) || (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
    const items = new Map<string, Item>();
    for (const node of sorted) {
        const entry = entryOf(node, '');
        if (!entry) continue;
        // The share's own role; an item inherited from a shared folder above says its own, or none
        const role = roleOf(node.membership?.role ?? node.directRole, null);
        for (const name of downloadNames(entry.name)) {
            if (items.has(name)) continue;
            if (remoteNameProblem(name) !== null) break;
            items.set(name, { entry: withRole({ ...entry, name }, role), node, role });
            break;
        }
    }
    return items;
}

// A folder's children. Names are unique in a Proton folder; a Doc's placeholder gives way to a real item of its name
function folderItems(nodes: NodeEntity[], parentUid: string, parentRole: Role | null): Map<string, Item> {
    const items = new Map<string, Item>();
    const placeholders: Item[] = [];
    for (const node of nodes) {
        const found = entryOf(node, parentUid);
        if (!found) continue;
        const role = roleOf(node.directRole, parentRole);
        const entry = withRole(found, role);
        if (entry.placeholder) placeholders.push({ entry, node, role });
        else if (!items.has(entry.name)) items.set(entry.name, { entry, node, role });
    }
    for (const p of placeholders) if (!items.has(p.entry.name)) items.set(p.entry.name, p);
    return items;
}

const byName = (a: SharedEntry, b: SharedEntry) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

export function createSharedDrive(deps: SharedDriveDeps): SharedDrive {
    const { sdk } = deps;
    const listings = new Map<string, Listing>();
    const fetching = new Map<string, Promise<Map<string, Item>>>();
    // Bumped by invalidate: a fetch that began before it is kept only as a fallback, never as fresh
    let generation = 0;
    let fetches = 0;
    // Bumped by clearCache (an account change): a listing or download of the account before it is dropped (#630)
    let epoch = 0;
    // The downloads under way, by cache file name
    const downloading = new Map<string, Promise<{ path: string }>>();

    // Each listed node's role, so its folder's children can inherit it (a folder is listed only after its parent)
    const roles = new Map<string, Role | null>();
    // The version hydrate last answered for each node (#635)
    const served = new Map<string, string>();
    // The shares' trees followed so far (#655)
    const watched = new Set<string>();

    async function fetchItems(uid: string): Promise<Map<string, Item>> {
        const items =
            uid === TOP
                ? topItems(await loadSharedWithMe(sdk))
                : folderItems(await Array.fromAsync(sdk.iterateFolderChildren(uid)), uid, roles.get(uid) ?? null);
        for (const item of items.values()) {
            roles.set(item.node.uid, item.role);
            const scope = item.node.treeEventScopeId;
            if (uid === TOP && scope && !watched.has(scope)) {
                watched.add(scope);
                deps.watchScope?.(scope);
            }
        }
        return items;
    }

    // A folder's items from Proton, one fetch at a time; when Proton fails, the last good listing of this run
    function refresh(uid: string): Promise<Map<string, Item>> {
        const running = fetching.get(uid);
        if (running) return running;
        const started = generation;
        const seq = ++fetches;
        const born = epoch;
        const pending = fetchItems(uid)
            .then((items) => {
                if (born !== epoch) return items;
                const kept = listings.get(uid);
                if (kept && kept.seq > seq) return kept.items;
                listings.set(uid, { at: deps.now(), items, invalid: started !== generation, seq });
                return items;
            })
            .catch((e: unknown) => {
                deps.logger.warn(`Shared with me: a listing failed: ${e instanceof Error ? e.message : String(e)}`);
                const last = listings.get(uid);
                if (last) return last.items;
                throw new DriveOpError('EIO', "Proton Drive couldn't list what is shared with you", { cause: e });
            })
            .finally(() => {
                if (fetching.get(uid) === pending) fetching.delete(uid);
            });
        fetching.set(uid, pending);
        return pending;
    }

    // A folder's items: from memory for a minute. Once older, a listing answers at once while Proton is asked again in
    // the background, so a folder seen before never waits on Proton; but `fresh` (an open, which must get the current
    // revision) and an invalidated listing wait for it
    async function itemsOf(uid: string, fresh: boolean): Promise<Map<string, Item>> {
        const kept = listings.get(uid);
        const usable = kept && !kept.invalid ? kept : null;
        if (usable && deps.now() - usable.at < LISTING_TTL_MS) return usable.items;
        const pending = refresh(uid);
        if (usable && !fresh) {
            pending.catch(() => {}); // logged in refresh
            return usable.items;
        }
        return pending;
    }

    function partsOf(rel: string): string[] {
        if (rel === '') return [];
        const parts = rel.split('/');
        if (parts.some((p) => p === '' || p === '.' || p === '..')) throw new DriveOpError('ENOENT', 'Not in Shared with me');
        return parts;
    }

    // The item at a path (null for the top), walking down from the top
    async function itemAt(parts: string[], fresh: boolean): Promise<Item | null> {
        let uid = TOP;
        let item: Item | null = null;
        for (const part of parts) {
            if (item && item.entry.type !== 'folder') throw new DriveOpError('ENOTDIR', 'Not a folder');
            item = (await itemsOf(uid, fresh)).get(part) ?? null;
            if (!item) throw new DriveOpError('ENOENT', 'Not in Shared with me');
            uid = item.node.uid;
        }
        return item;
    }

    async function download(node: NodeEntity, revision: Revision, size: number, opener: string | undefined): Promise<{ path: string }> {
        const revisionUid = revision.uid;
        const { cacheDir } = deps;
        const name = cacheFileName(node.uid, revisionUid);
        const target = path.join(cacheDir, name);
        const born = epoch;
        // Signed out or in since it began: what it wrote goes, and the folder too if it made it again (a new account's
        // files keep it)
        const dropIfStale = async () => {
            if (born === epoch) return;
            await rm(target, { force: true }).catch(() => {});
            await rmdir(cacheDir).catch(() => {});
            throw new DriveOpError('EIO', 'Signed out while the file was downloading');
        };
        await mkdir(cacheDir, { recursive: true, mode: 0o700 });
        await chmod(cacheDir, 0o700);
        // An open is a use: the sweep counts 30 days from the last one, by the file's time (the helper shows the item's
        // own time, never the cache file's)
        const used = () => utimes(target, deps.now() / 1000, deps.now() / 1000);
        try {
            if ((await lstat(target)).isFile()) {
                await used();
                return { path: target };
            }
        } catch {
            // Not cached
        }
        if ((await deps.freeBytes(cacheDir)) - size < LOCAL_RESERVE_BYTES) {
            throw new DriveOpError('ENOSPC', "Not enough room on this computer's disk");
        }
        const temp = path.join(cacheDir, `${CACHE_TEMP_PREFIX}${randomUUID()}`);
        deps.downloadStarted(opener);
        try {
            const room = watchRoom(() => deps.freeBytes(cacheDir), LOCAL_RESERVE_BYTES, () => new DriveOpError('ENOSPC', "Not enough room on this computer's disk"));
            await deps.fetchFile(node, temp, revision, room);
            await rename(temp, target);
            await dropIfStale();
            // A download is the first use: it came with the item's time in Proton, which may be years ago
            await used();
        } catch (e) {
            await rm(temp, { force: true }).catch(() => {});
            if (born !== epoch) await rmdir(cacheDir).catch(() => {});
            deps.logger.warn(`Shared with me: a download failed: ${e instanceof Error ? e.message : String(e)}`);
            throw e instanceof DriveOpError ? e : new DriveOpError('EIO', "Proton Drive couldn't download the file", { cause: e });
        }
        // The node's older revisions go; an app that has one open reads on to its end
        const prefix = name.slice(0, name.indexOf('-') + 1);
        for (const other of await readdir(cacheDir).catch(() => [] as string[])) {
            if (other !== name && other.startsWith(prefix)) await rm(path.join(cacheDir, other), { force: true }).catch(() => {});
        }
        return { path: target };
    }

    return {
        async children(rel, opts) {
            const item = await itemAt(partsOf(rel), false);
            if (item && item.entry.type !== 'folder') throw new DriveOpError('ENOTDIR', 'Not a folder');
            const uid = item ? item.node.uid : TOP;
            const items = opts?.fresh ? await refresh(uid) : await itemsOf(uid, false);
            return [...items.values()].map((i) => i.entry).sort(byName);
        },

        async hydrate(rel, opener) {
            // An app the user blocked is refused first, quietly, as in My files
            if (opener !== undefined && deps.blockedApps().includes(opener)) throw new DriveOpError('EACCES', `Blocked: ${opener}`);
            const born = epoch;
            const item = await itemAt(partsOf(rel), true);
            // Signed out or in, or the folder hidden, while Proton answered: nothing is downloaded for it (#649)
            if (born !== epoch) throw new DriveOpError('EIO', 'Shared with me changed while the file was opening');
            if (!item || item.entry.type === 'folder') throw new DriveOpError('EISDIR', 'Not a file');
            if (item.entry.placeholder) throw new DriveOpError('EPERM', 'A Proton Doc or Sheet opens in the browser');
            // The version Proton has now: the listing's may be the SDK's old copy (#655)
            const fresh = deps.currentRevision ? await deps.currentRevision(item.node.uid).catch(() => null) : null;
            const revision = fresh ?? item.node.activeRevision;
            if (!revision) throw new DriveOpError('EIO', 'The file has no content in Proton Drive');
            const name = cacheFileName(item.node.uid, revision.uid);
            let pending = downloading.get(name);
            if (!pending) {
                const started: Promise<{ path: string }> = download(item.node, revision, fresh?.claimedSize ?? item.entry.size, opener).finally(() => {
                    if (downloading.get(name) === started) downloading.delete(name);
                });
                downloading.set(name, started);
                pending = started;
            }
            const answer = await pending;
            if (born === epoch) served.set(item.node.uid, revision.uid);
            return answer;
        },

        async item(rel, fresh) {
            return itemAt(partsOf(rel), fresh);
        },

        servedRevision(nodeUid) {
            return served.get(nodeUid);
        },

        noteServed(nodeUid, revisionUid) {
            served.set(nodeUid, revisionUid);
        },

        invalidate() {
            generation++;
            fetching.clear();
            for (const listing of listings.values()) listing.invalid = true;
        },

        async clearCache() {
            epoch++;
            downloading.clear();
            generation++;
            fetching.clear();
            listings.clear();
            roles.clear();
            served.clear();
            watched.clear();
            await rm(deps.cacheDir, { recursive: true, force: true });
        },

        async topNames() {
            const items = await itemsOf(TOP, false);
            return new Map([...items.values()].map((i) => [i.node.uid, i.entry.name]));
        },

        // Temps go only while nothing downloads: a download's own temp, and the one its download writes first, are
        // temps of a running download then
        async sweep() {
            const cutoff = deps.now() - UNUSED_MS;
            let removed = 0;
            for (const name of await readdir(deps.cacheDir).catch(() => [] as string[])) {
                const full = path.join(deps.cacheDir, name);
                try {
                    const stat = await lstat(full);
                    if (!stat.isFile()) continue;
                    const temp = name.startsWith(TEMP_PREFIX);
                    if (temp ? downloading.size === 0 : stat.mtimeMs < cutoff) {
                        await rm(full, { force: true });
                        if (!temp) removed++;
                    }
                } catch {
                    // Left for the next sweep
                }
            }
            return removed;
        },

        // A file is downloaded while the cache holds its current revision; folders, Docs and Sheets have no icon
        states(rel) {
            let parts: string[];
            try {
                parts = partsOf(rel);
            } catch {
                return null;
            }
            let items = listings.get(TOP)?.items;
            for (const name of parts) {
                const item = items?.get(name);
                if (!item || item.entry.type !== 'folder') return null;
                items = listings.get(item.node.uid)?.items;
            }
            if (!items) return null;
            // One read of the cache folder for the whole folder's icons, not one look-up per file (#649)
            let inCache: Set<string>;
            try {
                inCache = new Set(readdirSync(deps.cacheDir));
            } catch {
                inCache = new Set();
            }
            const children: Record<string, ItemState | null> = {};
            for (const [name, { entry, node }] of items) {
                const revision = node.activeRevision;
                const cached = revision && inCache.has(cacheFileName(node.uid, revision.uid));
                const availability = cached ? 'downloaded' : 'online-only';
                children[name] = entry.type === 'file' && !entry.placeholder ? { availability, transfer: null, readOnly: true } : null;
            }
            return { self: null, children };
        },
    };
}
