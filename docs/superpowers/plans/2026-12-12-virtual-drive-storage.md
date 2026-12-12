# Choose where virtual drive downloads are stored

## Local tracking issue

In progress on `feat/virtual-drive-storage`. The user requested local tracking and testing only.

With the virtual drive enabled, changing Location moves the mount point. Downloaded
and offline files still take space under the application's data directory. Users
need to move these files to another folder or disk and keep the same mount point.

## Plan

For the [local issue](#local-tracking-issue), first reproduce the limitation in
tests. Add a separate control in Settings and save the storage location after
a verified move. Hold sync and unmount the drive before moving files. Recover
interrupted moves before restarting sync. Guard against missing storage, unsafe
destinations and overlapping folders. Leave shared files and app state in place.

Verify the daemon, helper integration and GUI using temporary folders. Document
the behavior, review the diff and record check results here.

## Local issue for shared edit space

In a review of writes to files shared by others, the helper checked the
download disk's free space even though the working copy stays in app data.
With the two on different disks, a save could be refused on a disk with room
or fill the disk holding the edit. Cover writes and file growth in a test and
apply the reserve to the disk that holds the working copy.

## Local issue for uninstall warnings

A review of the tarball installer showed that it checked only the original
storage folder. With a custom folder or a move in progress, that can omit
the warning or offer manual recovery for only part of the files. Warn about
the chosen location and direct users to finish the move and switch off the
virtual drive using the compatible app. Verify using a temporary database.
