#!/usr/bin/env python3
"""Tests of the Nemo (Cinnamon) extension's real emblems, sync-folder discovery, menu and change stream.

Run: python3 linux/nemo/test_proton_drive_nemo.py
"""
import importlib.util
import inspect
import json
import os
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
    """Imports a module with stand-ins for GTK and Nemo, so only its plain code runs."""
    gi = types.ModuleType("gi")
    gi.require_version = lambda *_args: None
    repository = types.ModuleType("gi.repository")
    for module in ("GLib", "Gtk", "AyatanaAppIndicator3") + tuple(extra_modules):
        setattr(repository, module, mock.MagicMock())

    class Base:
        def __init__(self, *args, **kwargs):
            pass

    class FakeMenuItem:
        def __init__(self, name="", label="", tip=""):
            self.name = name
            self.label = label
            self.tip = tip
            self.handlers = {}

        def connect(self, sig, cb):
            self.handlers[sig] = cb

    repository.GObject = types.SimpleNamespace(GObject=type("GObject", (Base,), {}))
    repository.Nemo = types.SimpleNamespace(
        InfoProvider=type("InfoProvider", (), {}),
        MenuProvider=type("MenuProvider", (), {}),
        MenuItem=FakeMenuItem,
        FileInfo=types.SimpleNamespace(lookup=lambda _gfile: None),
        OperationResult=types.SimpleNamespace(COMPLETE="complete", IN_PROGRESS="in-progress", FAILED="failed"),
    )
    gi.repository = repository
    with mock.patch.dict(sys.modules, {"gi": gi, "gi.repository": repository}):
        spec = importlib.util.spec_from_file_location(name, file)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    return module


ext = load("proton_drive_nemo_under_test", os.path.join(HERE, "proton_drive_nemo.py"), extra_modules=("Gio",))
ROOT = "/home/u/MovedProtonDrive"

HELD = {}


class FakeFile:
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


class Harness:
    def __init__(self, answers=None, root=ROOT):
        self.answers = answers or {}
        self.requests = []
        self.runs = []
        self.notes = []
        self.copied = []
        self.now = 1000.0
        self.threads = []
        self.scheduled = []
        self.files = ext.ProtonDriveNemoFiles(
            request=self.request,
            run=lambda work, done: self.runs.append((work, done)),
            notify=lambda title, body: self.notes.append((title, body)),
            clock=lambda: self.now,
            later=lambda fn, seconds: self.scheduled.append((fn, seconds)),
            copy=lambda text: self.copied.append(text),
            lookup=HELD.get,
        )
        if root is not None:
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
        "pinned.txt": {"availability": "pinned", "transfer": None},
        "local.txt": {"availability": "downloaded", "transfer": None},
        "cloud.txt": {"availability": "online-only", "transfer": None},
        "uploading.txt": {"availability": "downloaded", "transfer": "syncing"},
        "failed.txt": {"availability": "downloaded", "transfer": "error"},
        "conflict.txt": {"availability": "downloaded", "transfer": "conflict"},
        "Partial": {"availability": "partial", "transfer": None},
        ".git": None,
    },
}


class ClientMatchesTrayTest(unittest.TestCase):
    def test_the_socket_client_is_the_trays(self):
        tray = load("proton_drive_tray_under_test", TRAY)
        for name in (
            "control_socket_path",
            "build_request",
            "parse_response",
            "socket_dir_problem",
            "connect_control_socket",
            "control_request",
        ):
            self.assertEqual(inspect.getsource(getattr(ext, name)), inspect.getsource(getattr(tray, name)), name)


class SharedEmblemRulesTest(unittest.TestCase):
    def test_emblem_for_matches_the_shared_fixture(self):
        """linux/emblem-rules.json is also run by the Dolphin plugin's tests, so the two rules can't drift."""
        with open(os.path.join(HERE, "..", "emblem-rules.json"), encoding="utf-8") as f:
            cases = json.load(f)
        self.assertGreater(len(cases), 20)
        for case in cases:
            self.assertEqual(ext.emblem_for(case["state"]), case["emblem"], case["state"])


class NemoEmblemTest(unittest.TestCase):
    def setUp(self):
        HELD.clear()

    def test_a_reply_that_predates_a_change_to_its_folder_is_not_applied(self):
        """#580: a file invalidated while its folder's states were out joins that request; the reply, from before the
        change, invalidates it again instead of giving it the old state, so it is asked about afresh."""
        h = Harness({states_query(ROOT + "/Docs"): DOCS_STATES})
        f = FakeFile(f"{ROOT}/Docs/pinned.txt")
        h.files.file_info(f)
        h.files.on_event({"type": "changed", "paths": [f"{ROOT}/Docs/pinned.txt"], "subtrees": []})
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
            f = FakeFile(f"{ROOT}/Docs/pinned.txt")
            h.files.file_info(f)
            h.files.on_event(event)
            h.release()
            self.assertEqual([event.get("type"), f.emblems], [event.get("type"), []])

    def test_a_change_in_another_folder_doesnt_hold_back_a_reply(self):
        h = Harness({states_query(ROOT + "/Docs"): DOCS_STATES})
        f = FakeFile(f"{ROOT}/Docs/pinned.txt")
        h.files.file_info(f)
        h.files.on_event({"type": "changed", "paths": [f"{ROOT}/Other/x.txt"], "subtrees": [f"{ROOT}/Other/Sub"]})
        h.release()
        self.assertEqual(f.emblems, ["emblem-protondrive-pinned"])
        self.assertEqual(f.invalidated, 0)

    def test_uploading_conflict_error_and_ignored_never_get_synced_emblem(self):
        h = Harness({states_query(ROOT + "/Docs"): DOCS_STATES})
        files = {name: FakeFile(f"{ROOT}/Docs/{name}") for name in DOCS_STATES["children"]}
        for f in files.values():
            h.files.file_info(f)
            self.assertEqual(f.emblems, [])
        self.assertEqual(len(h.runs), 1)
        h.release()
        self.assertIsNot(h.threads[0], threading.main_thread())

        self.assertEqual(files["pinned.txt"].emblems, ["emblem-protondrive-pinned"])
        self.assertEqual(files["local.txt"].emblems, ["emblem-protondrive-local"])
        self.assertEqual(files["cloud.txt"].emblems, ["emblem-protondrive-cloud"])
        self.assertEqual(files["uploading.txt"].emblems, ["emblem-synchronizing"])
        self.assertEqual(files["failed.txt"].emblems, ["emblem-important"])
        self.assertEqual(files["conflict.txt"].emblems, ["emblem-important"])
        self.assertEqual(files["Partial"].emblems, ["emblem-protondrive-partial"])
        self.assertEqual(files[".git"].emblems, [])
        for name in ("uploading.txt", "failed.txt", "conflict.txt", "cloud.txt", ".git"):
            self.assertNotIn("emblem-synchronized", files[name].emblems)
            self.assertNotIn("emblem-protondrive-local", files[name].emblems)
            self.assertNotIn("emblem-protondrive-pinned", files[name].emblems)

        # Every custom emblem named exists on disk
        icons = os.path.join(HERE, "..", "icons", "emblems")
        for emblem in ext.EMBLEMS.values():
            self.assertTrue(os.path.isfile(os.path.join(icons, emblem + ".svg")), emblem)

    def test_leftover_default_folder_and_paths_outside_configured_sync_dir_get_no_emblem(self):
        h = Harness({states_query(ROOT + "/Docs"): DOCS_STATES}, root=ROOT)
        default_dir = os.path.expanduser("~/ProtonDrive")
        for f in (
            FakeFile(default_dir),
            FakeFile(os.path.join(default_dir, "leftover.txt")),
            FakeFile(ROOT),
            FakeFile(ROOT + "2/other.txt"),
            FakeFile(f"{ROOT}/.xdg-volume-info"),
            FakeFile(f"{ROOT}/.Trash-1000/files/a.txt"),
            FakeFile(f"{ROOT}/Docs/a.txt", scheme="sftp"),
        ):
            h.files.file_info(f)
            self.assertEqual(f.emblems, [], f.path)
        self.assertEqual(h.runs, [])

    def test_when_daemon_is_down_no_file_gets_a_synced_emblem(self):
        h = Harness({"/fm/root": ext.ControlError("Can't reach the Proton Drive background service")}, root=None)
        f = FakeFile(os.path.expanduser("~/ProtonDrive/report.pdf"))
        h.files.file_info(f)
        h.release()
        self.assertEqual(f.emblems, [])
        self.assertEqual(len(h.scheduled), 1)

    def test_files_seen_before_root_arrives_refresh_once_root_is_known(self):
        h = Harness(
            {
                "/fm/root": {"syncDir": ROOT, "mode": "virtual", "mounted": True},
                states_query(ROOT + "/Docs"): DOCS_STATES,
            },
            root=None,
        )
        f = FakeFile(f"{ROOT}/Docs/uploading.txt")
        h.files.file_info(f)
        self.assertEqual(f.emblems, [])
        h.release()
        self.assertEqual(h.files.root, ROOT)
        self.assertEqual(f.invalidated, 1)
        h.files.file_info(f)
        h.release()
        self.assertEqual(f.emblems, ["emblem-synchronizing"])

    def test_change_events_invalidate_changed_paths_and_switch_root_on_reset(self):
        h = Harness({states_query(ROOT + "/Docs"): DOCS_STATES})
        f = FakeFile(f"{ROOT}/Docs/uploading.txt")
        h.files.file_info(f)
        h.release()
        self.assertEqual(f.emblems, ["emblem-synchronizing"])

        h.files.on_event({"type": "changed", "paths": [f"{ROOT}/Docs/uploading.txt"], "subtrees": []})
        self.assertEqual(f.invalidated, 1)

        moved = "/home/u/NewDrive"
        h.files.on_event({"type": "reset", "syncDir": moved})
        self.assertEqual(h.files.root, moved)

    def test_menu_follows_configured_sync_dir_and_keeps_expected_labels(self):
        h = Harness({}, root=ROOT)
        with mock.patch.object(ext, "threading"), mock.patch.object(ext, "GilPump"):
            provider = ext.ProtonDriveNemoExtension()
        provider.files = h.files

        # Outside configured sync dir (even in ~/ProtonDrive) -> no menu
        outside = FakeFile(os.path.expanduser("~/ProtonDrive/leftover.txt"))
        self.assertEqual(provider.get_file_items(None, [outside]), [])

        # Inside configured sync dir -> the item actions (#553), then Sync Now + Status & Settings…
        inside = FakeFile(f"{ROOT}/Docs/local.txt")
        items = provider.get_file_items(None, [inside])
        self.assertEqual(
            [i.label for i in items],
            [
                "Always keep on this device",
                "Free up space",
                "Hide from this computer",
                "Share…",
                "Copy Link",
                "Version history…",
                "Proton Drive: Sync Now",
                "Proton Drive: Status & Settings…",
            ],
        )

        # Also works when Nemo calls get_file_items(files) without window
        self.assertEqual(len(provider.get_file_items([inside])), 8)

        # Clicking Status & Settings… launches protondrive-gui --tab home
        with mock.patch.object(ext, "_spawn_detached") as spawn:
            items[-1].handlers["activate"](items[-1])
            spawn.assert_called_once_with(["protondrive-gui", "--tab", "home"])


class MenuTest(unittest.TestCase):
    """#553: Always keep, Free up space and Hide, as GNOME Files has them."""

    def setUp(self):
        self.h = Harness({states_query(ROOT + "/Docs"): DOCS_STATES})
        for name in DOCS_STATES["children"]:
            self.h.files.file_info(FakeFile(f"{ROOT}/Docs/{name}"))
        self.h.release()

    def actions(self, *names):
        return self.h.files.actions_for([f"{ROOT}/Docs/{n}" for n in names])

    def test_which_actions_a_selection_gets(self):
        self.assertEqual(self.actions("pinned.txt"), ["free", "hide"])
        self.assertEqual(self.actions("pinned.txt", "cloud.txt"), ["pin", "free", "hide"])
        self.assertEqual(self.actions("cloud.txt"), ["pin", "hide"])
        self.assertEqual(self.actions("local.txt"), ["pin", "free", "hide"])
        self.assertEqual(self.actions("Partial"), ["pin", "free", "hide"])
        self.assertEqual(self.actions("unseen.txt"), ["pin", "free", "hide"])
        self.assertEqual(self.actions(".git"), [])  # local only: no actions
        self.assertEqual(self.h.files.share_items_for([f"{ROOT}/Docs/.git"]), [])

    def test_what_kind_of_selection(self):
        self.assertEqual(self.h.files.selection([f"{ROOT}/Docs/pinned.txt"]), "items")
        self.assertEqual(self.h.files.selection([ROOT]), "drive")
        self.assertEqual(self.h.files.selection([f"{ROOT}/Docs/pinned.txt", f"{ROOT}/.Trash-1000"]), "drive")
        self.assertEqual(self.h.files.selection([f"{ROOT}/Docs/pinned.txt", "/home/u/x"]), "outside")
        self.assertEqual(self.h.files.selection([None]), "outside")

    def test_an_action_posts_each_item_in_order_off_the_main_thread_and_shows_them_syncing_meanwhile(self):
        h = self.h
        h.answers["/availability"] = lambda body: {"state": "online-only", "kept": [], "refused": None}
        a, b = FakeFile(f"{ROOT}/Docs/pinned.txt"), FakeFile(f"{ROOT}/Docs/local.txt")
        for f in (a, b):
            h.files.file_info(f)
        h.requests.clear()
        h.threads.clear()
        h.files.act("free", [f"{ROOT}/Docs/pinned.txt", f"{ROOT}/Docs/local.txt", f"{ROOT}/Docs/.git"])
        self.assertEqual(a.invalidated, 1)
        h.files.file_info(a)
        self.assertEqual(a.emblems, ["emblem-synchronizing"])
        h.release()
        self.assertEqual(
            h.requests,
            [
                ("POST", "/availability", {"path": "Docs/pinned.txt", "action": "free"}),
                ("POST", "/availability", {"path": "Docs/local.txt", "action": "free"}),
            ],
        )
        self.assertTrue(all(t is not threading.main_thread() for t in h.threads))
        self.assertNotIn(f"{ROOT}/Docs/pinned.txt", h.files.busy)
        self.assertEqual(h.notes, [])

    def test_a_refused_hide_says_why(self):
        h = self.h
        reason = "Can't hide Docs: Docs/app/.git exists only on this computer"
        h.answers["/availability"] = lambda body: {"state": "pinned", "kept": [], "refused": reason}
        h.files.act("hide", [f"{ROOT}/Docs/pinned.txt"])
        h.release()
        self.assertEqual(h.notes, [("Can't hide pinned.txt", reason)])

    def test_a_refusal_names_the_action_asked_for(self):
        for action in ("pin", "free", "hide"):
            self.h.notes.clear()
            self.h.answers["/availability"] = lambda body: {"state": "pinned", "kept": [], "refused": "because"}
            self.h.files.act(action, [f"{ROOT}/Docs/pinned.txt"])
            self.h.release()
            self.assertEqual(self.h.notes, [(f"Can't {action} pinned.txt", "because")], action)

    def test_kept_items_are_added_up(self):
        h = self.h
        h.answers["/availability"] = lambda body: {"state": "downloaded", "kept": ["x", "y"] if body["path"].endswith("pinned.txt") else ["z"], "refused": None}
        h.files.act("free", [f"{ROOT}/Docs/pinned.txt", f"{ROOT}/Docs/local.txt"])
        h.release()
        self.assertEqual(h.notes, [("Kept 3 item(s) on this computer", "They aren't in Proton Drive yet.")])

    def test_a_daemon_not_running_is_said_once(self):
        h = self.h
        h.answers["/availability"] = ext.ControlError("Can't reach the Proton Drive background service ([Errno 2])")
        h.files.act("pin", [f"{ROOT}/Docs/pinned.txt", f"{ROOT}/Docs/local.txt", f"{ROOT}/Docs/cloud.txt"])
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

    def test_a_file_in_a_non_utf8_folder_does_not_crash_file_info(self):
        self.h.requests.clear()
        self.h.files.file_info(FakeFile(f"{ROOT}/caf\udce9/a.txt"))
        self.h.release()
        self.assertEqual(self.h.requests, [])


class FileMenuTest(unittest.TestCase):
    """The right-click menu: Nautilus's items with its labels, only for what is in the drive, then Sync Now and Status."""

    def setUp(self):
        self.h = Harness({states_query(ROOT + "/Docs"): DOCS_STATES})
        for name in DOCS_STATES["children"]:
            self.h.files.file_info(FakeFile(f"{ROOT}/Docs/{name}"))
        self.h.release()
        with mock.patch.object(ext, "threading"), mock.patch.object(ext, "GilPump"):
            self.provider = ext.ProtonDriveNemoExtension()
        self.provider.files = self.h.files

    def items(self, *names):
        return self.provider.get_file_items(None, [FakeFile(n) for n in names])

    def labels(self, *names):
        return [i.label for i in self.items(*names)]

    def test_items_in_the_drive_get_the_actions_with_nautilus_labels(self):
        self.assertEqual(
            self.labels(f"{ROOT}/Docs/local.txt"),
            [
                "Always keep on this device",
                "Free up space",
                "Hide from this computer",
                "Share…",
                "Copy Link",
                "Version history…",
                "Proton Drive: Sync Now",
                "Proton Drive: Status & Settings…",
            ],
        )

    def test_items_outside_the_drive_get_nothing(self):
        self.assertEqual(self.items("/home/u/Documents/a.txt"), [])
        self.assertEqual(self.items(f"{ROOT}/Docs/local.txt", "/home/u/Documents/a.txt"), [])
        self.assertEqual(self.provider.get_file_items(None, [FakeFile(f"{ROOT}/Docs/local.txt", scheme="smb")]), [])

    def test_already_pinned_items_are_not_offered_keep_and_online_only_ones_not_free(self):
        self.assertEqual(self.labels(f"{ROOT}/Docs/pinned.txt")[:2], ["Free up space", "Hide from this computer"])
        self.assertEqual(self.labels(f"{ROOT}/Docs/cloud.txt")[:2], ["Always keep on this device", "Hide from this computer"])

    def test_several_items_get_no_share_or_copy_link(self):
        labels = self.labels(f"{ROOT}/Docs/local.txt", f"{ROOT}/Docs/cloud.txt")
        self.assertNotIn("Share…", labels)
        self.assertNotIn("Copy Link", labels)
        self.assertIn("Always keep on this device", labels)

    def test_the_drive_folder_and_what_it_keeps_for_itself_get_only_sync_now_and_status(self):
        only = ["Proton Drive: Sync Now", "Proton Drive: Status & Settings…"]
        self.assertEqual(self.labels(ROOT), only)
        self.assertEqual(self.labels(f"{ROOT}/.Trash-1000"), only)
        self.assertEqual(self.labels(f"{ROOT}/Docs/.git"), only)  # local only: nothing to keep, free or hide

    def test_clicking_an_action_calls_the_control_socket_with_every_selected_path(self):
        self.h.answers["/availability"] = {"state": "pinned", "kept": [], "refused": None}
        items = self.items(f"{ROOT}/Docs/local.txt", f"{ROOT}/Docs/cloud.txt")
        keep = next(i for i in items if i.label == "Always keep on this device")
        self.h.requests.clear()
        keep.handlers["activate"](keep)
        self.h.release()
        self.assertEqual(
            self.h.requests,
            [
                ("POST", "/availability", {"path": "Docs/local.txt", "action": "pin"}),
                ("POST", "/availability", {"path": "Docs/cloud.txt", "action": "pin"}),
            ],
        )
        self.assertEqual(self.h.notes, [])

    def test_a_refused_hide_from_the_menu_notifies(self):
        reason = "Can't hide Docs: Docs/x.tmp exists only on this computer"
        self.h.answers["/availability"] = {"state": "pinned", "kept": [], "refused": reason}
        hide = next(i for i in self.items(f"{ROOT}/Docs/local.txt") if i.label == "Hide from this computer")
        hide.handlers["activate"](hide)
        self.h.release()
        self.assertEqual(self.h.notes, [("Can't hide local.txt", reason)])

    def test_share_opens_the_app_on_the_item(self):
        path = f"{ROOT}/Docs/local.txt"
        share = next(i for i in self.items(path) if i.label == "Share…")
        with mock.patch.object(ext, "_spawn_detached") as spawn:
            share.handlers["activate"](share)
        argv = spawn.call_args.args[0]
        self.assertTrue(argv[0].endswith("protondrive-gui"), argv)
        self.assertEqual(argv[1:], ["--share", path])

    def test_share_tries_the_next_place_and_says_when_the_app_is_missing(self):
        tried = []

        def spawn(argv):
            tried.append(argv[0])
            raise FileNotFoundError(2, "No such file")

        with mock.patch.object(ext, "_spawn_detached", spawn):
            self.h.files.share(f"{ROOT}/Docs/local.txt")
        self.assertEqual(len(tried), 3)
        self.assertEqual(self.h.notes, [("Couldn't open Share", "The Proton Drive app isn't installed.")])

    def test_share_refuses_a_path_the_app_cant_be_given(self):
        with mock.patch.object(ext, "_spawn_detached") as spawn:
            self.h.files.share(f"{ROOT}/Docs/two\nlines.txt")
        spawn.assert_not_called()
        self.assertEqual(self.h.notes, [("Couldn't open Share", "Proton Drive can't share an item whose path has a line break in it")])

    def test_copy_link_asks_the_daemon_and_copies_the_url(self):
        url = "https://drive.proton.me/urls/X"
        self.h.answers[("POST", "/share/link")] = {"url": url, "created": True}
        link = next(i for i in self.items(f"{ROOT}/Docs/local.txt") if i.label == "Copy Link")
        self.h.requests.clear()
        link.handlers["activate"](link)
        self.h.release()
        self.assertEqual(self.h.requests, [("POST", "/share/link", {"path": "Docs/local.txt"})])
        self.assertEqual(self.h.copied, [url])
        self.assertEqual(self.h.notes, [("Link copied", "Anyone with the link can view local.txt")])

    def test_copy_link_failures_are_notified(self):
        self.h.answers[("POST", "/share/link")] = ext.ControlError("Not uploaded yet: local.txt")
        self.h.files.copy_link(f"{ROOT}/Docs/local.txt")
        self.h.release()
        self.assertEqual(self.h.copied, [])
        self.assertEqual(self.h.notes, [("Couldn't copy the link", "Not uploaded yet: local.txt")])

        def broken(text):
            raise RuntimeError("no display")

        self.h.notes.clear()
        self.h.answers[("POST", "/share/link")] = {"url": "https://x", "created": False}
        self.h.files.copy = broken
        self.h.files.copy_link(f"{ROOT}/Docs/local.txt")
        self.h.release()
        self.assertEqual(self.h.notes, [("Couldn't copy the link", "No clipboard is available")])


class NotifyTest(unittest.TestCase):
    def test_notify_send_gets_dashdash_before_title_and_body_and_only_the_body_is_markup_escaped(self):
        # The title is plain text, which the desktop escapes itself: escaped here, Tom &amp; Jerry would show (#606)
        with mock.patch.object(ext, "_spawn_detached") as spawn:
            ext._notify("Can't hide Tom & Jerry <b>", "-h & --version")
        argv = spawn.call_args.args[0]
        self.assertEqual(argv[0], "notify-send")
        self.assertEqual(argv[-3:], ["--", "Can't hide Tom & Jerry <b>", "-h &amp; --version"])
        self.assertEqual(argv.index("--"), len(argv) - 3)
        self.assertEqual(ext.markup_escape("a<b>&c"), "a&lt;b&gt;&amp;c")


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

    def provider(self):
        h = Harness({}, root=ROOT)
        with mock.patch.object(ext, "threading"), mock.patch.object(ext, "GilPump"):
            provider = ext.ProtonDriveNemoExtension()
        provider.files = h.files
        self.h = h
        return provider

    def test_sync_now_and_status_use_the_appimage_when_no_package_is_there(self):
        self.record_it()
        provider = self.provider()
        entries = provider.get_file_items(None, [FakeFile(f"{ROOT}/Docs/a.txt")])
        sync, gui = [i for i in entries if i.label.startswith("Proton Drive:")]
        tried = []

        def spawn(argv):
            tried.append(argv)
            if argv[0] != self.image:
                raise FileNotFoundError(2, "No such file")

        with mock.patch.object(ext, "_spawn_detached", spawn), mock.patch.object(
            ext, "_run_in_thread", lambda work, done: done(None, OSError("no daemon"))
        ):
            gui.handlers["activate"](gui)
            sync.handlers["activate"](sync)
        self.assertEqual(
            tried,
            [["protondrive-gui", "--tab", "home"], [self.image, "--tab", "home"], ["protondrive", "sync"], [self.image, "sync"]],
        )

    def test_with_the_appimage_gone_there_is_no_menu_and_no_emblem(self):
        self.installed(False)
        self.record_it(os.path.join(self.dir, "deleted.AppImage"))
        provider = self.provider()
        self.assertEqual(provider.get_file_items(None, [FakeFile(f"{ROOT}/Docs/a.txt")]), [])
        before = list(self.h.requests)
        f = FakeFile(f"{ROOT}/Docs/a.txt")
        self.assertEqual(provider.update_file_info(f), "complete")
        self.assertEqual(provider.update_file_info_full(None, None, None, f), "complete")
        self.assertEqual(f.emblems, [])
        self.assertEqual(self.h.requests, before)

    def test_with_the_appimage_gone_the_extension_does_not_even_start(self):
        self.installed(False)
        self.record_it(os.path.join(self.dir, "deleted.AppImage"))
        with mock.patch.object(ext, "threading") as threading_, mock.patch.object(ext, "GilPump"):
            provider = ext.ProtonDriveNemoExtension()
        self.assertIsNone(provider.files)
        threading_.Thread.assert_not_called()
        self.assertEqual(provider.get_file_items(None, [FakeFile(f"{ROOT}/Docs/a.txt")]), [])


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
        with mock.patch.object(ext, "threading"), mock.patch.object(ext, "GilPump"):
            self.menu = ext.ProtonDriveNemoExtension()
        self.menu.files = self.h.files

    def items(self, *paths, **kind):
        return ext.ProtonDriveNemoExtension.get_file_items(self.menu, [FakeFile(path, **kind) for path in paths])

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
