#!/usr/bin/env bash
# Universal Linux installer for Proton Drive (works on Ubuntu, Debian, Fedora, Arch,
# openSUSE, Linux Mint, Pop!_OS, Manjaro, NixOS/FHS, Void, Gentoo, etc.)
#
# Usage:
#   ./install.sh [--user | --system] [--uninstall]
#
# Defaults to --user (~/.local) when run as a non-root user, or --system (/usr) when run as root.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Support running either from inside an extracted release tarball or from the git repo root
if [ -x "$HERE/bin/protondrive-gui" ]; then
  SRC_Root="$HERE"
elif [ -x "$HERE/../../release/protondrive-gui" ]; then
  SRC_Root="$HERE/../.."
else
  SRC_Root="$HERE"
fi

MODE=""
UNINSTALL=0
while [ $# -gt 0 ]; do
  case "$1" in
    --user) MODE="user"; shift ;;
    --system) MODE="system"; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help)
      echo "Usage: $0 [--user | --system] [--uninstall]"
      exit 0
      ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

if [ -z "$MODE" ]; then
  if [ "$(id -u)" -eq 0 ]; then
    MODE="system"
  else
    MODE="user"
  fi
fi

if [ "$MODE" = "system" ]; then
  PREFIX="/usr"
  SYSTEMD_USER_DIR="/usr/lib/systemd/user"
else
  PREFIX="$HOME/.local"
  SYSTEMD_USER_DIR="$HOME/.config/systemd/user"
fi

# Where the app keeps its data (src/sdk/config.ts): $PROTON_DRIVE_CACHE_DIR, else $XDG_DATA_HOME (or ~/.local/share)
# /proton-drive-linux; under sudo, the invoking user's. Its old name, until the service has renamed it and left a link
# there (#809, src/sdk/dataFolders.ts)
proton_app_dir() {
  if [ -n "${PROTON_DRIVE_CACHE_DIR:-}" ]; then
    echo "$PROTON_DRIVE_CACHE_DIR"
    return
  fi
  local home="$HOME" data="${XDG_DATA_HOME:-}"
  if [ "$(id -u)" -eq 0 ] && [ -n "${SUDO_USER:-}" ]; then
    home="$(getent passwd "$SUDO_USER" | cut -d: -f6)"
    data=""
  fi
  data="${data:-$home/.local/share}"
  local old="$data/proton-drive-ubuntu"
  if { [ -d "$old" ] || [ -L "$old" ]; } && [ "$(readlink "$old")" != proton-drive-linux ] &&
    [ ! -e "$data/proton-drive-linux/ubuntu-sync-state.sqlite" ]; then
    echo "$old"
  else
    echo "$data/proton-drive-linux"
  fi
}

# Where the virtual drive keeps the files when another folder than the app's own was chosen (#685), one folder per line:
# the one in use, and both ends of a move of them that stopped. Nothing when the app's own is used, or can't be told.
# Read as the user whose data it is: SQLite may write beside the database, which root would then own.
chosen_stores() {
  local -a as_user=()
  if [ "$(id -u)" -eq 0 ] && [ -n "${SUDO_USER:-}" ]; then as_user=(runuser -u "$SUDO_USER" --); fi
  command -v python3 >/dev/null 2>&1 || return 0
  "${as_user[@]}" python3 -c '
import json, os, sqlite3, sys, urllib.parse
db, own = sys.argv[1:]
# Unless something still has it open, nothing is made beside it
mode = "mode=ro" if os.path.exists(db + "-wal") else "immutable=1"
con = sqlite3.connect("file:" + urllib.parse.quote(db) + "?" + mode, uri=True)
meta = dict(con.execute("SELECT key, value FROM settings WHERE key IN (?, ?, ?, ?)", ("driveLayout", "layoutMoving", "backingDir", "backingDirMoving")))
con.close()
roots = []
if "backingDir" in meta and (meta.get("driveLayout") == "virtual" or "layoutMoving" in meta):
    roots.append(meta["backingDir"])
if "backingDirMoving" in meta:
    move = json.loads(meta["backingDirMoving"])
    roots += [move["from"], move["to"]]
shown = [root if root == own else os.path.dirname(root) for root in roots]
print("\n".join(dict.fromkeys(shown)))
' "$1" "$2" 2>/dev/null || true
}

# The virtual drive keeps the files in a hidden store while it is on. An uninstall never deletes or moves them: it
# says where they are and how to get them back into a plain folder.
warn_about_store() {
  local app store db chosen
  app="$(proton_app_dir)"
  store="$app/files"
  db="$app/ubuntu-sync-state.sqlite"
  chosen=""
  [ -f "$db" ] && chosen="$(chosen_stores "$db" "$store")"
  if [ -n "$chosen" ]; then
    cat <<WARNING

!!! Your downloaded Proton Drive files are still in the virtual drive's hidden store. Nothing there was deleted:
$(printf '%s\n' "$chosen" | sed 's/^/      /')
    The virtual drive was on, so your Proton Drive folder (by default ~/ProtonDrive) showed them only while Proton
    Drive ran. To get them back into that folder:
      1. connect the disk they are on, and reinstall Proton Drive, this version or a newer one;
      2. if it says that a move of downloaded files didn't finish, finish it or move them back;
      3. switch off "Show online-only files in Files (virtual drive)" in Settings, and wait until the files are back;
      4. uninstall again.
    Don't install an older version of Proton Drive until then: it knows nothing of that folder.
WARNING
    return 0
  fi
  [ -d "$store" ] || return 0
  [ -n "$(find "$store" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" ] || return 0
  cat <<WARNING

!!! Your Proton Drive files are still in the virtual drive's hidden store. Nothing there was deleted:
      $store
    The virtual drive was on, so your Proton Drive folder (by default ~/ProtonDrive) showed them only while Proton
    Drive ran. To get them back into that folder, either:
      - reinstall Proton Drive, switch off "Show online-only files in Files (virtual drive)" in Settings, wait until
        the files are back, then uninstall again (the safe way); or
      - move them by hand, for ~/ProtonDrive. First quit Proton Drive, which may still be running from the removed
        files (choose Quit Proton Drive in its tray menu, or close the app, then run the curl line), and check that
        pgrep prints nothing, or the moves below read as deletes. Then record that the files are back (python3 needs
        no sqlite3 command):
          curl -s -X POST http://127.0.0.1:49152/api/quit
          pgrep -a protondrive           # must print nothing
          fusermount3 -u -z ~/ProtonDrive; chmod 755 ~/ProtonDrive
          find "$store" -mindepth 1 -maxdepth 1 -exec mv -n -t ~/ProtonDrive {} +
          find "$store" -mindepth 1      # must print nothing: anything left has a name already taken
          python3 -c 'import sqlite3, sys; db = sqlite3.connect(sys.argv[1]); db.executemany("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", [("driveLayout", "plain"), ("virtualDriveWanted", "0")]); db.execute("DELETE FROM settings WHERE key = ?", ("layoutMoving",)); db.commit()' "$db"
          # or, with the sqlite3 command instead of python3:
          sqlite3 "$db" "INSERT OR REPLACE INTO settings (key, value) VALUES ('driveLayout', 'plain'), ('virtualDriveWanted', '0'); DELETE FROM settings WHERE key = 'layoutMoving';"
    Don't install an older version of Proton Drive until the files are back: it knows nothing of the store, takes the
    empty folder for files you deleted, and moves them to the Proton Drive trash.
WARNING
}

# The folders Qt 6 loads plugins from, one per line, most likely first (what qtpaths6 says, then the usual places),
# without repeats. Nothing is printed when there is no Qt 6. Dolphin's status icons plugin goes in the first one.
qt6_plugin_dirs() {
  local seen="" tool dir
  # a test hook: a fake root for the host's /usr (same name and meaning as AppRun's)
  local host="${PROTONDRIVE_HOST_ROOT:-}"
  local -a candidates=()
  for tool in qtpaths6 qtpaths-qt6; do
    command -v "$tool" >/dev/null 2>&1 || continue
    dir="$("$tool" --query QT_INSTALL_PLUGINS 2>/dev/null)" || continue
    case "$dir" in /*) candidates+=("$dir") ;; esac
  done
  # This machine's own architecture first: with a foreign one's Qt installed too, the glob would sort it ahead
  candidates+=("$host/usr/lib/$(uname -m)-linux-gnu/qt6/plugins" "$host"/usr/lib/*-linux-gnu/qt6/plugins "$host/usr/lib64/qt6/plugins" "$host/usr/lib/qt6/plugins")
  for dir in "${candidates[@]}"; do
    [ -d "$dir" ] || continue
    case "
$seen
" in *"
$dir
"*) continue ;; esac
    seen="$seen
$dir"
    echo "$dir"
  done
}

# The library folders a KF5 system may use (#617), one per line, this machine's own architecture first, without repeats
qt5_lib_dirs() {
  local host="${PROTONDRIVE_HOST_ROOT:-}" seen="" dir
  for dir in "$host/usr/lib/$(uname -m)-linux-gnu" "$host"/usr/lib/*-linux-gnu "$host/usr/lib64" "$host/usr/lib"; do
    [ -d "$dir" ] || continue
    case "
$seen
" in *"
$dir
"*) continue ;; esac
    seen="$seen
$dir"
    echo "$dir"
  done
}

# The first of those with KF5's KIOWidgets, which holds the KOverlayIconPlugin the Plasma 5 plugin needs; nothing
# without it. Qt 5's plugin folder is its qt5/plugins, and Qt 5 itself its libQt5Core.so.5.
kf5_lib_dir() {
  local dir
  while IFS= read -r dir; do
    if [ -n "$dir" ] && [ -e "$dir/libKF5KIOWidgets.so.5" ]; then
      echo "$dir"
      return 0
    fi
  done <<< "$(qt5_lib_dirs)"
  return 0
}

# Qt tags its symbols with the minor version that added them (#615). $1: a Qt Core library, $2: its first tag (Qt_6.0),
# $3: the tag the plugin needs (Qt_6.8). True when the library has tags but not that one. One with no tags at all, or
# not there, gets the benefit of the doubt.
qt_too_old() {
  [ -f "$1" ] && grep -qaF "$2" "$1" && ! grep -qaF "$3" "$1"
}

# Dolphin's status icons plugin for Plasma 6 (#593). $1 is where this install found it.
# --system: into Qt's own plugin folder. --user: into ~/.local/lib/qt6/plugins, which the Plasma login script
# (sync_login_script) adds to QT_PLUGIN_PATH. When a package already has the plugin, a user copy would shadow it (the
# user folder comes first), so it is taken back instead. So is it on a Qt too old to load the plugin.
install_dolphin_plugin() {
  local src="$1" plugin_dir dir installed="" core
  [ -f "$src" ] || return 0
  plugin_dir="$(qt6_plugin_dirs)"
  if [ -z "$plugin_dir" ]; then
    # Plasma 5 (#617) has no Qt 6 and needs none: there this would only mislead
    if [ -z "$(kf5_lib_dir)" ]; then
      echo "    Qt 6 isn't installed, so Dolphin's status icons were skipped"
      echo "    Run this again after installing Dolphin to add them."
    fi
    return 0
  fi
  # The plugin needs Qt 6.8's tag (#615). Its library is looked for next to the first plugin folder.
  core="${plugin_dir%%$'\n'*}"
  core="${core%/qt6/plugins}/libQt6Core.so.6"
  if qt_too_old "$core" Qt_6.0 Qt_6.8; then
    echo "    This Qt is older than 6.8, so Dolphin's status icons were skipped"
    [ "$MODE" = "system" ] || rm -f "$PREFIX/lib/qt6/plugins/kf6/overlayicon/protondrive_overlay.so"
    return 0
  fi
  if [ "$MODE" = "system" ]; then
    plugin_dir="${plugin_dir%%$'\n'*}"
    install -Dm644 "$src" "$plugin_dir/kf6/overlayicon/protondrive_overlay.so"
    echo "    Dolphin's status icons: $plugin_dir/kf6/overlayicon/protondrive_overlay.so"
    return 0
  fi
  while IFS= read -r dir; do
    if [ -f "$dir/kf6/overlayicon/protondrive_overlay.so" ]; then
      installed="$dir"
      break
    fi
  done <<< "$plugin_dir"
  if [ -n "$installed" ]; then
    rm -f "$PREFIX/lib/qt6/plugins/kf6/overlayicon/protondrive_overlay.so"
    echo "    Dolphin's status icons: already installed in $installed/kf6/overlayicon"
    return 0
  fi
  install -Dm644 "$src" "$PREFIX/lib/qt6/plugins/kf6/overlayicon/protondrive_overlay.so"
  echo "    Dolphin's status icons: $PREFIX/lib/qt6/plugins/kf6/overlayicon/protondrive_overlay.so"
}

# Its Plasma 5 build (#617), by the same rules in Qt 5's folders: ~/.local/lib/qt5/plugins for --user. Only where KF5's
# KIOWidgets is: Qt 5 alone is on many systems without Plasma 5, so without it nothing is said.
install_dolphin_plugin_kf5() {
  local src="$1" lib dir
  [ -f "$src" ] || return 0
  lib="$(kf5_lib_dir)"
  [ -n "$lib" ] || return 0
  if qt_too_old "$lib/libQt5Core.so.5" Qt_5.0 Qt_5.15; then
    echo "    This Qt 5 is older than 5.15, so Dolphin's status icons (Plasma 5) were skipped"
    [ "$MODE" = "system" ] || rm -f "$PREFIX/lib/qt5/plugins/kf5/overlayicon/protondrive_overlay.so"
    return 0
  fi
  if [ "$MODE" = "system" ]; then
    install -Dm644 "$src" "$lib/qt5/plugins/kf5/overlayicon/protondrive_overlay.so"
    echo "    Dolphin's status icons (Plasma 5): $lib/qt5/plugins/kf5/overlayicon/protondrive_overlay.so"
    return 0
  fi
  while IFS= read -r dir; do
    if [ -n "$dir" ] && [ -f "$dir/qt5/plugins/kf5/overlayicon/protondrive_overlay.so" ]; then
      rm -f "$PREFIX/lib/qt5/plugins/kf5/overlayicon/protondrive_overlay.so"
      echo "    Dolphin's status icons (Plasma 5): already installed in $dir/qt5/plugins/kf5/overlayicon"
      return 0
    fi
  done <<< "$(qt5_lib_dirs)"
  install -Dm644 "$src" "$PREFIX/lib/qt5/plugins/kf5/overlayicon/protondrive_overlay.so"
  echo "    Dolphin's status icons (Plasma 5): $PREFIX/lib/qt5/plugins/kf5/overlayicon/protondrive_overlay.so"
}

# --user: the Plasma login script ($1 is this install's copy) that puts the user plugin folders on QT_PLUGIN_PATH. It is
# there while either user copy is. Otherwise ours is taken back, by its marker line: a user's own file of that name stays.
sync_login_script() {
  local login="$1" script was_there
  script="${XDG_CONFIG_HOME:-$HOME/.config}/plasma-workspace/env/protondrive-qt-plugins.sh"
  if [ ! -f "$PREFIX/lib/qt6/plugins/kf6/overlayicon/protondrive_overlay.so" ] \
    && [ ! -f "$PREFIX/lib/qt5/plugins/kf5/overlayicon/protondrive_overlay.so" ]; then
    if [ "$(head -n 1 "$script" 2>/dev/null)" = '# X-Kosidhar-ProtonDrive=true' ]; then
      rm -f "$script"
    fi
    return 0
  fi
  [ -f "$login" ] || return 0
  [ -f "$script" ] && was_there=1 || was_there=0
  if ! install -Dm644 "$login" "$script"; then
    echo "    Couldn't write $script, so Dolphin won't show the status icons"
  elif [ "$was_there" = 0 ]; then
    echo "    Dolphin shows them after you log out and back in."
  fi
}

if [ "$UNINSTALL" -eq 1 ]; then
  echo "==> Uninstalling Proton Drive from $PREFIX..."
  systemctl --user disable --now protondrive.service 2>/dev/null || true
  rm -f "$PREFIX/bin/protondrive" "$PREFIX/bin/protondrive-gui" "$PREFIX/bin/protondrive-vfs"
  rm -f "$PREFIX/share/applications/io.github.kosidhar.ProtonDrive.desktop"
  rm -f "$PREFIX/share/metainfo/io.github.kosidhar.ProtonDrive.metainfo.xml"
  # The Proton Docs and Sheets file types and the handler that opens them
  rm -f "$PREFIX/share/mime/packages/io.github.kosidhar.ProtonDrive.xml" \
    "$PREFIX/share/applications/io.github.kosidhar.ProtonDrive.OpenDoc.desktop"
  rm -f "$SYSTEMD_USER_DIR/protondrive.service"
  # The login entry the daemon wrote (#92), only if it is ours: a user's own entry of that name stays
  autostart_entry="${XDG_CONFIG_HOME:-$HOME/.config}/autostart/kosidhar-protondrive.desktop"
  if [ "$(id -u)" -ne 0 ] && grep -qx 'X-ProtonDrive-Autostart=true' "$autostart_entry" 2>/dev/null; then
    rm -f "$autostart_entry"
    # Forget it was written, so a reinstall starts at login again rather than reading this as the user turning it off
    state_db="$(proton_app_dir)/ubuntu-sync-state.sqlite"
    if [ -f "$state_db" ] && command -v python3 >/dev/null 2>&1; then
      python3 -c 'import sqlite3, sys; db = sqlite3.connect(sys.argv[1]); db.execute("DELETE FROM settings WHERE key = ?", ("autostartWritten",)); db.commit()' "$state_db" 2>/dev/null || true
    fi
  fi
  rm -f "$PREFIX/share/icons/hicolor/scalable/emblems/emblem-protondrive-"*.svg
  # The license texts
  rm -f "$PREFIX/share/licenses/kosidhar-protondrive/LICENSE" "$PREFIX/share/licenses/kosidhar-protondrive/THIRD_PARTY_NOTICES.md" "$PREFIX/share/licenses/kosidhar-protondrive/LICENSE.proton-file-icons"
  rmdir "$PREFIX/share/licenses/kosidhar-protondrive" 2>/dev/null || true
  # Proton's own Docs and Sheets icons for the placeholders
  rm -f "$PREFIX/share/icons/hicolor/scalable/mimetypes/application-vnd.proton.doc.svg" "$PREFIX/share/icons/hicolor/scalable/mimetypes/application-vnd.proton.sheet.svg"
  # The file manager integrations and the tray, so Files, Nemo and Dolphin stop offering Proton Drive (#54)
  rm -f "$PREFIX/share/nautilus-python/extensions/kosidhar_protondrive_nautilus.py" \
    "$PREFIX/share/nemo-python/extensions/proton_drive_nemo.py" \
    "$PREFIX/share/kio/servicemenus/protondrive.desktop"
  rm -rf "$PREFIX/share/protondrive"
  # Dolphin's status icons plugins. --system: from every Qt 6 folder, and every Qt 5 folder (#617), they could have gone
  # to. --user: our own copies and login script, the script only when it is ours (first line is the marker), then the
  # folders that leaves empty
  if [ "$MODE" = "system" ]; then
    for plugin_dir in $(qt6_plugin_dirs); do
      rm -f "$plugin_dir/kf6/overlayicon/protondrive_overlay.so"
    done
    while IFS= read -r lib_dir; do
      if [ -n "$lib_dir" ]; then rm -f "$lib_dir/qt5/plugins/kf5/overlayicon/protondrive_overlay.so"; fi
    done <<< "$(qt5_lib_dirs)"
  else
    rm -f "$PREFIX/lib/qt6/plugins/kf6/overlayicon/protondrive_overlay.so"
    rmdir "$PREFIX/lib/qt6/plugins/kf6/overlayicon" "$PREFIX/lib/qt6/plugins/kf6" "$PREFIX/lib/qt6/plugins" \
      "$PREFIX/lib/qt6" 2>/dev/null || true
    rm -f "$PREFIX/lib/qt5/plugins/kf5/overlayicon/protondrive_overlay.so"
    rmdir "$PREFIX/lib/qt5/plugins/kf5/overlayicon" "$PREFIX/lib/qt5/plugins/kf5" "$PREFIX/lib/qt5/plugins" \
      "$PREFIX/lib/qt5" 2>/dev/null || true
    login_script="${XDG_CONFIG_HOME:-$HOME/.config}/plasma-workspace/env/protondrive-qt-plugins.sh"
    if [ "$(head -n 1 "$login_script" 2>/dev/null)" = '# X-Kosidhar-ProtonDrive=true' ]; then
      rm -f "$login_script"
    fi
  fi
  # The parentheses matter: without them -delete applies to the last name only (#54)
  find "$PREFIX/share/icons/hicolor" \( -name "io.github.kosidhar.ProtonDrive.*" -o -name "protondrive.*" -o -name "protondrive-tray-*" \) \
    -delete 2>/dev/null || true
  command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database -q "$PREFIX/share/applications" 2>/dev/null || true
  command -v update-mime-database >/dev/null 2>&1 && update-mime-database -n "$PREFIX/share/mime" 2>/dev/null || true
  command -v gtk-update-icon-cache >/dev/null 2>&1 && gtk-update-icon-cache -q -t -f "$PREFIX/share/icons/hicolor" 2>/dev/null || true
  echo "==> Uninstalled Proton Drive."
  warn_about_store
  exit 0
fi

echo "==> Installing Proton Drive ($MODE mode) into $PREFIX..."
mkdir -p \
  "$PREFIX/bin" \
  "$PREFIX/share/applications" \
  "$PREFIX/share/metainfo" \
  "$PREFIX/share/mime/packages" \
  "$PREFIX/share/icons" \
  "$PREFIX/share/protondrive/tray" \
  "$PREFIX/share/nautilus-python/extensions" \
  "$PREFIX/share/nemo-python/extensions" \
  "$PREFIX/share/kio/servicemenus" \
  "$SYSTEMD_USER_DIR"

if [ -d "$SRC_Root/bin" ]; then
  install -Dm755 "$SRC_Root/bin/protondrive" "$PREFIX/bin/protondrive"
  install -Dm755 "$SRC_Root/bin/protondrive-gui" "$PREFIX/bin/protondrive-gui"
  # The virtual drive helper must sit next to protondrive (the daemon looks beside itself first)
  install -Dm755 "$SRC_Root/bin/protondrive-vfs" "$PREFIX/bin/protondrive-vfs"
  cp -R "$SRC_Root/share/icons/hicolor" "$PREFIX/share/icons/"
  [ -d "$SRC_Root/share/protondrive" ] && cp -R "$SRC_Root/share/protondrive/"* "$PREFIX/share/protondrive/"
  install -Dm644 "$SRC_Root/share/applications/io.github.kosidhar.ProtonDrive.desktop" "$PREFIX/share/applications/io.github.kosidhar.ProtonDrive.desktop"
  [ -f "$SRC_Root/share/metainfo/io.github.kosidhar.ProtonDrive.metainfo.xml" ] && \
    install -Dm644 "$SRC_Root/share/metainfo/io.github.kosidhar.ProtonDrive.metainfo.xml" "$PREFIX/share/metainfo/io.github.kosidhar.ProtonDrive.metainfo.xml"
  [ -f "$SRC_Root/share/mime/packages/io.github.kosidhar.ProtonDrive.xml" ] && \
    install -Dm644 "$SRC_Root/share/mime/packages/io.github.kosidhar.ProtonDrive.xml" "$PREFIX/share/mime/packages/io.github.kosidhar.ProtonDrive.xml"
  [ -f "$SRC_Root/share/licenses/kosidhar-protondrive/LICENSE" ] && \
    install -Dm644 "$SRC_Root/share/licenses/kosidhar-protondrive/LICENSE" "$PREFIX/share/licenses/kosidhar-protondrive/LICENSE"
  [ -f "$SRC_Root/share/licenses/kosidhar-protondrive/THIRD_PARTY_NOTICES.md" ] && \
    install -Dm644 "$SRC_Root/share/licenses/kosidhar-protondrive/THIRD_PARTY_NOTICES.md" "$PREFIX/share/licenses/kosidhar-protondrive/THIRD_PARTY_NOTICES.md"
  [ -f "$SRC_Root/share/licenses/kosidhar-protondrive/LICENSE.proton-file-icons" ] && \
    install -Dm644 "$SRC_Root/share/licenses/kosidhar-protondrive/LICENSE.proton-file-icons" "$PREFIX/share/licenses/kosidhar-protondrive/LICENSE.proton-file-icons"
  [ -f "$SRC_Root/share/applications/io.github.kosidhar.ProtonDrive.OpenDoc.desktop" ] && \
    install -Dm644 "$SRC_Root/share/applications/io.github.kosidhar.ProtonDrive.OpenDoc.desktop" "$PREFIX/share/applications/io.github.kosidhar.ProtonDrive.OpenDoc.desktop"
  [ -f "$SRC_Root/share/nautilus-python/extensions/kosidhar_protondrive_nautilus.py" ] && \
    install -Dm644 "$SRC_Root/share/nautilus-python/extensions/kosidhar_protondrive_nautilus.py" "$PREFIX/share/nautilus-python/extensions/kosidhar_protondrive_nautilus.py"
  [ -f "$SRC_Root/share/nemo-python/extensions/proton_drive_nemo.py" ] && \
    install -Dm644 "$SRC_Root/share/nemo-python/extensions/proton_drive_nemo.py" "$PREFIX/share/nemo-python/extensions/proton_drive_nemo.py"
  [ -f "$SRC_Root/share/kio/servicemenus/protondrive.desktop" ] && \
    install -Dm755 "$SRC_Root/share/kio/servicemenus/protondrive.desktop" "$PREFIX/share/kio/servicemenus/protondrive.desktop"
  [ -f "$SRC_Root/share/icons/hicolor/scalable/mimetypes/application-vnd.proton.doc.svg" ] && \
    install -Dm644 "$SRC_Root/share/icons/hicolor/scalable/mimetypes/application-vnd.proton.doc.svg" "$PREFIX/share/icons/hicolor/scalable/mimetypes/application-vnd.proton.doc.svg"
  [ -f "$SRC_Root/share/icons/hicolor/scalable/mimetypes/application-vnd.proton.sheet.svg" ] && \
    install -Dm644 "$SRC_Root/share/icons/hicolor/scalable/mimetypes/application-vnd.proton.sheet.svg" "$PREFIX/share/icons/hicolor/scalable/mimetypes/application-vnd.proton.sheet.svg"
  install_dolphin_plugin "$SRC_Root/lib/qt6/plugins/kf6/overlayicon/protondrive_overlay.so"
  install_dolphin_plugin_kf5 "$SRC_Root/lib/qt5/plugins/kf5/overlayicon/protondrive_overlay.so"
  [ "$MODE" = "system" ] || sync_login_script "$SRC_Root/share/protondrive/protondrive-qt-plugins.sh"
else
  install -Dm755 "$SRC_Root/release/protondrive" "$PREFIX/bin/protondrive"
  install -Dm755 "$SRC_Root/release/protondrive-gui" "$PREFIX/bin/protondrive-gui"
  install -Dm755 "$SRC_Root/release/protondrive-vfs" "$PREFIX/bin/protondrive-vfs"
  cp -R "$SRC_Root/assets/app-icon/hicolor" "$PREFIX/share/icons/"
  cp -R "$SRC_Root/assets/app-icon/tray/"*.png "$PREFIX/share/protondrive/tray/"
  cp -R "$SRC_Root/assets/app-icon/tray/"*.png "$PREFIX/share/icons/hicolor/64x64/apps/"
  install -Dm755 "$SRC_Root/linux/tray/proton_drive_tray.py" "$PREFIX/share/protondrive/proton_drive_tray.py"
  for emblem in "$SRC_Root"/linux/icons/emblems/emblem-protondrive-*.svg; do
    install -Dm644 "$emblem" "$PREFIX/share/icons/hicolor/scalable/emblems/$(basename "$emblem")"
  done
  install -Dm644 "$SRC_Root/packaging/linux/io.github.kosidhar.ProtonDrive.desktop" "$PREFIX/share/applications/io.github.kosidhar.ProtonDrive.desktop"
  install -Dm644 "$SRC_Root/linux/nautilus/proton_drive_nautilus.py" "$PREFIX/share/nautilus-python/extensions/kosidhar_protondrive_nautilus.py"
  install -Dm644 "$SRC_Root/packaging/linux/io.github.kosidhar.ProtonDrive.xml" "$PREFIX/share/mime/packages/io.github.kosidhar.ProtonDrive.xml"
  install -Dm644 "$SRC_Root/packaging/linux/io.github.kosidhar.ProtonDrive.OpenDoc.desktop" "$PREFIX/share/applications/io.github.kosidhar.ProtonDrive.OpenDoc.desktop"
  install -Dm644 "$SRC_Root/linux/nemo/proton_drive_nemo.py" "$PREFIX/share/nemo-python/extensions/proton_drive_nemo.py"
  # Executable on purpose: KDE shows a service menu from a user's own folder (--user) only when the file is (#553)
  install -Dm755 "$SRC_Root/linux/dolphin/protondrive.desktop" "$PREFIX/share/kio/servicemenus/protondrive.desktop"
  install -Dm644 "$SRC_Root/LICENSE" "$PREFIX/share/licenses/kosidhar-protondrive/LICENSE"
  install -Dm644 "$SRC_Root/THIRD_PARTY_NOTICES.md" "$PREFIX/share/licenses/kosidhar-protondrive/THIRD_PARTY_NOTICES.md"
  install -Dm644 "$SRC_Root/assets/mimetypes/LICENSE" "$PREFIX/share/licenses/kosidhar-protondrive/LICENSE.proton-file-icons"
  install -Dm644 "$SRC_Root/assets/mimetypes/application-vnd.proton.doc.svg" "$PREFIX/share/icons/hicolor/scalable/mimetypes/application-vnd.proton.doc.svg"
  install -Dm644 "$SRC_Root/assets/mimetypes/application-vnd.proton.sheet.svg" "$PREFIX/share/icons/hicolor/scalable/mimetypes/application-vnd.proton.sheet.svg"
  install_dolphin_plugin "$SRC_Root/release/protondrive_overlay.so"
  install_dolphin_plugin_kf5 "$SRC_Root/release/protondrive_overlay_kf5.so"
  [ "$MODE" = "system" ] || sync_login_script "$SRC_Root/linux/dolphin/protondrive-qt-plugins.sh"
fi

cat > "$SYSTEMD_USER_DIR/protondrive.service" <<EOF
[Unit]
Description=Proton Drive Background Sync Daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=$PREFIX/bin/protondrive daemon
Restart=on-failure
RestartSec=10
Environment=NODE_ENV=production

[Install]
WantedBy=default.target
EOF

if [ "$MODE" = "user" ]; then
  # Rewrite Exec= and Icon= in user desktop entry so it works even if ~/.local/bin is not in the display manager's PATH
  sed -i "s|^Exec=.*|Exec=$PREFIX/bin/protondrive-gui|; s|^TryExec=.*|TryExec=$PREFIX/bin/protondrive-gui|; s|^Icon=.*|Icon=$PREFIX/share/icons/hicolor/256x256/apps/io.github.kosidhar.ProtonDrive.png|" \
    "$PREFIX/share/applications/io.github.kosidhar.ProtonDrive.desktop"
  # The same for the document handler: its Exec is absolute, so Files finds it however it was started
  # (an older tarball may not carry it, and a missing file must not stop the install)
  OPENDOC_DESKTOP="$PREFIX/share/applications/io.github.kosidhar.ProtonDrive.OpenDoc.desktop"
  if [ -f "$OPENDOC_DESKTOP" ]; then
    sed -i "s|^Exec=.*|Exec=$PREFIX/bin/protondrive open-doc %f|" "$OPENDOC_DESKTOP"
  fi
fi

command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database -q "$PREFIX/share/applications" 2>/dev/null || true
command -v update-mime-database >/dev/null 2>&1 && update-mime-database -n "$PREFIX/share/mime" 2>/dev/null || true
command -v gtk-update-icon-cache >/dev/null 2>&1 && gtk-update-icon-cache -q -t -f "$PREFIX/share/icons/hicolor" 2>/dev/null || true

if command -v systemctl >/dev/null 2>&1 && [ "$(id -u)" -ne 0 ]; then
  systemctl --user daemon-reload 2>/dev/null || true
fi

echo "==> Proton Drive installed successfully!"
echo "    Launch GUI : $PREFIX/bin/protondrive-gui (or 'Proton Drive' in your app launcher)"
echo "    CLI / Sync : $PREFIX/bin/protondrive status"
