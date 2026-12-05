# Editing items shared with Editor access Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Items shared with the owner as Editor or Admin can be saved, created, renamed and moved within their share
from the virtual drive's Shared with me folder. Edits upload as new versions, and are never lost.

**Architecture:** The daemon keeps edits as working copies in `shared-work/`, with a persisted queue of its own
(`src/daemon/sharedEdits.ts`). It uploads each one once its app closes it, under a conflict rule. The helper opens
working copies read-write, as it opens cached files read-only. Everything is decided before the sync engine, which
doesn't change.

**Tech Stack:** Bun/TypeScript daemon (`bun test`), Rust FUSE helper (`cargo test`, mount tests), Rust/egui app.

**Spec:** `docs/superpowers/specs/2026-12-05-edit-shared-items-design.md`

## Global Constraints

- One PR from `feat/635-edit-shared-items`; its last commit says `Fixes #635`. Every check in CLAUDE.md passes before
  the push.
- Nothing shared reaches the backing store, the sync's index, records, journal or queue. The edit store lives in
  `~/.local/share/proton-drive-ubuntu/shared-work/` (`0o700`), apart from `shared-cache/`.
- A save never replaces a version newer than the one its app opened. A conflict is kept as both, named with
  `formatConflictFileName`.
- An edit is never lost:
  - passing failures are retried;
  - lasting failures, sign-out, account changes, and copies never closed are saved to Downloads, with a notification.
- Nothing in the sharer's drive is deleted or trashed. Delete is refused (`EROFS`) except for local-only names, and for
  new files never uploaded.
- Local-only names (files only, never uploaded): `.proton-drive-tmp-*`, `*.part`, `*.crdownload`, `.~lock.*#`,
  `.*.swp`, `.*.swx`, `.*.swo`, `*~`.
- Writes keep `LOCAL_RESERVE_BYTES` free. Nothing that waits on Proton runs on the helper's session threads.
- The logs go through the redacting logger and name no email. Working copies are named by a random id, never by the
  item's name.

## Review Focus

- Two apps write the same shared file at once: one working copy, uploaded once after the last close.
- A save made while the previous save of the same file is uploading: it uploads after, from the version the first
  upload created, never as a conflict with itself.
- A never-uploaded file renamed over an item the owner may only view: refused, and the new file is kept.
- The disk fills while a working copy is written: the write is refused (`ENOSPC`), and nothing half written uploads.
- The share is left while an edit waits in the queue: the edit goes to Downloads, with a notification.
- Each of these gets its test in the task that owns the code.

---

### Task 1: Who may change what

**Files:**
- `src/daemon/sharedDrive.ts`
- `native-vfs/src/daemon.rs`, `native-vfs/src/listing.rs`, `native-vfs/src/fs.rs`
- Tests: `tests/sharedDrive.test.ts`, and the unit tests in `fs.rs`

**Interfaces:**
- Produces:
  - `Item.role: 'viewer' | 'editor' | 'admin' | null`, taken from the top item's `membership.role`; below it, a node's
    `directRole` unless that is `inherited`, else its folder's;
  - `SharedEntry.writable?: true` for `editor` and `admin`;
  - `SharedDrive.item(rel, fresh): Promise<Item | null>`, the existing `itemAt` made public, with `Item` exported;
  - `SharedDrive.servedRevision(nodeUid): string | undefined`, the version `hydrate` last answered for that node;
  - `WireEntry.writable` (`serde(default)`) → `Entry.writable`.

- [ ] **Tests first.**
  - TypeScript:
    - `an Editor share's items are writable, a Viewer's not, inherited follows the folder (#635)`, with a fake top item
      with `membership.role: 'editor'` and a child with `directRole: 'inherited'`;
    - `a role it can't work out is read-only (#635)`;
    - `hydrate remembers the version it served (#635)`.
  - Rust: `a_writable_shared_file_is_0o644_and_a_read_only_one_0o444`.
- [ ] **Run them** and see them fail; implement; run them and see them pass.
- [ ] **Commit:** `feat(shared): know which shared items may be changed (Refs #635)`.

### Task 2: Working copies and the edit store

**Files:**
- Create `src/daemon/sharedEdits.ts`.
- Modify `src/daemon/sharedDrive.ts`: `sharedWorkDir(appDir)`, and the listing overlay.
- Test: `tests/sharedEdits.test.ts`.

**Interfaces:**
- Consumes: Task 1's `item`, `servedRevision` and `role`.
- Produces:
  - `createSharedEdits(deps: SharedEditsDeps): SharedEdits`.
  - `SharedEditsDeps`: `{ drive: SharedDrive; workDir: string; now(): number; fetchFile; freeBytes; logger }`.
  - `SharedEdits` methods:
    - `write(rel, opts: { truncate: boolean }): Promise<{ path: string }>`. For an existing writable file: its working
      copy, made from its cached served version (downloaded first unless truncating). The base is
      `servedRevision(nodeUid)`, or the listing's active version when nothing was served.
    - `create(rel): Promise<{ path: string }>`: an empty working copy. Its kind is `local` when the name is local-only,
      else `new`.
    - `opened(rel)` / `closed(rel)`: counts writable handles. The last `closed` queues the copy after `QUIET_MS = 2000`
      (Task 3 drains the queue).
    - `readPath(rel): string | null`: an edited file's working copy, for read opens.
    - `overlay(folderRel, entries: SharedEntry[]): SharedEntry[]`: working copies over Proton's entries. A copy shows
      its local size and time, and is `writable`.
    - `pending(): Array<{ rel: string; nodeUid?: string }>`.
  - Exported `isLocalOnlyName(name): boolean`, matching the Global Constraints' list.
  - The store is `edits.json` in `workDir`, written atomically (temp, `fsync`, rename). An entry is
    `{ id, rel, kind: 'edit' | 'new' | 'local', nodeUid?, parentUid?, name, baseRevision?, closed: boolean, attempts }`,
    and its file is `<workDir>/<id>`.

- [ ] **Tests first:**
  - `a write makes one working copy from the version the app opened, never from a newer one`;
  - `a truncating write downloads nothing`;
  - `a new file is a working copy, and a lock file is local-only`;
  - `the listing shows working copies over Proton's entries`;
  - `the store survives a new instance (a restart)`;
  - `nothing is written outside the working folder, the backing store least of all`;
  - `a viewer's file refuses a write with EROFS`;
  - `a write with too little free space is refused with ENOSPC`.
- [ ] **Run them** and see them fail; implement; run them and see them pass.
- [ ] **Commit:** `feat(shared): working copies for edits of shared items (Refs #635)`.

### Task 3: The upload queue

**Files:**
- `src/daemon/sharedEdits.ts`
- `src/daemon/sharedWithMe.ts`: extract the page download's placing loop as
  `linkIntoDownloads(dir: string, from: string, name: string): Promise<string>`, using link and the next name
  `downloadNames` offers. The page's download uses it too.
- Tests: `tests/sharedEdits.test.ts`, `tests/sharedWithMe.test.ts`.

**Interfaces:**
- Produces:
  - `SharedEditsDeps` gains `upload`, `getNode`, `downloadsDir`, `notify(title, body)` and `retryMs: number[]`.
    - `upload` wraps `uploadLocalFileToDrive`.
    - `getNode` reads the node fresh from Proton.
  - `SharedEdits.drain(): Promise<void>`, run after each quiet time and on a backoff timer.
  - `SharedEdits.recover(): Promise<void>`, run at start: copies not closed go to Downloads; queued copies resume.
  - `SharedEdits.rescueAll(): Promise<void>`, for sign-out and account changes: unsent edits go to Downloads, then the
    working folder is emptied.
  - The conflict rule: if the fresh node's active version isn't `baseRevision`, the copy is uploaded as a new file
    named `formatConflictFileName(name)`, and the owner is notified.
  - After an upload, the copy goes, and the item's served version becomes the uploaded one, so the next save isn't a
    conflict with itself.

- [ ] **Tests first:**
  - `a closed edit uploads once as a new version, and its copy goes`;
  - `two closes in the quiet time upload once`;
  - `a save while the last one uploads goes up after it, from its version`;
  - `a version the sharer saved meanwhile keeps both: ours as a conflict copy, with a notice`;
  - `a new file uploads into its folder, and a taken name keeps both`;
  - `offline: retried with backoff, kept across a restart`;
  - `access lost, the share left or the item gone: saved to Downloads, with a notice`;
  - `a copy never closed goes to Downloads at start, never up`;
  - `sign-out saves unsent edits to Downloads and empties the working folder`;
  - `local-only files never upload`;
  - `linkIntoDownloads never replaces a file`.
- [ ] **Run them** and see them fail; implement; run them and see them pass.
- [ ] **Commit:** `feat(shared): upload edits of shared items, never losing one (Refs #635)`.

### Task 4: Renames, moves, folders, deletes, and the top

**Files:** `src/daemon/sharedEdits.ts`; test: `tests/sharedEdits.test.ts`.

**Interfaces:**
- Produces:
  - `SharedEdits.rename(from, to): Promise<void>`:
    - a working copy not uploaded, renamed over a writable item, becomes that item's edit, from that item's served
      version;
    - a working copy renamed elsewhere moves where it will upload;
    - a Proton item renamed to a local-only name becomes an alias, kept in memory, and a later `create` at its old
      name becomes its edit;
    - other renames and moves within one share go to `renameNode` and `moveNodes`;
    - a rename over a Proton item by a Proton item, across shares, or out of or into the folder is refused (`EROFS`,
      or `EXDEV` across).
  - `SharedEdits.remove(rel)`: removes an alias, a local-only file, or a new file never uploaded. Anything else is
    `EROFS`.
  - `SharedEdits.mkdir(rel)`: `createFolder` in a writable folder. At the top it is `EROFS`.
  - The top: creating a file there is allowed. A new top-level file that is neither renamed over a writable top item
    nor local-only goes to Downloads at its quiet time, with the notice "Files can't be added to the top of Shared with
    me". Renaming or moving a top item other than by a save is `EROFS`.

- [ ] **Tests first:**
  - `a gedit save (temp, then rename over) uploads as the original's new version`;
  - `an emacs save (rename to ~, new file, delete ~) uploads as a new version and leaves no ~ in Proton`;
  - `a rename over an item you may only view is refused, and the new file kept`;
  - `renames and moves within a share go to Proton; across shares EXDEV`;
  - `a delete of anything Proton has is EROFS; of a lock file or a new file it is fine`;
  - `a photo dropped at the top goes to Downloads with a notice; a save at the top works`;
  - `mkdir in a writable folder goes to Proton; at the top EROFS`.
- [ ] **Run them** and see them fail; implement; run them and see them pass.
- [ ] **Commit:** `feat(shared): renames, folders and saves by rename in shared items (Refs #635)`.

### Task 5: The daemon's routes and wiring

**Files:**
- `src/daemon/controlServer.ts`, `src/daemon/controlWiring.ts`, `src/daemon/daemonServer.ts`,
  `src/daemon/vfsSupervisor.ts`
- Tests: `tests/controlServer.test.ts`, `tests/vfsSupervisor.test.ts`

**Interfaces:**
- Produces, on the control socket:
  - `POST /vfs/shared/write {path, truncate}` and `POST /vfs/shared/create {path}`, both → `{ ok, path }`;
  - `POST /vfs/shared/opened`, `POST /vfs/shared/closed` and `POST /vfs/shared/mkdir`, each `{path}` → `{ ok }`;
  - `/vfs/rename` and `/vfs/delete` send shared paths to `SharedEdits`, instead of refusing them;
  - `/vfs/hydrate` answers a working copy's path when there is one;
  - listings pass through `overlay`.
- The daemon:
  - creates `SharedEdits` with the real SDK, the uploader, `resolveDownloadsDir` and `sendDesktopNotification`;
  - runs `recover()` at start;
  - runs `rescueAll()` before `clearCache()` at sign-out, sign-in and when the folder is hidden.
- The supervisor spawns the helper with `--shared-work <appDir>/shared-work`.
- The page: `SharedWithMeItem.pendingEdits?: number`, counted from `pending()` by node uid.

- [ ] **Tests first:** each route's answer and its refusals, as in the #629 shared-route tests; the spawn arguments;
  and the page's `pendingEdits`.
- [ ] **Run them** and see them fail; implement; run them and see them pass.
- [ ] **Commit:** `feat(daemon): routes for editing shared items (Refs #635)`.

### Task 6: The helper

**Files:**
- `native-vfs/src/main.rs`: `--shared-work`.
- `native-vfs/src/daemon.rs`: `shared_write`, `shared_create`, `shared_opened`, `shared_closed`, `shared_mkdir`.
- `native-vfs/src/fs.rs`
- Tests: the unit tests in `fs.rs`, and `native-vfs/tests/mount.rs`.

**Interfaces:**
- Produces:
  - `Handle::Working(Arc<File>)`: read-write; reads, writes (through the disk guard), `fsync` and `getattr` from the
    descriptor;
  - `open_cached` accepts files right inside `--shared-cache` or `--shared-work`;
  - an open for writing, a create or a truncate of a writable shared entry goes to the daemon off the session threads;
  - a release of the last `Working` handle calls `shared_closed`;
  - `rename`, `unlink`, `rmdir` and `mkdir` in the folder go to the daemon. Their errnos (`EROFS`, `EXDEV`, `EIO`,
    `ENOSPC`, `EEXIST`, `ENOENT`) pass through.
  - Without `--shared-work`, everything stays as it is today.

- [ ] **Tests first:**
  - Unit: `a_write_open_of_a_writable_shared_file_gets_a_working_copy`, `a_read_only_entry_still_refuses_with_erofs`
    and `without_shared_work_the_folder_stays_read_only`.
  - Mount tests, against the fake daemon serving working copies:
    - `a_gedit_style_save_in_the_shared_folder_reaches_the_daemon_as_create_write_rename`;
    - `an_editor_save_in_place_writes_the_working_copy_and_the_close_is_told`;
    - `a_shared_write_that_would_fill_the_disk_is_refused`.
- [ ] **Run them** and see them fail; implement; run them and see them pass. Then the full mount suite, run with
  `--test-threads=1` here.
- [ ] **Commit:** `feat(vfs): edit shared items through working copies (Refs #635)`.

### Task 7: The app and the docs

**Files:**
- `native-gui/src/shared_with_me.rs` and `shared_with_me_view.rs`: `Item.pending_edits`, and the row note
  "1 edit waiting to upload" / "N edits waiting to upload".
- `docs/USER_GUIDE.md` and `CHANGELOG.md`.
- Test: `native-gui` unit tests.

- [ ] **Tests first:** `a_row_with_unsent_edits_says_so`, which also reads `pendingEdits` from JSON. Run it and see it
  fail; implement; run it and see it pass.
- [ ] **Docs:** the user guide's Shared with me paragraph says what can change, what can't, and where unsent edits go.
  Add a changelog line.
- [ ] **Follow-up:** open the issue "Shared with me: delete items shared with Editor access".
- [ ] **Commit:** `feat: edit items shared with Editor access` with `Fixes #635`. Push, and open the PR.

### Final

- One fresh review of the whole branch, on the most capable model, given the Review Focus and the ledger's rulings.
- One fix pass, every fix with a test that failed first.
- Install on the laptop only if the owner asks.
