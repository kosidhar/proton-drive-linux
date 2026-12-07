# Hold copies kept after a rename to an unusable name (#541)

## Problem

When a synced item is renamed or moved in Proton Drive to a name that can't exist on Linux (#536), the local copy is
kept and its records dropped, so it uploaded again as a new item. A collaborator renaming each new copy again made the
user upload the same folder over and over, each copy counting against the owner's storage.

## Decision (owner, 2026-12-06)

Hold the copy on this computer until the user chooses, rather than rate-limiting the uploads.

## Design

- **State:** table `name_holds (relPath, type, detectedAt, kept)` in the sync database. `keepAfterUnsyncableName` adds
  the hold in the same transaction that drops the records, so the copy is never seen as a new item.
- **Gate:** a held path, and everything under it, isn't uploaded as new:
  - a sync pass's new-item case;
  - local change handling;
  - folders made for drive moves (`missingCloudFolders`).

  Recorded items aren't affected. Files shows no emblem on a held item (not "waiting to upload").
- **Moves:**
  - a hold follows its copy when the engine moves it to follow a rename in Proton Drive (a collaborator renaming a
    folder above it);
  - the user's own rename or move through the drive releases it, and so does a local rename (the old path is gone);
  - a hold whose copy is gone is dropped at the start of a pass, unless the files are missing (#46).
- **Choices:**
  - **Upload as new** drops the hold and looks at the item and everything in it, folders first;
  - **Keep only here** marks it kept: still held, off the list.
- **API:** `GET /name-holds`, `POST /name-holds/upload {paths}`, `POST /name-holds/keep {paths}` on the control socket
  only. `stats.nameHolds` counts the ones waiting.
- **App:** Home's Needs attention shows a row for each, with the two buttons. The tray counts them.
