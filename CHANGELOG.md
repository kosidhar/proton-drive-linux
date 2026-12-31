# Changelog

What changed in each release. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
versions follow [Semantic Versioning](https://semver.org/). While the version is `0.x`, every release is a
pre-release.

## [Unreleased]

### Added

- **Keep downloaded files on another disk:** **Settings › Drive › Downloaded files › Change…** moves the virtual drive's
  downloads and the files kept on this device to another folder or disk, while the drive stays where it is in Files. The
  drive goes away with the disk, and comes back by itself with it; nothing is taken for deleted meanwhile. exFAT, FAT and
  NTFS disks can't hold every file name, and are refused. Thanks to @matiasfreitas for the idea and the first version (#685, #793).

- **Keep large files after opening them:** a switch in **Settings › Drive**, off at first. Films and other files of 64 MB
  or more still open at once, and with it on they also download in full while you use them, so you can copy or edit them
  afterwards, or watch them again without a connection. Playing comes first, and **Free up space** removes them (#795).

### Changed

- **The app's own folders are called `proton-drive-linux`,** no longer `proton-drive-ubuntu`. They hold the sync records,
  the downloaded files, the cache and the logs. The first start renames them where they are: nothing is copied or
  downloaded again, and a link stays at the old name (#809).

- **Backing up other folders has a page of its own:** **Backups**, in the app's left bar, with each folder and how it is,
  what is wrong when one needs you, **Open in Files**, **Remove…**, **Add a folder…** and this computer's name. It was a card
  in Settings, which now has a button to the page, as each folder on Home does (#780).

### Fixed

- **Shared with me has its icon in Files from the first look, and keeps it** when the drive is refreshed. It was a plain
  folder at first, and again after a refresh (#798, #801).
- **Online-only files and Shared with me no longer disappear for a few seconds on a very busy computer.** Files could say
  that Shared with me "could not be found. Perhaps it has recently been deleted" when nothing was (#803).
- **A folder that couldn't sync for a while is no longer said to have failed for good.** After some time without a
  connection, Home could go on saying "Needs attention: 25 files in ~/Documents couldn't sync" though all of it was synced.
  The mark now goes once the folder syncs again (#805).
- **What you rename, move or delete in the drive while offline is no longer undone** after ten tries when the computer
  can't look up Proton Drive's address at all, as with no network or on a Wi-Fi's sign-in page. It waits for the connection,
  however long that takes. The sync no longer blames each folder in turn either: it says that it can't reach Proton Drive (#806).
- **Opening a big file no longer fills your disk past the 5 GB Proton Drive keeps free** when something else, such as a
  large copy into the drive, takes the room while it downloads: the download stops, and the app is told there is no space
  left. The same goes for a copy saved from the version history, and for files shared with you (#771).
- **Files an app keeps writing to, such as a database or a log, now reach Proton Drive.** One written to while it uploaded
  was uploaded in full and thrown away, over and over, every few seconds or minutes. It now uploads from a copy, as it was
  at one moment, and less and less often while it keeps changing, up to once an hour; its latest version uploads once it
  stops. Home says so, and it no longer counts as a failure (#702).

## [0.3.0] - 2026-12-23

### Added

- Other folders, such as `~/Documents`, can be backed up under this computer in Proton Drive's **Computers**, synced both ways: add them in **Settings › Backed-up folders**, or with `protondrive backup add <folder>`. Home and the tray show each folder's transfers and problems, and this computer can be renamed. A folder that goes missing, or whose copy in Proton Drive is deleted, waits, and nothing is deleted on the other side; when only some of its files are missing, Home offers to download them again or delete them from Proton Drive too. Files, Nemo and Dolphin show the same status icons in them as in the drive (#716, #717, #718).
- **Version history:** a file's earlier versions, with **Restore** (the version it replaces stays in the list) and **Save a copy** (a new file next to it). Right-click a file in Files, Nemo or Dolphin and choose **Version history…** (in backed-up folders too), open its entry in the app's **Activity**, or run `protondrive-gui --versions <full path>`; on the command line, `protondrive versions list`, `restore` and `copy`. A file with changes that haven't synced is never overwritten by a restore (#733, #734, #735).
- **Large online-only files open at once:** one of 64 MB or more, a film say, comes down in parts as the app reads it, and stays online only afterwards. File managers and tools that copy still download it whole, checked in full, and **Always keep on this device** keeps it here as before (#516).

### Fixed

- **The sync's own downloads leave 5 GB free on your disk too,** as saves and opens through the drive do: a file you keep
  on this device, or a newer version of one, that wouldn't fit waits, Home says how many do, and they come down once there
  is room (#342, #329).
- **Office apps' lock files no longer go to Proton Drive:** the small file LibreOffice (`.~lock.report.odt#`) or Microsoft
  Office (`~$report.docx`) keeps beside a document while it is open stays on this computer. It used to be uploaded, often
  with your name in it, and moved to the trash when you closed the document. Ones already in Proton Drive are left there,
  and no longer shown in the drive (#770).
- Quitting the app while a version is being restored or copied now tells you, with a notification, if it fails (#740).
- Moving a folder away while its files upload is no longer reported as a failure of each file still to come (#768).
- **A file you open no longer waits for the sync's large downloads:** it goes first, and they leave places free for it. Files opened from **Shared with me** and saved copies of earlier versions do too.
- **A folder or file with the name of a Proton document beside it is no longer left "syncing" for ever:** Proton Drive doesn't take two items of one name, and the document, shown as `Notes.protondoc`, makes `Notes` look free. The app now says so at once, and the item shows as failed until you rename either one (#763).
- **Changes on this computer are noticed at once again after it ran out of file watchers:** Linux lets all your programs
  together watch only so much, and an editor or two can use it up. Folders the app couldn't watch then stayed unwatched
  until it was restarted, without a word: what changed in them waited for the next full sync. Each full sync now tries
  them again, and the log says what ran out (#766).
- A file opened just as its download for another app ended could be reported missing ("No such file or directory") (#764).
- When the Proton Drive folder goes away while it syncs (its disk unplugged or unmounted, the folder moved), nothing in it is taken for deleted any more: Proton Drive waits for the files, as it already did when they were missing before a sync began, instead of sending them to the Proton Drive trash. The same goes for a folder replaced by another one, also while the app wasn't running. A file that can't be read (no permission, a disk error) is never taken for deleted either (#714).
- A file an app closes through the drive just as it is renamed (or the folder it is in is) is now reported under its new name: a file found not fully written (disk nearly full) is held at the right place, instead of the hold missing it and the file uploading over the version in Proton Drive (#323).
- When the drive is unmounted in an orderly way (a remount, a layout switch), a file found not fully written (disk nearly full) just before is still held back: the drive's notice of it reaches the app before the drive stops, instead of being lost, which let the file upload over the version in Proton Drive (#322).
- A file saved over another through the drive just as the app stopped (a crash, a power cut), and that still couldn't be moved when it started again, is no longer counted as moved: both files keep their state as before, so the one that was moved isn't sent to the Proton Drive trash, nor uploaded again as a new file (#334).
- A file found not fully written (disk nearly full) while it was already uploading is no longer committed to Proton Drive as its latest version: the upload checks again just before Proton Drive gets it (#331).
- **Keep Both** no longer uploads a conflict copy of a file found not fully written (disk nearly full) while it runs: it stops, and the file waits for your choice as any such file does (#335).
- A file moved to another folder and deleted while the move was still on its way to Proton Drive is no longer moved into that folder (where people it's shared with could see it) before going to the trash, when the move first met a name already taken there; and when such a move stopped partway, the deleted file no longer comes back instead of going to the trash (#244).
- A file an app writes to while it uploads is no longer at risk of reaching Proton Drive half old and half new: the upload checks the file is unchanged once it has read it all, keeps nothing if it changed, and uploads it again at the next sync, waiting longer each time only if it keeps changing (#325).
- Right after this computer changes something in Proton Drive, Proton's servers can still answer for a few seconds with the state from before. A newer edit here is no longer overwritten by the version it replaced, and a file deleted here no longer comes back, when a sync meets such an answer (#567).
- Settings' **About & help** card no longer flashes an older-service warning before the first status arrives; a disabled **Open logs folder** button explains why on hover; the sidebar version is now a link with an **About & help** tooltip and a larger click target; `--tab about` opens Settings at the card; and checking the drive helper's version no longer holds up daemon startup (#625).
- **Copy Link**'s refusal for an older link now points to **Share…** instead of `drive.proton.me`, and the user guide explains expired and older-link refusals (#223).
- A file or folder whose name Proton Drive can't decrypt is no longer renamed on this computer to its internal ID: it's kept as it is, waiting on Home like a copy after a rename to a name this computer can't use, and syncs again once its name decrypts (#697).
- Log masking now hides every email address in a line or URL (including UTF-8 URL-encoded ones) and masks addresses in Share error messages, stops masking `@2x` image file names, and Share's invite check matches the same address rules (#219).
- Times in the names of saved versions and conflict copies, in `protondrive versions` and in the desktop trash follow the system's time zone rules. They could be an hour off where the rules changed recently.

## [0.2.0] - 2026-12-07

### Added

- Settings has an **About & help** card: the app's, the background service's and the drive helper's versions, with a warning when they differ (a sign of two installs mixed), **Open logs folder**, **Copy diagnostics** for a bug report (no file names or email; the last error only if you tick it) and **Report a problem**. Clicking the version in the sidebar opens it (#96).
- The virtual drive has a read-only **Shared with me** folder at its top, with what others share with you, listed live from Proton Drive. A file you open there is downloaded into a cache of its own, never into your files (#629). Settings can hide it (#638), the Shared with me page's **⋯** menu shows an item there in Files (#636), Files and Dolphin mark its downloaded files (#637), and Files shows it with the Public folder's icon (#651).
- Items shared with you as Editor or Admin can be changed in the drive's **Shared with me** folder: saves upload as new versions, new files and folders are added, and renames and moves stay within the share. A save that would replace a newer version is kept beside it, and one that can't be uploaded goes to Downloads (#635).
- Items shared with you as Editor or Admin can be deleted in the drive's **Shared with me** folder, with `rm`, `rmdir` or Files' **Move to Trash**: they go to the sharer's Proton Drive trash, never deleted for good, and a notification says the sharer can restore them (#654).

### Fixed

- Files and Nemo: while the virtual drive isn't mounted, files left in the drive's folder no longer show the emblems of Proton Drive items with the same names. Emblems come back once it mounts (#582).
- Virtual drive: a symbolic link left in the drive's hidden store by a sync before links were skipped no longer shows as a folder you can't open, whose delete moved Proton Drive's copy to the trash. The app removes the link (never what it points to), says in Activity where it pointed, and Proton Drive's item shows in the drive again (#588).
- Symbolic links in the sync folder no longer flood Activity with a line each at every start: each sync adds one line for the links it skipped, and a notification says once that links aren't synced, and again only if more are found (#579).
- Files and Nemo no longer show an item's status from before a change made while its folder's status was being fetched (an uploading file showing as synced, say): such an answer is set aside and the status asked for again (#580).
- A conflict at a path under a symbolic link, left by a sync before links were skipped, no longer stays listed in Needs attention: it goes with the link's records, as do edit baselines and holds kept there (#587).
- Moving a folder to the Trash in the drive when it holds a file in conflict no longer trashes items in it that the drive didn't show: a folder another device put where yours was moved away, or a cloud folder where this computer has a file. They stay in Proton Drive (#484).
- Removing an empty folder in the drive right after moving its last item out no longer trashes the folder with that item in it when Proton Drive refuses the move: the folder stays, with the item, and shows again (#477).
- Saving over a file through the drive no longer writes into a file another device had just renamed or moved: the moved file keeps its content, and what you saved is uploaded at the name you saved it under (#480).
- A copy kept on this computer after someone you share with renames its item in Proton Drive to a name Linux can't use no longer uploads again as a new item on its own: Home lists it with **Upload as new** and **Keep only here**. Renaming the item over and over can't make you re-upload a folder each time any more (#541).
- Names from other people can no longer act on your terminal, notifications or log: `protondrive` prints line breaks, escapes and text-reversing marks in names escaped when its output is a terminal, every desktop notification shows `&`, `<` and `>` in its text as they are, and log lines show such characters escaped, so a name can't fake a line (#544).
- Move to Trash on a folder in the virtual drive keeps in Proton Drive what in it has a name this computer can't use, with the folders it is in, as a plain sync folder already did: you never saw those items (#545).
- The tray's notifications show an error with `&`, `<` or `>` in it as it is, and one starting with `-` no longer confuses `notify-send` (#601).
- Notification titles from the file manager menus show `&`, `<` and `>` in a file name as they are, not as `&amp;`, `&lt;` and `&gt;` (#606).
- A sync pass checks where an item is now before acting on its folder's listing: a file deleted here that was moved on the web meanwhile is no longer trashed from where it was, and a copy already moved to follow a web move is no longer moved back (#591).
- A folder trashed on the web just as a sync pass listed its parent is no longer made again on this computer and recorded as synced (#574).
- A new file coming down from Proton Drive no longer replaces a file you saved at the same path while it downloaded: yours stays, and the next pass keeps both (#575).
- The Arch package keeps the compiled CLI intact: `makepkg` stripped the script out of Bun's standalone binary, leaving only the Bun runtime, so the app showed "Can't reach the Proton Drive background service" and the daemon could not start (#627).

## [0.1.4] - 2026-12-02

### Security

- Conflict records left with an unsafe path from earlier versions are now cleaned up on start and each sync pass, and **Show in Files** on a conflict refuses any path outside the sync folder (#543).
- Symbolic links inside the sync folder are no longer followed: they are skipped rather than uploaded, downloads never write through a linked folder, and skipped links are noted in the log and Activity (#540).
- **Show in Files** in Activity and Shared now refuses symbolic links that lead outside the sync folder, as well as broken or looping links (#556).
- Items skipped because their Proton Drive name can't exist on Linux are now summarised per pass instead of writing one activity log entry per item (#542).
- The app's `tokio` dependency is updated to 1.54.1, which fixes a race condition in `tokio::time::Interval` (#610).

### Added

- Releases are signed: `SHA256SUMS.asc` and the `.rpm` carry a signature from the project's release key (fingerprint in the README), so you can check a download is the one this project published, and `rpm -K` and `rpm -i` accept the `.rpm` once the key is imported (#523).
- Dolphin on KDE Plasma 5 and 6 now shows each item's sync status icon, as GNOME Files and Nemo do, with every install: the .deb, .rpm and Arch package and `install.sh --system` once Dolphin restarts; the AppImage and `install.sh --user` after you log out and back in. They add a Plasma login script so Dolphin finds the plugin in `~/.local/lib` (#593, Plasma 5 #617; not in the Arch package, since Arch has no Plasma 5). The plugin needs Qt 6.8 or newer (Qt 5.15 on Plasma 5): with an older Qt they skip it (#615).
- The AppImage now sets up the file managers on each run, pointing at where it is: Dolphin's Proton Drive menu, and the Nemo and Nautilus extensions (status icons and right-click menu) when `nemo-python` or `nautilus-python` is installed. It leaves a package or `install.sh --user` install alone, never replaces a file it didn't write, and the menu and extensions disappear or go quiet if the AppImage is deleted. `<AppImage> --share` and `--tab` now open the app (#554).
- KDE's Dolphin and Cinnamon's Nemo now have **Always keep on this device**, **Free up space** and **Hide from this computer** in the right-click menu, as GNOME Files does, and **Share…** too (Nemo also has **Copy Link**). Dolphin shows results as desktop notifications, from the new `--notify` option of `protondrive pin`, `free` and `hide`, which now take several paths (#553).

### Fixed

- A folder or file synced through a symbolic link before links were skipped (#540) no longer shows as synced, and removing the link or replacing it with a real folder no longer moves its copy in Proton Drive to the trash: the first time the app sees such a link, it forgets what it synced through it, without changing anything on this computer or in Proton Drive (#578). One case remains: a link replaced with a real folder before updating still moves Proton Drive's copies of what was in it to the Proton Drive trash, where they can be restored; the user guide says how (#585).
- A symbolic link no longer shows a status icon in Files or Nemo, in either layout: in a folder kept on this computer it showed the **Always keep** icon of what Proton Drive has at its name, though links aren't synced (#586).
- `protondrive status <path>` now reports a symbolic link (and anything inside one) as `not synced` instead of reporting Proton Drive's item at that name (#590).
- A sync pass no longer reads every record for each folder it goes into: unhiding or syncing a folder with thousands of folders in it no longer slows down as it goes, nor makes the daemon too busy to answer the app (#568).
- Cinnamon's Nemo extension now asks the daemon for each file's real sync state and configured sync folder (and follows live updates) instead of marking every file under `~/ProtonDrive` as synchronized (#530).
- Releases now attach the matching Arch `PKGBUILD` alongside the tarball, and the `PKGBUILD` lists only `x86_64` (#535).
- Activity entries for **Shared with me** items now record the item's name and kind directly so shared folders, Docs, and Sheets show the right icon (#493).
- Standalone CLI `sync` and `conflicts resolve` commands now log sync engine decisions and activity entries under `[sync]` in `proton-drive.log`, matching the daemon (#188).
- GNOME Files (Nautilus) now names the refused action (keep, free up space, or hide) in refusal notifications instead of always saying "Can't hide", and escapes markup and leading dashes passed to `notify-send` (#594).
- KDE Plasma (Baloo and the KIO thumbnailer) and Xfce (Tumbler) thumbnailers and indexers are now recognised as background readers in the virtual drive so browsing online-only folders no longer triggers background downloads (#534).

### Changed

- The project moved to [github.com/kosidhar/proton-drive-linux](https://github.com/kosidhar/proton-drive-linux). Links to the old address still lead there, and nothing changes for an installed app: its commands, package name and settings stay the same (#612).
- A sync pass downloads up to 6 new files of a folder at once instead of one after another: a first sync, a kept folder or a folder of many small files comes down several times faster. Anything else (edits, moves, deletes, conflicts) is still taken one at a time, in its order (#560).
- A sync pass fetches the listings of the next 4 subfolders it goes into ahead, while it is busy with the one before them: a tree of many small folders (a show's episodes, a game) syncs faster, and a pass after a restart reaches new files sooner. A listing fetched ahead is used only if it is at most 5 seconds old and nothing has changed in Proton Drive since, as far as the app can tell (a change it made itself, or one Proton Drive has told it of); otherwise the folder is listed again when the pass gets there. Each listing is still recorded and acted on when the pass reaches its folder (#561).

## [0.1.3] - 2026-11-26

### Fixed

- The `.rpm` installs on Fedora again: it no longer claims shared folders such as `/usr/share/icons/hicolor`, which
  conflicted with `hicolor-icon-theme` and many other packages. The release check now installs the `.rpm` on Fedora
  too (#548).

## [0.1.2] - 2026-11-26

### Security

- Names from Proton Drive are now checked before they become paths on this computer. Names are encrypted, so Proton's
  servers can't check them: someone with edit rights on a folder you share could give an item a name with `..` or `/`
  that made a sync write outside the sync folder. Such items are now skipped, without deleting or trashing anything,
  and no path the app uses can lead outside the sync folder (#536). Reported on Reddit: thank you.
- Without a keyring, the app now says that your session is saved in a file: in the log, in `protondrive auth status`
  and in Settings › Account. `PROTONDRIVE_NO_FILE_SESSION=1` makes it refuse the file and leave you signed out instead
  (#537).

### Fixed

- A file renamed in Proton Drive to a name longer than 255 bytes no longer has its copy on this computer deleted
  (#536).

### Added

- A release checklist (`RELEASING.md`) and a check that installs each release's `.deb` in clean Ubuntu 22.04 and
  Debian 12 before it's published (#510).
- Every pull request now runs all the tests automatically (#518).
- This changelog, a security policy, a contributor guide, and issue templates (#519).
- A README for people installing the app, with screenshots, and an install guide, a user guide and a command-line
  reference in `docs/` (#521).

## [0.1.1] - 2026-11-26

### Fixed

- The app and the online-only drive helper now run on Ubuntu 22.04, Debian 12 and anything newer. v0.1.0's needed
  glibc 2.43, so they wouldn't start on Ubuntu 22.04 / 24.04, Debian 12 / 13 or Mint 22 (#505).
- The `.deb` and `.rpm` now recommend what the Files integration and the tray icon need, so `apt` and `dnf` install
  them with the app (#506).

## [0.1.0] - 2026-11-25

The first public pre-release.

### Added

- Two-way sync between Proton Drive's My files and a local folder (`~/ProtonDrive`), with conflicts kept as copies.
- A virtual drive: everything in your Proton Drive is listed in Files, and online-only files download when an app
  opens them. **Always keep on this device**, **Free up space** and **Hide from this computer** are in Files'
  right-click menu, and status icons show what's where.
- Proton Docs and Sheets appear in the drive as read-only files that open in your browser.
- Sharing: share links and invitations from Files, a **Shared** page for what you share, and a **Shared with me**
  page to accept invitations and to open, download or leave shared items.
- An app and a tray menu with status, storage, activity and settings, and Proton Drive's trash on the web.
- Packages: `.deb`, `.rpm`, AppImage and a tarball.

[Unreleased]: https://github.com/kosidhar/proton-drive-linux/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/kosidhar/proton-drive-linux/releases/tag/v0.3.0
[0.2.0]: https://github.com/kosidhar/proton-drive-linux/releases/tag/v0.2.0
[0.1.4]: https://github.com/kosidhar/proton-drive-linux/releases/tag/v0.1.4
[0.1.3]: https://github.com/kosidhar/proton-drive-linux/releases/tag/v0.1.3
[0.1.2]: https://github.com/kosidhar/proton-drive-linux/releases/tag/v0.1.2
[0.1.1]: https://github.com/kosidhar/proton-drive-linux/releases/tag/v0.1.1
[0.1.0]: https://github.com/kosidhar/proton-drive-linux/releases/tag/v0.1.0
