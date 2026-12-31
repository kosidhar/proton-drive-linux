"""
Cinnamon Files (Nemo) extension for Proton Drive on Linux.

- Emblems: real item states from the daemon's /fm/states API (Always keep, Downloaded, Online only, Partial, Syncing,
  Needs attention) for the configured sync folder, updated live from /fm/events (#530).
- Right-click: for items inside the configured sync folder, the same actions as GNOME Files (Always keep on this
  device, Free up space, Hide from this computer, Share…, Copy Link, Version history…), then Sync Now and Status & Settings… (#553).

Everything talks to the daemon off the GTK thread through the user-only control socket so Nemo never blocks and never
shows a synced mark for files that are still uploading, errored, in conflict, ignored, or outside the sync folder.
"""

import json
import os
import signal
import socket
import stat
import threading
import time
import urllib.parse
import urllib.request
from collections import OrderedDict

from gi.repository import Gio, GLib, GObject, Nemo


# The client functions below are the tray's (linux/tray/proton_drive_tray.py), unchanged: a test keeps them identical
CONTROL_CONNECT_TIMEOUT = 0.5
MOUNT_READ_TIMEOUT = 15.0
ACTION_READ_TIMEOUT = 600.0  # a Free up space of a big folder, or a Hide waiting for its uploads, takes a while
STATES_READ_TIMEOUT = 2.0
EVENTS_READ_TIMEOUT = 75.0  # two missed pings: the daemon is gone
EVENTS_BACKOFF = (1, 2, 4, 8, 16, 30)
CACHE_FOLDERS = 256
STALE_WITHOUT_EVENTS = 10.0  # with no change stream, a folder's states are fetched again after this
ROOT_RETRY = 5.0
TRACK_LIMIT = 20000
ELSEWHERE_LIMIT = 2000

EMBLEMS = {
    "pinned": "emblem-protondrive-pinned",
    "downloaded": "emblem-protondrive-local",
    "partial": "emblem-protondrive-partial",
    "online-only": "emblem-protondrive-cloud",
}
SYNCING_EMBLEM = "emblem-synchronizing"
ATTENTION_EMBLEM = "emblem-important"
FALLBACK_ROOT = os.path.expanduser("~/ProtonDrive")  # for the menu only, while the daemon can't say where the drive is

PIN_LABEL = "Always keep on this device"
FREE_LABEL = "Free up space"
HIDE_LABEL = "Hide from this computer"
COPY_LINK_LABEL = "Copy Link"
SHARE_LABEL = "Share…"
VERSIONS_LABEL = "Version history…"
NOT_RUNNING = "Proton Drive isn't running"

SHARE_NOT_UTF8 = "Proton Drive can't share an item whose path isn't valid UTF-8"
CHANGE_NOT_UTF8 = "Proton Drive can't change an item whose path isn't valid UTF-8"
UNKNOWN = object()  # a state not fetched yet (None is "no emblem": a local item matching an ignore pattern)


# The AppImage has no files on the host to run, and Files doesn't have $APPIMAGE. So each run of it writes its
# path in the app's data folder (#554), and these find it. Nothing here changes a package install.
def _data_home():
    xdg = os.environ.get("XDG_DATA_HOME", "")
    return xdg if os.path.isabs(xdg) else os.path.expanduser("~/.local/share")


def _appimage_record():
    # The data folder's old name, until the service has renamed it and left a link there (#809)
    old = os.path.join(_data_home(), "proton-drive-ubuntu")
    new = os.path.join(_data_home(), "proton-drive-linux")
    try:
        renamed = os.readlink(old) == "proton-drive-linux"
    except OSError:
        renamed = not os.path.isdir(old)
    renamed = renamed or os.path.exists(os.path.join(new, "ubuntu-sync-state.sqlite"))
    return os.path.join(new if renamed else old, "appimage")


def recorded_appimage():
    """The AppImage the last of its runs recorded, or None if there is none or it is gone."""
    try:
        with open(_appimage_record(), encoding="utf-8", errors="strict") as f:
            path = f.readline().rstrip("\n")
    except (OSError, ValueError):
        return None
    if os.path.isabs(path) and os.path.isfile(path) and os.access(path, os.X_OK):
        return path
    return None


def _installed_elsewhere():
    """Whether a package or `install.sh --user` has put `protondrive` on this computer."""
    for exe in (os.path.expanduser("~/.local/bin/protondrive"), "/usr/bin/protondrive", "/usr/local/bin/protondrive"):
        if os.access(exe, os.X_OK):
            return True
    return False


_GONE_CACHE_SECONDS = 5.0
_gone_cache = (float("-inf"), False)


def appimage_gone(now=time.monotonic):
    """True when the only install was an AppImage, which is now deleted or moved: then this extension does nothing.
    The answer is kept for a few seconds: it is asked for every file shown."""
    global _gone_cache
    at = now()
    if at - _gone_cache[0] < _GONE_CACHE_SECONDS:
        return _gone_cache[1]
    gone = os.path.exists(_appimage_record()) and recorded_appimage() is None and not _installed_elsewhere()
    _gone_cache = (at, gone)
    return gone


def extension_inactive(files):
    """Whether the extension has nothing to do: it never started, or the AppImage it was written for has gone."""
    return files is None or appimage_gone()


def launch_candidates(exe, places=True):
    """The commands to try for an app program: where a package puts it (just PATH, unless places is False), then the
    recorded AppImage."""
    candidates = [[os.path.expanduser(f"~/.local/bin/{exe}")], [f"/usr/bin/{exe}"], [exe]] if places else [[exe]]
    appimage = recorded_appimage()
    if appimage is not None:
        candidates.append([appimage])
    return candidates


class ControlError(Exception):
    """A control socket request that failed; the message is for the user."""


def control_socket_path(env=None, uid=None) -> str:
    """The daemon's control socket, by the rule of its defaultControlSocketPath(): $XDG_RUNTIME_DIR/protondrive/
    control.sock, else <tmpdir>/protondrive-<uid>/control.sock with tmpdir as Node's os.tmpdir() finds it."""
    env = os.environ if env is None else env
    runtime_dir = env.get("XDG_RUNTIME_DIR")
    if runtime_dir:
        return os.path.join(runtime_dir, "protondrive", "control.sock")
    tmp = env.get("TMPDIR") or env.get("TMP") or env.get("TEMP") or "/tmp"
    if len(tmp) > 1 and tmp.endswith("/"):
        tmp = tmp[:-1]
    uid = os.getuid() if uid is None else uid
    return os.path.join(tmp, f"protondrive-{uid}", "control.sock")


def build_request(method: str, path: str, body=None) -> bytes:
    """One HTTP/1.1 request that closes the connection after the reply, with a JSON body if given."""
    payload = b"" if body is None else json.dumps(body).encode("utf-8")
    head = f"{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nAccept: application/json\r\n"
    if body is not None:
        head += f"Content-Type: application/json\r\nContent-Length: {len(payload)}\r\n"
    return (head + "\r\n").encode("ascii") + payload


def parse_response(raw: bytes) -> dict:
    """The JSON object of a 2xx reply; anything else raises ControlError with the daemon's error message."""
    malformed = "Malformed reply from the Proton Drive background service"
    head, separator, body = raw.partition(b"\r\n\r\n")
    if not separator:
        raise ControlError(malformed)
    lines = head.decode("latin-1").split("\r\n")
    try:
        status = int(lines[0].split()[1])
    except (IndexError, ValueError):
        raise ControlError(malformed) from None
    for line in lines[1:]:
        name, _, value = line.partition(":")
        if name.strip().lower() == "content-length" and value.strip().isdigit() and int(value) <= len(body):
            body = body[: int(value)]
    try:
        data = json.loads(body.decode("utf-8"))
    except ValueError:
        data = None
    if 200 <= status < 300:
        if not isinstance(data, dict):
            raise ControlError("Unreadable reply from the Proton Drive background service")
        return data
    message = data.get("error") if isinstance(data, dict) else None
    if isinstance(message, str) and message:
        raise ControlError(message)
    raise ControlError(f"The Proton Drive background service answered {status}")


def socket_dir_problem(socket_path: str, uid=None):
    """Why the folder holding the control socket can't be trusted, or None. The daemon makes it a 0700 folder of the
    user's; in the /tmp fallback anyone could make it first. One that is missing just means no daemon runs."""
    directory = os.path.dirname(socket_path) or "/"
    try:
        st = os.lstat(directory)
    except FileNotFoundError:
        return None
    except OSError as err:
        return f"Can't check the Proton Drive control socket's folder {directory} ({err})"
    uid = os.getuid() if uid is None else uid
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != uid or st.st_mode & 0o077:
        return (
            f"The Proton Drive control socket's folder {directory} isn't private to you "
            f"(owner {st.st_uid}, mode {st.st_mode & 0o7777:o}); not connecting to it"
        )
    return None


def connect_control_socket(path=None) -> socket.socket:
    path = control_socket_path() if path is None else path
    problem = socket_dir_problem(path)
    if problem:
        raise ControlError(problem)
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(CONTROL_CONNECT_TIMEOUT)
    try:
        sock.connect(path)
    except OSError:
        sock.close()
        raise
    return sock


def control_request(method: str, path: str, body=None, timeout=MOUNT_READ_TIMEOUT, connect=connect_control_socket) -> dict:
    """One request to the daemon's user-only control socket, where the writes live (the TCP API refuses them)."""
    unreachable = "Can't reach the Proton Drive background service"
    try:
        sock = connect()
    except OSError as err:
        raise ControlError(f"{unreachable} ({err})") from err
    try:
        sock.settimeout(timeout)
        sock.sendall(build_request(method, path, body))
        chunks = []
        while True:
            chunk = sock.recv(65536)
            if not chunk:
                break
            chunks.append(chunk)
    except socket.timeout as err:
        raise ControlError("Proton Drive is still working on it in the background") from err
    except OSError as err:
        raise ControlError(f"{unreachable} ({err})") from err
    finally:
        sock.close()
    return parse_response(b"".join(chunks))


# --- The change stream -------------------------------------------------------------------------------------------


class StreamEnded(Exception):
    """The change stream ended or failed; the reader reconnects."""


class _Reader:
    """Buffered reads from a socket."""

    def __init__(self, sock):
        self.sock = sock
        self.buf = b""

    def _fill(self):
        try:
            chunk = self.sock.recv(65536)
        except socket.timeout as err:
            raise StreamEnded("No word from Proton Drive") from err
        except OSError as err:
            raise StreamEnded(str(err)) from err
        if not chunk:
            raise StreamEnded("The stream ended")
        self.buf += chunk

    def line(self) -> bytes:
        while b"\r\n" not in self.buf:
            self._fill()
        out, _, self.buf = self.buf.partition(b"\r\n")
        return out

    def exactly(self, n: int) -> bytes:
        while len(self.buf) < n:
            self._fill()
        out, self.buf = self.buf[:n], self.buf[n:]
        return out


def read_event_stream(sock, on_event) -> None:
    """Reads GET /fm/events from a connected socket, calling on_event(dict) for each line, until it ends."""
    sock.sendall(build_request("GET", "/fm/events"))
    reader = _Reader(sock)
    status_line = reader.line().decode("latin-1")
    try:
        status = int(status_line.split()[1])
    except (IndexError, ValueError):
        raise StreamEnded("Malformed reply") from None
    chunked = False
    while True:
        header = reader.line().decode("latin-1")
        if header == "":
            break
        name, _, value = header.partition(":")
        if name.strip().lower() == "transfer-encoding" and "chunked" in value.lower():
            chunked = True
    if status != 200:
        raise StreamEnded(f"The change stream answered {status}")
    pending = b""

    def lines_of(data: bytes):
        nonlocal pending
        pending += data
        while b"\n" in pending:
            line, _, pending = pending.partition(b"\n")
            if line.strip():
                try:
                    event = json.loads(line.decode("utf-8"))
                except ValueError:
                    continue
                if isinstance(event, dict):
                    on_event(event)

    if not chunked:
        while True:
            reader._fill()
            data, reader.buf = reader.buf, b""
            lines_of(data)
    while True:
        size_line = reader.line().split(b";")[0].strip()
        try:
            size = int(size_line, 16)
        except ValueError:
            raise StreamEnded("Malformed chunk") from None
        if size == 0:
            raise StreamEnded("The stream ended")
        lines_of(reader.exactly(size))
        reader.exactly(2)  # the CRLF after the chunk


def follow_events(on_event, on_down, connect=connect_control_socket, sleep=time.sleep, stop=None) -> None:
    """Follows the change stream for good: reconnects after any failure, waiting longer each time (up to 30 s)."""
    failures = 0
    while not (stop and stop()):
        try:
            sock = connect()
        except (OSError, ControlError):
            sock = None
        if sock is not None:
            try:
                sock.settimeout(EVENTS_READ_TIMEOUT)

                def seen(event):
                    nonlocal failures
                    failures = 0
                    on_event(event)

                read_event_stream(sock, seen)
            except (StreamEnded, OSError):
                pass
            finally:
                sock.close()
        on_down()
        if stop and stop():
            return
        sleep(EVENTS_BACKOFF[min(failures, len(EVENTS_BACKOFF) - 1)])
        failures += 1


# --- What Nemo shows ---------------------------------------------------------------------------------------------


def emblem_for(state):
    """The emblem of an item's state from /fm/states, or None for no emblem."""
    if not isinstance(state, dict):
        return None
    transfer = state.get("transfer")
    if transfer in ("conflict", "error"):
        return ATTENTION_EMBLEM
    if transfer == "syncing":
        return SYNCING_EMBLEM
    return EMBLEMS.get(state.get("availability"))


def rel_to_root(root, path):
    """The path of a file inside the drive ('' for the drive itself), or None for one outside it."""
    if not root or not path:
        return None
    root = root.rstrip("/") or "/"
    if path == root:
        return ""
    if path.startswith(root + "/"):
        return path[len(root) + 1 :]
    return None


def is_utf8_path(path) -> bool:
    """Whether path is valid UTF-8 (GIO hands Python non-UTF-8 bytes as lone surrogates \\udc80–\\udcff)."""
    if not isinstance(path, str):
        return False
    try:
        path.encode("utf-8")
        return True
    except UnicodeEncodeError:
        return False


def safe_name(path: str) -> str:
    """Basename made safe as UTF-8 text for notifications (non-UTF-8 bytes become U+FFFD)."""
    return os.path.basename(path).encode("utf-8", "surrogateescape").decode("utf-8", "replace")


def read_only(state):
    """Whether a state from /fm/states is of something shared with the user (#648)."""
    return isinstance(state, dict) and state.get("readOnly") is True


def share_path_problem(path):
    """Why the app can't be asked to share the item at path, or None. The request is one line of UTF-8 text: a path
    with a line break can't travel in it, nor one that isn't UTF-8."""
    if not is_utf8_path(path):
        return SHARE_NOT_UTF8
    if "\n" in path:
        return "Proton Drive can't share an item whose path has a line break in it"
    return None


def skipped(rel: str) -> bool:
    """Files the drive keeps for itself, which never get an emblem."""
    for part in rel.split("/"):
        if part == ".xdg-volume-info" or part.startswith(".Trash-") or part.startswith(".proton-drive-tmp-"):
            return True
    return False


def is_within(path: str, top: str) -> bool:
    return path == top or path.startswith(top.rstrip("/") + "/")


class FolderCache:
    """The states of a folder's items, by its absolute path, least recently used first out."""

    def __init__(self, limit=CACHE_FOLDERS):
        self.limit = limit
        self.entries = OrderedDict()

    def get(self, folder, now, fresh_for=None):
        entry = self.entries.get(folder)
        if entry is None:
            return None
        if fresh_for is not None and now - entry["fetched_at"] > fresh_for:
            del self.entries[folder]
            return None
        self.entries.move_to_end(folder)
        return entry

    def put(self, folder, states, now):
        self.entries[folder] = {"self": states.get("self"), "children": states.get("children") or {}, "fetched_at": now}
        self.entries.move_to_end(folder)
        while len(self.entries) > self.limit:
            self.entries.popitem(last=False)

    def drop(self, folder):
        self.entries.pop(folder, None)

    def drop_within(self, top):
        for folder in [f for f in self.entries if is_within(f, top)]:
            del self.entries[folder]

    def clear(self):
        self.entries.clear()


class FileTracker:
    """The paths Nemo asked about, to find its item again and invalidate it on a change."""

    def __init__(self, lookup, limit=TRACK_LIMIT):
        self.lookup = lookup
        self.limit = limit
        self.paths = OrderedDict()

    def track(self, path):
        self.paths[path] = None
        self.paths.move_to_end(path)
        while len(self.paths) > self.limit:
            self.paths.popitem(last=False)

    def get(self, path):
        if path not in self.paths:
            return None
        file = self.lookup(path)
        if file is None:
            del self.paths[path]
        return file

    def within(self, top):
        return [f for f in (self.get(p) for p in [p for p in self.paths if is_within(p, top)]) if f is not None]

    def all(self):
        return [f for f in (self.get(p) for p in list(self.paths)) if f is not None]

    def forget(self, path):
        self.paths.pop(path, None)

    def clear(self):
        self.paths.clear()


def markup_escape(text: str) -> str:
    """A notification body is markup: & < > in a file name would be taken as tags. The title is plain text (#606)."""
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def _notify(title: str, body: str) -> None:
    try:
        # "--" ends notify-send's options, so a name that starts with "-" (a file named -h) is text. Only the body
        # may carry markup: the title is plain text, which the desktop escapes itself (#606)
        _spawn_detached(
            [
                "notify-send",
                "--app-name=Proton Drive",
                "--icon=io.github.kosidhar.ProtonDrive",
                "--",
                title,
                markup_escape(body),
            ]
        )
    except OSError:
        pass


def _copy_to_clipboard(text):
    """Puts text on the clipboard of Nemo's GTK 3. Raises when there is no display: the caller says so."""
    from gi.repository import Gdk, Gtk

    clipboard = Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD)
    clipboard.set_text(text, -1)
    clipboard.store()  # so it outlives Nemo's window


def _transient(error):
    """Whether a failed request may well work if asked again: the daemon not reachable or not answering in time."""
    if error is None or not isinstance(error, ControlError):
        return True
    text = str(error)
    return text.startswith("Can't reach") or text.startswith("Proton Drive is still working")


def summarize(names, limit=3):
    shown = ", ".join(names[:limit])
    return shown if len(names) <= limit else f"{shown} and {len(names) - limit} more"


class ProtonDriveNemoFiles:
    """Main-loop state for the Nemo extension: resolves real file emblems from the daemon off the GTK thread."""

    def __init__(self, request, run, notify=None, clock=time.monotonic, later=None, copy=None, lookup=None):
        self.request = request
        self.run = run
        self.notify = notify or (lambda title, body: None)
        self.copy = copy or (lambda text: (_ for _ in ()).throw(RuntimeError("no clipboard")))
        self.clock = clock
        self.later = later or (lambda fn, seconds: None)
        self.root = None
        self.backups = ()  # the backed-up folders (#514): the drive's emblems there, and of its actions only Version history…
        self.root_asked_at = None
        self.root_retry_due = False
        self.fetch_failures = {}
        self.stream_up = False
        self.cache = FolderCache()
        self.tracker = FileTracker(lookup or _lookup_file)
        self.elsewhere = FileTracker(lookup or _lookup_file, ELSEWHERE_LIMIT)  # seen outside them all: one may be backed up next
        self.waiting = {}
        self.generation = 0
        self.outdated = set()  # folders waiting for states asked for before a change to them (#580)
        self.busy = set()  # paths an action is working on, shown as syncing

    def ask_root(self):
        now = self.clock()
        if self.root_asked_at is not None and now - self.root_asked_at < ROOT_RETRY:
            return
        self.root_asked_at = now

        def done(result, error):
            if error is None and isinstance(result, dict) and isinstance(result.get("syncDir"), str):
                self.set_root(result["syncDir"], result.get("backups"))
                return
            if not self.root_retry_due:
                self.root_retry_due = True
                self.later(self.retry_root, ROOT_RETRY)

        self.run(lambda: self.request("GET", "/fm/root", None, STATES_READ_TIMEOUT), done)

    def retry_root(self):
        self.root_retry_due = False
        if self.root is None:
            self.root_asked_at = None
            self.ask_root()

    def set_root(self, sync_dir, backups=None):
        backups = tuple(b for b in backups if isinstance(b, str)) if isinstance(backups, list) else ()
        if sync_dir != self.root or backups != self.backups:
            self.root = sync_dir
            self.backups = backups
            self.forget_everything()

    def state_of(self, path):
        entry = self.cache.get(os.path.dirname(path), self.clock(), None if self.stream_up else STALE_WITHOUT_EVENTS)
        if entry is None:
            return UNKNOWN
        return entry["children"].get(os.path.basename(path), UNKNOWN)

    # The menu

    def menu_root(self):
        return self.root or FALLBACK_ROOT

    def selection(self, paths):
        """'outside' when anything selected is outside the drive (no menu), 'drive' when it holds the drive itself or a
        file the drive keeps for itself (Sync Now and Open only), else 'items' (the availability actions too)."""
        root = self.menu_root()
        kind = "items"
        for path in paths:
            rel = rel_to_root(root, path) if path else None
            if rel is None:
                return "outside"
            if rel == "" or skipped(rel):
                kind = "drive"
        return kind

    def actions_for(self, paths):
        """Which of pin, free and hide to offer for a selection inside the drive (see the plan's Task 5)."""
        states = [self.state_of(p) for p in paths]
        acting = [s for s in states if s is not None]
        if not acting:
            return []
        known = lambda s: s is not UNKNOWN  # noqa: E731
        actions = []
        if not all(known(s) and s.get("availability") == "pinned" for s in acting):
            actions.append("pin")
        # Whatever has something here can be freed, a folder partly here included (#183, #176)
        if any(not known(s) or s.get("availability") in ("pinned", "downloaded", "partial") for s in acting):
            actions.append("free")
        actions.append("hide")
        return actions

    def share_items_for(self, paths):
        """Which sharing items to offer: Share… and Copy Link for exactly one item inside the drive (not the drive itself, not a
        file it keeps for itself, not one an ignore pattern leaves out of the drive)."""
        if len(paths) == 1 and self.selection(paths) == "items" and self.state_of(paths[0]) is not None:
            return ["share", "copy-link"]
        return []

    def share(self, path):
        """Opens the app's Share window on the item (#216), starting the app if it isn't running."""
        problem = share_path_problem(path)
        if problem:
            self.notify("Couldn't open Share", problem)
            return
        self.open_app("--share", path, "Couldn't open Share")

    def has_versions(self, path, folder):
        """Whether to offer Version history… (#735): for a file in the drive or a backed-up folder, but not one the drive
        keeps for itself, one an ignore pattern leaves out, or one shared with the user."""
        if not path or folder:
            return False
        for top in (self.menu_root(), *self.backups):
            rel = rel_to_root(top, path)
            if rel:
                state = self.state_of(path)
                return not skipped(rel) and state is not None and not read_only(state)
        return False

    def versions(self, path):
        """Opens the app's Version history window on the file (#734). The app says why when it can't show them."""
        self.open_app("--versions", path, "Couldn't open Version history")

    def open_app(self, option, path, failed):
        found_but_failed = False
        for command in launch_candidates("protondrive-gui"):
            try:
                _spawn_detached(command + [option, path])
                return
            except (FileNotFoundError, NotADirectoryError):
                continue
            except OSError:
                found_but_failed = True
                continue
        if found_but_failed:
            self.notify(failed, "protondrive-gui didn't start.")
        else:
            self.notify(failed, "The Proton Drive app isn't installed.")

    def copy_link(self, path):
        """Asks the daemon for the item's share link (making one only if none exists) and puts it on the clipboard.
        Never logs the link or the error text."""
        if not is_utf8_path(path):
            self.notify("Couldn't copy the link", SHARE_NOT_UTF8)
            return
        rel = rel_to_root(self.menu_root(), path)
        name = os.path.basename(path)

        def work():
            return self.request("POST", "/share/link", {"path": rel}, ACTION_READ_TIMEOUT)

        def done(result, error):
            if error is not None or not isinstance(result, dict) or not result.get("url"):
                text = str(error) if isinstance(error, ControlError) else "Proton Drive didn't answer."
                self.notify("Couldn't copy the link", text)
                return
            try:
                self.copy(str(result["url"]))
            except Exception:
                self.notify("Couldn't copy the link", "No clipboard is available")
                return
            self.notify("Link copied", f"Anyone with the link can view {name}" if result.get("created") else name)

        self.run(work, done)

    def act(self, action, paths):
        root = self.menu_root()
        targets = [p for p in paths if self.state_of(p) is not None]
        valid = [p for p in targets if is_utf8_path(p)]
        invalid = [(p, None, CHANGE_NOT_UTF8) for p in targets if not is_utf8_path(p)]
        if not valid:
            if invalid:
                self.report(action, invalid)
            return
        rels = [rel_to_root(root, p) for p in valid]
        for path in valid:
            self.busy.add(path)
            self.invalidate(self.tracker.get(path))

        def work():
            results = []
            for path, rel in zip(valid, rels):
                try:
                    results.append((path, self.request("POST", "/availability", {"path": rel, "action": action}, ACTION_READ_TIMEOUT), None))
                except ControlError as err:
                    results.append((path, None, str(err)))
                    if str(err).startswith("Can't reach"):
                        break
            return results

        def done(results, error):
            for path in valid:
                self.busy.discard(path)
                self.cache.drop(os.path.dirname(path))
                self.invalidate(self.tracker.get(path))
            if error is not None:
                results = [(valid[0], None, str(error))]
            self.report(action, (results or []) + invalid)

        self.run(work, done)

    def report(self, action, results):
        failed = [(p, e) for p, _r, e in results if e is not None]
        if any(e.startswith("Can't reach") for _p, e in failed):
            self.notify(NOT_RUNNING, "Start Proton Drive, then try again.")
            return
        kept = 0
        for path, result, _e in results:
            if not isinstance(result, dict):
                continue
            if result.get("refused"):
                self.notify(f"Can't {action} {safe_name(path)}", str(result["refused"]))
            kept += len(result.get("kept") or [])
        if kept:
            self.notify(f"Kept {kept} item(s) on this computer", "They aren't in Proton Drive yet.")
        if failed:
            names = [safe_name(p) for p, _e in failed]
            self.notify(f"Proton Drive couldn't change {summarize(names)}", failed[0][1])

    def rel_to_shown(self, path):
        """The path of a file inside the drive or a backed-up folder, or None for one outside them all."""
        for top in (self.root, *self.backups):
            rel = rel_to_root(top, path)
            if rel is not None:
                return rel
        return None

    def file_info(self, file):
        """Answers Nemo at once: the emblem now if the folder's states are known, else later through add_emblem."""
        if file.get_uri_scheme() != "file":
            return
        path = file.get_location().get_path()
        if self.root is None:
            if is_utf8_path(path):
                self.tracker.track(path)
            self.ask_root()
            return
        rel = self.rel_to_shown(path)
        if rel is None and is_utf8_path(path):
            self.elsewhere.track(path)
        if not rel or skipped(rel) or not is_utf8_path(path):
            return
        self.tracker.track(path)
        folder = os.path.dirname(path)
        entry = self.cache.get(folder, self.clock(), None if self.stream_up else STALE_WITHOUT_EVENTS)
        if entry is not None:
            self.apply(file, path, entry)
            return
        queue = self.waiting.get(folder)
        if queue is not None:
            queue[id(file)] = file
            return
        self.waiting[folder] = {id(file): file}
        self.fetch(folder)

    def fetch(self, folder):
        generation = self.generation
        query = "/fm/states?path=" + urllib.parse.quote(folder, safe="/")

        def done(result, error):
            files = list(self.waiting.pop(folder, {}).values())
            outdated = folder in self.outdated
            self.outdated.discard(folder)
            if error is not None or not isinstance(result, dict):
                if not _transient(error):
                    self.fetch_failures.pop(folder, None)
                    return
                if len(self.fetch_failures) > 256:
                    self.fetch_failures.clear()
                failures = self.fetch_failures.get(folder, 0) + 1
                self.fetch_failures[folder] = failures
                self.later(lambda: [self.invalidate(file) for file in files], min(2**failures, 60))
                return
            self.fetch_failures.pop(folder, None)
            if outdated:
                # From before a change to the folder: a file invalidated for it while this was out joined this request, so
                # the reply would give it the state from before. Each is invalidated instead, and asked about afresh (#580)
                for file in files:
                    self.invalidate(file)
                return
            entry = {"self": result.get("self"), "children": result.get("children") or {}}
            if generation == self.generation:
                self.cache.put(folder, result, self.clock())
            for file in files:
                self.apply(file, file.get_location().get_path(), entry)

        self.run(lambda: self.request("GET", query, None, STATES_READ_TIMEOUT), done)

    def apply(self, file, path, entry):
        if path in self.busy:
            file.add_emblem(SYNCING_EMBLEM)
            return
        emblem = emblem_for(entry["children"].get(os.path.basename(path)))
        if emblem:
            file.add_emblem(emblem)

    def invalidate(self, file):
        if file is not None:
            try:
                file.invalidate_extension_info()
            except Exception:
                pass

    def forget_everything(self):
        self.generation += 1
        self.outdated.update(self.waiting)
        self.cache.clear()
        self.fetch_failures.clear()
        for file in self.tracker.all():
            self.invalidate(file)
        self.tracker.clear()
        for folder in self.backups:
            for file in self.elsewhere.within(folder):
                self.invalidate(file)
                self.elsewhere.forget(file.get_location().get_path())

    def on_event(self, event):
        kind = event.get("type")
        if kind in ("hello", "reset"):
            self.stream_up = True
            sync_dir = event.get("syncDir")
            before = (self.root, self.backups)
            if isinstance(sync_dir, str):
                self.set_root(sync_dir, event.get("backups"))
            if before == (self.root, self.backups):
                self.forget_everything()
            return
        if kind != "changed":
            return
        self.stream_up = True
        self.generation += 1
        paths = event.get("paths") or []
        tops = event.get("subtrees") or []
        touched = {p for path in paths for p in (path, os.path.dirname(path))} | {os.path.dirname(top) for top in tops}
        self.outdated.update(f for f in self.waiting if f in touched or any(is_within(f, top) for top in tops))
        stale = {}
        for path in paths:
            self.cache.drop(path)
            self.cache.drop(os.path.dirname(path))
            file = self.tracker.get(path)
            if file is not None:
                stale[id(file)] = file
        for top in tops:
            self.cache.drop(os.path.dirname(top))
            self.cache.drop_within(top)
            for file in self.tracker.within(top):
                stale[id(file)] = file
        for file in stale.values():
            self.invalidate(file)

    def on_stream_down(self):
        self.stream_up = False


# --- Nemo --------------------------------------------------------------------------------------------------------


def _spawn_detached(argv) -> None:
    # Like Popen(start_new_session=True): own session, stdio on /dev/null, none of Nemo's fds
    # and default SIGPIPE/SIGXFSZ. The GLib child watch reaps it so it never lingers as a
    # zombie of the long-lived Nemo process. Raises OSError if argv[0] can't be executed.
    file_actions = [(os.POSIX_SPAWN_OPEN, fd, os.devnull, os.O_RDWR, 0) for fd in (0, 1, 2)]
    if hasattr(os, "POSIX_SPAWN_CLOSEFROM"):  # Python 3.13+
        file_actions.append((os.POSIX_SPAWN_CLOSEFROM, 3))
    pid = os.posix_spawnp(
        argv[0],
        argv,
        os.environ,
        file_actions=file_actions,
        setsid=True,
        setsigdef=(signal.SIGPIPE, signal.SIGXFSZ),
    )
    GLib.child_watch_add(GLib.PRIORITY_DEFAULT, pid, lambda *_: None)


def _lookup_file(path):
    """The item Nemo has at path now, or None if it has none."""
    try:
        return Nemo.FileInfo.lookup(Gio.File.new_for_path(path))
    except Exception:
        return None


def _later(fn, seconds):
    def call():
        fn()
        return False

    GLib.timeout_add_seconds(max(1, int(seconds)), call)


class GilPump:
    """Lets worker threads run while Nemo's C main loop holds the GIL."""

    BUSY_MS = 10
    IDLE_MS = 200
    SLICE = 0.002

    def __init__(self, add_timeout, sleep=time.sleep):
        self.add_timeout = add_timeout
        self.sleep = sleep
        self.busy = 0
        self.fast = False
        self.add_timeout(self.IDLE_MS, self.give)

    def give(self):
        self.sleep(self.SLICE)
        return True

    def begin(self):
        self.busy += 1
        if not self.fast:
            self.fast = True
            self.add_timeout(self.BUSY_MS, self._give_while_busy)

    def end(self):
        self.busy = max(0, self.busy - 1)

    def _give_while_busy(self):
        self.give()
        if self.busy > 0:
            return True
        self.fast = False
        return False


_pump = None


def _run_in_thread(work, done):
    """work() on a worker thread, then done(result, error) on the main loop."""
    if _pump is not None:
        _pump.begin()

    def main():
        try:
            result, error = work(), None
        except Exception as err:
            result, error = None, err

        def deliver():
            if _pump is not None:
                _pump.end()
            done(result, error)
            return False

        GLib.idle_add(deliver, priority=GLib.PRIORITY_DEFAULT)

    threading.Thread(target=main, name="proton-drive-nemo-request", daemon=True).start()


def _socket_request(method, path, body, timeout):
    return control_request(method, path, body, timeout=timeout)


def _on_main_loop(fn, *args):
    def call():
        fn(*args)
        return False

    GLib.idle_add(call, priority=GLib.PRIORITY_DEFAULT)


class ProtonDriveNemoExtension(GObject.GObject, Nemo.MenuProvider, Nemo.InfoProvider):
    def __init__(self):
        super().__init__()
        self.files = None
        if appimage_gone():  # the AppImage that put this here is deleted: no emblems, no menu, nothing running
            return
        global _pump
        if _pump is None:
            _pump = GilPump(GLib.timeout_add)
        self.files = ProtonDriveNemoFiles(
            request=_socket_request,
            run=_run_in_thread,
            notify=_notify,
            later=_later,
            copy=_copy_to_clipboard,
        )
        self.files.ask_root()
        threading.Thread(
            target=follow_events,
            args=(
                lambda event: _on_main_loop(self.files.on_event, event),
                lambda: _on_main_loop(self.files.on_stream_down),
            ),
            name="proton-drive-nemo-events",
            daemon=True,
        ).start()

    def update_file_info(self, file):
        if extension_inactive(self.files):
            return Nemo.OperationResult.COMPLETE
        self.files.file_info(file)
        return Nemo.OperationResult.COMPLETE

    def update_file_info_full(self, provider, handle, closure, file):
        if extension_inactive(self.files):
            return Nemo.OperationResult.COMPLETE
        self.files.file_info(file)
        return Nemo.OperationResult.COMPLETE

    def cancel_update(self, provider, handle):
        pass

    def get_file_items(self, *args):
        files = args[-1] if args else []
        if not files or extension_inactive(self.files):
            return []
        paths = [f.get_location().get_path() if f.get_uri_scheme() == "file" else None for f in files]
        kind = self.files.selection(paths)
        history = len(files) == 1 and self.files.has_versions(paths[0], files[0].is_directory())
        if kind == "outside" and not history:
            return []
        items = []
        labels = {
            "pin": (PIN_LABEL, "Download and keep these on this computer, including what is added later"),
            "free": (FREE_LABEL, "Remove the copies on this computer; they stay in Proton Drive"),
            "hide": (HIDE_LABEL, "Remove these from this computer and from Files; unhide them in the Proton Drive app's Settings"),
        }
        for action in self.files.actions_for(paths) if kind == "items" else []:
            label, tip = labels[action]
            item = Nemo.MenuItem(name=f"ProtonDriveNemo::{action.capitalize()}", label=label, tip=tip)
            item.connect("activate", lambda _menu, a=action: self.files.act(a, paths))
            items.append(item)

        if kind == "items":
            for action in self.files.share_items_for(paths):
                if action == "share":
                    item = Nemo.MenuItem(name="ProtonDriveNemo::Share", label=SHARE_LABEL, tip="Share this in the Proton Drive app: link, people, who has access")
                    item.connect("activate", lambda _menu: self.files.share(paths[0]))
                else:
                    item = Nemo.MenuItem(name="ProtonDriveNemo::CopyLink", label=COPY_LINK_LABEL, tip="Copy a link anyone can use to view this")
                    item.connect("activate", lambda _menu: self.files.copy_link(paths[0]))
                items.append(item)
        # A backed-up folder's files have this one too, and none of the others
        if history:
            item = Nemo.MenuItem(name="ProtonDriveNemo::Versions", label=VERSIONS_LABEL, tip="See this file's earlier versions in the Proton Drive app, to restore or save as a copy")
            item.connect("activate", lambda _menu: self.files.versions(paths[0]))
            items.append(item)
        if kind == "outside":
            return items

        sync_item = Nemo.MenuItem(
            name="ProtonDriveNemo::SyncNow",
            label="Proton Drive: Sync Now",
            tip="Trigger an immediate Proton Drive sync pass",
        )
        sync_item.connect("activate", self._on_sync_now)

        gui_item = Nemo.MenuItem(
            name="ProtonDriveNemo::OpenGui",
            label="Proton Drive: Status & Settings…",
            tip="Open the Proton Drive app: how sync is going, what needs you, and its settings",
        )
        gui_item.connect("activate", self._on_open_gui)
        return items + [sync_item, gui_item]

    def _on_sync_now(self, _menu):
        def work():
            req = urllib.request.Request("http://127.0.0.1:49152/api/sync", method="POST")
            urllib.request.urlopen(req, timeout=2).close()

        def done(_result, error):
            if error is not None:
                try:
                    for command in launch_candidates("protondrive", places=False):
                        try:
                            _spawn_detached(command + ["sync"])
                            break
                        except OSError:
                            continue
                except OSError:
                    pass

        _run_in_thread(work, done)

    def _on_open_gui(self, _menu):
        for command in launch_candidates("protondrive-gui", places=False):
            try:
                _spawn_detached(command + ["--tab", "home"])
                return
            except OSError:
                continue
