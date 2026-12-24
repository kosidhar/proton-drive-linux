<div align="center">

<img src="assets/app-icon/hicolor/128x128/apps/io.github.kosidhar.ProtonDrive.png" alt="" width="96" height="96">

# Proton Drive for Linux

**An unofficial desktop app for Proton Drive.** Your whole Drive in Files, with files that download only when you
open them, two-way sync, and sharing, built on Proton's own Drive SDK.

[![CI](https://github.com/kosidhar/proton-drive-linux/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/kosidhar/proton-drive-linux/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/kosidhar/proton-drive-linux?include_prereleases&label=release)](https://github.com/kosidhar/proton-drive-linux/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

<img src="docs/images/files.png" alt="Proton Drive in GNOME Files: folders and files with status icons for kept, downloaded, online only and syncing, and Proton Docs and Sheets" width="820">

<sub>Proton Drive in GNOME Files: an illustration with made-up files. The icons show what's kept on this computer,
downloaded, online only, or syncing.</sub>

</div>

> **Unofficial.** Not made, endorsed or supported by Proton AG. "Proton" and "Proton Drive" are trademarks of
> Proton AG. This is early software that syncs your files: keep backups.

## What it does

**Your Drive in Files**
- **Everything is listed:** all of your My files shows up as a drive in Files. Files that aren't on this computer take
  no space and download when an app opens them. Large ones, a film say, open at once and come down as they play.
- **Status icons** on your files and folders: kept on this device, downloaded, partly here, online only, syncing, or
  needs attention.
- **The right-click menu:** **Always keep on this device**, **Free up space**, **Hide from this computer**,
  **Share…**, **Copy Link** and **Version history…**.
- **Proton Docs and Sheets** show up as files that open in your browser.

**Sync you can trust**
- **Two-way:** changes on either side arrive within seconds.
- **It never deletes or overwrites anything in your Proton Drive** unless you deleted or changed it yourself. When it's
  unsure, it keeps both copies.
- **Conflicts** are kept as copies, side by side.
- **Other folders** too: back up `~/Documents`, say, under this computer in Proton Drive's **Computers**, synced both
  ways.

**An app and a tray menu**
- **Home:** whether you're in sync, and what needs you.
- **Shared:** your share links (with passwords and expiry dates) and the people you've invited.
- **Shared with me:** invitations to accept, and what others share with you.
- **Backups:** the other folders you back up.
- **Activity:** what was synced.
- **Version history:** a file's earlier versions, to restore or save as a copy.
- **Settings:** your account, the drive, and apps blocked from downloading.
- **The tray** shows the same status.

**Private by design**
- **Sign-in:** you sign in on Proton's own page in your browser, so the app never sees your password.
- **Encryption** happens on your computer, through Proton's Drive SDK, as in Proton's own apps.
- **The app talks only to Proton.** It sends no analytics or crash reports.

## Install

You need a 64-bit Intel or AMD PC with Ubuntu 22.04, Debian 12 or newer (or any distribution with glibc 2.35 or newer),
and a Proton account with Drive. Download your package from the
[releases page](https://github.com/kosidhar/proton-drive-linux/releases), then:

| System | Package | Install it with |
| :--- | :--- | :--- |
| Ubuntu, Debian, Mint, Pop!_OS | `.deb` | `sudo apt install ./kosidhar-protondrive-<version>-linux-amd64.deb` |
| Fedora | `.rpm` | `sudo dnf install ./kosidhar-protondrive-<version>-linux-x86_64.rpm` |
| Arch, Manjaro | `.tar.gz` | `makepkg -si` with that release's PKGBUILD ([how](docs/INSTALL.md#arch-linux-and-manjaro)) |
| AppImage | The same as the package for your desktop: on first run it sets up Dolphin's menu and, on Plasma 5 and 6, its status icons, and the Files and Nemo extensions when `nautilus-python` or `nemo-python` is installed (see [INSTALL](docs/INSTALL.md#appimage-any-distribution-nothing-to-install)) |
| Anything else | `.AppImage` | `chmod +x` it, then run it |
| Anything else, installed | `.tar.gz` | `./install.sh --user` from the extracted folder |

Then open **Proton Drive** from your app menu and sign in. Restart Files once (`nautilus -q`, or log out and back in)
so it shows the status icons and the right-click menu. From then on, Proton Drive starts when you log in.

The `.deb` and `.rpm` also install what the Files integration and the tray icon need. The tarball doesn't, and the
AppImage only adds the Files and Nemo extensions when `nautilus-python` or `nemo-python` is installed:
[docs/INSTALL.md](docs/INSTALL.md) says what to add.

The install guide also covers each package in detail, and how to uninstall safely.

**Verify your download.** From v0.1.4 on, each release has `SHA256SUMS.asc`, a signature over its checksums made with
the project's release key, fingerprint `59BA 0BB7 EB1B D663 2452  ED71 610B DB61 48EE 6FA2`. [docs/INSTALL.md](docs/INSTALL.md#check-your-download) says
how to check it.

## Works best with

| Desktop | What you get |
| :--- | :--- |
| GNOME (Files) | Everything: the drive, the status icons and the right-click menu |
| Cinnamon (Nemo) | The drive, the app, the status icons and the right-click menu (needs `nemo-python`) |
| KDE Plasma (Dolphin) | The drive, the app, the right-click menu in a **Proton Drive** submenu, and on Plasma 5 and 6 the status icons, with every install. After the AppImage or `install.sh --user`, Dolphin shows them after you log out and back in |
| Anything else | The drive as a folder, the app, and the tray icon where the desktop supports one |

It's used every day on GNOME. Other desktops are less tested, so reports are very welcome.

## Screenshots

<table>
  <tr>
    <td align="center" width="50%"><img src="docs/images/home.png" alt="Home: up to date, the drive mounted, and Proton storage"><br><sub><b>Home</b></sub></td>
    <td align="center" width="50%"><img src="docs/images/backups.png" alt="Backups: this computer's name, and two folders backed up, both up to date"><br><sub><b>Backups</b></sub></td>
  </tr>
  <tr>
    <td align="center" width="50%"><img src="docs/images/activity.png" alt="Activity: what was uploaded, downloaded and shared"><br><sub><b>Activity</b></sub></td>
    <td align="center" width="50%"><img src="docs/images/versions.png" alt="Version history: a file's earlier versions, each with Save a copy and Restore"><br><sub><b>Version history</b></sub></td>
  </tr>
  <tr>
    <td align="center" width="50%"><img src="docs/images/share.png" alt="The Share window: a link with a password and expiry, and invited people"><br><sub><b>Sharing</b></sub></td>
    <td align="center" width="50%"><img src="docs/images/shared.png" alt="Shared: the items you share"><br><sub><b>Shared</b></sub></td>
  </tr>
  <tr>
    <td align="center" width="50%"><img src="docs/images/shared-with-me.png" alt="Shared with me: an invitation and items others shared"><br><sub><b>Shared with me</b></sub></td>
    <td align="center" width="50%"><img src="docs/images/settings.png" alt="Settings: account, drive, blocked apps"><br><sub><b>Settings</b></sub></td>
  </tr>
</table>

The app's screenshots show made-up data. `scripts/readme-screenshots.sh` regenerates them, and
`scripts/files-illustration.sh` redraws the Files illustration.

## How it works

- **A background service** (`protondrive daemon`, TypeScript on [Bun](https://bun.sh)) does the syncing through
  Proton's official [Drive SDK](https://github.com/ProtonDriveApps/sdk). The SDK handles all of the encryption.
- **The app** (`protondrive-gui`, Rust and [egui](https://github.com/emilk/egui)) and the tray talk to the service
  locally.
- **The virtual drive** is a small FUSE helper (`protondrive-vfs`, Rust). It lists everything, and asks the service to
  download a file when an app opens it.
- **The Files integration** is a Nautilus extension that asks the service for each file's state.

Four rules come before everything else:
- nothing in your Proton Drive is trashed or overwritten unless you deleted or changed it;
- the sync records are written before the files;
- a missing local file is never taken as a delete when its folder may be gone;
- when in doubt, both copies are kept.

## Status

This is an early pre-release (`0.x`). It has been in daily use on a real account since early November 2026. Before
each release is published, its `.deb` is installed on clean Ubuntu 22.04 and Debian 12 and its programs are run there,
and about 2,500 automated tests run on every change. It was built with a lot of help from AI coding tools; every
change goes through those tests and a review.

**Not there yet:** an ARM build.

The [open issues](https://github.com/kosidhar/proton-drive-linux/issues) list the rest.

## Documentation

| | |
| :--- | :--- |
| [Installing](docs/INSTALL.md) | Every package, starting at login, uninstalling safely, building the packages |
| [Using it](docs/USER_GUIDE.md) | The drive, the icons and right-click menu, deleting, the app and the tray |
| [Command line](docs/CLI.md) | Every `protondrive` command |
| [Changelog](CHANGELOG.md) | What changed in each release |
| [Contributing](CONTRIBUTING.md) | Building from source, the checks, and the project's rules |
| [Security](SECURITY.md) | Reporting a security problem privately |

## Contributors

Thank you to everyone who has added code to the app:

- [@maximilienleclei](https://github.com/maximilienleclei) made syncing faster: new files download several at once
  ([#562](https://github.com/kosidhar/proton-drive-linux/pull/562)), folder listings are fetched ahead ([#563](https://github.com/kosidhar/proton-drive-linux/pull/563)),
  and big folders no longer slow a sync down ([#570](https://github.com/kosidhar/proton-drive-linux/pull/570)).
- [@mekwall](https://github.com/mekwall) fixed the Arch package, whose background service couldn't start
  ([#628](https://github.com/kosidhar/proton-drive-linux/pull/628)).
- [@matiasfreitas](https://github.com/matiasfreitas) had the idea of keeping downloaded files on another disk, and wrote
  its first version ([#790](https://github.com/kosidhar/proton-drive-linux/pull/790)).

Want to help? See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT, see [LICENSE](LICENSE). Third-party parts are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
