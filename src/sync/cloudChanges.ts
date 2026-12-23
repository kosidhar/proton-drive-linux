import { shareDownloadPlaces } from '../sdk/downloadPlaces';

// What a watch of the changes made to Proton Drive is told: one began, or one is over (it landed, failed or was let go)
export interface CloudChangeWatch {
    began(): void;
    ended(): void;
}

// The calls of the SDK's client that only read from Proton Drive, or listen to its events: any other is taken to change it,
// one it may add later included
const READS = new Set([
    'onMessage',
    'iterateEvents',
    'getEventScheduler',
    'subscribeToTreeEvents',
    'subscribeToDriveEvents',
    'getNodeUid',
    'getMyFilesRootFolder',
    'iterateFolderChildrenNodeUids',
    'iterateTrashedNodeUids',
    'iterateFolderChildren',
    'iterateTrashedNodes',
    'iterateNodes',
    'getNode',
    'getNodeHierarchy',
    'getFolderSize',
    'iterateRevisions',
    'iterateSharedNodeUids',
    'iterateSharedWithMeNodeUids',
    'iterateSharedNodes',
    'iterateSharedNodesWithMe',
    'iterateInvitations',
    'iterateBookmarks',
    'getSharingInfo',
    'getFileDownloader',
    'getFileRevisionDownloader',
    'iterateThumbnails',
    'getAvailableName',
    'iterateDevices',
    'getDevice',
]);

const UPLOADS = new Set(['uploadFromStream', 'uploadFromFile']);

// The SDK's client, with every call that may change Proton Drive told to `watch` from its start until it is over, so that
// what was read from Proton Drive before or while one ran is known to be maybe out of date (#561): a call returning a
// promise until it settles; one going by steps (trashNodes, moveNodes) from its first step, before which it sends nothing,
// until it ends or is left; an upload from uploadFromStream or uploadFromFile until its completion settles, when the file
// lands (the uploader itself is only asked for before). Reads go straight through. What is set on it is set on the client.
export function watchCloudChanges<T extends object>(client: T, watch: CloudChangeWatch): T {
    const watching = new Proxy(client, {
        get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (typeof value !== 'function') {
                return value;
            }
            if (typeof prop !== 'string' || READS.has(prop)) {
                return value.bind(target);
            }
            return (...args: unknown[]) => watched(watch, () => value.apply(target, args));
        },
    });
    shareDownloadPlaces(watching, client);
    return watching;
}

function watched(watch: CloudChangeWatch, call: () => unknown): unknown {
    watch.began();
    let result: unknown;
    try {
        result = call();
    } catch (error: unknown) {
        watch.ended();
        throw error;
    }
    if (isPromiseLike(result)) {
        return Promise.resolve(result).then(
            (value) => {
                watch.ended();
                return isUploader(value) ? watchUploads(value, watch) : value;
            },
            (error: unknown) => {
                watch.ended();
                throw error;
            },
        );
    }
    watch.ended(); // Nothing went out yet if it goes by steps: watched again from its first one
    return isAsyncIterable(result) ? stepsWatched(result, watch) : result;
}

async function* stepsWatched<T>(steps: AsyncIterable<T>, watch: CloudChangeWatch): AsyncGenerator<T> {
    watch.began();
    try {
        yield* steps;
    } finally {
        watch.ended();
    }
}

function watchUploads<T extends object>(uploader: T, watch: CloudChangeWatch): T {
    return new Proxy(uploader, {
        get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (typeof value !== 'function') {
                return value;
            }
            if (typeof prop !== 'string' || !UPLOADS.has(prop)) {
                return value.bind(target);
            }
            return (...args: unknown[]) => {
                watch.began();
                let started: Promise<unknown>;
                try {
                    started = Promise.resolve(value.apply(target, args));
                } catch (error: unknown) {
                    watch.ended();
                    throw error;
                }
                return started.then(
                    (controller) => {
                        void landed(controller).then(() => watch.ended());
                        return controller;
                    },
                    (error: unknown) => {
                        watch.ended();
                        throw error;
                    },
                );
            };
        },
    });
}

// Settles once the upload a controller is of is over, however it ends (its completion can be asked for more than once)
async function landed(controller: unknown): Promise<void> {
    try {
        const completion = (controller as { completion?: () => Promise<unknown> } | null)?.completion;
        if (typeof completion === 'function') {
            await completion.call(controller);
        }
    } catch {
        // Failed: over all the same
    }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
    return typeof (value as { then?: unknown } | null)?.then === 'function';
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
    return typeof (value as { [Symbol.asyncIterator]?: unknown } | null)?.[Symbol.asyncIterator] === 'function';
}

function isUploader(value: unknown): value is object {
    return (
        typeof value === 'object' &&
        value !== null &&
        [...UPLOADS].some((name) => typeof (value as Record<string, unknown>)[name] === 'function')
    );
}
