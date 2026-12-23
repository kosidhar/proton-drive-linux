# Back up other folders (#514)

**Goal:** sync any local folder (`~/Documents`, say) with a folder under this computer in Proton Drive's **Computers**,
both ways, as Proton's own apps do. Most people's important files are in folders they won't move into `~/ProtonDrive`.

**Approved by the owner:** 2026-12-22.

## Approaches

- **One sync engine per backed-up folder (chosen).** Each folder gets its own `ProtonDriveSyncEngine`, with its own
  records database. My files' engine, records and database stay as they are, and a problem in one folder holds only it.
- **One engine with several roots.** Every record, index entry, hold, journal entry and message would need a root, in the
  10,000 lines that keep My files safe. Too much risk for no gain the user would see.

## How it works

- **This computer:** adding the first folder makes a device (type Linux, named after the hostname). An empty Linux device
  of that name is used instead of making a second one (an add cut short leaves one). A name in use gets a number.
- **Its cloud folder:** each backed-up folder syncs with a folder of its name directly under the device. One already there
  is used, merging both sides, unless another local folder uses or used it: then the new one gets a number.
- **Sync:** the folder is an ordinary folder with everything downloaded, never the virtual drive. It follows the app's
  ignore patterns, pause and notifications. A conflict always keeps both versions.
- **Stored:** the device and the folders in the main database's meta `backupFolders`; each folder's records in
  `backups/<id>.sqlite` in the app's data folder.
- **Changes** (add, remove) go only through the user-only control socket.

## What My files never had to handle

Each of these holds that folder only: nothing is deleted or uploaded, on either side, and the status says why.

| What happens | What the engine must not do | How it is told |
| --- | --- | --- |
| The local folder is missing | take its files for deleted, or make the folder anew | no folder at the path |
| Its disk isn't mounted | the same, with the empty mount point there | the mount point it was on when added is no longer a mount |
| Something is mounted inside it | record files that read as deleted once unmounted | a mount below it in `/proc/self/mountinfo`; refused when adding |
| Its cloud folder is deleted, trashed or moved away, or the computer is removed | delete the local files | the cloud folder asked of Proton Drive itself (not the SDK's cached copy) at every pass, and before anything here is removed for being gone from the cloud |
| Another account is signed in to | either | the account's My files root, saved when the folder was added |

After the folder was missing, what is still missing once it is back is held for the user, as for My files. The user can
delete it from Proton Drive too, or download it again: My files' other choice, keeping it online-only, would leave
online-only files in a folder that never has them.

## Refused when adding

- a folder that is, holds or is in the Proton Drive folder, the app's own data, cache or log folders, or another
  backed-up folder (so the home folder itself is refused);
- a folder with something mounted inside it, one that isn't the user's own, or that other users can change;
- a folder on a network drive or a `fuse.*` file system (`fuseblk` disks are fine): changes there aren't seen, and a
  connection dropping out can look like files deleted;
- moving the Proton Drive folder to where it would overlap a backed-up folder is refused too.

## Removing

Stops its engine once nothing of it runs, forgets the folder, then deletes its records file. The local folder and its
cloud folder stay. Adding it again merges with that cloud folder.

## Stages

1. **#716:** the engine side, the API and `protondrive backup add | list | remove`.
2. **#717:** Settings, Home and the tray, with renaming the computer and the "files missing" choices per folder.
3. **#718:** emblems and menu entries in Files, Nemo and Dolphin.

## Left out

- Using an existing computer from Proton Drive (restoring onto a new machine): its own issue.
- Online-only files in backed-up folders.
- Syncing around a mount inside a backed-up folder, rather than holding.
