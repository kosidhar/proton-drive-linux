// While a download runs, the disk is looked at again each time this much more of it is here
const LOOKED_AT_EVERY_BYTES = 64_000_000;

export interface RoomWatch {
    signal: AbortSignal; // for the download: aborted, with `noRoom`'s error, once the disk has less than the reserve
    onProgress: (downloadedBytes: number) => void;
}

// There was room for a download as it began, but something else can take it meanwhile: a big copy into the drive, whose
// guard only sees what is on the disk already, or any other app. This stops the download then, rather than let it go on
// into the reserve (#342, #771). A disk that can't be read stops nothing.
export function watchRoom(freeBytes: () => Promise<number>, reserve: number, noRoom: (free: number) => Error): RoomWatch {
    const outOfRoom = new AbortController();
    let lookedAt = 0;
    return {
        signal: outOfRoom.signal,
        onProgress: (downloadedBytes) => {
            if (downloadedBytes - lookedAt < LOOKED_AT_EVERY_BYTES) {
                return;
            }
            lookedAt = downloadedBytes;
            freeBytes().then(
                (free) => free < reserve && outOfRoom.abort(noRoom(free)),
                () => {},
            );
        },
    };
}
