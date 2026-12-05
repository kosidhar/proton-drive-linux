# Editing items shared with Editor access: design

Issue #635. The owner chose the scope and the approach on 2026-12-05. It builds on the read-only Shared with me folder
in the virtual drive (#629, `2026-12-03-shared-with-me-folder-design.md`) and its follow-ups (#636–#638, #648–#651).

## Why

The drive's Shared with me folder is read-only. Someone given Editor or Admin access expects to work on those files
from their computer as on the web: open a document, change it, save it, or drop new files into a shared folder.

**Success:**
- Someone shares a folder with the owner as Editor. The owner opens a spreadsheet in it from Files, edits it in
  LibreOffice and saves. Within moments the sharer sees the new version on the web.
- The owner drops photos into the folder, and they appear on the web.
- Offline, a save is kept, and it uploads once the computer is back online.

## Goals

- On items where the owner's role is Editor or Admin, whether given directly or inherited from a shared folder above:
  - **Save:** open a file, change it and save it. The save becomes a new version of the sharer's file, and older
    versions stay in Proton's version history.
  - **Create:** new files and folders in a shared folder.
  - **Rename** within a folder, and **move** between folders of the same share. Moves within one share are my call:
    without them, Files' copy-then-delete fallback would leave a second copy, since delete is refused.
- Saves work the way apps actually save: in place, or by writing a temporary file and renaming it over the original
  (gedit, LibreOffice and most GTK and Qt apps).
- Items the owner may only view stay read-only exactly as now. Docs and Sheets stay browser-only placeholders.

## Non-goals

- **Delete or trash** of anything Proton has: it stays refused (`EROFS`). The only exceptions are items that exist only
  on this computer, which are listed below. Delete will be a follow-up issue.
- **Moves between a share and My files, or between two shares:** they answer `EXDEV`, so file managers copy.
  - Into a share, that is a create plus a delete of the user's own source, both allowed.
  - Out of a share, the copy is made and the source stays, because its delete is refused.
- Editing while signed out, plain-folder mode and Flatpak.
- Sharing again or managing access, from this computer.

## Anti-goals: a failure even if it works

- **Overwriting the sharer's newer version:** a save that started from an older version never replaces a newer one.
- **Losing an edit:** to going offline, a crash, a restart, a sign-out, an account change, or the share being left or
  revoked.
- **Anything shared reaching My files:** the backing store, the sync's index, records, journal or queue.
- **App clutter in someone else's folder:** lock, swap and backup files are never uploaded.
- **Any change to an item the owner may only view.**
- **Anything removed from the sharer's drive.**
- **My files frozen** by a slow upload or listing of a share (as in #629, nothing shared runs on the kernel's threads
  while it waits on Proton).

## Constraints

- CLAUDE.md's data-safety rules. All shared handling happens before the sync engine, as in #629, and the engine gains
  nothing about shares.
- The drive routes stay on the user-only control socket. The logs go through the redacting logger, and name no email.
- Writes keep `LOCAL_RESERVE_BYTES` free, as the drive's disk guard does for My files.
- The helper and daemon ship together. A daemon that offers editing to an older helper must not break it: the helper
  learns about editing from a new argument, and an older one stays read-only.

## Approaches

- **A. Working copies with their own upload queue (chosen).** Edits are written to private working copies outside the
  backing store. They are uploaded when the app closes the file, from a queue that persists, is kept apart from the sync
  engine, and is retried until each edit is uploaded or saved elsewhere.
- **B. The sync engine tracks the shares the user can edit.** Offline edits, conflicts and retries would come for free,
  but others' files would enter the engine's records, which is what #629's design avoids. It is several times the work.
  Dropped.
- **C. Upload at once on close, with no queue.** Simpler, but offline an edit is lost, since many apps ignore an error
  on close. Dropped.

## Design

### Who may change what

- An item's role is its own `directRole`, unless that is `inherited`. Then it is its folder's, up to the top item,
  whose role comes from its membership.
  - Editor and Admin may change an item, and create items in a folder.
  - Viewer may not.
  - An item whose role can't be worked out is read-only.
- The daemon decides, from the nodes it already lists. Each shared listing entry gains `writable: true` when the owner
  may change it.
- The helper sets mode bits from `writable`:
  - writable files are `0o644`;
  - read-only files stay `0o444`;
  - folders stay `0o755`, which the unlinker's announcements need (#629).
  - The helper refuses changes to a non-writable entry with `EROFS`, as now.
- The daemon checks the role again on every change route, as a backstop.

### Working copies

- Kept in a folder of their own, `~/.local/share/proton-drive-ubuntu/shared-work/`, created `0o700`. It is never
  inside the backing store, and is apart from `shared-cache/`: the cache is swept after 30 days and emptied freely,
  while working copies hold unsent edits (my call).
- **Opening for writing:** opening a writable file for writing, or truncating it, asks the daemon for a working copy.
  - The copy is made from the file's current version, downloaded first unless the open truncates.
  - The daemon answers its path, and the helper opens it read-write and keeps the descriptor, as it does for a cached
    file.
  - The helper opens only files directly inside the folder it was given as `--shared-work <dir>`, checked as for
    `--shared-cache`.
- **A new file:** creating one asks the daemon for an empty working copy at that drive path.
- **What a copy records** (in the queue's store): the drive path, the item it changes (its node uid, or for a new file
  its folder's node uid and name), and the version it started from.
- **The version it started from:** the one the daemon last served for that item when an app opened it for reading, not
  the one Proton has when the write begins.
  - An app like LibreOffice reads a file when it opens it, and writes it minutes later.
  - If the sharer saves in between, the save must not replace their newer version.
  - The daemon remembers, per item, the version it last served, and copies that version (my call, from the builder
    check).
- **Listings:** the daemon's listing of a shared folder shows working copies over Proton's entries.
  - An edited file shows its local size and time.
  - A new file not uploaded yet is listed.
  - So reopening a just-saved file shows the edit.
- **More opens:** while a file has a working copy, every open of it, reading or writing, uses that copy.

### The upload queue

- **When:** once the last writable descriptor of a working copy is closed, the copy is queued, after a short quiet
  time, so a save's several closes upload once.
- **Where:** the queue is kept in its own store in `shared-work/`, never in the sync database, and survives restarts.
- **Uploading an edit of an existing file:**
  - If Proton's active version is still the one the copy started from, the copy is uploaded as a new version.
  - Otherwise it is uploaded as a new file beside it, named as My files' keep-both copies are, and the owner is told.
- **Uploading a new file:** it is uploaded into its folder. If the name has been taken there since, it is kept as both,
  named the same way.
- **After it is uploaded:** the working copy goes. Listings show Proton's new version, and the next open reads it.
- **A working copy its app never closed** (a crash or power loss in the middle of a save): at the next start, it is
  saved to Downloads with a notification, never uploaded. It may be half written, and must not become the sharer's
  current version (my call).
- **Failures:**
  - Passing failures (offline, a server error, rate limits) are retried with backoff, and kept across restarts.
  - Lasting failures (access lost, the item or its folder gone, the share left or revoked) save the edited file to
    Downloads, named as the Shared with me page's downloads are. A notification says so, and then the working copy
    goes.
- **Sign-out and account changes:** unsent edits are first saved to Downloads, with a notification. Then the working
  folder is emptied along with the cache.

### Saving by rename, renames and folders

- **A rename over an existing file, where the source has never been uploaded** (a new file or temporary file, as when
  an app saves): the target's working copy takes the source's content.
  - It is uploaded as the target's new version, from the target's version as it was before. The conflict rule above
    applies.
  - No network is needed at the moment of the rename.
- **A rename over an existing file, where the source is already in Proton:** refused with `EROFS`. It would remove the
  target's identity, which is a delete.
- **A rename of a Proton item to a local-only name:** this is how emacs and vim (when they save by renaming) move the
  original out of the way. They rename `notes.txt` to `notes.txt~`, write a new `notes.txt`, then delete
  `notes.txt~`. Such a rename is kept on this computer only, as an alias (my call, so these saves work as the Goals
  say):
  - Proton's item keeps its name, and the alias shows it under the local-only name.
  - A new file then made at the old name becomes the item's working copy, from the version the alias holds.
  - Deleting the alias removes only the alias.
  - Aliases live in memory: after a restart, Proton's listing shows the item under its own name again.
- **Other renames and moves within one share:** made in Proton at once, with `renameNode` or `moveNodes`, off the
  kernel's threads. Offline, they fail with `EIO`.
- **A rename of a working copy not uploaded yet:** changes only where it will be uploaded.
- **New folders:** made in Proton at once with `createFolder`. Offline, they fail with `EIO`.
- **Delete:** refused with `EROFS`, except for items that exist only on this computer: local-only names, and new files
  not uploaded yet. Removing those touches nothing in Proton.

### Local-only names

- Never uploaded, and listed only on this computer: files (never folders) named like
  - the sync's built-in temporary files (`.proton-drive-tmp-*`, `*.part`, `*.crdownload`);
  - app lock, swap and backup files: `.~lock.*#` (LibreOffice), `.*.swp`, `.*.swx` and `.*.swo` (vim), and `*~`.
  - The list is my call. The user's own ignore patterns are not used here: a photo or video matching one would
    otherwise never reach the sharer, and would then vanish at sign-out.
- They live in the working folder. Apps can create, write, rename and delete them freely, and they go at sign-out
  without being saved anywhere, since they are app clutter.
- A save's temporary file that is renamed over the original (`.goutputstream-*`, `lu*.tmp`) is not local-only. It is
  a new file until the rename makes it the original's new version.

### The top of the folder

The top of Shared with me lists items shared one by one. There is no Proton folder there to put new items in.

- Creating a file at the top is allowed, beside a file the owner may edit. Apps make their lock files and save
  temporaries there.
- A new top-level file renamed over a writable top-level item becomes that item's save, as anywhere else.
- A new top-level file that is still a plain new file after its quiet time has no place in Proton. It is saved to
  Downloads with a notification ("Files can't be added to the top of Shared with me"), then removed. This matches the
  web, where nothing can be added there either.
- New folders at the top, and renames or moves of top-level items (other than by a save), are refused with `EROFS`.
  The top's names are the sharers' items, numbered on this computer.
- All of this is my call, from the builder check.

### The helper

- **Writes and truncates:** an open for writing of a writable shared file gets a read-write handle on its working copy.
  Writes pass the disk guard, as writes to the backing store do.
- **Closing:** the helper tells the daemon when the last writable handle of a working copy closes, like `driveClosed`
  for My files.
- **Locking:** open, create, mkdir, rename and unlink in the folder go to the daemon off the kernel's threads, as
  shared listings do (#629).
- **Everything else** in the folder stays `EROFS`.
- **Older daemons:** without `--shared-work`, the helper keeps the folder read-only, as today.

### The app

- A notification when an edit is uploaded as a second copy because of a conflict, and when an edit is saved to
  Downloads.
- The Shared with me page shows a row's unsent edits, for example "1 edit waiting to upload" (my call).

### Docs

- The user guide: the Shared with me paragraph says what can be changed and what can't, and where unsent edits go.
- A changelog line under Unreleased.
- A follow-up issue for delete.

## Left to the builder

- Module, route and field names; the queue store's format; the quiet time and backoff timings.
- Whether a working copy, once uploaded, moves into the cache as that version, or the next open downloads it again.
- How the page shows unsent edits, within the line above.
- The test split. Each anti-goal gets a test, including:
  - an edit kept across a restart;
  - a save over a version the sharer changed, which keeps both;
  - a lock file that never uploads;
  - a viewer's item that refuses every change;
  - nothing reaching the backing store.
- Confirming against the SDK that `directRole` and `inherited` mean what "Who may change what" assumes, before relying
  on it.
