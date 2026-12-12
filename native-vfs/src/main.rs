// protondrive-vfs: mounts the Proton Drive folder as a FUSE view of the daemon's backing store plus the cloud's
// online-only files, which download when an app opens them.
//
// protondrive-vfs --mountpoint <dir> --backing <dir> --socket <path> [--shared-cache <dir>] [--shared-work <dir>] [--stream-cache <dir>]
// Exit 0: the session ended because the drive was unmounted (eject). 2: the mount failed. 1: any other error.

/// A line on stderr, which is the daemon's vfs.log: a write that fails (a full disk, say) is dropped, never a panic as
/// with eprintln!, which on a session thread would end the drive.
macro_rules! log {
    ($($arg:tt)*) => {{
        use std::io::Write as _;
        let _ = writeln!(std::io::stderr(), $($arg)*);
    }};
}

mod daemon;
mod events;
mod fs;
mod inodes;
mod listing;
mod notices;
mod readers;
mod retries;
mod streams;
mod trash;
mod unlinker;

use std::ffi::OsString;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use fuser::{Config, MountOption, Session};

const USAGE: &str =
    "usage: protondrive-vfs --mountpoint <dir> --backing <dir> --socket <path> [--shared-cache <dir>] [--shared-work <dir>] [--stream-cache <dir>]";

#[derive(Debug, PartialEq)]
struct Args {
    mountpoint: PathBuf,
    backing: PathBuf,
    socket: PathBuf,
    /// Where the daemon downloads the Shared with me folder's opened files (#629): none from an older daemon, and the
    /// helper then opens nothing shared
    shared_cache: Option<PathBuf>,
    /// Where the working copies of edits of shared items are (#635): without it, the Shared with me folder is read-only
    shared_work: Option<PathBuf>,
    /// Where the daemon keeps the parts of large files read as they come (#516): without it, every file opens whole
    stream_cache: Option<PathBuf>,
}

fn parse_args(args: impl IntoIterator<Item = OsString>) -> Result<Args, String> {
    let (mut mountpoint, mut backing, mut socket, mut shared_cache, mut shared_work) = (None, None, None, None, None);
    let mut stream_cache = None;
    let mut args = args.into_iter();
    while let Some(flag) = args.next() {
        let slot = match flag.to_str() {
            Some("--mountpoint") => &mut mountpoint,
            Some("--backing") => &mut backing,
            Some("--socket") => &mut socket,
            Some("--shared-cache") => &mut shared_cache,
            Some("--shared-work") => &mut shared_work,
            Some("--stream-cache") => &mut stream_cache,
            _ => return Err(format!("unknown argument {flag:?}")),
        };
        let value = args.next().ok_or_else(|| format!("{} needs a value", flag.to_string_lossy()))?;
        *slot = Some(PathBuf::from(value));
    }
    match (mountpoint, backing, socket) {
        (Some(mountpoint), Some(backing), Some(socket)) => {
            Ok(Args { mountpoint, backing, socket, shared_cache, shared_work, stream_cache })
        }
        _ => Err("--mountpoint, --backing and --socket are all required".into()),
    }
}

/// A mount point in /proc/self/mountinfo, with its octal escapes (`\040` for a space) undone.
fn unescape_mount_point(field: &str) -> Vec<u8> {
    let bytes = field.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let octal = bytes.get(i + 1..i + 4).and_then(|d| u8::from_str_radix(std::str::from_utf8(d).ok()?, 8).ok());
        match (bytes[i], octal) {
            (b'\\', Some(b)) => {
                out.push(b);
                i += 4;
            }
            (b, _) => {
                out.push(b);
                i += 1;
            }
        }
    }
    out
}

/// The device of the drive's mount at `mountpoint` in mountinfo: the topmost one of its type there.
fn mount_device(mountinfo: &str, mountpoint: &Path) -> Option<u64> {
    let wanted = mountpoint.as_os_str().as_bytes();
    let device = |line: &str| {
        let fields: Vec<&str> = line.split(' ').collect();
        let fs_type = line.split(" - ").nth(1)?.split(' ').next()?;
        if fs_type != "fuse.protondrive" || fields.get(4).is_none_or(|f| unescape_mount_point(f) != wanted) {
            return None;
        }
        let (major, minor) = fields.get(2)?.split_once(':')?;
        Some(libc::makedev(major.parse().ok()?, minor.parse().ok()?))
    };
    mountinfo.lines().rev().find_map(device)
}

/// fusermount3 would stack a second mount on our own, hiding the first; refuse instead.
fn already_mounted(mountinfo: &str, mountpoint: &Path) -> bool {
    let wanted = mountpoint.as_os_str().as_bytes();
    mountinfo.lines().any(|l| l.split(' ').nth(4).is_some_and(|f| unescape_mount_point(f) == wanted))
}

fn main() {
    std::process::exit(run());
}

fn run() -> i32 {
    // The helper's own child, which unlinks what the trash drops (see unlinker.rs)
    let mut given = std::env::args_os().skip(1);
    if given.next().is_some_and(|first| first == unlinker::SUBCOMMAND) {
        return unlinker::serve(given.next().as_deref());
    }
    // Which helper the daemon runs, for the app's About & help card (#96)
    if std::env::args_os().skip(1).eq(["--version"]) {
        println!("protondrive-vfs {}", env!("CARGO_PKG_VERSION"));
        return 0;
    }
    let args = match parse_args(std::env::args_os().skip(1)) {
        Ok(args) => args,
        Err(msg) => {
            log!("protondrive-vfs: {msg}\n{USAGE}");
            return 1;
        }
    };
    // The kernel has already applied the app's umask to what it creates; the helper's own mustn't apply on top
    unsafe { libc::umask(0) };
    let daemon = daemon::DaemonClient::new(args.socket);
    let drive = match fs::DriveFs::new(&args.backing, daemon, args.shared_cache, args.shared_work) {
        Ok(drive) => drive,
        Err(err) => {
            log!("protondrive-vfs: can't open the backing store {}: {err}", args.backing.display());
            return 1;
        }
    };
    if let Some(dir) = args.stream_cache {
        drive.stream_from(dir);
    }
    // Missing, or a dead mount ("Transport endpoint is not connected"), fails here
    let mountpoint = match args.mountpoint.canonicalize() {
        Ok(path) => path,
        Err(err) => {
            log!("protondrive-vfs: can't mount on {}: {err}", args.mountpoint.display());
            return 2;
        }
    };
    if already_mounted(&std::fs::read_to_string("/proc/self/mountinfo").unwrap_or_default(), &mountpoint) {
        log!("protondrive-vfs: {} is already mounted", mountpoint.display());
        return 2;
    }

    let mut config = Config::default();
    config.mount_options = vec![
        MountOption::FSName("protondrive".into()),
        MountOption::Subtype("protondrive".into()),
        MountOption::DefaultPermissions,
        MountOption::NoAtime,
    ];
    config.n_threads = Some(4);
    drive.start_space_refresh();
    drive.start_keepalive();
    // Started before the session opens /dev/fuse, so that the child never holds it
    match unlinker::Unlinker::start() {
        Ok(unlinker) => drive.use_unlinker(unlinker),
        Err(err) => log!("protondrive-vfs: couldn't start the trash's unlinker ({err}): Files may count trashed items"),
    }
    drive.start_events();
    let (notifier, mount, notices) = (drive.notifier_slot(), drive.mount_slot(), drive.notices());
    let release_held = drive.held_releaser();
    let session = match Session::new(drive, &mountpoint, &config) {
        Ok(session) => session,
        Err(err) => {
            // fusermount3's own message ends with a newline
            log!("protondrive-vfs: can't mount on {}: {}", mountpoint.display(), err.to_string().trim_end());
            return 2;
        }
    };
    // Set before any request is served, so a download's open can always refresh the kernel's attributes
    let _ = notifier.set(session.notifier());
    // And so can what the trash drops be unlinked through this mount, and only this one (#236)
    let mountinfo = std::fs::read_to_string("/proc/self/mountinfo").unwrap_or_default();
    match mount_device(&mountinfo, &mountpoint) {
        Some(dev) => {
            let _ = mount.set(fs::Mount { path: mountpoint.clone(), dev });
        }
        None => log!("protondrive-vfs: the drive's mount isn't in mountinfo: Files may count trashed items"),
    }
    // Returns once the kernel ends the session, which an unmount does, the drive with it
    let ran = session.run();
    // A refused close still queued must reach the daemon, which may go on after an orderly eject (#322): the process
    // ending would stop its sender, whichever thread lets the drive go last. The daemon's SIGTERM after an unmount is
    // for a session that lingers; this one ended, so it is let finish (the daemon's SIGKILL still bounds it)
    unsafe { libc::signal(libc::SIGTERM, libc::SIG_IGN) };
    release_held(); // a rename still under way mustn't keep a refused close from it (#323)
    notices.finish();
    match ran {
        Ok(()) => 0,
        Err(err) => {
            log!("protondrive-vfs: the drive stopped: {err}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<OsString> {
        list.iter().map(OsString::from).collect()
    }

    #[test]
    fn parses_the_three_paths() {
        let parsed = parse_args(args(&["--socket", "/s", "--mountpoint", "/m", "--backing", "/b"])).unwrap();
        let (shared_cache, shared_work, stream_cache) = (None, None, None);
        let (mountpoint, backing, socket) = ("/m".into(), "/b".into(), "/s".into());
        assert_eq!(parsed, Args { mountpoint, backing, socket, shared_cache, shared_work, stream_cache });
    }

    // Where the Shared with me folder's opened files are (#629): an older daemon doesn't pass it
    #[test]
    fn parses_the_optional_shared_cache() {
        let given = ["--socket", "/s", "--mountpoint", "/m", "--backing", "/b", "--shared-cache", "/c"];
        assert_eq!(parse_args(args(&given)).unwrap().shared_cache, Some("/c".into()));
        assert!(parse_args(args(&["--mountpoint", "/m", "--backing", "/b", "--shared-cache", "/c"])).is_err());
    }

    // Where edits of shared items are kept (#635): without it the Shared with me folder stays read-only
    #[test]
    fn parses_the_optional_shared_work() {
        let given = ["--socket", "/s", "--mountpoint", "/m", "--backing", "/b", "--shared-work", "/w"];
        assert_eq!(parse_args(args(&given)).unwrap().shared_work, Some("/w".into()));
    }

    // Where the parts of large files are (#516): without it every file opens whole
    #[test]
    fn parses_the_optional_stream_cache() {
        let given = ["--socket", "/s", "--mountpoint", "/m", "--backing", "/b", "--stream-cache", "/p"];
        assert_eq!(parse_args(args(&given)).unwrap().stream_cache, Some("/p".into()));
    }

    #[test]
    fn refuses_missing_or_unknown_arguments() {
        assert!(parse_args(args(&["--mountpoint", "/m", "--backing", "/b"])).is_err());
        assert!(parse_args(args(&["--mountpoint"])).is_err());
        assert!(parse_args(args(&["--mountpoint", "/m", "--backing", "/b", "--socket", "/s", "--x", "1"])).is_err());
    }

    #[test]
    fn finds_a_mount_point_in_mountinfo_escapes_and_all() {
        let mountinfo = "36 35 98:0 / /mnt/my\\040drive rw,noatime master:1 - fuse.protondrive protondrive rw\n\
                         37 35 98:0 / /home/u/other rw - ext4 /dev/sda1 rw\n";
        assert!(already_mounted(mountinfo, Path::new("/mnt/my drive")));
        assert!(already_mounted(mountinfo, Path::new("/home/u/other")));
        assert!(!already_mounted(mountinfo, Path::new("/mnt/my")));
    }

    #[test]
    fn finds_the_device_of_the_drives_own_mount() {
        let mountinfo = "36 35 0:52 / /mnt/my\\040drive rw,noatime master:1 - fuse.protondrive protondrive rw\n\
                         37 35 8:1 / /mnt/my\\040drive rw - ext4 /dev/sda1 rw\n\
                         38 35 0:61 / /home/u/other rw - fuse.sshfs host: rw\n";
        assert_eq!(mount_device(mountinfo, Path::new("/mnt/my drive")), Some(libc::makedev(0, 52)));
        assert_eq!(mount_device(mountinfo, Path::new("/home/u/other")), None, "another file system's");
        assert_eq!(mount_device(mountinfo, Path::new("/mnt/my")), None);
        // Mounted again over the first: the topmost
        let again = format!("{mountinfo}39 36 0:70 / /mnt/my\\040drive rw - fuse.protondrive protondrive rw\n");
        assert_eq!(mount_device(&again, Path::new("/mnt/my drive")), Some(libc::makedev(0, 70)));
    }
}
