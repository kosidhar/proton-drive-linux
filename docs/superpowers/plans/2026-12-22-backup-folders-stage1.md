# Back up other folders, stage 1 (#716)

**Spec:** `docs/superpowers/specs/2026-12-22-backup-folders-design.md`. **Before it:** #714 (the folder going away during
a pass), which this makes likelier.

Test first, for each task.

- [ ] **1. Settings shared, records apart.** `SyncStateDatabase(file, { settingsOf })`: settings read from the main
  database, except `syncDir` (its own) and `conflictStrategy` (`keep-both`); writing any other setting throws.
- [ ] **2. The engine on another root.** Engine option `backup: { cloudRoot, localProblem }`. `cloudRoot` is asked afresh at
  every pass and before a local removal for a cloud delete, and throws `BackupRootGone`; `localProblem` holds as
  `filesGone` does. The engine never makes the local folder. Only My files' engine ends a timed pause.
- [ ] **3. Local checks** in `src/sync/backupFolder.ts`: `refusalToBackUp`, `localFolderProblem`, `mountOf`.
- [ ] **4. `freshNode`** on the SDK runtime: a node as Proton Drive has it now, past the SDK's cache.
- [ ] **5. `BackupFolders`** in `src/daemon/backupFolders.ts`: the device, add, remove, list, start and stop, status.
- [ ] **6. Events:** a change in one engine's folders doesn't make the others sync; one subscription per scope.
- [ ] **7. Daemon wiring:** start, sign in and out, quit, pause, sync now, ignore patterns, `/api/status` (`backups`),
  moving the Proton Drive folder.
- [ ] **8. Control routes and CLI:** `/backup`, `/backup/add`, `/backup/remove`; `protondrive backup …`; `docs/CLI.md`,
  the user guide, the changelog, and CLAUDE.md's idle check.
