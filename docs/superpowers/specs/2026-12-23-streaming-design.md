# Streaming large online-only files

Issue: [#516](https://github.com/kosidhar/proton-drive-linux/issues/516). **Status: approved** (2026-12-23), with the
three choices below as they are.

## What changes for the user

Opening a large online-only file in the virtual drive, a video say, no longer waits for the whole download. It opens at
once, and its parts come down as the app reads them. Seeking to the middle fetches the middle. The file stays online-only
afterwards. **Always keep on this device** still downloads it for good, checked as today.

## Three choices

1. **Which files: 64 MiB and up.** Smaller ones download whole on open, as today: that takes seconds, they are checked in
   full, and they stay on this computer.
2. **Copies stay checked in full.** Streamed data can't be checked against the signature over the whole file, only block
   by block as it decrypts (a damaged block gives a read error). So file managers and copying tools (`nautilus`, `nemo`,
   `dolphin`, KDE's file worker, `cp`, `mv`, `rsync`, `tar`, `zip`…) keep today's full download. Everything else streams.
3. **A streamed file isn't kept.** Today, opening a file leaves it downloaded. A large one now leaves nothing but a cache,
   so watching the same film again needs a connection again. Since #795 a switch, off at first, keeps it: see "Keeping
   what is used".

## Keeping what is used (#795)

With **Keep large files after opening them** on, a file that streams also downloads in full, and is a downloaded file then.

- **When:** once an app has used it for 10 seconds (the time between our answer and its next question, so a slow
  connection doesn't count), or has read 16 parts, 64 MB, of it. The daemon never hears a file being closed, and a
  thumbnailer or a player's library scan reads a few parts and is gone.
- **It is an ordinary full download** (`engine.keepOpened`), checked against the signature, and not put together from the
  cached parts, which can't be. So what was watched comes down twice.
- **Playing comes first.** It begins no block while a part is fetched for an app. When an app that reads in order finds
  the next part not there yet, it stands back for a minute, then two, and so on, until nothing was read for 30 seconds.
- **The file goes on opening in parts** until it is here. A copying tool gets the download under way, which then waits for
  nothing.
- **It ends, leaving nothing,** when the file is freed, hidden, renamed or deleted, the switch is turned off, or the user
  signs out. With no room or no connection it is tried again after 5 minutes, if the file is still being read.

## Approaches considered

- **The daemon fetches blocks into a cache on disk, and the helper reads them there** (chosen). It is how opening files in
  Shared with me already works: the daemon alone talks to Proton Drive, and answers with a path. Nothing large goes over
  the control socket.
- **Sending the bytes over the control socket.** Every read copied twice, and the socket's JSON replies would need a
  binary form.
- **A full download that can be read while it runs.** No help for seeking to the middle, or for programs that read only
  the first bytes: the whole file still comes down.

## How it works

- **Open** (helper): a read-only open by an app, of an online-only file in My files, asks `POST /vfs/stream {path, opener}`.
  The daemon answers `{stream, size}`, or `{whole: true}`, and then the helper does what it does today. `whole` is for a
  small file, a copying tool, one Proton Drive gives no block sizes for, one another app is downloading already, or an
  older daemon. The refusals are those of `hydrate`: a blocked app, hidden, signed out, files missing.
- **Read:** the helper asks `POST /vfs/stream/read {stream, offset}` for the block that holds the offset, off its main
  loop, and gets `{path, start, length}`, a file in the cache it opens and reads. It keeps the last few open, so most reads
  don't ask at all.
- **The version is fixed at open.** All of an open's blocks are of one revision, so a file changed elsewhere meanwhile is
  never read half old and half new.
- **Read-ahead:** when blocks are read in order, the next ones are fetched before they are asked for. A seek starts that
  over.
- **The cache:** `~/.local/share/proton-drive-ubuntu/stream-cache/`, private to the user as the Shared with me cache is.
  At most 2 GiB, less when the disk is short of room (it never eats into the 5 GB kept free), the least recently used
  block going first. Emptied at start and at sign-out. A block is written under a temporary name and moved into place
  whole.
- **Writing** to the file, or cutting it, does today's full download first, or replaces the file, as today. An app that
  has it open for reading goes on with the version it opened.

## Data safety

- A stream makes no sync record, nothing in the store and no state change: to the sync, the file was never here.
- An error, a short block, or one of the wrong length is a read error (`EIO`), never zeros or a short file.
- The one-app-downloads-many-files notice counts a stream as a download, and blocked apps are refused.

## Tests

The issue's list: the first 100 bytes fetch one block; a seek fetches the block it lands in; the file is still online-only
afterwards; the cache stays within its limit; a failed block is `EIO` to the app. Also: a file changed while it is read; an
app that closes while a block is on its way; the disk without room; copying tools get the full download; and a real mount
test that reads through the kernel. Then a real large video on a real account, with the owner.

## Stages, a PR each

1. The daemon: streams, the cache and its limit, read-ahead, and the two routes.
2. The helper: streamed opens and reads. The README's "Not there yet" line goes here.
