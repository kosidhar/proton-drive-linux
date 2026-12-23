# Streaming large online-only files (#516)

**Goal:** a large online-only file opens at once in the virtual drive, and comes down in the parts an app reads.

**Design:** `docs/superpowers/specs/2026-12-23-streaming-design.md`. Stages: #747 (the daemon), #748 (the helper).

## Decisions

- **Parts of 4 MiB on our own grid,** whatever block sizes a file has: the SDK's seekable stream answers any position, and
  nearly every file has blocks of 4 MiB, so a part is a block.
- **A downloader is held only while it is used.** The SDK runs 5 downloads at once, the sync's among them, and a
  downloader keeps its place until it ends. A stream's is let go after 5 seconds without a read, so a paused film takes
  nothing from the sync.
- **A file without block sizes gives its place back.** `getSeekableStream()` throws for it without doing so: the
  downloader is aborted, and a download started on it, which ends at once and frees the place. The open is then `whole`.
- **60 seconds for a part,** then it is an error: a block shorter than its claimed size makes the SDK's `read` ask for ever.
  Waiting for one of the SDK's download places comes on top, up to 10 minutes: the sync can hold them all (#749).
- **A failed part is tried once more,** with a new downloader, before the app gets an error.
- **Read-ahead of 2 parts,** once two parts in a row were read. The first read of a file fetches one part.
- **`whole` also for** a file marked Always keep on this device (it is to be kept), and an opener that isn't known.
- **No close route.** The daemon keeps only a file's version and size for a stream, for the last 1,000 of them.
- **Signing in or out,** in the app or the command line, empties the cache and ends every stream.

## Stage 1 (#747): the daemon

- `src/sync/syncEngine.ts`: `streamable(relPath, opener)` answers the file's index entry, or null for `whole`; it
  refuses what `hydrate` refuses.
- `src/daemon/streams.ts` (new): `createStreams(deps)` with `open`, `read` and `clear`; `streamCacheDir`,
  `forgetStreamCache`, `isCopyingTool`.
- `src/daemon/controlServer.ts`: the two routes. A path in Shared with me is `whole`.
- `src/daemon/daemonServer.ts`, `src/cli/main.ts`: the wiring, and emptying the cache.

## Stage 2 (#748): the helper

- `POST /vfs/stream` before `hydrate` on a read-only open; reads through `/vfs/stream/read`, off the main loop, with the
  last few parts kept open. A part that went from the cache before it was opened is asked for once more.
- `--stream-cache`, the only other folder it opens parts from.
- The kernel keeps one set of pages for each file number, which every program that maps the file shares. So a number under
  which a version is read in parts is that version's alone (#752): an open of anything else at the path gives the path a
  new number and answers `ESTALE`, and the kernel looks the path up again.
- README's "Not there yet" line, the user guide and the changelog.
