# Using Proton Drive for Linux

- [Your drive in Files](#your-drive-in-files)
- [Status icons](#status-icons)
- [The right-click menu](#the-right-click-menu)
- [Proton Docs and Sheets](#proton-docs-and-sheets)
- [Deleting files](#deleting-files)
- [Apps that download many files](#apps-that-download-many-files)
- [The app](#the-app)
- [The tray menu](#the-tray-menu)
- [The virtual drive and the plain folder](#the-virtual-drive-and-the-plain-folder)
- [Moving downloaded files to another disk](#moving-downloaded-files-to-another-disk)
- [Moving the sync folder](#moving-the-sync-folder)

## Your drive in Files

Proton Drive shows up in your file manager's sidebar as **Proton Drive**, at `~/ProtonDrive` unless you move it. It
lists everything in your Proton Drive's My files, including files that aren't on this computer, and a file downloads
the moment an app opens it.

**Nothing downloads in the background on GNOME, KDE Plasma or Xfce.** Thumbnailers and desktop search indexers on GNOME
(glycin, gdk-pixbuf, tracker/localsearch), KDE Plasma (Baloo and the KIO thumbnailer) and Xfce (Tumbler) never trigger a
download, so browsing a folder of online-only photos shows generic icons and costs no bandwidth. If another desktop's
indexer or another app downloads files on its own, block it (see
[Apps that download many files](#apps-that-download-many-files)).

**Files you change sync both ways,** usually within seconds. When the same file changed on both sides, both versions
are kept, so nothing is overwritten.

**Symbolic links aren't synced.** Any symlink inside the sync folder is skipped: it is never uploaded, downloads never
follow it, and it gets no status icon. The link, and what it points to, are left as they are. The first time links are
found, a notification says so (again only if more turn up later), and Activity has one line for the links each sync
skips, naming a few of them.

If an earlier version synced a folder or file through a link, its copy in Proton Drive is left as it was, and no longer
syncs: changes made through the link aren't uploaded.

- **Plain folder:** removing the link deletes nothing in Proton Drive. To sync that folder or file again, remove the
  link, or put a real folder in its place: Proton Drive's copy then comes down into it, as anything not on this
  computer yet does, and nothing is deleted. What the link points to is never touched, so anything you changed through
  it is only there: copy it in if you want it in Proton Drive. A file that differs from Proton Drive's copy is kept as
  both versions.
- **Virtual drive:** the link was in the drive's hidden store, where the drive can't show it. The app removes it there
  (only the link: what it points to is never touched), and Activity says where it pointed, so you can find anything you
  changed through it. Proton Drive's copy then shows in the drive as any online-only item does. Nothing is deleted in
  Proton Drive.

One case isn't covered: if you replaced such a link with a real folder **before** updating to a version with this fix
(the first after 0.1.4), the app can't tell that from you emptying the folder, and moves Proton Drive's copies of what
was in it to the Proton Drive trash. Restore them from there (Proton Drive on the web, **Trash**); they then show in
the folder again.

## Status icons

| Icon | Means |
| :--- | :--- |
| Solid green check | **Always keep on this device**: always here, even offline |
| Green ring | **Downloaded**: here now, and its space can be freed |
| Grey cloud | **Online only**: downloads when opened ([large files](#large-files) in parts). On a folder: nothing inside it is here |
| Cloud with a small green check | A folder that's **partly here**: some of what's inside is on this computer |
| Sync arrows | Syncing |
| Warning | An error or a conflict: the app's Home says what to do |
| Lock | A Proton Docs or Sheets file, which is read-only |

The icons update by themselves within a couple of seconds. They appear in GNOME Files, Cinnamon's Nemo and, on Plasma 5 and 6,
Dolphin, which also has the right-click menu below: see the
[README](../README.md#works-best-with).

[Folders you back up](#backing-up-other-folders) show the same icons: a solid green check, as everything in them is always
here, sync arrows, or a warning.

**After installing or upgrading,** restart Files once (`nautilus -q`) so it loads the new extension.

## The right-click menu

In GNOME Files, Cinnamon's Nemo and KDE's Dolphin, on one item or many:

- **Always keep on this device:** download it and keep it here.
- **Free up space:** remove the copies on this computer. They stay in Proton Drive and download again when opened.
- **Hide from this computer:** remove the item from Files altogether. Hidden items are listed in the app's
  **Settings**, under **Hidden from this computer**, where **Unhide** brings them back as online only. Hiding is
  refused, with the reason, for a folder holding something that exists only on this computer, such as a `.git`
  folder.

On one item:

- **Share…:** opens the app's Share window, with the item's link (with an optional password and expiry), inviting
  people as viewer or editor, and who has access.
- **Copy Link:** copies the item's link, making one if it has none. An existing link is never changed. It won't copy
  an expired link (set a new expiry date in **Share…**) or an older link whose password sits in the URL (copy it from
  **Share…**, so you can send the password separately).
- **Version history…**, on a file: opens the app's window with the file's earlier versions, to restore or save as a copy.

In Files and Nemo these are in the menu itself, and only for items in Proton Drive. In Dolphin they are in the
**Proton Drive** submenu, next to **Sync Now** and **Status & Settings…**; Dolphin can't show a submenu for one folder
only, so it is in every right-click menu, and outside Proton Drive the actions say **Not in Proton Drive**. Dolphin has
no window for results, so what happened (done, refused, kept, or that Proton Drive isn't running) is shown as a desktop
notification, the same words as in Files.

In a [backed-up folder](#backing-up-other-folders) Files and Nemo add only **Version history…**: everything in it is
always on this computer, and sharing its items from here isn't possible yet
([#731](https://github.com/kosidhar/proton-drive-linux/issues/731)).

The icons and the right-click actions also work when Proton Drive is a plain folder, for what is on this computer.

## Proton Docs and Sheets

Each one shows in the drive as a read-only `<name>.protondoc` or `<name>.protonsheet` file, with Proton's Docs or
Sheets icon. A double-click opens it at docs.proton.me in your browser.

- **Read-only:** they can't be renamed, moved, edited or deleted from Linux, and they're never uploaded.
- **Deleting a folder that holds one:** a permanent delete (`rm -r`, Shift+Delete) is refused. **Move to Trash**
  moves the folder, documents included, to the Proton Drive trash.
- **Where they appear:** only in the virtual drive, so not in a plain folder or the Flatpak build.
- **Their names are taken:** a document shown as `Notes.protondoc` is called `Notes` in Proton Drive, so a folder or
  file called `Notes` beside it can't upload. It shows as failed until you rename one of them.

## Deleting files

- **In the virtual drive,** deleting an item moves it to the **Proton Drive trash**.
- **With Files' Move to Trash,** anything that existed only on this computer, or had changes not yet uploaded, goes to
  your desktop Trash instead. `rm` removes those for good.
- **Removing a folder** that Proton Drive has (`rmdir`, `rm -r`, Shift+Delete) checks the folder in Proton Drive
  first, so it needs a connection. Offline, `rm -r` deletes the files but leaves the folders, and Files offers
  **Retry**.
- **In a plain folder,** Move to Trash also leaves a copy in your desktop Trash.

The **Trash** button on the app's Home and in Settings › Account, and **Open Proton Drive Trash** in the tray menu,
open the Proton Drive trash in your browser, where you can restore items.

## Files that never sync

These stay on this computer, whatever your settings, and any already in Proton Drive are left there and not shown:

- half-downloaded files: `*.part`, `*.crdownload`;
- the lock files office apps keep beside an open document: `.~lock.report.odt#`, `~$report.docx`;
- trash folders and macOS's `.DS_Store`.

`.git`, `node_modules` and backup files ending in `~` don't sync either, unless you take them off the list in
**Settings › Files to ignore**.

## Files that keep changing

A changed file uploads a few seconds after an app finishes writing it. One that an app writes to all the time, such as a
database, a log or a recording, would change while it uploads, so it uploads less and less often, up to once an hour, and
from a copy made in a moment when nothing was being written. Home says which file it is. Its latest version uploads once it
has stopped changing for a few minutes.

A file over 1 GB, or one there is no room to copy, waits until it has stopped changing.

## When this computer's disk is nearly full

Proton Drive always leaves 5 GB free on the disk its files are on:

- **Files it downloads by itself wait:** those you keep on this device, and newer versions of files you have here. A file
  that would leave less than 5 GB stays as it was, and Home says how many wait. They download by themselves within a few
  minutes of there being room. Smaller files that fit still come down.
- **Saving to the drive, and opening online-only files,** is refused with "No space left on device".
- **To make room,** choose **Free up space…** on Home, or on a file or folder.

If the disk fills up during a download, that download stops and leaves nothing behind. One that Proton Drive started by
itself is tried again after half an hour; an app that was opening the file is told "No space left on device".

## Large files

An online-only file of 64 MB or more, a film or a disk image say, opens at once in most apps, and its parts come down as
the app reads them. Jumping to the middle fetches the middle.

- **It stays online only:** watching it again needs a connection again. To have it here, choose **Always keep on this
  device**, which downloads it in full.
- **To keep every large file you use,** to copy or edit it afterwards say, turn on **Settings › Drive › Keep large files
  after opening them**. It is off at first. A file still opens at once, and once an app has used it for about 10 seconds,
  or read 64 MB of it, it also downloads in full in the background; a thumbnail or a quick look downloads nothing more.
  What you play comes first: the download waits while the app needs a part, and steps aside for a while if playing had to
  wait. It is then a file like any other you downloaded: **Free up space** removes it, and the 5 GB kept free stay free.
  What you already watched downloads a second time.
- **File managers and tools that copy** (Files, `cp`, `rsync`, `tar`…) still download the whole file first, and it then
  stays on this computer. A download is checked in full against Proton Drive's signature. Parts can't be: a damaged one
  gives a read error, but whether the file as a whole is as it was uploaded isn't checked.
- **Changing it** downloads it in full first.
- **If the connection drops,** the app gets a read error, and can read on once you are back online.
- The parts are kept in `~/.local/share/proton-drive-linux/stream-cache/`: at most 2 GB, less when the disk is nearly
  full, and none after you sign out or Proton Drive restarts.

## Apps that download many files

Any app that opens an online-only file downloads it, so copying files out of the drive works. When one app other than
Files downloads more than 20 files in a minute, for example a code indexer or `rg`, a notification says so, with a
**Block this app** button. Files opened in **Shared with me** count too.

- **What blocking does:** a blocked app can't download online-only files any more. Files it already has on this
  computer still open.
- **Managing the list:** the app's **Settings** lists blocked apps, each with **Unblock**. It can also block an app by
  its process name, as `ps` shows it.

## The app

- **Home:**
  - whether everything is in sync, and what needs you: conflicts, missing files, a drive that isn't mounted, or being
    signed in to a different Proton account than your files were synced with;
  - what is uploading or downloading;
  - the [other folders you back up](#backing-up-other-folders), and how each is;
  - your storage, with **Open in Files** and **Free up space…** for the whole drive;
  - an item someone you share with renamed, in Proton Drive, to a name Linux can't use (a `/` in it, `..`, or too
    long): your copy stays on this computer and isn't uploaded until you choose **Upload as new** or **Keep only
    here**. Renaming or moving it yourself lets it upload from its new place.
- **Shared:** everything you share, with its link, password, expiry and people, and quick actions for each.
- **Shared with me:** invitations to accept or decline, and the items others shared with you, which you can open,
  download or leave. With the virtual drive, they are in the drive too, in a **Shared with me** folder at its top,
  which Files shows with the Public folder's icon (`Shared with me (1)` if your own files already have an item of that
  name). What you were given to view only is read-only there. What you were given as Editor or Admin you can change
  from your computer: open a file, save it, and your save becomes a new version of the sharer's file; add files and
  folders; rename or move them within that share. Your saves upload once the app closes the file, and wait on this
  computer while you're offline; the page shows how many are waiting. If the sharer saved a newer version meanwhile,
  yours goes beside it as a conflict copy, never over theirs. A save that can't be uploaded (you lost access, or
  signed out first) is put in your Downloads folder, with a notification. App lock and backup files stay on this
  computer. Deleting one of those items, or moving it to the Trash in Files, moves it to the sharer's Proton Drive
  trash, never deletes it for good, and a notification says so; the sharer can restore it from there. That needs a
  connection, and isn't possible for the items at the top of the folder, or while a save of it waits to upload. Nothing
  there can be kept on this device, freed or hidden. Opened files are
  kept in `~/.local/share/proton-drive-linux/shared-cache/`, never in your own files, until you sign out or don't
  open them for 30 days; Files and Dolphin mark which are downloaded, as they do yours. Docs and Sheets open in the
  browser, as yours do. On the page, an item's **⋯** menu has **Show in Files**, which opens the folder with the item
  selected. To hide the folder, turn off **Show Shared with me in the drive** in Settings; that also removes the files
  opened from it.
- **Backups:** the [other folders you back up](#backing-up-other-folders): how each is, and adding, opening or removing
  them.
- **Activity:** what was synced, with a search. Click an entry for its details, and for **Show in Files**, **Open** and
  **Version history** when the file is on this computer or in the drive.
- **Version history:** the versions Proton Drive keeps of a file, newest first, with when each was saved, its size and
  who made it. **Restore** asks first, then makes that version the current one on all your devices; the one it replaces
  stays in the list. If the file here has changes that haven't synced, both are kept. **Save a copy** leaves the file
  alone and saves that version next to it. A file's right-click menu opens it
  too, and so does `protondrive-gui --versions <full path>`, in the drive or in a backed-up folder.
- **Settings:**
  - your account;
  - the drive's location, where downloaded files are stored, the virtual-drive switch, and whether the drive shows Shared with me;
  - blocked apps, and what's hidden from this computer;
  - **Start Proton Drive when I log in**.

**Pausing:** **Pause** on Home stops syncing **for 1 hour**, **until tomorrow** or **until I resume**. `protondrive
pause` pauses until you resume.

## The tray menu

The tray menu shows the same status as Home and your Proton storage, plus a line that opens the app when something
needs you. It has:
- **Open Proton Drive:** opens the drive in Files.
- **View Online** and **Open Proton Drive Trash:** open Proton Drive in your browser.
- **Mount Proton Drive,** when the drive isn't mounted.
- **Status & Settings…:** opens the app.
- **Sync Now**, **Pause Sync** (for 1 hour, until tomorrow, or until you resume) and **Resume Sync.**
- **Quit Proton Drive.**

**Ejecting:** Eject in Files unmounts the drive. **Mount again** on Home, or **Mount Proton Drive** in the tray, brings
it back.

## The virtual drive and the plain folder

With the virtual drive, `~/ProtonDrive` is a FUSE view of your files. The `protondrive-vfs` helper, installed next
to `protondrive`, serves that view. By default, downloads go to `~/.local/share/proton-drive-linux/files`
(`proton-drive-ubuntu` up to 0.3.0; a newer version renames it).

Proton Drive is set up as an ordinary folder, with every file downloaded, when:
- FUSE isn't available: no `/dev/fuse`, no `fusermount3`, or no helper;
- you're running the Flatpak build;
- **Show online-only files in Files (virtual drive)** is off in Settings;
- the sync folder already contains files and is on a different disk from the default storage when first enabling the drive.

Settings shows which applies. If FUSE goes away later on a computer that already uses the virtual drive, Home says the
drive isn't mounted, rather than switching to a plain folder.

**Before uninstalling or going back to an older version, switch the virtual drive off.** [INSTALL.md](INSTALL.md#uninstalling-or-going-back-to-an-older-version)
explains why.

## Moving downloaded files to another disk

**Settings → Drive → Downloaded files → Change…** keeps the files you've downloaded in another folder, on another disk if
you like. Your drive stays where it is in Files, such as `~/ProtonDrive`. You need the virtual drive on.

1. Connect the disk, and close any open files in the drive.
2. Click **Browse…** and choose an empty folder you own, or type its full path. It can be a new folder in one that
   exists, such as `/mnt/data/Drive storage`. It can't be inside the drive or a backed-up folder.
3. Click **Move**. Sync pauses and the drive goes away while the files move. Going to another disk, each copy is checked
   before the original is removed, which takes a while for many files. If the move stops, Home lets you try again or move
   the files back.

**Which disks work.** One formatted as ext4, Btrfs or XFS, as Linux disks usually are. exFAT, FAT and NTFS disks, as most
USB sticks and Windows disks are, are refused: Proton Drive can hold names they can't, such as `Notes: May.txt`, or
`Report.txt` beside `report.txt`. The disk must have room for the files, with 5 GB left free.

**Keep the disk connected** while Proton Drive runs, and quit Proton Drive before you eject it. If it goes away, or isn't
there when Proton Drive starts, the drive goes away too and nothing syncs. Connect it again and the drive comes back by
itself. Nothing missing in the meantime is taken for deleted.

**If you won't get the disk back,** choose **Stop using this disk…** on Home. Your files stay in Proton Drive and download
again to this computer when you need them. Only changes that hadn't uploaded yet are lost with the disk.

Your files are in a hidden folder there, `.protondrive-…`, with a small `.id` file beside it. Leave both alone, and open and
change files through the drive.

To go back to the usual place on this computer, use **Change…** again and click **Use the usual folder**. Do this, or switch
the virtual drive off, **before going back to version 0.3.0 or older**: those don't know of the other folder, and would say
that your files are missing.

Online-only files stay online-only. The app's own data and copies of files shared with you stay where they were.

## Moving the sync folder

**Settings → Drive → Location → Move…** changes where the drive appears in Files. With the virtual drive on,
downloaded files stay in their storage location. With a plain folder, the files move too.
The new folder must be empty or new. If a move stops partway, for
example because the disk is full, Home lets you finish it, move it back, or retry.

## Backing up other folders

Folders outside your Proton Drive folder, such as `~/Documents`, can be backed up too. Each appears in Proton Drive under
**Computers**, in this computer's name, and syncs both ways: a change on either side reaches the other.

The app's **Backups** page has **Add a folder…**, **Open in Files** and **Remove…** for each folder (removing one keeps both
the folder and its copy in Proton Drive), and **Rename…** for this computer's name in Proton Drive. Home shows how each
folder is, what it uploads and downloads, and what needs you. In a terminal, `protondrive backup add ~/Documents`, `backup list` and
`backup remove ~/Documents` do the same.

- Everything in the folder is kept on this computer: there are no online-only files in it.
- Deleting a file in it puts its copy in the Proton Drive trash, and deleting it in Proton Drive removes it here, as for
  your Proton Drive folder.
- If the whole folder goes missing, its disk isn't mounted, or its copy in Proton Drive is deleted or moved, the folder
  waits and you get a notification. Nothing is deleted on the other side.
- If only some of its files are missing once it is back, it waits for those too. Home offers **Download them again**, or
  **Delete them from Proton Drive too** if you deleted them on purpose.
- Pausing, the ignore patterns and notifications are the same as for your Proton Drive folder. A file changed on both
  sides is always kept in both versions.

[The command line guide](CLI.md) says which folders can't be backed up.
