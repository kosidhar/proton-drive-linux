// The drive as the kernel sees it: the backing store's files plus the cloud's online-only ones, with an online-only
// file downloaded when a real app opens it. What apps write goes straight to the backing store, where the daemon's
// watcher picks it up; renames and deletes go to the daemon, which carries each out whole; and Move to Trash goes
// through the drive's own .Trash-<uid> (see trash.rs).

use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::{CString, OsStr, OsString};
use std::fs::{File, Metadata, OpenOptions, Permissions};
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{DirBuilderExt, FileExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool as AtomicFlag, AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use fuser::{
    BsdFileFlags, Errno, FileAttr, FileHandle, FileType, Filesystem, FopenFlags, Generation, INodeNo, InitFlags,
    KernelConfig, LockOwner, Notifier, OpenAccMode, OpenFlags, RenameFlags, ReplyAttr, ReplyCreate, ReplyData,
    ReplyDirectory, ReplyEmpty, ReplyEntry, ReplyOpen, ReplyStatfs, ReplyWrite, Request, TimeOrNow, WriteFlags,
};

use crate::daemon::{DaemonClient, DaemonError, Listed, Removal, Space, NOTICE_TIMEOUT};
use crate::events::{self, DriveEvent};
use crate::inodes::{Inodes, ROOT_INO};
use crate::listing::{self, Entry, Kind, VOLUME_INFO_CONTENT, VOLUME_INFO_NAME};
use crate::notices::{Notice, Notices};
use crate::readers::{classify_pid_open, opener_interrupted, process_comm, Reader};
use crate::retries::Retries;
use crate::streams::{open_part, Part, Streamed, Version};
use crate::trash::{TrashArea, TrashNode};
use crate::unlinker::Unlinker;

/// How long the kernel may keep an entry or its attributes.
const TTL: Duration = Duration::from_secs(1);
/// How long a folder's merged listing serves lookups, getattrs and readdirs.
const LISTING_TTL: Duration = Duration::from_secs(1);
/// How often the drive asks the daemon for the account's storage, and how soon again while it can't say (#181).
const SPACE_REFRESH: Duration = Duration::from_secs(120);
const SPACE_RETRY: Duration = Duration::from_secs(10);
/// How often a use of a deferred open that waits for another asks whether its own app gave up.
const SETTLE_CHECK: Duration = Duration::from_millis(500);
/// How often the daemon hears again of each file being replaced through the drive (#64).
const KEEPALIVE_EVERY: Duration = Duration::from_secs(30);

pub struct DriveFs {
    state: Arc<State>,
}

impl DriveFs {
    /// `shared_cache`: where the daemon downloads the Shared with me folder's opened files (#629); without it, nothing
    /// there opens.
    pub fn new(backing: &Path, daemon: DaemonClient, shared_cache: Option<PathBuf>, shared_work: Option<PathBuf>) -> std::io::Result<Self> {
        // Posted on a client of their own: nothing of the listings' backoff applies to them
        let poster = daemon.on_same_socket();
        let notices = Notices::start(move |notice| poster.notify(notice.route(), notice.body()));
        let drive = DriveFs::with_room(backing, daemon, None, notices)?;
        report_refusals(&drive.state.room, &drive.state.notices);
        if let Some(dir) = shared_work {
            let _ = drive.state.shared_work.set(dir);
        }
        if let Some(dir) = shared_cache {
            let _ = drive.state.shared_cache.set(dir);
        }
        Ok(drive)
    }

    /// Large online-only files are read in parts, from this cache of the daemon's (#516).
    pub fn stream_from(&self, cache: PathBuf) {
        let _ = self.state.stream_cache.set(cache);
    }

    /// Tests can supply their own reading of free space and record of the notices.
    fn with_room(backing: &Path, daemon: DaemonClient, room: Option<LocalRoom>, notices: Arc<Notices>) -> std::io::Result<Self> {
        // Pin the original directory for the lifetime of the mount and its worker threads. If storage disappears,
        // even a recursive mkdir for an online-only folder must never recreate the store or write to a replacement.
        // The trailing /. makes the root itself a directory for symlink_metadata and AT_SYMLINK_NOFOLLOW.
        let root = OpenOptions::new().read(true).custom_flags(libc::O_PATH | libc::O_DIRECTORY).open(backing)?;
        let backing = PathBuf::from(format!("/proc/self/fd/{}/.", root.as_raw_fd()));
        let room = room.unwrap_or_else(|| LocalRoom::of_disk(backing.clone()));
        let uid = unsafe { libc::getuid() };
        let (drops, dropped) = mpsc::channel();
        let state = Arc::new(State {
            _backing_dir: root,
            backing,
            daemon,
            inodes: Mutex::new(Inodes::new()),
            listings: Mutex::new(HashMap::new()),
            remembered: Mutex::new(Remembered::default()),
            listing_epoch: AtomicU64::new(0),
            fetching: Mutex::new(HashSet::new()),
            fetched: Condvar::new(),
            handles: Mutex::new(HashMap::new()),
            notifier: Arc::new(OnceLock::new()),
            mount: Arc::new(OnceLock::new()),
            unlinker: Mutex::new(None),
            unlinker_pid: AtomicU32::new(0),
            drops,
            trash: TrashArea::new(uid),
            next_fh: AtomicU64::new(1),
            uid,
            gid: unsafe { libc::getgid() },
            started: SystemTime::now(),
            space: Mutex::new(None),
            room,
            sessions: Mutex::new(HashMap::new()),
            writing_fhs: Mutex::new(HashSet::new()),
            notices,
            renaming: Mutex::new(Renames::default()),
            seen_dirs: Mutex::new(SeenDirs::default()),
            announced_gone: Mutex::new(HashMap::new()),
            announced_added: Mutex::new(HashMap::new()),
            shared_root: Mutex::new(None),
            shared_cache: OnceLock::new(),
            shared_work: OnceLock::new(),
            shared_room: OnceLock::new(),
            stream_cache: OnceLock::new(),
            outdated: Mutex::new(HashMap::new()),
            retries: Mutex::new(Retries::default()),
        });
        start_unlinker(Arc::downgrade(&state), dropped);
        Ok(DriveFs { state })
    }

    /// Keeps the account's storage up to date for statfs, on a thread of its own: statfs never waits on the daemon,
    /// let alone the network (#181).
    pub fn start_space_refresh(&self) {
        let state = Arc::downgrade(&self.state);
        std::thread::spawn(move || loop {
            let Some(state) = state.upgrade() else { return };
            let wait = match state.daemon.space() {
                Ok(space) => {
                    *lock(&state.space) = space;
                    if space.is_some() { SPACE_REFRESH } else { SPACE_RETRY }
                }
                // Not reachable for now: what it said last stays
                Err(_) => SPACE_RETRY,
            };
            drop(state);
            std::thread::sleep(wait);
        });
    }

    /// Tells the daemon again, every KEEPALIVE_EVERY, of each file being replaced through the drive (#64), on a thread
    /// of its own: a daemon that restarted meanwhile learns of them again, and one that hears nothing more of a file
    /// (a helper that died) stops waiting for it.
    pub fn start_keepalive(&self) {
        let state = Arc::downgrade(&self.state);
        let _ = std::thread::Builder::new().name("keepalive".into()).spawn(move || loop {
            std::thread::sleep(KEEPALIVE_EVERY);
            let Some(state) = state.upgrade() else { return };
            state.keepalive_tick();
        });
    }

    /// Subscribes to the daemon's `/fm/events` stream so open file manager windows hear when items are hidden,
    /// unhidden, or added/removed remotely outside FUSE (#408).
    pub fn start_events(&self) {
        let state = Arc::downgrade(&self.state);
        let socket = self.state.daemon.socket_path().to_path_buf();
        let _ = std::thread::Builder::new().name("vfs-events".into()).spawn(move || {
            events::follow_events(
                &socket,
                |event| {
                    if let Some(state) = state.upgrade() {
                        state.handle_drive_event(event);
                    }
                },
                || state.strong_count() == 0,
            );
        });
    }

    /// Where main puts the session's notifier, once the session exists, before it runs.
    pub fn notifier_slot(&self) -> Arc<OnceLock<Notifier>> {
        self.state.notifier.clone()
    }

    /// Where main puts the drive's mount, once the session exists, before it runs.
    pub fn mount_slot(&self) -> Arc<OnceLock<Mount>> {
        self.state.mount.clone()
    }

    /// What tells the daemon of the drive's writes, for main to finish once the session ends (#322).
    pub fn notices(&self) -> Arc<Notices> {
        self.state.notices.clone()
    }

    /// For main once the session ends: sends what renames still under way hold back (#323), before the notices finish.
    pub fn held_releaser(&self) -> impl Fn() {
        let state = Arc::downgrade(&self.state);
        move || {
            if let Some(state) = state.upgrade() {
                state.release_all_held();
            }
        }
    }

    /// Hands the drive the child that unlinks what the trash drops (see unlinker.rs). Before the session runs.
    pub fn use_unlinker(&self, unlinker: Unlinker) {
        self.state.unlinker_pid.store(unlinker.pid(), Ordering::SeqCst);
        *lock(&self.state.unlinker) = Some(unlinker);
    }
}

/// The drive as mounted: its mount point, and the device its files have there.
pub struct Mount {
    pub path: PathBuf,
    pub dev: u64,
}

/// Shared with the threads that wait for the daemon.
struct State {
    /// Held open for as long as the drive is mounted: `backing` goes through it
    _backing_dir: File,
    backing: PathBuf,
    daemon: DaemonClient,
    inodes: Mutex<Inodes>,
    listings: Mutex<HashMap<PathBuf, CachedListing>>,
    /// What the daemon last said is in each folder, shown while it gives no answer (#803)
    remembered: Mutex<Remembered>,
    /// Moves on with every change through the drive: a listing read while one happened isn't kept
    listing_epoch: AtomicU64,
    /// Folders whose listing is being fetched, and the signal that one fetch is done
    fetching: Mutex<HashSet<PathBuf>>,
    fetched: Condvar,
    /// Each open's inode number and what it is
    handles: Mutex<HashMap<u64, (u64, Handle)>>,
    notifier: Arc<OnceLock<Notifier>>,
    mount: Arc<OnceLock<Mount>>,
    /// The child that unlinks what the trash drops, until the thread that talks to it takes it; and its pid, 0 once
    /// it is gone
    unlinker: Mutex<Option<Unlinker>>,
    unlinker_pid: AtomicU32,
    /// Entry notifications queued for the unlinker child process (trash drops and external add/remove notices, #236, #408)
    drops: Sender<MountAction>,
    trash: TrashArea,
    next_fh: AtomicU64,
    uid: u32,
    gid: u32,
    started: SystemTime,
    /// The account's storage, as the daemon said last; None until it has (statfs then reports the local disk)
    space: Mutex<Option<Space>>,
    /// The guard that keeps the system disk from filling through the drive, whatever the account's storage (#295)
    room: LocalRoom,
    /// Each file open for writing through the drive, by inode number, while it is (#64)
    sessions: Mutex<HashMap<u64, WriteSession>>,
    /// The opens that write, each part of its file's session
    writing_fhs: Mutex<HashSet<u64>>,
    /// What the daemon is told of the sessions, sent on a thread of their own
    notices: Arc<Notices>,
    /// The renames through the drive the daemon is answering, each with the session notices it holds back (#323)
    renaming: Mutex<Renames>,
    /// Recently opened folders and the entries last shown for them, to diff against external daemon changes (#408)
    seen_dirs: Mutex<SeenDirs>,
    /// Entry currently being announced as removed through the mount by the unlinker child (#408)
    announced_gone: Mutex<HashMap<PathBuf, FileType>>,
    /// Entry currently being announced as added through the mount by the unlinker child (#408)
    announced_added: Mutex<HashMap<PathBuf, FileType>>,
    /// The read-only Shared with me folder's name at the top (#629), as the daemon's last answered top listing has it:
    /// its entry marked shared, unless a backing item of that name won it
    shared_root: Mutex<Option<OsString>>,
    /// Where the daemon downloads that folder's opened files: the helper opens none from anywhere else
    shared_cache: OnceLock<PathBuf>,
    /// Where the daemon keeps the working copies of edits of items shared with Editor access (#635); unset, the folder
    /// is read-only
    shared_work: OnceLock<PathBuf>,
    /// A guard of its own for them, when they are on another disk than My files (#787)
    shared_room: OnceLock<Option<LocalRoom>>,
    /// Where the daemon keeps the parts of large files read as they come (#516); unset, every file opens whole
    stream_cache: OnceLock<PathBuf>,
    /// Numbers whose path has a newer one, each with that path and the version read in parts under it (see `look_again`)
    outdated: Mutex<HashMap<u64, (PathBuf, Version)>>,
    /// The opens told so
    retries: Mutex<Retries>,
}

/// Recently opened folders and their last-known child entries, bounded so deep walks don't grow without limit (#408).
const SEEN_DIRS_MAX: usize = 128;

struct SeenDir {
    entries: HashMap<OsString, Kind>,
    /// Incremented on local FUSE mutations in this folder so unrelated activity elsewhere cannot starve reconciliation.
    epoch: u64,
}

#[derive(Default)]
struct SeenDirs {
    order: VecDeque<PathBuf>,
    dirs: HashMap<PathBuf, SeenDir>,
}

impl SeenDirs {
    fn record(&mut self, dir: &Path, entries: HashMap<OsString, Kind>) {
        let epoch = self.dirs.get(dir).map(|d| d.epoch).unwrap_or(0);
        if self.dirs.contains_key(dir) {
            self.order.retain(|p| p != dir);
        }
        self.order.push_back(dir.to_path_buf());
        self.dirs.insert(dir.to_path_buf(), SeenDir { entries, epoch });
        while self.dirs.len() > SEEN_DIRS_MAX {
            if let Some(oldest) = self.order.pop_front() {
                self.dirs.remove(&oldest);
            }
        }
    }

    fn get(&self, dir: &Path) -> Option<HashMap<OsString, Kind>> {
        self.dirs.get(dir).map(|d| d.entries.clone())
    }

    fn epoch(&self, dir: &Path) -> Option<u64> {
        self.dirs.get(dir).map(|d| d.epoch)
    }

    fn contains(&self, dir: &Path) -> bool {
        self.dirs.contains_key(dir)
    }

    fn tracked(&self) -> Vec<PathBuf> {
        self.order.iter().cloned().collect()
    }

    fn note_added(&mut self, parent: &Path, name: &OsStr, kind: Kind) {
        if let Some(dir) = self.dirs.get_mut(parent) {
            dir.entries.insert(name.to_os_string(), kind);
            dir.epoch = dir.epoch.wrapping_add(1);
        }
    }

    fn remove_subtree(&mut self, rel: &Path) {
        if !rel.as_os_str().is_empty() {
            self.dirs.retain(|d, _| !d.starts_with(rel));
            self.order.retain(|d| !d.starts_with(rel));
        }
    }

    fn note_removed(&mut self, rel: &Path) {
        if let (Some(parent), Some(name)) = (rel.parent(), rel.file_name()) {
            if let Some(dir) = self.dirs.get_mut(parent) {
                dir.entries.remove(name);
                dir.epoch = dir.epoch.wrapping_add(1);
            }
        }
        self.remove_subtree(rel);
    }

    fn note_moved(&mut self, from: &Path, to: &Path, moved_kind: Option<Kind>) {
        let from_kind = from.parent().zip(from.file_name()).and_then(|(p, n)| {
            let dir = self.dirs.get_mut(p)?;
            dir.epoch = dir.epoch.wrapping_add(1);
            dir.entries.remove(n)
        });
        if let (Some(parent), Some(name)) = (to.parent(), to.file_name()) {
            if let Some(dir) = self.dirs.get_mut(parent) {
                dir.epoch = dir.epoch.wrapping_add(1);
                if let Some(kind) = from_kind.or(moved_kind) {
                    dir.entries.insert(name.to_os_string(), kind);
                } else {
                    dir.entries.remove(name);
                }
            }
        }
        if !to.as_os_str().is_empty() {
            self.remove_subtree(to);
        }
        if !from.as_os_str().is_empty() {
            let moving: Vec<PathBuf> = self.dirs.keys().filter(|d| d.starts_with(from)).cloned().collect();
            for old in moving {
                let Ok(rest) = old.strip_prefix(from) else { continue };
                let new = if rest.as_os_str().is_empty() { to.to_path_buf() } else { to.join(rest) };
                if let Some(mut entry) = self.dirs.remove(&old) {
                    entry.epoch = entry.epoch.wrapping_add(1);
                    self.dirs.insert(new.clone(), entry);
                    for p in &mut self.order {
                        if *p == old {
                            *p = new.clone();
                        }
                    }
                }
            }
        }
    }
}

/// A file's write session: from the first open that writes to it to the last one's release. The daemon hears of both
/// (see notices.rs), and doesn't upload a file being replaced until it is closed (#64).
struct WriteSession {
    /// How many opens write to it
    handles: u32,
    /// Whether the session replaces the file: it was created in it, opened with O_TRUNC, or cut to nothing through it.
    /// A copy over a file does; a log or a database written in place doesn't
    replacing: bool,
    /// Whether a write or growth was refused for room (the guard's, #295, or the disk's own): the file may be cut short
    refused: bool,
}

struct CachedListing {
    at: Instant,
    listing: Arc<Listing>,
}

/// A folder's merged entries, indexed by name for the getattrs of a big folder.
struct Listing {
    entries: Vec<Entry>,
    by_name: HashMap<OsString, usize>,
}

/// How many entries `Remembered` holds in all, some 100 bytes each.
const REMEMBERED_ENTRIES: usize = 50_000;

/// What the daemon last said the cloud has in each folder, for while it gives no answer (#803). Without it, a daemon too
/// busy for a few seconds took everything online-only out of the drive, and apps heard "no such file": deleted.
#[derive(Default)]
struct Remembered {
    /// Each with when it was said, in answers so far
    folders: HashMap<PathBuf, (u64, Vec<Entry>)>,
    answers: u64,
    entries: usize,
}

impl Remembered {
    fn get(&self, folder: &Path) -> Option<Vec<Entry>> {
        self.folders.get(folder).map(|(_, entries)| entries.clone())
    }

    /// The daemon answered. What was in a folder that is no longer there goes too; past `limit` entries, so do the
    /// folders heard of longest ago, never this one.
    fn say(&mut self, folder: &Path, entries: Vec<Entry>, limit: usize) {
        let gone: Vec<PathBuf> = self.folders.get(folder).map_or(Vec::new(), |(_, before)| {
            let still: HashSet<&OsStr> = entries.iter().filter(|e| e.kind == Kind::Folder).map(|e| e.name.as_os_str()).collect();
            let folders = before.iter().filter(|e| e.kind == Kind::Folder && !still.contains(e.name.as_os_str()));
            folders.map(|e| folder.join(&e.name)).collect()
        });
        if !gone.is_empty() {
            self.drop_folders(|f, _| gone.iter().any(|g| f.starts_with(g)));
        }
        self.answers += 1;
        self.entries += entries.len();
        if let Some((_, before)) = self.folders.insert(folder.to_path_buf(), (self.answers, entries)) {
            self.entries -= before.len();
        }
        if self.entries > limit {
            let mut oldest: Vec<(u64, usize)> = self.folders.values().map(|(at, entries)| (*at, entries.len())).collect();
            oldest.sort_unstable();
            // To three quarters, so it isn't done again at each answer
            let (mut left, mut before) = (self.entries, 0);
            for (at, len) in oldest {
                if left <= limit / 4 * 3 || at == self.answers {
                    break;
                }
                left -= len;
                before = at;
            }
            self.drop_folders(|_, at| at <= before);
        }
    }

    /// The daemon refused to list the folder (signed out, say): what it said before of it, and all under it, goes.
    fn refuse(&mut self, folder: &Path) {
        self.drop_folders(|f, _| f.starts_with(folder));
    }

    /// `path` was renamed or deleted through the drive: it goes from its folder, and so does all under it.
    fn forget(&mut self, path: &Path) {
        self.drop_folders(|f, _| f.starts_with(path));
        let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else { return };
        if let Some((_, entries)) = self.folders.get_mut(parent) {
            let before = entries.len();
            entries.retain(|e| e.name != name);
            self.entries -= before - entries.len();
        }
    }

    fn drop_folders(&mut self, gone: impl Fn(&Path, u64) -> bool) {
        self.folders.retain(|folder, (at, _)| !gone(folder, *at));
        self.entries = self.folders.values().map(|(_, entries)| entries.len()).sum();
    }
}

impl Listing {
    fn new(entries: Vec<Entry>) -> Self {
        let by_name = entries.iter().enumerate().map(|(i, e)| (e.name.clone(), i)).collect();
        Listing { entries, by_name }
    }

    fn get(&self, name: &OsStr) -> Option<&Entry> {
        self.by_name.get(name).map(|&i| &self.entries[i])
    }
}

/// An app's open of a working copy (#635): the token its close names it by, and whether a write to it was refused for
/// room (then it may be cut short, and never uploads)
struct Working {
    file: File,
    token: Option<String>,
    refused: AtomicFlag,
}

#[derive(Clone)]
enum Handle {
    File(Arc<File>),
    /// An online-only file opened write-only, not downloaded until something writes through it
    Deferred(Arc<Deferred>),
    VolumeInfo,
    /// A Docs or Sheets placeholder's content, held in memory; only ever opened read-only (#430)
    Placeholder(Arc<[u8]>),
    /// A file of the Shared with me folder, opened read-only from the daemon's cache, never the backing store (#629)
    Cached(Arc<File>),
    /// An edit of an item shared with Editor access: its working copy, read-write, never the backing store (#635)
    Working(Arc<Working>),
    /// A large online-only file read in parts as they come, and the entry it was opened by; read-only (#516)
    Streamed(Arc<Streamed>, Arc<Entry>),
    /// A .trashinfo in the trash folder's info/
    TrashInfo(u64),
    /// The folder's rows as opendir saw them, so readdir's offsets stay valid while the folder changes.
    Dir(Arc<Vec<DirRow>>),
}

/// An online-only file opened write-only. It is downloaded only when something first writes through it (or cuts it to
/// a size short of what it is): truncate(1) opens write-only and then cuts the file to nothing, which needs nothing
/// from the cloud. A write-only open never reads, so the kernel's stale idea of the size can't cut a read short.
struct Deferred {
    ino: u64,
    flags: i32,
    state: Mutex<Settling>,
    settled: Condvar,
}

enum Settling {
    Pending,
    /// Being downloaded (or made empty) for one use; the others wait for it
    Busy,
    Open(Arc<File>),
    Failed(Errno),
}

struct DirRow {
    ino: u64,
    kind: FileType,
    name: OsString,
}

/// What a path of the drive is.
enum Node {
    Local(Metadata),
    Online(Entry),
    /// A Docs or Sheets document shown as a read-only file: its content, and when it changed (#430)
    Placeholder(Arc<[u8]>, SystemTime),
    VolumeInfo,
    Trash(TrashNode),
}

/// What a setattr changes in the backing store (owner and group stay the user's).
#[derive(Clone, Copy)]
struct AttrChange {
    mode: Option<u32>,
    size: Option<u64>,
    atime: Option<TimeOrNow>,
    mtime: Option<TimeOrNow>,
}

// A panic in one request mustn't make every later one fail on a poisoned lock
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

fn is_root(rel: &Path) -> bool {
    rel.as_os_str().is_empty()
}

/// A failed call to the daemon: the errno for the app, and the line for the log, written once the app has its reply.
struct Failure {
    errno: Errno,
    line: Option<String>,
}

/// The daemon's refusal of an app the user blocked: EACCES, and no log line, since a blocked tool walking a big
/// folder would otherwise write one for every file it tries.
fn blocked_refusal(err: &DaemonError) -> Option<Failure> {
    (err.errno == libc::EACCES && err.message.starts_with("Blocked:")).then_some(Failure { errno: Errno::EACCES, line: None })
}

/// The daemon's refusal of a download that would leave the system disk with less than the reserve (#301): ENOSPC, as
/// the guard gives a write that would (#295), and no log line, since it isn't an error (Home says the disk is full).
fn room_refusal(err: &DaemonError) -> Option<Failure> {
    (err.errno == libc::ENOSPC).then_some(Failure { errno: Errno::ENOSPC, line: None })
}

/// Why a file an app opened, or a part of it, didn't come from the daemon.
fn download_failure(rel: &str, err: &DaemonError) -> Failure {
    if let Some(failure) = blocked_refusal(err).or_else(|| room_refusal(err)) {
        return failure;
    }
    if err.errno == libc::EINTR {
        let line = format!("protondrive-vfs: stopped waiting for {rel:?}: the app waiting for it gave up");
        return Failure { errno: Errno::EINTR, line: Some(line) };
    }
    // Only what open(2) can sensibly report from a download
    let errno = if matches!(err.errno, libc::ENOENT | libc::EACCES | libc::EPERM) { err.errno } else { libc::EIO };
    let line = format!("protondrive-vfs: couldn't download {rel:?}: {}", err.message);
    Failure { errno: Errno::from_i32(errno), line: Some(line) }
}

impl Failure {
    fn log(&self) {
        if let Some(line) = &self.line {
            log!("{line}");
        }
    }
}

/// The errno for a change the daemon refused: its own, when it is one this call can give, else EIO, which is logged.
// What the daemon may answer a delete with, passed on to the caller; anything else is EIO
// (EROFS: the Shared with me folder, which this helper may not know by that name yet, #633)
const UNLINK_ERRNOS: &[i32] = &[libc::ENOENT, libc::EACCES, libc::EPERM, libc::EROFS, libc::EISDIR, libc::EIO];
const RMDIR_ERRNOS: &[i32] = &[libc::ENOENT, libc::EACCES, libc::ENOTEMPTY, libc::EPERM, libc::EROFS, libc::EIO];
const TRASH_ERRNOS: &[i32] = &[libc::ENOENT, libc::EACCES, libc::EPERM, libc::EROFS, libc::EIO];
// What the daemon may answer a delete in the Shared with me folder with: also EBUSY, for an edit still to upload (#654)
const SHARED_DELETE_ERRNOS: &[i32] = &[
    libc::ENOENT,
    libc::EACCES,
    libc::EPERM,
    libc::EROFS,
    libc::EISDIR,
    libc::ENOTDIR,
    libc::ENOTEMPTY,
    libc::EBUSY,
    libc::EIO,
];
// What the daemon may answer a change in the Shared with me folder with (#635)
const SHARED_ERRNOS: &[i32] = &[
    libc::ENOENT,
    libc::EEXIST,
    libc::EACCES,
    libc::EPERM,
    libc::EROFS,
    libc::EXDEV,
    libc::ENOSPC,
    libc::EISDIR,
    libc::ENOTDIR,
    libc::EIO,
];

fn refusal(what: &str, err: DaemonError, allowed: &[i32]) -> Failure {
    let errno = if allowed.contains(&err.errno) { err.errno } else { libc::EIO };
    let line = (errno == libc::EIO).then(|| format!("protondrive-vfs: couldn't {what}: {}", err.message));
    Failure { errno: Errno::from_i32(errno), line }
}

fn is_volume_info(rel: &Path) -> bool {
    rel == Path::new(VOLUME_INFO_NAME)
}

fn node_file_type(node: &Node) -> FileType {
    match node {
        Node::Local(meta) => {
            if meta.is_dir() {
                FileType::Directory
            } else {
                FileType::RegularFile
            }
        }
        Node::Online(entry) => {
            if entry.kind == Kind::Folder {
                FileType::Directory
            } else {
                FileType::RegularFile
            }
        }
        Node::Trash(trash_node) => match trash_node {
            TrashNode::Root | TrashNode::Files | TrashNode::Info => FileType::Directory,
            TrashNode::InfoFile { .. } | TrashNode::Gone => FileType::RegularFile,
        },
        Node::Placeholder(..) | Node::VolumeInfo => FileType::RegularFile,
    }
}

/// What a read of `size` bytes at `offset` gets of an in-memory file.
fn slice_of(content: &[u8], offset: u64, size: u32) -> &[u8] {
    let start = (offset as usize).min(content.len());
    let end = start.saturating_add(size as usize).min(content.len());
    &content[start..end]
}

/// Maps a folder's visible entries to `(name, Kind)`, excluding drive-internal metadata like `.xdg-volume-info`.
fn entries_kind_map(dir: &Path, entries: &[Entry]) -> HashMap<OsString, Kind> {
    entries
        .iter()
        .filter(|e| !listing::is_hidden_name(&e.name) && !(is_root(dir) && e.name == OsStr::new(VOLUME_INFO_NAME)))
        .map(|e| (e.name.clone(), e.kind))
        .collect()
}

/// An open that is back after it was told to look again (see `Retries`): kept as one until this goes, however it ends
struct Back(Arc<State>, u64);

impl Back {
    fn new(state: &Arc<State>, rel: &Path, tid: u32) -> Option<Back> {
        let id = lock(&state.retries).back(rel, tid)?;
        Some(Back(state.clone(), id))
    }
}

impl Drop for Back {
    fn drop(&mut self) {
        lock(&self.0.retries).done(self.1);
    }
}

/// The version being read in parts under that number (#516), if one is: only ever one is
fn version_read(handles: &HashMap<u64, (u64, Handle)>, ino: u64) -> Option<Version> {
    handles.values().find_map(|(of, open)| match open {
        Handle::Streamed(streamed, _) if *of == ino => Some(streamed.version()),
        _ => None,
    })
}

/// A backing file, opened as the app asked: its access mode, O_TRUNC, and O_APPEND (so an append lands at the end
/// even when the kernel's idea of the size is stale). A symlink there isn't part of the drive, so it isn't followed.
fn open_backing(path: &Path, flags: i32) -> std::io::Result<File> {
    let access = flags & libc::O_ACCMODE;
    OpenOptions::new()
        .read(access != libc::O_WRONLY)
        .write(access != libc::O_RDONLY)
        .custom_flags(libc::O_NOFOLLOW | (flags & (libc::O_TRUNC | libc::O_APPEND)))
        .open(path)
}

fn unix_time(secs: i64, nsecs: i64) -> SystemTime {
    let at = if secs >= 0 {
        UNIX_EPOCH.checked_add(Duration::from_secs(secs.unsigned_abs()))
    } else {
        UNIX_EPOCH.checked_sub(Duration::from_secs(secs.unsigned_abs()))
    };
    at.and_then(|t| t.checked_add(Duration::from_nanos(nsecs.max(0) as u64))).unwrap_or(UNIX_EPOCH)
}

fn time_spec(time: Option<TimeOrNow>) -> libc::timespec {
    let (tv_sec, tv_nsec) = match time {
        None => (0, libc::UTIME_OMIT),
        Some(TimeOrNow::Now) => (0, libc::UTIME_NOW),
        Some(TimeOrNow::SpecificTime(at)) => match at.duration_since(UNIX_EPOCH) {
            Ok(d) => (d.as_secs() as i64, i64::from(d.subsec_nanos())),
            Err(before) => {
                let d = before.duration();
                match d.subsec_nanos() {
                    0 => (-(d.as_secs() as i64), 0),
                    n => (-(d.as_secs() as i64) - 1, 1_000_000_000 - i64::from(n)),
                }
            }
        },
    };
    libc::timespec { tv_sec: tv_sec as libc::time_t, tv_nsec: tv_nsec as _ }
}

/// What a setattr is applied to: an open file (whose path may have moved on), or a backing path.
enum Target<'a> {
    File(&'a File),
    Path(&'a Path),
}

/// Applies a setattr to a backing file or folder. A size that grows the file is the guard's to allow (#295), and one
/// it refuses changes nothing: the size goes first.
fn apply_change(target: Target, change: &AttrChange, room: &LocalRoom) -> std::io::Result<()> {
    if let Some(size) = change.size {
        let opened;
        let file = match target {
            Target::File(file) => file,
            Target::Path(path) => {
                opened = OpenOptions::new().write(true).custom_flags(libc::O_NOFOLLOW).open(path)?;
                &opened
            }
        };
        let grows_by = growth(file.metadata()?.len(), 0, size);
        room.allow(grows_by).map_err(|errno| std::io::Error::from_raw_os_error(errno.code()))?;
        file.set_len(size)?;
    }
    if let Some(mode) = change.mode {
        let permissions = Permissions::from_mode(mode & 0o7777);
        match target {
            Target::File(file) => file.set_permissions(permissions)?,
            Target::Path(path) => std::fs::set_permissions(path, permissions)?,
        }
    }
    if change.atime.is_some() || change.mtime.is_some() {
        let times = [time_spec(change.atime), time_spec(change.mtime)];
        let done = match target {
            Target::File(file) => unsafe { libc::futimens(file.as_raw_fd(), times.as_ptr()) },
            Target::Path(path) => {
                let path = CString::new(path.as_os_str().as_bytes())?;
                unsafe { libc::utimensat(libc::AT_FDCWD, path.as_ptr(), times.as_ptr(), libc::AT_SYMLINK_NOFOLLOW) }
            }
        };
        if done != 0 {
            return Err(std::io::Error::last_os_error());
        }
    }
    Ok(())
}

/// An entry notification sent to the unlinker child process so kernel inotify watchers hear changes that happened
/// outside FUSE (#236, #408).
enum MountAction {
    TrashDrop { folder: u64, dir: PathBuf, name: OsString },
    AnnounceRemoved { folder: u64, dir: PathBuf, name: OsString, kind: Kind },
    AnnounceAdded { folder: u64, dir: PathBuf, name: OsString, kind: Kind },
}

/// The thread that drives the unlinker child process for trash drops (#236) and external entry add/remove
/// notifications (#408): the kernel tells its inotify watchers of unlink/rmdir/mkdir/mknod made through the mount,
/// and of nothing FUSE can send directly. The child never holds `/dev/fuse`, so it cannot deadlock shutdown.
fn start_unlinker(state: Weak<State>, actions: Receiver<MountAction>) {
    let _ = std::thread::Builder::new().name("trash-unlink".into()).spawn(move || {
        let mut child: Option<Unlinker> = None;
        let mut started = false;
        let stop_child = |state: &State, child: &mut Option<Unlinker>| {
            log!("protondrive-vfs: the trash's unlinker stopped: Files may not update live until refreshed");
            state.unlinker_pid.store(0, Ordering::SeqCst);
            if let Some(gone) = child.take() {
                gone.end();
            }
        };
        for action in actions {
            let Some(state) = state.upgrade() else { return };
            // Handed over before any request is served, so there by the first action if it ever is
            if !started {
                child = lock(&state.unlinker).take();
                started = true;
            }
            match action {
                MountAction::TrashDrop { folder, dir, name } => {
                    let asked = match (child.as_mut(), state.mount.get()) {
                        (Some(unlinker), Some(mount)) => {
                            Some(unlinker.unlink(mount.dev, folder, &mount.path.join(&dir), &name))
                        }
                        _ => None,
                    };
                    if let Some(Err(_)) = asked {
                        stop_child(&state, &mut child);
                    }
                    if state.after_unlink(asked.as_ref(), &dir.join(&name)) {
                        if let Some(notifier) = state.notifier.get() {
                            let _ = notifier.inval_entry(INodeNo(folder), &name);
                        }
                    }
                }
                MountAction::AnnounceRemoved { folder, dir, name, kind } => {
                    let rel = dir.join(&name);
                    let file_type = if kind == Kind::Folder { FileType::Directory } else { FileType::RegularFile };
                    // Skip if an item of the same kind reappeared in the meantime (kind replacement still unlinks old)
                    if state.resolve(&rel).is_some_and(|n| node_file_type(&n) == file_type) {
                        continue;
                    }
                    let old_ino = lock(&state.inodes).existing_ino(&rel);
                    lock(&state.announced_gone).insert(rel.clone(), file_type);
                    let asked = match (child.as_mut(), state.mount.get()) {
                        (Some(unlinker), Some(mount)) => {
                            Some(unlinker.unlink(mount.dev, folder, &mount.path.join(&dir), &name))
                        }
                        _ => None,
                    };
                    lock(&state.announced_gone).remove(&rel);
                    if let Some(Err(_)) = asked {
                        stop_child(&state, &mut child);
                    }
                    // On success, take_announced_gone_if_absent already removed the inode under the kernel's i_rwsem.
                    // Only clean up the old inode number on fallback so a concurrent create/mkdir's fresh inode stays intact.
                    if !matches!(asked, Some(Ok(true))) {
                        if let Some(ino) = old_ino {
                            if !state.resolve(&rel).is_some_and(|n| node_file_type(&n) == file_type) {
                                lock(&state.inodes).remove_if_ino(&rel, ino);
                            }
                        }
                    }
                    if matches!(asked, None | Some(Err(_))) {
                        if let Some(notifier) = state.notifier.get() {
                            let _ = notifier.inval_entry(INodeNo(folder), &name);
                        }
                    }
                }
                MountAction::AnnounceAdded { folder, dir, name, kind } => {
                    let rel = dir.join(&name);
                    let file_type = if kind == Kind::Folder { FileType::Directory } else { FileType::RegularFile };
                    if !state.resolve(&rel).is_some_and(|n| node_file_type(&n) == file_type) {
                        continue;
                    }
                    lock(&state.announced_added).insert(rel.clone(), file_type);
                    let asked = match (child.as_mut(), state.mount.get()) {
                        (Some(unlinker), Some(mount)) => {
                            let full_dir = mount.path.join(&dir);
                            Some(if kind == Kind::Folder {
                                unlinker.mkdir(mount.dev, folder, &full_dir, &name)
                            } else {
                                unlinker.mknod(mount.dev, folder, &full_dir, &name)
                            })
                        }
                        _ => None,
                    };
                    lock(&state.announced_added).remove(&rel);
                    if let Some(Err(_)) = asked {
                        stop_child(&state, &mut child);
                    }
                }
            }
        }
    });
}

/// What the daemon is told of a write session (#64), before the path it is told by: that path is read when it goes
/// out, which a rename under way delays (#323).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SessionNotice {
    Writing { replacing: bool },
    Closed { refused: bool, replaced: bool },
}

impl SessionNotice {
    fn at(self, path: String) -> Notice {
        match self {
            SessionNotice::Writing { replacing } => Notice::Writing { path, replacing },
            SessionNotice::Closed { refused, replaced } => Notice::Closed { path, refused, replaced },
        }
    }
}

/// The renames through the drive the daemon is answering, and the session notices waiting on them (#323). What a
/// rename moves, and what it replaces, keeps its old path in the inode table until the daemon has answered: a notice
/// for a file at or under either path waits, and so does every later one for that file, in order. Each goes out once
/// no rename covers it, with the file's path read then, whatever the renames did; nothing for a file gone meanwhile.
#[derive(Default)]
struct Renames {
    in_flight: Vec<(u64, PathBuf, PathBuf)>,
    held: Vec<(u64, SessionNotice)>,
    next_id: u64,
}

impl Renames {
    fn covers(&self, rel: &Path) -> bool {
        self.in_flight.iter().any(|(_, from, to)| rel.starts_with(from) || rel.starts_with(to))
    }
}

/// A rename through the drive while the daemon answers it (#323): ended with where it put the item, or dropped if it
/// didn't happen.
pub(crate) struct Renaming<'a> {
    state: &'a State,
    id: u64,
    ended: bool,
}

impl Drop for Renaming<'_> {
    fn drop(&mut self) {
        if !self.ended {
            self.state.finish_rename(self.id, None);
        }
    }
}

impl State {
    fn start_rename(&self, from: &Path, to: &Path) -> Renaming<'_> {
        let mut renames = lock(&self.renaming);
        let id = renames.next_id;
        renames.next_id += 1;
        renames.in_flight.push((id, from.to_path_buf(), to.to_path_buf()));
        Renaming { state: self, id, ended: false }
    }

    fn end_rename(&self, mut renaming: Renaming<'_>, moved: Option<(&Path, &Path)>) {
        renaming.ended = true;
        self.finish_rename(renaming.id, moved);
    }

    /// The inode table follows the rename, and the notices no rename covers any more go out, under the renames' lock:
    /// none read after this goes out ahead of them.
    fn finish_rename(&self, id: u64, moved: Option<(&Path, &Path)>) {
        let mut renames = lock(&self.renaming);
        if let Some((from, to)) = moved {
            self.moved(from, to);
        }
        renames.in_flight.retain(|(at, ..)| *at != id);
        self.release_held(&mut renames, false);
    }

    /// The held notices that can go out now (all of them when `all`), in order, each with its file's path as it is.
    fn release_held(&self, renames: &mut Renames, all: bool) {
        let held = std::mem::take(&mut renames.held);
        let mut waiting: HashSet<u64> = HashSet::new();
        for (ino, notice) in held {
            let rel = self.path_of(INodeNo(ino));
            let covered = rel.as_deref().is_some_and(|rel| renames.covers(rel));
            if !all && (covered || waiting.contains(&ino)) {
                waiting.insert(ino);
                renames.held.push((ino, notice));
            } else if let Some(path) = rel.as_deref().and_then(Path::to_str) {
                self.notices.send(notice.at(path.to_string()));
            }
        }
    }

    /// The drive ended: what renames still under way hold goes out now, with the paths as they are (#323).
    pub(crate) fn release_all_held(&self) {
        let mut renames = lock(&self.renaming);
        self.release_held(&mut renames, true);
    }

    /// Sends a session notice for the file numbered `ino`, with its path, or holds it while a rename covers it, or an
    /// earlier one for the file is held (#323). Called under the sessions' lock, so the daemon hears of a session's
    /// start and end in the order they happened. Nothing goes out for a file deleted or replaced through the drive (no
    /// path), nor one whose path isn't UTF-8 (the daemon can't sync it).
    fn session_notice(&self, ino: u64, notice: SessionNotice) {
        let mut renames = lock(&self.renaming);
        let rel = self.path_of(INodeNo(ino));
        let covered = rel.as_deref().is_some_and(|rel| renames.covers(rel));
        if covered || renames.held.iter().any(|(held, _)| *held == ino) {
            renames.held.push((ino, notice));
        } else if let Some(path) = rel.as_deref().and_then(Path::to_str) {
            self.notices.send(notice.at(path.to_string()));
        }
    }

    fn path_of(&self, ino: INodeNo) -> Option<PathBuf> {
        lock(&self.inodes).path_of(ino.0)
    }

    fn ino_of(&self, rel: &Path) -> u64 {
        lock(&self.inodes).ino_of(rel)
    }

    fn add_handle(&self, ino: u64, handle: Handle) -> FileHandle {
        let fh = self.next_fh.fetch_add(1, Ordering::Relaxed);
        lock(&self.handles).insert(fh, (ino, handle));
        FileHandle(fh)
    }

    fn handle(&self, fh: FileHandle) -> Option<Handle> {
        lock(&self.handles).get(&fh.0).map(|(_, handle)| handle.clone())
    }

    /// A file an app still has open under that number: what a change by number reaches once the item's path has gone
    /// (deleted or replaced through the drive)
    fn open_file_of(&self, ino: u64) -> Option<Arc<File>> {
        lock(&self.handles).values().find_map(|(of, handle)| match handle {
            Handle::File(file) if *of == ino => Some(file.clone()),
            _ => None,
        })
    }

    /// The size of the version read in parts under this number (#516), while it is open: newer than the listing's just
    /// after a change, and the kernel asks for a file's size without saying by which open
    fn streamed_size(&self, ino: u64) -> Option<u64> {
        lock(&self.handles).values().find_map(|(of, handle)| match handle {
            Handle::Streamed(streamed, _) if *of == ino => Some(streamed.size),
            _ => None,
        })
    }

    // The kernel keeps one set of pages for each number, which every program that maps the file into memory shares, and
    // so do most opens. So a number under which a version is being read in parts (#516) is that version's alone (#752):
    // an open of anything else at the path, a newer version or the file whole, gives the path a new number, as replacing
    // a file does on a disk, and answers ESTALE. The kernel then looks the path up again and opens what it finds there.
    // What is open under the old number reads on.

    /// The path of `ino` gets a new number at its next look-up, `ino` is stale from now on, and the open by `tid` that finds
    /// it so is to look again. The kernel does once, so the number it then finds must be one the open can have: the path
    /// also leaves a number a version is read in parts under since; and see `Retries`. `handles` is held throughout, so
    /// nothing is added under a number as it is left.
    fn look_again(&self, handles: &HashMap<u64, (u64, Handle)>, ino: u64, tid: u32, rel: &Path) -> Errno {
        let mut inodes = lock(&self.inodes);
        let mut outdated = lock(&self.outdated);
        for ino in [Some(ino), inodes.existing_ino(rel)].into_iter().flatten() {
            if let Some(version) = version_read(handles, ino) {
                outdated.entry(ino).or_insert_with(|| (rel.to_path_buf(), version));
                inodes.leave_path(ino);
            }
        }
        lock(&self.retries).told(rel, tid, Instant::now());
        Errno::ESTALE
    }

    /// An open that came for a number its path has left is told to look again as well.
    fn open_pathless(&self, ino: u64, tid: u32) -> Errno {
        let handles = lock(&self.handles);
        let left = lock(&self.outdated).get(&ino).map(|(rel, _)| rel.clone());
        left.map_or(Errno::ENOENT, |rel| self.look_again(&handles, ino, tid, &rel))
    }

    /// Why nothing is at a number's path: its path has a newer number, or it is gone.
    fn pathless(&self, ino: INodeNo) -> Errno {
        if lock(&self.outdated).contains_key(&ino.0) { Errno::ESTALE } else { Errno::ENOENT }
    }

    /// Opens a file that is here, or to be written: `add_open`, unless a version is being read in parts under this
    /// number.
    fn open_whole(&self, ino: u64, tid: u32, rel: &Path, handle: Handle, writing: Option<bool>, reply: ReplyOpen) {
        let mut handles = lock(&self.handles);
        if version_read(&handles, ino).is_some() || lock(&self.outdated).contains_key(&ino) {
            let errno = self.look_again(&handles, ino, tid, rel);
            drop(handles);
            return reply.error(errno);
        }
        let fh = self.next_fh.fetch_add(1, Ordering::Relaxed);
        handles.insert(fh, (ino, handle));
        drop(handles);
        if let Some(replacing) = writing {
            self.begin_writing(ino, fh, replacing);
        }
        reply.opened(FileHandle(fh), FopenFlags::empty())
    }

    fn is_trash_path(&self, rel: &Path) -> bool {
        self.trash.is_trash_path(&rel.to_string_lossy())
    }

    /// A new open's handle. An open that writes to a file (opened for writing, or created) is part of the file's write
    /// session (see begin_writing): `writing` says whether it replaces the file, and is None for one that doesn't
    /// write. Made before the open is answered, so its writes and release come after. Only a file's opens are: a
    /// .trashinfo is held in memory, and the volume info can't be written.
    fn add_open(&self, ino: u64, handle: Handle, writing: Option<bool>) -> FileHandle {
        let of_a_file = matches!(handle, Handle::File(_) | Handle::Deferred(_));
        let fh = self.add_handle(ino, handle);
        if let (true, Some(replacing)) = (of_a_file, writing) {
            self.begin_writing(ino, fh.0, replacing);
        }
        fh
    }


    // Write sessions (#64). The daemon hears of a file's first writer, of its session turning replacing, and of its
    // last writer's close; it uploads a file being replaced only once it is closed. Each notice is queued under the
    // sessions' lock, so the daemon hears of a session's start and end in the order they happened; the path is read
    // under it too, and under the renames' lock (see session_notice, #323): the locks go sessions, then renaming, then
    // inodes, and nothing takes them the other way (nor `handles` or `writing_fhs` with them). Queueing a notice never
    // waits (see notices.rs).

    /// Open `fh` writes to the file numbered `ino`: it starts its session, or joins it.
    fn begin_writing(&self, ino: u64, fh: u64, replacing: bool) {
        lock(&self.writing_fhs).insert(fh);
        let mut sessions = lock(&self.sessions);
        let session = sessions.entry(ino).or_insert(WriteSession { handles: 0, replacing: false, refused: false });
        let news = session.handles == 0 || (replacing && !session.replacing);
        session.handles += 1;
        session.replacing |= replacing;
        if news {
            let replacing = session.replacing;
            self.session_notice(ino, SessionNotice::Writing { replacing });
        }
    }

    /// The file numbered `ino` was cut to nothing: a session writing to it now replaces it.
    fn mark_replacing(&self, ino: u64) {
        let mut sessions = lock(&self.sessions);
        let Some(session) = sessions.get_mut(&ino).filter(|session| !session.replacing) else { return };
        session.replacing = true;
        self.session_notice(ino, SessionNotice::Writing { replacing: true });
    }

    /// A write or growth to the file numbered `ino` was refused for room: a session writing to it may leave it cut
    /// short.
    fn mark_refused(&self, ino: u64) {
        if let Some(session) = lock(&self.sessions).get_mut(&ino) {
            session.refused = true;
        }
    }

    /// The result of a write or growth to the file numbered `ino`, as it is, with a refusal for room marked (see
    /// mark_refused): the guard's ENOSPC (#295), or the disk's own.
    fn noting_refusal<T>(&self, ino: u64, outcome: Result<T, Errno>) -> Result<T, Errno> {
        if matches!(outcome, Err(errno) if errno == Errno::ENOSPC) {
            self.mark_refused(ino);
        }
        outcome
    }

    /// Open `fh` of the file numbered `ino` was released; if it was its session's last writer, the session ends, and
    /// the daemon hears of it under the path the file has now. A file deleted or replaced through the drive meanwhile
    /// has none: nothing is said of it.
    fn end_writing(&self, ino: u64, fh: u64) {
        if !lock(&self.writing_fhs).remove(&fh) {
            return;
        }
        let mut sessions = lock(&self.sessions);
        let Some(session) = sessions.get_mut(&ino) else { return };
        session.handles = session.handles.saturating_sub(1);
        if session.handles > 0 {
            return;
        }
        let Some(ended) = sessions.remove(&ino) else { return };
        self.session_notice(ino, SessionNotice::Closed { refused: ended.refused, replaced: ended.replacing });
    }

    /// Tells the daemon again of each file being replaced (see DriveFs::start_keepalive).
    fn keepalive_tick(&self) {
        let sessions = lock(&self.sessions);
        let replacing: Vec<u64> = sessions.iter().filter(|(_, s)| s.replacing).map(|(&ino, _)| ino).collect();
        drop(sessions);
        for ino in replacing {
            // Unless its session ended meanwhile, and the daemon heard so: queued under the lock, so never after the
            // session's close (a guard in an `if`'s condition would be let go before its body)
            let sessions = lock(&self.sessions);
            if sessions.get(&ino).is_some_and(|session| session.replacing) {
                self.session_notice(ino, SessionNotice::Writing { replacing: true });
            }
        }
    }

    /// The folder's merged listing: backing entries plus the daemon's, cached for a second. One fetch per folder at a
    /// time: other lookups there wait for its result rather than asking the daemon again.
    fn listing(&self, rel: &Path) -> Arc<Listing> {
        let mut fetching = lock(&self.fetching);
        loop {
            if let Some(fresh) = self.fresh_listing(rel) {
                return fresh;
            }
            if fetching.insert(rel.to_path_buf()) {
                break;
            }
            fetching = self.fetched.wait(fetching).unwrap_or_else(|e| e.into_inner());
        }
        drop(fetching);
        let _done = FetchDone { state: self, rel };
        let epoch = self.listing_epoch.load(Ordering::SeqCst);
        let shared = self.is_shared_path(rel);
        let local = if shared { Vec::new() } else { listing::read_local(&self.backing.join(rel)) };
        // A path that isn't UTF-8 can't be asked about, and the cloud has nothing under it anyway
        let remote = match rel.to_str().map(|r| self.daemon.listed(r, shared)) {
            Some(Listed::Entries(entries)) => {
                self.remember(rel, &entries, epoch);
                Some(entries)
            }
            Some(Listed::Refused) => {
                lock(&self.remembered).refuse(rel);
                None
            }
            // No answer says nothing of what is there: what it last said still shows (#803)
            Some(Listed::Silent) => lock(&self.remembered).get(rel),
            None => None,
        };
        if let (true, Some(remote)) = (is_root(rel), &remote) {
            self.note_shared_root(&local, remote);
        }
        // A shared folder the daemon couldn't list (Proton slow, say) answers empty this once, and is asked again at the
        // next lookup rather than shown empty for a while
        let keep = !(shared && remote.is_none());
        let mut entries = listing::merge_listing(local, remote.unwrap_or_default(), is_root(rel));
        if is_root(rel) {
            // The drive's own trash folder stands in for anything of that name, and isn't listed
            entries.retain(|e| e.name.as_os_str() != OsStr::new(self.trash.name()));
        }
        let merged = Arc::new(Listing::new(entries));
        let mut listings = lock(&self.listings);
        listings.retain(|_, c| c.at.elapsed() < LISTING_TTL);
        // Something changed through the drive while this was read: it answers this once, but isn't kept
        if keep && self.listing_epoch.load(Ordering::SeqCst) == epoch {
            listings.insert(rel.to_path_buf(), CachedListing { at: Instant::now(), listing: merged.clone() });
        } else {
            listings.remove(rel);
        }
        merged
    }

    /// Keeps what the daemon answered for a folder, unless something changed through the drive since `epoch`: it may
    /// have been read before that. Checked under the lock, which forget_listings takes after it counts a change.
    fn remember(&self, rel: &Path, entries: &[Entry], epoch: u64) {
        let mut remembered = lock(&self.remembered);
        if self.listing_epoch.load(Ordering::SeqCst) == epoch {
            remembered.say(rel, entries.to_vec(), REMEMBERED_ENTRIES);
        }
    }

    /// The folder's last listing, however old, without fetching one.
    fn cached_listing(&self, rel: &Path) -> Option<Arc<Listing>> {
        lock(&self.listings).get(rel).map(|c| c.listing.clone())
    }

    fn fresh_listing(&self, rel: &Path) -> Option<Arc<Listing>> {
        lock(&self.listings).get(rel).filter(|c| c.at.elapsed() < LISTING_TTL).map(|c| c.listing.clone())
    }

    fn forget_listing(&self, rel: &Path) {
        self.listing_epoch.fetch_add(1, Ordering::SeqCst);
        lock(&self.listings).remove(rel);
    }

    /// After a rename or delete: the listings of the folders these paths were in, and of the paths themselves and
    /// everything under them, are stale.
    fn forget_listings(&self, paths: &[&Path]) {
        self.listing_epoch.fetch_add(1, Ordering::SeqCst);
        lock(&self.listings)
            .retain(|folder, _| !paths.iter().any(|p| folder.starts_with(p) || p.parent() == Some(folder.as_path())));
        let mut remembered = lock(&self.remembered);
        for path in paths {
            remembered.forget(path);
        }
    }

    /// Whether the folder's cached listing has an online-only entry under that name (no fetch: the kernel's lookup
    /// of the name has just refreshed it).
    fn listed_online(&self, parent: &Path, name: &OsStr) -> bool {
        self.cached_listing(parent).is_some_and(|l| l.get(name).is_some_and(|e| !e.local))
    }

    /// The online-only entry the folder's listing has under that name.
    fn online_entry(&self, parent: &Path, name: &OsStr) -> Option<Entry> {
        self.listing(parent).get(name).filter(|e| !e.local).cloned()
    }

    /// Local wins, as in the merged listing, so a backing file or folder answers without asking the daemon: local
    /// entries keep working at full speed when the daemon is down or stuck.
    fn resolve(&self, rel: &Path) -> Option<Node> {
        if is_root(rel) {
            return std::fs::metadata(&self.backing).ok().map(Node::Local);
        }
        if self.is_trash_path(rel) {
            return self.trash.node(rel).map(Node::Trash);
        }
        let (parent, name) = (rel.parent()?, rel.file_name()?);
        if listing::is_hidden_name(name) {
            return None;
        }
        if is_volume_info(rel) {
            return Some(Node::VolumeInfo);
        }
        // Nothing of the Shared with me folder is in the backing store (#629)
        let local = || {
            let meta = std::fs::symlink_metadata(self.backing.join(rel)).ok().filter(|_| !self.is_shared_path(rel))?;
            (meta.is_file() || meta.is_dir()).then_some(Node::Local(meta))
        };
        let online = || {
            self.online_entry(parent, name).map(|entry| match &entry.placeholder {
                Some(content) if entry.kind == Kind::File => Node::Placeholder(content.clone(), entry.mtime),
                _ => Node::Online(entry),
            })
        };
        // Looked for here again: downloaded since the first look, it is no longer listed as online-only (#764)
        local().or_else(online).or_else(local)
    }

    /// Notes the Shared with me folder's name from the top's listing as the daemon answered it (#629): its entry marked
    /// shared, unless a backing item of that name wins it, as a backing item wins any name.
    fn note_shared_root(&self, local: &[Entry], remote: &[Entry]) {
        let root = remote
            .iter()
            .find(|e| e.shared && e.kind == Kind::Folder && !local.iter().any(|l| l.name == e.name))
            .map(|e| e.name.clone());
        *lock(&self.shared_root) = root;
    }

    /// Whether `rel` is the Shared with me folder or in it (#629).
    fn is_shared_path(&self, rel: &Path) -> bool {
        let Some(std::path::Component::Normal(first)) = rel.components().next() else { return false };
        lock(&self.shared_root).as_deref() == Some(first)
    }

    /// Why a change to `rel` is refused because it is in the read-only Shared with me folder, or is that folder (#629):
    /// every handler that changes anything asks first, for each path it touches.
    /// Links aren't made in the drive: EROFS from or into the Shared with me folder, as every change there (#633)
    fn link_refusal(&self, from: Option<&Path>, to: &Path) -> Errno {
        let shared = self.is_shared_path(to) || from.is_some_and(|f| self.is_shared_path(f));
        if shared { Errno::EROFS } else { Errno::EPERM }
    }

    fn shared_refusal(&self, rel: &Path) -> Option<Errno> {
        self.is_shared_path(rel).then_some(Errno::EROFS)
    }

    /// opendir's work: the folder's rows as listed now, held for readdir.
    fn open_dir(&self, ino: INodeNo, rel: PathBuf, reply: ReplyOpen) {
        let s = self;
        let entries: Vec<(OsString, FileType)> = if s.is_trash_path(&rel) {
            if !matches!(s.trash.node(&rel), Some(TrashNode::Root | TrashNode::Files | TrashNode::Info)) {
                return reply.error(Errno::ENOTDIR);
            }
            let kind = |folder: bool| if folder { FileType::Directory } else { FileType::RegularFile };
            s.trash.list(&rel).into_iter().map(|(name, folder)| (name, kind(folder))).collect()
        } else {
            let kind = |e: &Entry| if e.kind == Kind::Folder { FileType::Directory } else { FileType::RegularFile };
            let listed = s.listing(&rel);
            s.record_seen_dir(&rel, &listed.entries);
            listed.entries.iter().map(|e| (e.name.clone(), kind(e))).collect()
        };
        let parent_ino = rel.parent().map_or(ROOT_INO, |p| s.ino_of(p));
        let mut rows = vec![
            DirRow { ino: ino.0, kind: FileType::Directory, name: ".".into() },
            DirRow { ino: parent_ino, kind: FileType::Directory, name: "..".into() },
        ];
        let mut inodes = lock(&s.inodes);
        for (name, kind) in entries {
            rows.push(DirRow { ino: inodes.ino_of(&rel.join(&name)), kind, name });
        }
        drop(inodes);
        reply.opened(s.add_handle(ino.0, Handle::Dir(Arc::new(rows))), FopenFlags::empty());
    }

    /// Whether listing the folder `dir` would wait on Proton: a folder of the Shared with me folder without a fresh
    /// listing (#629). A request that needs one is answered on a thread of its own, so a slow listing never takes the
    /// few threads the kernel's requests come in on, and with them all of My files.
    fn listing_would_wait(&self, dir: &Path) -> bool {
        self.is_shared_path(dir) && self.fresh_listing(dir).is_none()
    }

    /// How long a listing of `rel` waits for the daemon: longer in the Shared with me folder, listed live (#629).
    fn listing_timeout(&self, rel: &Path) -> Duration {
        self.daemon.listing_timeout(self.is_shared_path(rel))
    }

    /// An open of a file of the Shared with me folder (#629), never for writing: the daemon downloads it into its cache,
    /// or has it there, and the file it names is opened read-only, only if it is in that cache. Never on a session
    /// thread: the download can take minutes.
    fn shared_open(&self, ino: u64, tid: u32, rel: &Path, flags: i32) -> Result<FileHandle, Errno> {
        if flags & libc::O_ACCMODE != libc::O_RDONLY || flags & (libc::O_TRUNC | libc::O_APPEND) != 0 {
            return self.shared_write_open(ino, rel, flags);
        }
        let (Some(parent), Some(name)) = (rel.parent(), rel.file_name()) else { return Err(Errno::ENOENT) };
        if !self.online_entry(parent, name).is_some_and(|e| e.kind == Kind::File) {
            return Err(Errno::ENOENT);
        }
        let answered = self.hydrate_unlogged(tid, rel).map_err(|failure| {
            failure.log();
            failure.errno
        })?;
        let file = self.open_cached(answered.as_deref()).map_err(|why| {
            log!("protondrive-vfs: won't open {rel:?}: {why}");
            Errno::EIO
        })?;
        self.refresh_size(ino);
        Ok(self.add_handle(ino, Handle::Cached(Arc::new(file))))
    }

    /// Whether the Shared with me folder can be changed at all: the helper was given where working copies go (#635).
    fn shared_editing(&self) -> bool {
        self.shared_work.get().is_some()
    }

    /// An open for writing of a file shared with Editor access: the daemon's working copy, read-write (#635). EROFS
    /// for one the owner may only view, and for all of them without --shared-work.
    fn shared_write_open(&self, ino: u64, rel: &Path, flags: i32) -> Result<FileHandle, Errno> {
        if !self.shared_editing() {
            return Err(Errno::EROFS);
        }
        let (Some(parent), Some(name)) = (rel.parent(), rel.file_name()) else { return Err(Errno::ENOENT) };
        match self.online_entry(parent, name) {
            Some(entry) if entry.kind == Kind::File && entry.writable => {}
            Some(entry) if entry.kind == Kind::File => return Err(Errno::EROFS),
            _ => return Err(Errno::ENOENT),
        }
        let Some(rel_str) = rel.to_str() else { return Err(Errno::EILSEQ) };
        let answered = self
            .daemon
            .shared_write(rel_str, flags & libc::O_TRUNC != 0)
            .map_err(|err| self.refused(&format!("write {rel_str:?}"), err, SHARED_ERRNOS))?;
        let file = self.open_working(answered.path.as_deref(), flags & libc::O_APPEND != 0).map_err(|why| {
            log!("protondrive-vfs: won't write {rel:?}: {why}");
            self.close_working(answered.token.clone(), rel_str, false);
            Errno::EIO
        })?;
        self.forget_listing(parent);
        let working = Working { file, token: answered.token, refused: AtomicFlag::new(false) };
        Ok(self.add_handle(ino, Handle::Working(Arc::new(working))))
    }

    /// A new file in a folder shared with Editor access: the daemon's new working copy, opened read-write (#635).
    fn shared_create(&self, rel: &Path, flags: i32) -> Result<(FileHandle, FileAttr), Errno> {
        if !self.shared_editing() {
            return Err(Errno::EROFS);
        }
        let Some(rel_str) = rel.to_str() else { return Err(Errno::EILSEQ) };
        let answered = self
            .daemon
            .shared_create(rel_str)
            .map_err(|err| self.refused(&format!("create {rel_str:?}"), err, SHARED_ERRNOS))?;
        let opened = self.open_working(answered.path.as_deref(), flags & libc::O_APPEND != 0).map_err(|why| {
            log!("protondrive-vfs: won't create {rel:?}: {why}");
            Errno::EIO
        });
        let (file, meta) = match opened.and_then(|file| file.metadata().map(|meta| (file, meta)).map_err(Errno::from)) {
            Ok(made) => made,
            Err(errno) => {
                self.close_working(answered.token.clone(), rel_str, false);
                return Err(errno);
            }
        };
        if let Some(parent) = rel.parent() {
            self.forget_listing(parent);
        }
        let ino = self.ino_of(rel);
        let attr = self.working_attr(ino, &meta);
        let working = Working { file, token: answered.token, refused: AtomicFlag::new(false) };
        Ok((self.add_handle(ino, Handle::Working(Arc::new(working))), attr))
    }

    /// A new folder in a folder shared with Editor access, made in Proton by the daemon (#635).
    fn shared_mkdir(&self, rel: &Path) -> Result<FileAttr, Errno> {
        if !self.shared_editing() {
            return Err(Errno::EROFS);
        }
        let (Some(rel_str), Some(parent), Some(name)) = (rel.to_str(), rel.parent(), rel.file_name()) else {
            return Err(Errno::EILSEQ);
        };
        self.daemon.shared_mkdir(rel_str).map_err(|err| self.refused(&format!("mkdir {rel_str:?}"), err, SHARED_ERRNOS))?;
        self.forget_listing(parent);
        let folder = Entry {
            name: name.to_os_string(),
            kind: Kind::Folder,
            size: 0,
            mtime: SystemTime::now(),
            local: false,
            placeholder: None,
            shared: true,
            writable: true,
        };
        Ok(self.attr(self.ino_of(rel), &Node::Online(folder)))
    }

    /// A truncate, without the app's open file, of a file shared with Editor access: through a working copy (#635).
    fn shared_truncate(&self, ino: u64, rel: &Path, size: u64) -> Result<FileAttr, Errno> {
        let Some(rel_str) = rel.to_str() else { return Err(Errno::EILSEQ) };
        let answered =
            self.daemon.shared_write(rel_str, size == 0).map_err(|err| self.refused(&format!("truncate {rel_str:?}"), err, SHARED_ERRNOS))?;
        let changed = self
            .open_working(answered.path.as_deref(), false)
            .map_err(|why| {
                log!("protondrive-vfs: won't truncate {rel:?}: {why}");
                Errno::EIO
            })
            .and_then(|file| self.set_working_len(&file, size).and_then(|()| file.metadata()).map_err(Errno::from));
        self.close_working(answered.token, rel_str, changed.as_ref().err() == Some(&Errno::ENOSPC));
        if let Some(parent) = rel.parent() {
            self.forget_listing(parent);
        }
        Ok(self.working_attr(ino, &changed?))
    }

    /// The last of an app's hold on a working copy: the daemon queues its upload once every writer has let go (#635).
    fn shared_released(self: &Arc<Self>, ino: u64, handle: &Handle) {
        let Handle::Working(working) = handle else { return };
        let rel = self.path_of(INodeNo(ino)).and_then(|rel| rel.to_str().map(String::from)).unwrap_or_default();
        self.close_working(working.token.clone(), &rel, working.refused.load(Ordering::SeqCst));
    }

    /// Tells the daemon an app let go of a working copy, by its open's token, through the notices' queue: retried,
    /// never dropped, never on the caller's thread
    fn close_working(&self, token: Option<String>, rel: &str, refused: bool) {
        self.notices.send(Notice::SharedClosed { token, path: rel.to_string(), refused });
    }

    /// The daemon makes the working folder on demand, so compare devices at the first edit. On the same disk,
    /// count both kinds of writes against the same reading of the space left.
    fn working_room(&self) -> &LocalRoom {
        let separate = self.shared_room.get_or_init(|| {
            let work = self.shared_work.get()?;
            if matches!((std::fs::metadata(&self.backing), std::fs::metadata(work)), (Ok(a), Ok(b)) if a.dev() == b.dev()) {
                return None;
            }
            let room = LocalRoom::of_disk(work.clone());
            report_refusals(&room, &self.notices);
            Some(room)
        });
        separate.as_ref().unwrap_or(&self.room)
    }

    /// A write to a working copy, through the disk guard; one it refuses marks the copy cut short (#635)
    fn working_write(&self, fh: FileHandle, offset: u64, data: &[u8]) -> Result<(), Errno> {
        let Some(Handle::Working(working)) = self.handle(fh) else { return Err(Errno::EBADF) };
        let written = Self::write_within_room(self.working_room(), &working.file, offset, data);
        if written == Err(Errno::ENOSPC) {
            working.refused.store(true, Ordering::SeqCst);
        }
        written
    }

    /// Whether a shared item is one the owner may change, from its folder's listing (#635)
    fn shared_writable(&self, rel: &Path) -> bool {
        let (Some(parent), Some(name)) = (rel.parent(), rel.file_name()) else { return false };
        self.online_entry(parent, name).is_some_and(|entry| entry.writable)
    }

    /// A working copy's new size: growing it is the guard's to allow, as for a backing file (#295, #635)
    fn set_working_len(&self, file: &File, size: u64) -> std::io::Result<()> {
        let grows_by = growth(file.metadata()?.len(), 0, size);
        self.working_room().allow(grows_by).map_err(|errno| std::io::Error::from_raw_os_error(errno.code()))?;
        file.set_len(size)
    }

    /// A working copy's attributes: the owner's to change
    fn working_attr(&self, ino: u64, meta: &Metadata) -> FileAttr {
        let mut attr = self.attr(ino, &Node::Local(meta.clone()));
        attr.perm = 0o644;
        attr
    }

    /// What an open file of the Shared with me folder is (#629): the downloaded file's size, read-only, with the item's
    /// time from its listing (the cache file's time is its last open, which the daemon's sweep counts from).
    /// An open file answers for itself, wherever its path went: None when `fh` isn't an open file's.
    fn open_attr(&self, ino: u64, fh: FileHandle) -> Option<FileAttr> {
        match self.handle(fh)? {
            Handle::File(file) => file.metadata().ok().map(|meta| self.attr(ino, &Node::Local(meta))),
            // Read-only still with its path gone (the folder hidden, or signed out): an app reads on to the end
            Handle::Cached(file) => {
                let meta = file.metadata().ok()?;
                Some(self.cached_attr(ino, self.path_of(INodeNo(ino)).as_deref(), &meta))
            }
            Handle::Working(working) => working.file.metadata().ok().map(|meta| self.working_attr(ino, &meta)),
            // Of the version it reads, whatever the listing says by now
            Handle::Streamed(streamed, entry) => {
                Some(FileAttr { size: streamed.size, ..self.attr(ino, &Node::Online((*entry).clone())) })
            }
            _ => None,
        }
    }

    /// What the file read in parts under this number is, if one is.
    fn streamed_attr(&self, ino: u64) -> Option<FileAttr> {
        let fh = lock(&self.handles).iter().find_map(|(fh, (of, handle))| {
            (*of == ino && matches!(handle, Handle::Streamed(..))).then_some(*fh)
        })?;
        self.open_attr(ino, FileHandle(fh))
    }

    fn cached_attr(&self, ino: u64, rel: Option<&Path>, meta: &Metadata) -> FileAttr {
        let mut attr = self.attr(ino, &Node::Local(meta.clone()));
        attr.perm = 0o444;
        let listed = rel.and_then(|rel| rel.parent().zip(rel.file_name())).and_then(|(parent, name)| {
            self.cached_listing(parent).and_then(|l| l.get(name).map(|e| e.mtime))
        });
        if let Some(mtime) = listed {
            (attr.atime, attr.mtime, attr.ctime, attr.crtime) = (mtime, mtime, mtime, mtime);
        }
        attr
    }

    /// The file the daemon named for an open in the Shared with me folder, only when it is a file right inside
    /// --shared-cache once every link is followed: the helper opens nothing else there.
    fn open_cached(&self, answered: Option<&Path>) -> Result<File, String> {
        let cache = self.shared_cache.get().ok_or("the helper was started without --shared-cache")?;
        let answered = answered.ok_or("the daemon named no cached file (an older daemon?)")?;
        let cache = std::fs::canonicalize(cache).map_err(|e| format!("no cache folder ({e})"))?;
        let real = std::fs::canonicalize(answered).map_err(|e| format!("no cached file ({e})"))?;
        // An edited file reads its working copy (#635)
        let work = self.shared_work.get().and_then(|w| std::fs::canonicalize(w).ok());
        if real.parent() != Some(cache.as_path()) && (work.is_none() || real.parent() != work.as_deref()) {
            return Err("the daemon named a file outside the cache".into());
        }
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&real)
            .map_err(|e| format!("the cached file won't open ({e})"))?;
        match file.metadata() {
            Ok(meta) if meta.is_file() => Ok(file),
            _ => Err("the cached file isn't a file".into()),
        }
    }

    /// The working copy the daemon named for an edit, only when it is a file right inside --shared-work once every link
    /// is followed: the only files the helper opens read-write outside the backing store (#635).
    fn open_working(&self, answered: Option<&Path>, append: bool) -> Result<File, String> {
        let work = self.shared_work.get().ok_or("the helper was started without --shared-work")?;
        let answered = answered.ok_or("the daemon named no working copy")?;
        let work = std::fs::canonicalize(work).map_err(|e| format!("no working folder ({e})"))?;
        let real = std::fs::canonicalize(answered).map_err(|e| format!("no working copy ({e})"))?;
        if real.parent() != Some(work.as_path()) {
            return Err("the daemon named a file outside the working folder".into());
        }
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .append(append)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&real)
            .map_err(|e| format!("the working copy won't open ({e})"))?;
        match file.metadata() {
            Ok(meta) if meta.is_file() => Ok(file),
            _ => Err("the working copy isn't a file".into()),
        }
    }

    /// Whether `rel` is a Docs or Sheets placeholder (a real file of its name wins, as in the listing).
    fn is_placeholder(&self, rel: &Path) -> bool {
        matches!(self.resolve(rel), Some(Node::Placeholder(..)))
    }

    /// Like `is_placeholder`, from the folder's cached listing alone (however old): a session thread never waits on
    /// the daemon for it (#437). The daemon refuses to change a placeholder too (#430), so a miss here is no risk.
    fn is_cached_placeholder(&self, rel: &Path) -> bool {
        let (Some(parent), Some(name)) = (rel.parent(), rel.file_name()) else { return false };
        if listing::is_hidden_name(name) || is_volume_info(rel) || self.is_trash_path(rel) {
            return false;
        }
        // A real file of its name wins, as in the listing
        if std::fs::symlink_metadata(self.backing.join(rel)).is_ok_and(|m| m.is_file() || m.is_dir()) {
            return false;
        }
        self.cached_listing(parent)
            .is_some_and(|l| l.get(name).is_some_and(|e| !e.local && e.kind == Kind::File && e.placeholder.is_some()))
    }

    /// Why renaming `from` to `to` is refused for what they name (the volume info, or a placeholder at either end),
    /// from cached listings only.
    fn rename_refusal(&self, from: &Path, to: &Path) -> Option<Errno> {
        let refused = is_volume_info(from)
            || is_volume_info(to)
            || self.is_cached_placeholder(from)
            || self.is_cached_placeholder(to);
        refused.then_some(Errno::EPERM)
    }

    /// Why creating `rel` is refused when it names a placeholder: its name is its owner's to change, in the cloud.
    fn create_refusal(&self, rel: &Path) -> Option<Errno> {
        self.is_placeholder(rel).then_some(Errno::EPERM)
    }

    /// An open of `rel` if it is a placeholder, else None. Served from the folder's listing (the one the lookup before
    /// the open read, however old; a fresh one only if `fetch`): no download, no write session. An open that could
    /// change it (for writing, truncating or appending) is refused. Without `fetch` it asks the daemon nothing, so a
    /// background reader or a sniff, which mustn't refresh a listing, can be asked first.
    fn placeholder_open(&self, ino: u64, rel: &Path, flags: i32, fetch: bool) -> Option<Result<FileHandle, Errno>> {
        let (parent, name) = (rel.parent()?, rel.file_name()?);
        let listed = |l: Arc<Listing>| l.get(name).filter(|e| !e.local).and_then(|e| e.placeholder.clone());
        let cached = self.cached_listing(parent).and_then(listed);
        let content = if fetch { cached.or_else(|| listed(self.listing(parent)))? } else { cached? };
        if flags & libc::O_ACCMODE != libc::O_RDONLY || flags & (libc::O_TRUNC | libc::O_APPEND) != 0 {
            return Some(Err(Errno::EPERM));
        }
        Some(Ok(self.add_handle(ino, Handle::Placeholder(content))))
    }

    fn attr(&self, ino: u64, node: &Node) -> FileAttr {
        let virtual_attr = |kind: FileType, perm: u16, size: u64, mtime: SystemTime| FileAttr {
            ino: INodeNo(ino),
            size,
            blocks: 0,
            atime: mtime,
            mtime,
            ctime: mtime,
            crtime: mtime,
            kind,
            perm,
            nlink: 1,
            uid: self.uid,
            gid: self.gid,
            rdev: 0,
            blksize: 4096,
            flags: 0,
        };
        match node {
            Node::Local(meta) => {
                let mtime = unix_time(meta.mtime(), meta.mtime_nsec());
                FileAttr {
                    ino: INodeNo(ino),
                    size: meta.len(),
                    blocks: meta.blocks(),
                    atime: unix_time(meta.atime(), meta.atime_nsec()),
                    mtime,
                    ctime: unix_time(meta.ctime(), meta.ctime_nsec()),
                    crtime: mtime,
                    kind: if meta.is_dir() { FileType::Directory } else { FileType::RegularFile },
                    perm: (meta.mode() & 0o7777) as u16,
                    // 1 for folders too: their backing link count misses online-only subfolders, and 1 tells find
                    // not to count on it
                    nlink: 1,
                    uid: self.uid,
                    gid: self.gid,
                    rdev: 0,
                    blksize: meta.blksize() as u32,
                    flags: 0,
                }
            }
            // The Shared with me folder's files are read-only (#629). Its folders keep their write bits: the kernel checks
            // them (default_permissions) before the helper sees a change, and the unlinker's announcements of a new or
            // gone share must get past that check. The helper refuses every other change there with EROFS
            // A shared file the owner may change has its write bits (#635)
            Node::Online(entry) => match (entry.kind, entry.shared && !entry.writable) {
                (Kind::File, false) => {
                    let size = self.streamed_size(ino).unwrap_or(entry.size);
                    virtual_attr(FileType::RegularFile, 0o644, size, entry.mtime)
                }
                (Kind::File, true) => virtual_attr(FileType::RegularFile, 0o444, entry.size, entry.mtime),
                (Kind::Folder, _) => virtual_attr(FileType::Directory, 0o755, 0, entry.mtime),
            },
            Node::Placeholder(content, mtime) => virtual_attr(FileType::RegularFile, 0o444, content.len() as u64, *mtime),
            Node::VolumeInfo => {
                virtual_attr(FileType::RegularFile, 0o444, VOLUME_INFO_CONTENT.len() as u64, self.started)
            }
            // GIO takes the trash folder only as a folder of the user's own; 0700 as it would make it
            Node::Trash(TrashNode::InfoFile { size, mtime, .. }) => {
                virtual_attr(FileType::RegularFile, 0o600, *size, *mtime)
            }
            Node::Trash(TrashNode::Gone) => virtual_attr(FileType::RegularFile, 0o600, 0, self.started),
            Node::Trash(_) => virtual_attr(FileType::Directory, 0o700, 0, self.started),
        }
    }

    /// Asks the daemon to download an online-only file into the backing store, giving up with EINTR as soon as
    /// thread `tid` (the app waiting for it) does: the daemon keeps downloading, so a later use finds the file here.
    fn hydrate(&self, tid: u32, rel: &Path) -> Result<(), Errno> {
        self.hydrate_unlogged(tid, rel).map(|_| ()).map_err(|failure| {
            failure.log();
            failure.errno
        })
    }

    /// hydrate, leaving the failure for the caller to log once it has replied. A file of the Shared with me folder is
    /// downloaded into the daemon's cache instead, and the answer is where (#629).
    fn hydrate_unlogged(&self, tid: u32, rel: &Path) -> Result<Option<PathBuf>, Failure> {
        // An online-only entry came from a UTF-8 listing, so its path is UTF-8
        let Some(rel_str) = rel.to_str() else { return Err(Failure { errno: Errno::EIO, line: None }) };
        let opener = if tid == 0 { None } else { process_comm(tid) };
        let answered = self.daemon.hydrate(rel_str, opener.as_deref(), &|| opener_interrupted(tid));
        if let Err(err) = answered {
            return Err(download_failure(rel_str, &err));
        }
        if let Some(parent) = rel.parent() {
            self.forget_listing(parent); // it is local now
        }
        Ok(answered.ok().flatten())
    }

    /// Opens an online-only file to read it in parts (#516); None when it is to be downloaded whole: a small one, one
    /// opened by a program that copies files, or with a daemon that has no streams.
    fn stream_open(&self, ino: u64, tid: u32, rel: &Path) -> Result<Option<FileHandle>, Failure> {
        let (Some(_), Some(rel_str)) = (self.stream_cache.get(), rel.to_str()) else { return Ok(None) };
        let entry = rel.parent().zip(rel.file_name()).and_then(|(parent, name)| self.online_entry(parent, name));
        let Some(entry) = entry else { return Ok(None) };
        let opener = if tid == 0 { None } else { process_comm(tid) };
        let opened = self.daemon.stream_open(rel_str, opener.as_deref(), &|| opener_interrupted(tid));
        let opened = opened.map_err(|err| download_failure(rel_str, &err))?;
        let Some((id, size, version)) = opened else { return Ok(None) };
        let streamed = Streamed::new(id, size, version);
        // Under this number only if whatever else was read in parts there is of the same version (see `look_again`), even if
        // the path has left it since. Not while the file is open whole, by an app that came first or from before its space
        // was freed, nor while an open of it may not be told to look again. Looked up and added in one step
        let mut handles = lock(&self.handles);
        let left = lock(&self.outdated).get(&ino).map(|(_, version)| version.clone());
        let stale = left.is_some();
        if left.or_else(|| version_read(&handles, ino)).is_some_and(|version| version != streamed.version()) {
            return Err(Failure { errno: self.look_again(&handles, ino, tid, rel), line: None });
        }
        let whole = |(of, handle): &(u64, Handle)| *of == ino && matches!(handle, Handle::File(_) | Handle::Deferred(_));
        if !stale && (lock(&self.retries).others(rel, tid, Instant::now()) || handles.values().any(whole)) {
            return Ok(None);
        }
        let fh = self.next_fh.fetch_add(1, Ordering::Relaxed);
        handles.insert(fh, (ino, Handle::Streamed(Arc::new(streamed), Arc::new(entry))));
        Ok(Some(FileHandle(fh)))
    }

    /// The part of an open file that holds the offset. One the daemon removed from its cache before it was opened here
    /// is asked for once more.
    fn stream_part(&self, streamed: &Streamed, tid: u32, offset: u64) -> Result<Part, Errno> {
        let Some(cache) = self.stream_cache.get() else { return Err(Errno::EIO) };
        let told = |line: String, errno: Errno| {
            if streamed.first_failure() {
                log!("protondrive-vfs: couldn't read a part of a file: {line}");
            }
            errno
        };
        let mut gone = None;
        for _ in 0..2 {
            let (path, start) = match self.daemon.stream_read(&streamed.id, offset, &|| opener_interrupted(tid)) {
                Ok(named) => named,
                Err(err) if err.errno == libc::EINTR => return Err(Errno::EINTR),
                Err(err) if err.errno == libc::ENOSPC => return Err(told(err.message, Errno::ENOSPC)),
                Err(err) => return Err(told(err.message, Errno::EIO)),
            };
            match open_part(cache, &path, start) {
                Ok(part) => return Ok(part),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => gone = Some(err),
                Err(err) => return Err(told(err.to_string(), Errno::EIO)),
            }
        }
        Err(told(gone.map_or_else(String::new, |err| err.to_string()), Errno::EIO))
    }

    /// The kernel still holds the listed size of a file just downloaded, which can be short of it (0 when the cloud
    /// claims none), and would cut the first read to it: drop its attributes (offset -1 leaves the pages alone).
    fn refresh_size(&self, ino: u64) {
        if let Some(notifier) = self.notifier.get() {
            let _ = notifier.inval_inode(INodeNo(ino), -1, 0);
        }
    }

    /// Runs on its own thread: waits for the daemon's download, then opens the file it placed in the backing store as
    /// the app asked (read-only, or read-write: a write session, see add_open).
    fn hydrate_and_open(&self, ino: u64, tid: u32, rel: PathBuf, flags: i32, reply: ReplyOpen) {
        if flags & libc::O_ACCMODE == libc::O_RDONLY {
            match self.stream_open(ino, tid, &rel) {
                Ok(Some(fh)) => {
                    self.refresh_size(ino);
                    // Past the kernel's cache of the file's pages, which would hold each part a second time
                    return reply.opened(fh, FopenFlags::FOPEN_DIRECT_IO);
                }
                Ok(None) => {}
                Err(failure) => {
                    reply.error(failure.errno);
                    return failure.log();
                }
            }
        }
        if let Err(failure) = self.hydrate_unlogged(tid, &rel) {
            reply.error(failure.errno);
            return failure.log();
        }
        let writing = (flags & libc::O_ACCMODE != libc::O_RDONLY).then_some(flags & libc::O_TRUNC != 0);
        match open_backing(&self.backing.join(&rel), flags) {
            Ok(file) => {
                self.refresh_size(ino);
                self.open_whole(ino, tid, &rel, Handle::File(Arc::new(file)), writing, reply)
            }
            Err(err) => {
                reply.error(Errno::EIO);
                log!("protondrive-vfs: {rel:?} was downloaded but won't open: {err}");
            }
        }
    }

    /// The backing folder for `rel`, made (with any missing above it, 0755) when only the cloud has it: a file saved
    /// into an online-only folder needs somewhere to go. The daemon takes such a folder for the cloud's own.
    fn backing_folder(&self, rel: &Path) -> Result<(), Errno> {
        if let Some(errno) = self.shared_refusal(rel) {
            return Err(errno);
        }
        match self.resolve(rel) {
            Some(Node::Local(meta)) if meta.is_dir() => Ok(()),
            // Whatever the helper knows of the folder's name, an entry the daemon marks shared never gets a backing
            // folder: nothing shared may reach My files (#629)
            Some(Node::Online(entry)) if entry.shared => Err(Errno::EROFS),
            Some(Node::Online(entry)) if entry.kind == Kind::Folder => {
                let missing = self.missing_backing_folders(rel);
                std::fs::DirBuilder::new().recursive(true).mode(0o755).create(self.backing.join(rel))?;
                // Each folder made changes the listing it is in
                for made in missing {
                    self.forget_listing(made.parent().unwrap_or(Path::new("")));
                }
                Ok(())
            }
            Some(Node::Trash(_)) => Err(Errno::EPERM),
            Some(_) => Err(Errno::ENOTDIR),
            None => Err(Errno::ENOENT),
        }
    }

    /// An online-only file about to be cut to nothing: the daemon puts an empty file in its place, with nothing from
    /// the cloud, and keeps what the drive showed of it as what its new content is an edit of. One already here (a
    /// download that finished meanwhile, say) is the file that gets cut. Never on a session thread.
    fn make_empty(&self, rel: &Path) -> Result<(), Errno> {
        // An online-only entry came from a UTF-8 listing, so its path is UTF-8
        let Some(rel_str) = rel.to_str() else { return Err(Errno::EIO) };
        let missing = self.missing_backing_folders(rel.parent().unwrap_or(Path::new("")));
        match self.daemon.truncate(rel_str) {
            Ok(()) => {}
            Err(err) if err.errno == libc::EEXIST => {}
            Err(err) => {
                let allowed = [libc::ENOENT, libc::EACCES, libc::EPERM, libc::EROFS, libc::EIO];
                return Err(self.refused(&format!("empty {rel_str:?}"), err, &allowed));
            }
        }
        // It is local now, and so is each folder the daemon made to hold it
        self.forget_listing(rel.parent().unwrap_or(Path::new("")));
        for made in missing {
            self.forget_listing(made.parent().unwrap_or(Path::new("")));
        }
        Ok(())
    }

    /// The folders of `rel` (itself included) missing from the backing store, deepest first, down from the nearest one
    /// that is there.
    fn missing_backing_folders<'a>(&self, rel: &'a Path) -> Vec<&'a Path> {
        let missing = |p: &&Path| !is_root(p) && std::fs::symlink_metadata(self.backing.join(p)).is_err();
        rel.ancestors().take_while(missing).collect()
    }

    /// The backing file behind a deferred open, put there now: downloaded, or made empty when it is about to be cut
    /// to nothing anyway. Uses that come at once wait for the first; a failed download fails every later use too, but
    /// an app that gave up waiting leaves it for the next use to try again. Never on a session thread.
    fn settle(&self, fh: FileHandle, deferred: &Deferred, tid: u32, empty: bool) -> Result<Arc<File>, Errno> {
        let mut state = lock(&deferred.state);
        loop {
            match &*state {
                Settling::Open(file) => return Ok(file.clone()),
                Settling::Failed(errno) => return Err(*errno),
                Settling::Pending => break,
                // Another use is settling it: this one gives up as soon as its own app does
                Settling::Busy if opener_interrupted(tid) => return Err(Errno::EINTR),
                Settling::Busy => {
                    state = match deferred.settled.wait_timeout(state, SETTLE_CHECK) {
                        Ok((state, _)) => state,
                        Err(poisoned) => poisoned.into_inner().0,
                    };
                }
            }
        }
        *state = Settling::Busy;
        drop(state);
        let guard = SettleGuard { deferred };
        let outcome = self.settle_now(deferred, tid, empty);
        std::mem::forget(guard);
        let mut state = lock(&deferred.state);
        *state = match &outcome {
            Ok(file) => Settling::Open(file.clone()),
            Err(errno) if *errno == Errno::EINTR => Settling::Pending,
            Err(errno) => Settling::Failed(*errno),
        };
        deferred.settled.notify_all();
        drop(state);
        if let Ok(file) = &outcome {
            // Later uses of this open go straight to the file
            if let Some((_, handle)) = lock(&self.handles).get_mut(&fh.0) {
                *handle = Handle::File(file.clone());
            }
        }
        outcome
    }

    fn settle_now(&self, deferred: &Deferred, tid: u32, empty: bool) -> Result<Arc<File>, Errno> {
        // Where the file is now: a rename meanwhile took its number along
        let rel = self.path_of(INodeNo(deferred.ino)).ok_or(Errno::ENOENT)?;
        let path = self.backing.join(&rel);
        // Something else may have put it here meanwhile
        match open_backing(&path, deferred.flags) {
            Ok(file) => return Ok(Arc::new(file)),
            Err(err) if err.kind() != std::io::ErrorKind::NotFound => return Err(err.into()),
            Err(_) => {}
        }
        if empty {
            self.make_empty(&rel)?;
        } else {
            self.hydrate(tid, &rel)?;
        }
        let file = open_backing(&path, deferred.flags).map_err(|err| {
            log!("protondrive-vfs: {rel:?} is here now but won't open: {err}");
            Errno::EIO
        })?;
        if !empty {
            self.refresh_size(deferred.ino);
        }
        Ok(Arc::new(file))
    }

    /// Applies a setattr to the backing store and answers with the attributes that result: through the app's open
    /// file when the kernel names one, otherwise by path; and once the path has gone (the item deleted or replaced
    /// through the drive), through a file the app still has open under that number.
    fn reply_after_change(&self, ino: INodeNo, file: Option<&File>, change: &AttrChange, reply: ReplyAttr) {
        match self.apply_setattr(ino, file, change) {
            Ok(meta) => reply.attr(&TTL, &self.attr(ino.0, &Node::Local(meta))),
            Err(err) => reply.error(err.into()),
        }
    }

    /// reply_after_change's change, and the attributes that result. A size it sets is part of the file's write
    /// session, if it has one: cut to nothing, the file is being replaced; a growth refused for room may leave it cut
    /// short (#64).
    fn apply_setattr(&self, ino: INodeNo, file: Option<&File>, change: &AttrChange) -> std::io::Result<Metadata> {
        let changed = self.apply_setattr_unnoted(ino, file, change);
        match &changed {
            Err(err) if err.raw_os_error() == Some(libc::ENOSPC) => self.mark_refused(ino.0),
            Ok(_) if change.size == Some(0) => self.mark_replacing(ino.0),
            _ => {}
        }
        changed
    }

    fn apply_setattr_unnoted(
        &self,
        ino: INodeNo,
        file: Option<&File>,
        change: &AttrChange,
    ) -> std::io::Result<Metadata> {
        match (file, self.path_of(ino)) {
            (Some(file), _) => apply_change(Target::File(file), change, &self.room).and_then(|()| file.metadata()),
            (None, Some(rel)) => {
                let path = self.backing.join(rel);
                apply_change(Target::Path(&path), change, &self.room).and_then(|()| std::fs::symlink_metadata(&path))
            }
            (None, None) => match self.open_file_of(ino.0) {
                Some(file) => apply_change(Target::File(&file), change, &self.room).and_then(|()| file.metadata()),
                None => Err(std::io::Error::from_raw_os_error(libc::ENOENT)),
            },
        }
    }

    /// A write through an app's open file of the file numbered `ino`. When it takes room on the disk (past the file's
    /// end, or into a hole), it is the guard's to allow (#295), and one it refuses writes nothing. An overwrite in
    /// place is never refused. A refusal for room, the guard's or the disk's, is marked in the file's write session.
    fn write_at(&self, ino: u64, file: &File, offset: u64, data: &[u8]) -> Result<(), Errno> {
        self.noting_refusal(ino, Self::write_within_room(&self.room, file, offset, data))
    }

    fn write_within_room(room: &LocalRoom, file: &File, offset: u64, data: &[u8]) -> Result<(), Errno> {
        let meta = file.metadata()?;
        let old_len = meta.len();
        // A file opened to append takes every write at its end, whatever offset the kernel sent (pwrite(2) on Linux)
        let flags = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETFL) };
        let at = if flags != -1 && flags & libc::O_APPEND != 0 { old_len } else { offset };
        let end = at.saturating_add(data.len() as u64);
        let holes = hole_bytes(&meta, at, end.min(old_len), seek_in(file));
        room.allow(growth(old_len, at, data.len() as u64).saturating_add(holes))?;
        Ok(file.write_all_at(data, offset)?)
    }

    /// A write through a deferred open: the file is put here first (that download isn't the guard's: the daemon
    /// refuses one that would leave the disk under the reserve, #301), then written as through any open file. A
    /// download refused for room is marked in the file's write session, as a write refused for room is. Never on a
    /// session thread.
    fn write_deferred(
        &self,
        fh: FileHandle,
        deferred: &Deferred,
        tid: u32,
        offset: u64,
        data: &[u8],
    ) -> Result<(), Errno> {
        let file = self.noting_refusal(deferred.ino, self.settle(fh, deferred, tid, false))?;
        self.write_at(deferred.ino, &file, offset, data)
    }

    /// A setattr through a deferred open (ftruncate, fchmod): the file is put here first, made empty when the change
    /// cuts it to nothing, then changed as through any open file. A download refused for room is marked in the file's
    /// write session, as for a write (see write_deferred). Never on a session thread.
    fn settle_to_change(
        &self,
        fh: FileHandle,
        deferred: &Deferred,
        tid: u32,
        size: Option<u64>,
    ) -> Result<Arc<File>, Errno> {
        self.noting_refusal(deferred.ino, self.settle(fh, deferred, tid, size == Some(0)))
    }

    /// Runs `work` on a thread of its own, for a call to the daemon that can take a while: never on a session thread.
    /// If the thread can't start, the reply that `work` holds is dropped, which answers EIO.
    fn on_worker(self: &Arc<Self>, name: &str, work: impl FnOnce(&State) + Send + 'static) {
        let state = self.clone();
        let _ = std::thread::Builder::new().name(name.into()).spawn(move || work(&state));
    }

    /// The errno for a rename, delete or truncate the daemon refused: its own, when it is one this call can give. A
    /// daemon that didn't answer in time gives EIO here; the deadline sent with the call makes it refuse the change
    /// if its turn comes after that, so nothing happens behind the app's back.
    fn refused(&self, what: &str, err: DaemonError, allowed: &[i32]) -> Errno {
        let failure = refusal(what, err, allowed);
        failure.log();
        failure.errno
    }

    /// refused, answering the app first: the reply never waits for the log.
    fn reply_refused(&self, reply: ReplyEmpty, what: &str, err: DaemonError, allowed: &[i32]) {
        let failure = refusal(what, err, allowed);
        reply.error(failure.errno);
        failure.log();
    }

    /// A rename through the drive, which the daemon carries out whole. Never on a session thread.
    fn rename_through_daemon(
        &self,
        from: &Path,
        from_str: &str,
        to: &Path,
        to_str: &str,
        no_replace: bool,
        tid: u32,
    ) -> Result<(), Errno> {
        // A close meanwhile names where the rename puts the file (#323); an early return here ends it as not done. What
        // was queued before reaches the daemon ahead of the rename, so it is told by the path the rename takes from it
        let renaming = self.start_rename(from, to);
        self.notices.wait_until_sent(NOTICE_TIMEOUT);
        let mut renamed = self.daemon.rename(from_str, to_str, no_replace);
        // An online-only file can't take another's place without its content here, and mv would answer EXDEV by
        // deleting the target before copying, which loses it if the copy then fails: downloaded first, the rename
        // keeps the target's identity (a new revision of it). Tried on any EXDEV, whatever this helper's listing says
        // (it may be backing off): the daemon refuses a download that doesn't apply, and that is the answer then
        if renamed.as_ref().is_err_and(|err| err.errno == libc::EXDEV) {
            self.hydrate(tid, from)?;
            renamed = self.daemon.rename(from_str, to_str, no_replace);
        }
        match renamed {
            Ok(()) => {
                self.end_rename(renaming, Some((from, to)));
                Ok(())
            }
            Err(err) => {
                drop(renaming);
                let allowed = [libc::ENOENT, libc::EEXIST, libc::EACCES, libc::EXDEV, libc::EPERM, libc::EROFS, libc::EIO];
                Err(self.refused(&format!("rename {from_str:?} to {to_str:?}"), err, &allowed))
            }
        }
    }

    /// Records the entries shown for a folder by `opendir` so external daemon changes can be diffed against them (#408).
    fn record_seen_dir(&self, dir: &Path, entries: &[Entry]) {
        if self.is_trash_path(dir) {
            return;
        }
        let map = entries_kind_map(dir, entries);
        lock(&self.seen_dirs).record(dir, map);
    }

    /// Fetches a folder's merged listing directly from backing + daemon, returning `Err` if the daemon cannot answer
    /// (unlike `listing()`, which falls back to local-only entries so browsing keeps working offline). Used when
    /// reconciling `/fm/events` so a transient daemon error never wipes online-only entries from open windows (#408).
    fn fetch_listing_fallible(&self, rel: &Path) -> Result<Arc<Listing>, DaemonError> {
        let epoch = self.listing_epoch.load(Ordering::SeqCst);
        let shared = self.is_shared_path(rel);
        let local = if shared { Vec::new() } else { listing::read_local(&self.backing.join(rel)) };
        let remote = match rel.to_str() {
            Some(r) => self.daemon.children_within(r, self.listing_timeout(rel))?,
            None => Vec::new(),
        };
        self.remember(rel, &remote, epoch);
        if is_root(rel) {
            self.note_shared_root(&local, &remote);
        }
        let mut entries = listing::merge_listing(local, remote, is_root(rel));
        if is_root(rel) {
            entries.retain(|e| e.name.as_os_str() != OsStr::new(self.trash.name()));
        }
        let merged = Arc::new(Listing::new(entries));
        let mut listings = lock(&self.listings);
        listings.retain(|_, c| c.at.elapsed() < LISTING_TTL);
        if self.listing_epoch.load(Ordering::SeqCst) == epoch {
            listings.insert(rel.to_path_buf(), CachedListing { at: Instant::now(), listing: merged.clone() });
        } else {
            listings.remove(rel);
        }
        Ok(merged)
    }

    fn handle_drive_event(&self, event: DriveEvent) {
        let mut dirs: Vec<PathBuf> = match event {
            DriveEvent::Reset => lock(&self.seen_dirs).tracked(),
            DriveEvent::Changed { paths, subtrees } => {
                let seen = lock(&self.seen_dirs);
                let tracked = seen.tracked();
                let mut set = HashSet::new();
                for path in paths {
                    if seen.contains(&path) {
                        set.insert(path.clone());
                    }
                    if let Some(parent) = path.parent() {
                        if seen.contains(parent) {
                            set.insert(parent.to_path_buf());
                        }
                    }
                }
                for subtree in subtrees {
                    if let Some(parent) = subtree.parent() {
                        if seen.contains(parent) {
                            set.insert(parent.to_path_buf());
                        }
                    }
                    for dir in &tracked {
                        if subtree.as_os_str().is_empty() || dir.starts_with(&subtree) {
                            set.insert(dir.clone());
                        }
                    }
                }
                set.into_iter().collect()
            }
        };
        // Reconcile shallowest folders first so removing a hidden parent drops tracked descendants before visiting them
        dirs.sort_by(|a, b| a.components().count().cmp(&b.components().count()).then_with(|| a.cmp(b)));
        for dir in dirs {
            self.reconcile_seen_dir(&dir);
        }
    }

    /// Re-fetches a previously opened folder's listing and queues kernel entry notifications for any names that
    /// appeared or disappeared outside FUSE (#408).
    fn reconcile_seen_dir(&self, dir: &Path) {
        if self.is_trash_path(dir) {
            return;
        }
        let Some(folder_ino) = lock(&self.inodes).existing_ino(dir) else { return };
        for _ in 0..3 {
            let Some(dir_epoch) = lock(&self.seen_dirs).epoch(dir) else { return };
            let Ok(fresh_listing) = self.fetch_listing_fallible(dir) else { return };
            let fresh = entries_kind_map(dir, &fresh_listing.entries);
            let mut seen = lock(&self.seen_dirs);
            if seen.epoch(dir) != Some(dir_epoch) {
                // A FUSE mutation touched this exact folder while we were fetching; retry so we don't misread it
                continue;
            }
            let Some(old) = seen.get(dir) else { return };
            let mut removed = Vec::new();
            let mut added = Vec::new();
            for (name, &old_kind) in &old {
                if fresh.get(name) != Some(&old_kind) {
                    removed.push((name.clone(), old_kind));
                }
            }
            for (name, &new_kind) in &fresh {
                if old.get(name) != Some(&new_kind) {
                    added.push((name.clone(), new_kind));
                }
            }
            seen.record(dir, fresh);
            // Evict tracked subdirectories of removed/replaced folders without deleting any same-name replacement in `dir`
            for (name, _) in &removed {
                seen.remove_subtree(&dir.join(name));
            }
            drop(seen);
            for (name, kind) in removed {
                let _ = self.drops.send(MountAction::AnnounceRemoved {
                    folder: folder_ino,
                    dir: dir.to_path_buf(),
                    name,
                    kind,
                });
            }
            for (name, kind) in added {
                let _ = self.drops.send(MountAction::AnnounceAdded {
                    folder: folder_ino,
                    dir: dir.to_path_buf(),
                    name,
                    kind,
                });
            }
            return;
        }
    }

    fn synthetic_attr(&self, ino: u64, kind: FileType) -> FileAttr {
        FileAttr {
            ino: INodeNo(ino),
            size: 0,
            blocks: 0,
            atime: self.started,
            mtime: self.started,
            ctime: self.started,
            crtime: self.started,
            kind,
            perm: if kind == FileType::Directory { 0o755 } else { 0o644 },
            nlink: 1,
            uid: self.uid,
            gid: self.gid,
            rdev: 0,
            blksize: 4096,
            flags: 0,
        }
    }

    fn take_announced_gone_if_absent(&self, rel: &Path) -> bool {
        let Some(expected_kind) = lock(&self.announced_gone).get(rel).copied() else {
            return false;
        };
        if self.resolve(rel).is_some_and(|n| node_file_type(&n) == expected_kind) {
            lock(&self.announced_gone).remove(rel);
            return false;
        }
        lock(&self.announced_gone).remove(rel);
        lock(&self.inodes).remove(rel);
        true
    }

    /// After a rename through the drive: its numbers follow it, and the listings it was in or under are stale.
    fn moved(&self, from: &Path, to: &Path) {
        let moved_kind = std::fs::symlink_metadata(self.backing.join(to))
            .ok()
            .map(|m| if m.is_dir() { Kind::Folder } else { Kind::File });
        lock(&self.inodes).rename(from, to);
        lock(&self.seen_dirs).note_moved(from, to, moved_kind);
        self.forget_listings(&[from, to]);
    }

    /// After a delete through the drive: its numbers go stale, and so do the listings it was in or under.
    fn removed(&self, rel: &Path) {
        lock(&self.inodes).remove(rel);
        lock(&self.seen_dirs).note_removed(rel);
        self.forget_listings(&[rel]);
    }

    /// Unlink and rmdir: the daemon deletes the item (rmdir only an empty folder), here and later in the cloud.
    fn delete(self: &Arc<Self>, rel: PathBuf, removal: Removal, reply: ReplyEmpty) {
        // The daemon's paths are UTF-8: one that isn't can't be synced, renamed or deleted through the drive
        let Some(rel_str) = rel.to_str().map(String::from) else { return reply.error(Errno::EILSEQ) };
        self.on_worker("delete", move |s| match s.daemon.delete(&rel_str, removal) {
            Ok(()) => {
                s.removed(&rel);
                reply.ok()
            }
            Err(err) => {
                let allowed = match removal {
                    _ if s.is_shared_path(&rel) => SHARED_DELETE_ERRNOS,
                    Removal::Rmdir => RMDIR_ERRNOS,
                    _ => UNLINK_ERRNOS,
                };
                s.reply_refused(reply, &format!("delete {rel_str:?}"), err, allowed)
            }
        });
    }

    /// What the daemon may answer a delete of `rel` with, for the app to hear: in the Shared with me folder, its own
    /// refusals (#654), elsewhere a trash's.
    fn delete_errnos(&self, rel: &Path) -> &'static [i32] {
        if self.is_shared_path(rel) { SHARED_DELETE_ERRNOS } else { TRASH_ERRNOS }
    }

    /// GIO's Move to Trash: the item it moves into the trash folder's files/ is deleted through the daemon, which
    /// keeps it in the cloud's trash and moves what exists only on this computer to the desktop Trash. files/ stays
    /// empty.
    fn trash_item(self: &Arc<Self>, from: PathBuf, files_ino: u64, name: OsString, reply: ReplyEmpty) {
        let Some(from_str) = from.to_str().map(String::from) else { return reply.error(Errno::EILSEQ) };
        self.on_worker("trash", move |s| match s.daemon.delete(&from_str, Removal::Trash) {
            Ok(()) => {
                s.removed(&from);
                let dropped = s.trash.trashed(&name);
                reply.ok();
                // The kernel has moved the item's entry into files/, which holds nothing
                s.dropped(files_ino, s.trash_files_dir(), name);
                if let Some(info) = dropped {
                    s.info_dropped(info);
                }
            }
            Err(err) => {
                let allowed = s.delete_errnos(&from);
                s.reply_refused(reply, &format!("move {from_str:?} to the trash"), err, allowed)
            }
        });
    }

    fn trash_files_dir(&self) -> PathBuf {
        Path::new(self.trash.name()).join("files")
    }

    fn trash_info_dir(&self) -> PathBuf {
        Path::new(self.trash.name()).join("info")
    }

    /// Has `name`, which the trash dropped from folder `dir` (number `folder`), unlinked through the mount. Only once
    /// the reply that dropped it is sent.
    fn dropped(&self, folder: u64, dir: PathBuf, name: OsString) {
        let _ = self.drops.send(MountAction::TrashDrop { folder, dir, name });
    }

    /// A .trashinfo that has gone: its number goes stale, and it is unlinked through the mount.
    fn info_dropped(&self, name: OsString) {
        let dir = self.trash_info_dir();
        lock(&self.inodes).remove(&dir.join(&name));
        self.dropped(self.ino_of(&dir), dir, name);
    }

    /// The unlink of a name the trash dropped: it is no longer found, and the number a lookup gave it goes stale.
    /// Nothing else happens, here or in the cloud. Whether it was one.
    fn take_gone(&self, rel: &Path) -> bool {
        let was = self.trash.take_gone(rel);
        if was {
            lock(&self.inodes).remove(rel);
        }
        was
    }

    /// What is left to do about dropped name `rel` once the child was asked to unlink it (`asked`; None: no child to
    /// ask). Whether the kernel's entry must still be dropped from here.
    fn after_unlink(&self, asked: Option<&std::io::Result<bool>>, rel: &Path) -> bool {
        match asked {
            Some(Ok(true)) => false,
            // It couldn't: the name went meanwhile (expired while the child waited behind a slow rename, or unlinked by
            // someone else), or the folder wasn't the mount's. The name goes, and the kernel's entry expires of itself:
            // dropping it from here would wait on the folder's lock in the helper, which a stop can't interrupt (#247)
            Some(Ok(false)) => {
                self.take_gone(rel);
                false
            }
            // No child to ask, or none any more: the name goes, and the kernel's entry with it
            Some(Err(_)) | None => {
                self.take_gone(rel);
                true
            }
        }
    }

    /// An unlink or rmdir by process `pid` answered here, without the daemon: in the trash folder, of the volume info,
    /// or by the unlinker announcing an externally removed entry (#408). None for one the daemon carries out.
    fn remove_here(&self, rel: &Path, removal: Removal, pid: u32) -> Option<Result<(), Errno>> {
        if self.is_trash_path(rel) {
            return Some(self.remove_in_trash(rel, removal, pid));
        }
        if is_volume_info(rel) {
            return Some(Err(Errno::EPERM));
        }
        if self.is_unlinker(pid) {
            return Some(if self.take_announced_gone_if_absent(rel) { Ok(()) } else { Err(Errno::EPERM) });
        }
        // Read-only, a Doc there included (#629, #633). With editing, an unlink or rmdir is the daemon's to allow: what
        // exists on this computer alone (#635), or to the sharer's trash, what the owner may change (#654)
        if self.is_shared_path(rel) {
            return if self.shared_editing() { None } else { Some(Err(Errno::EROFS)) };
        }
        // A document is only ever removed in the cloud, by its owner there (#430)
        if self.is_cached_placeholder(rel) {
            return Some(Err(Errno::EPERM));
        }
        None
    }

    /// Whether process `pid` is the unlinker child (see unlinker.rs).
    fn is_unlinker(&self, pid: u32) -> bool {
        pid != 0 && self.unlinker_pid.load(Ordering::SeqCst) == pid
    }

    /// An unlink or rmdir in the trash folder by process `pid`. A name the trash dropped goes (see take_gone). The
    /// unlinker's never reaches anything else: the name it was sent may have gone since (expired, or unlinked by
    /// someone else), and a new .trashinfo taken it. Anyone else's goes as it always has.
    fn remove_in_trash(&self, rel: &Path, removal: Removal, pid: u32) -> Result<(), Errno> {
        if self.take_gone(rel) {
            return Ok(());
        }
        if self.is_unlinker(pid) {
            return Err(Errno::ENOENT);
        }
        match (removal, self.trash.info_name(rel)) {
            // GIO takes back the .trashinfo of an item it failed to trash
            (Removal::Unlink, Some(info)) => {
                self.trash.remove_info(info)?;
                lock(&self.inodes).remove(rel);
                Ok(())
            }
            _ if self.trash.node(rel).is_some() => Err(Errno::EPERM),
            _ => Err(Errno::ENOENT),
        }
    }
}

/// Ends a listing fetch, even one that panics: the folder is no longer being fetched, and its waiters wake.
struct FetchDone<'a> {
    state: &'a State,
    rel: &'a Path,
}

impl Drop for FetchDone<'_> {
    fn drop(&mut self) {
        lock(&self.state.fetching).remove(self.rel);
        self.state.fetched.notify_all();
    }
}

/// Gives a deferred open back to the next use if settling it stops short (a panic): it is no longer busy, and its
/// waiters wake.
struct SettleGuard<'a> {
    deferred: &'a Deferred,
}

impl Drop for SettleGuard<'_> {
    fn drop(&mut self) {
        *lock(&self.deferred.state) = Settling::Pending;
        self.deferred.settled.notify_all();
    }
}

/// pread until the buffer is full or the file ends.
fn read_full_at(file: &File, buf: &mut [u8], offset: u64) -> std::io::Result<usize> {
    let mut done = 0;
    while done < buf.len() {
        match file.read_at(&mut buf[done..], offset + done as u64) {
            Ok(0) => break,
            Ok(n) => done += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(done)
}

fn reply_read(file: &File, offset: u64, size: u32, reply: ReplyData) {
    let mut buf = vec![0u8; size as usize];
    match read_full_at(file, &mut buf, offset) {
        Ok(n) => reply.data(&buf[..n]),
        Err(err) => reply.error(err.into()),
    }
}

fn reply_write(written: Result<(), Errno>, len: usize, reply: ReplyWrite) {
    match written {
        Ok(()) => reply.written(len as u32),
        Err(errno) => reply.error(errno),
    }
}

impl DriveFs {
    /// An open in the read-only Shared with me folder (#629): nothing there is in the backing store. Never for writing;
    /// a placeholder opens from its listing; a background reader or a sniff is refused as in My files; an app's open
    /// waits for the daemon's cache on a thread of its own.
    fn open_shared(&self, req: &Request, ino: INodeNo, rel: PathBuf, flags: i32, reply: ReplyOpen) {
        let s = &self.state;
        if flags & libc::O_ACCMODE != libc::O_RDONLY || flags & (libc::O_TRUNC | libc::O_APPEND) != 0 {
            // An edit, through a working copy the daemon makes, maybe downloading first (#635); read-only without one
            if !s.shared_editing() {
                return reply.error(Errno::EROFS);
            }
            return s.on_worker("shared write", move |s| match s.shared_open(ino.0, 0, &rel, flags) {
                Ok(fh) => reply.opened(fh, FopenFlags::empty()),
                Err(errno) => reply.error(errno),
            });
        }
        let opened_placeholder = |opened: Result<FileHandle, Errno>, reply: ReplyOpen| match opened {
            Ok(fh) => reply.opened(fh, FopenFlags::empty()),
            Err(errno) => reply.error(errno),
        };
        if let Some(opened) = s.placeholder_open(ino.0, &rel, flags, false) {
            return opened_placeholder(opened, reply);
        }
        let (Some(parent), Some(name)) = (rel.parent(), rel.file_name()) else { return reply.error(Errno::ENOENT) };
        match classify_pid_open(req.pid(), flags) {
            Reader::Background | Reader::Sniff => {
                let listed = |l: &Listing| l.get(name).is_some_and(|e| !e.local && e.kind == Kind::File);
                let gone = s.cached_listing(parent).is_some_and(|l| !listed(&l));
                reply.error(if gone { Errno::ENOENT } else { Errno::EACCES })
            }
            Reader::App => {
                // Everything from here may wait on Proton: the listing, then the download
                let (state, tid) = (self.state.clone(), req.pid());
                let _ = std::thread::Builder::new().name("hydrate".into()).spawn(move || {
                    let opened = state
                        .placeholder_open(ino.0, &rel, flags, true)
                        .unwrap_or_else(|| state.shared_open(ino.0, tid, &rel, flags));
                    match opened {
                        Ok(fh) => reply.opened(fh, FopenFlags::empty()),
                        Err(errno) => reply.error(errno),
                    }
                });
            }
        }
    }
}

impl Filesystem for DriveFs {
    fn init(&mut self, _req: &Request, config: &mut KernelConfig) -> std::io::Result<()> {
        // Lookups and readdirs in one folder needn't wait for each other; a kernel without it still works
        let _ = config.add_capabilities(InitFlags::FUSE_PARALLEL_DIROPS);
        // O_TRUNC comes with the open, so an online-only file opened to be overwritten isn't downloaded first
        let _ = config.add_capabilities(InitFlags::FUSE_ATOMIC_O_TRUNC);
        // A file read in parts (#516) can still be mapped into memory
        let _ = config.add_capabilities(InitFlags::FUSE_DIRECT_IO_ALLOW_MMAP);
        Ok(())
    }

    fn lookup(&self, req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEntry) {
        let s = &self.state;
        let Some(parent_rel) = s.path_of(parent) else { return reply.error(Errno::ENOENT) };
        let rel = parent_rel.join(name);
        if s.is_unlinker(req.pid()) {
            if lock(&s.announced_added).contains_key(&rel) {
                return reply.error(Errno::ENOENT);
            }
            let announced_gone = lock(&s.announced_gone).get(&rel).copied();
            if let Some(kind) = announced_gone {
                if !s.resolve(&rel).is_some_and(|n| node_file_type(&n) == kind) {
                    return reply.entry(&Duration::ZERO, &s.synthetic_attr(s.ino_of(&rel), kind), Generation(0));
                }
            }
        }
        let answer = move |s: &State| match s.resolve(&rel) {
            Some(node) => reply.entry(&TTL, &s.attr(s.ino_of(&rel), &node), Generation(0)),
            None => reply.error(Errno::ENOENT),
        };
        if s.listing_would_wait(&parent_rel) {
            return s.on_worker("listing", answer);
        }
        answer(s)
    }

    fn getattr(&self, _req: &Request, ino: INodeNo, fh: Option<FileHandle>, reply: ReplyAttr) {
        let s = &self.state;
        if let Some(attr) = fh.and_then(|fh| s.open_attr(ino.0, fh)) {
            return reply.attr(&TTL, &attr);
        }
        let Some(rel) = s.path_of(ino) else {
            // Read on in parts, under the number it had (see `look_again`)
            return match s.streamed_attr(ino.0) {
                Some(attr) => reply.attr(&TTL, &attr),
                None => reply.error(s.pathless(ino)),
            };
        };
        let would_wait = rel.parent().is_some_and(|parent| s.listing_would_wait(parent));
        let answer = move |s: &State| match s.resolve(&rel) {
            Some(node) => reply.attr(&TTL, &s.attr(ino.0, &node)),
            None => reply.error(Errno::ENOENT),
        };
        if would_wait {
            return s.on_worker("listing", answer);
        }
        answer(s)
    }

    fn setattr(
        &self,
        req: &Request,
        ino: INodeNo,
        mode: Option<u32>,
        uid: Option<u32>,
        gid: Option<u32>,
        size: Option<u64>,
        atime: Option<TimeOrNow>,
        mtime: Option<TimeOrNow>,
        _ctime: Option<SystemTime>,
        fh: Option<FileHandle>,
        _crtime: Option<SystemTime>,
        _chgtime: Option<SystemTime>,
        _bkuptime: Option<SystemTime>,
        _flags: Option<BsdFileFlags>,
        reply: ReplyAttr,
    ) {
        let s = &self.state;
        // Everything in the drive is the user's: owner and group can only be "changed" to what they are
        if uid.is_some_and(|u| u != s.uid) || gid.is_some_and(|g| g != s.gid) {
            return reply.error(Errno::EPERM);
        }
        let change = AttrChange { mode, size, atime, mtime };
        // Through the app's open file (ftruncate), whatever became of its path
        match fh.map(|fh| (fh, s.handle(fh))) {
            Some((_, Some(Handle::File(file)))) => return s.reply_after_change(ino, Some(&file), &change, reply),
            // An edit's working copy (#635): its size, nothing else of it, is the app's to change
            Some((_, Some(Handle::Working(working)))) => {
                if mode.is_some() {
                    return reply.error(Errno::EROFS);
                }
                let file = &working.file;
                let changed = size.map_or(Ok(()), |size| s.set_working_len(file, size)).and_then(|()| file.metadata());
                return match changed {
                    Ok(meta) => reply.attr(&TTL, &s.working_attr(ino.0, &meta)),
                    Err(err) => {
                        if err.raw_os_error() == Some(libc::ENOSPC) {
                            working.refused.store(true, Ordering::SeqCst);
                        }
                        reply.error(err.into())
                    }
                };
            }
            Some((fh, Some(Handle::Deferred(deferred)))) => {
                let tid = req.pid();
                return s.on_worker("download", move |s| match s.settle_to_change(fh, &deferred, tid, size) {
                    Ok(file) => s.reply_after_change(ino, Some(&file), &change, reply),
                    Err(errno) => reply.error(errno),
                });
            }
            _ => {}
        }
        // Deleted or replaced through the drive: still changed through a file the app has open (fchmod, say)
        let Some(rel) = s.path_of(ino) else {
            if lock(&s.outdated).contains_key(&ino.0) {
                return reply.error(Errno::ESTALE);
            }
            return s.reply_after_change(ino, None, &change, reply);
        };
        if s.is_shared_path(&rel) {
            // The owner it has, given again, changes nothing: the Files extension has Files look at an item again so (#801)
            let unchanged = mode.is_none() && size.is_none() && atime.is_none() && mtime.is_none();
            // A size (truncate) of a file the owner may change goes through a working copy; times have nothing to keep,
            // and are answered as they are (#635)
            if !unchanged && (!s.shared_editing() || mode.is_some()) {
                return reply.error(Errno::EROFS);
            }
            // Its listing may wait on Proton: never on the kernel's threads (#629)
            return s.on_worker("shared setattr", move |s| {
                if !unchanged && !s.shared_writable(&rel) {
                    return reply.error(Errno::EROFS);
                }
                let Some(size) = size else {
                    return match s.resolve(&rel) {
                        Some(node) => reply.attr(&TTL, &s.attr(ino.0, &node)),
                        None => reply.error(Errno::ENOENT),
                    };
                };
                match s.shared_truncate(ino.0, &rel, size) {
                    Ok(attr) => reply.attr(&TTL, &attr),
                    Err(errno) => reply.error(errno),
                }
            });
        }
        if s.is_trash_path(&rel) {
            // GIO sets a .trashinfo's owner and mode as it writes one: only a size means anything there
            let resized = match (s.trash.info_name(&rel), size) {
                (Some(name), Some(size)) => s.trash.resize_info(name, size),
                (None, Some(_)) => Err(Errno::EPERM),
                _ => Ok(()),
            };
            return match resized.and_then(|()| s.resolve(&rel).ok_or(Errno::ENOENT)) {
                Ok(node) => reply.attr(&TTL, &s.attr(ino.0, &node)),
                Err(errno) => reply.error(errno),
            };
        }
        if is_volume_info(&rel) {
            return reply.error(Errno::EPERM);
        }
        match s.resolve(&rel) {
            // Not its size, mode or times: a placeholder is changed only in the cloud, by its owner (#430)
            Some(Node::Placeholder(..)) => reply.error(Errno::EPERM),
            Some(Node::Local(_)) => s.reply_after_change(ino, None, &change, reply),
            // Made here to take the change, as when a file is saved into it
            Some(Node::Online(entry)) if entry.kind == Kind::Folder => match s.backing_folder(&rel) {
                Ok(()) => s.reply_after_change(ino, None, &change, reply),
                Err(errno) => reply.error(errno),
            },
            Some(Node::Online(_)) if size == Some(0) => {
                s.on_worker("truncate", move |s| match s.make_empty(&rel) {
                    Ok(()) => s.reply_after_change(ino, None, &change, reply),
                    Err(errno) => reply.error(errno),
                });
            }
            // Anything else changes the file as it is in the cloud, which must be here first
            Some(Node::Online(_)) => {
                if classify_pid_open(req.pid(), 0) == Reader::Background {
                    return reply.error(Errno::EACCES);
                }
                let tid = req.pid();
                s.on_worker("download", move |s| match s.hydrate(tid, &rel) {
                    Ok(()) => s.reply_after_change(ino, None, &change, reply),
                    Err(errno) => reply.error(errno),
                });
            }
            _ => reply.error(Errno::ENOENT),
        }
    }

    // Only files and folders sync; the unlinker child uses mknod solely to fire IN_CREATE for externally added files (#408)
    fn mknod(
        &self,
        req: &Request,
        parent: INodeNo,
        name: &OsStr,
        _mode: u32,
        _umask: u32,
        _rdev: u32,
        reply: ReplyEntry,
    ) {
        let s = &self.state;
        if s.is_unlinker(req.pid()) {
            let Some(parent_rel) = s.path_of(parent) else { return reply.error(Errno::ENOENT) };
            let rel = parent_rel.join(name);
            if lock(&s.announced_added).remove(&rel) == Some(FileType::RegularFile) {
                return match s.resolve(&rel) {
                    Some(node) if node_file_type(&node) == FileType::RegularFile => {
                        reply.entry(&TTL, &s.attr(s.ino_of(&rel), &node), Generation(0))
                    }
                    _ => reply.error(Errno::ENOENT),
                };
            }
        }
        reply.error(Errno::EPERM);
    }

    fn symlink(&self, _req: &Request, parent: INodeNo, link_name: &OsStr, _target: &Path, reply: ReplyEntry) {
        let s = &self.state;
        let Some(parent_rel) = s.path_of(parent) else { return reply.error(Errno::ENOENT) };
        reply.error(s.link_refusal(None, &parent_rel.join(link_name)));
    }

    fn link(&self, _req: &Request, ino: INodeNo, newparent: INodeNo, newname: &OsStr, reply: ReplyEntry) {
        let s = &self.state;
        let Some(parent_rel) = s.path_of(newparent) else { return reply.error(Errno::ENOENT) };
        let from = s.path_of(ino);
        reply.error(s.link_refusal(from.as_deref(), &parent_rel.join(newname)));
    }

    fn mkdir(&self, req: &Request, parent: INodeNo, name: &OsStr, mode: u32, _umask: u32, reply: ReplyEntry) {
        let s = &self.state;
        let Some(parent_rel) = s.path_of(parent) else { return reply.error(Errno::ENOENT) };
        let rel = parent_rel.join(name);
        if s.is_unlinker(req.pid()) {
            if lock(&s.announced_added).remove(&rel) == Some(FileType::Directory) {
                return match s.resolve(&rel) {
                    Some(node) if node_file_type(&node) == FileType::Directory => {
                        reply.entry(&TTL, &s.attr(s.ino_of(&rel), &node), Generation(0))
                    }
                    _ => reply.error(Errno::ENOENT),
                };
            }
            return reply.error(Errno::EPERM);
        }
        if listing::is_hidden_name(name) {
            return reply.error(Errno::EPERM); // the daemon's own names
        }
        if s.is_shared_path(&rel) && s.shared_editing() {
            return s.on_worker("shared mkdir", move |s| match s.shared_mkdir(&rel) {
                Ok(attr) => reply.entry(&TTL, &attr, Generation(0)),
                Err(errno) => reply.error(errno),
            });
        }
        if let Some(errno) = s.shared_refusal(&rel) {
            return reply.error(errno);
        }
        if s.is_trash_path(&rel) {
            // GIO makes files/ and info/ if they are missing, and they never are
            return reply.error(if s.trash.node(&rel).is_some() { Errno::EEXIST } else { Errno::EPERM });
        }
        if is_volume_info(&rel) || s.listed_online(&parent_rel, name) {
            return reply.error(Errno::EEXIST);
        }
        if name.to_str().is_none() {
            return reply.error(Errno::EILSEQ); // the daemon couldn't sync it, or rename or delete it later
        }
        if let Err(errno) = s.backing_folder(&parent_rel) {
            return reply.error(errno);
        }
        let path = s.backing.join(&rel);
        let made = std::fs::DirBuilder::new().mode(mode & 0o7777).create(&path);
        match made.and_then(|()| std::fs::symlink_metadata(&path)) {
            Ok(meta) => {
                lock(&s.seen_dirs).note_added(&parent_rel, name, Kind::Folder);
                s.forget_listing(&parent_rel);
                reply.entry(&TTL, &s.attr(s.ino_of(&rel), &Node::Local(meta)), Generation(0))
            }
            Err(err) => reply.error(err.into()),
        }
    }

    fn unlink(&self, req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEmpty) {
        let s = &self.state;
        let Some(parent_rel) = s.path_of(parent) else { return reply.error(Errno::ENOENT) };
        let rel = parent_rel.join(name);
        if listing::is_hidden_name(name) {
            return reply.error(Errno::ENOENT);
        }
        match s.remove_here(&rel, Removal::Unlink, req.pid()) {
            Some(Ok(())) => reply.ok(),
            Some(Err(errno)) => reply.error(errno),
            None => s.delete(rel, Removal::Unlink, reply),
        }
    }

    fn rmdir(&self, req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEmpty) {
        let s = &self.state;
        let Some(parent_rel) = s.path_of(parent) else { return reply.error(Errno::ENOENT) };
        let rel = parent_rel.join(name);
        if listing::is_hidden_name(name) {
            return reply.error(Errno::ENOENT);
        }
        match s.remove_here(&rel, Removal::Rmdir, req.pid()) {
            Some(Ok(())) => reply.ok(),
            Some(Err(errno)) => reply.error(errno),
            None => s.delete(rel, Removal::Rmdir, reply),
        }
    }

    fn rename(
        &self,
        req: &Request,
        parent: INodeNo,
        name: &OsStr,
        newparent: INodeNo,
        newname: &OsStr,
        flags: RenameFlags,
        reply: ReplyEmpty,
    ) {
        let s = &self.state;
        // No exchange, and nothing else this drive doesn't know
        if !flags.difference(RenameFlags::RENAME_NOREPLACE).is_empty() {
            return reply.error(Errno::EINVAL);
        }
        let no_replace = flags.contains(RenameFlags::RENAME_NOREPLACE);
        let (Some(from_parent), Some(to_parent)) = (s.path_of(parent), s.path_of(newparent)) else {
            return reply.error(Errno::ENOENT);
        };
        let (from, to) = (from_parent.join(name), to_parent.join(newname));
        if listing::is_hidden_name(name) {
            return reply.error(Errno::ENOENT);
        }
        if listing::is_hidden_name(newname) {
            return reply.error(Errno::EPERM); // the daemon's own names
        }
        // Into, out of or within the read-only Shared with me folder, to the trash included (#629). With editing, the
        // daemon decides: a save by rename, a rename or move within a share, EXDEV across, EROFS for the rest (#635),
        // and Files' Move to Trash, which goes to the sharer's trash (#654)
        if s.is_shared_path(&from) || s.is_shared_path(&to) {
            if s.shared_editing() && s.is_shared_path(&from) && s.trash.trashed_source(&to.to_string_lossy()) {
                return s.trash_item(from, newparent.0, newname.to_os_string(), reply);
            }
            if !s.shared_editing() || s.is_trash_path(&from) || s.is_trash_path(&to) {
                return reply.error(Errno::EROFS);
            }
            let (Some(from_str), Some(to_str)) = (from.to_str().map(String::from), to.to_str().map(String::from)) else {
                return reply.error(Errno::EILSEQ);
            };
            return s.on_worker("shared rename", move |s| match s.daemon.rename(&from_str, &to_str, no_replace) {
                Ok(()) => {
                    s.moved(&from, &to);
                    reply.ok()
                }
                Err(err) => s.reply_refused(reply, &format!("rename {from_str:?} to {to_str:?}"), err, SHARED_ERRNOS),
            });
        }
        let from_trash = s.is_trash_path(&from);
        if !from_trash && s.trash.trashed_source(&to.to_string_lossy()) {
            if s.rename_refusal(&from, &to).is_some() {
                return reply.error(Errno::EPERM);
            }
            return s.trash_item(from, newparent.0, newname.to_os_string(), reply);
        }
        if from_trash && s.trash.node(&from).is_none() {
            return reply.error(Errno::ENOENT); // files/ never holds anything to move out
        }
        if from_trash || s.is_trash_path(&to) {
            // Only GIO putting a .trashinfo's content in place, inside info/
            let (Some(info_from), Some(info_to)) = (s.trash.info_name(&from), s.trash.info_name(&to)) else {
                return reply.error(Errno::EPERM);
            };
            return match s.trash.rename_info(info_from, info_to, no_replace) {
                Ok(dropped) => {
                    lock(&s.inodes).rename(&from, &to);
                    reply.ok();
                    if let Some(info) = dropped {
                        s.info_dropped(info);
                    }
                }
                Err(errno) => reply.error(errno),
            };
        }
        if let Some(errno) = s.rename_refusal(&from, &to) {
            return reply.error(errno);
        }
        let (Some(from_str), Some(to_str)) = (from.to_str().map(String::from), to.to_str().map(String::from)) else {
            return reply.error(Errno::EILSEQ); // the daemon's paths are UTF-8
        };
        let tid = req.pid();
        s.on_worker("rename", move |s| match s.rename_through_daemon(&from, &from_str, &to, &to_str, no_replace, tid) {
            Ok(()) => reply.ok(),
            Err(errno) => reply.error(errno),
        });
    }

    fn open(&self, req: &Request, ino: INodeNo, flags: OpenFlags, reply: ReplyOpen) {
        let s = &self.state;
        let tid = req.pid();
        let Some(rel) = s.path_of(ino) else { return reply.error(s.open_pathless(ino.0, tid)) };
        // Held until the open is answered, wherever that is
        let retry = Back::new(s, &rel, tid);
        let writing = flags.acc_mode() != OpenAccMode::O_RDONLY;
        let truncate = flags.0 & libc::O_TRUNC != 0;
        // An open for writing is part of the file's write session, which O_TRUNC makes a replacing one (#64)
        let session = writing.then_some(truncate);
        if s.is_trash_path(&rel) {
            return match s.trash.node(&rel) {
                Some(TrashNode::InfoFile { id, .. }) => {
                    if let (true, Some(name)) = (truncate, rel.file_name()) {
                        let _ = s.trash.resize_info(name, 0);
                    }
                    reply.opened(s.add_handle(ino.0, Handle::TrashInfo(id)), FopenFlags::empty())
                }
                Some(TrashNode::Gone) | None => reply.error(Errno::ENOENT),
                Some(_) => reply.error(Errno::EISDIR),
            };
        }
        if is_volume_info(&rel) {
            if writing || truncate {
                return reply.error(Errno::EACCES);
            }
            return reply.opened(s.add_handle(ino.0, Handle::VolumeInfo), FopenFlags::empty());
        }
        if s.is_shared_path(&rel) {
            return self.open_shared(req, ino, rel, flags.0, reply);
        }
        let path = s.backing.join(&rel);
        // Whatever the listing said a moment ago, a backing file opens as it is
        match open_backing(&path, flags.0) {
            Ok(file) => {
                return s.open_whole(ino.0, tid, &rel, Handle::File(Arc::new(file)), session, reply);
            }
            Err(err) if err.kind() != std::io::ErrorKind::NotFound => return reply.error(err.into()),
            Err(_) => {}
        }
        let opened_placeholder = |opened: Result<FileHandle, Errno>, reply: ReplyOpen| match opened {
            Ok(fh) => reply.opened(fh, FopenFlags::empty()),
            Err(errno) => reply.error(errno),
        };
        if let Some(opened) = s.placeholder_open(ino.0, &rel, flags.0, false) {
            return opened_placeholder(opened, reply);
        }
        let (Some(parent), Some(name)) = (rel.parent(), rel.file_name()) else { return reply.error(Errno::ENOENT) };
        // No longer listed as online-only: downloaded since the look above (#764), or gone
        let downloaded_since = |reply: ReplyOpen| match open_backing(&path, flags.0) {
            Ok(file) => s.open_whole(ino.0, tid, &rel, Handle::File(Arc::new(file)), session, reply),
            Err(err) => reply.error(err.into()),
        };
        let online_file = |l: &Listing| l.get(name).is_some_and(|e| !e.local && e.kind == Kind::File);
        if truncate {
            if let Some(opened) = s.placeholder_open(ino.0, &rel, flags.0, true) {
                return opened_placeholder(opened, reply);
            }
            // Overwritten from the start: an empty file here does, with nothing from the cloud
            if !s.online_entry(parent, name).is_some_and(|e| e.kind == Kind::File) {
                return downloaded_since(reply);
            }
            return s.on_worker("truncate", move |s| {
                let _retry = retry;
                match s.make_empty(&rel).and_then(|()| open_backing(&path, flags.0).map_err(Errno::from)) {
                    Ok(file) => s.open_whole(ino.0, tid, &rel, Handle::File(Arc::new(file)), session, reply),
                    Err(errno) => reply.error(errno),
                }
            });
        }
        // Who is opening comes first: a background reader or a sniff mustn't even refresh the listing. An opener whose
        // comm can't be read counts as an app
        match classify_pid_open(req.pid(), flags.0) {
            Reader::Background | Reader::Sniff => {
                // The cached listing, however old, says whether the file is there at all; without one, it is
                // refused all the same
                match s.cached_listing(parent).is_some_and(|l| !online_file(&l)) {
                    true => downloaded_since(reply),
                    false => reply.error(Errno::EACCES),
                }
            }
            Reader::App => {
                if let Some(opened) = s.placeholder_open(ino.0, &rel, flags.0, true) {
                    return opened_placeholder(opened, reply);
                }
                // With the daemon down and the listing expired, the cloud's entries are gone from the listing: the
                // file is then ENOENT, as the local-only listing the user sees says, rather than EIO
                if !s.online_entry(parent, name).is_some_and(|e| e.kind == Kind::File) {
                    return downloaded_since(reply);
                }
                if flags.acc_mode() == OpenAccMode::O_WRONLY {
                    // Downloaded by the first write through it, if one comes (see Deferred)
                    let deferred = Deferred {
                        ino: ino.0,
                        flags: flags.0,
                        state: Mutex::new(Settling::Pending),
                        settled: Condvar::new(),
                    };
                    return s.open_whole(ino.0, tid, &rel, Handle::Deferred(Arc::new(deferred)), session, reply);
                }
                // Read-only or read-write, it is downloaded as it opens, so the first read sees all of it. Never on a
                // session thread: the download can take minutes. If the thread can't start, the dropped reply answers
                // EIO
                let state = self.state.clone();
                let _ = std::thread::Builder::new()
                    .name("hydrate".into())
                    .spawn(move || {
                        let _retry = retry;
                        state.hydrate_and_open(ino.0, tid, rel, flags.0, reply)
                    });
            }
        }
    }

    fn create(
        &self,
        _req: &Request,
        parent: INodeNo,
        name: &OsStr,
        mode: u32,
        _umask: u32,
        flags: i32,
        reply: ReplyCreate,
    ) {
        let s = &self.state;
        let Some(parent_rel) = s.path_of(parent) else { return reply.error(Errno::ENOENT) };
        let rel = parent_rel.join(name);
        if listing::is_hidden_name(name) {
            return reply.error(Errno::EPERM); // the daemon's own names
        }
        let (exclusive, truncate) = (flags & libc::O_EXCL != 0, flags & libc::O_TRUNC != 0);
        if s.is_trash_path(&rel) {
            // Only GIO's .trashinfo files, in info/
            let Some(info) = s.trash.info_name(&rel) else {
                return reply.error(if s.trash.node(&rel).is_some() { Errno::EEXIST } else { Errno::EPERM });
            };
            let created = s.trash.create_info(info, exclusive, truncate).and_then(|id| match s.resolve(&rel) {
                Some(node) => Ok((id, node)),
                None => Err(Errno::EIO),
            });
            return match created {
                Ok((id, node)) => {
                    let ino = s.ino_of(&rel);
                    let attr = s.attr(ino, &node);
                    let fh = s.add_handle(ino, Handle::TrashInfo(id));
                    reply.created(&TTL, &attr, Generation(0), fh, FopenFlags::empty())
                }
                Err(errno) => reply.error(errno),
            };
        }
        if s.is_shared_path(&rel) && s.shared_editing() {
            return s.on_worker("shared create", move |s| match s.shared_create(&rel, flags) {
                Ok((fh, attr)) => reply.created(&TTL, &attr, Generation(0), fh, FopenFlags::empty()),
                Err(errno) => reply.error(errno),
            });
        }
        if let Some(errno) = s.shared_refusal(&rel).or_else(|| s.create_refusal(&rel)) {
            return reply.error(errno);
        }
        if is_volume_info(&rel) || (exclusive && s.listed_online(&parent_rel, name)) {
            return reply.error(Errno::EEXIST);
        }
        if name.to_str().is_none() {
            return reply.error(Errno::EILSEQ); // the daemon couldn't sync it, or rename or delete it later
        }
        if let Err(errno) = s.backing_folder(&parent_rel) {
            return reply.error(errno);
        }
        let access = flags & libc::O_ACCMODE;
        let opened = OpenOptions::new()
            .read(access != libc::O_WRONLY)
            .write(access != libc::O_RDONLY)
            .custom_flags(libc::O_CREAT | libc::O_NOFOLLOW | (flags & (libc::O_EXCL | libc::O_TRUNC | libc::O_APPEND)))
            .mode(mode & 0o7777)
            .open(s.backing.join(&rel));
        match opened.and_then(|file| file.metadata().map(|meta| (file, meta))) {
            Ok((file, meta)) => {
                lock(&s.seen_dirs).note_added(&parent_rel, name, Kind::File);
                s.forget_listing(&parent_rel);
                let ino = s.ino_of(&rel);
                let attr = s.attr(ino, &Node::Local(meta));
                // Whatever its access mode, a file made here is the session's to write, and replaces what was there
                let fh = s.add_open(ino, Handle::File(Arc::new(file)), Some(true));
                reply.created(&TTL, &attr, Generation(0), fh, FopenFlags::empty())
            }
            Err(err) => reply.error(err.into()),
        }
    }

    fn read(
        &self,
        req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        offset: u64,
        size: u32,
        _flags: OpenFlags,
        _lock_owner: Option<LockOwner>,
        reply: ReplyData,
    ) {
        let s = &self.state;
        match s.handle(fh) {
            Some(Handle::File(file)) | Some(Handle::Cached(file)) => reply_read(&file, offset, size, reply),
            Some(Handle::Working(working)) => reply_read(&working.file, offset, size, reply),
            Some(Handle::VolumeInfo) => reply.data(slice_of(VOLUME_INFO_CONTENT, offset, size)),
            Some(Handle::Placeholder(content)) => reply.data(slice_of(&content, offset, size)),
            Some(Handle::TrashInfo(id)) => reply.data(&s.trash.read_info(id, offset, size)),
            Some(Handle::Streamed(streamed, _)) => match streamed.read_held(offset, size) {
                Some(Ok(bytes)) => reply.data(&bytes),
                Some(Err(errno)) => reply.error(errno),
                // Never on a session thread: a part can take as long as the network does
                None => {
                    let tid = req.pid();
                    s.on_worker("stream", move |s| {
                        match streamed.read(offset, size, &|at| s.stream_part(&streamed, tid, at)) {
                            Ok(bytes) => reply.data(&bytes),
                            Err(errno) => reply.error(errno),
                        }
                    });
                }
            },
            // A deferred open is write-only
            _ => reply.error(Errno::EBADF),
        }
    }

    fn write(
        &self,
        req: &Request,
        ino: INodeNo,
        fh: FileHandle,
        offset: u64,
        data: &[u8],
        _write_flags: WriteFlags,
        _flags: OpenFlags,
        _lock_owner: Option<LockOwner>,
        reply: ReplyWrite,
    ) {
        let s = &self.state;
        // A write that grows a backing file is the guard's to allow (#295); a .trashinfo is held in memory, and never
        // more than 64 KiB
        match s.handle(fh) {
            Some(Handle::File(file)) => reply_write(s.write_at(ino.0, &file, offset, data), data.len(), reply),
            // A working copy grows on this computer's disk too: the guard keeps its room (#635)
            Some(Handle::Working(_)) => reply_write(s.working_write(fh, offset, data), data.len(), reply),
            Some(Handle::TrashInfo(id)) => reply_write(s.trash.write_info(id, offset, data), data.len(), reply),
            Some(Handle::Deferred(deferred)) => {
                let (tid, data) = (req.pid(), data.to_vec());
                s.on_worker("download", move |s| {
                    reply_write(s.write_deferred(fh, &deferred, tid, offset, &data), data.len(), reply)
                });
            }
            _ => reply.error(Errno::EBADF),
        }
    }

    // Writes go straight to the backing file: nothing is held back to flush
    fn flush(&self, _req: &Request, _ino: INodeNo, _fh: FileHandle, _lock_owner: LockOwner, reply: ReplyEmpty) {
        reply.ok();
    }

    fn fsync(&self, _req: &Request, _ino: INodeNo, fh: FileHandle, datasync: bool, reply: ReplyEmpty) {
        match self.state.handle(fh) {
            Some(Handle::Working(working)) => match if datasync { working.file.sync_data() } else { working.file.sync_all() } {
                Ok(()) => reply.ok(),
                Err(err) => reply.error(err.into()),
            },
            Some(Handle::File(file)) => match if datasync { file.sync_data() } else { file.sync_all() } {
                Ok(()) => reply.ok(),
                Err(err) => reply.error(err.into()),
            },
            Some(_) => reply.ok(), // nothing on disk of its own
            None => reply.error(Errno::EBADF),
        }
    }

    fn release(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        _flags: OpenFlags,
        _lock_owner: Option<LockOwner>,
        _flush: bool,
        reply: ReplyEmpty,
    ) {
        let s = &self.state;
        let closed = lock(&s.handles).remove(&fh.0);
        let dropped = match &closed {
            Some((_, Handle::TrashInfo(id))) => s.trash.close_info(*id),
            _ => None,
        };
        reply.ok();
        if let Some(info) = dropped {
            s.info_dropped(info);
        }
        // The last writer's close ends the file's write session, once the app has its answer (#64)
        if let Some((ino, handle)) = closed {
            s.end_writing(ino, fh.0);
            s.shared_released(ino, &handle);
        }
    }

    fn opendir(&self, _req: &Request, ino: INodeNo, _flags: OpenFlags, reply: ReplyOpen) {
        let s = &self.state;
        let Some(rel) = s.path_of(ino) else { return reply.error(Errno::ENOENT) };
        if s.listing_would_wait(&rel) {
            return s.on_worker("listing", move |s| s.open_dir(ino, rel, reply));
        }
        s.open_dir(ino, rel, reply)
    }

    fn readdir(&self, _req: &Request, _ino: INodeNo, fh: FileHandle, offset: u64, mut reply: ReplyDirectory) {
        let rows = match self.state.handle(fh) {
            Some(Handle::Dir(rows)) => rows,
            _ => return reply.error(Errno::EBADF),
        };
        for (i, row) in rows.iter().enumerate().skip(offset as usize) {
            // Each row's offset is where the next readdir starts
            if reply.add(INodeNo(row.ino), (i + 1) as u64, row.kind, &row.name) {
                break;
            }
        }
        reply.ok();
    }

    fn releasedir(&self, _req: &Request, _ino: INodeNo, fh: FileHandle, _flags: OpenFlags, reply: ReplyEmpty) {
        lock(&self.state.handles).remove(&fh.0);
        reply.ok();
    }

    fn statfs(&self, _req: &Request, _ino: INodeNo, reply: ReplyStatfs) {
        let st = match statvfs(&self.state.backing) {
            Ok(st) => st,
            Err(err) => return reply.error(err.into()),
        };
        let local = DiskSize { blocks: st.f_blocks, free: st.f_bfree, available: st.f_bavail, block: st.f_frsize };
        let size = drive_size(local, *lock(&self.state.space));
        reply.statfs(
            size.blocks,
            size.free,
            size.available,
            st.f_files,
            st.f_ffree,
            st.f_bsize as u32,
            st.f_namemax as u32,
            st.f_frsize as u32,
        );
    }
}

/// A file system's size in blocks of `block` bytes, as statvfs gives it: free is what root may use, available what
/// anyone may.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct DiskSize {
    blocks: u64,
    free: u64,
    available: u64,
    block: u64,
}

/// What the drive reports as its size (#181): the Proton account's storage, so that Disk Usage and df show it rather
/// than the local disk the backing store is on. Free and available are both the account's free space (#295), though
/// what is written through the drive lands on this computer first: the guard (LocalRoom) keeps its disk from filling.
/// Until the storage is known, the local disk's own numbers.
fn drive_size(local: DiskSize, space: Option<Space>) -> DiskSize {
    let Some(space) = space else { return local };
    let block = local.block.max(1);
    let cloud_free = space.max.saturating_sub(space.used) / block;
    DiskSize {
        blocks: space.max / block,
        // Used (blocks - free) is what the account uses
        free: cloud_free,
        available: cloud_free,
        block,
    }
}

/// statvfs(3) on a path.
fn statvfs(path: &Path) -> std::io::Result<libc::statvfs> {
    let path = CString::new(path.as_os_str().as_bytes())?;
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(path.as_ptr(), &mut st) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(st)
}

/// What the system disk keeps free, however much is written through the drive (#295).
const LOCAL_RESERVE: u64 = 5_000_000_000;
/// How long a reading of the disk's free space serves the guard, and how much it grants on one reading before it
/// reads again: never long enough for writes through the drive to overshoot the reserve.
const ROOM_READING_TTL: Duration = Duration::from_millis(250);
const ROOM_READING_GRANT: u64 = 1_000_000_000;
/// How often at most the guard logs a refusal, so an app trying again and again can't fill the log.
const REFUSAL_LOG_EVERY: Duration = Duration::from_secs(30);

/// How many bytes a file of `old_len` grows by when `len` bytes land at `offset`: only what goes past its end, the
/// hole before that included.
fn growth(old_len: u64, offset: u64, len: u64) -> u64 {
    offset.saturating_add(len).saturating_sub(old_len)
}

/// How many bytes of `start..end`, inside a file (`meta` is its fstat), are holes: a write there takes room on the
/// disk though the file doesn't grow (a file sized ahead and filled later, as torrent clients do). A file system
/// without holes has none. `seek` is lseek(2) on the file (see seek_in), giving the errno when it fails.
///
/// A file whose blocks cover its length has no holes, and isn't searched: a big file rewritten in place costs no walk
/// through its extents (st_blocks counts what isn't written out yet too). A seek that fails other than with ENXIO
/// counts no holes, so an overwrite in place is never refused.
fn hole_bytes(meta: &Metadata, start: u64, end: u64, mut seek: impl FnMut(u64, i32) -> Result<u64, i32>) -> u64 {
    if start >= end || meta.blocks().saturating_mul(512) >= meta.len() {
        return 0;
    }
    let (mut at, mut holes) = (start, 0);
    while at < end {
        let hole = match seek(at, libc::SEEK_HOLE) {
            Ok(hole) => hole,
            // Past the end: the file was cut shorter meanwhile, and the rest of it grows the file
            Err(libc::ENXIO) => return holes + (end - at),
            Err(_) => return holes,
        };
        if hole >= end {
            break;
        }
        let data = match seek(hole, libc::SEEK_DATA) {
            Ok(data) => data.min(end),
            // No data after it: a hole to the end
            Err(libc::ENXIO) => end,
            Err(_) => return holes,
        };
        holes += data.saturating_sub(hole);
        at = data.max(hole + 1);
    }
    holes
}

/// lseek(2) on a file, for hole_bytes. It moves the file's offset, which nothing here reads or writes by.
fn seek_in(file: &File) -> impl FnMut(u64, i32) -> Result<u64, i32> + '_ {
    let fd = file.as_raw_fd();
    move |at, whence| match unsafe { libc::lseek(fd, at as libc::off_t, whence) } {
        to if to >= 0 => Ok(to as u64),
        _ => Err(std::io::Error::last_os_error().raw_os_error().unwrap_or(libc::EIO)),
    }
}

/// The guard that keeps the system disk from filling through the drive (#295). The drive reports Proton's free space,
/// which may be far more than this computer has, and what apps write lands in the backing store before it uploads. A
/// change that grows a file is refused with ENOSPC, before anything is written, when it would leave the disk with
/// less than LOCAL_RESERVE available; one that doesn't grow a file is never refused. So a copy too big for this
/// computer stops partway.
struct LocalRoom {
    /// What the disk has available, in bytes: statvfs on the backing store, or a test's reading
    read: Box<dyn Fn() -> std::io::Result<u64> + Send + Sync>,
    /// The last reading, while it is still to be used
    last: Mutex<Option<RoomReading>>,
    /// When a refusal was last logged
    logged: Mutex<Option<Instant>>,
    /// Who hears of the refusals for lack of room that are logged (see report_to): the daemon, once set
    report: OnceLock<Box<dyn Fn(u64, u64) + Send + Sync>>,
}

/// Why the guard refused a change that grows a file.
enum Refusal {
    /// It would leave the disk under the reserve: `needed` bytes asked, with `available` on the disk
    NoRoom { needed: u64, available: u64 },
    /// The disk's free space couldn't be read
    Unreadable(std::io::Error),
}

impl Refusal {
    /// What the app is told: ENOSPC for lack of room, EIO when the disk couldn't be read.
    fn errno(&self) -> Errno {
        match self {
            Refusal::NoRoom { .. } => Errno::ENOSPC,
            Refusal::Unreadable(_) => Errno::EIO,
        }
    }

    fn log(&self) {
        match self {
            Refusal::NoRoom { needed, available } => log!(
                "protondrive-vfs: refused a write that would leave the system disk with less than {} GB free \
                 ({needed} bytes asked, {available} available)",
                LOCAL_RESERVE / 1_000_000_000
            ),
            Refusal::Unreadable(err) => {
                log!("protondrive-vfs: couldn't read the system disk's free space, so a write was refused: {err}")
            }
        }
    }
}

struct RoomReading {
    at: Instant,
    available: u64,
    /// What the guard let files grow by since
    granted: u64,
}

impl LocalRoom {
    fn new(read: impl Fn() -> std::io::Result<u64> + Send + Sync + 'static) -> Self {
        LocalRoom { read: Box::new(read), last: Mutex::new(None), logged: Mutex::new(None), report: OnceLock::new() }
    }

    /// Has `report` hear of the refusals for lack of room, with the bytes asked and what the disk had (#299): those
    /// that are logged, so one at most every REFUSAL_LOG_EVERY. One because the disk couldn't be read isn't one of
    /// them: it says nothing of the disk being full. Called from allow, with no lock held. Set once: a later `report`
    /// is ignored.
    fn report_to(&self, report: impl Fn(u64, u64) + Send + Sync + 'static) {
        let _ = self.report.set(Box::new(report));
    }

    /// The guard on the disk the backing store is on.
    fn of_disk(backing: PathBuf) -> Self {
        LocalRoom::new(move || statvfs(&backing).map(|st| st.f_bavail.saturating_mul(st.f_frsize)))
    }

    /// Whether a file may grow by `growth` bytes now; if so, they count against the disk's room until it is read
    /// again, once the reading is older than ROOM_READING_TTL or more than ROOM_READING_GRANT was granted on it. A
    /// refusal is logged, though at most once every REFUSAL_LOG_EVERY: the drive shows far more free space than this
    /// computer has, and the log says why a save failed. The refusals for lack of room that are logged are reported
    /// too (see report_to).
    fn allow(&self, growth: u64) -> Result<(), Errno> {
        if growth == 0 {
            return Ok(());
        }
        let refusal = match self.grant(growth) {
            Ok(()) => return Ok(()),
            Err(refusal) => refusal,
        };
        if self.log_due() {
            refusal.log();
            if let (Refusal::NoRoom { needed, available }, Some(report)) = (&refusal, self.report.get()) {
                report(*needed, *available);
            }
        }
        Err(refusal.errno())
    }

    /// allow's check, under the reading's lock: a refusal says why, for allow to log and report once it is let go.
    fn grant(&self, growth: u64) -> Result<(), Refusal> {
        let mut last = lock(&self.last);
        let mut reading = match last.take() {
            Some(r) if r.at.elapsed() <= ROOM_READING_TTL && r.granted <= ROOM_READING_GRANT => r,
            _ => match (self.read)() {
                Ok(available) => RoomReading { at: Instant::now(), available, granted: 0 },
                // No reading is no proof of room: nothing grows until the disk can be read again
                Err(err) => return Err(Refusal::Unreadable(err)),
            },
        };
        let room = reading.available.saturating_sub(reading.granted);
        let allowed = room.saturating_sub(growth) >= LOCAL_RESERVE;
        if allowed {
            reading.granted = reading.granted.saturating_add(growth);
        }
        *last = Some(reading);
        if allowed {
            return Ok(());
        }
        Err(Refusal::NoRoom { needed: growth, available: room })
    }

    /// Whether a refusal's line is due: the first, then one at most every REFUSAL_LOG_EVERY.
    fn log_due(&self) -> bool {
        let mut logged = lock(&self.logged);
        let due = logged.is_none_or(|at| at.elapsed() >= REFUSAL_LOG_EVERY);
        if due {
            *logged = Some(Instant::now());
        }
        due
    }
}

/// The guard's refusals for lack of room, told to the daemon as they are logged (#299): it says in its status that
/// this computer's disk is almost full. Through `notices`, so the guard never waits on the daemon.
fn report_refusals(room: &LocalRoom, notices: &Arc<Notices>) {
    let notices = notices.clone();
    room.report_to(move |needed, available| notices.send(Notice::Refused { needed, available }));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::sync::atomic::AtomicUsize;

    const MB: u64 = 1_000_000;
    const GB: u64 = 1_000_000_000;

    #[test]
    fn the_drive_reports_protons_free_space() {
        let block = 4096;
        // The user's machine: 118.6 GB free of a 1 TB disk, 13.57 GB used of 510 GB in Proton Drive
        let local = DiskSize { blocks: 1000 * GB / block, free: 130 * GB / block, available: 1186 * GB / 10 / block, block };
        let space = Space { used: 1357 * GB / 100, max: 510 * GB };
        let size = drive_size(local, Some(space));
        assert_eq!(size.blocks, 510 * GB / block);
        // Free and available are both Proton's, though this computer has less room (#295): the guard keeps the disk
        let cloud_free = (510 * GB - 1357 * GB / 100) / block;
        assert_eq!((size.free, size.available), (cloud_free, cloud_free));
        let near = |bytes: u64, want: u64| bytes.abs_diff(want) < block; // to the block, rounded down
        assert!(near((size.blocks - size.free) * block, space.used)); // used: the account's
        // Over quota: nothing free, never a wrap-around
        let over = drive_size(local, Some(Space { used: 600 * GB, max: 510 * GB }));
        assert_eq!((over.free, over.available), (0, 0));
        // Not known yet: the local disk's numbers as they are
        assert_eq!(drive_size(local, None), local);
    }

    #[test]
    fn growth_counts_only_bytes_past_the_end() {
        assert_eq!(growth(100, 0, 50), 0); // an overwrite in place
        assert_eq!(growth(100, 80, 50), 30);
        assert_eq!(growth(100, 200, 10), 110); // the hole counts too
        assert_eq!(growth(100, u64::MAX, 10), u64::MAX - 100); // never a wrap-around
    }

    /// A guard whose disk has `available` bytes, and the number of times it read them.
    fn room_of(available: u64) -> (LocalRoom, Arc<AtomicUsize>) {
        let reads = Arc::new(AtomicUsize::new(0));
        let counted = reads.clone();
        let room = LocalRoom::new(move || {
            counted.fetch_add(1, Ordering::SeqCst);
            Ok(available)
        });
        (room, reads)
    }

    #[test]
    fn the_guard_keeps_five_gb_on_the_system_disk() {
        let (room, _) = room_of(6 * GB);
        assert_eq!(room.allow(500 * MB), Ok(()));
        assert_eq!(room.allow(600 * MB), Err(Errno::ENOSPC)); // it would leave 4.9 GB
        assert_eq!(room.allow(0), Ok(()));
        // What it refused isn't counted: exactly 5 GB left is enough
        assert_eq!(room.allow(500 * MB), Ok(()));
        assert_eq!(room.allow(1), Err(Errno::ENOSPC));
        // Already under the reserve: still nothing refused that doesn't grow a file
        let (low, reads) = room_of(GB);
        assert_eq!(low.allow(0), Ok(()));
        assert_eq!(reads.load(Ordering::SeqCst), 0, "no growth, no reading");
        assert_eq!(low.allow(1), Err(Errno::ENOSPC));
    }

    #[test]
    fn a_disk_that_cant_be_read_lets_nothing_grow() {
        let room = LocalRoom::new(|| Err(std::io::Error::from_raw_os_error(libc::ENOENT)));
        assert_eq!(room.allow(1), Err(Errno::EIO));
        assert_eq!(room.allow(0), Ok(()));
    }

    #[test]
    fn the_guard_rereads_after_a_while() {
        let (room, reads) = room_of(100 * GB);
        assert_eq!(room.allow(MB), Ok(()));
        assert_eq!(room.allow(MB), Ok(()));
        assert_eq!(reads.load(Ordering::SeqCst), 1, "two quick writes, one reading");
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(room.allow(MB), Ok(()));
        assert_eq!(reads.load(Ordering::SeqCst), 2, "read again once the reading is old");
        // More than a GB granted on one reading: read again, however recent it is
        assert_eq!(room.allow(600 * MB), Ok(()));
        assert_eq!(room.allow(600 * MB), Ok(()));
        assert_eq!(reads.load(Ordering::SeqCst), 2);
        assert_eq!(room.allow(MB), Ok(()));
        assert_eq!(reads.load(Ordering::SeqCst), 3, "read again after 1.2 GB granted");
    }

    /// A drive over a temp backing store whose system disk has `available` bytes, and a file there holding "hello".
    fn guarded_drive(name: &str, available: u64) -> (DriveFs, PathBuf, PathBuf) {
        let root = std::env::temp_dir().join(format!("protondrive-vfs-fs-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let backing = root.join("backing");
        std::fs::create_dir_all(&backing).unwrap();
        std::fs::write(backing.join("a.txt"), b"hello").unwrap();
        let (daemon, room) = (DaemonClient::new(root.join("d.sock")), room_of(available).0);
        let drive = DriveFs::with_room(&backing, daemon, Some(room), recording().0).unwrap();
        (drive, root, backing.join("a.txt"))
    }

    #[test]
    fn shared_edits_check_room_on_the_disk_holding_the_working_copy() {
        let (drive, root, path) = guarded_drive("guard-shared-disk", 100 * GB);
        let s = &drive.state;
        // /proc is a second file system with zero available bytes. Only its free space is read.
        // All writes, even if the guard fails, go to the test's temporary file.
        s.shared_work.set(PathBuf::from("/proc")).unwrap();
        let file = OpenOptions::new().write(true).open(&path).unwrap();
        let working = Arc::new(Working { file, token: None, refused: AtomicFlag::new(false) });
        let fh = s.add_handle(2, Handle::Working(working.clone()));
        assert_eq!(s.room.allow(1), Ok(()));
        assert_eq!(s.working_write(fh, 5, b"!"), Err(Errno::ENOSPC));
        assert_eq!(s.set_working_len(&working.file, 6).unwrap_err().raw_os_error(), Some(libc::ENOSPC));
        assert_eq!(std::fs::read(path).unwrap(), b"hello");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn the_guard_applies_before_the_quota_is_known() {
        let (drive, root, path) = guarded_drive("guard-quota", GB);
        let s = &drive.state;
        let file = OpenOptions::new().read(true).write(true).open(&path).unwrap();
        assert!(lock(&s.space).is_none());
        assert_eq!(s.write_at(0, &file, 5, b" world"), Err(Errno::ENOSPC));
        // Proton's free space known, and plenty of it: the system disk's room is what counts all the same
        *lock(&s.space) = Some(Space { used: 0, max: 510 * GB });
        assert_eq!(s.write_at(0, &file, 5, b" world"), Err(Errno::ENOSPC));
        assert_eq!(std::fs::read(&path).unwrap(), b"hello");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn a_refused_write_changes_nothing_and_an_overwrite_always_goes_through() {
        // The system disk is already under the reserve
        let (drive, root, path) = guarded_drive("guard-safety", GB);
        let s = &drive.state;
        let file = OpenOptions::new().read(true).write(true).open(&path).unwrap();
        let cut_to = |size: u64| AttrChange { mode: Some(0o600), size: Some(size), atime: None, mtime: None };
        // Growth, by a write, a write past the end, or a bigger size: refused before anything is written
        assert_eq!(s.write_at(0, &file, 3, b"lo!"), Err(Errno::ENOSPC));
        assert_eq!(s.write_at(0, &file, 10 * GB, b"x"), Err(Errno::ENOSPC));
        let resized = apply_change(Target::File(&file), &cut_to(10 * GB), &s.room);
        assert_eq!(resized.map_err(|e| e.raw_os_error()), Err(Some(libc::ENOSPC)));
        let resized = apply_change(Target::Path(&path), &cut_to(6), &s.room);
        assert_eq!(resized.map_err(|e| e.raw_os_error()), Err(Some(libc::ENOSPC)));
        assert_eq!(std::fs::read(&path).unwrap(), b"hello");
        assert_ne!(file.metadata().unwrap().permissions().mode() & 0o777, 0o600, "a refused setattr changes nothing");
        // An append lands at the end whatever offset the kernel sent: growth, though the offset is inside the file
        let appending = OpenOptions::new().append(true).open(&path).unwrap();
        assert_eq!(s.write_at(0, &appending, 0, b"!"), Err(Errno::ENOSPC));
        assert_eq!(std::fs::read(&path).unwrap(), b"hello");
        // What doesn't grow the file always goes through
        assert_eq!(s.write_at(0, &file, 0, b"HELLO"), Ok(()));
        assert_eq!(s.write_at(0, &file, 2, b"y"), Ok(()));
        apply_change(Target::File(&file), &cut_to(5), &s.room).unwrap();
        apply_change(Target::Path(&path), &cut_to(4), &s.room).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"HEyL");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn a_write_into_a_hole_counts_as_growth() {
        // Sized ahead and filled later, as torrent clients do: what lands in a hole takes room on the disk, though
        // the file doesn't grow
        let (drive, root, path) = guarded_drive("guard-holes", GB);
        let s = &drive.state;
        let file = OpenOptions::new().read(true).write(true).open(&path).unwrap();
        file.set_len(10 * MB).unwrap(); // "hello", then a hole to 10 MB
        let holes_in = |start, end| hole_bytes(&file.metadata().unwrap(), start, end, seek_in(&file));
        assert_eq!(holes_in(0, 5), 0);
        assert_eq!(holes_in(5 * MB, 5 * MB + 10), 10);
        let holes = holes_in(0, 10 * MB);
        assert!((9 * MB..10 * MB).contains(&holes), "{holes} bytes of holes");
        assert_eq!(s.write_at(0, &file, 5 * MB, b"x"), Err(Errno::ENOSPC));
        assert_eq!(s.write_at(0, &file, 2, b"y"), Ok(())); // its data, in place
        let content = std::fs::read(&path).unwrap();
        assert_eq!((&content[..5], content.len() as u64, content[5 * MB as usize]), (&b"heylo"[..], 10 * MB, 0));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn a_file_with_no_holes_is_never_searched_for_them() {
        // Rewritten in place (a VM image, say): its blocks cover its length, so no walk through its extents
        let (drive, root, path) = guarded_drive("guard-allocated", GB);
        std::fs::write(&path, vec![1u8; MB as usize]).unwrap();
        let file = OpenOptions::new().read(true).write(true).open(&path).unwrap();
        let seeks = AtomicUsize::new(0);
        let counted = |at: u64, whence: i32| {
            seeks.fetch_add(1, Ordering::SeqCst);
            seek_in(&file)(at, whence)
        };
        assert_eq!(hole_bytes(&file.metadata().unwrap(), 0, MB, counted), 0);
        assert_eq!(seeks.load(Ordering::SeqCst), 0, "searched for holes");
        // Never refused, with the disk under the reserve
        assert_eq!(drive.state.write_at(0, &file, MB / 2, &[2u8; 4096]), Ok(()));
        // With a hole, it is searched
        file.set_len(10 * MB).unwrap();
        assert!(hole_bytes(&file.metadata().unwrap(), 0, 10 * MB, counted) > 0);
        assert!(seeks.load(Ordering::SeqCst) > 0);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn only_enxio_means_holes_when_a_seek_fails() {
        // A file with a hole, so it is searched; the seeks are the test's
        let (_drive, root, path) = guarded_drive("guard-seek", GB);
        let file = OpenOptions::new().write(true).open(&path).unwrap();
        file.set_len(10 * MB).unwrap();
        let meta = file.metadata().unwrap();
        let hole_then = |data: Result<u64, i32>| {
            move |at: u64, whence: i32| if whence == libc::SEEK_HOLE { Ok(at + 10) } else { data }
        };
        // Not to be told: no holes, so an overwrite in place is never refused
        assert_eq!(hole_bytes(&meta, 0, MB, |_, _| Err(libc::EINVAL)), 0);
        assert_eq!(hole_bytes(&meta, 0, MB, hole_then(Err(libc::EIO))), 0);
        // Cut shorter meanwhile (SEEK_HOLE past the end): the rest of it grows the file
        assert_eq!(hole_bytes(&meta, 0, MB, |_, _| Err(libc::ENXIO)), MB);
        // No data after the hole: a hole to the end
        assert_eq!(hole_bytes(&meta, 0, MB, hole_then(Err(libc::ENXIO))), MB - 10);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn a_refusal_is_logged_at_most_every_30_seconds() {
        let (room, _) = room_of(6 * GB);
        assert_eq!(room.allow(500 * MB), Ok(()));
        assert!(lock(&room.logged).is_none(), "nothing refused, nothing logged");
        assert_eq!(room.allow(2 * GB), Err(Errno::ENOSPC));
        let first = lock(&room.logged).expect("the first refusal is logged");
        assert_eq!(room.allow(2 * GB), Err(Errno::ENOSPC));
        assert_eq!(*lock(&room.logged), Some(first), "the next one, so soon after, isn't");
        // 30 s on, one is again
        if let Some(earlier) = first.checked_sub(Duration::from_secs(31)) {
            *lock(&room.logged) = Some(earlier);
            assert_eq!(room.allow(2 * GB), Err(Errno::ENOSPC));
            assert!(lock(&room.logged).is_some_and(|at| at > earlier));
        }
        // A disk that can't be read: refused and logged the same way
        let unreadable = LocalRoom::new(|| Err(std::io::Error::from_raw_os_error(libc::EIO)));
        assert_eq!(unreadable.allow(1), Err(Errno::EIO));
        assert!(lock(&unreadable.logged).is_some());
    }

    /// What `room` reports of its refusals (#299), as (needed, available), in order.
    fn reports_of(room: &LocalRoom) -> Arc<Mutex<Vec<(u64, u64)>>> {
        let reported = Arc::new(Mutex::new(Vec::new()));
        let into = reported.clone();
        room.report_to(move |needed, available| into.lock().unwrap().push((needed, available)));
        reported
    }

    #[test]
    fn a_due_refusal_is_reported_with_its_sizes() {
        let (room, _) = room_of(6 * GB);
        let reported = reports_of(&room);
        assert_eq!(room.allow(MB), Ok(()));
        assert_eq!(*reported.lock().unwrap(), [], "nothing refused, nothing reported");
        // What was asked, and what the disk had: as the log line says
        let (big, _) = room_of(6 * GB);
        let reported = reports_of(&big);
        assert_eq!(big.allow(2 * GB), Err(Errno::ENOSPC));
        assert_eq!(*reported.lock().unwrap(), [(2 * GB, 6 * GB)]);
        // Set once: a second reporter changes nothing
        let other = reports_of(&big);
        *lock(&big.logged) = None;
        assert_eq!(big.allow(3 * GB), Err(Errno::ENOSPC));
        assert_eq!(*reported.lock().unwrap(), [(2 * GB, 6 * GB), (3 * GB, 6 * GB)]);
        assert_eq!(*other.lock().unwrap(), []);
    }

    #[test]
    fn refusals_within_30_s_are_reported_once() {
        let (room, _) = room_of(6 * GB);
        let reported = reports_of(&room);
        assert_eq!(room.allow(2 * GB), Err(Errno::ENOSPC));
        assert_eq!(room.allow(3 * GB), Err(Errno::ENOSPC));
        assert_eq!(room.allow(2 * GB), Err(Errno::ENOSPC));
        assert_eq!(*reported.lock().unwrap(), [(2 * GB, 6 * GB)], "the next ones, so soon after, aren't");
        // 30 s on, one is again
        let first = lock(&room.logged).expect("the first refusal is logged");
        if let Some(earlier) = first.checked_sub(Duration::from_secs(31)) {
            *lock(&room.logged) = Some(earlier);
            assert_eq!(room.allow(3 * GB), Err(Errno::ENOSPC));
            assert_eq!(*reported.lock().unwrap(), [(2 * GB, 6 * GB), (3 * GB, 6 * GB)]);
        }
    }

    #[test]
    fn an_unreadable_disk_isnt_reported() {
        // Refused (EIO) and logged, but it says nothing of the disk being full
        let room = LocalRoom::new(|| Err(std::io::Error::from_raw_os_error(libc::EIO)));
        let reported = reports_of(&room);
        assert_eq!(room.allow(1), Err(Errno::EIO));
        assert!(lock(&room.logged).is_some(), "logged all the same");
        assert_eq!(*reported.lock().unwrap(), []);
    }

    #[test]
    fn a_reported_refusal_reaches_the_daemon_as_a_notice() {
        let ((room, _), (notices, sent)) = (room_of(6 * GB), recording());
        report_refusals(&room, &notices);
        assert_eq!(room.allow(2 * GB), Err(Errno::ENOSPC));
        let started = Instant::now();
        while sent.lock().unwrap().is_empty() {
            assert!(started.elapsed() < Duration::from_secs(5), "the notice never went out");
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(*sent.lock().unwrap(), [Notice::Refused { needed: 2 * GB, available: 6 * GB }]);
    }

    #[test]
    fn a_write_through_a_deferred_open_is_guarded_once_the_file_is_here() {
        let backing = std::env::temp_dir()
            .join(format!("protondrive-vfs-fs-guard-deferred-{}", std::process::id()))
            .join("backing");
        // The system disk is under the reserve; the daemon downloads a file by writing it into the backing store
        let g = scripted("guard-deferred", Some(room_of(GB).0), move |line, body| {
            if line.starts_with("POST /vfs/hydrate") {
                let _ = std::fs::write(backing.join(body["path"].as_str().unwrap_or("x")), b"downloaded");
                return (200, r#"{"ok":true}"#.into());
            }
            (200, r#"{"entries":[]}"#.into())
        });
        let s = &g.drive.state;
        let (ino, state) = (s.ino_of(Path::new("a.txt")), Mutex::new(Settling::Pending));
        let deferred = Deferred { ino, flags: libc::O_WRONLY, state, settled: Condvar::new() };
        let in_store = || std::fs::read(g.root.join("backing/a.txt")).unwrap();
        // Downloaded (not the guard's), then refused past its end with nothing written
        assert_eq!(s.write_deferred(FileHandle(0), &deferred, 0, 10, b"!"), Err(Errno::ENOSPC));
        assert_eq!(in_store(), b"downloaded");
        // Overwritten in place, through the file it settled on
        assert_eq!(s.write_deferred(FileHandle(0), &deferred, 0, 0, b"D"), Ok(()));
        assert_eq!(in_store(), b"Downloaded");
    }

    #[test]
    fn a_blocked_app_is_refused_quietly_and_nothing_else_is() {
        let err =
            |errno: i32, message: &str| DaemonError { errno, message: message.into(), stuck: false, status: None };
        let blocked = blocked_refusal(&err(libc::EACCES, "Blocked: rg")).expect("a blocked app is refused");
        assert_eq!(blocked.errno, Errno::EACCES);
        assert!(blocked.line.is_none());
        assert!(blocked_refusal(&err(libc::EACCES, "Hidden: Docs/a.txt")).is_none());
        assert!(blocked_refusal(&err(libc::EIO, "Blocked: rg")).is_none());
    }

    /// A daemon that refuses every download for room, as it does an open that would leave the system disk with less
    /// than the reserve (#301), and takes anything else.
    fn refusing_room(name: &str) -> Gated {
        scripted(name, Some(room_of(100 * GB).0), |line, _| {
            if line.starts_with("POST /vfs/hydrate") {
                return (400, r#"{"error":"Not enough room on this computer's disk","code":"ENOSPC"}"#.into());
            }
            (200, r#"{"ok":true}"#.into())
        })
    }

    #[test]
    fn a_download_refused_for_room_is_enospc_and_isnt_logged() {
        let g = refusing_room("hydrate-room");
        let Err(failure) = g.drive.state.hydrate_unlogged(0, Path::new("big.iso")) else { panic!("downloaded") };
        assert_eq!(failure.errno, Errno::ENOSPC);
        assert_eq!(failure.line, None, "it isn't an error");
    }

    /// Notices that record what the drive tells the daemon, in order, and that record.
    fn recording() -> (Arc<Notices>, Arc<Mutex<Vec<Notice>>>) {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let recorded = sent.clone();
        let notices = Notices::start(move |notice| {
            recorded.lock().unwrap().push(notice.clone());
            Ok(())
        });
        (notices, sent)
    }

    /// A daemon on a temp socket that holds every request until the gate opens, then lists `a.txt` in any folder, or
    /// downloads a file by writing it into the backing store. It counts listings and downloads. What the drive tells
    /// it of writes is recorded instead (see sent).
    struct Gated {
        drive: DriveFs,
        root: PathBuf,
        listings: Arc<AtomicUsize>,
        downloads: Arc<AtomicUsize>,
        gate: Arc<(Mutex<bool>, Condvar)>,
        notices: Arc<Mutex<Vec<Notice>>>,
    }

    impl Gated {
        fn new(name: &str) -> Gated {
            let root = std::env::temp_dir().join(format!("protondrive-vfs-fs-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&root);
            let backing = root.join("backing");
            std::fs::create_dir_all(&backing).unwrap();
            let socket = root.join("d.sock");
            let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
            let (listings, downloads) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
            let gate = Arc::new((Mutex::new(false), Condvar::new()));
            let (counted_listings, counted_downloads, gated, placed) =
                (listings.clone(), downloads.clone(), gate.clone(), backing.clone());
            std::thread::spawn(move || {
                for stream in listener.incoming() {
                    let Ok(mut stream) = stream else { continue };
                    let (listings, downloads, gate, backing) =
                        (counted_listings.clone(), counted_downloads.clone(), gated.clone(), placed.clone());
                    std::thread::spawn(move || {
                        let mut raw = Vec::new();
                        let mut buf = [0u8; 4096];
                        while let Ok(n @ 1..) = stream.read(&mut buf) {
                            raw.extend_from_slice(&buf[..n]);
                            let Some(end) = raw.windows(4).position(|w| w == b"\r\n\r\n") else { continue };
                            let head = String::from_utf8_lossy(&raw[..end]).to_lowercase();
                            let len = head
                                .lines()
                                .find_map(|l| l.strip_prefix("content-length:").and_then(|v| v.trim().parse().ok()))
                                .unwrap_or(0);
                            if raw.len() >= end + 4 + len {
                                break;
                            }
                        }
                        let request = String::from_utf8_lossy(&raw).to_string();
                        let download = request.starts_with("POST /vfs/hydrate");
                        (if download { &downloads } else { &listings }).fetch_add(1, Ordering::SeqCst);
                        let (open, opened) = &*gate;
                        let mut is_open = open.lock().unwrap();
                        while !*is_open {
                            is_open = opened.wait(is_open).unwrap();
                        }
                        drop(is_open);
                        let body = if download {
                            let path = request.split("\"path\":\"").nth(1).and_then(|r| r.split('"').next());
                            let path = path.unwrap_or("");
                            let _ = std::fs::write(backing.join(path), b"downloaded");
                            r#"{"ok":true}"#.to_string()
                        } else {
                            r#"{"entries":[{"name":"a.txt","type":"file","size":1,"mtimeMs":0}]}"#.to_string()
                        };
                        let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len());
                    });
                }
            });
            let (notices, sent) = recording();
            let drive = DriveFs::with_room(&backing, DaemonClient::new(socket), None, notices).unwrap();
            Gated { drive, root, listings, downloads, gate, notices: sent }
        }

        /// What the drive told the daemon of writes since last asked: all of it, once a marker sent after it is out.
        fn sent(&self) -> Vec<Notice> {
            let marker = Notice::Refused { needed: u64::MAX, available: u64::MAX };
            self.drive.state.notices.send(marker.clone());
            let started = Instant::now();
            loop {
                let mut sent = self.notices.lock().unwrap();
                if let Some(at) = sent.iter().position(|n| *n == marker) {
                    let mut before: Vec<Notice> = sent.drain(..=at).collect();
                    before.pop();
                    return before;
                }
                drop(sent);
                assert!(started.elapsed() < Duration::from_secs(5), "the notices never went out");
                std::thread::sleep(Duration::from_millis(5));
            }
        }

        fn open(&self) {
            let (open, opened) = &*self.gate;
            *open.lock().unwrap() = true;
            opened.notify_all();
        }

        // Until `count` reaches `n`: the requests have reached the daemon and wait at the gate
        fn until(&self, count: &AtomicUsize, n: usize) {
            let started = Instant::now();
            while count.load(Ordering::SeqCst) < n {
                assert!(started.elapsed() < Duration::from_secs(5), "the request never came");
                std::thread::sleep(Duration::from_millis(5));
            }
        }

        fn deferred(&self, rel: &str) -> Arc<Deferred> {
            let ino = self.drive.state.ino_of(Path::new(rel));
            let state = Mutex::new(Settling::Pending);
            Arc::new(Deferred { ino, flags: libc::O_WRONLY, state, settled: Condvar::new() })
        }
    }

    impl Drop for Gated {
        fn drop(&mut self) {
            self.open();
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    // Runs `call` on its own thread and gives its result, or None if it is still blocked after `limit`
    fn within<T: Send + 'static>(limit: Duration, call: impl FnOnce() -> T + Send + 'static) -> Option<T> {
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(call());
        });
        rx.recv_timeout(limit).ok()
    }

    #[test]
    fn lookups_in_one_folder_share_a_single_listing_fetch() {
        let g = Gated::new("shared");
        let lookups: Vec<_> = (0..4)
            .map(|_| {
                let state = g.drive.state.clone();
                std::thread::spawn(move || state.listing(Path::new("")).get(OsStr::new("a.txt")).is_some())
            })
            .collect();
        g.until(&g.listings, 1);
        g.open();
        let found: Vec<bool> = lookups.into_iter().map(|t| t.join().unwrap()).collect();
        assert_eq!(found, [true; 4]);
        assert_eq!(g.listings.load(Ordering::SeqCst), 1);
    }

    // #803: a daemon that answers listings from a map, refuses them, or takes them and says nothing
    #[derive(Clone, Copy, PartialEq)]
    enum Says {
        Answers,
        Refuses,
        Nothing,
    }

    struct Moody {
        drive: DriveFs,
        root: PathBuf,
        says: Arc<Mutex<Says>>,
        folders: Arc<Mutex<HashMap<String, String>>>,
    }

    impl Moody {
        fn new(name: &str) -> Moody {
            let root = std::env::temp_dir().join(format!("protondrive-vfs-moody-{}-{name}", std::process::id()));
            let _ = std::fs::remove_dir_all(&root);
            let (backing, socket) = (root.join("backing"), root.join("d.sock"));
            std::fs::create_dir_all(&backing).unwrap();
            let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
            let says = Arc::new(Mutex::new(Says::Answers));
            let folders = Arc::new(Mutex::new(HashMap::<String, String>::new()));
            let (mood, listed) = (says.clone(), folders.clone());
            std::thread::spawn(move || {
                let mut held = Vec::new();
                for stream in listener.incoming() {
                    let Ok(mut stream) = stream else { return };
                    let mut buf = [0u8; 4096];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    let head = String::from_utf8_lossy(&buf[..n]).to_string();
                    let path = head.split("path=").nth(1).and_then(|r| r.split(' ').next()).unwrap_or("");
                    let path = path.replace("%20", " ").replace("%2F", "/");
                    let mood = *mood.lock().unwrap();
                    let (status, body) = match mood {
                        Says::Nothing => {
                            held.push(stream);
                            continue;
                        }
                        Says::Refuses => ("400 Bad Request", r#"{"error":"Not signed in","code":"EIO"}"#.to_string()),
                        Says::Answers => {
                            let entries = listed.lock().unwrap().get(&path).cloned().unwrap_or_default();
                            ("200 OK", format!(r#"{{"entries":[{entries}]}}"#))
                        }
                    };
                    let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Length: {}\r\n\r\n{body}", body.len());
                }
            });
            let daemon = DaemonClient::new(socket).with_children_timeout(Duration::from_millis(150));
            let drive = DriveFs::with_room(&backing, daemon, None, recording().0).unwrap();
            let moody = Moody { drive, root, says, folders };
            moody.holds("", &[("Docs", "folder", false), ("film.mp4", "file", false), ("Shared with me", "folder", true)]);
            moody.holds("Docs", &[("a.txt", "file", false), ("b.txt", "file", false)]);
            moody
        }

        fn holds(&self, folder: &str, entries: &[(&str, &str, bool)]) {
            let rows = entries.iter().map(|(name, kind, shared)| {
                format!(r#"{{"name":"{name}","type":"{kind}","size":1,"mtimeMs":0,"shared":{shared}}}"#)
            });
            self.folders.lock().unwrap().insert(folder.to_string(), rows.collect::<Vec<_>>().join(","));
        }

        /// From here on the daemon does this, and the drive asks it again rather than use a listing a second old.
        fn now(&self, says: Says) {
            *self.says.lock().unwrap() = says;
            lock(&self.drive.state.listings).clear();
        }

        fn names(&self, folder: &str) -> Vec<String> {
            let listing = self.drive.state.listing(Path::new(folder));
            let mut names: Vec<String> = listing.entries.iter().map(|e| e.name.to_string_lossy().to_string()).collect();
            names.retain(|n| n != listing::VOLUME_INFO_NAME);
            names.sort();
            names
        }

        fn has(&self, path: &str) -> bool {
            self.drive.state.resolve(Path::new(path)).is_some()
        }
    }

    impl Drop for Moody {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn a_daemon_too_busy_to_answer_takes_nothing_out_of_the_drive() {
        let m = Moody::new("busy");
        assert_eq!(m.names(""), ["Docs", "Shared with me", "film.mp4"]);
        assert_eq!(m.names("Docs"), ["a.txt", "b.txt"]);
        assert!(m.names("Shared with me").is_empty());
        m.now(Says::Nothing);
        std::fs::write(m.root.join("backing/new.txt"), b"made here meanwhile").unwrap();
        assert_eq!(m.names(""), ["Docs", "Shared with me", "film.mp4", "new.txt"]);
        assert!(m.has("Shared with me") && m.has("film.mp4") && m.has("Docs/a.txt"));
        assert!(!m.has("nothing.txt"));
        assert!(m.drive.state.is_shared_path(Path::new("Shared with me/x")), "still the shared folder, never the user's own");
        assert_eq!(m.names("Docs"), ["a.txt", "b.txt"]);
    }

    #[test]
    fn what_the_daemon_says_next_replaces_what_it_said_before() {
        let m = Moody::new("next");
        m.names("");
        m.names("Docs");
        m.holds("", &[("film.mp4", "file", false)]); // Docs went, in the cloud
        m.now(Says::Answers);
        assert_eq!(m.names(""), ["film.mp4"]);
        m.now(Says::Nothing);
        assert_eq!(m.names(""), ["film.mp4"]);
        assert!(m.names("Docs").is_empty(), "nothing is known of a folder that went");
    }

    #[test]
    fn what_was_deleted_or_moved_through_the_drive_doesnt_come_back() {
        let m = Moody::new("deleted");
        m.names("");
        m.names("Docs");
        m.now(Says::Nothing);
        m.drive.state.removed(Path::new("film.mp4"));
        m.drive.state.moved(Path::new("Docs/a.txt"), Path::new("Docs/c.txt"));
        assert_eq!(m.names(""), ["Docs", "Shared with me"]);
        assert_eq!(m.names("Docs"), ["b.txt"]);
        m.drive.state.removed(Path::new("Docs"));
        assert_eq!(m.names(""), ["Shared with me"]);
        assert!(m.names("Docs").is_empty());
    }

    #[test]
    fn a_refusal_is_an_answer() {
        let m = Moody::new("refused");
        m.names("");
        m.now(Says::Refuses);
        assert!(m.names("").is_empty(), "signed out, say: nothing older is shown");
        m.now(Says::Nothing);
        assert!(m.names("").is_empty());
    }

    #[test]
    fn a_refusal_of_one_folder_leaves_its_name_in_the_one_above() {
        let m = Moody::new("refused-one"); // Proton couldn't be asked, say
        m.names("");
        m.now(Says::Refuses);
        m.names("Shared with me");
        m.now(Says::Nothing);
        assert_eq!(m.names(""), ["Docs", "Shared with me", "film.mp4"]);
    }

    #[test]
    fn a_folder_never_listed_shows_what_is_here() {
        let m = Moody::new("never");
        m.now(Says::Nothing);
        std::fs::write(m.root.join("backing/here.txt"), b"here").unwrap();
        assert_eq!(m.names(""), ["here.txt"]);
        assert!(!m.has("film.mp4"));
    }

    #[test]
    fn what_is_remembered_stays_within_its_limit_the_newest_kept() {
        let entries = |n: usize| -> Vec<Entry> {
            let entry = |i: usize| Entry {
                name: format!("{i}").into(),
                kind: Kind::File,
                size: 0,
                mtime: UNIX_EPOCH,
                local: false,
                placeholder: None,
                shared: false,
                writable: false,
            };
            (0..n).map(entry).collect()
        };
        let mut r = Remembered::default();
        for i in 0..10 {
            r.say(Path::new(&format!("f{i}")), entries(10), 100);
        }
        assert_eq!((r.entries, r.folders.len()), (100, 10));
        r.say(Path::new("f0"), entries(10), 100); // heard of again: the newest now, and counted once
        assert_eq!(r.entries, 100);
        r.say(Path::new("new"), entries(10), 100);
        assert_eq!(r.entries, 70);
        assert!(r.get(Path::new("f0")).is_some() && r.get(Path::new("new")).is_some());
        assert!(r.get(Path::new("f1")).is_none() && r.get(Path::new("f4")).is_none() && r.get(Path::new("f5")).is_some());
        r.say(Path::new("big"), entries(500), 100);
        assert_eq!((r.entries, r.folders.len()), (500, 1), "one folder over the limit is kept, alone");
    }

    #[test]
    fn a_listing_read_while_the_drive_changed_isnt_kept() {
        let g = Gated::new("epoch");
        let state = g.drive.state.clone();
        let fetch = std::thread::spawn(move || state.listing(Path::new("")).get(OsStr::new("a.txt")).is_some());
        g.until(&g.listings, 1); // the fetch is waiting for the daemon
        g.drive.state.forget_listings(&[Path::new("a.txt")]);
        g.open();
        assert!(fetch.join().unwrap(), "the fetch still answers its own caller");
        assert!(g.drive.state.fresh_listing(Path::new("")).is_none(), "but what it read may predate the change");
        g.drive.state.listing(Path::new(""));
        assert!(g.drive.state.fresh_listing(Path::new("")).is_some());
        assert_eq!(g.listings.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn uses_of_a_deferred_open_that_come_at_once_download_it_once() {
        let g = Gated::new("settle-once");
        let deferred = g.deferred("a.txt");
        let uses: Vec<_> = (0..2)
            .map(|_| {
                let (state, deferred) = (g.drive.state.clone(), deferred.clone());
                std::thread::spawn(move || state.settle(FileHandle(0), &deferred, 0, false).is_ok())
            })
            .collect();
        g.until(&g.downloads, 1);
        g.open();
        let settled: Vec<bool> = uses.into_iter().map(|t| t.join().unwrap()).collect();
        assert_eq!(settled, [true, true]);
        assert_eq!(g.downloads.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn a_use_waiting_on_another_gives_up_as_soon_as_its_own_app_does() {
        let g = Gated::new("settle-interrupted");
        let deferred = g.deferred("a.txt");
        let (state, first_use) = (g.drive.state.clone(), deferred.clone());
        let first = std::thread::spawn(move || state.settle(FileHandle(0), &first_use, 0, false).is_ok());
        g.until(&g.downloads, 1);
        // A thread that is gone counts as an app that gave up
        let (state, second_use) = (g.drive.state.clone(), deferred.clone());
        let started = Instant::now();
        let second =
            within(Duration::from_secs(5), move || state.settle(FileHandle(0), &second_use, u32::MAX, false).err());
        assert_eq!(second, Some(Some(Errno::EINTR)), "the waiting use stayed stuck");
        assert!(started.elapsed() < Duration::from_secs(2), "took {:?}", started.elapsed());
        g.open();
        assert!(first.join().unwrap());
    }

    // A queued unlink can outlive its drop (expired, or unlinked by someone else) while a new .trashinfo takes the
    // name: the unlinker's own unlink only ever takes a dropped name. Anyone else's goes as it always has
    #[test]
    fn the_unlinkers_unlink_only_takes_what_the_trash_dropped() {
        let g = Gated::new("trash-unlink");
        let s = &g.drive.state;
        let unlinker = 4242;
        s.unlinker_pid.store(unlinker, Ordering::SeqCst);
        let (files, info) = (s.trash_files_dir(), s.trash_info_dir().join("a.trashinfo"));
        s.trash.create_info(OsStr::new("a.trashinfo"), true, false).unwrap();
        assert_eq!(s.remove_in_trash(&info, Removal::Unlink, unlinker), Err(Errno::ENOENT));
        assert!(matches!(s.trash.node(&info), Some(TrashNode::InfoFile { .. })), "the new .trashinfo stays");
        assert_eq!(s.trash.trashed(OsStr::new("x")), None);
        assert_eq!(s.remove_in_trash(&files.join("x"), Removal::Unlink, unlinker), Ok(()));
        assert_eq!(s.remove_in_trash(&files.join("x"), Removal::Unlink, unlinker), Err(Errno::ENOENT), "once");
        assert_eq!(s.trash.trashed(OsStr::new("Folder")), None);
        assert_eq!(s.remove_in_trash(&files.join("Folder"), Removal::Rmdir, unlinker), Ok(()));
        assert_eq!(s.remove_in_trash(&files, Removal::Rmdir, unlinker), Err(Errno::ENOENT));
        // Anyone else: GIO takes back a .trashinfo, and can't remove the trash's own folders
        assert_eq!(s.trash.trashed(OsStr::new("y")), None);
        assert_eq!(s.remove_in_trash(&files.join("y"), Removal::Unlink, 1), Ok(()), "a dropped name, all the same");
        assert_eq!(s.remove_in_trash(&info, Removal::Unlink, 1), Ok(()));
        assert_eq!(s.trash.node(&info), None);
        assert_eq!(s.remove_in_trash(&files, Removal::Rmdir, 1), Err(Errno::EPERM));
        assert_eq!(s.remove_in_trash(&files.join("z"), Removal::Unlink, 1), Err(Errno::ENOENT));
    }

    // Dropping the kernel's entry from the helper waits on the folder's lock, which a stop can't interrupt (#247): only
    // without a child to ask is it done. A child that couldn't unlink (the name went meanwhile) leaves it to expire
    #[test]
    fn only_a_missing_unlinker_leaves_the_kernels_entry_to_the_helper() {
        let g = Gated::new("after-unlink");
        let s = &g.drive.state;
        let item = s.trash_files_dir().join("x");
        let answers: [fn() -> Option<std::io::Result<bool>>; 3] =
            [|| Some(Ok(false)), || Some(Err(std::io::ErrorKind::BrokenPipe.into())), || None];
        for (answer, invalidate) in answers.into_iter().zip([false, true, true]) {
            assert_eq!(s.trash.trashed(OsStr::new("x")), None);
            let answer = answer();
            assert_eq!(s.after_unlink(answer.as_ref(), &item), invalidate, "{answer:?}");
            assert_eq!(s.trash.node(&item), None, "the name goes all the same: {answer:?}");
        }
        // Unlinked: the child's unlink took the name, and nothing is left to do
        assert_eq!(s.trash.trashed(OsStr::new("x")), None);
        assert!(!s.after_unlink(Some(&Ok(true)), &item));
    }

    // The unlinker only ever removes in the trash: anything else it asks is refused here, never sent to the daemon
    #[test]
    fn nothing_the_unlinker_removes_outside_the_trash_reaches_the_daemon() {
        let g = Gated::new("unlinker-outside");
        g.open();
        let s = &g.drive.state;
        let unlinker = 4242;
        s.unlinker_pid.store(unlinker, Ordering::SeqCst);
        for removal in [Removal::Unlink, Removal::Rmdir] {
            for rel in ["a.txt", "Docs", "Docs/a.txt", VOLUME_INFO_NAME] {
                assert_eq!(s.remove_here(Path::new(rel), removal, unlinker), Some(Err(Errno::EPERM)), "{rel}");
            }
        }
        assert_eq!(s.remove_here(Path::new(VOLUME_INFO_NAME), Removal::Unlink, 1), Some(Err(Errno::EPERM)));
        assert_eq!(s.trash.trashed(OsStr::new("x")), None);
        let item = s.trash_files_dir().join("x");
        assert_eq!(s.remove_here(&item, Removal::Unlink, unlinker), Some(Ok(())), "a dropped name, in the trash");
        assert_eq!(g.listings.load(Ordering::SeqCst), 0, "nothing reached the daemon");
        // Anyone else's removal goes on to the daemon (the placeholder check reads the cache only)
        for removal in [Removal::Unlink, Removal::Rmdir] {
            assert_eq!(s.remove_here(Path::new("a.txt"), removal, 1), None, "anyone else's goes to the daemon");
        }
    }

    #[test]
    fn a_settle_cut_short_leaves_the_open_to_the_next_use() {
        let ino = 7;
        let state = Mutex::new(Settling::Busy);
        let deferred = Deferred { ino, flags: libc::O_WRONLY, state, settled: Condvar::new() };
        drop(SettleGuard { deferred: &deferred }); // as a panic in settle_now would
        assert!(matches!(*lock(&deferred.state), Settling::Pending));
    }

    // A daemon on a temp socket answering each request with `answer` (the request line and the JSON body)
    fn scripted(
        name: &str,
        room: Option<LocalRoom>,
        answer: impl Fn(&str, &serde_json::Value) -> (u16, String) + Send + Sync + 'static,
    ) -> Gated {
        let root = std::env::temp_dir().join(format!("protondrive-vfs-fs-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("backing")).unwrap();
        let socket = root.join("d.sock");
        let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        let answer = Arc::new(answer);
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let answer = answer.clone();
                std::thread::spawn(move || {
                    let mut raw = Vec::new();
                    let mut buf = [0u8; 4096];
                    let mut body_at = None;
                    while let Ok(n @ 1..) = stream.read(&mut buf) {
                        raw.extend_from_slice(&buf[..n]);
                        let Some(end) = raw.windows(4).position(|w| w == b"\r\n\r\n") else { continue };
                        let head = String::from_utf8_lossy(&raw[..end]).to_lowercase();
                        let len: usize = head
                            .lines()
                            .find_map(|l| l.strip_prefix("content-length:").and_then(|v| v.trim().parse().ok()))
                            .unwrap_or(0);
                        if raw.len() >= end + 4 + len {
                            body_at = Some(end + 4);
                            break;
                        }
                    }
                    let Some(at) = body_at else { return };
                    let line = String::from_utf8_lossy(&raw).lines().next().unwrap_or("").to_string();
                    let body = serde_json::from_slice(&raw[at..]).unwrap_or(serde_json::Value::Null);
                    let (status, reply) = answer(&line, &body);
                    let _ = write!(stream, "HTTP/1.1 {status} X\r\nContent-Length: {}\r\n\r\n{reply}", reply.len());
                });
            }
        });
        let gate = Arc::new((Mutex::new(true), Condvar::new()));
        let none = || Arc::new(AtomicUsize::new(0));
        let (backing, daemon, (notices, sent)) = (root.join("backing"), DaemonClient::new(socket), recording());
        let drive = DriveFs::with_room(&backing, daemon, room, notices).unwrap();
        Gated { drive, root, listings: none(), downloads: none(), gate, notices: sent }
    }

    // Saving in an online-only folder makes the missing parents, but must never rebuild the store on another disk.
    #[test]
    fn a_missing_backing_store_is_never_recreated_or_replaced() {
        let g = scripted("store-gone", None, |_, _| {
            (200, r#"{"entries":[{"name":"Docs","type":"folder","size":0,"mtimeMs":5}]}"#.into())
        });
        let s = &g.drive.state;
        let store = g.root.join("backing");
        let docs = Path::new("Docs");
        assert!(std::fs::symlink_metadata(&s.backing).unwrap().is_dir());
        s.backing_folder(docs).unwrap();
        std::fs::remove_dir(store.join(docs)).unwrap();
        std::fs::remove_dir(&store).unwrap();
        assert!(s.backing_folder(docs).is_err());
        assert!(!store.exists());
        std::fs::create_dir(&store).unwrap();
        assert!(s.backing_folder(docs).is_err());
        assert!(!store.join(docs).exists());
    }

    // #64: write sessions. A daemon that takes anything, over a backing store holding a.txt ("hello"), with a guard
    // whose disk has `room` bytes available
    fn writable(name: &str, room: u64) -> Gated {
        let g = scripted(name, Some(room_of(room).0), |line, _| {
            let reply = if line.starts_with("GET /vfs/children") { r#"{"entries":[]}"# } else { r#"{"ok":true}"# };
            (200, reply.into())
        });
        std::fs::write(g.root.join("backing/a.txt"), b"hello").unwrap();
        g
    }

    /// Opens `rel` in the backing store with `options`, as open and create do, for writing (and whether that replaces
    /// it) or not (None): its number, the open, and the file.
    fn open_as(g: &Gated, rel: &str, options: &OpenOptions, writing: Option<bool>) -> (u64, FileHandle, Arc<File>) {
        let s = &g.drive.state;
        let file = Arc::new(options.open(g.root.join("backing").join(rel)).unwrap());
        let ino = s.ino_of(Path::new(rel));
        (ino, s.add_open(ino, Handle::File(file.clone()), writing), file)
    }

    /// What release does with an open, but answer it.
    fn release(s: &Arc<State>, fh: FileHandle) {
        if let Some((ino, handle)) = lock(&s.handles).remove(&fh.0) {
            s.end_writing(ino, fh.0);
            s.shared_released(ino, &handle);
        }
    }

    /// A drive whose daemon makes working copies for edits of shared items (#635), and remembers what was asked of it
    fn editing_drive(name: &str) -> (Gated, Arc<Mutex<Vec<String>>>) {
        editing_drive_with_room(name, None)
    }

    fn editing_drive_with_room(name: &str, room: Option<LocalRoom>) -> (Gated, Arc<Mutex<Vec<String>>>) {
        let asked = Arc::new(Mutex::new(Vec::new()));
        let log = asked.clone();
        let work = std::env::temp_dir().join(format!("protondrive-vfs-fs-{name}-{}", std::process::id())).join("shared-work");
        let made = work.join("abc");
        let g = scripted(name, room, move |line, body| {
            let entries = if line.starts_with("GET /vfs/children?path= ") {
                r#"[{"name":"Shared with me","type":"folder","size":0,"mtimeMs":5,"shared":true}]"#
            } else if line.starts_with("GET /vfs/children?path=Shared%20with%20me ") {
                r#"[{"name":"w.txt","type":"file","size":3,"mtimeMs":5,"shared":true,"writable":true},
                    {"name":"a.txt","type":"file","size":3,"mtimeMs":5,"shared":true}]"#
            } else if line.starts_with("GET /vfs/children") {
                "[]"
            } else {
                lock(&log).push(format!("{} {body}", line.split(' ').nth(1).unwrap_or("")));
                if line.starts_with("POST /vfs/shared/write") || line.starts_with("POST /vfs/shared/create") {
                    return (200, format!(r#"{{"ok":true,"path":{:?},"token":"tok-1"}}"#, made.to_string_lossy()));
                }
                return (200, r#"{"ok":true}"#.into());
            };
            (200, format!(r#"{{"entries":{entries}}}"#))
        });
        std::fs::create_dir_all(&work).unwrap();
        std::fs::write(work.join("abc"), b"old").unwrap();
        (g, asked)
    }

    /// The close of a working copy, as the notices' queue sent it
    fn shared_closes(g: &Gated) -> Vec<Notice> {
        for _ in 0..200 {
            let sent: Vec<Notice> = lock(&g.notices).iter().filter(|n| matches!(n, Notice::SharedClosed { .. })).cloned().collect();
            if !sent.is_empty() {
                return sent;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        Vec::new()
    }

    #[test]
    fn a_write_open_of_a_writable_shared_file_gets_a_working_copy() {
        let (g, asked) = editing_drive("shared-edit-write");
        let s = &g.drive.state;
        s.shared_work.set(g.root.join("shared-work")).unwrap();
        s.listing(Path::new(""));
        s.listing(Path::new("Shared with me"));
        let rel = Path::new("Shared with me/w.txt");
        let ino = s.ino_of(rel);
        let fh = s.shared_open(ino, 0, rel, libc::O_WRONLY | libc::O_TRUNC).unwrap();
        let Some(Handle::Working(working)) = s.handle(fh) else { panic!("not a working copy's handle") };
        working.file.set_len(0).unwrap();
        (&working.file).write_all(b"new").unwrap();
        assert_eq!(std::fs::read(g.root.join("shared-work/abc")).unwrap(), b"new");
        let attr = s.open_attr(ino, fh).unwrap();
        assert_eq!((attr.size, attr.perm), (3, 0o644));
        release(s, fh);
        let closes = shared_closes(&g);
        assert_eq!(
            closes,
            [Notice::SharedClosed { token: Some("tok-1".into()), path: "Shared with me/w.txt".into(), refused: false }]
        );
        let asked = lock(&asked).clone();
        assert!(asked[0].starts_with("/vfs/shared/write") && asked[0].contains(r#""truncate":true"#), "{asked:?}");
        assert!(backing_is_empty(&g));
    }

    #[test]
    fn a_working_copy_cut_short_by_the_disk_says_so_when_closed_by_its_token() {
        let (room, _) = room_of(0);
        let (g, asked) = editing_drive_with_room("shared-edit-full", Some(room));
        let s = &g.drive.state;
        s.shared_work.set(g.root.join("shared-work")).unwrap();
        s.listing(Path::new(""));
        s.listing(Path::new("Shared with me"));
        let rel = Path::new("Shared with me/w.txt");
        let fh = s.shared_open(s.ino_of(rel), 0, rel, libc::O_WRONLY | libc::O_TRUNC).unwrap();
        assert_eq!(s.working_write(fh, 0, &[b'x'; 4096]), Err(Errno::ENOSPC));
        release(s, fh);
        let closes = shared_closes(&g);
        assert_eq!(
            closes,
            [Notice::SharedClosed { token: Some("tok-1".into()), path: "Shared with me/w.txt".into(), refused: true }]
        );
        assert!(lock(&asked).iter().all(|l| !l.starts_with("/vfs/shared/closed")), "sent by the queue, not by hand");
    }

    #[test]
    fn a_create_in_the_folder_gets_a_new_working_copy_and_a_mkdir_goes_to_the_daemon() {
        let (g, asked) = editing_drive("shared-edit-create");
        let s = &g.drive.state;
        s.shared_work.set(g.root.join("shared-work")).unwrap();
        s.listing(Path::new(""));
        let (fh, attr) = s.shared_create(Path::new("Shared with me/new.txt"), libc::O_WRONLY).unwrap();
        assert_eq!(attr.perm, 0o644);
        assert!(matches!(s.handle(fh), Some(Handle::Working(_))));
        s.shared_mkdir(Path::new("Shared with me/Q2")).unwrap();
        let asked = lock(&asked).clone();
        assert!(asked[0].starts_with("/vfs/shared/create") && asked[0].contains("new.txt"), "{asked:?}");
        assert!(asked[1].starts_with("/vfs/shared/mkdir") && asked[1].contains("Q2"), "{asked:?}");
        assert!(backing_is_empty(&g));
    }

    #[test]
    fn a_read_only_entry_still_refuses_with_erofs() {
        let (g, asked) = editing_drive("shared-edit-ro");
        let s = &g.drive.state;
        s.shared_work.set(g.root.join("shared-work")).unwrap();
        s.listing(Path::new(""));
        s.listing(Path::new("Shared with me"));
        let rel = Path::new("Shared with me/a.txt");
        assert_eq!(s.shared_open(s.ino_of(rel), 0, rel, libc::O_WRONLY).err(), Some(Errno::EROFS));
        assert!(lock(&asked).is_empty());
    }

    // #654: with editing, unlink and rmdir are the daemon's to decide (the sharer's trash, or EROFS), and its EBUSY and
    // ENOTEMPTY reach the app
    #[test]
    fn with_editing_a_shared_delete_goes_to_the_daemon_and_its_refusals_reach_the_app() {
        let (g, _asked) = editing_drive("shared-edit-delete");
        let s = &g.drive.state;
        s.shared_work.set(g.root.join("shared-work")).unwrap();
        s.listing(Path::new(""));
        s.listing(Path::new("Shared with me"));
        for removal in [Removal::Unlink, Removal::Rmdir] {
            assert_eq!(s.remove_here(Path::new("Shared with me/w.txt"), removal, 0), None, "{removal:?}");
        }
        for errno in [libc::EBUSY, libc::ENOTEMPTY, libc::EROFS, libc::EISDIR, libc::EACCES] {
            let err = DaemonError { errno, message: String::new(), stuck: false, status: None };
            assert_eq!(refusal("delete", err, s.delete_errnos(Path::new("Shared with me/w.txt"))).errno, Errno::from_i32(errno));
        }
    }

    #[test]
    fn without_shared_work_the_folder_stays_read_only() {
        let (g, asked) = editing_drive("shared-edit-off");
        let s = &g.drive.state;
        s.listing(Path::new(""));
        s.listing(Path::new("Shared with me"));
        let rel = Path::new("Shared with me/w.txt");
        assert_eq!(s.shared_open(s.ino_of(rel), 0, rel, libc::O_WRONLY).err(), Some(Errno::EROFS));
        assert_eq!(s.shared_create(Path::new("Shared with me/new.txt"), libc::O_WRONLY).err(), Some(Errno::EROFS));
        assert_eq!(s.shared_mkdir(Path::new("Shared with me/Q2")).err(), Some(Errno::EROFS));
        assert!(lock(&asked).is_empty());
    }

    fn read_write() -> OpenOptions {
        let mut options = OpenOptions::new();
        options.read(true).write(true);
        options
    }

    fn created() -> OpenOptions {
        let mut options = read_write();
        options.create_new(true);
        options
    }

    fn writing(path: &str, replacing: bool) -> Notice {
        Notice::Writing { path: path.into(), replacing }
    }

    fn closed(path: &str, refused: bool, replaced: bool) -> Notice {
        Notice::Closed { path: path.into(), refused, replaced }
    }

    fn sized(size: u64) -> AttrChange {
        AttrChange { mode: None, size: Some(size), atime: None, mtime: None }
    }

    fn nothing_held(s: &State) -> bool {
        lock(&s.sessions).is_empty() && lock(&s.writing_fhs).is_empty()
    }

    #[test]
    fn a_new_file_is_a_replacing_session_closed_on_its_last_release() {
        let g = writable("session-new", 100 * GB);
        let s = &g.drive.state;
        let (ino, fh, file) = open_as(&g, "new.txt", &created(), Some(true));
        assert_eq!(s.write_at(ino, &file, 0, b"hi"), Ok(()));
        release(s, fh);
        assert_eq!(g.sent(), [writing("new.txt", true), closed("new.txt", false, true)]);
        assert!(nothing_held(s));
    }

    #[test]
    fn an_open_without_trunc_is_not_replacing() {
        let g = writable("session-in-place", 100 * GB);
        let s = &g.drive.state;
        let (ino, fh, file) = open_as(&g, "a.txt", &read_write(), Some(false));
        assert_eq!(s.write_at(ino, &file, 5, b"!"), Ok(()));
        release(s, fh);
        assert_eq!(g.sent(), [writing("a.txt", false), closed("a.txt", false, false)]);
    }

    #[test]
    fn a_truncate_to_zero_turns_a_session_replacing() {
        let g = writable("session-truncated", 100 * GB);
        let s = &g.drive.state;
        let (ino, fh, file) = open_as(&g, "a.txt", &read_write(), Some(false));
        // Cut short of nothing, it is still the file, edited
        s.apply_setattr(INodeNo(ino), Some(&file), &sized(3)).unwrap();
        assert_eq!(g.sent(), [writing("a.txt", false)]);
        s.apply_setattr(INodeNo(ino), Some(&file), &sized(0)).unwrap();
        assert_eq!(g.sent(), [writing("a.txt", true)]);
        // Replacing already: cut again by its path (truncate(1)), or opened again with O_TRUNC, nothing new to say
        s.apply_setattr(INodeNo(ino), None, &sized(0)).unwrap();
        let (_, again, _) = open_as(&g, "a.txt", read_write().truncate(true), Some(true));
        release(s, again);
        release(s, fh);
        assert_eq!(g.sent(), [closed("a.txt", false, true)]);
        // An open with O_TRUNC joining a session turns it replacing, as a cut by its path does
        let (ino, edit, _) = open_as(&g, "a.txt", &read_write(), Some(false));
        let (_, copy, _) = open_as(&g, "a.txt", read_write().truncate(true), Some(true));
        release(s, copy);
        release(s, edit);
        let (_, by_path, _) = open_as(&g, "a.txt", &read_write(), Some(false));
        s.apply_setattr(INodeNo(ino), None, &sized(0)).unwrap();
        release(s, by_path);
        let replaced = [writing("a.txt", false), writing("a.txt", true), closed("a.txt", false, true)];
        assert_eq!(g.sent(), [replaced.clone(), replaced].concat());
    }

    #[test]
    fn closed_is_posted_after_the_last_writing_handle() {
        let g = writable("session-two-writers", 100 * GB);
        let s = &g.drive.state;
        let (_, first, _) = open_as(&g, "a.txt", &read_write(), Some(false));
        let (_, second, _) = open_as(&g, "a.txt", &read_write(), Some(false));
        let (_, reader, _) = open_as(&g, "a.txt", OpenOptions::new().read(true), None);
        release(s, first);
        release(s, reader); // a reader's close ends nothing
        assert_eq!(g.sent(), [writing("a.txt", false)], "one session, still open");
        release(s, second);
        assert_eq!(g.sent(), [closed("a.txt", false, false)]);
        // The next writer starts a session of its own
        let (_, third, _) = open_as(&g, "a.txt", &read_write(), Some(false));
        release(s, third);
        assert_eq!(g.sent(), [writing("a.txt", false), closed("a.txt", false, false)]);
        assert!(nothing_held(s));
    }

    #[test]
    fn a_read_only_open_sends_nothing() {
        let g = writable("session-reader", 100 * GB);
        let s = &g.drive.state;
        let (_, fh, _) = open_as(&g, "a.txt", OpenOptions::new().read(true), None);
        s.keepalive_tick();
        release(s, fh);
        assert_eq!(g.sent(), []);
        assert!(nothing_held(s));
    }

    #[test]
    fn a_refused_write_marks_the_close_refused() {
        // A room of 0: whatever grows a file is refused
        let g = writable("session-refused", 0);
        let s = &g.drive.state;
        let (ino, fh, file) = open_as(&g, "a.txt", &read_write(), Some(false));
        assert_eq!(s.write_at(ino, &file, 5, b" world"), Err(Errno::ENOSPC));
        assert_eq!(s.write_at(ino, &file, 0, b"H"), Ok(()), "an overwrite in place goes through");
        release(s, fh);
        assert_eq!(g.sent(), [writing("a.txt", false), closed("a.txt", true, false)]);
        // The next session starts afresh
        let (_, fh, _) = open_as(&g, "a.txt", &read_write(), Some(false));
        release(s, fh);
        assert_eq!(g.sent(), [writing("a.txt", false), closed("a.txt", false, false)]);

        // The disk itself full, with room to spare for the guard (/dev/full stands in for it): cut short all the same
        let g = writable("session-disk-full", 100 * GB);
        let s = &g.drive.state;
        if let Ok(full) = OpenOptions::new().write(true).open("/dev/full") {
            let (ino, full) = (s.ino_of(Path::new("a.txt")), Arc::new(full));
            let fh = s.add_open(ino, Handle::File(full.clone()), Some(true));
            assert_eq!(s.write_at(ino, &full, 0, b"x"), Err(Errno::ENOSPC));
            release(s, fh);
            assert_eq!(g.sent(), [writing("a.txt", true), closed("a.txt", true, true)]);
        }

        // Through a deferred open: refused once the file is downloaded
        let backing = std::env::temp_dir().join(format!("protondrive-vfs-fs-session-deferred-{}", std::process::id()));
        let backing = backing.join("backing");
        let g = scripted("session-deferred", Some(room_of(0).0), move |line, body| {
            if line.starts_with("POST /vfs/hydrate") {
                let _ = std::fs::write(backing.join(body["path"].as_str().unwrap_or("x")), b"downloaded");
            }
            (200, r#"{"ok":true}"#.into())
        });
        let s = &g.drive.state;
        let deferred = g.deferred("b.txt");
        let fh = s.add_open(deferred.ino, Handle::Deferred(deferred.clone()), Some(false));
        assert_eq!(s.write_deferred(fh, &deferred, 0, 10, b"!"), Err(Errno::ENOSPC));
        release(s, fh);
        assert_eq!(g.sent(), [writing("b.txt", false), closed("b.txt", true, false)]);
    }

    #[test]
    fn a_refused_growth_by_setattr_marks_the_close_refused() {
        let g = writable("session-refused-size", 0);
        let s = &g.drive.state;
        let refused = |grown: std::io::Result<Metadata>| grown.err().and_then(|e| e.raw_os_error());
        // Through the open file (ftruncate), or by its path (truncate(2))
        for through_file in [true, false] {
            let (ino, fh, file) = open_as(&g, "a.txt", &read_write(), Some(false));
            let file = through_file.then_some(&*file);
            assert_eq!(refused(s.apply_setattr(INodeNo(ino), file, &sized(10))), Some(libc::ENOSPC));
            assert!(s.apply_setattr(INodeNo(ino), file, &sized(4)).is_ok(), "a cut always goes through");
            release(s, fh);
            assert_eq!(g.sent(), [writing("a.txt", false), closed("a.txt", true, false)], "{through_file}");
        }
    }

    #[test]
    fn a_deferred_open_whose_download_is_refused_for_room_marks_the_close_refused() {
        // One rule for a refusal for room, the daemon's of the download too (#301): at a write through the open, or at
        // a size set through it (ftruncate). It holds nothing: the file isn't here
        let g = refusing_room("session-deferred-room");
        let s = &g.drive.state;
        let deferred = g.deferred("b.txt");
        let fh = s.add_open(deferred.ino, Handle::Deferred(deferred.clone()), Some(false));
        assert_eq!(s.write_deferred(fh, &deferred, 0, 0, b"x"), Err(Errno::ENOSPC));
        release(s, fh);
        assert_eq!(g.sent(), [writing("b.txt", false), closed("b.txt", true, false)]);
        let deferred = g.deferred("c.txt");
        let fh = s.add_open(deferred.ino, Handle::Deferred(deferred.clone()), Some(false));
        assert_eq!(s.settle_to_change(fh, &deferred, 0, Some(10)).err(), Some(Errno::ENOSPC));
        release(s, fh);
        assert_eq!(g.sent(), [writing("c.txt", false), closed("c.txt", true, false)]);
        assert!(!g.root.join("backing/b.txt").exists() && !g.root.join("backing/c.txt").exists());
    }

    #[test]
    fn a_file_deleted_while_open_sends_no_close() {
        let g = writable("session-deleted", 100 * GB);
        let s = &g.drive.state;
        let (_, deleted, _) = open_as(&g, "new.txt", &created(), Some(true));
        s.removed(Path::new("new.txt")); // as a delete through the drive leaves it
        // Replaced by a rename through the drive: its number goes stale too
        let (_, replaced, _) = open_as(&g, "a.txt", &read_write(), Some(true));
        s.moved(Path::new("b.txt"), Path::new("a.txt"));
        s.keepalive_tick(); // nothing for a file with no path
        release(s, deleted);
        release(s, replaced);
        assert_eq!(g.sent(), [writing("new.txt", true), writing("a.txt", true)]);
        assert!(nothing_held(s), "nothing kept for either");
    }

    #[test]
    fn a_renamed_open_file_closes_under_its_new_name() {
        let g = writable("session-renamed", 100 * GB);
        let s = &g.drive.state;
        let (_, fh, _) = open_as(&g, "a.txt", &read_write(), Some(false));
        s.moved(Path::new("a.txt"), Path::new("Docs/b.txt")); // as a rename through the drive leaves it
        release(s, fh);
        assert_eq!(g.sent(), [writing("a.txt", false), closed("Docs/b.txt", false, false)]);
    }

    // #323: a last close while the daemon answers a rename of the file, or of a folder it is in, names the path the
    // rename gives it; and the old one if the rename fails
    #[test]
    fn a_close_during_a_rename_names_where_the_rename_puts_the_file() {
        let g = writable("session-renaming", 100 * GB);
        let s = &g.drive.state;
        let (_, fh, _) = open_as(&g, "a.txt", &read_write(), Some(false));
        let renaming = s.start_rename(Path::new("a.txt"), Path::new("Docs/b.txt"));
        s.mark_refused(s.ino_of(Path::new("a.txt")));
        release(s, fh);
        assert_eq!(g.sent(), [writing("a.txt", false)], "held while the daemon answers");
        s.end_rename(renaming, Some((Path::new("a.txt"), Path::new("Docs/b.txt"))));
        assert_eq!(g.sent(), [closed("Docs/b.txt", true, false)]);
        assert!(nothing_held(s));
    }

    #[test]
    fn a_close_during_a_rename_of_its_folder_names_the_new_folder() {
        let g = writable("session-renaming-folder", 100 * GB);
        let s = &g.drive.state;
        std::fs::create_dir(g.root.join("backing").join("Docs")).unwrap();
        let (_, fh, _) = open_as(&g, "Docs/x.txt", &created(), Some(false));
        let renaming = s.start_rename(Path::new("Docs"), Path::new("Papers"));
        let other = s.start_rename(Path::new("Elsewhere"), Path::new("Other"));
        release(s, fh);
        s.end_rename(other, None);
        assert_eq!(g.sent(), [writing("Docs/x.txt", false)]);
        s.end_rename(renaming, Some((Path::new("Docs"), Path::new("Papers"))));
        assert_eq!(g.sent(), [closed("Papers/x.txt", false, false)]);
    }

    #[test]
    fn a_close_during_a_rename_that_fails_names_the_old_path() {
        let g = writable("session-rename-failed", 100 * GB);
        let s = &g.drive.state;
        let (_, fh, _) = open_as(&g, "a.txt", &read_write(), Some(false));
        let renaming = s.start_rename(Path::new("a.txt"), Path::new("b.txt"));
        release(s, fh);
        drop(renaming); // refused, or given up on
        assert_eq!(g.sent(), [writing("a.txt", false), closed("a.txt", false, false)]);
    }

    #[test]
    fn renames_under_way_at_once_give_the_close_the_path_they_leave_it_at() {
        let g = writable("session-renames-overlap", 100 * GB);
        let s = &g.drive.state;
        std::fs::create_dir(g.root.join("backing").join("Docs")).unwrap();
        let (_, fh, _) = open_as(&g, "Docs/a.txt", &created(), Some(false));
        let file = s.start_rename(Path::new("Docs/a.txt"), Path::new("Docs/b.txt"));
        let folder = s.start_rename(Path::new("Docs"), Path::new("Papers"));
        release(s, fh);
        s.end_rename(file, Some((Path::new("Docs/a.txt"), Path::new("Docs/b.txt"))));
        assert_eq!(g.sent(), [writing("Docs/a.txt", false)], "the folder's rename still covers it");
        s.end_rename(folder, Some((Path::new("Docs"), Path::new("Papers"))));
        assert_eq!(g.sent(), [closed("Papers/b.txt", false, false)]);
    }

    #[test]
    fn a_file_s_notices_keep_their_order_while_one_is_held() {
        let g = writable("session-renames-order", 100 * GB);
        let s = &g.drive.state;
        std::fs::create_dir(g.root.join("backing").join("Docs")).unwrap();
        let folder = s.start_rename(Path::new("Docs"), Path::new("Papers"));
        let (_, fh, _) = open_as(&g, "Docs/a.txt", &created(), Some(false)); // its start held
        // Moved out from under the rename's paths by something other than a rename ending (which sends what it
        // releases): the close isn't covered, but its start is still held
        lock(&s.inodes).rename(Path::new("Docs/a.txt"), Path::new("Other/b.txt"));
        release(s, fh);
        assert_eq!(g.sent(), []);
        drop(folder);
        assert_eq!(g.sent(), [writing("Other/b.txt", false), closed("Other/b.txt", false, false)]);
    }

    #[test]
    fn a_rename_ending_sends_what_it_held_before_anything_after() {
        let g = writable("session-renames-release", 100 * GB);
        let s = &g.drive.state;
        std::fs::create_dir(g.root.join("backing").join("Docs")).unwrap();
        let folder = s.start_rename(Path::new("Docs"), Path::new("Papers"));
        let (_, fh, _) = open_as(&g, "Docs/a.txt", &created(), Some(false));
        let file = s.start_rename(Path::new("Docs/a.txt"), Path::new("Other/b.txt"));
        s.end_rename(file, Some((Path::new("Docs/a.txt"), Path::new("Other/b.txt"))));
        release(s, fh);
        drop(folder);
        assert_eq!(g.sent(), [writing("Other/b.txt", false), closed("Other/b.txt", false, false)]);
    }

    #[test]
    fn a_close_of_what_a_rename_replaces_waits_and_then_says_nothing() {
        let g = writable("session-rename-over", 100 * GB);
        let s = &g.drive.state;
        std::fs::write(g.root.join("backing/b.txt"), b"new").unwrap();
        let (_, fh, _) = open_as(&g, "a.txt", &read_write(), Some(false));
        let ino = s.ino_of(Path::new("a.txt"));
        let _ = s.ino_of(Path::new("b.txt"));
        let renaming = s.start_rename(Path::new("b.txt"), Path::new("a.txt"));
        s.mark_refused(ino);
        release(s, fh);
        s.end_rename(renaming, Some((Path::new("b.txt"), Path::new("a.txt"))));
        assert_eq!(g.sent(), [writing("a.txt", false)], "no close for the file it replaced, on the one that replaced it");
    }

    #[test]
    fn what_a_rename_still_under_way_holds_goes_out_when_the_drive_ends() {
        let g = writable("session-rename-at-end", 100 * GB);
        let s = &g.drive.state;
        let (_, fh, _) = open_as(&g, "a.txt", &read_write(), Some(false));
        let renaming = s.start_rename(Path::new("a.txt"), Path::new("b.txt"));
        s.mark_refused(s.ino_of(Path::new("a.txt")));
        release(s, fh);
        (g.drive.held_releaser())();
        assert_eq!(g.sent(), [writing("a.txt", false), closed("a.txt", true, false)]);
        drop(renaming);
        assert_eq!(g.sent(), [], "sent once");
    }

    #[test]
    fn trash_info_and_volume_info_handles_send_nothing() {
        let g = writable("session-virtual", 100 * GB);
        let s = &g.drive.state;
        let info = s.trash_info_dir().join("a.trashinfo");
        let id = s.trash.create_info(OsStr::new("a.trashinfo"), true, false).unwrap();
        let info = s.add_open(s.ino_of(&info), Handle::TrashInfo(id), Some(true));
        let volume = s.add_open(s.ino_of(Path::new(VOLUME_INFO_NAME)), Handle::VolumeInfo, Some(false));
        s.keepalive_tick();
        release(s, info);
        release(s, volume);
        assert_eq!(g.sent(), []);
        assert!(nothing_held(s));
    }

    // #430: Docs and Sheets placeholders, served from memory and never changed
    const DOC_JSON: &str = "{\"url\":\"https://docs.proton.me/doc?type=doc&mode=open&volumeId=v&linkId=l\"}\n";

    /// A daemon whose root holds the placeholder Plan.protondoc, and that records every request line.
    fn with_placeholder(name: &str) -> (Gated, Arc<Mutex<Vec<String>>>) {
        let requests = Arc::new(Mutex::new(Vec::new()));
        let seen = requests.clone();
        let g = scripted(name, None, move |line, _| {
            seen.lock().unwrap().push(line.to_string());
            let reply = if line.starts_with("GET /vfs/children") {
                serde_json::json!({ "entries": [
                    { "name": "Plan.protondoc", "type": "file", "size": DOC_JSON.len(), "mtimeMs": 5000,
                      "placeholder": { "kind": "doc", "content": DOC_JSON } },
                    { "name": "real.txt", "type": "file", "size": 4, "mtimeMs": 0 },
                ] })
                .to_string()
            } else {
                r#"{"ok":true}"#.to_string()
            };
            (200, reply)
        });
        (g, requests)
    }

    #[test]
    fn the_daemons_eperm_for_a_placeholder_reaches_the_caller() {
        let g = scripted("placeholder-eperm", None, |line, _| {
            if line.starts_with("GET /vfs/children") {
                return (200, r#"{"entries":[{"name":"Plan.protondoc","type":"file","size":3,"mtimeMs":0}]}"#.into());
            }
            (400, r#"{"error":"A Proton document can't be changed","code":"EPERM"}"#.into())
        });
        let s = &g.drive.state;
        let rel = Path::new("Plan.protondoc");
        // The helper's listing lags the daemon: it doesn't know this is a document yet
        assert_eq!(s.hydrate(0, rel), Err(Errno::EPERM));
        assert_eq!(s.make_empty(rel), Err(Errno::EPERM));
        let err = s.daemon.delete("Plan.protondoc", Removal::Trash).unwrap_err();
        assert_eq!(refusal("trash", err, &[libc::ENOENT, libc::EACCES, libc::EPERM, libc::EIO]).errno, Errno::EPERM);
    }

    fn nothing_but_listings(requests: &Mutex<Vec<String>>) -> bool {
        requests.lock().unwrap().iter().all(|line| line.starts_with("GET /vfs/children"))
    }

    #[test]
    fn a_placeholder_is_a_read_only_regular_file_of_its_contents_length() {
        let (g, requests) = with_placeholder("placeholder-attr");
        let s = &g.drive.state;
        let rel = Path::new("Plan.protondoc");
        let node = s.resolve(rel).expect("listed");
        assert!(matches!(node, Node::Placeholder(..)));
        assert_eq!(node_file_type(&node), FileType::RegularFile);
        let attr = s.attr(s.ino_of(rel), &node);
        assert_eq!((attr.kind, attr.perm, attr.size), (FileType::RegularFile, 0o444, DOC_JSON.len() as u64));
        assert!(matches!(s.resolve(Path::new("real.txt")), Some(Node::Online(_))));
        assert!(nothing_but_listings(&requests));
    }

    #[test]
    fn a_read_only_open_of_a_placeholder_asks_the_daemon_for_nothing_and_sends_no_notice() {
        let (g, requests) = with_placeholder("placeholder-open");
        let s = &g.drive.state;
        let rel = Path::new("Plan.protondoc");
        let ino = s.ino_of(rel);
        s.resolve(rel); // the lookup before an open lists the folder
        let listed = requests.lock().unwrap().len();
        let fh = s.placeholder_open(ino, rel, libc::O_RDONLY, false).expect("a placeholder").expect("opens");
        let Some(Handle::Placeholder(content)) = s.handle(fh) else { panic!("not a placeholder handle") };
        assert_eq!(&*content, DOC_JSON.as_bytes());
        assert_eq!(slice_of(&content, 0, 4096), DOC_JSON.as_bytes());
        assert_eq!(slice_of(&content, 3, 5), &DOC_JSON.as_bytes()[3..8]);
        assert_eq!(slice_of(&content, 9999, 5), b"");
        release(s, fh);
        assert_eq!(g.sent(), []);
        assert!(nothing_held(s));
        assert_eq!(requests.lock().unwrap().len(), listed, "no request for the open");
        assert!(nothing_but_listings(&requests));
        // Without a listing in hand it asks nothing, and a fetching open lists the folder
        s.forget_listing(Path::new(""));
        let before = requests.lock().unwrap().len();
        assert!(s.placeholder_open(ino, rel, libc::O_RDONLY, false).is_none());
        assert_eq!(requests.lock().unwrap().len(), before);
        assert!(s.placeholder_open(ino, rel, libc::O_RDONLY, true).is_some());
        assert!(s.placeholder_open(s.ino_of(Path::new("real.txt")), Path::new("real.txt"), libc::O_RDONLY, false).is_none());
    }

    #[test]
    fn an_open_of_a_placeholder_that_could_change_it_is_refused_before_any_notice() {
        let (g, requests) = with_placeholder("placeholder-open-write");
        let s = &g.drive.state;
        let rel = Path::new("Plan.protondoc");
        let ino = s.ino_of(rel);
        s.resolve(rel); // the lookup before an open lists the folder
        for flags in [
            libc::O_WRONLY,
            libc::O_RDWR,
            libc::O_RDONLY | libc::O_TRUNC,
            libc::O_RDONLY | libc::O_APPEND,
            libc::O_WRONLY | libc::O_TRUNC,
        ] {
            assert_eq!(s.placeholder_open(ino, rel, flags, false).expect("a placeholder").err(), Some(Errno::EPERM), "{flags}");
        }
        assert_eq!(g.sent(), []);
        assert!(nothing_held(s));
        assert!(nothing_but_listings(&requests));
    }

    #[test]
    fn nothing_removes_renames_or_creates_over_a_placeholder() {
        let (g, requests) = with_placeholder("placeholder-change");
        let s = &g.drive.state;
        let rel = Path::new("Plan.protondoc");
        assert!(s.is_placeholder(rel));
        assert!(!s.is_placeholder(Path::new("real.txt")));
        assert!(!s.is_placeholder(Path::new("missing.protondoc")));
        assert_eq!(s.create_refusal(rel), Some(Errno::EPERM));
        assert_eq!(s.create_refusal(Path::new("real.txt")), None);
        assert_eq!(s.create_refusal(Path::new("new.txt")), None);
        for removal in [Removal::Unlink, Removal::Rmdir] {
            assert_eq!(s.remove_here(rel, removal, 1), Some(Err(Errno::EPERM)));
            assert_eq!(s.remove_here(Path::new("real.txt"), removal, 1), None, "an ordinary file goes to the daemon");
        }
        // A real file of that name wins, as everywhere else
        std::fs::write(g.root.join("backing/Plan.protondoc"), b"mine").unwrap();
        assert!(!s.is_placeholder(rel));
        assert!(nothing_but_listings(&requests));
    }

    // #437: the checks on unlink and rename never fetch a listing on a session thread
    #[test]
    fn unlink_and_rename_check_placeholders_from_the_cache_only() {
        let (g, requests) = with_placeholder("placeholder-cache-only");
        let s = &g.drive.state;
        let (rel, other) = (Path::new("Plan.protondoc"), Path::new("real.txt"));
        for removal in [Removal::Unlink, Removal::Rmdir] {
            assert_eq!(s.remove_here(rel, removal, 1), None, "uncached: left to the daemon, which refuses it");
            assert_eq!(s.remove_here(other, removal, 1), None);
        }
        assert_eq!(s.rename_refusal(rel, other), None);
        assert_eq!(s.rename_refusal(other, rel), None);
        assert!(requests.lock().unwrap().is_empty(), "no daemon call: {:?}", requests.lock().unwrap());
        // Once the folder is cached, the refusals are served from it, still without a call
        assert!(s.is_placeholder(rel));
        let calls = requests.lock().unwrap().len();
        assert_eq!(s.remove_here(rel, Removal::Unlink, 1), Some(Err(Errno::EPERM)));
        assert_eq!(s.rename_refusal(rel, other), Some(Errno::EPERM));
        assert_eq!(s.rename_refusal(other, rel), Some(Errno::EPERM));
        assert_eq!(s.rename_refusal(other, Path::new("x.txt")), None);
        assert_eq!(requests.lock().unwrap().len(), calls);
    }

    // Review: a keepalive is queued under the sessions' lock, so it never follows the session's close
    #[test]
    fn a_keepalive_after_the_last_close_sends_nothing() {
        let g = writable("session-keepalive-closed", 100 * GB);
        let s = &g.drive.state;
        let (ino, copy, _) = open_as(&g, "new.txt", &created(), Some(true));
        release(s, copy);
        s.keepalive_tick();
        assert_eq!(g.sent(), [writing("new.txt", true), closed("new.txt", false, true)]);
        // A writer since, in place: not replacing, so not kept alive either
        let (again, edit, _) = open_as(&g, "new.txt", &read_write(), Some(false));
        assert_eq!(again, ino);
        s.keepalive_tick();
        release(s, edit);
        s.keepalive_tick();
        assert_eq!(g.sent(), [writing("new.txt", false), closed("new.txt", false, false)]);
    }

    #[test]
    fn a_replacing_session_is_kept_alive_every_30_s() {
        assert_eq!(KEEPALIVE_EVERY, Duration::from_secs(30));
        let g = writable("session-keepalive", 100 * GB);
        let s = &g.drive.state;
        let (_, copy, _) = open_as(&g, "new.txt", &created(), Some(true));
        let (_, edit, _) = open_as(&g, "a.txt", &read_write(), Some(false));
        assert_eq!(g.sent(), [writing("new.txt", true), writing("a.txt", false)]);
        s.keepalive_tick();
        assert_eq!(g.sent(), [writing("new.txt", true)], "the replacing session only");
        // Wherever it is now
        s.moved(Path::new("new.txt"), Path::new("Docs/new.txt"));
        s.keepalive_tick();
        assert_eq!(g.sent(), [writing("Docs/new.txt", true)]);
        release(s, copy);
        s.keepalive_tick();
        release(s, edit);
        assert_eq!(g.sent(), [closed("Docs/new.txt", false, true), closed("a.txt", false, false)]);
    }

    // Review N3: an EXDEV is tried with the download whatever the helper's own listing says (here: nothing at all, as
    // when listings are backing off from a stuck daemon)
    #[test]
    fn any_exdev_rename_downloads_the_source_and_tries_once_more() {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let seen = calls.clone();
        let root = std::env::temp_dir().join(format!("protondrive-vfs-fs-exdev-{}", std::process::id()));
        let backing = root.join("backing");
        let g = scripted("exdev", None, move |line, body| {
            seen.lock().unwrap().push(line.split(' ').nth(1).unwrap_or("").to_string());
            if line.starts_with("GET /vfs/children") {
                return (200, r#"{"entries":[]}"#.into());
            }
            if line.starts_with("POST /vfs/hydrate") {
                let _ = std::fs::write(backing.join(body["path"].as_str().unwrap_or("x")), b"downloaded");
                return (200, r#"{"ok":true}"#.into());
            }
            // An online-only file can't replace another: EXDEV while it has no local copy
            if backing.join("a.txt").exists() {
                (200, r#"{"ok":true}"#.into())
            } else {
                (400, r#"{"error":"Not on this computer","code":"EXDEV"}"#.into())
            }
        });
        let (from, to) = (Path::new("a.txt"), Path::new("b.txt"));
        assert_eq!(g.drive.state.rename_through_daemon(from, "a.txt", to, "b.txt", false, 0), Ok(()));
        let calls: Vec<String> =
            calls.lock().unwrap().iter().filter(|c| !c.starts_with("/vfs/children")).cloned().collect();
        assert_eq!(calls, ["/vfs/rename", "/vfs/hydrate", "/vfs/rename"]);
    }

    #[test]
    fn setattr_times_become_timespecs() {
        assert_eq!(time_spec(None).tv_nsec, libc::UTIME_OMIT);
        assert_eq!(time_spec(Some(TimeOrNow::Now)).tv_nsec, libc::UTIME_NOW);
        let after = time_spec(Some(TimeOrNow::SpecificTime(UNIX_EPOCH + Duration::from_millis(1500))));
        assert_eq!((after.tv_sec, after.tv_nsec), (1, 500_000_000));
        let before = time_spec(Some(TimeOrNow::SpecificTime(UNIX_EPOCH - Duration::from_millis(1200))));
        assert_eq!((before.tv_sec, before.tv_nsec), (-2, 800_000_000));
    }

    #[test]
    fn seen_dirs_tracks_entries_and_evicts_least_recently_used() {
        let mut seen = SeenDirs::default();
        let mut a = HashMap::new();
        a.insert(OsString::from("one.txt"), Kind::File);
        seen.record(Path::new("A"), a);

        let mut b = HashMap::new();
        b.insert(OsString::from("sub"), Kind::Folder);
        seen.record(Path::new("B"), b);

        // Local mutations keep tracked folders in sync with FUSE operations
        seen.note_added(Path::new("A"), OsStr::new("two.txt"), Kind::File);
        assert_eq!(
            seen.get(Path::new("A")),
            Some(HashMap::from([
                (OsString::from("one.txt"), Kind::File),
                (OsString::from("two.txt"), Kind::File),
            ]))
        );

        seen.record(Path::new("C"), HashMap::new());
        seen.note_moved(Path::new("A/one.txt"), Path::new("C/renamed.txt"), Some(Kind::File));
        assert_eq!(seen.get(Path::new("A")), Some(HashMap::from([(OsString::from("two.txt"), Kind::File)])));
        assert_eq!(seen.get(Path::new("C")), Some(HashMap::from([(OsString::from("renamed.txt"), Kind::File)])));

        // Moving a tracked folder remaps its tracked entry rather than losing it
        seen.record(Path::new("B/sub"), HashMap::from([(OsString::from("k"), Kind::File)]));
        seen.note_moved(Path::new("B/sub"), Path::new("C/sub"), Some(Kind::Folder));
        assert_eq!(seen.get(Path::new("B/sub")), None);
        assert_eq!(seen.get(Path::new("C/sub")), Some(HashMap::from([(OsString::from("k"), Kind::File)])));

        seen.note_removed(Path::new("A/two.txt"));
        assert_eq!(seen.get(Path::new("A")), Some(HashMap::new()));

        // Removing a folder also drops its own tracked subtree
        seen.note_added(Path::new("C"), OsStr::new("Child"), Kind::Folder);
        seen.record(Path::new("C/Child"), HashMap::from([(OsString::from("x"), Kind::File)]));
        seen.note_removed(Path::new("C/Child"));
        assert_eq!(seen.get(Path::new("C/Child")), None);

        // Re-recording A refreshes its recency so B is evicted first when the cap is exceeded
        seen.record(Path::new("A"), HashMap::new());
        for i in 0..SEEN_DIRS_MAX {
            seen.record(&PathBuf::from(format!("dir-{i}")), HashMap::new());
        }
        assert_eq!(seen.get(Path::new("B")), None, "oldest directory is evicted");
        assert_eq!(seen.tracked().len(), SEEN_DIRS_MAX);
    }

    // #629: the read-only Shared with me folder. A daemon whose top has it, marked shared, beside My files' Docs; in
    // it a folder and a file; and a hydrate answered with `hydrated` (the reply's JSON)
    fn shared_drive(name: &str, hydrated: impl Fn() -> String + Send + Sync + 'static) -> Gated {
        let g = scripted(name, None, move |line, _| {
            let entries = if line.starts_with("GET /vfs/children?path= ") {
                r#"[{"name":"Shared with me","type":"folder","size":0,"mtimeMs":5,"shared":true},
                    {"name":"Docs","type":"folder","size":0,"mtimeMs":5}]"#
            } else if line.starts_with("GET /vfs/children?path=Shared%20with%20me ") {
                r#"[{"name":"Team","type":"folder","size":0,"mtimeMs":5,"shared":true},
                    {"name":"a.txt","type":"file","size":12,"mtimeMs":5,"shared":true},
                    {"name":"Notes.protondoc","type":"file","size":2,"mtimeMs":5,"shared":true,
                     "placeholder":{"kind":"doc","content":"{}"}},
                    {"name":"w.txt","type":"file","size":3,"mtimeMs":5,"shared":true,"writable":true}]"#
            } else if line.starts_with("GET /vfs/children") {
                "[]"
            } else if line.starts_with("POST /vfs/hydrate") {
                return (200, hydrated());
            } else {
                return (200, r#"{"ok":true}"#.into());
            };
            (200, format!(r#"{{"entries":{entries}}}"#))
        });
        let cache = g.root.join("shared-cache");
        std::fs::create_dir_all(&cache).unwrap();
        std::fs::write(cache.join("abc-def"), b"shared bytes").unwrap();
        g
    }

    fn backing_is_empty(g: &Gated) -> bool {
        std::fs::read_dir(g.root.join("backing")).unwrap().next().is_none()
    }

    #[test]
    fn the_shared_folder_is_the_top_entry_marked_shared_and_not_a_backing_one() {
        let g = shared_drive("shared-root", || r#"{"ok":true}"#.into());
        let s = &g.drive.state;
        s.listing(Path::new(""));
        assert!(s.is_shared_path(Path::new("Shared with me")));
        assert!(s.is_shared_path(Path::new("Shared with me/Team/a.txt")));
        assert!(!s.is_shared_path(Path::new("Docs")));
        assert!(!s.is_shared_path(Path::new("Shared with me (1)")));
        assert!(!s.is_shared_path(Path::new("")));

        // A backing folder of that name wins, as any backing item does: it is My files', and nothing there is refused
        std::fs::create_dir(g.root.join("backing/Shared with me")).unwrap();
        s.forget_listing(Path::new(""));
        s.listing(Path::new(""));
        assert!(!s.is_shared_path(Path::new("Shared with me/x.txt")));
        assert_eq!(s.shared_refusal(Path::new("Shared with me/x.txt")), None);
        assert!(matches!(s.resolve(Path::new("Shared with me")), Some(Node::Local(_))));
    }

    #[test]
    fn a_shared_doc_or_folder_is_erofs_to_delete_and_links_there_too() {
        let g = shared_drive("shared-erofs-delete", || r#"{"ok":true}"#.into());
        let s = &g.drive.state;
        s.listing(Path::new(""));
        s.listing(Path::new("Shared with me"));
        // A Doc elsewhere is EPERM to delete (#430), but in the read-only folder EROFS, as everything there (#633)
        let doc = Path::new("Shared with me/Notes.protondoc");
        assert_eq!(s.remove_here(doc, Removal::Unlink, 0), Some(Err(Errno::EROFS)));
        assert_eq!(s.remove_here(Path::new("Shared with me/Team"), Removal::Rmdir, 0), Some(Err(Errno::EROFS)));
        assert_eq!(s.remove_here(Path::new("Shared with me/a.txt"), Removal::Unlink, 0), Some(Err(Errno::EROFS)));
        // Links: EROFS in the folder, from it or into it, EPERM elsewhere in the drive as always
        let shared = Path::new("Shared with me/a.txt");
        assert_eq!(s.link_refusal(None, Path::new("Shared with me/l")), Errno::EROFS);
        assert_eq!(s.link_refusal(Some(shared), Path::new("Docs/l")), Errno::EROFS);
        assert_eq!(s.link_refusal(Some(Path::new("Docs/x")), Path::new("Docs/l")), Errno::EPERM);
        assert_eq!(s.link_refusal(None, Path::new("Docs/l")), Errno::EPERM);
    }

    #[test]
    fn the_daemons_erofs_reaches_the_caller_when_the_helper_doesnt_know_the_folder_yet() {
        let g = scripted("daemon-erofs", None, |line, _| {
            if line.starts_with("GET /vfs/children") {
                return (200, r#"{"entries":[{"name":"x.txt","type":"file","size":3,"mtimeMs":0}]}"#.into());
            }
            (400, r#"{"error":"Shared with me is read-only","code":"EROFS"}"#.into())
        });
        let s = &g.drive.state;
        let rel = Path::new("x.txt");
        assert_eq!(s.make_empty(rel), Err(Errno::EROFS));
        assert_eq!(s.rename_through_daemon(rel, "x.txt", Path::new("y.txt"), "y.txt", false, 0), Err(Errno::EROFS));
        for (removal, allowed) in [(Removal::Unlink, UNLINK_ERRNOS), (Removal::Rmdir, RMDIR_ERRNOS), (Removal::Trash, TRASH_ERRNOS)] {
            let err = s.daemon.delete("x.txt", removal).unwrap_err();
            assert_eq!(refusal("delete", err, allowed).errno, Errno::EROFS);
        }
    }

    #[test]
    fn a_writable_shared_file_is_0o644_and_a_read_only_one_0o444() {
        let g = shared_drive("shared-writable", || r#"{"ok":true}"#.into());
        let s = &g.drive.state;
        s.listing(Path::new(""));
        s.listing(Path::new("Shared with me"));
        let perm = |rel: &str| s.attr(1, &s.resolve(Path::new(rel)).unwrap()).perm;
        assert_eq!(perm("Shared with me/w.txt"), 0o644);
        assert_eq!(perm("Shared with me/a.txt"), 0o444);
    }

    #[test]
    fn every_change_in_the_shared_folder_is_erofs() {
        let g = shared_drive("shared-erofs", || r#"{"ok":true}"#.into());
        let s = &g.drive.state;
        s.listing(Path::new(""));
        // What create, mkdir, unlink, rmdir, setattr and rename (either end) ask first
        for rel in ["Shared with me", "Shared with me/Team", "Shared with me/a.txt", "Shared with me/new.txt"] {
            assert_eq!(s.shared_refusal(Path::new(rel)), Some(Errno::EROFS), "{rel}");
        }
        assert_eq!(s.shared_refusal(Path::new("Docs/new.txt")), None);
        // Opening for writing, truncating or appending
        let ino = s.ino_of(Path::new("Shared with me/a.txt"));
        for flags in [libc::O_WRONLY, libc::O_RDWR, libc::O_RDONLY | libc::O_TRUNC, libc::O_RDONLY | libc::O_APPEND] {
            assert_eq!(s.shared_open(ino, 0, Path::new("Shared with me/a.txt"), flags).err(), Some(Errno::EROFS));
        }
        assert!(backing_is_empty(&g));
    }

    #[test]
    fn a_shared_entry_never_becomes_a_backing_folder_even_with_the_folder_unknown() {
        let g = shared_drive("shared-unknown", || r#"{"ok":true}"#.into());
        let s = &g.drive.state;
        // As if the helper had lost the folder's name (the daemon down a moment): the entries still say shared
        assert_eq!(s.backing_folder(Path::new("Shared with me/Team")), Err(Errno::EROFS));
        assert!(backing_is_empty(&g));
    }

    #[test]
    fn shared_entries_are_read_only() {
        let g = shared_drive("shared-modes", || r#"{"ok":true}"#.into());
        let s = &g.drive.state;
        s.listing(Path::new(""));
        let perm = |rel: &str| s.attr(1, &s.resolve(Path::new(rel)).unwrap()).perm;
        // Folders keep their write bits: the kernel checks them (default_permissions) before the helper refuses with
        // EROFS, and the unlinker's announcements of a new or gone share must get past that check
        assert_eq!(perm("Shared with me"), 0o755);
        assert_eq!(perm("Shared with me/Team"), 0o755);
        assert_eq!(perm("Shared with me/a.txt"), 0o444);
        assert_eq!(perm("Docs"), 0o755);
    }

    #[test]
    fn a_shared_open_reads_the_cache_file_the_daemon_names() {
        let cached = Arc::new(Mutex::new(String::new()));
        let answer = cached.clone();
        let g = shared_drive("shared-open", move || format!(r#"{{"ok":true,"path":{:?}}}"#, lock(&answer)));
        *lock(&cached) = g.root.join("shared-cache/abc-def").to_string_lossy().into_owned();
        let s = &g.drive.state;
        s.shared_cache.set(g.root.join("shared-cache")).unwrap();
        s.listing(Path::new(""));
        let rel = Path::new("Shared with me/a.txt");
        let fh = s.shared_open(s.ino_of(rel), 0, rel, libc::O_RDONLY).unwrap();
        let Some(Handle::Cached(file)) = s.handle(fh) else { panic!("not a cached file's handle") };
        let mut read = String::new();
        (&*file).read_to_string(&mut read).unwrap();
        assert_eq!(read, "shared bytes");
        // No write session: nothing is noted as written, and the backing store is untouched
        release(s, fh);
        assert!(lock(&s.sessions).is_empty());
        assert!(backing_is_empty(&g));
    }

    #[test]
    fn an_open_shared_file_answers_for_itself_once_its_path_is_gone() {
        let cached = Arc::new(Mutex::new(String::new()));
        let answer = cached.clone();
        let g = shared_drive("shared-open-gone", move || format!(r#"{{"ok":true,"path":{:?}}}"#, lock(&answer)));
        *lock(&cached) = g.root.join("shared-cache/abc-def").to_string_lossy().into_owned();
        let s = &g.drive.state;
        s.shared_cache.set(g.root.join("shared-cache")).unwrap();
        s.listing(Path::new(""));
        let rel = Path::new("Shared with me/a.txt");
        let ino = s.ino_of(rel);
        let fh = s.shared_open(ino, 0, rel, libc::O_RDONLY).unwrap();
        // The folder hidden in Settings (#638), or signed out: its paths go, while an app still reads the file
        lock(&s.inodes).remove(Path::new("Shared with me"));
        let attr = s.open_attr(ino, fh).expect("an open file's attributes");
        assert_eq!((attr.size, attr.perm), (12, 0o444));
        release(s, fh);
    }

    #[test]
    fn a_path_outside_the_shared_cache_is_refused_eio() {
        let reply = Arc::new(Mutex::new(String::new()));
        let answer = reply.clone();
        let g = shared_drive("shared-outside", move || lock(&answer).clone());
        let s = &g.drive.state;
        let cache = g.root.join("shared-cache");
        std::os::unix::fs::symlink("/etc/passwd", cache.join("link")).unwrap();
        s.listing(Path::new(""));
        let rel = Path::new("Shared with me/a.txt");
        let ino = s.ino_of(rel);
        // Without --shared-cache, nothing shared opens
        *lock(&reply) = format!(r#"{{"ok":true,"path":{:?}}}"#, cache.join("abc-def"));
        assert_eq!(s.shared_open(ino, 0, rel, libc::O_RDONLY).err(), Some(Errno::EIO));
        s.shared_cache.set(cache.clone()).unwrap();
        for answered in [
            r#"{"ok":true,"path":"/etc/passwd"}"#.to_string(),
            format!(r#"{{"ok":true,"path":{:?}}}"#, cache.join("link")),
            format!(r#"{{"ok":true,"path":{:?}}}"#, cache.join("../shared-cache/../backing")),
            r#"{"ok":true}"#.to_string(),
        ] {
            *lock(&reply) = answered.clone();
            assert_eq!(s.shared_open(ino, 0, rel, libc::O_RDONLY).err(), Some(Errno::EIO), "{answered}");
        }
        assert!(backing_is_empty(&g));
    }

    #[test]
    fn an_open_shared_file_shows_the_items_time_and_the_downloaded_size_read_only() {
        let g = shared_drive("shared-attr", || r#"{"ok":true}"#.into());
        let s = &g.drive.state;
        s.listing(Path::new(""));
        s.listing(Path::new("Shared with me")); // as the lookup before the open did
        // The cache file's time is its last open (the daemon's sweep counts from it), never the item's
        let meta = std::fs::metadata(g.root.join("shared-cache/abc-def")).unwrap();
        let attr = s.cached_attr(7, Some(Path::new("Shared with me/a.txt")), &meta);
        assert_eq!((attr.size, attr.perm, attr.mtime), (12, 0o444, UNIX_EPOCH + Duration::from_millis(5)));
        assert_eq!(attr.kind, FileType::RegularFile);
    }

    #[test]
    fn a_shared_listing_not_at_hand_is_fetched_off_the_kernels_threads() {
        let g = shared_drive("shared-off-thread", || r#"{"ok":true}"#.into());
        let s = &g.drive.state;
        assert!(!s.listing_would_wait(Path::new("")), "the top is My files' and the daemon's, never Proton's");
        s.listing(Path::new(""));
        assert!(s.listing_would_wait(Path::new("Shared with me")));
        assert!(!s.listing_would_wait(Path::new("Docs")));
        s.listing(Path::new("Shared with me"));
        assert!(!s.listing_would_wait(Path::new("Shared with me")));
    }

    #[test]
    fn a_shared_listing_the_daemon_failed_is_not_kept() {
        let g = scripted("shared-failed", None, |line, _| {
            if line.starts_with("GET /vfs/children?path= ") {
                (200, r#"{"entries":[{"name":"Shared with me","type":"folder","size":0,"mtimeMs":5,"shared":true}]}"#.into())
            } else {
                (500, r#"{"error":"Proton is slow","code":"EIO"}"#.into())
            }
        });
        let s = &g.drive.state;
        s.listing(Path::new(""));
        assert!(s.listing(Path::new("Shared with me")).entries.is_empty());
        // Asked again at the next lookup, not shown empty for a second
        assert!(s.cached_listing(Path::new("Shared with me")).is_none());
    }

    #[test]
    fn shared_listings_wait_up_to_20_s() {
        let g = shared_drive("shared-wait", || r#"{"ok":true}"#.into());
        let s = &g.drive.state;
        s.listing(Path::new(""));
        assert_eq!(s.listing_timeout(Path::new("Shared with me/Team")), crate::daemon::SHARED_CHILDREN_TIMEOUT);
        assert_eq!(s.listing_timeout(Path::new("Shared with me")), crate::daemon::SHARED_CHILDREN_TIMEOUT);
        assert_eq!(s.listing_timeout(Path::new("Docs")), crate::daemon::CHILDREN_TIMEOUT);
        assert_eq!(s.listing_timeout(Path::new("")), crate::daemon::CHILDREN_TIMEOUT);
    }
}
