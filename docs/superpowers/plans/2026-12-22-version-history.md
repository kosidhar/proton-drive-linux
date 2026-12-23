# Version history (#515)

**Goal:** see a file's earlier versions, restore one, or save a copy of it, from a terminal, the app and the file managers.

**Design:** issue #515. Stages: #733 (daemon and command line), #734 (the app's window), #735 (the right-click menus).

## Decisions

- **Only on the control socket,** not the TCP API the issue proposed: a restore changes files, and every route that changes
  things is on the user-only socket. `GET /versions?path=`, `POST /versions/restore` and `POST /versions/copy` (`{path, id}`).
- **By full path,** so that a file in a backed-up folder is found in that folder's own engine, as `/fm/states` does.
- **Listed again before each change:** only a version Proton Drive lists for that very file is restored or copied.
- **A restore is a change made elsewhere** to the sync: a file here with changes that haven't synced becomes a conflict,
  settled as the settings say, and nothing is overwritten.
- **Not a late answer.** For 10 minutes the sync takes a version this computer replaced for a late answer (#567), so a
  restore of one would be ignored. `RecentOwnChanges.noteRestored` lets the version restored last through, also when a
  download from before it is recorded only afterwards.
- **A copy is a new file** beside the original, `name (version of 12 Nov 2026 14-05).ext`: no colon, which Windows takes in no
  name. Never over a file here, nor over the name of an online-only one.
- **Command line:** `versions list|restore|copy`. The start of an id is enough; one that fits two versions is refused.
  `restore` names the version and asks first, or takes `--yes`.
- **Not for** folders, Proton Docs and Sheets, hidden items and items shared with the user. Deleting versions is out of scope.

## Stage 2 (#734)

A Version history window in the app, opened from Activity and with `protondrive-gui --versions <path>`: versions with
date, size and author; Restore after a confirmation that names the version; Save a copy. README's "Not there yet" loses
its version history line there.

## Stage 3 (#735)

**Version history…** for one file in Files, Nemo and Dolphin, in the drive and in backed-up folders, opening that window.
