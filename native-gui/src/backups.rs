//! The folders backed up under this computer in Proton Drive's Computers (#514): what the status says of them, their card
//! and problems on Home, and the Backups page (#780), which adds, opens and removes them and names this computer.

use std::path::Path;
use std::process::Command;

use eframe::egui::{self, Align, RichText, Vec2};
use serde::{Deserialize, Serialize};

use crate::chrome::OPEN_IN_FILES;
use crate::home::{self, Tone};
use crate::{
    action_button, action_button_named, card_frame, control_request_at, icons, settings, shown_folder, ActiveTransfer, ButtonKind,
    DaemonStatus, FilesMissing, KeepsChanging, NavTab, PendingConfirm, ProtonDriveNativeApp, WorkerCommand, BG_INPUT, DANGER_TEXT, TEXT_MUTED,
    TEXT_PRIMARY, WaitingForRoom,
};

/// One of `backups` in /api/status.
#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct BackupFolder {
    pub path: String,
    pub state: String,
    pub last_error: Option<String>,
    pub active_transfers: Vec<ActiveTransfer>,
    pub failed_items: u64,
    /// Copies kept here, not uploaded, after a rename in Proton Drive to a name this computer can't use
    pub held_names: u64,
    pub files_missing: Option<FilesMissing>,
    pub waiting_for_room: Option<WaitingForRoom>,
    pub keeps_changing: Option<KeepsChanging>,
}

/// What the app keeps of an add, a remove, a rename or a choice about missing files: one at a time.
#[derive(Default)]
pub struct BackupActions {
    /// What is under way, in words
    pub working: Option<String>,
    /// Why the last one wasn't done, and the folder it was about ("" for none)
    pub error: Option<(String, String)>,
    /// This computer's new name as typed, while Rename… is open
    pub rename: Option<String>,
    /// The computer that was typed for, and the account it is of: two accounts can have a computer of the same name
    pub rename_of: Option<(Option<String>, String)>,
}

/// What needs the user in one folder. While its files are missing, only that: the rest follows from it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FolderProblem {
    Missing(FilesMissing),
    /// Why it waits, or why its last sync failed, in the daemon's words
    Stopped(String),
    Failed(u64),
    HeldNames(u64),
}

/// The choice about the files missing from a backed-up folder that keeps them. It never has online-only files, so where
/// My files keeps them online-only, this downloads them again.
pub const DOWNLOAD_AGAIN: &str = "download-again";
pub const DELETE_IN_CLOUD: &str = "delete-in-cloud";

/// The Backups page before the first folder. A backup here syncs both ways, which the word alone doesn't say.
pub const EMPTY_TITLE: &str = "Back up other folders";
pub const EMPTY_HOW: &str = "Choose a folder, such as Documents. It stays where it is on this computer and syncs both ways with a copy in Proton Drive, under Computers: what you change or delete in one place changes in the other.";
pub const SIGN_IN_FIRST: &str = "Sign in on Home to back up folders.";
/// The page with a daemon before #514, still running after an update
pub const OLDER_SERVICE: &str =
    "The background service is an older version, which can't back up folders. Quit Proton Drive from its tray icon and open it again.";
const RENAMING: &str = "Renaming…";

/// The folders backed up; none from a daemon before #514.
pub fn folders(status: &DaemonStatus) -> &[BackupFolder] {
    status.backups.as_deref().unwrap_or_default()
}

/// The last part of a folder's path.
pub fn folder_name(path: &str) -> &str {
    path.rsplit('/').find(|part| !part.is_empty()).unwrap_or(path)
}

/// Whether anything syncs: My files or a backed-up folder.
pub fn syncing(status: &DaemonStatus) -> bool {
    status.state == "syncing" || folders(status).iter().any(|f| f.state == "syncing")
}

/// Every transfer, a backed-up folder's with the folder's name before its path.
pub fn all_transfers(status: &DaemonStatus) -> Vec<ActiveTransfer> {
    let mut all = status.active_transfers.clone();
    for folder in folders(status) {
        let name = folder_name(&folder.path);
        all.extend(folder.active_transfers.iter().map(|t| ActiveTransfer { rel_path: format!("{name}/{}", t.rel_path), ..t.clone() }));
    }
    all
}

/// The files that upload less often as they keep changing, a backed-up folder's included: how many, and one's name.
pub fn keeps_changing(status: &DaemonStatus) -> Option<(u64, &str)> {
    let mut all = status.keeps_changing.iter().chain(folders(status).iter().filter_map(|f| f.keeps_changing.as_ref()));
    let first = all.next()?;
    Some((first.items + all.map(|k| k.items).sum::<u64>(), folder_name(&first.name)))
}

/// The downloads that wait for room on the computer's disk, a backed-up folder's included.
pub fn waiting_for_room(status: &DaemonStatus) -> Option<WaitingForRoom> {
    let all = status.waiting_for_room.into_iter().chain(folders(status).iter().filter_map(|f| f.waiting_for_room));
    all.reduce(|a, b| WaitingForRoom { items: a.items + b.items, bytes: a.bytes + b.bytes })
}

/// What needs the user, folder by folder. None while another account's records hold everything, which explains it (#35).
pub fn problems(status: &DaemonStatus) -> Vec<(String, FolderProblem)> {
    let mut all = Vec::new();
    if status.account_mismatch.is_some() {
        return all;
    }
    for folder in folders(status) {
        let mut add = |problem| all.push((folder.path.clone(), problem));
        if let Some(missing) = &folder.files_missing {
            add(FolderProblem::Missing(missing.clone()));
            continue;
        }
        if let Some(error) = folder.last_error.as_deref().filter(|e| !e.trim().is_empty()) {
            add(FolderProblem::Stopped(error.to_string()));
        }
        if folder.failed_items > 0 {
            add(FolderProblem::Failed(folder.failed_items));
        }
        if folder.held_names > 0 {
            add(FolderProblem::HeldNames(folder.held_names));
        }
    }
    all
}

/// A folder's state in a few words.
pub fn folder_state(folder: &BackupFolder) -> (String, Tone) {
    let needs_user = folder.files_missing.is_some()
        || folder.last_error.as_deref().is_some_and(|e| !e.trim().is_empty())
        || folder.failed_items > 0
        || folder.held_names > 0;
    match folder.state.as_str() {
        "unauthenticated" => ("Signed out".into(), Tone::Offline),
        "paused" => ("Paused".into(), Tone::Paused),
        "syncing" => (home::transfers_headline(&folder.active_transfers), Tone::Busy),
        _ if needs_user || folder.state == "error" => ("Needs attention".into(), Tone::Attention),
        _ => ("Up to date".into(), Tone::Ok),
    }
}

pub fn failed_text(path: &str, n: u64) -> String {
    let what = if n == 1 { "1 file".to_string() } else { format!("{n} files") };
    format!("{what} in {} couldn't sync", shown_folder(path))
}

pub fn held_names_text(path: &str, n: u64) -> String {
    let (what, they) = if n == 1 { ("1 item".to_string(), "It stays") } else { (format!("{n} items"), "They stay") };
    let were = if n == 1 { "was" } else { "were" };
    format!(
        "{what} in {} {were} renamed in Proton Drive to a name this computer can't use. {they} on this computer, and changes aren't uploaded.",
        shown_folder(path)
    )
}

/// Why a folder needs the user, as the Backups page says it under the folder. The choice about missing files is Home's.
pub fn problem_text(path: &str, problem: &FolderProblem) -> String {
    match problem {
        FolderProblem::Missing(missing) => format!("{} Home asks what to do.", missing.message),
        FolderProblem::Stopped(why) => why.clone(),
        FolderProblem::Failed(n) => failed_text(path, *n),
        FolderProblem::HeldNames(n) => held_names_text(path, *n),
    }
}

/// POST /backup/add, /backup/remove, /backup/rename or /backup/files-missing on the control socket.
pub fn request_at(socket: &Path, route: &str, body: &serde_json::Value) -> Result<(), String> {
    control_request_at(socket, "POST", route, Some(body), crate::DRIVE_READ_TIMEOUT).map(|_| ())
}

/// The folder picker (zenity): None when nothing was chosen.
pub fn pick_folder() -> Option<String> {
    let out = Command::new("zenity").args(["--file-selection", "--directory", "--title=Choose a folder to back up"]).output().ok()?;
    let chosen = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (out.status.success() && !chosen.is_empty()).then_some(chosen)
}

/// Quiet words of the page, wrapped.
fn note(ui: &mut egui::Ui, text: &str) {
    ui.add(egui::Label::new(RichText::new(text).size(12.5).color(TEXT_MUTED())).wrap());
}

/// One folder on Home: its path, cut short to the room its state leaves, highlighted under the pointer.
fn folder_row(ui: &mut egui::Ui, folder: &BackupFolder) -> egui::Response {
    let (state, tone) = folder_state(folder);
    let path = shown_folder(&folder.path);
    let (rect, resp) = ui.allocate_exact_size(Vec2::new(ui.available_width(), 30.0), egui::Sense::click());
    let (enabled, name) = (ui.is_enabled(), format!("Show {} in Backups", folder_name(&folder.path)));
    resp.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Button, enabled, &name));
    ui.ctx().accesskit_node_builder(resp.id, |node| node.set_description(format!("{path}: {state}")));
    if resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
        ui.painter().rect_filled(rect.expand2(Vec2::new(6.0, 0.0)), egui::CornerRadius::same(6), crate::BG_CARD_ALT());
    }
    let (painter, y) = (ui.painter(), rect.center().y);
    let state = painter.text(egui::pos2(rect.right(), y), egui::Align2::RIGHT_CENTER, state, egui::FontId::proportional(12.5), home::tone_color(tone));
    painter.text(egui::pos2(rect.left(), y), egui::Align2::LEFT_CENTER, icons::FOLDER, icons::font(18.0), TEXT_MUTED());
    let (x, font) = (rect.left() + 26.0, egui::FontId::proportional(13.5));
    let shown = crate::truncate_end_to_width(painter, &path, &font, (state.left() - 12.0 - x).max(40.0));
    painter.text(egui::pos2(x, y), egui::Align2::LEFT_CENTER, shown, font, TEXT_PRIMARY());
    crate::focus_ring(ui, &resp, 6.0);
    crate::scroll_to_focused(ui, &resp);
    resp.on_hover_text(&folder.path)
}

impl ProtonDriveNativeApp {
    /// Asks the daemon for one change to the backed-up folders; the others wait until it is done.
    pub(crate) fn send_backup(&mut self, route: &'static str, about: &str, working: String, body: serde_json::Value) {
        if self.backup.working.is_some() {
            return;
        }
        self.backup.working = Some(working);
        self.backup.error = None;
        let _ = self.tx.send(WorkerCommand::Backup { route, about: about.to_string(), body });
    }

    pub(crate) fn backup_done(&mut self, about: String, result: Result<(), String>) {
        self.backup.working = None;
        match result {
            Ok(()) => self.backup.rename = None,
            Err(error) => self.backup.error = Some((about, error)),
        }
        let _ = self.tx.send(WorkerCommand::RefreshAll);
    }

    pub(crate) fn resolve_backup_missing(&mut self, path: &str, action: &str, root: &str, names: &[String]) {
        let body = serde_json::json!({ "path": path, "action": action, "root": root, "names": names });
        self.send_backup("/backup/files-missing", path, "Working…".into(), body);
    }

    /// Home's card: each folder and how it is; a click on one opens the Backups page. Its problems are under Needs
    /// attention.
    pub(crate) fn render_backup_folders(&mut self, ui: &mut egui::Ui) {
        let mut open = false;
        card_frame().show(ui, |ui| {
            ui.set_min_width(ui.available_width());
            ui.label(RichText::new("Backed-up folders").font(crate::bold(13.0)).color(TEXT_MUTED()));
            ui.add_space(4.0);
            ui.spacing_mut().item_spacing.y = 2.0;
            for folder in folders(&self.status) {
                open |= folder_row(ui, folder).clicked();
            }
        });
        if open {
            self.open_tab(NavTab::Backups);
        }
    }

    /// One folder's problem under Needs attention.
    pub(crate) fn render_folder_problem(&mut self, ui: &mut egui::Ui, path: &str, problem: &FolderProblem) {
        let strong = |ui: &mut egui::Ui, text: &str| {
            ui.add(egui::Label::new(RichText::new(text).size(13.5).strong().color(TEXT_PRIMARY())).wrap());
        };
        home::attention_row(ui, |ui| match problem {
            FolderProblem::Missing(missing) => self.render_backup_missing(ui, path, missing),
            FolderProblem::Failed(n) => strong(ui, &failed_text(path, *n)),
            FolderProblem::HeldNames(n) => strong(ui, &held_names_text(path, *n)),
            FolderProblem::Stopped(why) => {
                strong(ui, &format!("{} isn't syncing", shown_folder(path)));
                ui.add_space(2.0);
                ui.add(egui::Label::new(RichText::new(why).size(12.5).color(TEXT_MUTED())).wrap());
                ui.add_space(8.0);
                let name = format!("Show {} in Backups", folder_name(path));
                if action_button_named(ui, ButtonKind::Secondary, None, "Show in Backups", &name, 30.0).clicked() {
                    self.open_tab(NavTab::Backups);
                }
            }
        });
    }

    fn render_backup_missing(&mut self, ui: &mut egui::Ui, path: &str, missing: &FilesMissing) {
        ui.add(egui::Label::new(RichText::new(&missing.message).size(13.5).strong().color(TEXT_PRIMARY())).wrap());
        ui.add_space(2.0);
        let detail = format!(
            "{} missing. This folder waits for them to come back and syncs nothing meanwhile. The others go on.",
            crate::missing_names(missing)
        );
        ui.add(egui::Label::new(RichText::new(detail).size(12.5).color(TEXT_MUTED())).wrap());
        if let Some((_, error)) = self.backup.error.as_ref().filter(|(about, _)| about == path) {
            ui.add_space(2.0);
            ui.add(egui::Label::new(RichText::new(error).size(12.5).color(DANGER_TEXT())).wrap());
        }
        ui.add_space(8.0);
        let can = self.daemon_online && self.backup.working.is_none();
        let (mut again, mut delete) = (false, false);
        ui.add_enabled_ui(can, |ui| {
            ui.horizontal_wrapped(|ui| {
                let hint = "Puts them back from Proton Drive. Nothing is deleted.";
                let button = action_button(ui, ButtonKind::Primary, Some(icons::KEEP_REMOTE), "Download them again", 32.0);
                ui.ctx().accesskit_node_builder(button.id, |node| node.set_description(hint));
                again = button.on_hover_text(hint).on_disabled_hover_text(hint).clicked();
                ui.add_space(4.0);
                let hint = "Asks first. While they are missing, nothing is deleted in Proton Drive.";
                let button = action_button(ui, ButtonKind::DangerLabel, Some(icons::TRASH), "Delete them from Proton Drive too", 32.0);
                ui.ctx().accesskit_node_builder(button.id, |node| node.set_description(hint));
                delete = button.on_hover_text(hint).on_disabled_hover_text(hint).clicked();
            });
        });
        if again && can {
            self.resolve_backup_missing(path, DOWNLOAD_AGAIN, &missing.root, &missing.names);
        }
        if delete && can {
            self.pending_confirm = Some(PendingConfirm::BackupDeleteMissing {
                path: path.to_string(),
                root: missing.root.clone(),
                names: missing.names.clone(),
                items: missing.items,
            });
        }
    }

    /// The Backups page: this computer's name, then each folder with Open in Files and Remove…, and Add a folder…
    pub(crate) fn render_backups(&mut self, ui: &mut egui::Ui) {
        egui::ScrollArea::vertical().id_salt("backups_scroll").auto_shrink([false, false]).show(ui, |ui| {
            egui::Frame::NONE.inner_margin(crate::SCROLL_GUTTER).show(ui, |ui| {
                let offline = (!self.daemon_online)
                    .then(|| home::status_summary(&self.status, false, self.initial_connecting, 0, home::now_ms()).headline);
                let Some(folders) = self.status.backups.clone() else {
                    card_frame().show(ui, |ui| {
                        ui.set_min_width(ui.available_width());
                        note(ui, offline.as_deref().unwrap_or(OLDER_SERVICE));
                    });
                    return;
                };
                if self.this_computer() != self.backup.rename_of {
                    self.backup.rename = None; // Typed for another account's computer, or for one that is gone
                }
                let can = self.daemon_online && self.backup.working.is_none();
                if let Some(computer) = self.status.computer.clone() {
                    self.render_computer_card(ui, &computer, can);
                    ui.add_space(14.0);
                }
                let waits = offline.or_else(|| (!self.status.logged_in).then(|| SIGN_IN_FIRST.to_string()));
                self.render_folders_card(ui, &folders, waits.as_deref(), can);
            });
        });
    }

    fn render_computer_card(&mut self, ui: &mut egui::Ui, computer: &str, can: bool) {
        let mut save = false;
        card_frame().show(ui, |ui| {
            ui.set_min_width(ui.available_width());
            save = self.render_computer_name(ui, computer, can);
            if self.backup.working.as_deref() == Some(RENAMING) {
                ui.add_space(8.0);
                crate::working_line(ui, RENAMING);
            }
            if let Some((_, error)) = self.backup.error.as_ref().filter(|(about, _)| about.is_empty()) {
                ui.add_space(8.0);
                ui.add(egui::Label::new(RichText::new(error).size(12.5).color(DANGER_TEXT())).wrap());
            }
        });
        if save {
            let name = self.backup.rename.clone().unwrap_or_default();
            self.send_backup("/backup/rename", "", RENAMING.into(), serde_json::json!({ "name": name.trim() }));
        }
    }

    /// `waits`: why nothing can be added now, if so.
    fn render_folders_card(&mut self, ui: &mut egui::Ui, folders: &[BackupFolder], waits: Option<&str>, can: bool) {
        let (mut remove, mut add) = (None, false);
        let problems = problems(&self.status);
        card_frame().show(ui, |ui| {
            ui.set_min_width(ui.available_width());
            if folders.is_empty() {
                home::card_title(ui, EMPTY_TITLE);
                ui.add_space(4.0);
                note(ui, EMPTY_HOW);
            } else {
                settings::card_heading(
                    ui,
                    "Backed-up folders",
                    Some("Other folders, such as Documents, synced both ways with Proton Drive"),
                    Some("They stay where they are on this computer. In Proton Drive they are under Computers, in this computer's name. What you change or delete in one place changes in the other."),
                );
            }
            if let Some(waits) = waits {
                ui.add_space(8.0);
                note(ui, waits);
            }
            ui.add_space(10.0);
            for folder in folders {
                let state = folder_state(folder).0;
                let width = |label| crate::action_button_width(ui, None, label);
                let buttons_w = width(OPEN_IN_FILES) + width("Remove…") + ui.spacing().item_spacing.x;
                let path = shown_folder(&folder.path);
                // Beside the buttons, the path has the room they leave: two are more than a row keeps for its control
                let shown = if ui.available_width() < settings::STACKED_BELOW {
                    path.clone()
                } else {
                    let room = ui.available_width() - buttons_w - settings::CONTROL_GAP - 2.0 * ui.spacing().item_spacing.x;
                    crate::truncate_end_to_width(ui.painter(), &path, &egui::FontId::proportional(settings::LABEL_SIZE), room)
                };
                let label = settings::setting_row(ui, &shown, Some(&state), None, |ui| {
                    let (open_name, remove_name) =
                        (format!("Open {} in Files", folder_name(&folder.path)), format!("Remove {} from backup…", folder_name(&folder.path)));
                    // Left to right for the Tab key too, wherever the row puts them
                    ui.allocate_ui_with_layout(Vec2::new(buttons_w, 30.0), egui::Layout::left_to_right(Align::Center), |ui| {
                        if action_button_named(ui, ButtonKind::Secondary, None, OPEN_IN_FILES, &open_name, 30.0).clicked() {
                            home::open_in_files(Path::new(&folder.path));
                        }
                        let button = ui
                            .add_enabled_ui(can, |ui| action_button_named(ui, ButtonKind::Secondary, None, "Remove…", &remove_name, 30.0))
                            .inner;
                        if button.clicked() {
                            remove = Some(folder.path.clone());
                        }
                        button
                    })
                    .inner
                });
                if shown != path {
                    ui.ctx().accesskit_node_builder(label.id, |node| node.set_value(path.as_str()));
                    label.on_hover_text(&path);
                }
                for (_, problem) in problems.iter().filter(|(path, _)| *path == folder.path) {
                    note(ui, &problem_text(&folder.path, problem));
                }
                ui.add_space(settings::ROW_GAP);
            }
            ui.add_space(4.0);
            let kind = if folders.is_empty() { ButtonKind::Primary } else { ButtonKind::Secondary };
            add = ui
                .add_enabled_ui(can && self.status.logged_in, |ui| {
                    action_button(ui, kind, Some(icons::FOLDER_OPEN), "Add a folder…", 32.0).clicked()
                })
                .inner;
            if let Some(working) = self.backup.working.as_deref().filter(|working| *working != RENAMING) {
                ui.add_space(8.0);
                crate::working_line(ui, working);
            }
            if let Some((_, error)) = self.backup.error.as_ref().filter(|(about, _)| !about.is_empty()) {
                ui.add_space(8.0);
                ui.add(egui::Label::new(RichText::new(error).size(12.5).color(DANGER_TEXT())).wrap());
            }
        });
        if let Some(path) = remove {
            self.pending_confirm = Some(PendingConfirm::BackupRemove { path });
        }
        if add {
            // Off the UI thread: the picker stays open as long as the user likes
            self.backup.working = Some("Choose a folder…".into());
            self.backup.error = None;
            let _ = self.tx.send(WorkerCommand::BackupPick);
        }
    }

    /// Settings' one line about them: 0.3.0 had them there, and its notes say so.
    pub(crate) fn render_backups_link_card(&mut self, ui: &mut egui::Ui) {
        let mut open = false;
        card_frame().show(ui, |ui| {
            ui.set_min_width(ui.available_width());
            let hint = "Other folders, such as Documents, synced both ways. They have a page of their own.";
            settings::setting_row(ui, "Backed-up folders", Some(hint), None, |ui| {
                let button = action_button(ui, ButtonKind::Secondary, None, "Show Backups", 32.0);
                open = button.clicked();
                button
            });
        });
        if open {
            self.open_tab(NavTab::Backups);
        }
    }

    fn this_computer(&self) -> Option<(Option<String>, String)> {
        let account = self.status.account.as_ref().map(|account| account.email.clone());
        self.status.computer.clone().map(|name| (account, name))
    }

    /// The row with this computer's name, or the field to change it. Whether the new name is to be saved.
    fn render_computer_name(&mut self, ui: &mut egui::Ui, computer: &str, can: bool) -> bool {
        let Some(mut typed) = self.backup.rename.take() else {
            let mut open = false;
            settings::setting_row(ui, "This computer's name", Some("In Proton Drive, under Computers"), None, |ui| {
                let button = ui
                    .add_enabled_ui(can && self.status.logged_in, |ui| {
                        action_button_named(ui, ButtonKind::Secondary, None, "Rename…", "Rename this computer…", 30.0)
                    })
                    .inner;
                open = button.clicked();
                ui.add_space(6.0);
                ui.add(egui::Label::new(RichText::new(computer).size(13.5).color(TEXT_PRIMARY())).truncate());
                button
            });
            if open {
                self.backup.rename = Some(computer.to_string());
                self.backup.rename_of = self.this_computer();
            }
            return false;
        };
        let (mut save, mut cancel) = (false, false);
        ui.label(RichText::new("This computer's name").size(13.5).color(TEXT_PRIMARY()));
        ui.add_space(4.0);
        ui.horizontal(|ui| {
            let buttons_w = crate::action_button_width(ui, None, "Save") + crate::action_button_width(ui, None, "Cancel");
            let field_w = (ui.available_width() - buttons_w - 24.0).clamp(120.0, 320.0);
            let field = ui.add_enabled(
                can,
                egui::TextEdit::singleline(&mut typed)
                    .background_color(BG_INPUT())
                    .desired_width(field_w - 8.0)
                    .min_size(Vec2::new(field_w, 32.0))
                    .vertical_align(Align::Center),
            );
            crate::scroll_to_focused(ui, &field);
            ui.ctx().accesskit_node_builder(field.id, |node| node.set_label("This computer's name"));
            let entered = field.lost_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter));
            let ready = can && !typed.trim().is_empty() && typed.trim() != computer;
            let clicked = ui.add_enabled_ui(ready, |ui| home::primary_button(ui, "Save", 32.0).clicked()).inner;
            save = ready && (clicked || entered);
            cancel = home::secondary_button(ui, "Cancel", 32.0).clicked();
        });
        self.backup.rename = (!cancel).then_some(typed);
        save
    }
}
