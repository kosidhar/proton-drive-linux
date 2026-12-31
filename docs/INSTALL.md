# Installing Proton Drive for Linux

## What you need

- A 64-bit Intel or AMD PC (x86_64). There's no ARM build yet.
- Ubuntu 22.04, Debian 12 or newer, or another distribution with glibc 2.35 or newer. `ldd --version` shows yours.
- A Proton account with Proton Drive.
- For online-only files (the virtual drive): FUSE 3. The `.deb`, `.rpm` and Arch packages install it.

Download the package for your system from the [releases page](https://github.com/kosidhar/proton-drive-linux/releases).
[Check your download](#check-your-download) before you install it.

## Check your download

Every release lists its files' SHA-256 checksums in `SHA256SUMS`. From v0.1.4 on, `SHA256SUMS.asc` is a signature over
that list, made with the project's release key, so you can check that your file is the one this project published. The
key is `kosidhar-protondrive-release-key.asc`, on every release and in the repository (`packaging/linux/`). Its
fingerprint is:

```
59BA 0BB7 EB1B D663 2452  ED71 610B DB61 48EE 6FA2
```

Download `SHA256SUMS`, `SHA256SUMS.asc` and the key next to your file, then, from that folder:

```bash
gpg --import kosidhar-protondrive-release-key.asc
gpg --verify SHA256SUMS.asc SHA256SUMS
sha256sum -c SHA256SUMS --ignore-missing
```

`gpg --verify` must say `Good signature from "kosidhar-protondrive release signing"`, and the primary key fingerprint
it shows must be the one above. It also warns that the key isn't certified with a trusted signature: that's expected,
and the fingerprint is what you check. Then `sha256sum` must say `OK` for your file. Releases before v0.1.4 have only
`SHA256SUMS`.

## Debian, Ubuntu, Mint and Pop!_OS (`.deb`)

From the folder you downloaded it to:

```bash
sudo apt install ./kosidhar-protondrive-<version>-linux-amd64.deb
```

Use `apt` rather than `dpkg -i` or double-clicking: `apt` also installs FUSE and the recommended `python3-nautilus` and
`gir1.2-ayatanaappindicator3-0.1`, so the status icons and right-click menu in Files and the tray icon work straight
away.

- **Files:** restart it once (`nautilus -q`, or log out and back in) so it loads the extension.
- **The tray icon:** Ubuntu shows it out of the box. On other GNOME desktops, enable the "AppIndicator and
  KStatusNotifierItem Support" extension.
- **Cinnamon:** for Nemo's status icons and right-click menu, also install `nemo-python`, then restart Nemo (`nemo -q`).
- **KDE Plasma:** Dolphin's right-click menu (a **Proton Drive** submenu) needs nothing more. It shows results as desktop
  notifications. On Plasma 5 and 6, Dolphin also shows the status icons after Dolphin is restarted (close every Dolphin
  window).

To update, install the new version's `.deb` the same way.

## Fedora (`.rpm`)

From v0.1.4 on, the `.rpm` is signed with the release key too. Import the key once (see
[Check your download](#check-your-download)), so `rpm -K` and `rpm -i` can check the package's signature:

```bash
sudo rpm --import kosidhar-protondrive-release-key.asc
sudo dnf install ./kosidhar-protondrive-<version>-linux-x86_64.rpm
```

`dnf` also installs the recommended `nautilus-python` and `libayatana-appindicator-gtk3`, unless you've turned off
weak dependencies. If you have, install those two yourself.

- **Files:** restart it once (`nautilus -q`) so it loads the extension.
- **The tray icon:** on GNOME, enable the "AppIndicator and KStatusNotifierItem Support" extension.
- **Dolphin:** On Plasma 6, Dolphin shows the sync status icons after Dolphin is restarted (close every Dolphin window).

The `.rpm` is built and checked less often than the `.deb`. Please report anything that doesn't work.

## Fedora Atomic (Silverblue, Kinoite, Bazzite)

You have two options on immutable Fedora desktops. Either way, [check your download](#check-your-download) first.

- **Layer the `.rpm` with `rpm-ostree`:**
  ```bash
  rpm-ostree install ./kosidhar-protondrive-<version>-linux-x86_64.rpm
  systemctl reboot
  ```
  After rebooting, the app, background service, tray icon, and file manager integrations (Dolphin's right-click menu on
  Kinoite and KDE Bazzite, or GNOME Files on Silverblue and GNOME Bazzite) are installed as a layered package that stays
  in place across OS updates. On GNOME, layer `nautilus-python` and `libayatana-appindicator-gtk3` too, since
  `rpm-ostree` skips weak dependencies by default. To remove it later, run `rpm-ostree uninstall kosidhar-protondrive`
  and reboot. On Plasma 6 (Kinoite, KDE Bazzite), Dolphin shows the sync status icons after Dolphin is restarted (close every Dolphin window).
- **Run the [AppImage](#appimage-any-distribution-nothing-to-install):** no package layering or reboot needed. On first
  run it sets up Dolphin's right-click menu (and the GNOME Files or Nemo extension if `nautilus-python` or `nemo-python`
  is already installed) plus the Proton Docs and Sheets open handler. On Plasma 6 it also adds Dolphin's sync status
  icons, shown after you log out and back in.

## Arch Linux and Manjaro

Download `kosidhar-protondrive-<version>-linux-x86_64.tar.gz` and `PKGBUILD` from the same release on the
[Releases](https://github.com/kosidhar/proton-drive-linux/releases) page, put both in one folder, and run `makepkg -si`
there. For the Files integration and the tray icon, install `nautilus-python` and `libayatana-appindicator`. On Plasma 6, Dolphin shows the sync status icons after Dolphin is restarted (close every Dolphin window).

## AppImage (any distribution, nothing to install)

```bash
chmod +x kosidhar-protondrive-<version>-linux-x86_64.AppImage
./kosidhar-protondrive-<version>-linux-x86_64.AppImage
```

Each time it runs, the AppImage sets up the following, pointing at where the AppImage is now (all under `~/.local/share`, except the Dolphin status icons):
- the Proton Docs and Sheets file types and an open handler, so the `.protondoc` and `.protonsheet` files open in
  your browser;
- the Proton Drive submenu of KDE's Dolphin (keep, free up space, hide, share, sync);
- on Cinnamon, the Nemo extension (status icons and the same right-click menu), if `nemo-python` is installed;
- on GNOME, the Files extension (status icons and right-click menu), if `nautilus-python` is installed;
- on KDE Plasma 5 and 6, Dolphin's sync status icons: the plugin in `~/.local/lib/qt6/plugins` (`qt5` on Plasma 5) and
  a login script in `~/.config/plasma-workspace/env`, unless a package already has them. Dolphin shows them after you log out and back
  in, and the AppImage says so once.

Files and Nemo only load extensions when they start, so after the first run quit them once (`nautilus -q`,
`nemo -q`). The status icons need `nautilus-python` or `nemo-python` from your distribution; the AppImage can't
bring them. If you move the AppImage, the next run points everything at the new place. If you delete it, the Dolphin
menu disappears, the status icons stop showing too, and the Files and Nemo extensions do nothing.

The AppImage and `./install.sh --user` write the same files, under `~/.local/share`, `~/.local/lib` and `~/.config`. With the tarball's
`~/.local/bin/protondrive` present, the AppImage leaves those files alone, so the `--user` install wins. With a
`.deb` or `.rpm` installed (`/usr/bin/protondrive`), the AppImage removes its own copies the next time it runs, but
only files that are still identical to the ones inside it, so nothing is shown twice. It never replaces a file it
didn't write.

To remove everything it sets up:

```bash
rm -f ~/.local/share/applications/io.github.kosidhar.ProtonDrive.OpenDoc.desktop \
   ~/.local/share/mime/packages/io.github.kosidhar.ProtonDrive.xml \
   ~/.local/share/icons/hicolor/scalable/mimetypes/application-vnd.proton.{doc,sheet}.svg \
   ~/.local/share/kio/servicemenus/protondrive.desktop \
   ~/.local/share/nautilus-python/extensions/kosidhar_protondrive_nautilus.py \
   ~/.local/share/nemo-python/extensions/proton_drive_nemo.py \
   ~/.local/share/icons/hicolor/scalable/emblems/emblem-protondrive-*.svg \
   ~/.local/share/proton-drive-linux/appimage \
   ~/.local/lib/qt6/plugins/kf6/overlayicon/protondrive_overlay.so \
   ~/.local/lib/qt5/plugins/kf5/overlayicon/protondrive_overlay.so
# Dolphin's login script, unless you've edited its first line
f="${XDG_CONFIG_HOME:-$HOME/.config}/plasma-workspace/env/protondrive-qt-plugins.sh"
if [ "$(head -n 1 "$f" 2>/dev/null)" = '# X-Kosidhar-ProtonDrive=true' ]; then rm -f "$f"; fi
update-mime-database ~/.local/share/mime
```

Dolphin stops showing the status icons after your next log-in.

For online-only files the AppImage needs FUSE 3 (`fuse3`) installed on your system.
Before deleting the AppImage, turn off
**Start Proton Drive when I log in** in Settings, or delete `~/.config/autostart/kosidhar-protondrive.desktop`.

## Tarball (any distribution, installed for your user)

```bash
tar xf kosidhar-protondrive-<version>-linux-x86_64.tar.gz
cd kosidhar-protondrive-<version>-linux-x86_64
./install.sh --user          # into ~/.local; no root needed
```

It installs the app, the service and the Files extension, but not their dependencies. From your distribution, install:
- FUSE 3 (`fuse3`), for online-only files;
- the Python bindings for Files (`python3-nautilus` or `nautilus-python`), for the status icons and right-click menu;
- an AppIndicator library (`gir1.2-ayatanaappindicator3-0.1` or `libayatana-appindicator-gtk3`), for the tray icon.

`./install.sh --system` installs into `/usr` instead (as root), and `--uninstall` removes either. Both add
Dolphin's sync status icons on Plasma 5 and 6. After `--system`, Dolphin shows them once every Dolphin window is closed; after
`--user`, after you log out and back in (the install adds a small Plasma login script that lets Dolphin find the plugin).

## The first run

1. Open **Proton Drive** from your app menu. It starts the background service.
2. Sign in. Proton's sign-in page opens in your browser, so the app never sees your password. Your session is kept in
   the system keyring, or, where there's no keyring, in a file in the app's data folder
   (`~/.local/share/proton-drive-linux/auth-session.json`) that only you can read. Anything running as you can read
   that file too, so a keyring is better: install GNOME Keyring or KWallet (or any Secret Service provider) and sign in
   again. The app tells you when it's using the file: Settings > Account shows a line about it, `protondrive auth
   login` and `protondrive auth status` say where the session is, and the log has a warning.
   If you'd rather have no stored session than a file, sign out first (**Sign out** in Settings, which deletes the
   file), then set `PROTONDRIVE_NO_FILE_SESSION=1` for your whole session: put that line in
   `~/.config/environment.d/protondrive.conf` and log out and back in. On desktops that start through systemd, such as
   GNOME and KDE Plasma, that reaches the app, the login autostart and the systemd service alike. With no keyring,
   signing in then fails with a clear error and you stay signed out. A session file that already exists is still
   read, which is why you sign out first.
3. Proton Drive appears in Files' sidebar and starts syncing.

From then on, Proton Drive starts when you log in, without opening its window. To change that, use **Start Proton
Drive when I log in** in Settings, or your desktop's startup apps. It's an ordinary autostart entry
(`~/.config/autostart/kosidhar-protondrive.desktop`).

If you'd rather have systemd run it, the packages also include a user service:
`systemctl --user enable --now protondrive.service`. Then no autostart entry is written. You only need one of the
two.

## Uninstalling, or going back to an older version

While the virtual drive is on, your downloaded files live in a hidden folder, not in `~/ProtonDrive` itself, on another
disk if you [chose one](USER_GUIDE.md#moving-downloaded-files-to-another-disk) (connect it first). An
uninstall leaves them there. An older version, which knows nothing of that folder, would take the empty
`~/ProtonDrive` for files you deleted, and move them to the Proton Drive trash. So:

1. **Switch the virtual drive off first:** in Settings, turn off **Show online-only files in Files (virtual drive)**.
   That moves your files back into your sync folder.
2. **If you're leaving for good, sign out:** use **Sign out** in Settings, so your session doesn't stay in the keyring.
3. **Quit Proton Drive:** **Quit Proton Drive** in the tray menu. Without a tray, run
   `curl -s -X POST http://127.0.0.1:49152/api/quit`. Check that `pgrep -a protondrive` prints nothing.
4. **Uninstall:** `sudo apt remove kosidhar-protondrive`, `sudo dnf remove kosidhar-protondrive`,
   `rpm-ostree uninstall kosidhar-protondrive` (then reboot, on Fedora Atomic), `sudo pacman -R kosidhar-protondrive`,
   or `./install.sh --uninstall` for the tarball.

Your files in `~/ProtonDrive` and in Proton Drive are left alone. So is the app's own data: the sync database and
caches, in `~/.local/share/proton-drive-linux`, and its logs, in `~/.local/state/proton-drive-linux`. Delete those
folders yourself if you won't install it again. Up to 0.3.0 they were called `proton-drive-ubuntu`: the first start of a
newer version renames them, and leaves links at the old names for an older version installed again.

## Building the packages yourself

[CONTRIBUTING.md](../CONTRIBUTING.md#building-from-source) covers building and installing from source. The release
packages come from:

```bash
./packaging/linux/package.sh
```

It writes the `.deb`, `.rpm`, AppImage, tarball and Arch `PKGBUILD` to `dist/release/`.
- **Docker:** it needs Docker, because the app and the drive helper are built in an Ubuntu 22.04 container
  (`packaging/linux/build-portable.sh`). That's what lets the packages run on glibc 2.35 and newer.
- **The glibc floor:** the packages declare the newest glibc their binaries need, and the build stops if that is newer
  than 2.35.
- **Without Docker:** `--native` builds on your own system, and `--allow-newer-glibc` lifts the limit. Those packages
  only run on systems as new as yours.
- **Flatpak:** `packaging/linux/flatpak-bundle.sh` builds a Flatpak bundle. It isn't published, and in it Proton Drive
  is a plain folder, with no virtual drive.
