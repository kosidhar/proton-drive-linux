// The store's disk always has room, so no download is refused (#301) or waits (#342) for room, whatever the disk running
// the tests has free. Tests of that give their own disk.
export const roomyDisk = { diskFree: async () => Number.MAX_SAFE_INTEGER };

// Engine options for tests that write a file and sync it straight away: a changed file uploads at the first look, rather
// than once it has stayed as it is for a while (see stillBeingWritten, #51). Tests of that wait set their own. Downloads
// always have room.
export const uploadAtOnce = { settle: { quietMs: 0 }, ...roomyDisk };
