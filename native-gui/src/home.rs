//! Home: the sync's status in plain words, what needs the user, what is moving, and the drive.

use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use eframe::egui::{self, Align, Color32, CornerRadius, Frame, Layout, Margin, RichText, ScrollArea, Stroke, Vec2};

use crate::icons;
use crate::backups::{self, FolderProblem};
use crate::{
    action_button, action_button_if_named, action_button_named, card_frame, decoration, drive_status_line, files_safe_hint,
    format_bytes, offers_mount_again, render_transfer_line, shown_folder, spawn_reaped, AccountInfo, ActiveTransfer, ButtonKind,
    ConflictRecord, CutShortItem, DaemonStatus, NameHoldItem, ProtonDriveNativeApp, VfsStatus, WorkerCommand, BG_CARD_ALT,
    BORDER_SUBTLE, DANGER_TEXT, PROTON_PURPLE, PROTON_PURPLE_TEXT, SCREENSHOT_MODE, SUCCESS_TEXT, TEXT_MUTED, TEXT_PRIMARY,
    WARNING_LINE, WARNING_SOFT, WARNING_TEXT,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tone {
    Ok,
    Busy,
    Paused,
    Attention,
    Offline,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StatusSummary {
    pub headline: String,
    pub detail: Option<String>,
    pub tone: Tone,
}

fn summary(headline: impl Into<String>, detail: Option<String>, tone: Tone) -> StatusSummary {
    StatusSummary { headline: headline.into(), detail, tone }
}

/// Whether the daemon has no account to sync with.
pub fn signed_out(status: &DaemonStatus) -> bool {
    !status.logged_in || status.state == "unauthenticated"
}

/// What the app says about the sync in a sentence, in the user's terms. Never echoes the daemon's own wording.
/// `connecting`: the app's first try at reaching the daemon isn't over yet.
/// Precedence: connecting or unreachable, signed out, paused, moving files, syncing, needs attention, stopped with no
/// reason given, up to date.
pub fn status_summary(status: &DaemonStatus, daemon_online: bool, connecting: bool, attention: usize, now_ms: i64) -> StatusSummary {
    if !daemon_online {
        if connecting {
            return summary("Connecting…", None, Tone::Busy);
        }
        return summary("Can't reach Proton Drive's background service", None, Tone::Offline);
    }
    if signed_out(status) {
        return summary("Signed out", Some("Sign in to sync your files".to_string()), Tone::Attention);
    }
    if status.state == "paused" || status.settings.paused {
        return summary(paused_headline(status.settings.paused_until, now_ms, local_offset_secs), None, Tone::Paused);
    }
    if status.vfs.as_ref().is_some_and(|v| v.reason.as_deref() == Some("moving")) {
        return summary("Moving files…", None, Tone::Busy);
    }
    if backups::syncing(status) {
        return summary(transfers_headline(&backups::all_transfers(status)), None, Tone::Busy);
    }
    if attention > 0 {
        let headline = if attention == 1 {
            "1 problem needs you".to_string()
        } else {
            format!("{attention} problems need you")
        };
        return summary(headline, Some("See Needs attention below".to_string()), Tone::Attention);
    }
    // An error the daemon gave no words for (with words, it is in Needs attention and counted above)
    if status.state == "error" {
        return summary("Sync stopped", Some("Check the log or try Sync now".to_string()), Tone::Attention);
    }
    if backups::waiting_for_room(status).is_some() {
        return summary("Waiting for disk space", Some("Everything else is up to date".to_string()), Tone::Attention);
    }
    let detail = match backups::keeps_changing(status) {
        Some((1, _)) => Some("Everything except 1 file that keeps changing".to_string()),
        Some((n, _)) => Some(format!("Everything except {n} files that keep changing")),
        None => status.last_sync_at.map(|at| format!("Last synced {}", ago(now_ms - at))),
    };
    summary("Up to date", detail, Tone::Ok)
}

/// What Home says of the computer's disk, if anything: that saves and opens are refused for room (#299, #343), and the
/// downloads that wait for it (#342).
fn disk_notice(status: &DaemonStatus) -> Option<String> {
    let waits = backups::waiting_for_room(status).map(|w| {
        let (files, are) = if w.items == 1 { ("file", "is") } else { ("files", "are") };
        format!("{} {files} ({}) {are} waiting to download until there's room.", w.items, crate::format_bytes(w.bytes))
    });
    let full = status.disk_full.as_ref().map(|_| {
        "Your computer's disk is almost full. Proton Drive keeps 5\u{a0}GB free on it, so files can't be saved to the drive or opened from it.".to_string()
    });
    match (full, waits) {
        (Some(full), Some(waits)) => Some(format!("{full} {waits}")),
        (None, Some(waits)) => Some(format!("{waits} Proton Drive keeps 5\u{a0}GB free on your computer's disk.")),
        (full, None) => full,
    }
}

/// What Home says of files an app keeps writing to as they upload (#702), if any.
fn changing_notice(status: &DaemonStatus) -> Option<String> {
    Some(match backups::keeps_changing(status)? {
        (1, name) => format!("{name} keeps changing while it uploads, so it uploads less often. Its latest version uploads once it stops changing."),
        (n, _) => format!("{n} files keep changing while they upload, so they upload less often. Their latest versions upload once they stop changing."),
    })
}

/// What moves, or that nothing does yet.
pub fn transfers_headline(transfers: &[ActiveTransfer]) -> String {
    if transfers.is_empty() {
        return "Checking for changes…".to_string();
    }
    let uploads = transfers.iter().filter(|t| t.direction == "upload").count();
    let downloads = transfers.iter().filter(|t| t.direction == "download").count();
    let verb = if uploads == transfers.len() {
        "Uploading"
    } else if downloads == transfers.len() {
        "Downloading"
    } else {
        "Syncing"
    };
    if transfers.len() == 1 {
        let name = transfers[0].rel_path.rsplit('/').next().unwrap_or("");
        if name.is_empty() {
            format!("{verb} 1 file")
        } else {
            format!("{verb} {name}")
        }
    } else {
        format!("{verb} {} files", transfers.len())
    }
}

/// "just now", "2 min ago", "2 h ago", "3 days ago"; a negative (future) time reads as "just now".
pub fn ago(ms: i64) -> String {
    let secs = ms / 1000;
    if secs < 60 {
        "just now".to_string()
    } else if secs < 3600 {
        format!("{} min ago", secs / 60)
    } else if secs < 86_400 {
        format!("{} h ago", secs / 3600)
    } else if secs / 86_400 == 1 {
        "1 day ago".to_string()
    } else {
        format!("{} days ago", secs / 86_400)
    }
}

/// One thing that needs the user, in the order the home screen lists them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Attention {
    /// Signed in to another Proton account than the records are of: nothing syncs until the user chooses (#35)
    AccountMismatch,
    Conflict { id: u64, rel_path: String },
    /// A file the disk guard cut short, which the daemon holds back until the user decides (#300): one row each up to
    /// `CUT_SHORT_ROWS`
    CutShort(CutShortItem),
    /// More than `CUT_SHORT_ROWS` of them: one row for all, which Show them opens into one row each
    /// `count` is what the daemon's status says (the tray counts from it); `items` is what has been listed so far
    CutShortMany { count: usize, items: Vec<CutShortItem> },
    /// A copy kept here after a collaborator renamed its item in Proton Drive to a name this computer can't use, which
    /// the daemon holds back until the user decides (#541)
    NameHeld(NameHoldItem),
    FilesMissing,
    DriveNotMounted { message: String, can_mount: bool },
    StoppedMove,
    FailedItems(u64),
    LastError(String),
    /// Something about a backed-up folder, by its path (#514)
    BackupFolder { path: String, problem: FolderProblem },
}

/// Every problem the user can act on, each once: another account's records (first, as nothing syncs until it is
/// settled), files missing, stopped move, drive not mounted, unresolved conflicts by id, failed items, last error (only
/// when neither another account nor missing files explains it: the daemon sets it to say so), then each backed-up
/// folder's (#514).
///
/// A stopped move is listed whenever the daemon reports one with something to do or say about it, whatever the drive
/// is doing now: it attaches the move to a drive mounted (or ejected) again since the move failed. An unmounted virtual
/// drive is listed too unless the move explains it or it is still starting or moving files.
pub fn attention_items(
    status: &DaemonStatus,
    conflicts: &[ConflictRecord],
    cut_short: &[CutShortItem],
    name_holds: &[NameHoldItem],
) -> Vec<Attention> {
    let mut items = Vec::new();
    if status.account_mismatch.is_some() {
        items.push(Attention::AccountMismatch);
    }
    if status.files_missing.is_some() {
        items.push(Attention::FilesMissing);
    }
    if let Some(v) = &status.vfs {
        let reason = v.reason.as_deref();
        let move_to_act_on = v.drive_move.as_ref().is_some_and(|m| {
            !m.actions.is_empty() || m.error.as_deref().is_some_and(|e| !e.trim().is_empty())
        });
        if move_to_act_on || reason == Some("move-failed") {
            items.push(Attention::StoppedMove);
        }
        if v.mode == "virtual" && !v.mounted && !matches!(reason, Some("move-failed" | "starting" | "moving")) {
            items.push(Attention::DriveNotMounted {
                message: drive_status_line(v, &status.sync_dir),
                can_mount: offers_mount_again(v),
            });
        }
    }
    let mut open: Vec<&ConflictRecord> = conflicts.iter().filter(|c| c.resolved == 0).collect();
    open.sort_by_key(|c| c.id);
    items.extend(open.into_iter().map(|c| Attention::Conflict { id: c.id, rel_path: c.local_rel_path.clone() }));
    // How many are held is what the status says, as the tray counts them; the list says which
    let held = usize::try_from(status.stats.cut_short_files).unwrap_or(usize::MAX);
    if held > CUT_SHORT_ROWS {
        items.push(Attention::CutShortMany { count: held, items: cut_short.to_vec() });
    } else {
        items.extend(cut_short.iter().take(held).cloned().map(Attention::CutShort));
    }
    // As many as the status counts, as for the files cut short: one listed before a decision isn't shown after it
    let name_held = usize::try_from(status.stats.name_holds).unwrap_or(usize::MAX);
    items.extend(name_holds.iter().take(name_held).cloned().map(Attention::NameHeld));
    if status.stats.error_items > 0 {
        items.push(Attention::FailedItems(status.stats.error_items));
    }
    // A storage disk that isn't there is the drive's row above, and the reason nothing syncs (#685)
    let disk_gone = status.vfs.as_ref().is_some_and(|v| v.reason.as_deref() == Some("storage-unavailable"));
    if status.files_missing.is_none() && status.account_mismatch.is_none() && !disk_gone {
        if let Some(e) = status.last_error.as_deref().filter(|e| !e.trim().is_empty()) {
            items.push(Attention::LastError(e.to_string()));
        }
    }
    items.extend(backups::problems(status).into_iter().map(|(path, problem)| Attention::BackupFolder { path, problem }));
    items
}

/// How many held files Needs attention lists one by one; more are one row for all of them.
pub const CUT_SHORT_ROWS: usize = 3;

/// How many held files Show them lays out at once before capping with "and N more" (#333).
pub const CUT_SHORT_EXPANDED_SHOWN: usize = 50;

/// "and N more" under the expanded cut-short list when there are more than `CUT_SHORT_EXPANDED_SHOWN`.
pub fn more_cut_short(total: usize) -> Option<String> {
    (total > CUT_SHORT_EXPANDED_SHOWN).then(|| format!("and {} more", total - CUT_SHORT_EXPANDED_SHOWN))
}

/// Whether a status refresh asks for the held files again: when the daemon came back, when their count differs from
/// what it was when they were last asked for, and on every refresh while they are few enough to have a row each (1 to
/// CUT_SHORT_ROWS), as the conflicts are: a load that failed, or a file renamed or replaced by another at the same
/// count, would otherwise leave those rows missing or stale. Above that, one summary row counts them by the status, and
/// they are asked for once per count (asked for, not answered: a load that keeps failing is not retried on every
/// refresh; a later change of the count, or a decision, asks again).
pub fn should_reload_cut_short(was_offline: bool, count_when_last_asked: u64, new_count: u64) -> bool {
    was_offline || count_when_last_asked != new_count || (1..=CUT_SHORT_ROWS as u64).contains(&new_count)
}

/// The first line of a held file's row: its name in bold, then why it is held.
pub fn cut_short_title(name: &str) -> (String, &'static str) {
    (name.to_string(), " wasn't fully written: your computer's disk was nearly full.")
}

/// The second line of a held file's row: what is true of the file in Proton Drive.
pub fn cut_short_detail(existing: bool) -> &'static str {
    if existing {
        "Proton Drive still has the version from before."
    } else {
        "It hasn't been uploaded."
    }
}

/// The summary row's words: how many, in bold, then why they are held.
pub fn cut_short_summary(n: usize) -> (String, &'static str) {
    (format!("{n} files"), " weren't fully written: your computer's disk was nearly full.")
}

/// The first line of a held copy's row (#541): its name in bold, then why it is held.
pub const NAME_HOLD_WHY: &str = " was renamed in Proton Drive to a name this computer can't use.";

/// The second line of a held copy's row: what became of it, and what can be done.
pub const NAME_HOLD_DETAIL: &str =
    "Your copy is still here and hasn't been uploaded. Upload it as a new item, or keep it only on this computer.";

/// Whether Put back all is offered: only an existing file has a Proton Drive version to put back.
pub fn offers_put_back(items: &[CutShortItem]) -> bool {
    items.iter().any(|i| i.existing)
}

/// Whether a status refresh asks for the conflicts again: when the daemon came back, when the count of unresolved
/// ones changed, and on every refresh while one is open on either side, so that one resolved and another new between
/// two polls (the same count) is not missed.
pub fn should_reload_conflicts(was_offline: bool, old_unresolved: u64, new_unresolved: u64, listed_open: usize) -> bool {
    was_offline || old_unresolved != new_unresolved || new_unresolved > 0 || listed_open > 0
}

const WEEKDAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/// The local day (days since 1970-01-01 by the local calendar) and the seconds into it, of a time in epoch ms, local
/// time being `offset` seconds east of UTC.
pub(crate) fn local_day_and_secs(ms: i64, offset: i64) -> (i64, i64) {
    let secs = ms.div_euclid(1000) + offset;
    (secs.div_euclid(86_400), secs.rem_euclid(86_400))
}

/// How many seconds east of UTC local time is at a time in epoch ms (the machine's time zone, summer time included).
pub fn local_offset_secs(ms: i64) -> i64 {
    let t = ms.div_euclid(1000) as libc::time_t;
    // SAFETY: localtime_r only writes the tm it is given, and reads t
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    if unsafe { libc::localtime_r(&t, &mut tm) }.is_null() {
        return 0;
    }
    tm.tm_gmtoff
}

/// The Home headline while paused (#205), as the tray says it (linux/tray paused_line): "Paused until 15:00" when the
/// pause ends today, "Paused until tomorrow 08:00", "Paused until Mon 08:00" on a later day; "Paused" with no end.
/// `offset_at` gives local time's offset from UTC (seconds east) at a time in epoch ms (local_offset_secs).
pub fn paused_headline(until: Option<i64>, now_ms: i64, offset_at: impl Fn(i64) -> i64) -> String {
    let Some(until) = until else {
        return "Paused".to_string();
    };
    let (day, secs) = local_day_and_secs(until, offset_at(until));
    let (today, _) = local_day_and_secs(now_ms, offset_at(now_ms));
    let clock = format!("{:02}:{:02}", secs / 3600, secs % 3600 / 60);
    match day - today {
        ..=0 => format!("Paused until {clock}"),
        1 => format!("Paused until tomorrow {clock}"),
        // 1970-01-01 was a Thursday
        _ => format!("Paused until {} {clock}", WEEKDAYS[(day + 4).rem_euclid(7) as usize]),
    }
}

/// Tomorrow at 08:00 local time, in epoch ms: by the offset that holds then (a clock change overnight is allowed for).
pub fn tomorrow_at_eight(now_ms: i64, offset_at: impl Fn(i64) -> i64) -> i64 {
    let (today, _) = local_day_and_secs(now_ms, offset_at(now_ms));
    let local_secs = (today + 1) * 86_400 + 8 * 3600;
    let guess = (local_secs - offset_at(now_ms)) * 1000;
    (local_secs - offset_at(guess)) * 1000
}

/// What Home's Pause offers (#205).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PauseChoice {
    Hour,
    Tomorrow,
    UntilResumed,
}

impl PauseChoice {
    pub const ALL: [PauseChoice; 3] = [PauseChoice::Hour, PauseChoice::Tomorrow, PauseChoice::UntilResumed];

    pub fn label(self) -> &'static str {
        match self {
            PauseChoice::Hour => "For 1 hour",
            PauseChoice::Tomorrow => "Until tomorrow",
            PauseChoice::UntilResumed => "Until I resume",
        }
    }

    /// When the pause ends (epoch ms), None until resumed.
    pub fn until(self, now_ms: i64, offset_at: impl Fn(i64) -> i64) -> Option<i64> {
        match self {
            PauseChoice::Hour => Some(now_ms + 3_600_000),
            PauseChoice::Tomorrow => Some(tomorrow_at_eight(now_ms, offset_at)),
            PauseChoice::UntilResumed => None,
        }
    }
}

/// The main button's label, and the `paused` it asks for: Resume when paused by the setting or the state.
pub fn pause_button(status: &DaemonStatus) -> (&'static str, bool) {
    if status.state == "paused" || status.settings.paused {
        ("Resume", false)
    } else {
        ("Pause", true)
    }
}

/// Whether the main button is the filled (primary) one: only Resume is. Pause looks like Sync now.
pub fn pause_button_is_primary(status: &DaemonStatus) -> bool {
    !pause_button(status).1
}

/// How the drive is shown, under its location.
pub fn drive_kind(vfs: Option<&VfsStatus>) -> &'static str {
    match vfs {
        Some(v) if v.reason.as_deref() == Some("moving") => "Moving files…",
        Some(v) if v.reason.as_deref() == Some("starting") => "Starting the virtual drive…",
        Some(v) if v.mode == "virtual" && v.mounted => "Virtual drive · mounted",
        Some(v) if v.mode == "virtual" => "Virtual drive · not mounted",
        _ => "Plain folder",
    }
}

/// Pure lexical check for the folder holding a conflict's file (no filesystem I/O, safe to call per frame). Returns
/// `None` if `sync_dir` is empty or contains NUL, or `rel_path` could lead outside `sync_dir` (#543).
fn conflict_folder_lexical(sync_dir: &str, rel_path: &str) -> Option<std::path::PathBuf> {
    if sync_dir.trim().is_empty() || sync_dir.contains('\0') || rel_path.is_empty() || rel_path.contains('\0') {
        return None;
    }
    if rel_path.starts_with('/') || rel_path.ends_with('/') {
        return None;
    }
    if rel_path.split('/').any(|part| part.is_empty() || part == "." || part == "..") {
        return None;
    }
    let root = std::path::Path::new(sync_dir);
    let file = root.join(rel_path);
    let folder = file.parent().map_or_else(|| root.to_path_buf(), std::path::Path::to_path_buf);
    if !folder.starts_with(root) {
        return None;
    }
    Some(folder)
}

/// The folder holding a conflict's file, which Show in Files opens on click. Returns `None` if `sync_dir` is empty or
/// `rel_path` could lead outside `sync_dir` (including through a symlink—even a broken or looping one—on disk) (#543).
pub fn conflict_folder(sync_dir: &str, rel_path: &str) -> Option<std::path::PathBuf> {
    let folder = conflict_folder_lexical(sync_dir, rel_path)?;
    let root = std::path::Path::new(sync_dir);
    if let Ok(real_root) = root.canonicalize() {
        let mut probe = folder.as_path();
        while probe != root {
            if let Ok(real_probe) = probe.canonicalize() {
                if !real_probe.starts_with(&real_root) {
                    return None;
                }
                break;
            }
            if probe.symlink_metadata().is_ok_and(|m| m.file_type().is_symlink()) {
                return None;
            }
            let Some(parent) = probe.parent() else { break };
            probe = parent;
        }
    }
    Some(folder)
}

fn file_name(rel_path: &str) -> &str {
    rel_path.rsplit('/').next().unwrap_or(rel_path)
}

/// What happened to a conflict's file, by its name (its path is in the tooltip). Unresolved conflicts only exist under
/// the "ask me" strategy: the daemon queued the file for the user and kept nothing twice yet.
#[cfg(test)]
pub fn conflict_title(rel_path: &str) -> String {
    conflict_title_for(file_name(rel_path))
}

fn conflict_title_for(display_name: &str) -> String {
    format!("Changed here and in Proton Drive: {display_name}")
}

/// Basenames that appear under more than one relative path in Needs attention, so rows and button names
/// disambiguate them with their relative path instead of colliding on the bare file name (#356).
fn colliding_basenames<'a>(attention: &'a [Attention]) -> std::collections::HashSet<&'a str> {
    let mut seen: std::collections::HashMap<&'a str, &'a str> = std::collections::HashMap::new();
    let mut dupes = std::collections::HashSet::new();
    let mut visit = |path: &'a str| {
        let name = file_name(path);
        if let Some(&prev) = seen.get(name) {
            if prev != path {
                dupes.insert(name);
            }
        } else {
            seen.insert(name, path);
        }
    };
    for item in attention {
        match item {
            Attention::Conflict { rel_path, .. } => visit(rel_path),
            Attention::CutShort(cs) => visit(&cs.rel_path),
            Attention::NameHeld(nh) => visit(&nh.rel_path),
            Attention::CutShortMany { items, .. } => {
                for cs in items.iter().take(CUT_SHORT_EXPANDED_SHOWN) {
                    visit(&cs.rel_path);
                }
            }
            _ => {}
        }
    }
    dupes
}

fn attention_display_name<'a>(rel_path: &'a str, colliding: &std::collections::HashSet<&str>) -> &'a str {
    let name = file_name(rel_path);
    if colliding.contains(name) { rel_path } else { name }
}

/// One way to resolve a conflict: what it asks the daemon for, its button and what its hover text says it does.
pub struct ConflictChoice {
    pub icon: &'static str,
    pub choice: &'static str,
    pub label: &'static str,
    pub hint: &'static str,
}

/// The choices in the order shown: Keep Both first, as the main one, since it replaces nothing.
pub const CONFLICT_CHOICES: [ConflictChoice; 3] = [
    ConflictChoice {
        icon: icons::KEEP_BOTH,
        choice: "keep-both",
        label: "Keep Both",
        hint: "Keep both versions: this computer's is saved as a renamed copy next to the Proton Drive version",
    },
    ConflictChoice {
        icon: icons::KEEP_LOCAL,
        choice: "keep-local",
        label: "Keep Local",
        hint: "Use this computer's version: replaces the one in Proton Drive",
    },
    ConflictChoice {
        icon: icons::KEEP_REMOTE,
        choice: "keep-remote",
        label: "Keep Remote",
        hint: "Use the Proton Drive version: replaces the one on this computer",
    },
];

/// Files and folders: the count is of both (#805)
pub fn failed_items_text(n: u64) -> String {
    if n == 1 {
        "1 item couldn't sync".to_string()
    } else {
        format!("{n} items couldn't sync")
    }
}

/// How many transfers In progress lists before "N more".
pub const IN_PROGRESS_SHOWN: usize = 5;

/// "N more" under the transfers listed, when there are more than `IN_PROGRESS_SHOWN`.
pub fn more_transfers(total: usize) -> Option<String> {
    (total > IN_PROGRESS_SHOWN).then(|| format!("{} more", total - IN_PROGRESS_SHOWN))
}

/// The account's storage: "X of Y", how full the bar is, and Drive's share for the tooltip.
#[derive(Clone, Debug, PartialEq)]
pub struct Storage {
    pub text: String,
    pub fraction: f32,
    pub tooltip: String,
}

/// None without the account's usage (signed out, or an older daemon) or a quota.
pub fn storage(account: Option<&AccountInfo>) -> Option<Storage> {
    let a = account.filter(|a| a.max_space > 0)?;
    Some(Storage {
        text: format!("{} of {}", format_bytes(a.used_space), format_bytes(a.max_space)),
        fraction: (a.used_space as f64 / a.max_space as f64).clamp(0.0, 1.0) as f32,
        tooltip: format!("Drive uses {}", format_bytes(a.used_drive_space)),
    })
}

/// Home's storage row: "3.0 GB used · 507.0 GB free of 510.0 GB". None without a quota.
pub fn storage_line(account: Option<&AccountInfo>) -> Option<String> {
    let a = account.filter(|a| a.max_space > 0)?;
    Some(format!(
        "{} used · {} free of {}",
        format_bytes(a.used_space),
        format_bytes(a.max_space.saturating_sub(a.used_space)),
        format_bytes(a.max_space)
    ))
}

/// What the row says on hover: Drive's share, the rest being the account's other apps. None without a quota.
pub fn storage_hover(account: Option<&AccountInfo>) -> Option<String> {
    let a = account.filter(|a| a.max_space > 0)?;
    Some(format!("Drive uses {} of it; the rest is your other Proton apps", format_bytes(a.used_drive_space)))
}

/// A usage bar, 4 pt high and as wide as there is room: its `track`, filled with `fraction` of it in `fill` (at least a
/// dot, so that a little use still shows). The sidebar's meter and the account menu share it.
pub(crate) fn usage_bar(ui: &mut egui::Ui, fraction: f32, fill: Color32, track: Color32) -> egui::Response {
    let (rect, resp) = ui.allocate_exact_size(egui::vec2(ui.available_width(), 4.0), egui::Sense::hover());
    ui.painter().rect_filled(rect, egui::CornerRadius::same(2), track);
    if fraction > 0.0 {
        let used = egui::Rect::from_min_size(rect.min, egui::vec2((rect.width() * fraction).max(rect.height()), rect.height()));
        ui.painter().rect_filled(used, egui::CornerRadius::same(2), fill);
    }
    resp
}

/// A state's colour, for its glyph and its headline alike (R22): the spec's colour for the glyph (green, purple, amber,
/// red, grey), in the shade words take, so that the headline reads on the card (R21).
pub(crate) fn tone_color(tone: Tone) -> Color32 {
    match tone {
        Tone::Ok => SUCCESS_TEXT(),
        Tone::Busy => PROTON_PURPLE_TEXT(),
        Tone::Paused => WARNING_TEXT(),
        Tone::Attention => DANGER_TEXT(),
        Tone::Offline => TEXT_MUTED(),
    }
}

/// The status card's arrows, while the sync is busy, turn once in this many seconds (#345)
pub(crate) const TURN_SECONDS: f64 = 1.5;
/// How often the app draws while the arrows turn: about 30 frames a second, smooth enough for a slow turn
pub(crate) const TURN_FRAME: Duration = Duration::from_millis(33);

/// Whether the desktop lets apps move things: GNOME's Reduce animation (`enable-animations` false) keeps the arrows
/// still. Read when the app starts and with each refresh, as the theme is.
static MOTION_ALLOWED: AtomicBool = AtomicBool::new(true);

/// Reads the desktop's Reduce animation into `MOTION_ALLOWED`.
pub(crate) fn detect_motion_allowed() {
    let out = Command::new("gsettings").args(["get", "org.gnome.desktop.interface", "enable-animations"]).output();
    let answer = out.ok().filter(|o| o.status.success()).map(|o| String::from_utf8_lossy(&o.stdout).into_owned());
    MOTION_ALLOWED.store(motion_allowed_from(answer.as_deref()), Ordering::Relaxed);
}

/// Whether gsettings' answer for `enable-animations` lets apps move things: only "false" stops them, so a desktop
/// without the setting moves, as GNOME does by default.
fn motion_allowed_from(answer: Option<&str>) -> bool {
    answer.is_none_or(|a| a.trim() != "false")
}

/// Whether the status card's glyph turns: the sync's arrows, whenever the sync is busy (every state that shows them).
pub fn status_glyph_turns(summary: &StatusSummary) -> bool {
    summary.tone == Tone::Busy
}

/// Whether anything may move: not in a screenshot, which should look the same each time, nor with Reduce animation.
fn glyph_may_turn() -> bool {
    #[cfg(test)]
    if NO_MOTION.with(|s| s.get()) {
        return false;
    }
    MOTION_ALLOWED.load(Ordering::Relaxed) && !screenshot()
}

/// How far the arrows have turned `time` seconds into the app's run, in radians clockwise, within one turn.
pub fn turn_angle(time: f64) -> f32 {
    ((time / TURN_SECONDS).fract() * std::f64::consts::TAU) as f32
}

/// Where to paint a text that the renderer turns `angle` radians around its top left corner, for the point `centre`
/// (from that corner) to stay at `min + centre`, where it is when not turned.
fn turned_pos(min: egui::Pos2, centre: Vec2, angle: f32) -> egui::Pos2 {
    min + centre - egui::emath::Rot2::from_angle(angle) * centre
}

/// `decoration`, turned `angle` radians clockwise around the glyph's own middle, in the same place and size, so that
/// it turns without wobbling.
pub(crate) fn turning_decoration(ui: &mut egui::Ui, icon: &str, size: f32, color: Color32, angle: f32) -> egui::Response {
    let galley = ui.painter().layout_no_wrap(icon.to_owned(), icons::font(size), color);
    let (rect, response) = ui.allocate_exact_size(galley.size(), egui::Sense::hover());
    // The middle of the glyph's own shape, which needn't be the middle of its line's box
    let pos = turned_pos(rect.min, galley.mesh_bounds.center().to_vec2(), angle);
    ui.painter().add(egui::epaint::TextShape::new(pos, galley, color).with_angle(angle));
    response
}

/// Paints `icon` turned `angle` radians clockwise with the middle of its shape at `centre`, for a glyph that sits in
/// something of its own (a circle) rather than taking up room in a row.
pub(crate) fn paint_turned_glyph(painter: &egui::Painter, centre: egui::Pos2, icon: &str, size: f32, color: Color32, angle: f32) {
    let galley = painter.layout_no_wrap(icon.to_owned(), icons::font(size), color);
    let middle = galley.mesh_bounds.center().to_vec2();
    let pos = turned_pos(centre - middle, middle, angle);
    painter.add(egui::epaint::TextShape::new(pos, galley, color).with_angle(angle));
}

/// The angle for the arrows this frame. When they may move, it is how far they have turned, and the next frame is asked
/// for soon enough to look smooth (unless the window is minimized, which no one sees). Otherwise they are still and
/// nothing is asked for.
pub(crate) fn turning_angle(ui: &egui::Ui) -> f32 {
    if !glyph_may_turn() {
        return 0.0;
    }
    if !ui.ctx().input(|i| i.viewport().minimized == Some(true)) {
        ui.ctx().request_repaint_after(TURN_FRAME);
    }
    turn_angle(ui.input(|i| i.time))
}

/// The status card's glyph, one per state, in the headline's colour.
pub fn status_icon(summary: &StatusSummary) -> (&'static str, Color32) {
    let glyph = match summary.tone {
        Tone::Ok => icons::CHECK,
        Tone::Busy => icons::SYNC,
        Tone::Paused => icons::PAUSE,
        Tone::Attention => icons::WARNING,
        Tone::Offline => icons::OFFLINE,
    };
    (glyph, tone_color(summary.tone))
}

/// Opens a folder in the file manager; a screenshot opens nothing.
pub(crate) fn open_in_files(folder: &std::path::Path) {
    open_externally(folder.as_os_str(), screenshot());
}

/// Proton Drive on the web, and its trash: where a delete through the drive puts what was deleted (#201)
pub(crate) const PROTON_DRIVE_WEB_URL: &str = "https://drive.proton.me";
pub(crate) const PROTON_DRIVE_TRASH_URL: &str = "https://drive.proton.me/trash";
/// Proton Drive on the web: the account menu's item, and the name and hover of Settings' Web button
pub(crate) const OPEN_WEB: &str = "Open Proton Drive on the web";
/// What the trash's buttons say, on Home and in Settings' Account card; their hover says more (`trash_hover`)
pub(crate) const TRASH_BUTTON: &str = "Trash";
/// The trash's buttons' name for screen readers: the whole of what their short label stands for
pub(crate) const OPEN_TRASH: &str = "Open Proton Drive Trash";

/// What the trash button says on hover: it opens the web's trash, where deleted files wait, and from where they come
/// back to the sync folder when restored
pub(crate) fn trash_hover(sync_dir: &str) -> String {
    let folder = if sync_dir.is_empty() { "~/ProtonDrive".to_string() } else { shown_folder(sync_dir) };
    format!(
        "Open Proton Drive's trash on the web. Deleted files stay there until you empty the trash or restore them. \
         Restoring brings them back to {folder}."
    )
}

/// Opens a page in the default browser; a screenshot opens nothing.
pub(crate) fn open_in_browser(url: &str) {
    open_externally(std::ffi::OsStr::new(url), screenshot());
}

/// Whether the app only renders a screenshot. A test can say so for its own thread (AS_SCREENSHOT), as the global is
/// shared by tests running at once
pub(crate) fn screenshot() -> bool {
    #[cfg(test)]
    if AS_SCREENSHOT.with(|s| s.get()) {
        return true;
    }
    SCREENSHOT_MODE.load(Ordering::SeqCst)
}

/// The one way the app opens a folder or a page, with the desktop's own handler (xdg-open), except in a screenshot.
/// Tests see what would have been opened (LAUNCHED) instead of opening it.
pub(crate) fn open_externally(target: &std::ffi::OsStr, screenshot: bool) {
    if screenshot {
        return;
    }
    #[cfg(test)]
    LAUNCHED.with(|launched| launched.borrow_mut().push(target.to_string_lossy().into_owned()));
    #[cfg(not(test))]
    spawn_opener(target);
}

#[cfg_attr(test, allow(dead_code))]
fn spawn_opener(target: &std::ffi::OsStr) {
    let _ = spawn_reaped(Command::new("xdg-open").arg(target));
}

/// Opens a file with its default app; a screenshot opens nothing.
pub(crate) fn open_file(file: &std::path::Path) {
    open_externally(file.as_os_str(), screenshot());
}

/// Shows an item in the file manager, selected in its folder (the file manager's ShowItems), or, where no file manager
/// answers that, opens the folder it is in; a screenshot shows nothing. Tests see "show:<path>" in LAUNCHED (#94).
pub(crate) fn show_in_files(item: &std::path::Path) {
    if screenshot() {
        return;
    }
    #[cfg(test)]
    LAUNCHED.with(|launched| launched.borrow_mut().push(format!("show:{}", item.display())));
    #[cfg(not(test))]
    spawn_show_items(item.to_path_buf());
}

#[cfg_attr(test, allow(dead_code))]
fn spawn_show_items(item: std::path::PathBuf) {
    std::thread::spawn(move || {
        let shown = Command::new("dbus-send")
            .args([
                "--session",
                "--print-reply",
                "--dest=org.freedesktop.FileManager1",
                "/org/freedesktop/FileManager1",
                "org.freedesktop.FileManager1.ShowItems",
            ])
            .arg(format!("array:string:{}", crate::activity::file_uri(&item)))
            .arg("string:")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|status| status.success());
        if !shown {
            let folder = if item.is_dir() { item.as_path() } else { item.parent().unwrap_or(&item) };
            let _ = spawn_reaped(Command::new("xdg-open").arg(folder));
        }
    });
}

#[cfg(test)]
thread_local! {
    /// What open_externally would have opened, on this test's thread
    pub(crate) static LAUNCHED: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
    /// This test's thread renders as a screenshot does (see screenshot)
    pub(crate) static AS_SCREENSHOT: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// This test's thread renders as with the desktop's Reduce animation on (see glyph_may_turn)
    pub(crate) static NO_MOTION: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// A secondary (outlined) button, as wide as its label.
pub(crate) fn secondary_button(ui: &mut egui::Ui, label: &str, height: f32) -> egui::Response {
    action_button(ui, ButtonKind::Secondary, None, label, height)
}

/// A secondary button with `icon` (one of `icons::*`) before its label.
pub(crate) fn secondary_icon_button(ui: &mut egui::Ui, icon: &str, label: &str, height: f32) -> egui::Response {
    action_button(ui, ButtonKind::Secondary, Some(icon), label, height)
}

/// A primary button with `icon` before its label.
pub(crate) fn primary_icon_button(ui: &mut egui::Ui, icon: &str, label: &str, height: f32) -> egui::Response {
    action_button(ui, ButtonKind::Primary, Some(icon), label, height)
}

pub(crate) fn primary_button(ui: &mut egui::Ui, label: &str, height: f32) -> egui::Response {
    action_button(ui, ButtonKind::Primary, None, label, height)
}

const PAUSE_CHOICES_ID: &str = "pause_choices";
/// Needs attention's list at its tallest, before it scrolls
const ATTENTION_LIST_HEIGHT: f32 = 280.0;

/// Home's Pause choices (#205), in a small card under the Pause button (its right edges lined up), over an invisible
/// shield so that a click outside only closes them. The choice clicked, if one was.
fn pause_choices(ctx: &egui::Context, anchor: egui::Rect) -> Option<PauseChoice> {
    crate::click_shield(ctx, "pause_choices_shield", egui::Order::Foreground, None);
    let mut picked = None;
    egui::Area::new(egui::Id::new(PAUSE_CHOICES_ID))
        .order(egui::Order::Tooltip)
        .fixed_pos(anchor.right_bottom() + Vec2::new(0.0, 6.0))
        .pivot(egui::Align2::RIGHT_TOP)
        .show(ctx, |ui| {
            menu_frame().show(ui, |ui| {
                ui.spacing_mut().item_spacing.y = 2.0;
                for choice in PauseChoice::ALL {
                    if menu_item(ui, None, choice.label(), 168.0).clicked() {
                        picked = Some(choice);
                    }
                }
            });
        });
    picked
}

/// A small menu's card, floating over the window: Pause's choices, the account menu.
pub(crate) fn menu_frame() -> Frame {
    Frame::NONE
        .fill(crate::BG_CARD())
        .stroke(Stroke::new(1.0_f32, BORDER_SUBTLE()))
        .corner_radius(CornerRadius::same(10))
        .shadow(egui::Shadow { offset: [0, 6], blur: 18, spread: 0, color: Color32::from_rgba_unmultiplied(0, 0, 0, 90) })
        .inner_margin(Margin::same(6))
}

/// Whether a click landed on the Pause choices, as last drawn. Takes their place rather than the context: it is read
/// inside `ui.input`, which holds egui's lock, and asking the context's memory there deadlocks.
fn pause_choices_hit(choices: Option<egui::Rect>, pointer: Option<egui::Pos2>) -> bool {
    matches!((choices, pointer), (Some(rect), Some(pos)) if rect.contains(pos))
}

/// A row of a small menu: its icon (one of `icons::*`), if any, and its label on the left, highlighted on hover.
pub(crate) fn menu_item(ui: &mut egui::Ui, icon: Option<&str>, label: &str, width: f32) -> egui::Response {
    let (rect, resp) = ui.allocate_exact_size(Vec2::new(width, 30.0), egui::Sense::click());
    let enabled = ui.is_enabled();
    resp.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Button, enabled, label));
    if resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
        ui.painter().rect_filled(rect, CornerRadius::same(6), BG_CARD_ALT());
    }
    let mut x = rect.left() + 10.0;
    if let Some(icon) = icon {
        let at = egui::pos2(x, rect.center().y);
        ui.painter().text(at, egui::Align2::LEFT_CENTER, icon, crate::icons::font(16.0), TEXT_MUTED());
        x += 16.0 + 10.0;
    }
    let font = egui::FontId::proportional(13.0);
    let room = (rect.right() - 10.0 - x).max(0.0);
    let shown = crate::truncate_end_to_width(ui.painter(), label, &font, room);
    ui.painter().text(
        egui::pos2(x, rect.center().y),
        egui::Align2::LEFT_CENTER,
        shown,
        font,
        TEXT_PRIMARY(),
    );
    crate::focus_ring(ui, &resp, 6.0);
    resp
}

pub(crate) fn card_title(ui: &mut egui::Ui, title: &str) {
    ui.label(RichText::new(title).font(crate::bold(15.5)).color(TEXT_PRIMARY()));
}

/// A line that never wraps: elided to the room left, the whole of `full` on hover.
pub(crate) fn elided(ui: &mut egui::Ui, text: RichText, full: &str) -> egui::Response {
    ui.add(egui::Label::new(text).truncate()).on_hover_text(full)
}

pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

impl ProtonDriveNativeApp {
    /// Home: the status with Pause and Sync now, what needs the user, what is moving, and the drive.
    pub(crate) fn render_home(&mut self, ui: &mut egui::Ui) {
        ScrollArea::vertical()
            .id_salt("home_scroll")
            .auto_shrink([false, false])
            .show(ui, |ui| {
                Frame::NONE.inner_margin(crate::SCROLL_GUTTER).show(ui, |ui| {
                    self.render_status_block(ui);
                    self.render_disk_full_notice(ui);
                    self.render_changing_notice(ui);
                    self.render_notice(ui);
                    if !self.attention.is_empty() {
                        ui.add_space(14.0);
                        self.render_attention(ui);
                    }
                    if !backups::all_transfers(&self.status).is_empty() {
                        ui.add_space(14.0);
                        self.render_in_progress(ui);
                    }
                    ui.add_space(14.0);
                    self.render_your_drive(ui);
                    if !backups::folders(&self.status).is_empty() {
                        ui.add_space(14.0);
                        self.render_backup_folders(ui);
                    }
                });
            });
    }

    /// While the daemon says the computer's disk is almost full (#299, #343), or that downloads wait for room on it (#342):
    /// what that means for the user's files, and the way to make room. It has no close button: the daemon takes `diskFull` away itself, after
    /// a while or once there is room.
    fn render_disk_full_notice(&mut self, ui: &mut egui::Ui) {
        let Some(text) = disk_notice(&self.status) else { return };
        let button = if self.status.disk_full.is_some() { "Free up space… (disk almost full)" } else { "Free up space… (downloads waiting for room)" };
        ui.add_space(10.0);
        let mut free = false;
        Frame::NONE
            .fill(WARNING_SOFT())
            .stroke(Stroke::new(1.0_f32, WARNING_LINE()))
            .corner_radius(CornerRadius::same(8))
            .inner_margin(Margin::symmetric(12, 8))
            .show(ui, |ui| {
                ui.set_min_width(ui.available_width());
                let notice = ui.add(
                    egui::Label::new(
                        RichText::new(text).size(12.5).color(TEXT_PRIMARY()),
                    )
                    .wrap(),
                );
                ui.ctx().accesskit_node_builder(notice.id, |node| {
                    node.set_live(egui::accesskit::Live::Polite);
                });
                ui.add_space(8.0);
                let can = self.daemon_online && self.working.is_empty();
                free = ui
                    .add_enabled_ui(can, |ui| {
                        action_button_named(
                            ui,
                            crate::ButtonKind::Secondary,
                            None,
                            "Free up space…",
                            button,
                            32.0,
                        )
                        .clicked()
                    })
                    .inner;
            });
        if free {
            self.open_free_up_space(String::new());
        }
    }

    /// Files that keep changing as they upload (#702): nothing for the user to do, so in no warning's colours. The daemon
    /// stops saying so once they have settled and uploaded.
    fn render_changing_notice(&mut self, ui: &mut egui::Ui) {
        let Some(text) = changing_notice(&self.status) else { return };
        ui.add_space(10.0);
        Frame::NONE
            .fill(BG_CARD_ALT())
            .stroke(Stroke::new(1.0_f32, BORDER_SUBTLE()))
            .corner_radius(CornerRadius::same(8))
            .inner_margin(Margin::symmetric(12, 8))
            .show(ui, |ui| {
                ui.set_min_width(ui.available_width());
                ui.add(egui::Label::new(RichText::new(text).size(12.5).color(TEXT_PRIMARY())).wrap());
            });
    }

    /// The status in a sentence, with Pause and Sync now, or Sign in while signed out. In a narrow card (a small window,
    /// a large zoom) the buttons go under the headline, as a setting's control goes under its label (`setting_row`).
    fn render_status_block(&mut self, ui: &mut egui::Ui) {
        let summary = status_summary(&self.status, self.daemon_online, self.initial_connecting, self.attention.len(), now_ms());
        // Pause and Sync now mean nothing without an account: Sign in, as Settings › Account offers it
        let show_sign_in = self.daemon_online && signed_out(&self.status);
        // Only while Pause is offered and can be used; clear before rendering buttons so an offline or paused state
        // never paints stale choices or reports expanded=true on a disabled Pause button (#357)
        if !self.daemon_online || show_sign_in || !pause_button(&self.status).1 {
            self.pause_choices_open = false;
        }
        let mut command = None;
        let mut sign_in = false;
        card_frame().show(ui, |ui| {
            ui.set_min_width(ui.available_width());
            if ui.available_width() < crate::settings::STACKED_BELOW {
                ui.horizontal_top(|ui| self.render_status_headline(ui, &summary, show_sign_in));
                ui.add_space(12.0);
                ui.horizontal_wrapped(|ui| self.render_status_buttons(ui, show_sign_in, &mut command, &mut sign_in));
            } else {
                // Lay out left to right so Tab and screen-reader order matches visual order: headline -> Sync now ->
                // Pause/Resume (or headline -> Sign in) (#311).
                let buttons_w = self.status_buttons_width(ui, show_sign_in);
                let gap = 12.0;
                let text_w = (ui.available_width() - buttons_w - gap - ui.spacing().item_spacing.x).max(0.0);
                ui.horizontal_top(|ui| {
                    ui.allocate_ui_with_layout(Vec2::new(text_w, 0.0), Layout::left_to_right(Align::Min), |ui| {
                        ui.set_min_width(text_w);
                        self.render_status_headline(ui, &summary, show_sign_in);
                    });
                    ui.add_space(gap);
                    self.render_status_buttons(ui, show_sign_in, &mut command, &mut sign_in);
                });
            }
        });
        if let Some(command) = command {
            let _ = self.tx.send(command);
        }
        if sign_in {
            self.send_account_command(WorkerCommand::StartLogin);
        }
    }

    /// The status's glyph, then its headline over what it says more.
    fn render_status_headline(&self, ui: &mut egui::Ui, summary: &StatusSummary, show_sign_in: bool) {
        // The headline says it for screen readers: the glyph is only painted
        let (glyph, color) = status_icon(summary);
        if status_glyph_turns(summary) && glyph_may_turn() {
            turning_decoration(ui, glyph, 32.0, color, turning_angle(ui));
        } else {
            decoration(ui, glyph, 32.0, color);
        }
        ui.add_space(4.0);
        ui.with_layout(Layout::top_down(Align::Min), |ui| {
            let headline = RichText::new(&summary.headline).font(crate::bold(18.0)).color(tone_color(summary.tone));
            ui.add(egui::Label::new(headline).wrap());
            if let Some(detail) = &summary.detail {
                ui.add_space(2.0);
                ui.add(egui::Label::new(RichText::new(detail).size(12.5).color(TEXT_MUTED())).wrap());
            }
            // The sign-in page opening (why it failed is in the notice below)
            if show_sign_in && self.login_url.is_some() {
                ui.add_space(2.0);
                let text = "Opening the Proton sign-in page in your browser…";
                ui.add(egui::Label::new(RichText::new(text).size(12.0).color(PROTON_PURPLE_TEXT())).wrap());
            }
        });
    }

    /// Width taken by `render_status_buttons` in the single-row wide layout.
    fn status_buttons_width(&self, ui: &egui::Ui, show_sign_in: bool) -> f32 {
        if show_sign_in {
            return crate::action_button_width(ui, Some(icons::SIGN_IN), "Sign in");
        }
        let (pause_label, pause_to) = pause_button(&self.status);
        let pause_icon = if pause_to { icons::PAUSE } else { icons::RESUME };
        crate::action_button_width(ui, Some(icons::SYNC), "Sync now")
            + ui.spacing().item_spacing.x
            + 4.0
            + crate::action_button_width(ui, Some(pause_icon), pause_label)
    }

    /// Sync now and Pause (Resume while paused), left to right; Sign in alone while signed out. What they ask for
    /// lands in `command` and `sign_in`.
    fn render_status_buttons(
        &mut self,
        ui: &mut egui::Ui,
        show_sign_in: bool,
        command: &mut Option<WorkerCommand>,
        sign_in: &mut bool,
    ) {
        if show_sign_in {
            *sign_in = primary_icon_button(ui, icons::SIGN_IN, "Sign in", 34.0).clicked();
            return;
        }
        let (pause_label, pause_to) = pause_button(&self.status);
        ui.add_enabled_ui(self.daemon_online, |ui| {
            if secondary_icon_button(ui, icons::SYNC, "Sync now", 34.0).clicked() {
                *command = Some(WorkerCommand::TriggerSync);
            }
            ui.add_space(4.0);
            // Pause looks like Sync now; Resume, while paused, is the filled one
            let pause_icon = if pause_to { icons::PAUSE } else { icons::RESUME };
            let button = if pause_button_is_primary(&self.status) {
                primary_icon_button(ui, pause_icon, pause_label, 34.0)
            } else {
                secondary_icon_button(ui, pause_icon, pause_label, 34.0)
            };
            if !pause_to {
                self.pause_choices_open = false;
                if button.clicked() {
                    *command = Some(WorkerCommand::SetPaused { paused: false, until: None });
                }
            } else {
                if self.pause_choices_open {
                    // Over a shield that takes the click on Pause too: any click outside closes them
                    let picked = pause_choices(ui.ctx(), button.rect);
                    if let Some(choice) = picked {
                        *command = Some(WorkerCommand::SetPaused { paused: true, until: choice.until(now_ms(), local_offset_secs) });
                    }
                    // Read before ui.input: egui's context lock isn't re-entrant
                    let choices = ui.ctx().memory(|m| m.area_rect(egui::Id::new(PAUSE_CHOICES_ID)));
                    let outside = ui.input(|i| {
                        i.key_pressed(egui::Key::Escape)
                            || (i.pointer.primary_clicked() && !pause_choices_hit(choices, i.pointer.interact_pos()))
                    });
                    if picked.is_some() || outside {
                        self.pause_choices_open = false;
                        ui.ctx().request_repaint();
                    }
                } else if button.clicked() {
                    self.pause_choices_open = true; // #205: For 1 hour, Until tomorrow, Until I resume
                    ui.ctx().request_repaint();
                }
                let expanded = self.pause_choices_open;
                ui.ctx().accesskit_node_builder(button.id, |node| {
                    node.set_has_popup(egui::accesskit::HasPopup::Menu);
                    node.set_expanded(expanded);
                });
            }
        });
    }

    /// Needs attention: each problem with what can be done about it. Its list scrolls once taller than 280 pt, and is
    /// that tall even when less of the window is left (a small window, a large zoom), the page scrolling to show it.
    fn render_attention(&mut self, ui: &mut egui::Ui) {
        card_frame().show(ui, |ui| {
            ui.set_min_width(ui.available_width());
            card_title(ui, "Needs attention");
            // Why the last resolve of a conflict was refused, once for the list
            if let Some(error) = &self.conflict_error {
                ui.add_space(4.0);
                ui.add(egui::Label::new(RichText::new(error).size(12.5).color(DANGER_TEXT())).wrap());
            }
            if let Some(error) = &self.cut_short_error {
                ui.add_space(4.0);
                ui.add(egui::Label::new(RichText::new(error).size(12.5).color(DANGER_TEXT())).wrap());
            }
            if let Some(error) = &self.name_holds_error {
                ui.add_space(4.0);
                ui.add(egui::Label::new(RichText::new(error).size(12.5).color(DANGER_TEXT())).wrap());
            }
            ui.add_space(10.0);
            let attention = std::mem::take(&mut self.attention);
            let colliding = colliding_basenames(&attention);
            crate::show_nested_scroll(
                ScrollArea::vertical()
                    .id_salt("attention_scroll")
                    .max_height(ATTENTION_LIST_HEIGHT)
                    .min_scrolled_height(ATTENTION_LIST_HEIGHT)
                    .auto_shrink([false, true]),
                ui,
                |ui| {
                    for (i, item) in attention.iter().enumerate() {
                        if i > 0 {
                            ui.add_space(8.0);
                        }
                        self.render_attention_item(ui, item, &colliding);
                    }
                },
            );
            self.attention = attention;
        });
    }

    fn render_attention_item(&mut self, ui: &mut egui::Ui, item: &Attention, colliding: &std::collections::HashSet<&str>) {
        match item {
            Attention::AccountMismatch => self.render_account_mismatch(ui),
            Attention::FilesMissing => self.render_files_missing(ui),
            Attention::BackupFolder { path, problem } => self.render_folder_problem(ui, path, problem),
            Attention::Conflict { id, rel_path } => {
                attention_row(ui, |ui| {
                    let name = attention_display_name(rel_path, colliding);
                    elided(ui, RichText::new(conflict_title_for(name)).size(13.5).strong().color(TEXT_PRIMARY()), rel_path);
                    ui.add_space(8.0);
                    ui.horizontal_wrapped(|ui| {
                        let show_name = format!("Show {name} in Files");
                        let can_show = conflict_folder_lexical(&self.status.sync_dir, rel_path).is_some();
                        if action_button_if_named(ui, can_show, ButtonKind::Secondary, Some(icons::FOLDER_OPEN), "Show in Files", &show_name, 30.0)
                            .on_disabled_hover_text("This path is outside the sync folder")
                            .clicked()
                        {
                            if let Some(folder) = conflict_folder(&self.status.sync_dir, rel_path) {
                                open_in_files(&folder);
                            }
                        }
                        ui.add_space(8.0);
                        // Resolving needs the daemon, as Pause and Sync now do
                        let online = self.daemon_online;
                        for (i, c) in CONFLICT_CHOICES.iter().enumerate() {
                            let kind = if i == 0 { ButtonKind::Primary } else { ButtonKind::Secondary };
                            let button_name = format!("{} for {name}", c.label);
                            let button = action_button_if_named(ui, online, kind, Some(c.icon), c.label, &button_name, 30.0);
                            ui.ctx().accesskit_node_builder(button.id, |node| {
                                node.set_description(c.hint);
                            });
                            if button.on_hover_text(c.hint).on_disabled_hover_text(c.hint).clicked() {
                                let _ = self.tx.send(WorkerCommand::ResolveConflict { id: *id, choice: c.choice.to_string() });
                            }
                        }
                    });
                });
            }
            Attention::CutShort(item) => attention_row(ui, |ui| self.render_cut_short(ui, item, colliding)),
            Attention::CutShortMany { count, items } => self.render_cut_short_many(ui, *count, items, colliding),
            Attention::NameHeld(item) => attention_row(ui, |ui| self.render_name_held(ui, item, colliding)),
            Attention::DriveNotMounted { message, can_mount } => {
                attention_row(ui, |ui| {
                    ui.add(egui::Label::new(RichText::new(message).size(13.5).strong().color(TEXT_PRIMARY())).wrap());
                    if let Some(hint) = self.status.vfs.as_ref().and_then(files_safe_hint) {
                        ui.add_space(2.0);
                        ui.add(egui::Label::new(RichText::new(hint).size(12.5).color(TEXT_MUTED())).wrap());
                    }
                    let lost_disk = self.status.vfs.as_ref().is_some_and(|v| v.reason.as_deref() == Some("storage-unavailable"));
                    if let Some(dir) = self.status.backing_dir.clone().filter(|_| lost_disk) {
                        ui.add_space(8.0);
                        let ready = self.daemon_online && !self.drive_working;
                        if action_button_if_named(ui, ready, ButtonKind::Secondary, None, "Stop using this disk…", "Stop using this disk…", 32.0).clicked() {
                            self.pending_confirm = Some(crate::PendingConfirm::GiveUpStorage { dir });
                        }
                    }
                    if *can_mount {
                        ui.add_space(8.0);
                        let clicked = ui.add_enabled_ui(!self.drive_working, |ui| primary_icon_button(ui, icons::MOUNT, "Mount again", 32.0).clicked()).inner;
                        if clicked {
                            self.send_drive_command(WorkerCommand::MountAgain);
                        }
                    }
                    self.render_drive_progress(ui);
                });
            }
            Attention::StoppedMove => {
                let Some(vfs) = self.status.vfs.clone() else { return };
                attention_row(ui, |ui| {
                    // Why the move stopped, while that is the drive's state (render_stopped_move doesn't repeat it).
                    // Mounted or ejected again since, the drive's own line would be about something else
                    let failed = vfs.reason.as_deref() == Some("move-failed");
                    if failed {
                        let line = drive_status_line(&vfs, &self.status.sync_dir);
                        ui.add(egui::Label::new(RichText::new(line).size(13.5).strong().color(TEXT_PRIMARY())).wrap());
                    }
                    if let Some(mv) = &vfs.drive_move {
                        if failed {
                            ui.add_space(8.0);
                        }
                        self.render_stopped_move(ui, &vfs, mv);
                    }
                    self.render_drive_progress(ui);
                });
            }
            Attention::FailedItems(n) => attention_row(ui, |ui| {
                ui.label(RichText::new(failed_items_text(*n)).size(13.5).strong().color(TEXT_PRIMARY()));
            }),
            Attention::LastError(text) => attention_row(ui, |ui| {
                ui.add(egui::Label::new(RichText::new(text).size(13.0).color(DANGER_TEXT())).wrap());
            }),
        }
    }

    /// One held file: what happened to it, what Proton Drive has of it, and what can be done. The buttons wait for the
    /// daemon, as the conflict row's do.
    fn render_cut_short(&mut self, ui: &mut egui::Ui, item: &CutShortItem, colliding: &std::collections::HashSet<&str>) {
        let name = attention_display_name(&item.rel_path, colliding);
        let (bold_part, rest) = cut_short_title(name);
        // Wrapped, as the summary row is: a long name never hides why it is held
        ui.add(egui::Label::new(cut_short_line(&bold_part, rest)).wrap()).on_hover_text(&item.rel_path);
        ui.add_space(2.0);
        ui.add(egui::Label::new(RichText::new(cut_short_detail(item.existing)).size(12.5).color(TEXT_MUTED())).wrap());
        ui.add_space(8.0);
        let online = self.daemon_online;
        ui.horizontal_wrapped(|ui| {
            let paths = vec![item.rel_path.clone()];
            let upload = if item.existing { "Upload this version" } else { "Upload it anyway" };
            let upload_name = if item.existing {
                format!("Upload this version of {name}")
            } else {
                format!("Upload {name} anyway")
            };
            if action_button_if_named(ui, online, ButtonKind::Secondary, Some(icons::KEEP_LOCAL), upload, &upload_name, 30.0).clicked() {
                self.resolve_cut_short(paths.clone(), false);
            }
            if item.existing {
                ui.add_space(8.0);
                let put_back = "Put back the Proton Drive version";
                let put_back_name = format!("Put back the Proton Drive version of {name}");
                if action_button_if_named(ui, online, ButtonKind::Secondary, Some(icons::KEEP_REMOTE), put_back, &put_back_name, 30.0).clicked() {
                    self.resolve_cut_short(paths, true);
                }
            }
        });
    }

    /// Many held files: one row for all of them, which Show them opens into one row each.
    fn render_cut_short_many(
        &mut self,
        ui: &mut egui::Ui,
        count: usize,
        items: &[CutShortItem],
        colliding: &std::collections::HashSet<&str>,
    ) {
        attention_row(ui, |ui| {
            let (bold_part, rest) = cut_short_summary(count);
            ui.add(egui::Label::new(cut_short_line(&bold_part, rest)).wrap());
            ui.add_space(8.0);
            // The bulk buttons act on the list, which may not have arrived yet
            let online = self.daemon_online && !items.is_empty();
            ui.horizontal_wrapped(|ui| {
                let upload_all_name = format!("Upload all {count} unfinished files anyway");
                if action_button_if_named(
                    ui,
                    online,
                    ButtonKind::Secondary,
                    Some(icons::KEEP_LOCAL),
                    "Upload all anyway",
                    &upload_all_name,
                    30.0,
                )
                .clicked()
                {
                    self.resolve_cut_short(items.iter().map(|i| i.rel_path.clone()).collect(), false);
                }
                if items.is_empty() || offers_put_back(items) {
                    ui.add_space(8.0);
                    let clicked = action_button_if_named(
                        ui,
                        online,
                        ButtonKind::Secondary,
                        Some(icons::KEEP_REMOTE),
                        "Put back all",
                        "Put back Proton Drive versions of unfinished files",
                        30.0,
                    )
                    .clicked();
                    if clicked {
                        // A new file has no Proton Drive version: the daemon refuses a batch that names one
                        self.resolve_cut_short(items.iter().filter(|i| i.existing).map(|i| i.rel_path.clone()).collect(), true);
                    }
                }
                ui.add_space(8.0);
                let label = if self.cut_short_expanded { "Hide them" } else { "Show them" };
                let toggle_name = if self.cut_short_expanded {
                    format!("Hide {count} unfinished files")
                } else {
                    format!("Show {count} unfinished files")
                };
                let toggle = action_button_if_named(ui, true, ButtonKind::Secondary, None, label, &toggle_name, 30.0);
                if toggle.clicked() {
                    self.cut_short_expanded = !self.cut_short_expanded;
                    ui.ctx().request_repaint();
                }
                let expanded = self.cut_short_expanded;
                let spoken = if expanded {
                    format!("Hide {count} unfinished files")
                } else {
                    format!("Show {count} unfinished files")
                };
                ui.ctx().accesskit_node_builder(toggle.id, |node| {
                    node.set_label(spoken);
                    node.set_expanded(expanded);
                });
            });
        });
        if self.cut_short_expanded {
            for item in items.iter().take(CUT_SHORT_EXPANDED_SHOWN) {
                ui.add_space(8.0);
                attention_row(ui, |ui| self.render_cut_short(ui, item, colliding));
            }
            if let Some(more) = more_cut_short(items.len()) {
                ui.add_space(8.0);
                attention_row(ui, |ui| {
                    ui.label(RichText::new(more).size(12.5).color(TEXT_MUTED()));
                });
            }
        }
    }

    fn resolve_cut_short(&mut self, paths: Vec<String>, restore: bool) {
        let _ = self.tx.send(WorkerCommand::ResolveCutShort { paths, restore });
    }

    /// One copy held after a rename to a name this computer can't use (#541): what happened, and Upload as new or Keep
    /// only here. The buttons wait for the daemon, as the other rows' do.
    fn render_name_held(&mut self, ui: &mut egui::Ui, item: &NameHoldItem, colliding: &std::collections::HashSet<&str>) {
        let name = attention_display_name(&item.rel_path, colliding);
        ui.add(egui::Label::new(cut_short_line(name, NAME_HOLD_WHY)).wrap()).on_hover_text(&item.rel_path);
        ui.add_space(2.0);
        ui.add(egui::Label::new(RichText::new(NAME_HOLD_DETAIL).size(12.5).color(TEXT_MUTED())).wrap());
        ui.add_space(8.0);
        let online = self.daemon_online;
        ui.horizontal_wrapped(|ui| {
            let paths = vec![item.rel_path.clone()];
            let upload_name = format!("Upload {name} as a new item");
            if action_button_if_named(ui, online, ButtonKind::Secondary, Some(icons::KEEP_REMOTE), "Upload as new", &upload_name, 30.0).clicked() {
                let _ = self.tx.send(WorkerCommand::ResolveNameHolds { paths: paths.clone(), keep: false });
            }
            ui.add_space(8.0);
            let keep_name = format!("Keep {name} only on this computer");
            if action_button_if_named(ui, online, ButtonKind::Secondary, Some(icons::KEEP_LOCAL), "Keep only here", &keep_name, 30.0).clicked() {
                let _ = self.tx.send(WorkerCommand::ResolveNameHolds { paths, keep: true });
            }
        });
    }

    /// While Mount again or a move action runs, and how it went.
    fn render_drive_progress(&self, ui: &mut egui::Ui) {
        if self.drive_working {
            ui.add_space(8.0);
            crate::working_line(ui, "Working… moving files can take a while.");
        }
        if let Some(error) = &self.drive_error {
            ui.add_space(8.0);
            ui.add(egui::Label::new(RichText::new(error).size(12.5).color(DANGER_TEXT())).wrap());
        }
    }

    /// In progress: the first transfers with their progress, then how many more.
    fn render_in_progress(&self, ui: &mut egui::Ui) {
        let transfers = &backups::all_transfers(&self.status);
        card_frame().show(ui, |ui| {
            ui.set_min_width(ui.available_width());
            card_title(ui, "In progress");
            ui.add_space(10.0);
            for t in transfers.iter().take(IN_PROGRESS_SHOWN) {
                let frac = if t.total_bytes > 0 {
                    (t.bytes_transferred as f32 / t.total_bytes as f32).clamp(0.0, 1.0)
                } else {
                    0.5
                };
                render_transfer_line(ui, t);
                ui.add_space(4.0);
                ui.add(egui::ProgressBar::new(frac).fill(PROTON_PURPLE).desired_height(6.0).corner_radius(CornerRadius::same(4)));
                ui.add_space(8.0);
            }
            if let Some(more) = more_transfers(transfers.len()) {
                ui.label(RichText::new(more).size(12.5).color(TEXT_MUTED()));
            }
        });
    }

    /// Your drive: where it is and how it is shown, its folder in Files and its trash, and what is on this computer.
    /// Open in Files is the sidebar's too, and the account's storage is here and at the sidebar's foot.
    fn render_your_drive(&mut self, ui: &mut egui::Ui) {
        let sync_dir = self.status.sync_dir.clone();
        let account = self.status.account.clone();
        card_frame().show(ui, |ui| {
            ui.set_min_width(ui.available_width());
            ui.label(RichText::new("Your drive").font(crate::bold(13.0)).color(TEXT_MUTED()));
            ui.add_space(8.0);
            let width_of = |ui: &egui::Ui, t: &RichText| {
                let galley = egui::WidgetText::from(t.clone()).into_galley(ui, Some(egui::TextWrapMode::Extend), f32::INFINITY, egui::TextStyle::Body);
                galley.size().x
            };
            let shown = if sync_dir.is_empty() { "Not set up yet".to_string() } else { shown_folder(&sync_dir) };
            let kind = drive_kind(self.status.vfs.as_ref());
            let name_text = RichText::new(&shown).font(crate::bold(14.0)).color(TEXT_PRIMARY());
            let kind_text = RichText::new(kind).size(12.5).color(TEXT_MUTED());
            let name_and_kind = |ui: &mut egui::Ui| {
                ui.horizontal(|ui| {
                    decoration(ui, icons::FOLDER, 18.0, TEXT_MUTED());
                    elided(ui, name_text.clone(), &sync_dir);
                });
                ui.label(kind_text.clone());
            };
            // Open in Files and the trash. Not before a folder is set up
            let open = |ui: &mut egui::Ui| {
                if action_button(ui, ButtonKind::Secondary, Some(icons::FOLDER_OPEN), crate::chrome::OPEN_IN_FILES, 32.0).clicked() {
                    open_in_files(std::path::Path::new(&sync_dir));
                }
            };
            let trash = |ui: &mut egui::Ui| {
                let trash = action_button_named(ui, ButtonKind::Secondary, Some(icons::TRASH), TRASH_BUTTON, OPEN_TRASH, 32.0);
                if trash.on_hover_text(trash_hover(&sync_dir)).clicked() {
                    open_in_browser(PROTON_DRIVE_TRASH_URL);
                }
            };
            if sync_dir.is_empty() {
                ui.vertical(name_and_kind);
            } else {
                let item_gap = ui.spacing().item_spacing.x;
                let buttons_w = crate::action_button_width(ui, Some(icons::FOLDER_OPEN), crate::chrome::OPEN_IN_FILES)
                    + item_gap
                    + 4.0
                    + crate::action_button_width(ui, Some(icons::TRASH), TRASH_BUTTON);
                let gap = 8.0;
                let text_w = (ui.available_width() - buttons_w - gap - item_gap).max(0.0);
                let icon_w = ui.painter().layout_no_wrap(icons::FOLDER.to_owned(), icons::font(18.0), TEXT_MUTED()).size().x;
                let name_need = (icon_w + item_gap + width_of(ui, &name_text)).max(width_of(ui, &kind_text));
                // Stack when the unshortened path (or kind line) plus the buttons don't fit side by side (#312); a
                // path too long even for the full card width is still shortened, whole on hover, rather than clipped.
                if name_need + 1.0 > text_w {
                    ui.vertical(name_and_kind);
                    ui.add_space(10.0);
                    ui.horizontal_wrapped(|ui| {
                        open(ui);
                        ui.add_space(4.0);
                        trash(ui);
                    });
                } else {
                    // Lay out left to right so Tab and screen-reader order matches visual order: drive name -> Open in
                    // Files -> Trash (#311).
                    ui.horizontal(|ui| {
                        ui.allocate_ui_with_layout(
                            Vec2::new(text_w, ui.available_height()),
                            Layout::top_down(Align::Min),
                            |ui| {
                                ui.set_min_width(text_w);
                                name_and_kind(ui);
                            },
                        );
                        ui.add_space(gap);
                        open(ui);
                        ui.add_space(4.0);
                        trash(ui);
                    });
                }
            }

            if let (Some(line), Some(hover), Some(st)) =
                (storage_line(account.as_ref()), storage_hover(account.as_ref()), storage(account.as_ref()))
            {
                ui.add_space(12.0);
                ui.separator();
                ui.add_space(10.0);
                let label = RichText::new("Proton storage").size(13.0).color(TEXT_PRIMARY());
                let value = RichText::new(&line).size(13.0).color(TEXT_MUTED());
                // Side by side when they fit, else the line wraps under the label rather than clipping
                let fits = width_of(ui, &label) + width_of(ui, &value) + 16.0 <= ui.available_width();
                if fits {
                    ui.horizontal(|ui| {
                        ui.label(label).on_hover_text(&hover);
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            ui.label(value).on_hover_text(&hover);
                        });
                    });
                } else {
                    ui.label(label).on_hover_text(&hover);
                    ui.add(egui::Label::new(value).wrap()).on_hover_text(&hover);
                }
                ui.add_space(6.0);
                usage_bar(ui, st.fraction, PROTON_PURPLE, BORDER_SUBTLE()).on_hover_text(&hover);
            }

            ui.add_space(12.0);
            ui.separator();
            ui.add_space(10.0);
            let mut free = false;
            ui.horizontal(|ui| {
                // As tall as the button, so the labels sit level with it
                ui.set_min_height(32.0);
                ui.label(RichText::new("On this computer").size(13.0).color(TEXT_PRIMARY()));
                ui.add_space(6.0);
                ui.label(RichText::new(format_bytes(self.status.stats.total_bytes)).size(13.0).strong().color(TEXT_PRIMARY()));
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    // One free at a time, and only with the daemon there to do it
                    let can = self.daemon_online && self.working.is_empty();
                    free = ui.add_enabled_ui(can, |ui| secondary_icon_button(ui, icons::ONLINE_ONLY, "Free up space…", 32.0).clicked()).inner;
                });
            });
            if free {
                self.open_free_up_space(String::new());
            }
        });
    }
}

/// A held file's first line: the bold part (its name, or how many) then the rest, as Needs attention's other rows are
/// strong.
fn cut_short_line(bold_part: &str, rest: &str) -> egui::text::LayoutJob {
    let mut job = egui::text::LayoutJob::default();
    let format = |font_id: egui::FontId| egui::TextFormat { font_id, color: TEXT_PRIMARY(), ..Default::default() };
    job.append(bold_part, 0.0, format(crate::bold(13.5)));
    job.append(rest, 0.0, format(egui::FontId::proportional(13.5)));
    job
}

/// One problem in Needs attention, in its own box.
pub(crate) fn attention_row(ui: &mut egui::Ui, add: impl FnOnce(&mut egui::Ui)) {
    Frame::NONE
        .fill(BG_CARD_ALT())
        .corner_radius(CornerRadius::same(8))
        .inner_margin(Margin::symmetric(12, 10))
        .show(ui, |ui| {
            ui.set_min_width(ui.available_width());
            add(ui);
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::icons;
    use crate::{ActiveTransfer, DaemonStatus};

    const NOW: i64 = 1_800_000_000_000;

    fn transfer(direction: &str, path: &str) -> ActiveTransfer {
        ActiveTransfer {
            id: path.to_string(),
            direction: direction.to_string(),
            rel_path: path.to_string(),
            bytes_transferred: 0,
            total_bytes: 10,
        }
    }

    fn status(state: &str, transfers: Vec<ActiveTransfer>, paused: bool) -> DaemonStatus {
        let mut s = DaemonStatus {
            state: state.to_string(),
            active_transfers: transfers,
            logged_in: true,
            ..Default::default()
        };
        s.settings.paused = paused;
        s
    }

    #[test]
    fn summary_when_up_to_date() {
        let mut s = status("idle", vec![], false);
        s.last_sync_at = Some(NOW - 120_000);
        let r = status_summary(&s, true, false, 0, NOW);
        assert_eq!(r.headline, "Up to date");
        assert_eq!(r.detail.as_deref(), Some("Last synced 2 min ago"));
        assert_eq!(r.tone, Tone::Ok);
        s.last_sync_at = None;
        assert_eq!(status_summary(&s, true, false, 0, NOW).detail, None);
    }

    #[test]
    fn summary_names_what_moves() {
        let up = |n: usize| (0..n).map(|i| transfer("upload", &format!("a{i}.txt"))).collect::<Vec<_>>();
        let cases = [
            (up(3), "Uploading 3 files"),
            (vec![up(1).remove(0)], "Uploading a0.txt"),
            (vec![transfer("download", "docs/report.pdf")], "Downloading report.pdf"),
            (
                vec![transfer("upload", "a"), transfer("upload", "b"), transfer("download", "c")],
                "Syncing 3 files",
            ),
            (vec![transfer("download", "a"), transfer("download", "b")], "Downloading 2 files"),
            // #198: unknown directions aren't counted as downloads; empty or trailing-slash paths fall back to "1 file"
            (vec![transfer("other", "a.txt")], "Syncing a.txt"),
            (vec![transfer("other", "a"), transfer("other", "b")], "Syncing 2 files"),
            (vec![transfer("upload", "a"), transfer("other", "b")], "Syncing 2 files"),
            (vec![transfer("upload", "")], "Uploading 1 file"),
            (vec![transfer("upload", "docs/")], "Uploading 1 file"),
            (vec![transfer("download", "")], "Downloading 1 file"),
            (vec![transfer("download", "docs/")], "Downloading 1 file"),
            (vec![transfer("other", "")], "Syncing 1 file"),
            (vec![], "Checking for changes…"),
        ];
        for (transfers, want) in cases {
            let r = status_summary(&status("syncing", transfers, false), true, false, 0, NOW);
            assert_eq!(r.headline, want);
            assert_eq!(r.tone, Tone::Busy);
            assert_eq!(r.detail, None);
        }
    }

    #[test]
    fn summary_never_shows_engine_text() {
        let mut s = status("syncing", vec![], false);
        s.current_action = Some("Listing /my-files/deployment".to_string());
        let r = status_summary(&s, true, false, 0, NOW);
        let all = format!("{} {}", r.headline, r.detail.unwrap_or_default());
        assert!(!all.contains("/my-files") && !all.contains("Listing"));
    }

    #[test]
    fn summary_reads_paused_from_either_field() {
        for s in [status("paused", vec![], false), status("idle", vec![], true)] {
            let r = status_summary(&s, true, false, 0, NOW);
            assert_eq!(r.headline, "Paused");
            assert_eq!(r.tone, Tone::Paused);
        }
    }

    #[test]
    fn summary_when_something_needs_the_user() {
        let s = status("idle", vec![], false);
        let one = status_summary(&s, true, false, 1, NOW);
        assert_eq!(one.headline, "1 problem needs you");
        assert_eq!(one.detail.as_deref(), Some("See Needs attention below"));
        assert_eq!(one.tone, Tone::Attention);
        assert_eq!(status_summary(&s, true, false, 3, NOW).headline, "3 problems need you");
    }

    #[test]
    fn summary_when_signed_out() {
        for s in [
            DaemonStatus { state: "idle".into(), logged_in: false, ..Default::default() },
            DaemonStatus { state: "unauthenticated".into(), logged_in: true, ..Default::default() },
        ] {
            let r = status_summary(&s, true, false, 0, NOW);
            assert_eq!(r.headline, "Signed out");
            assert_eq!(r.detail.as_deref(), Some("Sign in to sync your files"));
            assert_eq!(r.tone, Tone::Attention);
            assert!(signed_out(&s));
        }
        assert!(!signed_out(&status("idle", vec![], false)));
        // Unreachable comes first: whether signed in can't be known
        let out = DaemonStatus { logged_in: false, ..Default::default() };
        assert_eq!(status_summary(&out, false, false, 0, NOW).tone, Tone::Offline);
        // Signed out comes before paused
        let mut paused_out = status("paused", vec![], true);
        paused_out.logged_in = false;
        assert_eq!(status_summary(&paused_out, true, false, 0, NOW).headline, "Signed out");
    }

    #[test]
    fn summary_while_first_connecting_is_not_the_offline_line() {
        let s = status("idle", vec![], false);
        let r = status_summary(&s, false, true, 0, NOW);
        assert_eq!(r.headline, "Connecting…");
        assert_eq!(r.tone, Tone::Busy);
        // Once the first try is over, unreachable says so
        assert_eq!(status_summary(&s, false, false, 0, NOW).tone, Tone::Offline);
    }

    #[test]
    fn summary_while_the_drive_moves_files() {
        let mut s = status("syncing", vec![transfer("upload", "a.txt")], false);
        s.vfs = Some(vfs("plain", false, Some("moving")));
        let r = status_summary(&s, true, false, 0, NOW);
        assert_eq!(r.headline, "Moving files…");
        assert_eq!(r.tone, Tone::Busy);
        // Below unreachable, signed out and paused
        s.settings.paused = true;
        assert_eq!(status_summary(&s, true, false, 0, NOW).headline, "Paused");
        s.logged_in = false;
        assert_eq!(status_summary(&s, true, false, 0, NOW).headline, "Signed out");
        assert_eq!(status_summary(&s, false, false, 0, NOW).tone, Tone::Offline);
    }

    #[test]
    fn summary_of_an_error_without_a_message_is_not_up_to_date() {
        let mut s = status("error", vec![], false);
        s.last_sync_at = Some(NOW - 120_000);
        let r = status_summary(&s, true, false, 0, NOW);
        assert_eq!(r.headline, "Sync stopped");
        assert_eq!(r.detail.as_deref(), Some("Check the log or try Sync now"));
        assert_eq!(r.tone, Tone::Attention);
        // With a message, it is in Needs attention and the headline counts it
        assert_eq!(status_summary(&s, true, false, 1, NOW).headline, "1 problem needs you");
    }

    #[test]
    fn summary_when_the_daemon_is_unreachable() {
        for s in [status("idle", vec![], false), status("paused", vec![], true)] {
            let r = status_summary(&s, false, false, 2, NOW);
            assert_eq!(r.headline, "Can't reach Proton Drive's background service");
            assert_eq!(r.tone, Tone::Offline);
        }
    }

    fn conflict(id: u64, path: &str, resolved: u8) -> ConflictRecord {
        ConflictRecord { id, local_rel_path: path.to_string(), resolved, ..Default::default() }
    }

    fn held(path: &str, existing: bool) -> CutShortItem {
        CutShortItem { rel_path: path.to_string(), existing, size: 10, detected_at: 1 }
    }

    fn holding(n: u64) -> DaemonStatus {
        let mut s = status("idle", vec![], false);
        s.stats.cut_short_files = n;
        s
    }

    #[test]
    fn attention_lists_cut_short_files_one_each_up_to_three() {
        assert!(attention_items(&holding(0), &[], &[], &[]).is_empty());
        let three = [held("a", true), held("b", false), held("c", true)];
        assert_eq!(
            attention_items(&holding(3), &[conflict(1, "x", 0)], &three, &[]),
            vec![
                Attention::Conflict { id: 1, rel_path: "x".into() },
                Attention::CutShort(three[0].clone()),
                Attention::CutShort(three[1].clone()),
                Attention::CutShort(three[2].clone()),
            ]
        );
    }

    #[test]
    fn more_than_three_cut_short_files_are_one_row() {
        let four = vec![held("a", true), held("b", false), held("c", true), held("d", true)];
        assert_eq!(attention_items(&holding(4), &[], &four, &[]), vec![Attention::CutShortMany { count: 4, items: four.clone() }]);
        assert!(offers_put_back(&four));
        assert!(!offers_put_back(&[held("a", false), held("b", false)]));
        assert_eq!(cut_short_summary(214).0, "214 files");
        // The status says how many, before the list is there
        assert_eq!(
            attention_items(&holding(5), &[], &[], &[]),
            vec![Attention::CutShortMany { count: 5, items: vec![] }]
        );
        // A stale list longer than the count is cut to it
        assert_eq!(attention_items(&holding(1), &[], &four, &[]).len(), 1);
    }

    #[test]
    fn held_files_are_reloaded_on_every_refresh_while_each_has_a_row_and_once_per_count_above() {
        assert!(should_reload_cut_short(true, 0, 0), "the daemon came back");
        assert!(should_reload_cut_short(false, 0, 2), "the count changed");
        for n in 1..=CUT_SHORT_ROWS as u64 {
            assert!(should_reload_cut_short(false, n, n), "{n} held: their rows are kept current");
        }
        assert!(!should_reload_cut_short(false, 0, 0), "none held, as before");
        assert!(!should_reload_cut_short(false, 5, 5), "above 3, asked at this count already, answered or not");
        assert!(should_reload_cut_short(false, 5, 6), "above 3, the count changed");
    }

    fn vfs(mode: &str, mounted: bool, reason: Option<&str>) -> crate::VfsStatus {
        crate::VfsStatus { mode: mode.into(), mounted, reason: reason.map(String::from), ..Default::default() }
    }

    fn missing() -> crate::FilesMissing {
        crate::FilesMissing { root: "/r".into(), names: vec!["Docs".into()], items: 1, message: "m".into() }
    }

    #[test]
    fn attention_lists_each_problem_once_in_order() {
        let mut s = status("idle", vec![], false);
        s.files_missing = Some(missing());
        s.vfs = Some(vfs("virtual", false, Some("move-failed")));
        s.stats.error_items = 3;
        s.last_error = Some("boom".into());
        let all = attention_items(&s, &[conflict(9, "b", 0), conflict(2, "a", 0)], &[], &[]);
        assert_eq!(
            all,
            vec![
                Attention::FilesMissing,
                Attention::StoppedMove,
                Attention::Conflict { id: 2, rel_path: "a".into() },
                Attention::Conflict { id: 9, rel_path: "b".into() },
                Attention::FailedItems(3),
            ]
        );
        s.files_missing = None;
        s.vfs = Some(vfs("virtual", false, Some("ejected")));
        let all = attention_items(&s, &[conflict(1, "a", 0)], &[], &[]);
        assert_eq!(
            all,
            vec![
                Attention::DriveNotMounted { message: "Virtual drive: ejected".into(), can_mount: true },
                Attention::Conflict { id: 1, rel_path: "a".into() },
                Attention::FailedItems(3),
                Attention::LastError("boom".into()),
            ]
        );
    }

    #[test]
    fn no_attention_when_all_is_well() {
        assert!(attention_items(&status("idle", vec![], false), &[], &[], &[]).is_empty());
        let mut s = status("idle", vec![], false);
        s.vfs = Some(vfs("virtual", true, None));
        s.last_error = Some("  ".into());
        assert!(attention_items(&s, &[], &[], &[]).is_empty());
    }

    #[test]
    fn resolved_conflicts_are_not_listed() {
        let s = status("idle", vec![], false);
        assert!(attention_items(&s, &[conflict(1, "a", 1), conflict(2, "b", 2)], &[], &[]).is_empty());
    }

    #[test]
    fn no_mount_attention_for_a_plain_folder_or_an_old_daemon() {
        let mut s = status("idle", vec![], false);
        s.vfs = None;
        assert!(attention_items(&s, &[], &[], &[]).is_empty());
        s.vfs = Some(vfs("plain", false, Some("switched-off")));
        assert!(attention_items(&s, &[], &[], &[]).is_empty());
        for r in ["starting", "moving"] {
            s.vfs = Some(vfs("virtual", false, Some(r)));
            assert!(attention_items(&s, &[], &[], &[]).is_empty());
        }
    }

    #[test]
    fn a_stopped_move_is_attention_not_a_mount_problem() {
        let mut s = status("idle", vec![], false);
        let mut v = vfs("virtual", false, Some("move-failed"));
        v.drive_move = Some(crate::DriveMove { actions: vec!["retry".into()], ..Default::default() });
        s.vfs = Some(v);
        assert_eq!(attention_items(&s, &[], &[], &[]), vec![Attention::StoppedMove]);
        // In plain mode, and without the move's details
        s.vfs = Some(vfs("plain", false, Some("move-failed")));
        assert_eq!(attention_items(&s, &[], &[], &[]), vec![Attention::StoppedMove]);
    }

    #[test]
    fn a_stopped_move_is_listed_while_the_drive_is_mounted_again() {
        let mut s = status("idle", vec![], false);
        let mut v = vfs("virtual", true, None);
        v.drive_move = Some(crate::DriveMove { actions: vec!["retry".into()], ..Default::default() });
        s.vfs = Some(v.clone());
        assert_eq!(attention_items(&s, &[], &[], &[]), vec![Attention::StoppedMove]);
        // With only its error, too
        v.drive_move = Some(crate::DriveMove { error: Some("Permission denied".into()), ..Default::default() });
        s.vfs = Some(v.clone());
        assert_eq!(attention_items(&s, &[], &[], &[]), vec![Attention::StoppedMove]);
        // Neither actions nor an error: nothing to do about it
        v.drive_move = Some(crate::DriveMove::default());
        s.vfs = Some(v);
        assert!(attention_items(&s, &[], &[], &[]).is_empty());
    }

    #[test]
    fn an_ejected_drive_with_a_stopped_move_lists_both() {
        let mut s = status("idle", vec![], false);
        let mut v = vfs("virtual", false, Some("ejected"));
        v.drive_move = Some(crate::DriveMove { actions: vec!["retry".into()], ..Default::default() });
        s.vfs = Some(v);
        assert_eq!(
            attention_items(&s, &[], &[], &[]),
            vec![
                Attention::StoppedMove,
                Attention::DriveNotMounted { message: "Virtual drive: ejected".into(), can_mount: true },
            ]
        );
    }

    #[test]
    fn a_virtual_drive_unmounted_for_no_known_reason_cannot_mount_again() {
        let mut s = status("idle", vec![], false);
        s.vfs = Some(vfs("virtual", false, None));
        assert_eq!(
            attention_items(&s, &[], &[], &[]),
            vec![Attention::DriveNotMounted { message: "Virtual drive: not mounted".into(), can_mount: false }]
        );
    }

    #[test]
    fn last_error_is_listed_only_when_files_are_not_missing() {
        let mut s = status("idle", vec![], false);
        s.last_error = Some("boom".into());
        assert_eq!(attention_items(&s, &[], &[], &[]), vec![Attention::LastError("boom".into())]);
        s.files_missing = Some(missing());
        assert_eq!(attention_items(&s, &[], &[], &[]), vec![Attention::FilesMissing]);
    }

    fn mismatch() -> crate::AccountMismatch {
        crate::AccountMismatch { message: "You signed in to a different Proton account.".into() }
    }

    // #35: another account's records block every sync, so the mismatch comes first, and the error it sets isn't repeated
    #[test]
    fn another_accounts_records_come_first_and_explain_the_last_error() {
        let mut s = status("error", vec![], false);
        s.account_mismatch = Some(mismatch());
        s.last_error = Some("You signed in to a different Proton account.".into());
        assert_eq!(attention_items(&s, &[], &[], &[]), vec![Attention::AccountMismatch]);

        s.files_missing = Some(missing());
        s.vfs = Some(vfs("virtual", false, Some("ejected")));
        s.stats.error_items = 1;
        assert_eq!(
            attention_items(&s, &[conflict(4, "a", 0)], &[], &[]),
            vec![
                Attention::AccountMismatch,
                Attention::FilesMissing,
                Attention::DriveNotMounted { message: "Virtual drive: ejected".into(), can_mount: true },
                Attention::Conflict { id: 4, rel_path: "a".into() },
                Attention::FailedItems(1),
            ]
        );
    }

    #[test]
    fn another_accounts_records_count_as_a_problem_in_the_status() {
        let mut s = status("error", vec![], false);
        s.account_mismatch = Some(mismatch());
        let n = attention_items(&s, &[], &[], &[]).len();
        let r = status_summary(&s, true, false, n, 0);
        assert_eq!(r.headline, "1 problem needs you");
        assert_eq!(r.tone, Tone::Attention);
    }

    #[test]
    fn failed_items_come_from_stats() {
        let mut s = status("idle", vec![], false);
        s.stats.error_items = 2;
        assert_eq!(attention_items(&s, &[], &[], &[]), vec![Attention::FailedItems(2)]);
    }

    #[test]
    fn conflicts_reload_while_any_is_open_or_the_count_changes() {
        // Nothing open, nothing listed, same count: no need to ask again
        assert!(!should_reload_conflicts(false, 0, 0, 0));
        // The count changed, either way
        assert!(should_reload_conflicts(false, 0, 1, 0));
        assert!(should_reload_conflicts(false, 2, 1, 2));
        // One open: every refresh, so one resolved and another new between two polls is not missed
        assert!(should_reload_conflicts(false, 1, 1, 1));
        // The daemon says none are open but the list still shows one: reload to clear it
        assert!(should_reload_conflicts(false, 0, 0, 1));
        // The daemon came back
        assert!(should_reload_conflicts(true, 0, 0, 0));
    }

    // #205: times by a fixed offset from UTC, so the tests don't depend on the machine's time zone
    const CET: i64 = 3600;
    /// 2026-11-04 (a Wednesday) at 00:00 UTC, in epoch ms
    const NOV_4_UTC: i64 = 1_793_750_400_000;

    /// Epoch ms of `days` after 2026-11-04 at hh:mm, local time `offset` seconds east of UTC.
    fn local(days: i64, hh: i64, mm: i64, offset: i64) -> i64 {
        NOV_4_UTC + days * 86_400_000 + (hh * 3600 + mm * 60 - offset) * 1000
    }

    #[test]
    fn a_click_hits_the_pause_choices_only_inside_them_as_last_drawn() {
        let rect = egui::Rect::from_min_size(egui::pos2(100.0, 100.0), egui::vec2(180.0, 96.0));
        assert!(pause_choices_hit(Some(rect), Some(egui::pos2(150.0, 120.0))));
        assert!(!pause_choices_hit(Some(rect), Some(egui::pos2(50.0, 120.0))));
        assert!(!pause_choices_hit(None, Some(egui::pos2(150.0, 120.0)))); // not drawn yet
        assert!(!pause_choices_hit(Some(rect), None)); // no pointer
    }

    #[test]
    fn paused_headline_says_until_when() {
        let off = |_| CET;
        let now = local(0, 10, 30, CET);
        assert_eq!(paused_headline(None, now, off), "Paused");
        assert_eq!(paused_headline(Some(local(0, 15, 0, CET)), now, off), "Paused until 15:00");
        assert_eq!(paused_headline(Some(local(0, 23, 59, CET)), now, off), "Paused until 23:59");
        assert_eq!(paused_headline(Some(local(1, 8, 0, CET)), now, off), "Paused until tomorrow 08:00");
        assert_eq!(paused_headline(Some(local(5, 8, 0, CET)), now, off), "Paused until Mon 08:00");
        assert_eq!(paused_headline(Some(local(2, 7, 5, CET)), now, off), "Paused until Fri 07:05");
        // Just after local midnight, by the local day, not UTC's
        let late = local(0, 0, 30, CET);
        assert_eq!(paused_headline(Some(local(0, 8, 0, CET)), late, off), "Paused until 08:00");
        // West of UTC too
        let west = |_| -5 * 3600;
        assert_eq!(paused_headline(Some(local(1, 8, 0, -5 * 3600)), local(0, 22, 0, -5 * 3600), west), "Paused until tomorrow 08:00");
        // A time already past (the daemon is about to resume) reads as a time today
        assert_eq!(paused_headline(Some(local(0, 9, 0, CET)), now, off), "Paused until 09:00");
    }

    #[test]
    fn tomorrow_at_eight_is_the_next_local_day_at_eight() {
        let off = |_| CET;
        assert_eq!(tomorrow_at_eight(local(0, 10, 30, CET), off), local(1, 8, 0, CET));
        assert_eq!(tomorrow_at_eight(local(0, 0, 10, CET), off), local(1, 8, 0, CET));
        assert_eq!(tomorrow_at_eight(local(0, 23, 59, CET), off), local(1, 8, 0, CET));
        // Across a clock change: +2 h until tomorrow 03:00 local, +1 h from then on, so 08:00 is by the new offset
        let change = local(1, 3, 0, CET);
        let dst = move |ms: i64| if ms < change { 2 * 3600 } else { CET };
        assert_eq!(tomorrow_at_eight(local(0, 10, 30, 2 * 3600), dst), local(1, 8, 0, CET));
    }

    #[test]
    fn the_pause_choices_and_their_times() {
        let off = |_| CET;
        let now = local(0, 10, 30, CET);
        let labels: Vec<&str> = PauseChoice::ALL.iter().map(|c| c.label()).collect();
        assert_eq!(labels, ["For 1 hour", "Until tomorrow", "Until I resume"]);
        assert_eq!(PauseChoice::Hour.until(now, off), Some(now + 3_600_000));
        assert_eq!(PauseChoice::Tomorrow.until(now, off), Some(local(1, 8, 0, CET)));
        assert_eq!(PauseChoice::UntilResumed.until(now, off), None);
    }

    #[test]
    fn the_local_offset_is_one_the_machine_could_have() {
        let off = local_offset_secs(NOW);
        assert!((-14 * 3600..=14 * 3600).contains(&off), "{off}");
    }

    #[test]
    fn summary_says_until_when_paused_with_a_time() {
        let mut s = status("paused", vec![], true);
        s.settings.paused_until = Some(NOW + 30 * 60_000);
        let r = status_summary(&s, true, false, 0, NOW);
        assert!(r.headline.starts_with("Paused until "), "{}", r.headline);
        assert_eq!(r.tone, Tone::Paused);
    }

    #[test]
    fn pause_reads_paused_from_either_field_and_sends_the_opposite() {
        assert_eq!(pause_button(&status("idle", vec![], false)), ("Pause", true));
        assert_eq!(pause_button(&status("syncing", vec![], false)), ("Pause", true));
        assert_eq!(pause_button(&status("paused", vec![], false)), ("Resume", false));
        assert_eq!(pause_button(&status("idle", vec![], true)), ("Resume", false));
    }

    #[test]
    fn status_icon_matches_each_state() {
        let icon = |status: &DaemonStatus, online: bool, attention: usize| {
            status_icon(&status_summary(status, online, false, attention, 1_000_000))
        };
        // Green, purple, amber, red and grey, in the shades words take (R22)
        assert_eq!(icon(&status("idle", vec![], false), true, 0), (icons::CHECK, SUCCESS_TEXT()));
        assert_eq!(icon(&status("syncing", vec![transfer("upload", "a")], false), true, 0), (icons::SYNC, PROTON_PURPLE_TEXT()));
        assert_eq!(icon(&status("paused", vec![], false), true, 0), (icons::PAUSE, WARNING_TEXT()));
        assert_eq!(icon(&status("idle", vec![], true), true, 0), (icons::PAUSE, WARNING_TEXT()));
        assert_eq!(icon(&status("idle", vec![], false), true, 2), (icons::WARNING, DANGER_TEXT()));
        assert_eq!(icon(&status("error", vec![], false), true, 0), (icons::WARNING, DANGER_TEXT()));
        assert_eq!(icon(&status("idle", vec![], false), false, 0), (icons::OFFLINE, TEXT_MUTED()));
    }

    // #345: the arrows turn whenever the sync is busy, and only then
    #[test]
    fn the_sync_glyph_turns_only_while_the_sync_is_busy() {
        let turns = |status: &DaemonStatus, online: bool, connecting: bool, attention: usize| {
            status_glyph_turns(&status_summary(status, online, connecting, attention, NOW))
        };
        let mut moving = status("idle", vec![], false);
        moving.vfs = Some(vfs("plain", false, Some("moving")));
        assert!(turns(&status("syncing", vec![], false), true, false, 0), "Checking for changes…");
        assert!(turns(&status("syncing", vec![transfer("upload", "a")], false), true, false, 0), "Uploading a");
        assert!(turns(&moving, true, false, 0), "Moving files…");
        assert!(turns(&status("idle", vec![], false), false, true, 0), "Connecting…");
        assert!(!turns(&status("idle", vec![], false), true, false, 0), "Up to date");
        assert!(!turns(&status("idle", vec![], true), true, false, 0), "paused");
        assert!(!turns(&status("idle", vec![], false), true, false, 2), "problems need you");
        assert!(!turns(&status("idle", vec![], false), false, false, 0), "can't reach the service");
    }

    #[test]
    fn the_sync_glyph_turns_once_a_period_clockwise() {
        use std::f32::consts::TAU;
        let close = |a: f32, b: f32| (a - b).abs() < 1e-4;
        assert!(close(turn_angle(0.0), 0.0));
        assert!(close(turn_angle(TURN_SECONDS / 4.0), TAU / 4.0));
        assert!(close(turn_angle(TURN_SECONDS / 2.0), TAU / 2.0));
        // A whole turn later it is where it began, however long the app has run
        assert!(close(turn_angle(TURN_SECONDS * 1001.25), TAU / 4.0));
        for i in 0..100 {
            let a = turn_angle(i as f64 * 0.137);
            assert!((0.0..TAU).contains(&a), "{a} is within one turn");
        }
    }

    #[test]
    fn a_turned_glyph_keeps_its_centre_in_place() {
        use eframe::egui::{emath::Rot2, pos2, vec2};
        let min = pos2(100.0, 40.0);
        let centre = vec2(16.0, 19.0);
        for angle in [0.0_f32, 0.3, 1.5, 3.1, 5.9] {
            let pos = turned_pos(min, centre, angle);
            // The renderer turns the text around `pos`: the glyph's centre lands where it is when not turned
            let painted = pos + Rot2::from_angle(angle) * centre;
            assert!((painted - (min + centre)).length() < 1e-3, "at {angle} the centre moved to {painted:?}");
        }
        assert_eq!(turned_pos(min, centre, 0.0), min);
    }

    #[test]
    fn reduce_animation_in_the_desktop_keeps_the_app_still() {
        assert!(!motion_allowed_from(Some("false\n")));
        assert!(motion_allowed_from(Some("true\n")));
        // No answer, or one it can't read: the desktop's default, which moves
        assert!(motion_allowed_from(None));
        assert!(motion_allowed_from(Some("")));
        assert!(motion_allowed_from(Some("No such key “enable-animations”\n")));
    }

    #[test]
    fn only_resume_is_the_filled_button() {
        assert!(!pause_button_is_primary(&status("idle", vec![], false)));
        assert!(!pause_button_is_primary(&status("syncing", vec![], false)));
        assert!(pause_button_is_primary(&status("paused", vec![], false)));
        assert!(pause_button_is_primary(&status("idle", vec![], true)));
    }

    #[test]
    fn drive_kind_says_how_the_drive_is_shown() {
        assert_eq!(drive_kind(Some(&vfs("virtual", true, None))), "Virtual drive · mounted");
        assert_eq!(drive_kind(Some(&vfs("virtual", false, Some("ejected")))), "Virtual drive · not mounted");
        assert_eq!(drive_kind(Some(&vfs("plain", false, Some("switched-off")))), "Plain folder");
        // While it moves files or starts, it says so
        assert_eq!(drive_kind(Some(&vfs("plain", false, Some("moving")))), "Moving files…");
        assert_eq!(drive_kind(Some(&vfs("virtual", false, Some("moving")))), "Moving files…");
        assert_eq!(drive_kind(Some(&vfs("virtual", false, Some("starting")))), "Starting the virtual drive…");
        // A daemon before the virtual drive syncs a plain folder
        assert_eq!(drive_kind(None), "Plain folder");
    }

    #[test]
    fn a_conflict_is_shown_in_the_folder_holding_it() {
        assert_eq!(conflict_folder("/home/u/ProtonDrive", "docs/2026/report.pdf"), Some(std::path::PathBuf::from("/home/u/ProtonDrive/docs/2026")));
        assert_eq!(conflict_folder("/home/u/ProtonDrive", "report.pdf"), Some(std::path::PathBuf::from("/home/u/ProtonDrive")));
    }

    // #543: Show in Files on a conflict refuses any path that could lead outside the sync folder
    #[test]
    fn conflict_folder_refuses_paths_outside_the_sync_folder() {
        for bad in [
            "Shared/../../.bashrc",
            "../outside.txt",
            "..",
            ".",
            "docs/.",
            "docs/..",
            "/etc/passwd",
            "docs//report.pdf",
            "docs/report.pdf/",
            "",
            "bad\0name",
        ] {
            assert_eq!(conflict_folder("/home/u/ProtonDrive", bad), None, "must refuse {bad:?}");
        }
        assert_eq!(conflict_folder("", "report.pdf"), None);
        assert_eq!(conflict_folder("   ", "report.pdf"), None);
        assert_eq!(conflict_folder("/home/u/\0ProtonDrive", "report.pdf"), None);
        assert_eq!(
            conflict_folder("/home/u/ProtonDrive/", "docs/report.pdf"),
            Some(std::path::PathBuf::from("/home/u/ProtonDrive/docs"))
        );

        // Symlinks inside the sync folder (pointing outside, nested nonexistent child, or broken) are refused,
        // while a symlinked sync folder root itself is allowed.
        let root = std::env::temp_dir().join(format!("protondrive-gui-conflict-folder-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let real_sync = root.join("ProtonDrive");
        let link_sync = root.join("LinkDrive");
        let outside = root.join("outside");
        std::fs::create_dir_all(real_sync.join("docs")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&real_sync, &link_sync).unwrap();
        std::os::unix::fs::symlink(&outside, real_sync.join("escape")).unwrap();
        std::os::unix::fs::symlink(root.join("does-not-exist"), real_sync.join("broken")).unwrap();

        assert_eq!(conflict_folder(real_sync.to_str().unwrap(), "escape/secret.txt"), None);
        assert_eq!(conflict_folder(real_sync.to_str().unwrap(), "escape/missing/secret.txt"), None);
        assert_eq!(conflict_folder(real_sync.to_str().unwrap(), "broken/secret.txt"), None);
        assert_eq!(
            conflict_folder(link_sync.to_str().unwrap(), "docs/ok.txt"),
            Some(link_sync.join("docs"))
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_conflict_says_both_versions_changed_not_that_both_were_kept() {
        assert_eq!(conflict_title("docs/report.pdf"), "Changed here and in Proton Drive: report.pdf");
        assert_eq!(conflict_title("report.pdf"), "Changed here and in Proton Drive: report.pdf");
        // Each choice says what it does, and which version it replaces
        let hints: Vec<_> = CONFLICT_CHOICES.iter().map(|c| (c.choice, c.label, c.hint)).collect();
        assert_eq!(
            hints,
            vec![
                ("keep-both", "Keep Both", "Keep both versions: this computer's is saved as a renamed copy next to the Proton Drive version"),
                ("keep-local", "Keep Local", "Use this computer's version: replaces the one in Proton Drive"),
                ("keep-remote", "Keep Remote", "Use the Proton Drive version: replaces the one on this computer"),
            ]
        );
    }

    #[test]
    fn failed_items_in_plain_words() {
        assert_eq!(failed_items_text(1), "1 item couldn't sync");
        assert_eq!(failed_items_text(4), "4 items couldn't sync");
    }

    #[test]
    fn in_progress_shows_five_then_how_many_more() {
        assert_eq!(IN_PROGRESS_SHOWN, 5);
        assert_eq!(more_transfers(0), None);
        assert_eq!(more_transfers(5), None);
        assert_eq!(more_transfers(6).as_deref(), Some("1 more"));
        assert_eq!(more_transfers(12).as_deref(), Some("7 more"));
    }

    #[test]
    fn expanded_cut_short_caps_rows_then_says_how_many_more() {
        assert_eq!(more_cut_short(0), None);
        assert_eq!(more_cut_short(CUT_SHORT_EXPANDED_SHOWN), None);
        assert_eq!(more_cut_short(CUT_SHORT_EXPANDED_SHOWN + 1).as_deref(), Some("and 1 more"));
        assert_eq!(more_cut_short(5000).as_deref(), Some("and 4950 more"));
    }

    #[test]
    fn storage_is_the_accounts_usage_of_its_quota() {
        const GB: u64 = 1024 * 1024 * 1024;
        let account = crate::AccountInfo { used_space: 51 * GB, max_space: 510 * GB, used_drive_space: 2 * GB, ..Default::default() };
        let s = storage(Some(&account)).unwrap();
        assert_eq!(s.text, "51.0 GB of 510.0 GB");
        assert!((s.fraction - 0.1).abs() < 1e-6);
        assert_eq!(s.tooltip, "Drive uses 2.0 GB");
        // Over quota still draws a full bar, not past it
        let over = crate::AccountInfo { used_space: 3 * GB, max_space: 2 * GB, ..Default::default() };
        assert_eq!(storage(Some(&over)).unwrap().fraction, 1.0);
        // No account, or no quota, no row
        assert_eq!(storage(None), None);
        assert_eq!(storage(Some(&crate::AccountInfo::default())), None);
    }

    #[test]
    fn ago_in_plain_words() {
        assert_eq!(ago(30_000), "just now");
        assert_eq!(ago(59_000), "just now");
        assert_eq!(ago(60_000), "1 min ago");
        assert_eq!(ago(120_000), "2 min ago");
        assert_eq!(ago(3_599_000), "59 min ago");
        assert_eq!(ago(3_600_000), "1 h ago");
        assert_eq!(ago(2 * 3_600_000), "2 h ago");
        assert_eq!(ago(86_399_000), "23 h ago");
        assert_eq!(ago(86_400_000), "1 day ago");
        assert_eq!(ago(3 * 86_400_000), "3 days ago");
        assert_eq!(ago(-5_000), "just now");
    }
}
