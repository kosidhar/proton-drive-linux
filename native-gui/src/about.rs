//! Settings' About & help card (#96): the app's, the daemon's and the drive helper's versions, with a warning when
//! they differ; the logs folder; diagnostics to copy into a bug report; and the notice that this isn't Proton's app.

use std::path::Path;
use std::time::{Duration, Instant};

use eframe::egui::{self, Align, RichText};

use crate::home::{open_externally, open_in_browser, screenshot};
use crate::settings::card_heading;
use crate::{
    action_button, card_frame, ButtonKind, ProtonDriveNativeApp, TEXT_MUTED, TEXT_PRIMARY, UNOFFICIAL_SOURCE_LEAD,
    UNOFFICIAL_SOURCE_LINK, UNOFFICIAL_SOURCE_URL, WARNING_TEXT,
};

const RESTART_HINT: &str =
    "Quit Proton Drive from the tray and open it again. If that doesn't help, two installs may be mixed, such as an AppImage and a package.";

/// What the card says when the daemon or the helper isn't the app's version. A daemon that sends no version is older
/// than the app (it came before this card); a helper that gave none (not found, or too old to say) isn't warned about.
pub(crate) fn version_warning(app: &str, daemon: Option<&str>, helper: Option<&str>) -> Option<String> {
    let mut lines = Vec::new();
    match daemon {
        None => lines.push(format!("The background service is an older version than the app ({app}).")),
        Some(daemon) if daemon != app => lines.push(format!("The background service is {daemon} but the app is {app}.")),
        Some(_) => {}
    }
    if let Some(helper) = helper.filter(|helper| *helper != app) {
        lines.push(format!("The drive helper is {helper} but the app is {app}."));
    }
    (!lines.is_empty()).then(|| format!("{} {RESTART_HINT}", lines.join(" ")))
}

/// The system's name, from /etc/os-release's PRETTY_NAME
pub(crate) fn os_name(os_release: &str) -> Option<String> {
    os_release
        .lines()
        .find_map(|line| line.strip_prefix("PRETTY_NAME="))
        .map(|value| value.trim().trim_matches('"').to_string())
        .filter(|name| !name.is_empty())
}

/// How the app was installed, told by where it runs from, without saying the path
pub(crate) fn install_kind(appimage: Option<&str>, exe: &Path, home: &Path) -> &'static str {
    if appimage.is_some_and(|path| !path.is_empty()) {
        "AppImage"
    } else if exe.starts_with("/usr") || exe.starts_with("/opt") {
        "package"
    } else if exe.starts_with(home) {
        "user install"
    } else {
        "other"
    }
}

/// What Copy diagnostics tells. It has no field for the account's email, a file's name or the session file's path.
pub(crate) struct Diagnostics {
    pub app: String,
    pub daemon: Option<String>,
    pub helper: Option<String>,
    pub os: Option<String>,
    pub desktop: Option<String>,
    pub install: &'static str,
    pub layout: Option<String>,
    pub mounted: Option<bool>,
    pub state: String,
    pub files: u64,
    pub folders: u64,
    pub last_sync_at: Option<i64>,
    pub logged_in: bool,
    pub session_storage: Option<String>,
    pub last_error: Option<String>,
    /// Whether the daemon answered its last status request: if not, the rest is what it said last
    pub daemon_online: bool,
}

/// One `key: value` line each. The last error, which may name a file or folder, only when the user ticked it, and then
/// with the home folder as `~`.
pub(crate) fn diagnostics_text(d: &Diagnostics, home: &str, include_error: bool) -> String {
    let known = |value: &Option<String>| value.clone().unwrap_or_else(|| "unknown".into());
    let yes_no = |value: bool| if value { "yes" } else { "no" };
    let mut lines = vec![
        format!("app: {}", d.app),
        match (d.daemon_online, d.daemon.as_deref()) {
            (false, _) => "background service: not reachable".to_string(),
            (true, Some(daemon)) => format!("background service: {daemon}"),
            (true, None) => "background service: unknown (older than the app)".to_string(),
        },
        format!("drive helper: {}", known(&d.helper)),
        format!("system: {}", known(&d.os)),
        format!("desktop: {}", known(&d.desktop)),
        format!("install: {}", d.install),
        format!("layout: {}", known(&d.layout)),
        format!("drive mounted: {}", d.mounted.map_or("unknown", yes_no)),
        format!("state: {}{}", d.state, if d.daemon_online { "" } else { " (last known)" }),
        format!("synced: {} files, {} folders", d.files, d.folders),
        format!("last sync: {}", d.last_sync_at.map_or_else(|| "never".into(), utc_minute)),
        format!("signed in: {}", yes_no(d.logged_in)),
        format!("session: {}", known(&d.session_storage)),
    ];
    if let Some(error) = d.last_error.as_deref().filter(|_| include_error) {
        lines.push(format!("last error: {}", tilde_home(error, home)));
    }
    lines.join("\n") + "\n"
}

/// The home folder as `~` wherever it is whole: followed by `/`, the end, or anything that can't go on a folder's
/// name (`/home/u'`), but not the start of another one (`/home/user`)
fn tilde_home(text: &str, home: &str) -> String {
    let home = home.trim_end_matches('/');
    if home.is_empty() {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(home) {
        let after = &rest[at + home.len()..];
        let whole = !after.starts_with(|c: char| c.is_alphanumeric() || matches!(c, '.' | '_' | '-'));
        out.push_str(&rest[..at]);
        out.push_str(if whole { "~" } else { home });
        rest = after;
    }
    out.push_str(rest);
    out
}

/// Epoch milliseconds as `YYYY-MM-DD HH:MM UTC`
fn utc_minute(ms: i64) -> String {
    let minutes = ms.div_euclid(60_000);
    let (days, minute_of_day) = (minutes.div_euclid(1440), minutes.rem_euclid(1440));
    let (year, month, day) = crate::share::civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02} {:02}:{:02} UTC", minute_of_day / 60, minute_of_day % 60)
}

/// The diagnostics of this app, its daemon and this computer
pub(crate) fn diagnostics(app: &ProtonDriveNativeApp) -> Diagnostics {
    let status = &app.status;
    let home = std::env::var_os("HOME").map(std::path::PathBuf::from).unwrap_or_default();
    let exe = std::env::current_exe().unwrap_or_default();
    Diagnostics {
        app: env!("CARGO_PKG_VERSION").into(),
        daemon: status.version.clone(),
        helper: status.helper_version.clone(),
        os: std::fs::read_to_string("/etc/os-release").ok().as_deref().and_then(os_name),
        desktop: std::env::var("XDG_CURRENT_DESKTOP").ok().filter(|desktop| !desktop.is_empty()),
        install: install_kind(std::env::var("APPIMAGE").ok().as_deref(), &exe, &home),
        layout: status.vfs.as_ref().map(|vfs| vfs.mode.clone()),
        mounted: status.vfs.as_ref().map(|vfs| vfs.mounted),
        state: status.state.clone(),
        files: status.stats.total_files,
        folders: status.stats.total_folders,
        last_sync_at: status.last_sync_at,
        logged_in: status.logged_in,
        session_storage: status.session_storage.clone(),
        last_error: status.last_error.clone(),
        daemon_online: app.daemon_online,
    }
}

const NOTICE: &str = "Not made by or affiliated with Proton AG. Proton Drive is a trademark of Proton AG.";
const LICENSE_URL: &str = "https://github.com/kosidhar/proton-drive-linux/blob/main/LICENSE";
const REPORT_URL: &str = "https://github.com/kosidhar/proton-drive-linux/issues/new";
const INCLUDE_ERROR: &str = "Include the last error (it may name a file or folder)";
/// How long "Copied" shows after Copy diagnostics
const COPIED_FOR: Duration = Duration::from_secs(2);

impl ProtonDriveNativeApp {
    /// The last card in Settings: versions (and a warning when they differ), the logs, diagnostics, the issue tracker,
    /// and the notice that this isn't Proton's app. A click on the sidebar's version scrolls here once.
    pub(crate) fn render_about_card(&mut self, ui: &mut egui::Ui) {
        let card = card_frame().show(ui, |ui| {
            ui.set_min_width(ui.available_width());
            card_heading(ui, "About & help", None, None);
            ui.add_space(10.0);
            let app = env!("CARGO_PKG_VERSION");
            let (daemon, helper) = (self.status.version.as_deref(), self.status.helper_version.as_deref());
            // Offline or before the first status arrives, the status is cached or empty: nothing to compare (#625)
            match (self.daemon_online && !self.initial_connecting)
                .then(|| version_warning(app, daemon, helper))
                .flatten()
            {
                None => {
                    ui.label(RichText::new(format!("Version {app}")).color(TEXT_PRIMARY()));
                }
                Some(warning) => {
                    let versions = format!(
                        "App {app} · Background service {} · Drive helper {}",
                        daemon.unwrap_or("older"),
                        // An older daemon says nothing of the helper; a newer one says null when it found none
                        helper.unwrap_or(if daemon.is_some() { "not found" } else { "unknown" })
                    );
                    ui.label(RichText::new(versions).color(TEXT_PRIMARY()));
                    ui.add_space(4.0);
                    ui.label(RichText::new(warning).color(WARNING_TEXT()));
                }
            }
            ui.add_space(10.0);
            ui.horizontal_wrapped(|ui| {
                let log_dir = self.status.log_dir.clone();
                let logs_disabled_reason = if self.daemon_online && !self.initial_connecting {
                    "The background service is too old to say where its logs are"
                } else {
                    "The background service isn't reachable"
                };
                let open_logs = ui
                    .add_enabled_ui(log_dir.is_some(), |ui| {
                        action_button(ui, ButtonKind::Secondary, None, "Open logs folder", 32.0)
                    })
                    .inner
                    .on_disabled_hover_text(logs_disabled_reason);
                if let (true, Some(dir)) = (open_logs.clicked(), log_dir.as_deref()) {
                    open_externally(std::ffi::OsStr::new(dir), screenshot());
                }
                if action_button(ui, ButtonKind::Secondary, None, "Copy diagnostics", 32.0).clicked() {
                    let home = std::env::var("HOME").unwrap_or_default();
                    ui.ctx().copy_text(diagnostics_text(&diagnostics(self), &home, self.include_last_error));
                    self.diagnostics_copied_at = Some(Instant::now());
                }
                if action_button(ui, ButtonKind::Secondary, None, "Report a problem", 32.0).clicked() {
                    open_in_browser(REPORT_URL);
                }
                if let Some(at) = self.diagnostics_copied_at {
                    let left = COPIED_FOR.saturating_sub(at.elapsed());
                    if left.is_zero() {
                        self.diagnostics_copied_at = None;
                    } else {
                        ui.label(RichText::new("Copied").color(TEXT_MUTED()));
                        ui.ctx().request_repaint_after(left);
                    }
                }
            });
            ui.add_space(6.0);
            ui.checkbox(&mut self.include_last_error, INCLUDE_ERROR);
            ui.add_space(10.0);
            ui.label(RichText::new(NOTICE).size(12.5).color(TEXT_MUTED()));
            ui.horizontal_wrapped(|ui| {
                if ui.add(egui::Link::new(RichText::new("MIT License").size(12.5))).clicked() {
                    open_in_browser(LICENSE_URL);
                }
                ui.label(RichText::new(format!("· {UNOFFICIAL_SOURCE_LEAD}")).size(12.5).color(TEXT_MUTED()));
                if ui.add(egui::Link::new(RichText::new(UNOFFICIAL_SOURCE_LINK).size(12.5))).clicked() {
                    open_in_browser(UNOFFICIAL_SOURCE_URL);
                }
            });
        });
        // Asked again each frame until the card's top shows: egui may discard a frame, and its scroll with it
        if self.scroll_to_about {
            if ui.clip_rect().contains(card.response.rect.left_top()) {
                self.scroll_to_about = false;
            } else {
                ui.scroll_to_rect_animation(card.response.rect, Some(Align::TOP), egui::style::ScrollAnimation::none());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn matching_versions_give_no_warning() {
        assert_eq!(version_warning("0.1.5", Some("0.1.5"), Some("0.1.5")), None);
    }

    #[test]
    fn a_daemon_of_another_version_is_named_in_the_warning() {
        let warning = version_warning("0.1.5", Some("0.1.3"), Some("0.1.5")).expect("a warning");
        assert!(warning.contains("background service is 0.1.3") && warning.contains("the app is 0.1.5"), "{warning}");
        assert!(warning.contains("Quit Proton Drive from the tray"), "{warning}");
    }

    #[test]
    fn a_daemon_that_sends_no_version_is_older_than_the_app() {
        let warning = version_warning("0.1.5", None, None).expect("a warning");
        assert!(warning.contains("an older version than the app (0.1.5)"), "{warning}");
    }

    #[test]
    fn a_helper_of_another_version_is_named_and_a_missing_helper_is_not_warned_about() {
        let warning = version_warning("0.1.5", Some("0.1.5"), Some("0.1.4")).expect("a warning");
        assert!(warning.contains("drive helper is 0.1.4"), "{warning}");
        assert_eq!(version_warning("0.1.5", Some("0.1.5"), None), None);
    }

    #[test]
    fn the_os_is_its_pretty_name() {
        assert_eq!(os_name("NAME=\"Ubuntu\"\nPRETTY_NAME=\"Ubuntu 26.04 LTS\"\nID=ubuntu\n").as_deref(), Some("Ubuntu 26.04 LTS"));
        assert_eq!(os_name("PRETTY_NAME=Fedora\n").as_deref(), Some("Fedora"));
        assert_eq!(os_name("ID=arch\n"), None);
    }

    #[test]
    fn the_install_kind_is_told_by_where_the_app_runs_from() {
        let home = Path::new("/home/u");
        assert_eq!(install_kind(Some("/home/u/Apps/x.AppImage"), Path::new("/tmp/.mount_x/usr/bin/protondrive-gui"), home), "AppImage");
        assert_eq!(install_kind(None, Path::new("/usr/bin/protondrive-gui"), home), "package");
        assert_eq!(install_kind(None, Path::new("/opt/protondrive/protondrive-gui"), home), "package");
        assert_eq!(install_kind(None, Path::new("/home/u/.local/bin/protondrive-gui"), home), "user install");
        assert_eq!(install_kind(None, Path::new("/srv/protondrive-gui"), home), "other");
    }

    fn sample() -> Diagnostics {
        Diagnostics {
            app: "0.1.5".into(),
            daemon: Some("0.1.5".into()),
            helper: None,
            os: Some("Ubuntu 26.04 LTS".into()),
            desktop: Some("ubuntu:GNOME".into()),
            install: "user install",
            layout: Some("virtual".into()),
            mounted: Some(true),
            state: "error".into(),
            files: 1200,
            folders: 80,
            last_sync_at: Some(1_764_633_600_000), // 2025-12-02 00:00 UTC
            logged_in: true,
            session_storage: Some("file".into()),
            last_error: Some("Can't upload /home/u/ProtonDrive/secret.pdf".into()),
            daemon_online: true,
        }
    }

    #[test]
    fn diagnostics_say_when_the_service_isnt_reachable() {
        let mut d = sample();
        d.daemon_online = false;
        let text = diagnostics_text(&d, "/home/u", false);
        assert!(text.contains("background service: not reachable"), "{text}");
        assert!(text.contains("state: error (last known)"), "{text}");
        assert!(!text.contains("background service: 0.1.5"), "{text}");
    }

    #[test]
    fn a_ticked_last_error_hides_the_home_folder_itself_too() {
        let mut d = sample();
        for (error, shown) in [
            ("Can't read '/home/u'", "Can't read '~'"),
            ("Nothing in /home/u", "Nothing in ~"),
            ("Moved /home/u, /home/u/a", "Moved ~, ~/a"),
            ("Can't read /home/user/a", "Can't read /home/user/a"),
        ] {
            d.last_error = Some(error.into());
            let text = diagnostics_text(&d, "/home/u", true);
            assert!(text.contains(&format!("last error: {shown}\n")), "{error}: {text}");
        }
    }

    #[test]
    fn diagnostics_leave_out_the_last_error_until_it_is_ticked() {
        let text = diagnostics_text(&sample(), "/home/u", false);
        assert!(text.contains("app: 0.1.5"), "{text}");
        assert!(text.contains("drive helper: unknown"), "{text}");
        assert!(text.contains("last sync: 2025-12-02 00:00 UTC"), "{text}");
        assert!(text.contains("session: file"), "{text}");
        for leak in ["secret", "/home/u", "ProtonDrive", "@"] {
            assert!(!text.contains(leak), "{leak} in {text}");
        }
    }

    #[test]
    fn a_ticked_last_error_shows_home_as_a_tilde() {
        let text = diagnostics_text(&sample(), "/home/u", true);
        assert!(text.contains("last error: Can't upload ~/ProtonDrive/secret.pdf"), "{text}");
        assert!(!text.contains("/home/u") && !text.contains('@'), "{text}");
        let mut other = sample();
        other.last_error = Some("Can't read /home/user/a".into());
        assert!(diagnostics_text(&other, "/home/u", true).contains("/home/user/a"), "another home stays whole");
    }
}
