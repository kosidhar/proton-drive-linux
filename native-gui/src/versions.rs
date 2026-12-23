//! The Version history window (#734): a file's versions in Proton Drive, newest first, with Restore (asked about first)
//! and Save a copy. Everything goes through the daemon's /versions routes on the control socket, off the UI thread, by
//! the file's full path, so a file in a backed-up folder works as one in the drive. Drawn over the app's window, as the
//! Share window is.

use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use eframe::egui::{self, Align, Color32, Key, Layout, RichText, ScrollArea, Vec2};
use serde::Deserialize;

use crate::home::{self, elided, primary_button, secondary_button};
use crate::share::{dialog_frame, query_value};
use crate::shared_with_me_view::date_text;
use crate::single_instance::PathProblem;
use crate::{
    action_button, action_button_named, button_width, control_request_with_timeout_message, format_bytes, ButtonKind,
    ProtonDriveNativeApp, WorkerCommand, DANGER_TEXT, DRIVE_READ_TIMEOUT, SUCCESS_TEXT, TEXT_MUTED, TEXT_PRIMARY,
};

const WIDTH: f32 = 560.0;
const HEIGHT: f32 = 460.0;
const FOOTER_HEIGHT: f32 = 60.0;
const READ_TIMEOUT: Duration = Duration::from_secs(60);

pub const NONE_EARLIER: &str = "No earlier versions yet. Proton Drive keeps one each time the file changes.";
pub const NEEDS_RESTART: &str = "Restart Proton Drive to see versions here";
pub const LIST_TIMED_OUT: &str = "Listing the versions took too long. Try again.";
/// A change not answered in time: it goes on, and isn't known to have failed
pub const STILL_AT_IT: &str = "Still working on it in the background. Look again in a while.";
const UNREADABLE: &str = "Unreadable reply from the Proton Drive background service";

/// One of the `versions` GET /versions answers.
#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct FileVersion {
    pub id: String,
    /// When Proton Drive got it
    pub saved_at: i64,
    pub size: u64,
    pub by: Option<String>,
    pub by_verified: bool,
    pub current: bool,
}

/// What was asked for a version.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Change {
    Restore,
    Copy,
}

/// How the last change went.
#[derive(Clone, Debug, PartialEq)]
pub enum Outcome {
    Restored,
    /// Where the copy is
    Saved(String),
    Failed(String),
}

/// The file's versions, newest first (GET /versions).
pub fn list_at(socket: &Path, path: &str) -> Result<Vec<FileVersion>, String> {
    #[derive(Deserialize)]
    struct Reply {
        versions: Vec<FileVersion>,
    }
    let route = format!("/versions?path={}", query_value(path));
    let reply = request(socket, "GET", &route, None, READ_TIMEOUT, LIST_TIMED_OUT)?;
    serde_json::from_value::<Reply>(reply).map(|r| r.versions).map_err(|_| UNREADABLE.to_string())
}

/// Makes a version the current one, or saves a copy of it: answers where the copy is.
pub fn change_at(socket: &Path, change: Change, path: &str, id: &str) -> Result<Outcome, String> {
    let route = match change {
        Change::Restore => "/versions/restore",
        Change::Copy => "/versions/copy",
    };
    let body = serde_json::json!({ "path": path, "id": id });
    // A copy is answered once it has downloaded, which may take long
    let reply = request(socket, "POST", route, Some(&body), DRIVE_READ_TIMEOUT, STILL_AT_IT)?;
    match change {
        Change::Restore => Ok(Outcome::Restored),
        Change::Copy => reply["path"].as_str().map(|p| Outcome::Saved(p.to_string())).ok_or_else(|| UNREADABLE.to_string()),
    }
}

fn request(
    socket: &Path,
    method: &str,
    route: &str,
    body: Option<&serde_json::Value>,
    timeout: Duration,
    slow: &str,
) -> Result<serde_json::Value, String> {
    // A 404 is a daemon from before the routes
    control_request_with_timeout_message(socket, method, route, body, timeout, slow)
        .map_err(|e| if e == "Not found" || e.ends_with("answered 404") { NEEDS_RESTART.to_string() } else { e })
}

/// "12 Nov 2026 14:05", by the local clock.
pub fn version_time(ms: i64) -> String {
    let (_, secs) = home::local_day_and_secs(ms, home::local_offset_secs(ms));
    format!("{} {:02}:{:02}", date_text(ms), secs / 3600, secs % 3600 / 60)
}

/// The line under a version's time: its size, and who made it.
pub fn version_line(version: &FileVersion, owner: &str) -> String {
    let size = format_bytes(version.size);
    match version.by.as_deref().filter(|by| !by.is_empty()) {
        _ if !version.by_verified => format!("{size} · author not verified"),
        Some(by) if by.eq_ignore_ascii_case(owner) => format!("{size} · you"),
        Some(by) => format!("{size} · {by}"),
        None => size,
    }
}

/// Why the window can't show the versions for a path a start named (`--versions`).
pub fn refusal(problem: PathProblem) -> &'static str {
    match problem {
        PathProblem::NotAbsolute => "Proton Drive needs the file's full path, starting with /",
        PathProblem::TooLong => "This path is too long for Proton Drive",
        PathProblem::LineBreak => "Proton Drive can't show the versions of a file whose path has a line break in it",
        PathProblem::NotUtf8 => "Proton Drive can't show the versions of a file whose path isn't valid UTF-8",
    }
}

static NEXT_WINDOW: AtomicU64 = AtomicU64::new(1);

/// The window's state, for the file at `path`.
pub struct VersionsWindow {
    /// This window's, carried by its requests and their answers
    pub id: u64,
    pub path: String,
    pub name: String,
    /// The versions as last read, or why they couldn't be; None until the first answer
    pub list: Option<Result<Vec<FileVersion>, String>>,
    /// Whether the path may be asked about: not one that could only be refused
    usable: bool,
    loading: bool,
    /// Of the latest read: older answers are dropped
    pub seq: u64,
    busy: Option<Change>,
    /// The version Restore was clicked for, while the question is open
    pub confirm: Option<FileVersion>,
    pub outcome: Option<Outcome>,
}

impl VersionsWindow {
    pub fn new(path: &str) -> Self {
        Self {
            id: NEXT_WINDOW.fetch_add(1, Ordering::Relaxed),
            path: path.to_string(),
            name: file_name(path).to_string(),
            list: None,
            usable: true,
            loading: false,
            seq: 0,
            busy: None,
            confirm: None,
            outcome: None,
        }
    }

    /// The window for a path that can't be asked about (`shown`, only to show): it says why.
    pub fn refused(shown: &str, problem: PathProblem) -> Self {
        Self { list: Some(Err(refusal(problem).to_string())), usable: false, ..Self::new(shown) }
    }

    pub fn load(&mut self) -> Option<WorkerCommand> {
        if !self.usable {
            return None;
        }
        self.seq += 1;
        self.loading = true;
        Some(WorkerCommand::VersionsLoad { window: self.id, seq: self.seq, path: self.path.clone() })
    }

    pub fn loaded(&mut self, seq: u64, list: Result<Vec<FileVersion>, String>) {
        if seq == self.seq {
            self.loading = false;
            self.list = Some(list);
        }
    }

    fn change(&mut self, change: Change, id: &str) -> Option<WorkerCommand> {
        if self.busy.is_some() {
            return None;
        }
        self.busy = Some(change);
        self.outcome = None;
        Some(WorkerCommand::VersionsChange { window: self.id, change, path: self.path.clone(), id: id.to_string() })
    }

    /// A change was answered: said in the window, and the list is read again after a restore.
    pub fn done(&mut self, change: Change, result: Result<Outcome, String>) -> Option<WorkerCommand> {
        self.busy = None;
        self.outcome = Some(result.unwrap_or_else(Outcome::Failed));
        if change == Change::Restore { self.load() } else { None }
    }
}

fn file_name(path: &str) -> &str {
    path.rsplit('/').find(|part| !part.is_empty()).unwrap_or(path)
}

/// What a change from a window closed before its answer came says when it failed.
pub fn failed_text(change: Change, path: &str, problem: &str) -> String {
    let name = file_name(path);
    match change {
        Change::Restore if problem == STILL_AT_IT => format!("Didn't hear back about restoring {name}: open its version history to check"),
        Change::Copy if problem == STILL_AT_IT => format!("Didn't hear back about the copy of {name}: look in its folder in a while"),
        Change::Restore => format!("Couldn't restore {name}: {problem}"),
        Change::Copy => format!("Couldn't save a copy of {name}: {problem}"),
    }
}

/// Screenshot-only: a file with earlier versions, one without, or a refusal.
pub fn fake_versions(state: &str, now_ms: i64) -> Option<Result<Vec<FileVersion>, String>> {
    let version = |i: i64, size: u64, by: &str| FileVersion {
        id: format!("v{i}"),
        saved_at: now_ms - i * 26 * 3_600_000,
        size,
        by: Some(by.to_string()),
        by_verified: true,
        current: i == 0,
    };
    match state {
        "list" => Some(Ok(vec![
            version(0, 2_411_000, "you@example.com"),
            version(1, 2_398_000, "you@example.com"),
            version(4, 1_870_000, "sam@example.com"),
            version(9, 912_000, "you@example.com"),
        ])),
        "one" => Some(Ok(vec![version(0, 2_411_000, "you@example.com")])),
        "error" => Some(Err("Proton Drive is offline: try again when you are connected".to_string())),
        _ => None,
    }
}

enum Click {
    Retry,
    Ask(FileVersion),
    Copy(String),
    Show(String),
}

impl ProtonDriveNativeApp {
    /// Opens the Version history window for the file at `path` (a full path), as Activity and `--versions` ask.
    pub(crate) fn open_versions(&mut self, path: &str) {
        self.show_versions(VersionsWindow::new(path));
    }

    /// Opens a Version history window, in place of any window open over the app.
    pub(crate) fn show_versions(&mut self, mut window: VersionsWindow) {
        self.leave_share();
        if let Some(cmd) = window.load() {
            let _ = self.tx.send(cmd);
        }
        self.versions = Some(window);
    }

    /// Sends what the window asks for. A change is kept in `versions_out` until it is answered: the app waits for it as
    /// it closes (#740).
    fn send_versions(&mut self, cmd: WorkerCommand) {
        if let WorkerCommand::VersionsChange { window, change, path, .. } = &cmd {
            self.versions_out.push((*window, *change, path.clone()));
        }
        let _ = self.tx.send(cmd);
    }

    pub(crate) fn versions_loaded(&mut self, window: u64, seq: u64, list: Result<Vec<FileVersion>, String>) {
        if let Some(w) = self.versions.as_mut().filter(|w| w.id == window) {
            w.loaded(seq, list);
        }
    }

    pub(crate) fn versions_changed(&mut self, window: u64, change: Change, path: &str, result: Result<Outcome, String>) {
        self.versions_out.retain(|(id, ..)| *id != window);
        let next = match self.versions.as_mut() {
            Some(w) if w.id == window => w.done(change, result),
            other => {
                // Its window is closed: a failure is told in the app's notice, and one open on the same file reads again
                if let Err(problem) = &result {
                    self.share_notices.push(failed_text(change, path, problem));
                }
                other.filter(|w| w.path == path).and_then(VersionsWindow::load)
            }
        };
        if let Some(cmd) = next {
            let _ = self.tx.send(cmd);
        }
    }

    pub(crate) fn render_versions(&mut self, ctx: &egui::Context) {
        if self.versions.is_none() {
            return;
        }
        let screen = ctx.screen_rect();
        let width = WIDTH.min(screen.width() - 32.0);
        let top = ((screen.height() - HEIGHT) / 2.0).max(20.0);
        let height = (screen.height() - top - 20.0).min(HEIGHT);
        let id = egui::Id::new("versions_window");
        egui::Modal::new(id)
            .area(egui::Modal::default_area(id).anchor(egui::Align2::CENTER_TOP, Vec2::new(0.0, top)))
            .backdrop_color(Color32::from_rgba_unmultiplied(10, 8, 16, 175))
            .frame(dialog_frame())
            .show(ctx, |ui| {
                ui.set_width(width - 44.0);
                self.versions_ui(ui, height - 36.0 - FOOTER_HEIGHT);
            });
        self.versions_confirm(ctx);
    }

    fn versions_ui(&mut self, ui: &mut egui::Ui, body_height: f32) {
        let owner = self.status.account.as_ref().map(|a| a.email.clone()).unwrap_or_default();
        let escape = ui.input(|i| i.key_pressed(Key::Escape)) && self.pending_confirm.is_none();
        let Some(w) = self.versions.as_mut() else {
            return;
        };
        let mut close = escape && w.confirm.is_none();
        let mut click = None;
        ui.spacing_mut().item_spacing = Vec2::new(8.0, 6.0);
        ScrollArea::vertical()
            .id_salt("versions_scroll")
            .max_height(body_height)
            .min_scrolled_height(body_height)
            .auto_shrink([false, true])
            .show(ui, |ui| versions_body(w, ui, &owner, &mut click));
        ui.add_space(10.0);
        ui.separator();
        ui.add_space(6.0);
        ui.horizontal(|ui| {
            if let Some(change) = w.busy {
                let text = if change == Change::Copy { "Saving a copy…" } else { "Restoring…" };
                ui.label(RichText::new(text).size(12.5).color(TEXT_MUTED()));
            }
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                // Closing never waits: what is out still happens, and a failure is told in the app's notice
                close |= primary_button(ui, "Done", 34.0).clicked();
            });
        });
        let cmd = match click {
            Some(Click::Retry) => w.load(),
            Some(Click::Ask(version)) => {
                w.confirm = Some(version);
                None
            }
            Some(Click::Copy(id)) => w.change(Change::Copy, &id),
            Some(Click::Show(path)) => {
                home::show_in_files(Path::new(&path));
                None
            }
            None => None,
        };
        if let Some(cmd) = cmd {
            self.send_versions(cmd);
        }
        if close {
            self.versions = None;
        }
    }

    /// Restore asks first, naming the version, over the window.
    fn versions_confirm(&mut self, ctx: &egui::Context) {
        let Some(w) = self.versions.as_mut() else {
            return;
        };
        let Some(version) = w.confirm.clone() else {
            return;
        };
        let title = format!("Restore the version of {}?", version_time(version.saved_at));
        let body = format!(
            "It becomes the current version of \"{}\" on all your devices. The version it replaces stays in the list, so you can go back.",
            w.name
        );
        let width = 420.0_f32.min(ctx.screen_rect().width() - 32.0);
        let mut answer = None;
        let response = egui::Modal::new(egui::Id::new("versions_confirm"))
            .backdrop_color(Color32::from_rgba_unmultiplied(10, 8, 16, 120))
            .frame(dialog_frame())
            .show(ctx, |ui| {
                ui.set_width(width - 44.0);
                ui.add(egui::Label::new(RichText::new(title).size(16.0).strong().color(TEXT_PRIMARY())).wrap());
                ui.add_space(8.0);
                ui.add(egui::Label::new(RichText::new(body).size(13.0).color(TEXT_PRIMARY())).wrap());
                ui.add_space(18.0);
                ui.horizontal(|ui| {
                    let buttons = button_width(ui, "Cancel") + 4.0 + ui.spacing().item_spacing.x + button_width(ui, "Restore");
                    ui.add_space((ui.available_width() - buttons).max(0.0));
                    if secondary_button(ui, "Cancel", 34.0).clicked() {
                        answer = Some(false);
                    }
                    ui.add_space(4.0);
                    if action_button(ui, ButtonKind::Primary, None, "Restore", 34.0).clicked() {
                        answer = Some(true);
                    }
                });
            });
        if answer.is_none() && response.should_close() {
            answer = Some(false);
        }
        let Some(yes) = answer else {
            return;
        };
        w.confirm = None;
        if let Some(cmd) = yes.then(|| w.change(Change::Restore, &version.id)).flatten() {
            self.send_versions(cmd);
        }
    }
}

fn versions_body(w: &VersionsWindow, ui: &mut egui::Ui, owner: &str, click: &mut Option<Click>) {
    let title = format!("Versions of \"{}\"", w.name);
    elided(ui, RichText::new(&title).size(17.0).strong().color(TEXT_PRIMARY()), &title);
    elided(ui, RichText::new(&w.path).size(12.0).color(TEXT_MUTED()), &w.path);
    ui.add_space(8.0);
    let say = |ui: &mut egui::Ui, text: &str, color| {
        ui.add(egui::Label::new(RichText::new(text).size(13.0).color(color)).wrap());
    };
    match &w.outcome {
        Some(Outcome::Restored) => say(ui, "Restored. This computer gets it with the next sync.", SUCCESS_TEXT()),
        Some(Outcome::Failed(problem)) => say(ui, problem, DANGER_TEXT()),
        Some(Outcome::Saved(path)) => {
            say(ui, &format!("Saved as \"{}\"", file_name(path)), SUCCESS_TEXT());
            if secondary_button(ui, "Show in Files", 28.0).clicked() {
                *click = Some(Click::Show(path.clone()));
            }
        }
        None => {}
    }
    let versions = match &w.list {
        None => return say(ui, "Loading…", TEXT_MUTED()),
        Some(Err(problem)) => {
            say(ui, problem, DANGER_TEXT());
            if w.usable {
                ui.add_space(10.0);
                if ui.add_enabled_ui(!w.loading, |ui| secondary_button(ui, "Try again", 30.0)).inner.clicked() {
                    *click = Some(Click::Retry);
                }
            }
            return;
        }
        Some(Ok(versions)) => versions,
    };
    ui.add_enabled_ui(w.busy.is_none(), |ui| {
        for version in versions {
            ui.separator();
            version_row(ui, version, owner, click);
        }
    });
    if versions.len() < 2 {
        ui.add_space(4.0);
        say(ui, NONE_EARLIER, TEXT_MUTED());
    }
}

fn version_row(ui: &mut egui::Ui, version: &FileVersion, owner: &str, click: &mut Option<Click>) {
    let when = version_time(version.saved_at);
    ui.horizontal(|ui| {
        ui.set_min_height(42.0);
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            if version.current {
                ui.label(RichText::new("Current version").size(12.5).color(TEXT_MUTED()));
            } else {
                let named = |what: &str| format!("{what} the version of {when}");
                if action_button_named(ui, ButtonKind::Secondary, None, "Restore", &named("Restore"), 30.0).clicked() {
                    *click = Some(Click::Ask(version.clone()));
                }
                if action_button_named(ui, ButtonKind::Secondary, None, "Save a copy", &named("Save a copy of"), 30.0).clicked() {
                    *click = Some(Click::Copy(version.id.clone()));
                }
            }
            ui.with_layout(Layout::top_down(Align::Min), |ui| {
                ui.add_space(3.0);
                ui.spacing_mut().item_spacing.y = 2.0;
                ui.label(RichText::new(&when).size(13.5).strong().color(TEXT_PRIMARY()));
                let line = version_line(version, owner);
                elided(ui, RichText::new(&line).size(12.0).color(TEXT_MUTED()), &line);
            });
        });
    });
}
