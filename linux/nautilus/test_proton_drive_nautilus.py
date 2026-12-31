#!/usr/bin/env python3
"""Tests of the Files extension's emblems, menu and change stream, without Nautilus, a desktop or a daemon.

Run: python3 linux/nautilus/test_proton_drive_nautilus.py
"""
import gc
import importlib.util
import inspect
import json
import os
import socket
import shutil
import sys
import tempfile
import threading
import types
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
TRAY = os.path.join(HERE, "..", "tray", "proton_drive_tray.py")


def load(name, file, extra_modules=()):
    """Imports a module with stand-ins for GTK and Nautilus, so only its plain code runs."""
    gi = types.ModuleType("gi")
    gi.require_version = lambda *_args: None
    repository = types.ModuleType("gi.repository")
    for module in ("GLib", "Gtk", "AyatanaAppIndicator3") + tuple(extra_modules):
        setattr(repository, module, mock.MagicMock())

    class Base:
        def __init__(self, *args, **kwargs):
            pass

    repository.GObject = types.SimpleNamespace(GObject=type("GObject", (Base,), {}))
    repository.Nautilus = types.SimpleNamespace(
        InfoProvider=type("InfoProvider", (), {}),
        MenuProvider=type("MenuProvider", (), {}),
        MenuItem=mock.MagicMock(),
        OperationResult=types.SimpleNamespace(COMPLETE="complete", IN_PROGRESS="in-progress", FAILED="failed"),
        info_provider_update_complete_invoke=mock.MagicMock(),
    )
    gi.repository = repository
    with mock.patch.dict(sys.modules, {"gi": gi, "gi.repository": repository}):
        spec = importlib.util.spec_from_file_location(name, file)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    return module


ext = load("proton_drive_nautilus_under_test", os.path.join(HERE, "proton_drive_nautilus.py"), extra_modules=("Gio",))
ROOT = "/home/u/ProtonDrive"


HELD = {}  # path -> the FakeFile Files has there now, as Nautilus.FileInfo.lookup would find it (#232)


class FakeFile:
    """An item Files holds, from when it's made until a test lets go of it (del HELD[path])."""

    def __init__(self, path, scheme="file", folder=False):
        self.path = path
        self.folder = folder
        self.scheme = scheme
        self.emblems = []
        self.invalidated = 0
        HELD[path] = self

    def get_uri_scheme(self):
        return self.scheme

    def is_directory(self):
        return self.folder

    def get_location(self):
        return types.SimpleNamespace(get_path=lambda: self.path)

    def add_emblem(self, name):
        self.emblems.append(name)

    def invalidate_extension_info(self):
        self.invalidated += 1
        self.emblems = []


class Wrapper:
    """What PyGObject hands the extension for an item Files holds: a new Python object for each call, gone as soon as
    nothing in Python holds it, while Files keeps the item (#232)."""

    def __init__(self, item):
        self.item = item

    def get_uri_scheme(self):
        return self.item.get_uri_scheme()

    def get_location(self):
        return self.item.get_location()

    def add_emblem(self, name):
        self.item.add_emblem(name)

    def invalidate_extension_info(self):
        self.item.invalidate_extension_info()


class Harness:
    """A ProtonDriveFiles whose worker runs are held until the test lets them go, with a fake daemon."""

    def __init__(self, answers=None, root=ROOT, icons=None):
        self.answers = answers or {}
        self.requests = []
        self.runs = []
        self.notes = []
        self.now = 1000.0
        self.threads = []
        self.scheduled = []  # [(fn, seconds)] handed to later()
        self.copied = []
        self.files = ext.ProtonDriveFiles(
            request=self.request,
            run=lambda work, done: self.runs.append((work, done)),
            notify=lambda title, body: self.notes.append((title, body)),
            clock=lambda: self.now,
            later=lambda fn, seconds: self.scheduled.append((fn, seconds)),
            copy=lambda text: self.copied.append(text),
            lookup=HELD.get,
            folder_icons=FakeIcons({} if icons is None else icons),
        )
        if root:
            self.files.set_root(root)

    def request(self, method, path, body, timeout):
        self.requests.append((method, path, body))
        self.threads.append(threading.current_thread())
        answer = self.answers.get((method, path)) or self.answers.get(path)
        if callable(answer):
            return answer(body)
        if isinstance(answer, Exception):
            raise answer
        if answer is None:
            raise ext.ControlError("Not in Proton Drive")
        return answer

    def release(self):
        """Runs every queued worker job, each on a thread of its own, then its completion here."""
        while self.runs:
            work, done = self.runs.pop(0)
            box = {}

            def target():
                try:
                    box["result"], box["error"] = work(), None
                except Exception as err:
                    box["result"], box["error"] = None, err

            thread = threading.Thread(target=target)
            thread.start()
            thread.join()
            done(box["result"], box["error"])


def states_query(folder):
    return "/fm/states?path=" + ext.urllib.parse.quote(folder, safe="/")


DOCS_STATES = {
    "self": {"availability": "pinned", "transfer": None},
    "children": {
        "a.txt": {"availability": "pinned", "transfer": None},
        "b.txt": {"availability": "downloaded", "transfer": None},
        "c.txt": {"availability": "online-only", "transfer": None},
        "d.txt": {"availability": "online-only", "transfer": "syncing"},
        "e.txt": {"availability": "downloaded", "transfer": "error"},
        "f.txt": {"availability": "downloaded", "transfer": "conflict"},
        "Part": {"availability": "partial", "transfer": None},  # a folder partly here (#183)
        ".git": None,
    },
}


class ClientMatchesTrayTest(unittest.TestCase):
    def test_the_socket_client_is_the_trays(self):
        tray = load("proton_drive_tray_under_test", TRAY)
        for name in ("control_socket_path", "build_request", "parse_response", "socket_dir_problem", "connect_control_socket", "control_request"):
            self.assertEqual(inspect.getsource(getattr(ext, name)), inspect.getsource(getattr(tray, name)), name)


class SharedEmblemRulesTest(unittest.TestCase):
    def test_emblem_for_matches_the_shared_fixture(self):
        """linux/emblem-rules.json is also run by the Dolphin plugin's tests, so the two rules can't drift."""
        with open(os.path.join(HERE, "..", "emblem-rules.json"), encoding="utf-8") as f:
            cases = json.load(f)
        self.assertGreater(len(cases), 20)
        for case in cases:
            self.assertEqual(ext.emblem_for(case["state"]), case["emblem"], case["state"])


class EmblemTest(unittest.TestCase):
    def test_emblem_for_every_state(self):
        self.assertIsNone(ext.emblem_for(None))
        self.assertIsNone(ext.emblem_for(ext.UNKNOWN))
        for availability, emblem in ext.EMBLEMS.items():
            self.assertEqual(ext.emblem_for({"availability": availability, "transfer": None}), emblem)
            self.assertEqual(ext.emblem_for({"availability": availability, "transfer": "syncing"}), "emblem-synchronizing")
            self.assertEqual(ext.emblem_for({"availability": availability, "transfer": "error"}), "emblem-important")
            self.assertEqual(ext.emblem_for({"availability": availability, "transfer": "conflict"}), "emblem-important")
        self.assertEqual(ext.EMBLEMS["pinned"], "emblem-protondrive-pinned")
        self.assertEqual(ext.EMBLEMS["downloaded"], "emblem-protondrive-local")
        self.assertEqual(ext.EMBLEMS["online-only"], "emblem-protondrive-cloud")
        self.assertEqual(ext.EMBLEMS["partial"], "emblem-protondrive-partial")
        # Every emblem the extension names is one the app installs
        icons = os.path.join(HERE, "..", "icons", "emblems")
        for emblem in ext.EMBLEMS.values():
            self.assertTrue(os.path.isfile(os.path.join(icons, emblem + ".svg")), emblem)

    def test_paths_inside_the_drive(self):
        self.assertEqual(ext.rel_to_root(ROOT, ROOT), "")
        self.assertEqual(ext.rel_to_root(ROOT + "/", ROOT + "/Docs/a"), "Docs/a")
        self.assertIsNone(ext.rel_to_root(ROOT, ROOT + "2/Docs"))
        self.assertIsNone(ext.rel_to_root(ROOT, "/home/u"))
        self.assertIsNone(ext.rel_to_root(None, ROOT))
        for rel in (".xdg-volume-info", ".Trash-1000", ".Trash-1000/files/x", "Docs/.proton-drive-tmp-hydrate-1"):
            self.assertTrue(ext.skipped(rel), rel)
        self.assertFalse(ext.skipped("Docs/Trash-notes.txt"))

    def test_one_request_per_folder_and_every_file_gets_its_emblem_when_it_arrives(self):
        h = Harness({states_query(ROOT + "/Docs"): DOCS_STATES})
        files = {name: FakeFile(f"{ROOT}/Docs/{name}") for name in DOCS_STATES["children"]}
        for f in files.values():
            h.files.file_info(f)
            self.assertEqual(f.emblems, [])  # answered at once, with nothing yet
        self.assertEqual(len(h.runs), 1)
        h.release()
        self.assertEqual(h.requests, [("GET", states_query(ROOT + "/Docs"), None)])
        self.assertIsNot(h.threads[0], threading.main_thread())
        self.assertEqual(files["a.txt"].emblems, ["emblem-protondrive-pinned"])
        self.assertEqual(files["b.txt"].emblems, ["emblem-protondrive-local"])
        self.assertEqual(files["c.txt"].emblems, ["emblem-protondrive-cloud"])
        self.assertEqual(files["d.txt"].emblems, ["emblem-synchronizing"])
        self.assertEqual(files["e.txt"].emblems, ["emblem-important"])
        self.assertEqual(files["f.txt"].emblems, ["emblem-important"])
        self.assertEqual(files["Part"].emblems, ["emblem-protondrive-partial"])
        self.assertEqual(files[".git"].emblems, [])
        # Cached: the next file of that folder gets its emblem at once, with no request
        again = FakeFile(f"{ROOT}/Docs/a.txt")
        h.files.file_info(again)
        self.assertEqual(again.emblems, ["emblem-protondrive-pinned"])
        self.assertEqual(len(h.requests), 1)

    # #131: Files cancels and asks again about a file while its folder's states are on the way; the emblem is added once
    def test_a_file_asked_about_twice_while_waiting_gets_one_emblem(self):
        h = Harness({states_query(ROOT + "/Docs"): DOCS_STATES})
        a = FakeFile(f"{ROOT}/Docs/a.txt")
        h.files.file_info(a)
        h.files.file_info(a)
        h.release()
        self.assertEqual(a.emblems, ["emblem-protondrive-pinned"])

    def test_files_outside_the_drive_the_drive_itself_and_its_own_files_get_nothing(self):
        h = Harness()
        for f in (
            FakeFile(ROOT),
            FakeFile("/home/u/ProtonDrive2/x"),
            FakeFile(f"{ROOT}/.xdg-volume-info"),
            FakeFile(f"{ROOT}/.Trash-1000"),
            FakeFile(f"{ROOT}/x", scheme="sftp"),
        ):
            h.files.file_info(f)
            self.assertEqual(f.emblems, [], f.path)
        self.assertEqual(h.runs, [])

    def test_a_daemon_that_fails_gives_no_emblem_and_caches_nothing(self):
        h = Harness({states_query(ROOT + "/Docs"): ext.ControlError("Can't reach the Proton Drive background service")})
        a, b = FakeFile(f"{ROOT}/Docs/a.txt"), FakeFile(f"{ROOT}/Docs/b.txt")
        h.files.file_info(a)
        h.files.file_info(b)
        h.release()
        self.assertEqual((a.emblems, b.emblems), ([], []))
        h.files.file_info(a)
        self.assertEqual(len(h.runs), 1)  # asks again

    def test_without_a_root_nothing_is_asked_per_file_and_the_root_is_asked_once_a_while(self):
        h = Harness({"/fm/root": {"syncDir": ROOT, "mode": "virtual", "mounted": True}}, root=None)
        h.files.file_info(FakeFile(f"{ROOT}/a"))
        h.files.file_info(FakeFile(f"{ROOT}/b"))
        self.assertEqual(len(h.runs), 1)
        h.release()
        self.assertEqual(h.files.root, ROOT)

    # #86: the first folder opened before the root was known kept no emblems until a refresh
    def test_a_file_asked_about_before_the_root_is_known_gets_its_emblem_once_it_is(self):
        h = Harness({"/fm/root": {"syncDir": ROOT, "mode": "virtual", "mounted": True},
                     states_query(ROOT + "/Docs"): DOCS_STATES}, root=None)
        a = FakeFile(f"{ROOT}/Docs/a.txt")
        h.files.file_info(a)
        h.release()
        self.assertEqual(h.files.root, ROOT)
        self.assertEqual(a.invalidated, 1)  # Files asks again
        h.files.file_info(a)
        h.release()
        self.assertEqual(a.emblems, ["emblem-protondrive-pinned"])

    def test_a_root_that_cannot_be_asked_yet_is_asked_again_and_what_waited_is_refreshed(self):
        answers = {"/fm/root": ext.ControlError("Can't reach the Proton Drive background service"),
                   states_query(ROOT + "/Docs"): DOCS_STATES}
        h = Harness(answers, root=None)
        a = FakeFile(f"{ROOT}/Docs/a.txt")
        h.files.file_info(a)
        h.release()
        self.assertEqual(len(h.scheduled), 1)
        # The daemon is up by the time it is asked again: Files is told to ask about the file again
        answers["/fm/root"] = {"syncDir": ROOT, "mode": "virtual", "mounted": True}
        fn, _seconds = h.scheduled.pop()
        fn()
        h.release()
        self.assertEqual(h.files.root, ROOT)
        self.assertEqual(a.invalidated, 1)
        h.files.file_info(a)
        h.release()
        self.assertEqual(a.emblems, ["emblem-protondrive-pinned"])

    def test_a_file_seen_before_the_root_is_refreshed_when_the_change_stream_tells_it_first(self):
        h = Harness({"/fm/root": {"syncDir": ROOT, "mode": "virtual", "mounted": True}}, root=None)
        a = FakeFile(f"{ROOT}/Docs/a.txt")
        h.files.file_info(a)
        h.files.on_event({"type": "hello", "syncDir": ROOT, "mode": "virtual"})
        self.assertEqual(a.invalidated, 1)
        h.release()  # the root's own answer, later, changes nothing
        self.assertEqual(a.invalidated, 1)

    def test_while_the_daemon_is_away_the_root_is_asked_again_later_still(self):
        answers = {"/fm/root": ext.ControlError("Can't reach the Proton Drive background service"),
                   states_query(ROOT + "/Docs"): DOCS_STATES}
        h = Harness(answers, root=None)
        inside = FakeFile(f"{ROOT}/Docs/a.txt")
        h.files.file_info(inside)
        h.release()
        # Asked once a while, not per file
        h.files.file_info(FakeFile("/usr/share/doc/x"))
        self.assertEqual(h.runs, [])
        fn, _seconds = h.scheduled.pop()
        fn()
        h.release()
        self.assertEqual(len(h.scheduled), 1)
        answers["/fm/root"] = {"syncDir": ROOT, "mode": "virtual", "mounted": True}
        h.scheduled.pop()[0]()
        h.release()
        self.assertEqual(h.files.root, ROOT)
        self.assertEqual(inside.invalidated, 1)

    def test_a_folder_the_daemon_says_is_not_in_the_drive_is_not_asked_again(self):
        h = Harness({states_query(ROOT + "/Docs"): ext.ControlError("Not a folder in Proton Drive")})
        h.files.file_info(FakeFile(f"{ROOT}/Docs/a.txt"))
        h.release()
        self.assertEqual(h.scheduled, [])
        self.assertEqual(h.files.fetch_failures, {})

    def test_a_failed_states_fetch_is_asked_again_later_with_a_growing_wait(self):
        answers = {states_query(ROOT + "/Docs"): ext.ControlError("Can't reach the Proton Drive background service")}
        h = Harness(answers)
        a = FakeFile(f"{ROOT}/Docs/a.txt")
        h.files.file_info(a)
        h.release()
        fn, first_wait = h.scheduled.pop()
        h.files.file_info(a)
        h.release()
        _fn, second_wait = h.scheduled.pop()
        self.assertGreater(second_wait, first_wait)
        # Files is told to ask again; this time the daemon answers
        answers[states_query(ROOT + "/Docs")] = DOCS_STATES
        fn()
        self.assertEqual(a.invalidated, 1)
        h.files.file_info(a)
        h.release()
        self.assertEqual(a.emblems, ["emblem-protondrive-pinned"])

    def test_without_the_change_stream_states_are_fetched_again_after_ten_seconds(self):
        h = Harness({states_query(ROOT + "/Docs"): DOCS_STATES})
        h.files.file_info(FakeFile(f"{ROOT}/Docs/a.txt"))
        h.release()
        h.now += 5
        h.files.file_info(FakeFile(f"{ROOT}/Docs/a.txt"))
        self.assertEqual(h.runs, [])
        h.now += 6
        h.files.file_info(FakeFile(f"{ROOT}/Docs/a.txt"))
        self.assertEqual(len(h.runs), 1)
        h.release()
        # With the stream up, the cache holds until a change says otherwise
        h.files.on_event({"type": "hello", "syncDir": ROOT, "mode": "virtual"})
        h.files.file_info(FakeFile(f"{ROOT}/Docs/a.txt"))
        h.release()
        h.now += 3600
        h.files.file_info(FakeFile(f"{ROOT}/Docs/a.txt"))
        self.assertEqual(h.runs, [])

    def test_the_folder_cache_lets_the_least_recently_used_go(self):
        cache = ext.FolderCache(limit=2)
        cache.put("/a", {"children": {}}, 0)
        cache.put("/b", {"children": {}}, 0)
        cache.get("/a", 0)
        cache.put("/c", {"children": {}}, 0)
        self.assertEqual(list(cache.entries), ["/a", "/c"])

    def test_a_reply_that_predates_a_change_to_its_folder_is_not_applied(self):
        """#580: a file invalidated while its folder's states were out joins that request; the reply, from before the
        change, invalidates it again instead of giving it the old state, so it is asked about afresh."""
        h = Harness({states_query(ROOT + "/Docs"): DOCS_STATES})
        f = FakeFile(f"{ROOT}/Docs/a.txt")
        h.files.file_info(f)
        h.files.on_event({"type": "changed", "paths": [f"{ROOT}/Docs/a.txt"], "subtrees": []})
        h.files.file_info(f)  # asked again at once, joining the request still out
        self.assertEqual(len(h.runs), 1)
        h.release()
        self.assertEqual(f.emblems, [])
        self.assertEqual(f.invalidated, 2)
        self.assertIsNone(h.files.cache.get(f"{ROOT}/Docs", h.now))
        h.files.file_info(f)
        self.assertEqual(len(h.runs), 1)  # a fetch of its own
        h.release()
        self.assertEqual(f.emblems, ["emblem-protondrive-pinned"])

    def test_a_reply_that_predates_a_change_to_a_subtree_holding_its_folder_or_a_reset_is_not_applied(self):
        for event in (
            {"type": "changed", "paths": [], "subtrees": [ROOT]},
            {"type": "reset"},
        ):
            h = Harness({states_query(ROOT + "/Docs"): DOCS_STATES})
            f = FakeFile(f"{ROOT}/Docs/a.txt")
            h.files.file_info(f)
            h.files.on_event(event)
            h.release()
            self.assertEqual([event.get("type"), f.emblems], [event.get("type"), []])

    def test_a_change_in_another_folder_doesnt_hold_back_a_reply(self):
        h = Harness({states_query(ROOT + "/Docs"): DOCS_STATES})
        f = FakeFile(f"{ROOT}/Docs/a.txt")
        h.files.file_info(f)
        h.files.on_event({"type": "changed", "paths": [f"{ROOT}/Other/x.txt"], "subtrees": [f"{ROOT}/Other/Sub"]})
        h.release()
        self.assertEqual(f.emblems, ["emblem-protondrive-pinned"])
        self.assertEqual(f.invalidated, 0)

    def test_files_is_always_answered_at_once(self):
        """#131: an answer given later can't be matched to its request with nautilus-python, so none is."""
        with open(os.path.join(HERE, "proton_drive_nautilus.py")) as f:
            source = f.read().split("class ProtonDriveNautilusExtension(")[1]
        self.assertNotIn("IN_PROGRESS", source)
        self.assertNotIn("info_provider_update_complete_invoke", source)


class GilPumpTest(unittest.TestCase):
    """#131: nautilus-python never lets go of the GIL, so the extension's threads run only when it is given away."""

    def setUp(self):
        self.timers = []  # [ms, fn, alive]
        self.slept = []
        self.pump = ext.GilPump(lambda ms, fn: self.timers.append([ms, fn, True]), sleep=self.slept.append)

    def tick(self, ms):
        for timer in self.timers:
            if timer[2] and timer[0] == ms:
                timer[2] = timer[1]()

    def live(self, ms):
        return [t for t in self.timers if t[2] and t[0] == ms]

    def test_always_gives_the_gil_away_now_and_then_for_the_change_stream(self):
        self.assertEqual(len(self.live(ext.GilPump.IDLE_MS)), 1)
        for _ in range(3):
            self.tick(ext.GilPump.IDLE_MS)
        self.assertEqual(self.slept, [ext.GilPump.SLICE] * 3)
        self.assertEqual(len(self.live(ext.GilPump.IDLE_MS)), 1)  # never stops

    def test_gives_it_away_often_only_while_a_request_is_out(self):
        self.pump.begin()
        self.pump.begin()  # one fast timer however many requests are out
        self.assertEqual(len(self.live(ext.GilPump.BUSY_MS)), 1)
        self.pump.end()
        self.tick(ext.GilPump.BUSY_MS)
        self.assertEqual(len(self.live(ext.GilPump.BUSY_MS)), 1)
        self.pump.end()
        self.tick(ext.GilPump.BUSY_MS)
        self.assertEqual(self.live(ext.GilPump.BUSY_MS), [])
        self.pump.begin()  # a later request starts it again
        self.assertEqual(len(self.live(ext.GilPump.BUSY_MS)), 1)

    def test_a_worker_thread_finishes_while_the_main_thread_only_gives_the_gil_away_through_the_pump(self):
        """A busy worker thread finishes while the main thread does nothing but give the GIL away through the pump."""
        done = threading.Event()

        def work():
            total = 0
            for i in range(200000):  # pure Python: needs the GIL throughout
                total += i
            done.set()

        pump = ext.GilPump(lambda ms, fn: None)
        thread = threading.Thread(target=work)
        thread.start()
        for _ in range(2000):
            if done.is_set():
                break
            pump.give()
        thread.join(5)
        self.assertTrue(done.is_set())


class FakeIcons:
    """The custom folder icons Files shows (GNOME's metadata), by path."""

    def __init__(self, icons):
        self.icons = icons
        self.shown = []  # what Files was told to read again, with the icon it had then

    def show(self, path):
        self.shown.append((path, self.icons.get(path)))
        if self.refuses:
            raise PermissionError(path)

    refuses = False

    def get(self, path):
        return self.icons.get(path)

    def set(self, path, name):
        if name is None:
            self.icons.pop(path, None)
        else:
            self.icons[path] = name


class SharedFolderIconTest(unittest.TestCase):
    # #651: the drive's Shared with me folder looks like the home folder's Public folder
    def states(self, shared):
        pinned = {"availability": "pinned", "transfer": None}
        top = {"self": None, "children": {"Shared with me (1)": None, "Old": pinned, "Mine": pinned, "Shared with me": pinned}}
        if shared:
            top["sharedFolder"] = shared
        return {states_query(ROOT): top, states_query(f"{ROOT}/Mine"): {"self": pinned, "children": {"x": pinned}}}

    def show(self, h, *paths):
        for path in paths:
            h.files.file_info(FakeFile(path))
        h.release()

    def test_the_shared_folder_gets_the_public_folder_icon_and_no_other_keeps_it(self):
        icons = {f"{ROOT}/Old": "folder-publicshare", f"{ROOT}/Mine": "folder-music", f"{ROOT}/Mine/x": "folder-publicshare"}
        h = Harness(self.states("Shared with me (1)"), icons=icons)
        self.show(h, *(f"{ROOT}/{n}" for n in ("Shared with me (1)", "Old", "Mine", "Shared with me")), f"{ROOT}/Mine/x")
        self.assertEqual(icons, {
            f"{ROOT}/Shared with me (1)": "folder-publicshare",  # the shared folder, numbered
            f"{ROOT}/Mine": "folder-music",  # the user's own icon stays
            f"{ROOT}/Mine/x": "folder-publicshare",  # below the top: never touched
        })

    def test_the_icon_stays_when_the_drive_is_refreshed(self):
        icons = {}
        h = Harness(self.states("Shared with me"), icons=icons)
        for look in range(3):  # the first asks the daemon, the others use its reply as kept
            self.show(h, f"{ROOT}/Shared with me", f"{ROOT}/Mine")
            self.assertEqual(icons, {f"{ROOT}/Shared with me": "folder-publicshare"}, look)

    def test_files_reads_the_folder_again_once_its_icon_is_stored(self):
        # #801: Files read what is stored for the folder before it asked the extension
        shared = f"{ROOT}/Shared with me"
        h = Harness(self.states("Shared with me"))
        for _ in range(3):
            self.show(h, shared, f"{ROOT}/Mine")
        self.assertEqual(h.files.folder_icons.shown, [(shared, "folder-publicshare")])  # once: Files has it now
        self.assertNotIn(threading.current_thread(), h.threads)

        # An icon that was there when Files read the folder needs nothing
        h = Harness(self.states("Shared with me"), icons={shared: "folder-publicshare"})
        self.show(h, shared)
        self.assertEqual(h.files.folder_icons.shown, [])

    def test_a_drive_that_refuses_it_leaves_the_icon_for_the_next_look(self):
        icons = {}
        h = Harness(self.states("Shared with me"), icons=icons)
        h.files.folder_icons.refuses = True
        self.show(h, f"{ROOT}/Shared with me")
        self.assertEqual(icons, {f"{ROOT}/Shared with me": "folder-publicshare"})
        self.assertEqual(h.notes, [])

    def test_with_the_folder_hidden_nothing_keeps_its_icon(self):
        icons = {f"{ROOT}/Shared with me": "folder-publicshare"}
        h = Harness(self.states(None), icons=icons)
        self.show(h, f"{ROOT}/Shared with me", f"{ROOT}/Mine")
        self.assertEqual(icons, {})
        self.assertEqual(h.files.folder_icons.shown, [])  # one of the user's own folders: nothing is done to it


class MenuTest(unittest.TestCase):
    def setUp(self):
        self.h = Harness({states_query(ROOT + "/Docs"): DOCS_STATES})
        for name in DOCS_STATES["children"]:
            self.h.files.file_info(FakeFile(f"{ROOT}/Docs/{name}"))
        self.h.release()

    def actions(self, *names):
        return self.h.files.actions_for([f"{ROOT}/Docs/{n}" for n in names])

    def test_which_actions_a_selection_gets(self):
        self.assertEqual(self.actions("a.txt"), ["free", "hide"])  # all pinned
        self.assertEqual(self.actions("a.txt", "c.txt"), ["pin", "free", "hide"])  # mixed
        self.assertEqual(self.actions("c.txt"), ["pin", "hide"])  # online-only
        self.assertEqual(self.actions("b.txt"), ["pin", "free", "hide"])  # downloaded
        self.assertEqual(self.actions("Part"), ["pin", "free", "hide"])  # partly here: both ways (#183, #176)
        self.assertEqual(self.actions("unseen.txt"), ["pin", "free", "hide"])  # not known yet
        self.assertEqual(self.h.files.actions_for([f"{ROOT}/Elsewhere/x"]), ["pin", "free", "hide"])
        self.assertEqual(self.actions(".git"), [])  # local only: Sync Now and Open only
        self.assertEqual(self.actions(".git", "a.txt"), ["free", "hide"])
        # no state (what a Docs or Sheets placeholder has too): no Share or Copy Link either
        self.assertEqual(self.h.files.share_items_for([f"{ROOT}/Docs/.git"]), [])

    def test_nothing_shared_with_you_gets_the_drives_actions(self):
        # #648: the read-only Shared with me folder: the daemon marks its files read-only, and the folder itself has
        # no state at the top
        shared = f"{ROOT}/Shared with me"
        h = Harness({
            states_query(ROOT): {"self": None, "children": {"Shared with me": None, "Docs": {"availability": "pinned", "transfer": None}}},
            states_query(shared): {"self": None, "children": {
                "a.txt": {"availability": "downloaded", "transfer": None, "readOnly": True},
                "Team": None,
            }},
        })
        for path in (shared, f"{ROOT}/Docs", f"{shared}/a.txt", f"{shared}/Team"):
            h.files.file_info(FakeFile(path))
        h.release()
        for paths in ([shared], [f"{shared}/a.txt"], [f"{shared}/Team"], [f"{shared}/a.txt", f"{ROOT}/Docs"]):
            self.assertEqual(h.files.actions_for(paths), [], paths)
        for path in (shared, f"{shared}/a.txt", f"{shared}/Team"):
            self.assertEqual(h.files.share_items_for([path]), [], path)
        self.assertEqual(h.files.actions_for([f"{ROOT}/Docs"]), ["free", "hide"])

    def test_what_kind_of_selection(self):
        self.assertEqual(self.h.files.selection([f"{ROOT}/Docs/a.txt"]), "items")
        self.assertEqual(self.h.files.selection([ROOT]), "drive")
        self.assertEqual(self.h.files.selection([f"{ROOT}/Docs/a.txt", f"{ROOT}/.Trash-1000"]), "drive")
        self.assertEqual(self.h.files.selection([f"{ROOT}/Docs/a.txt", "/home/u/x"]), "outside")
        self.assertEqual(self.h.files.selection([None]), "outside")

    def test_without_a_root_the_menu_uses_the_default_folder(self):
        h = Harness(root=None)
        self.assertEqual(h.files.selection([ext.FALLBACK_ROOT + "/x"]), "items")

    def test_an_action_posts_each_item_in_order_off_the_main_thread_and_shows_them_syncing_meanwhile(self):
        h = self.h
        h.answers["/availability"] = lambda body: {"state": "online-only", "kept": [], "refused": None}
        a, b = FakeFile(f"{ROOT}/Docs/a.txt"), FakeFile(f"{ROOT}/Docs/b.txt")
        for f in (a, b):
            h.files.file_info(f)
        h.requests.clear()
        h.threads.clear()
        h.files.act("free", [f"{ROOT}/Docs/a.txt", f"{ROOT}/Docs/b.txt", f"{ROOT}/Docs/.git"])
        self.assertEqual(a.invalidated, 1)
        h.files.file_info(a)
        self.assertEqual(a.emblems, ["emblem-synchronizing"])
        h.release()
        self.assertEqual(
            h.requests,
            [
                ("POST", "/availability", {"path": "Docs/a.txt", "action": "free"}),
                ("POST", "/availability", {"path": "Docs/b.txt", "action": "free"}),
            ],
        )
        self.assertTrue(all(t is not threading.main_thread() for t in h.threads))
        self.assertEqual(a.invalidated, 2)
        self.assertNotIn(f"{ROOT}/Docs/a.txt", h.files.busy)
        self.assertEqual(h.notes, [])

    def test_a_refused_hide_says_why(self):
        h = self.h
        reason = "Can't hide Docs: Docs/app/.git exists only on this computer"
        h.answers["/availability"] = lambda body: {"state": "pinned", "kept": [], "refused": reason}
        h.files.act("hide", [f"{ROOT}/Docs/a.txt"])
        h.release()
        self.assertEqual(h.notes, [("Can't hide a.txt", reason)])

    def test_a_refusal_names_the_action_that_was_refused(self):
        h = self.h
        cases = [
            ("pin", "Can't keep a.txt"),
            ("free", "Can't free up space for a.txt"),
            ("hide", "Can't hide a.txt"),
        ]
        for action, title in cases:
            h.notes.clear()
            h.answers["/availability"] = lambda body: {"state": "pinned", "kept": [], "refused": "because"}
            h.files.act(action, [f"{ROOT}/Docs/a.txt"])
            h.release()
            self.assertEqual(h.notes, [(title, "because")], action)

    def test_notify_send_gets_dashdash_before_title_and_body_and_only_the_body_is_markup_escaped(self):
        # The title is plain text, which the desktop escapes itself: escaped here, Tom &amp; Jerry would show (#606)
        with mock.patch.object(ext, "_spawn_detached") as spawn:
            ext._notify("Can't keep Tom & Jerry <b>", "-h & --version")
        argv = spawn.call_args.args[0]
        self.assertEqual(argv[0], "notify-send")
        self.assertEqual(argv[-3:], ["--", "Can't keep Tom & Jerry <b>", "-h &amp; --version"])
        self.assertEqual(argv.index("--"), len(argv) - 3)
        self.assertEqual(ext.markup_escape("a<b>&c"), "a&lt;b&gt;&amp;c")

    def test_kept_items_are_added_up(self):
        h = self.h
        h.answers["/availability"] = lambda body: {"state": "downloaded", "kept": ["x", "y"] if body["path"].endswith("a.txt") else ["z"], "refused": None}
        h.files.act("free", [f"{ROOT}/Docs/a.txt", f"{ROOT}/Docs/b.txt"])
        h.release()
        self.assertEqual(h.notes, [("Kept 3 item(s) on this computer", "They aren't in Proton Drive yet.")])

    def test_a_daemon_not_running_is_said_once(self):
        h = self.h
        h.answers["/availability"] = ext.ControlError("Can't reach the Proton Drive background service ([Errno 2])")
        h.files.act("pin", [f"{ROOT}/Docs/a.txt", f"{ROOT}/Docs/b.txt", f"{ROOT}/Docs/c.txt"])
        h.release()
        self.assertEqual(len([r for r in h.requests if r[0] == "POST"]), 1)
        self.assertEqual(h.notes, [(ext.NOT_RUNNING, "Start Proton Drive, then try again.")])

    def test_failures_name_the_items(self):
        h = self.h
        h.answers["/availability"] = ext.ControlError("Not in Proton Drive: x")
        h.files.act("pin", [f"{ROOT}/Docs/{n}" for n in ("a.txt", "b.txt", "c.txt", "d.txt", "e.txt")])
        h.release()
        self.assertEqual(h.notes, [("Proton Drive couldn't change a.txt, b.txt, c.txt and 2 more", "Not in Proton Drive: x")])

    def test_non_utf8_paths_are_refused_for_pin_free_and_hide(self):
        # #227: the daemon can't sync or match a non-UTF-8 filename, so keep/free/hide refuse it cleanly without
        # sending a broken JSON request.
        bad = f"{ROOT}/Docs/caf\udce9.txt"
        why = "Proton Drive can't change an item whose path isn't valid UTF-8"
        for action in ("pin", "free", "hide"):
            self.h.requests.clear()
            self.h.notes.clear()
            self.h.files.act(action, [bad])
            self.h.release()
            self.assertEqual(self.h.requests, [], action)
            self.assertNotIn(bad, self.h.files.busy, action)
            self.assertEqual(self.h.notes, [("Proton Drive couldn't change caf\ufffd.txt", why)], action)

        # Mixed selection: valid item still runs, non-UTF-8 item is refused and reported
        self.h.requests.clear()
        self.h.notes.clear()
        self.h.answers["/availability"] = lambda body: {"state": "pinned", "kept": [], "refused": None}
        self.h.files.act("pin", [f"{ROOT}/Docs/a.txt", bad])
        self.h.release()
        self.assertEqual(self.h.requests, [("POST", "/availability", {"path": "Docs/a.txt", "action": "pin"})])
        self.assertEqual(self.h.notes, [("Proton Drive couldn't change caf\ufffd.txt", why)])

        # A valid filename inside a non-UTF-8 ancestor folder is refused too
        nested = f"{ROOT}/caf\udce9/a.txt"
        self.h.requests.clear()
        self.h.notes.clear()
        self.h.files.act("pin", [nested])
        self.h.release()
        self.assertEqual(self.h.requests, [])
        self.assertEqual(self.h.notes, [("Proton Drive couldn't change a.txt", why)])

        # A file inside a non-UTF-8 folder must not crash file_info / urllib.parse.quote
        self.h.requests.clear()
        self.h.files.file_info(FakeFile(nested))
        self.h.release()
        self.assertEqual(self.h.requests, [])


class FileMenuTest(unittest.TestCase):
    """#214: the right-click menu holds only actions on what was clicked, with no "Proton Drive:" prefix; syncing and
    the app are in the tray."""

    def setUp(self):
        self.h = Harness({states_query(ROOT + "/Docs"): DOCS_STATES})
        for name in DOCS_STATES["children"]:
            self.h.files.file_info(FakeFile(f"{ROOT}/Docs/{name}"))
        self.h.release()
        self.menu = types.SimpleNamespace(files=self.h.files)
        ext.Nautilus.MenuItem.reset_mock()

    def labels(self):
        return [c.kwargs["label"] for c in ext.Nautilus.MenuItem.call_args_list]

    def test_the_items_menu_offers_only_actions_on_the_selection(self):
        ext.ProtonDriveNautilusExtension.get_file_items(self.menu, [FakeFile(f"{ROOT}/Docs/b.txt")])
        self.assertEqual(self.labels(), ["Always keep on this device", "Free up space", "Hide from this computer", "Share…", "Copy Link", "Version history…"])
        for label in self.labels():
            self.assertFalse(label.startswith("Proton Drive"), label)

    def test_copy_link_is_in_the_menu_for_one_item_only_and_copies_it(self):
        ext.ProtonDriveNautilusExtension.get_file_items(self.menu, [FakeFile(f"{ROOT}/Docs/a.txt"), FakeFile(f"{ROOT}/Docs/b.txt")])
        self.assertNotIn("Copy Link", self.labels())
        ext.Nautilus.MenuItem.reset_mock()
        ext.ProtonDriveNautilusExtension.get_file_items(self.menu, [FakeFile(f"{ROOT}/Docs/a.txt")])
        self.assertEqual(self.labels()[-2], "Copy Link")
        item = ext.Nautilus.MenuItem.return_value
        activate = [c for c in item.connect.call_args_list if c.args[0] == "activate"][-2].args[1]
        self.h.answers[("POST", "/share/link")] = {"url": "https://drive.proton.me/urls/X", "created": False}
        activate(item)
        self.h.release()
        self.assertEqual(self.h.copied, ["https://drive.proton.me/urls/X"])

    def test_share_opens_the_app_on_the_item(self):
        path = f"{ROOT}/Docs/a.txt"
        ext.ProtonDriveNautilusExtension.get_file_items(self.menu, [FakeFile(path)])
        self.assertEqual(self.labels()[-3], "Share…")
        item = ext.Nautilus.MenuItem.return_value
        activates = [c.args[1] for c in item.connect.call_args_list if c.args[0] == "activate"]
        with mock.patch.object(ext, "_spawn_detached") as spawn:
            activates[-3](item)
        argv = spawn.call_args.args[0]
        self.assertTrue(argv[0].endswith("protondrive-gui"), argv)
        self.assertEqual(argv[1:], ["--share", path])

    def test_share_tries_the_next_place_when_the_app_is_not_in_the_first(self):
        tried = []

        def spawn(argv):
            tried.append(argv[0])
            if len(tried) < 3:
                raise OSError("nope")

        with mock.patch.object(ext, "_spawn_detached", spawn):
            self.h.files.share("/x/y")
        self.assertEqual(len(tried), 3)
        self.assertEqual(tried[1:], ["/usr/bin/protondrive-gui", "protondrive-gui"])
        self.assertEqual(self.h.notes, [])

    def test_share_notifies_when_every_launch_location_fails(self):
        # All missing -> "isn't installed"
        for missing_err in (FileNotFoundError(2, "No such file"), NotADirectoryError(20, "Not a directory")):
            tried = []
            self.h.notes.clear()

            def spawn_missing(argv, err=missing_err):
                tried.append(argv[0])
                raise err

            with mock.patch.object(ext, "_spawn_detached", spawn_missing):
                self.h.files.share("/x/y")
            self.assertEqual(len(tried), 3)
            self.assertEqual(self.h.notes, [("Couldn't open Share", "The Proton Drive app isn't installed.")])

        # Installed at one location but couldn't start (e.g. not executable or bad exec format) -> "didn't start" (#226)
        for errors in (
            [PermissionError(13, "Permission denied"), FileNotFoundError(2, "No such file"), FileNotFoundError(2, "No such file")],
            [FileNotFoundError(2, "No such file"), OSError(8, "Exec format error"), FileNotFoundError(2, "No such file")],
        ):
            tried = []
            self.h.notes.clear()
            remaining = iter(errors)

            def spawn_fail(argv):
                tried.append(argv[0])
                raise next(remaining)

            with mock.patch.object(ext, "_spawn_detached", spawn_fail):
                self.h.files.share("/x/y")
            self.assertEqual(len(tried), 3)
            self.assertEqual(self.h.notes, [("Couldn't open Share", "protondrive-gui didn't start.")])

    def test_share_refuses_a_path_the_app_cant_be_given_and_says_why(self):
        # GIO hands over a name that isn't UTF-8 with each byte it can't read as a lone surrogate; a line break can't
        # travel in the app's one-line request. Neither starts the app, and Files says why.
        cases = [
            (f"{ROOT}/Docs/caf\udce9.txt", "Proton Drive can't share an item whose path isn't valid UTF-8"),
            (f"{ROOT}/Docs/two\nlines.txt", "Proton Drive can't share an item whose path has a line break in it"),
        ]
        for path, why in cases:
            self.h.notes.clear()
            with mock.patch.object(ext, "_spawn_detached") as spawn:
                self.h.files.share(path)
            spawn.assert_not_called()
            self.assertEqual(self.h.notes, [("Couldn't open Share", why)], repr(path))

    def test_a_file_the_drive_keeps_for_itself_gets_nothing(self):
        items = ext.ProtonDriveNautilusExtension.get_file_items(self.menu, [FakeFile(f"{ROOT}/Docs/.git")])
        self.assertEqual(items, [])

    def test_the_empty_space_menu_offers_nothing_of_ours(self):
        folder = FakeFile(f"{ROOT}/Docs")
        self.assertEqual(ext.ProtonDriveNautilusExtension.get_background_items(self.menu, folder), [])

    def test_nothing_says_sync_now_or_status_and_settings(self):
        with open(os.path.join(HERE, "proton_drive_nautilus.py")) as f:
            source = f.read()
        for gone in ("Sync Now", "Status & Settings", "Proton Drive: "):
            self.assertNotIn(gone, source.split("class ProtonDriveNautilusExtension(")[1], gone)


class CopyLinkTest(unittest.TestCase):
    """#216: Copy Link puts the share link of exactly one item on the clipboard."""

    URL = "https://drive.proton.me/urls/X"

    def setUp(self):
        self.h = Harness({("POST", "/share/link"): {"url": self.URL, "created": True}})

    def test_it_copies_the_url_and_says_so(self):
        self.h.files.copy_link(f"{ROOT}/Docs/report.pdf")
        self.assertEqual(self.h.requests, [])  # nothing on the main thread
        self.h.release()
        self.assertEqual(self.h.requests, [("POST", "/share/link", {"path": "Docs/report.pdf"})])
        self.assertNotEqual(self.h.threads[0], threading.main_thread())
        self.assertEqual(self.h.copied, [self.URL])
        self.assertEqual(self.h.notes, [("Link copied", "Anyone with the link can view report.pdf")])

    def test_an_existing_link_is_copied_without_the_warning(self):
        self.h.answers[("POST", "/share/link")] = {"url": self.URL, "created": False}
        self.h.files.copy_link(f"{ROOT}/Docs/report.pdf")
        self.h.release()
        self.assertEqual(self.h.copied, [self.URL])
        self.assertEqual(self.h.notes, [("Link copied", "report.pdf")])

    def test_a_failure_is_reported_and_nothing_is_copied(self):
        self.h.answers[("POST", "/share/link")] = ext.ControlError("Not uploaded yet: report.pdf")
        self.h.files.copy_link(f"{ROOT}/Docs/report.pdf")
        self.h.release()
        self.assertEqual(self.h.copied, [])
        self.assertEqual(self.h.notes, [("Couldn't copy the link", "Not uploaded yet: report.pdf")])

    def test_no_clipboard_is_a_notification_not_a_crash(self):
        def broken(text):
            raise RuntimeError("no display")

        self.h.files.copy = broken
        self.h.files.copy_link(f"{ROOT}/Docs/report.pdf")
        self.h.release()
        self.assertEqual(self.h.notes, [("Couldn't copy the link", "No clipboard is available")])

    def test_it_is_offered_for_exactly_one_item_in_the_drive(self):
        f = self.h.files
        self.assertEqual(f.share_items_for([f"{ROOT}/Docs/a.txt"]), ["share", "copy-link"])
        self.assertEqual(f.share_items_for([f"{ROOT}/Docs/a.txt", f"{ROOT}/Docs/b.txt"]), [])
        self.assertEqual(f.share_items_for([f"{ROOT}/Docs/.xdg-volume-info"]), [])
        self.assertEqual(f.share_items_for([ROOT]), [])
        self.assertEqual(f.share_items_for(["/tmp/elsewhere.txt"]), [])
        self.assertEqual(f.share_items_for([None]), [])

    def test_non_utf8_path_is_refused_without_contacting_daemon(self):
        # #227: GIO hands non-UTF-8 bytes as lone surrogates; Copy Link refuses instead of sending an unmatchable path.
        for bad in (f"{ROOT}/Docs/caf\udce9.txt", f"{ROOT}/caf\udce9/report.pdf"):
            self.h.requests.clear()
            self.h.copied.clear()
            self.h.notes.clear()
            self.h.files.copy_link(bad)
            self.h.release()
            self.assertEqual(self.h.requests, [], repr(bad))
            self.assertEqual(self.h.copied, [], repr(bad))
            self.assertEqual(
                self.h.notes,
                [("Couldn't copy the link", "Proton Drive can't share an item whose path isn't valid UTF-8")],
                repr(bad),
            )


class NotificationIconTest(unittest.TestCase):
    # #413: the app's own ID
    def test_the_notification_carries_the_apps_icon(self):
        with mock.patch.object(ext, "_spawn_detached") as spawn:
            ext._notify("t", "b")
        self.assertIn("--icon=io.github.kosidhar.ProtonDrive", spawn.call_args.args[0])


class OtherFileManagersTest(unittest.TestCase):
    """#212: Nemo and Dolphin, which have no file actions yet, keep their app item, named for what it opens."""

    def test_their_app_item_says_status_and_settings(self):
        linux = os.path.join(HERE, "..")
        with open(os.path.join(linux, "nemo", "proton_drive_nemo.py")) as f:
            nemo = f.read()
        self.assertIn('label="Proton Drive: Status & Settings…"', nemo)
        self.assertIn('"--tab", "home"', nemo)
        with open(os.path.join(linux, "dolphin", "protondrive.desktop")) as f:
            dolphin = f.read()
        # Dolphin groups the actions under a "Proton Drive" submenu, so the item needs no prefix there
        self.assertIn("Name=Status & Settings…\nIcon=io.github.kosidhar.ProtonDrive\nExec=protondrive-gui --tab home", dolphin)
        self.assertNotIn("Name=Open Proton Drive", dolphin)


class LetGoTest(unittest.TestCase):
    """Files' items reach the extension through Python objects PyGObject lets go of after each call: the item is still
    refreshed later, because Files still has it (#232)."""

    def setUp(self):
        self.h = Harness({states_query(ROOT + "/Docs"): DOCS_STATES})
        self.a = FakeFile(f"{ROOT}/Docs/a.txt")
        self.h.files.file_info(Wrapper(self.a))
        self.h.release()
        gc.collect()
        self.assertEqual(self.a.emblems, ["emblem-protondrive-pinned"])
        self.a.invalidated = 0

    def test_an_action_shows_the_item_syncing_then_as_it_is_now(self):
        h = self.h
        h.answers["/availability"] = lambda body: {"state": "pinned", "kept": [], "refused": None}
        h.files.act("pin", [self.a.path])
        self.assertEqual(self.a.invalidated, 1)
        h.release()
        self.assertEqual(self.a.invalidated, 2)

    def test_a_change_refreshes_it(self):
        self.h.files.on_event({"type": "changed", "paths": [self.a.path], "subtrees": []})
        self.assertEqual(self.a.invalidated, 1)

    def test_a_change_to_a_folder_above_refreshes_it(self):
        self.h.files.on_event({"type": "changed", "paths": [], "subtrees": [f"{ROOT}/Docs"]})
        self.assertEqual(self.a.invalidated, 1)

    def test_the_daemon_starting_again_refreshes_it(self):
        self.h.files.on_event({"type": "hello", "syncDir": ROOT, "mode": "virtual"})
        self.assertEqual(self.a.invalidated, 1)

    def test_the_drives_folder_known_late_refreshes_it(self):
        h = Harness(root=None)
        b = FakeFile(f"{ROOT}/Docs/b.txt")
        h.files.file_info(Wrapper(b))
        gc.collect()
        h.files.set_root(ROOT)
        self.assertEqual(b.invalidated, 1)

    def test_an_item_files_let_go_of_is_left_alone(self):
        del HELD[self.a.path]
        self.h.files.on_event({"type": "changed", "paths": [self.a.path], "subtrees": [f"{ROOT}/Docs"]})
        self.assertEqual(self.a.invalidated, 0)


class ChangeTest(unittest.TestCase):
    def setUp(self):
        self.h = Harness(
            {
                states_query(ROOT): {"self": None, "children": {"Docs": {"availability": "pinned", "transfer": None}, "Music": {"availability": "online-only", "transfer": None}}},
                states_query(ROOT + "/Docs"): DOCS_STATES,
                states_query(ROOT + "/Music"): {"self": None, "children": {"s.mp3": {"availability": "online-only", "transfer": None}}},
            }
        )
        self.docs = FakeFile(f"{ROOT}/Docs")
        self.music = FakeFile(f"{ROOT}/Music")
        self.a = FakeFile(f"{ROOT}/Docs/a.txt")
        self.b = FakeFile(f"{ROOT}/Docs/b.txt")
        self.song = FakeFile(f"{ROOT}/Music/s.mp3")
        for f in (self.docs, self.music, self.a, self.b, self.song):
            self.h.files.file_info(f)
        self.h.release()
        self.h.files.on_event({"type": "hello", "syncDir": ROOT, "mode": "virtual"})
        for f in (self.docs, self.music, self.a, self.b, self.song):
            f.invalidated = 0
            self.h.files.file_info(f)
        self.h.release()

    def test_a_change_invalidates_the_file_and_its_folders_and_drops_their_states(self):
        h = self.h
        h.files.on_event({"type": "changed", "paths": [ROOT, f"{ROOT}/Docs", f"{ROOT}/Docs/a.txt"], "subtrees": []})
        self.assertEqual((self.a.invalidated, self.docs.invalidated, self.b.invalidated, self.song.invalidated), (1, 1, 0, 0))
        self.assertIsNone(h.files.cache.get(f"{ROOT}/Docs", h.now))
        self.assertIsNone(h.files.cache.get(ROOT, h.now))
        self.assertIsNotNone(h.files.cache.get(f"{ROOT}/Music", h.now))

    def test_a_subtree_invalidates_everything_below_it_and_nothing_else(self):
        h = self.h
        h.files.on_event({"type": "changed", "paths": [ROOT, f"{ROOT}/Docs"], "subtrees": [f"{ROOT}/Docs"]})
        self.assertEqual((self.a.invalidated, self.b.invalidated, self.docs.invalidated), (1, 1, 1))
        self.assertEqual((self.music.invalidated, self.song.invalidated), (0, 0))

    def test_a_reset_to_another_root_clears_every_emblem(self):
        h = self.h
        h.files.on_event({"type": "reset", "syncDir": "/home/u/Elsewhere", "mode": "plain"})
        self.assertEqual(h.files.root, "/home/u/Elsewhere")
        for f in (self.docs, self.music, self.a, self.b, self.song):
            self.assertEqual(f.invalidated, 1)
            h.files.file_info(f)  # outside the new root: no emblem
            self.assertEqual(h.runs, [])
            self.assertEqual(f.emblems, [])
        self.assertEqual(h.files.cache.entries, {})

    def test_a_path_files_let_go_of_is_forgotten(self):
        tracker = ext.FileTracker(HELD.get)
        f = FakeFile("/x")
        tracker.track("/x")
        self.assertIs(tracker.get("/x"), f)
        del HELD["/x"]
        self.assertIsNone(tracker.get("/x"))
        self.assertEqual(tracker.paths, {})
        self.assertEqual(f.invalidated, 0)


def chunked(*lines):
    body = b""
    for line in lines:
        data = (json.dumps(line) + "\n").encode()
        body += f"{len(data):x}\r\n".encode() + data + b"\r\n"
    return body


class StreamTest(unittest.TestCase):
    def serve(self, payload):
        """A socket whose other end answers with payload, in small pieces, then closes."""
        ours, theirs = socket.socketpair()
        self.addCleanup(ours.close)

        def answer():
            theirs.recv(65536)
            for i in range(0, len(payload), 5):
                theirs.sendall(payload[i : i + 5])
            theirs.close()

        threading.Thread(target=answer, daemon=True).start()
        return ours

    def test_reads_a_chunked_stream_line_by_line(self):
        head = b"HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nTransfer-Encoding: chunked\r\n\r\n"
        events = [{"type": "hello", "syncDir": ROOT, "mode": "virtual"}, {"type": "changed", "paths": [ROOT + "/é"], "subtrees": []}]
        sock = self.serve(head + chunked(*events) + b"0\r\n\r\n")
        seen = []
        with self.assertRaises(ext.StreamEnded):
            ext.read_event_stream(sock, seen.append)
        self.assertEqual(seen, events)

    def test_a_refusal_ends_it_at_once(self):
        sock = self.serve(b'HTTP/1.1 503 Service Unavailable\r\nContent-Length: 2\r\n\r\n{}')
        seen = []
        with self.assertRaises(ext.StreamEnded):
            ext.read_event_stream(sock, seen.append)
        self.assertEqual(seen, [])

    def test_follow_reconnects_with_growing_waits_and_says_when_it_is_down(self):
        head = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n"
        attempts = []
        sleeps = []
        downs = []
        seen = []

        def connect():
            attempts.append(1)
            if len(attempts) in (2, 3):
                raise OSError("refused")
            return self.serve(head + chunked({"type": "hello", "syncDir": ROOT, "mode": "virtual"}) + b"0\r\n\r\n")

        ext.follow_events(seen.append, lambda: downs.append(1), connect=connect, sleep=sleeps.append, stop=lambda: len(attempts) >= 4)
        self.assertEqual(len(seen), 2)
        self.assertEqual(len(downs), 4)
        # A stream that gave events starts the waits over at 1 s; failures in a row make them grow
        self.assertEqual(sleeps, [1, 2, 4])


class AppImageTest(unittest.TestCase):
    """The AppImage's runs record where it is (#554): the extension finds it there, and does nothing once it is gone."""

    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.data = os.path.join(self.dir, "data")
        os.makedirs(os.path.join(self.data, "proton-drive-linux"))
        self.record = os.path.join(self.data, "proton-drive-linux", "appimage")
        env = mock.patch.dict(os.environ, {"XDG_DATA_HOME": self.data})
        env.start()
        self.addCleanup(env.stop)
        self.reset_cache()
        self.addCleanup(self.reset_cache)
        self.image = os.path.join(self.dir, "My Apps", 'proton "q".AppImage')
        os.makedirs(os.path.dirname(self.image))
        with open(self.image, "w") as f:
            f.write("x")
        os.chmod(self.image, 0o755)

    @staticmethod
    def reset_cache():
        ext._gone_cache = (float("-inf"), False)

    def test_the_record_is_in_the_folder_the_app_uses(self):
        # The old folder until the service has renamed it, then a link to the new one (#809)
        old = os.path.join(self.data, "proton-drive-ubuntu")
        self.assertEqual(ext._appimage_record(), self.record)
        os.symlink("proton-drive-linux", old)
        self.assertEqual(ext._appimage_record(), self.record)
        os.unlink(old)
        os.makedirs(old)
        self.assertEqual(ext._appimage_record(), os.path.join(old, "appimage"))
        # The records are at the new name: it has been renamed, and this is something else
        open(os.path.join(self.data, "proton-drive-linux", "ubuntu-sync-state.sqlite"), "w").close()
        self.assertEqual(ext._appimage_record(), self.record)

    def test_the_answer_is_kept_for_a_few_seconds_then_asked_again(self):
        self.installed(False)
        self.record_it(os.path.join(self.dir, "deleted.AppImage"))
        self.assertTrue(ext.appimage_gone(now=lambda: 100.0))
        os.unlink(self.record)
        self.assertTrue(ext.appimage_gone(now=lambda: 103.0))  # kept: no file system look
        self.assertFalse(ext.appimage_gone(now=lambda: 106.0))  # asked again

    def record_it(self, path=None):
        with open(self.record, "w") as f:
            f.write((path or self.image) + "\n" + self.data + "/something/we/wrote\n")

    def installed(self, yes):
        patcher = mock.patch.object(ext, "_installed_elsewhere", return_value=yes)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_without_a_record_nothing_is_found_and_nothing_is_gone(self):
        self.installed(False)
        self.assertIsNone(ext.recorded_appimage())
        self.assertFalse(ext.appimage_gone())
        self.assertEqual(ext.launch_candidates("protondrive-gui")[-1], ["protondrive-gui"])

    def test_the_recorded_appimage_is_found_and_tried_after_the_package_places(self):
        self.record_it()
        self.assertEqual(ext.recorded_appimage(), self.image)
        self.assertFalse(ext.appimage_gone())
        self.assertEqual(ext.launch_candidates("protondrive-gui")[-1], [self.image])
        self.assertEqual(len(ext.launch_candidates("protondrive-gui")), 4)

    def test_a_record_of_a_missing_or_unrunnable_file_is_ignored(self):
        self.installed(False)
        self.record_it(os.path.join(self.dir, "deleted.AppImage"))
        self.assertIsNone(ext.recorded_appimage())
        self.assertEqual(len(ext.launch_candidates("protondrive-gui")), 3)
        self.assertTrue(ext.appimage_gone())
        self.record_it()
        os.chmod(self.image, 0o644)
        self.assertIsNone(ext.recorded_appimage())
        self.record_it("relative.AppImage")
        self.assertIsNone(ext.recorded_appimage())

    def test_a_package_install_keeps_the_extension_working_when_the_appimage_is_gone(self):
        self.record_it(os.path.join(self.dir, "deleted.AppImage"))
        self.installed(True)
        self.assertFalse(ext.appimage_gone())

    def test_share_launches_the_appimage_when_no_package_is_installed(self):
        self.record_it()
        tried = []

        def spawn(argv):
            tried.append(argv)
            if argv[0] != self.image:
                raise FileNotFoundError(2, "No such file")

        h = Harness()
        with mock.patch.object(ext, "_spawn_detached", spawn):
            h.files.share("/x/y z")
        self.assertEqual(tried[-1], [self.image, "--share", "/x/y z"])
        self.assertEqual(h.notes, [])

    def test_with_the_appimage_gone_there_is_no_menu_and_no_emblem(self):
        self.installed(False)
        self.record_it(os.path.join(self.dir, "deleted.AppImage"))
        h = Harness({}, root=ROOT)
        menu = types.SimpleNamespace(files=h.files)
        f = FakeFile(f"{ROOT}/Docs/a.txt")
        self.assertEqual(ext.ProtonDriveNautilusExtension.get_file_items(menu, [f]), [])
        before = list(h.requests)
        ext.ProtonDriveNautilusExtension.update_file_info_full(menu, None, None, None, f)
        self.assertEqual(f.emblems, [])
        self.assertEqual(h.requests, before)

    def test_with_the_appimage_gone_the_extension_does_not_even_start(self):
        self.installed(False)
        self.record_it(os.path.join(self.dir, "deleted.AppImage"))
        with mock.patch.object(ext, "threading") as threading_, mock.patch.object(ext, "GilPump"):
            provider = ext.ProtonDriveNautilusExtension()
        self.assertIsNone(provider.files)
        threading_.Thread.assert_not_called()


class BackedUpFolders(unittest.TestCase):
    """#718: items in backed-up folders (#514) get the drive's emblems, and none of its actions: they always stay here."""

    DOCS = "/home/u/Documents"

    def setUp(self):
        HELD.clear()
        query = states_query(self.DOCS)
        self.h = Harness({query: {"self": None, "children": {"a.txt": {"availability": "pinned", "transfer": "syncing"}}}})

    def shown(self, path):
        file = FakeFile(path)
        self.h.files.file_info(file)
        self.h.release()
        return file.emblems

    def test_items_get_emblems_once_the_folder_is_known(self):
        self.assertEqual(self.shown(f"{self.DOCS}/a.txt"), [])
        self.assertEqual(self.h.requests, [])
        self.h.files.on_event({"type": "hello", "syncDir": ROOT, "mode": "virtual", "backups": [self.DOCS]})
        self.assertEqual(self.shown(f"{self.DOCS}/a.txt"), [ext.SYNCING_EMBLEM])
        self.assertEqual(self.shown(self.DOCS), [])  # as for the drive itself
        self.assertEqual(self.shown("/home/u/Documents-old/a.txt"), [])

    def test_the_answer_about_the_root_names_them_too(self):
        h = self.h = Harness({**self.h.answers, "/fm/root": {"syncDir": ROOT, "mode": "plain", "mounted": False, "backups": [self.DOCS]}}, root=None)
        h.files.ask_root()
        h.release()
        self.assertEqual(self.shown(f"{self.DOCS}/a.txt"), [ext.SYNCING_EMBLEM])

    def test_a_folder_no_longer_backed_up_loses_its_emblems(self):
        self.h.files.on_event({"type": "hello", "syncDir": ROOT, "mode": "virtual", "backups": [self.DOCS]})
        file = FakeFile(f"{self.DOCS}/a.txt")
        self.h.files.file_info(file)
        self.h.release()
        self.assertEqual(file.emblems, [ext.SYNCING_EMBLEM])
        self.h.files.on_event({"type": "reset", "syncDir": ROOT, "mode": "virtual", "backups": []})
        self.assertEqual(file.invalidated, 1)
        self.assertEqual(self.shown(f"{self.DOCS}/a.txt"), [])

    def test_a_folder_open_as_it_is_added_gets_its_emblems(self):
        file, other = FakeFile(f"{self.DOCS}/a.txt"), FakeFile("/home/u/Music/a.ogg")
        for each in (file, other):
            self.h.files.file_info(each)
        self.h.files.on_event({"type": "reset", "syncDir": ROOT, "mode": "virtual", "backups": [self.DOCS]})
        self.assertEqual((file.invalidated, other.invalidated), (1, 0))  # Asked about again, now that it is known
        for i in range(ext.ELSEWHERE_LIMIT + 5):
            self.h.files.file_info(FakeFile(f"/home/u/Pictures/{i}.jpg"))
        self.assertEqual(len(self.h.files.elsewhere.paths), ext.ELSEWHERE_LIMIT)

    def test_a_daemon_that_says_nothing_of_them_or_nonsense(self):
        for backups in (None, "x", [1, None]):
            self.h.files.on_event({"type": "hello", "syncDir": ROOT, "mode": "virtual", "backups": backups})
            self.assertEqual(self.shown(f"{self.DOCS}/a.txt"), [])

    def test_the_menu_offers_nothing_there(self):
        self.h.files.on_event({"type": "hello", "syncDir": ROOT, "mode": "virtual", "backups": [self.DOCS]})
        self.assertEqual(self.h.files.selection([f"{self.DOCS}/a.txt"]), "outside")
        self.assertEqual(self.h.files.selection([f"{ROOT}/b.txt", f"{self.DOCS}/a.txt"]), "outside")


class MenuItem:
    def __init__(self, name, label, tip):
        self.label = label
        self.handlers = {}

    def connect(self, signal, handler):
        self.handlers[signal] = handler


class VersionHistory(unittest.TestCase):
    """#735: Version history… for one file, in the drive or a backed-up folder, opens the app's window on it."""

    DOCS = "/home/u/Documents"
    LABEL = "Version history…"

    def setUp(self):
        HELD.clear()
        states = lambda **children: {"self": None, "children": children}  # noqa: E731
        self.h = Harness({
            states_query(f"{ROOT}/Docs"): states(**{"a.txt": {"availability": "online"}, "left-out": None, "theirs.txt": {"availability": "online", "readOnly": True}}),
            states_query(self.DOCS): states(**{"b.txt": {"availability": "pinned"}}),
        })
        self.h.files.on_event({"type": "hello", "syncDir": ROOT, "mode": "virtual", "backups": [self.DOCS]})
        for path in (f"{ROOT}/Docs/a.txt", f"{self.DOCS}/b.txt"):
            self.h.files.file_info(FakeFile(path))
        self.h.release()
        self.menu = types.SimpleNamespace(files=self.h.files)
        patched = mock.patch.object(ext.Nautilus, "MenuItem", MenuItem)
        patched.start()
        self.addCleanup(patched.stop)

    def items(self, *paths, **kind):
        return ext.ProtonDriveNautilusExtension.get_file_items(self.menu, [FakeFile(path, **kind) for path in paths])

    def offered(self, *paths, **kind):
        return self.LABEL in [item.label for item in self.items(*paths, **kind)]

    def test_it_is_offered_for_exactly_one_file(self):
        self.assertTrue(self.offered(f"{ROOT}/Docs/a.txt"))
        self.assertTrue(self.offered(f"{ROOT}/Elsewhere/not-asked-about.txt"))
        self.assertFalse(self.offered(f"{ROOT}/Docs/a.txt", f"{ROOT}/Docs/b.txt"))
        self.assertFalse(self.offered(f"{ROOT}/Docs/Sub", folder=True))
        self.assertFalse(self.offered(ROOT, folder=True) or self.offered(ROOT))
        for path in (f"{ROOT}/Docs/left-out", f"{ROOT}/Docs/theirs.txt", f"{ROOT}/Docs/.xdg-volume-info", "/tmp/a.txt", f"{self.DOCS}-old/b.txt"):
            self.assertFalse(self.offered(path), path)
        self.assertFalse(self.offered(f"{ROOT}/Docs/a.txt", scheme="smb"))

    def test_in_a_backed_up_folder_it_is_the_only_action(self):
        self.assertEqual([item.label for item in self.items(f"{self.DOCS}/b.txt")], [self.LABEL])
        self.assertEqual(self.items(f"{self.DOCS}/Sub", folder=True), [])
        self.assertEqual(self.items(self.DOCS, folder=True), [])
        self.assertEqual(self.items(f"{self.DOCS}/b.txt", f"{ROOT}/Docs/a.txt"), [])

    def test_it_opens_the_app_on_the_file(self):
        for path in (f"{ROOT}/Docs/a.txt", f"{self.DOCS}/b.txt"):
            item = next(item for item in self.items(path) if item.label == self.LABEL)
            with mock.patch.object(ext, "_spawn_detached") as spawn:
                item.handlers["activate"](item)
            ((command,), _), = spawn.call_args_list
            self.assertTrue(command[0].endswith("protondrive-gui"), command)
            self.assertEqual(command[-2:], ["--versions", path])

    def test_an_app_that_isnt_there_is_said(self):
        with mock.patch.object(ext, "_spawn_detached", mock.Mock(side_effect=FileNotFoundError)):
            self.h.files.versions(f"{ROOT}/Docs/a.txt")
        self.assertEqual(self.h.notes, [("Couldn't open Version history", "The Proton Drive app isn't installed.")])


if __name__ == "__main__":
    unittest.main()
