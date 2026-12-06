# Deleting items shared with Editor access: design

Issue #654, a follow-up to #635 (`2026-12-05-edit-shared-items-design.md`). The owner approved this design on 2026-12-05.

## Why

Since #635, items shared with Editor or Admin access can be changed in the drive's Shared with me folder, but deleting
them answers `EROFS`. Someone with Editor access expects to delete there, as on the web.

## Design

- **Who:** only items the owner may change (Editor or Admin, given directly or inherited). Items shared to view only,
  Docs and Sheets, and the items at the top of the folder (the sharers' own shared items) stay `EROFS`.
- **What a delete does:** the item goes to its owner's Proton Drive trash with `trashNodes`, never deleted for good.
  - `unlink`: a file. A folder is `EISDIR`.
  - `rmdir`: an empty folder only. Its contents are asked of Proton at that moment (a listing kept here may be older
    than a file the sharer just added), and anything on this computer in it counts. Otherwise `ENOTEMPTY`.
  - Files' **Move to Trash**: the helper's trash folder passes the item to the daemon as it does for My files, and the
    item goes to the sharer's trash whole, a folder with all it holds. The drive's trash stays empty.
- **A notice:** "Moved to the sharer's trash", naming the item (or how many), and saying the sharer can restore it.
  Deletes made close together (`rm -r`) share one notice.
- **Offline:** the delete fails with `EIO`. It is never queued, so nothing leaves the sharer's drive later, unseen.
- **Edits:** an item with an edit still to upload, or a folder holding one, is `EBUSY` until it is uploaded. An app's
  lock files in a trashed folder go with it. Removing an alias (an emacs or vim save, #635) still only removes the
  alias, never the sharer's file.
- **Proton refusing:** `EACCES`, with Proton's reason.
- **Older helpers:** an older helper refuses rmdir and Move to Trash itself (`EROFS`); its unlinks reach the daemon,
  which trashes as above.

## Tests

`tests/sharedEdits.test.ts` ("deleting items shared with Editor access (#654)"), `tests/controlServer.test.ts` (the
flags reach the edits), the helper's `with_editing_a_shared_delete_goes_to_the_daemon_and_its_refusals_reach_the_app`
and `error_codes_map_to_errnos`, and the mount test
`deletes_in_the_shared_folder_reach_the_daemon_as_unlink_rmdir_and_trash` (rm, rmdir and `gio trash`).
