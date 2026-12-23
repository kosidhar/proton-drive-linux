# Back up other folders, stage 3 (#718): status icons in the file managers

**Goal:** items in backed-up folders show the drive's status icons in Files, Nemo and Dolphin.

**Spec:** `docs/superpowers/specs/2026-12-22-backup-folders-design.md`

## Decisions

- **One more field, no new route.** `GET /fm/root` and the `hello` and `reset` lines of `/fm/events` carry `backups`, the
  folders' paths. `/fm/states` answers for a folder in any of them from its own engine, and `changed` lines have absolute
  paths already. A folder added or removed sends a `reset`.
- **An older extension** ignores the field and shows the drive as before; **an older daemon** sends none, which the
  extensions read as no backed-up folders.
- **The drive's own state stays its own:** a drive that isn't mounted hides its items' icons, not those of backed-up folders.
- **The folder itself** gets no icon, as the drive's doesn't.
- **A window open on a folder as it is added** gets its icons at once: the extensions remember the last 2,000 items they
  were asked about outside every folder shown.
- **No menu entries:** Always keep, Free up space and Hide can't apply where everything is always here. Dolphin can't leave
  its submenu out of one folder, so there the actions say **Always on this computer**.
- **Sharing** finds an item by its path inside My files, in the daemon and the app: its own issue, #731.

## Tests

- `tests/fileManagerRoutes.test.ts`, `tests/backupFolders.test.ts`, `tests/availabilityCommands.test.ts`
- `linux/nautilus/test_proton_drive_nautilus.py`, `linux/nemo/test_proton_drive_nemo.py`: `BackedUpFolders`
- `linux/dolphin/overlay/tests/test_overlaymodel.cpp`: "backed-up folders"
