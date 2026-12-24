# Choose where virtual drive downloads are stored

Tracking issue: [#685](https://github.com/kosidhar/proton-drive-linux/issues/685). Started by @matiasfreitas.

With the virtual drive on, changing Location moves the mount point. Downloaded and offline files still take space under
the app's data directory. Users need to move these files to another folder or disk and keep the same mount point.

## How it works

- **The setting** (`backingDir` in the state database) is the actual store: a private folder, `.protondrive-<id>`, in the
  folder the user chose, with an empty marker file, `.protondrive-<id>.id`, beside it. A disk that isn't there, or another
  one at the same path, has no marker. Without it nothing is read, made or deleted, and a missing file means nothing.
- **A move** holds the sync, unmounts the drive, writes the two folders down (`backingDirMoving`), moves the files as every
  other move does (copied, compared and only then removed, across disks), and then changes the setting. One that stops can be
  tried again or moved back, also after a restart.
- **The helper** holds the store's folder open, so it can't make the store anew at an empty mount point.
- **The disk is looked at** every 3 seconds, only when a folder was chosen (`DriveController.lookAtStorage`). When it goes,
  the drive is unmounted. When it is back, or there for the first time since the start, the engine starts afresh and the
  drive is mounted. A disk mounted again between two looks is known by its device and inode numbers.
- **A disk that is gone for good** can be given up (`giveUpStorage`): the records of what was on it go, and then the store is
  the default one. Nothing is deleted in Proton Drive.
- **Refused as storage:** a folder that isn't empty, isn't the user's or can be written by others; one in, or holding, the
  drive, the app's data or a backed-up folder; a disk that mixes up or refuses names (probed: exFAT, FAT, NTFS); one
  without room for the files and the 5 GB kept free.
- **Files saved in the bare mount point** while the drive was down are copied into a store on another disk.
- **The uninstaller** names the folder in use, and the safe way to get the files back.

## Kept apart

- The free-space check for files shared with you: #787.
- The service answers nothing while files are copied to another disk: #789.
