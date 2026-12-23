# Command line

`protondrive` runs the background service and does the everyday things from a terminal: status, sync, pause, keeping or freeing files, conflicts, and direct uploads and downloads. `protondrive --help` lists every command.

```bash
# The app and the background service
protondrive gui                            # Open the app (starts the service if needed)
protondrive daemon                         # Run the background service: sync, the drive and the local API

# Status and syncing
protondrive status [--json]                # Sync status, the sync folder and file counts
protondrive status <path>                  # Whether an item is kept, downloaded, online only or hidden
protondrive sync                           # Sync now
protondrive pause / resume                 # Pause or resume syncing

# What's on this computer
protondrive pin <path>                     # Always keep a file or folder on this device
protondrive free <path>                    # Free up space: make downloaded files online only
protondrive hide <path>                    # Hide a file or folder from this computer
protondrive unhide <path>                  # Unhide it (it becomes online only)
protondrive selective-sync list            # Top-level folders and their availability
protondrive selective-sync exclude <path>  # Same as hide
protondrive selective-sync include <path>  # Same as unhide

# Other folders, backed up under this computer
protondrive backup add <folder>            # Back a folder up, synced both ways
protondrive backup remove <folder>         # Stop: the folder and its copy in Proton Drive both stay
protondrive backup list                    # The folders backed up and how each is doing

# Earlier versions of a file
protondrive versions list <file>           # Its versions, newest first
protondrive versions restore <file> <id>   # Make one the current version (asks first)
protondrive versions copy <file> <id>      # Save one as a new file next to it

# Conflicts
protondrive conflicts                      # List conflicts
protondrive conflicts resolve <id> <mode>  # Resolve one: keep-both, keep-local or keep-remote

# Your account
protondrive auth login                     # Sign in, in your browser
protondrive auth logout                    # Sign out and clear the local caches
protondrive auth status                    # Whether you're signed in

# Proton Drive directly, without the sync folder
protondrive ls [/my-files]                 # List a folder in Proton Drive
protondrive ls /shared-with-me             # List what others shared with you
protondrive upload <local> <remoteDir>     # Upload a file
protondrive download <remote> <local>      # Download a file
protondrive mkdir <remoteDir> <name>       # Create a folder
protondrive trash <remotePath>             # Move an item to the Proton Drive trash

# Other
protondrive open-doc <file>                # Open a Proton Docs or Sheets file in your browser
protondrive version                        # The app and SDK versions (also --version)
protondrive help                           # This list
```

`--json` (or `-j`) gives machine-readable output where a command supports it, and `--verbose` (or `-v`) logs more.

**Paths for `pin`, `free`, `hide`, `unhide` and `status <path>`:**
- A path inside your sync folder (`~/ProtonDrive/Docs/report.pdf`) or a My files path (`/my-files/Docs/report.pdf`).
- A relative path resolves against the current directory when you are inside the sync folder, and against My files otherwise.
- To act on the whole drive (pin and free only), name it explicitly: `/my-files` or the sync folder itself. A relative path that would mean the whole drive, such as `.` at the top of the sync folder, is refused, and so is anything outside the sync folder.
- `status <path>` answers `Not in Proton Drive: <path>` for a path that is neither in Proton Drive nor in the sync folder.
- These commands go through the running daemon's user-only control socket, so `protondrive daemon` must be running.

**Earlier versions:** Proton Drive keeps a file's earlier versions each time it changes. `protondrive versions list report.pdf` shows them with an id, when each was saved, its size and who made it.

- `versions restore report.pdf <id>` makes one the current version, on every device. The version it replaces stays in the list, so you can go back. It names the version and asks first; `--yes` answers for you.
- If the file here has changes that haven't synced yet, they are not lost: they are treated as a conflict, as your settings say.
- `versions copy report.pdf <id>` leaves the file alone and saves that version next to it, as `report (version of 12 Nov 2026 14-05).pdf`.
- The first few characters of an id are enough. It works for files in Proton Drive and in backed-up folders, not for Proton Docs and Sheets or items shared with you: see those on drive.proton.me.

**Backing up other folders:** `protondrive backup add ~/Documents` adds this computer to Proton Drive's **Computers**, under its hostname, and syncs the folder both ways with a folder of its name there.
- If that folder is there already, from an earlier backup of the same folder, the two are merged: nothing is deleted, and a file that differs is kept in both versions.
- A backed-up folder waits, with nothing deleted on either side, while it is missing or its disk isn't mounted, or once its copy in Proton Drive was deleted or moved. `protondrive backup list` says why.
- If some of its files are still missing once it is back, it waits for those too: put them back, or choose on the app's Home to download them again or delete them from Proton Drive too. Without the app, remove the folder from backup and add it again, which downloads them.
- The Proton Drive folder, a folder that holds it (such as your whole home folder), a folder on a network drive and a folder with another disk mounted inside it can't be backed up.
- It needs the running daemon, as `pin` does.
