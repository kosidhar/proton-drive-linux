// The SDK downloads 5 files at once, and those that wait for a place there go in no order: a file the user opens could
// wait until the sync is done with a large one (#749). So who goes next is decided here, before the SDK is asked: what an
// app or the user waits for goes first, and the sync's large files leave places free.

// As many as the SDK has (MAX_CONCURRENT_DOWNLOADS in its download queue): what is let through never waits there
export const DOWNLOAD_PLACES = 5;
// The sync's files from this size on hold a place for long, and take this many at most. Smaller ones may take every
// place, so that a first sync of many small files is as fast as it was: one of them is done in a moment
export const LARGE_DOWNLOAD_BYTES = 8 * 1024 * 1024;
export const LARGE_SYNC_PLACES = 3;

export interface DownloadRequest {
    // An app has the file open, or the user asked for it: not the sync's own
    forApp: boolean;
    size: number;
}

interface Waiting {
    large: boolean;
    go: () => void;
}

export class DownloadPlaces {
    private taken = 0;
    private largeSync = 0;
    private readonly apps: Waiting[] = [];
    private readonly sync: Waiting[] = [];

    // Waits for a place; gives what gives it back, which does so once however often it is called
    async take({ forApp, size }: DownloadRequest, signal?: AbortSignal): Promise<() => void> {
        signal?.throwIfAborted();
        const large = !forApp && size >= LARGE_DOWNLOAD_BYTES;
        const line = forApp ? this.apps : this.sync;
        await new Promise<void>((resolve, reject) => {
            const leave = () => {
                line.splice(line.indexOf(waiting), 1);
                reject(signal!.reason);
            };
            const waiting: Waiting = {
                large,
                go: () => {
                    signal?.removeEventListener('abort', leave);
                    resolve();
                },
            };
            signal?.addEventListener('abort', leave, { once: true });
            line.push(waiting);
            this.next();
        });
        let given = false;
        return () => {
            if (given) return;
            given = true;
            this.taken--;
            if (large) this.largeSync--;
            this.next();
        };
    }

    private next(): void {
        while (this.taken < DOWNLOAD_PLACES) {
            const fits = this.sync.findIndex((waiting) => !waiting.large || this.largeSync < LARGE_SYNC_PLACES);
            const waiting = this.apps.shift() ?? (fits === -1 ? undefined : this.sync.splice(fits, 1)[0]);
            if (!waiting) return;
            this.taken++;
            if (waiting.large) this.largeSync++;
            waiting.go();
        }
    }
}

const placesOf = new WeakMap<object, DownloadPlaces>();

// The places of an SDK client: everything that downloads with it shares them
export function downloadPlaces(client: object): DownloadPlaces {
    let places = placesOf.get(client);
    if (!places) {
        places = new DownloadPlaces();
        placesOf.set(client, places);
    }
    return places;
}

// `wrapper` stands for `client`, and downloads through it (see watchCloudChanges)
export function shareDownloadPlaces(wrapper: object, client: object): void {
    placesOf.set(wrapper, downloadPlaces(client));
}
