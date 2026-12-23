# Back up other folders, stage 2 (#717)

**Spec:** `docs/superpowers/specs/2026-12-22-backup-folders-design.md`. **Before it:** stage 1 (#716).

Test first, for each task.

- [ ] **1. "Files missing" per folder.** `BackupFolders.resolveFilesMissing(path, action, { root, names })`. `delete-in-cloud` as
  for My files. The other choice is `download-again`, not `keep-online-only`: a backed-up folder never has online-only
  files. The engine's `downloadFilesMissing` drops the records and keeps the pin, so the next pass downloads them.
  Deletes confirmed are not trashed once the cloud folder moved elsewhere (`trashConfirmedOutOfReach`).
- [ ] **2. This computer's name.** `BackupFolders.computer()` (known without asking; looked up again at each start) and
  `renameComputer(name)`, only for a computer the account signed in to has, and never to another computer's name.
- [ ] **3. Routes and status.** `POST /backup/files-missing { path, action, root, names }`, `POST /backup/rename { name }`;
  `computer` in `GET /backup` and `/api/status`; `failedItems` for each folder.
- [ ] **4. The app, Settings:** "Backed-up folders": this computer's name with Rename…, each folder with its state and
  Remove…, and Add a folder….
- [ ] **5. The app, Home:** each folder's state in a card, its transfers under In progress, its problems under Needs
  attention with the choices of task 1; the headline counts them all.
- [ ] **6. The tray:** the same headline and count as the app.
- [ ] **7. Docs:** the user guide, `docs/CLI.md`, the changelog.
