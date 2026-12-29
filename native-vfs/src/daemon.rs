// The daemon's drive routes, over HTTP/1.1 on its user-only control socket (the same client shape as the GUI's
// control_request): GET /vfs/children for listings, POST /vfs/hydrate to download a file an app opened, POST
// /vfs/truncate to make an online-only file an empty local one, and POST /vfs/rename and /vfs/delete for renames and
// deletes through the drive, which the daemon carries out whole. POST /vfs/writing and /vfs/closed tell it of files
// open for writing through the drive (see notices.rs).

use std::io::{Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, UNIX_EPOCH};

use serde::Deserialize;

use crate::listing::{Entry, Kind};

/// A listing answers fast; a lookup waits no longer than this when the daemon is stuck.
pub const CHILDREN_TIMEOUT: Duration = Duration::from_secs(3);
/// A listing in the Shared with me folder is fetched live from Proton the first time (#629): it may take this long.
pub const SHARED_CHILDREN_TIMEOUT: Duration = Duration::from_secs(20);
/// The account's storage is a small read the daemon answers from what it knows (#181).
pub const SPACE_TIMEOUT: Duration = Duration::from_secs(5);
/// A download for an open completes or fails within 30 minutes.
pub const HYDRATE_TIMEOUT: Duration = Duration::from_secs(30 * 60);
/// A rename, delete or truncate waits its turn in the daemon's queue and changes only this computer (no network, except
/// an rmdir of a folder Proton Drive has, which also waits for a listing of that folder in Proton Drive — at most two
/// if it changes meanwhile, #435). 60 s stays the cap so a slow listing can't hang a FUSE call for minutes while still
/// giving a normal listing ample room. Each goes with a deadline (deadlineMs) a little short of this limit, and the
/// daemon refuses one whose turn comes later (including after an rmdir's listing), so a change the app was told failed
/// (EIO) never happens afterwards.
pub const CHANGE_TIMEOUT: Duration = Duration::from_secs(60);
/// What the deadline leaves of CHANGE_TIMEOUT for a change whose turn starts just before it, so it is done (and
/// answered) before the helper gives up.
const DEADLINE_MARGIN: Duration = Duration::from_secs(5);
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
/// A daemon whose connection backlog stays full this long isn't serving.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// How often a waiting request asks whether to give up (a hydrate: whether its opener did).
const INTERRUPT_CHECK: Duration = Duration::from_millis(500);
/// A notice of the drive's writes (see notices.rs) is a small post the daemon answers at once: one it hasn't answered
/// in this long counts as failed.
pub const NOTICE_TIMEOUT: Duration = Duration::from_secs(5);
/// After a listing finds the daemon stuck, listings go without it this long.
const LISTING_BACKOFF: Duration = Duration::from_secs(5);
/// Listing problems go to stderr at most this often.
const LOG_EVERY: Duration = Duration::from_secs(60);

/// The Proton account's storage, in bytes: what the drive reports as its size (#181).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Space {
    pub used: u64,
    pub max: u64,
}

/// What a delete through the drive is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Removal {
    /// A plain unlink: a file or link. Of a folder it is refused with EISDIR (#432)
    Unlink,
    /// Only a folder that holds nothing, here or in the cloud
    Rmdir,
    /// A Move to Trash: what exists only on this computer goes to the desktop Trash rather than away
    Trash,
}

/// What a route failed with: the errno to give the kernel, and why.
#[derive(Debug, PartialEq, Eq)]
pub struct DaemonError {
    pub errno: i32,
    pub message: String,
    /// The daemon is there but didn't take or answer the request in time, as opposed to gone or refusing
    pub stuck: bool,
    /// The HTTP status the daemon answered with; None when it didn't answer (gone, stuck, or no readable reply)
    pub status: Option<u16>,
}

impl DaemonError {
    fn eio(message: impl Into<String>) -> Self {
        DaemonError { errno: libc::EIO, message: message.into(), stuck: false, status: None }
    }

    fn stuck(message: impl Into<String>) -> Self {
        DaemonError { errno: libc::EIO, message: message.into(), stuck: true, status: None }
    }
}

/// What came of asking the daemon what the cloud has in a folder.
#[derive(Debug, PartialEq, Eq)]
pub enum Listed {
    Entries(Vec<Entry>),
    /// It answered that it can't say (signed out, not a folder, …)
    Refused,
    /// It gave no answer: too busy, stuck or gone. That says nothing of what is in the folder (#803)
    Silent,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

pub struct DaemonClient {
    socket: PathBuf,
    children_timeout: Duration,
    shared_children_timeout: Duration,
    listing_backoff_until: Mutex<Option<Instant>>,
    last_logged: Mutex<Option<Instant>>,
}

impl DaemonClient {
    pub fn new(socket: PathBuf) -> Self {
        DaemonClient {
            socket,
            children_timeout: CHILDREN_TIMEOUT,
            shared_children_timeout: SHARED_CHILDREN_TIMEOUT,
            listing_backoff_until: Mutex::new(None),
            last_logged: Mutex::new(None),
        }
    }

    /// The control socket path, for background streams on the same socket (see events.rs).
    pub fn socket_path(&self) -> &Path {
        &self.socket
    }

    /// A client of its own on the same socket, with none of this one's listing backoff: for a thread that posts
    /// alongside the drive's requests (see notices.rs).
    pub fn on_same_socket(&self) -> DaemonClient {
        DaemonClient::new(self.socket.clone())
    }

    #[cfg(test)]
    pub fn with_children_timeout(mut self, timeout: Duration) -> Self {
        self.children_timeout = timeout;
        self.shared_children_timeout = timeout;
        self
    }

    #[cfg(test)]
    fn children(&self, rel: &str) -> Result<Vec<Entry>, DaemonError> {
        self.children_within(rel, self.children_timeout)
    }

    /// The cloud's entries of a folder (relPath inside My files, '' for the top), downloaded ones included, waiting at
    /// most `timeout` (see listing_timeout).
    pub fn children_within(&self, rel: &str, timeout: Duration) -> Result<Vec<Entry>, DaemonError> {
        let target = format!("/vfs/children?path={}", encode_query_value(rel));
        parse_children(self.request("GET", &target, None, timeout, &|| false)?)
    }

    /// How long a listing waits: longer in the Shared with me folder, which the daemon may have to ask Proton for.
    pub fn listing_timeout(&self, shared: bool) -> Duration {
        if shared {
            self.shared_children_timeout
        } else {
            self.children_timeout
        }
    }

    #[cfg(test)]
    fn children_or_empty(&self, rel: &str) -> Vec<Entry> {
        self.children_or_none(rel, false).unwrap_or_default()
    }

    #[cfg(test)]
    fn children_or_none(&self, rel: &str, shared: bool) -> Option<Vec<Entry>> {
        match self.listed(rel, shared) {
            Listed::Entries(entries) => Some(entries),
            Listed::Refused | Listed::Silent => None,
        }
    }

    /// The cloud's entries, or why there are none: the backing store's entries still show. Once the daemon is found
    /// stuck, listings skip it for a few seconds, so a hung daemon doesn't cost every lookup the whole timeout (a daemon
    /// that is gone fails at once, and is asked again next time). A listing in the Shared with me folder (`shared`)
    /// waits longer, and its slowness may be Proton's: it never makes the others skip the daemon.
    pub fn listed(&self, rel: &str, shared: bool) -> Listed {
        if lock(&self.listing_backoff_until).is_some_and(|until| Instant::now() < until) {
            return Listed::Silent;
        }
        match self.children_within(rel, self.listing_timeout(shared)) {
            Ok(entries) => Listed::Entries(entries),
            Err(err) => {
                if err.stuck && !shared {
                    *lock(&self.listing_backoff_until) = Some(Instant::now() + LISTING_BACKOFF);
                }
                let mut last = lock(&self.last_logged);
                if last.is_none_or(|at| at.elapsed() >= LOG_EVERY) {
                    *last = Some(Instant::now());
                    log!("protondrive-vfs: can't list {rel:?} from the daemon, showing what is known here: {}", err.message);
                }
                if err.status.is_some() { Listed::Refused } else { Listed::Silent }
            }
        }
    }

    /// Waits for the daemon to download the file into the backing store, giving up with EINTR as soon as
    /// `interrupted` says so (it is asked every half second). `opener` is the name (comm) of the app that opened it:
    /// the daemon refuses an app the user blocked, and tells the user when one app downloads many files. A file of the
    /// Shared with me folder goes to a cache of its own instead, and the answer names it (#629).
    pub fn hydrate(
        &self,
        rel: &str,
        opener: Option<&str>,
        interrupted: &dyn Fn() -> bool,
    ) -> Result<Option<PathBuf>, DaemonError> {
        let mut body = serde_json::json!({ "path": rel });
        if let Some(opener) = opener {
            body["opener"] = serde_json::Value::from(opener);
        }
        let answer = self.request("POST", "/vfs/hydrate", Some(&body), HYDRATE_TIMEOUT, interrupted)?;
        Ok(answer.get("path").and_then(|p| p.as_str()).map(PathBuf::from))
    }

    /// Opens a large online-only file to read it in parts (#516): its stream, size and version, or None for one to hydrate (and
    /// from a daemon that has no streams).
    pub fn stream_open(
        &self,
        rel: &str,
        opener: Option<&str>,
        interrupted: &dyn Fn() -> bool,
    ) -> Result<Option<(String, u64, String)>, DaemonError> {
        let mut body = serde_json::json!({ "path": rel });
        if let Some(opener) = opener {
            body["opener"] = serde_json::Value::from(opener);
        }
        let answer = match self.request("POST", "/vfs/stream", Some(&body), HYDRATE_TIMEOUT, interrupted) {
            Err(err) if err.status == Some(404) => return Ok(None),
            answer => answer?,
        };
        let text = |key: &str| answer.get(key).and_then(|s| s.as_str()).map(String::from);
        // One from before versions were named (#752) says none: all its streams of one size pass for one version
        let (size, version) = (answer.get("size").and_then(|s| s.as_u64()), text("version").unwrap_or_default());
        Ok(text("stream").zip(size).map(|(stream, size)| (stream, size, version)))
    }

    /// The part of a stream that holds the offset, fetched from Proton Drive unless the daemon has it (#516): a file in
    /// its cache, and where in the whole file it starts.
    pub fn stream_read(&self, stream: &str, offset: u64, interrupted: &dyn Fn() -> bool) -> Result<(PathBuf, u64), DaemonError> {
        let body = serde_json::json!({ "stream": stream, "offset": offset });
        let answer = self.request("POST", "/vfs/stream/read", Some(&body), HYDRATE_TIMEOUT, interrupted)?;
        let path = answer.get("path").and_then(|p| p.as_str()).map(PathBuf::from);
        path.zip(answer.get("start").and_then(|s| s.as_u64())).ok_or_else(|| DaemonError::eio("the daemon named no part"))
    }

    /// The working copy an app writes an item shared with Editor access through (#635): made by the daemon (from the
    /// version the app opened, downloaded unless `truncate`), which answers its path.
    /// It answers the token the close names this open by, too, whatever its path becomes.
    pub fn shared_write(&self, rel: &str, truncate: bool) -> Result<WorkingCopy, DaemonError> {
        let body = serde_json::json!({ "path": rel, "truncate": truncate });
        let answer = self.request("POST", "/vfs/shared/write", Some(&body), HYDRATE_TIMEOUT, &|| false)?;
        Ok(WorkingCopy::of(&answer))
    }

    /// A new file's working copy in a shared folder the owner may change (#635).
    pub fn shared_create(&self, rel: &str) -> Result<WorkingCopy, DaemonError> {
        let body = serde_json::json!({ "path": rel });
        let answer = self.request("POST", "/vfs/shared/create", Some(&body), CHANGE_TIMEOUT, &|| false)?;
        Ok(WorkingCopy::of(&answer))
    }

    /// A new folder in a shared folder the owner may change, made in Proton (#635).
    pub fn shared_mkdir(&self, rel: &str) -> Result<(), DaemonError> {
        let body = serde_json::json!({ "path": rel });
        self.request("POST", "/vfs/shared/mkdir", Some(&body), CHANGE_TIMEOUT, &|| false).map(|_| ())
    }

    /// Renames or moves an item of the drive: the daemon does all of it (the local copy, its records, the listing, and
    /// the cloud's later on). With `no_replace`, anything at `to` refuses it with EEXIST.
    pub fn rename(&self, from: &str, to: &str, no_replace: bool) -> Result<(), DaemonError> {
        let mut body = serde_json::json!({ "from": from, "to": to });
        if no_replace {
            body["noReplace"] = serde_json::Value::Bool(true);
        }
        self.change("/vfs/rename", body)
    }

    /// A change of the drive, with the deadline after which the daemon must not make it any more.
    fn change(&self, route: &str, mut body: serde_json::Value) -> Result<(), DaemonError> {
        let deadline = std::time::SystemTime::now() + (CHANGE_TIMEOUT - DEADLINE_MARGIN);
        let deadline_ms = deadline.duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
        body["deadlineMs"] = serde_json::Value::from(deadline_ms);
        self.request("POST", route, Some(&body), CHANGE_TIMEOUT, &|| false).map(|_| ())
    }

    /// Deletes an item of the drive, everything in it included, and moves it to the cloud's trash later on. An rmdir
    /// of a folder holding anything, here or in the cloud, is refused with ENOTEMPTY, and an unlink of a folder is refused
    /// with EISDIR (#432).
    pub fn delete(&self, rel: &str, removal: Removal) -> Result<(), DaemonError> {
        let mut body = serde_json::json!({ "path": rel });
        match removal {
            Removal::Unlink => {}
            Removal::Rmdir => body["onlyIfEmpty"] = serde_json::Value::Bool(true),
            Removal::Trash => body["trash"] = serde_json::Value::Bool(true),
        }
        self.change("/vfs/delete", body)
    }

    /// Makes an online-only file an empty local one, with nothing downloaded; the daemon keeps what the drive showed
    /// of it as what its new content is an edit of. EEXIST when it is on this computer already.
    pub fn truncate(&self, rel: &str) -> Result<(), DaemonError> {
        self.change("/vfs/truncate", serde_json::json!({ "path": rel }))
    }

    /// Tells the daemon what apps do through the drive (see notices.rs): a post with no deadline, since it changes
    /// nothing the app waits on, and it fails once NOTICE_TIMEOUT passes. Any 2xx is taken, whatever its body says:
    /// the daemon has heard it.
    pub fn notify(&self, route: &str, body: serde_json::Value) -> Result<(), DaemonError> {
        let raw = self.exchange("POST", route, Some(&body), NOTICE_TIMEOUT, &|| false)?;
        match parse_answer(&raw)? {
            (status, _) if (200..300).contains(&status) => Ok(()),
            (status, json) => Err(refusal_of(status, json)),
        }
    }

    /// The account's storage, or None when the daemon doesn't know it (signed out, or not asked yet).
    pub fn space(&self) -> Result<Option<Space>, DaemonError> {
        parse_space(self.request("GET", "/vfs/space", None, SPACE_TIMEOUT, &|| false)?)
    }

    fn request(
        &self,
        method: &str,
        target: &str,
        body: Option<&serde_json::Value>,
        timeout: Duration,
        interrupted: &dyn Fn() -> bool,
    ) -> Result<serde_json::Value, DaemonError> {
        parse_reply(&self.exchange(method, target, body, timeout, interrupted)?)
    }

    /// One request, and the daemon's whole answer as it came.
    fn exchange(
        &self,
        method: &str,
        target: &str,
        body: Option<&serde_json::Value>,
        timeout: Duration,
        interrupted: &dyn Fn() -> bool,
    ) -> Result<Vec<u8>, DaemonError> {
        let deadline = Instant::now() + timeout;
        let unreachable = |e: std::io::Error| DaemonError::eio(format!("can't reach the daemon ({e})"));
        let mut stream = match connect_within(&self.socket, CONNECT_TIMEOUT.min(timeout)) {
            Ok(stream) => stream,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock || e.raw_os_error() == Some(libc::ETIMEDOUT) => {
                return Err(DaemonError::stuck("the daemon isn't taking requests"));
            }
            Err(e) => return Err(unreachable(e)),
        };
        stream.set_write_timeout(Some(WRITE_TIMEOUT.min(timeout))).map_err(unreachable)?;

        let payload = body.map(|b| b.to_string()).unwrap_or_default();
        let mut request = format!("{method} {target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nAccept: application/json\r\n");
        if body.is_some() {
            request.push_str(&format!("Content-Type: application/json\r\nContent-Length: {}\r\n", payload.len()));
        }
        request.push_str("\r\n");
        request.push_str(&payload);
        stream.write_all(request.as_bytes()).map_err(unreachable)?;

        // Read until EOF (Connection: close) or the whole Content-Length, whichever comes first, within the deadline:
        // a daemon killed or stuck mid-request fails the call instead of holding a FUSE thread. The reads wake every
        // half second to ask whether to give up
        let mut raw = Vec::new();
        let mut buf = [0u8; 16 * 1024];
        let mut head_end = None;
        let mut full_length = None; // head and body, once the head is in and gives a Content-Length
        while full_length.is_none_or(|len| raw.len() < len) {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(DaemonError::stuck(format!("the daemon didn't answer within {timeout:?}")));
            }
            stream.set_read_timeout(Some(left.min(INTERRUPT_CHECK))).map_err(unreachable)?;
            match stream.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => raw.extend_from_slice(&buf[..n]),
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {
                    if interrupted() {
                        let message = "the opener stopped waiting".to_string();
                        return Err(DaemonError { errno: libc::EINTR, message, stuck: false, status: None });
                    }
                    continue;
                }
                Err(e) => return Err(unreachable(e)),
            }
            if head_end.is_none() {
                head_end = find_head_end(&raw);
                if let Some(end) = head_end {
                    full_length = content_length(&String::from_utf8_lossy(&raw[..end])).map(|len| end + 4 + len);
                }
            }
        }
        if raw.is_empty() {
            return Err(DaemonError::eio("the daemon closed the connection without answering"));
        }
        Ok(raw)
    }
}

/// Percent-encodes every byte but the unreserved ones: the daemon reads the query with URLSearchParams, which turns
/// a bare `+` into a space.
pub fn encode_query_value(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for &b in value.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn errno_of_code(code: Option<&str>) -> i32 {
    match code {
        Some("ENOENT") => libc::ENOENT,
        Some("EEXIST") => libc::EEXIST,
        Some("EACCES") => libc::EACCES,
        Some("EXDEV") => libc::EXDEV,
        Some("ENOTEMPTY") => libc::ENOTEMPTY,
        // An unlink of a folder (#432)
        Some("EISDIR") => libc::EISDIR,
        Some("ENOSPC") => libc::ENOSPC,
        // A Docs or Sheets placeholder, which can't be changed (#430)
        Some("EPERM") => libc::EPERM,
        // The read-only Shared with me folder, and a file on the way to a path in it (#629)
        Some("EROFS") => libc::EROFS,
        Some("ENOTDIR") => libc::ENOTDIR,
        // A delete of a shared item whose edit is still to upload (#654)
        Some("EBUSY") => libc::EBUSY,
        _ => libc::EIO,
    }
}

/// The daemon's answer to an open for writing in the Shared with me folder (#635): the working copy's path, and the
/// token its close names it by (none from an older daemon)
pub struct WorkingCopy {
    pub path: Option<PathBuf>,
    pub token: Option<String>,
}

impl WorkingCopy {
    fn of(answer: &serde_json::Value) -> WorkingCopy {
        WorkingCopy {
            path: answer.get("path").and_then(|p| p.as_str()).map(PathBuf::from),
            token: answer.get("token").and_then(|t| t.as_str()).map(String::from),
        }
    }
}

#[derive(Deserialize)]
struct WireChildren {
    entries: Vec<WireEntry>,
}

#[derive(Deserialize)]
struct WireEntry {
    name: String,
    #[serde(rename = "type")]
    kind: String,
    size: f64,
    #[serde(rename = "mtimeMs")]
    mtime_ms: f64,
    /// A Docs or Sheets document: the content of the read-only file the drive shows for it (#430)
    placeholder: Option<WirePlaceholder>,
    /// In the Shared with me folder, or the folder itself (#629)
    #[serde(default)]
    shared: bool,
    /// One the owner may change (#635)
    #[serde(default)]
    writable: bool,
}

#[derive(Deserialize)]
struct WirePlaceholder {
    content: String,
}

fn parse_children(body: serde_json::Value) -> Result<Vec<Entry>, DaemonError> {
    let wire: WireChildren =
        serde_json::from_value(body).map_err(|e| DaemonError::eio(format!("unreadable listing from the daemon ({e})")))?;
    Ok(wire
        .entries
        .into_iter()
        .filter_map(|e| {
            let kind = match e.kind.as_str() {
                "file" => Kind::File,
                "folder" => Kind::Folder,
                _ => return None,
            };
            // A name the kernel could never ask for, or one that would climb out of its folder
            if e.name.is_empty() || e.name == "." || e.name == ".." || e.name.contains(['/', '\0']) {
                return None;
            }
            // `as` saturates: a negative or NaN number is 0
            let mtime = UNIX_EPOCH + Duration::from_millis(e.mtime_ms as u64);
            // Only a file can be a placeholder; its size is its content's, whatever the daemon says
            let placeholder: Option<Arc<[u8]>> = match (kind, e.placeholder) {
                (Kind::File, Some(p)) => Some(p.content.into_bytes().into()),
                _ => None,
            };
            let size = placeholder.as_ref().map_or(e.size as u64, |p| p.len() as u64);
            Some(Entry { name: e.name.into(), kind, size, mtime, local: false, placeholder, shared: e.shared, writable: e.writable })
        })
        .collect())
}

/// `{ "space": { "usedSpace", "maxSpace" } }`, or `{ "space": null }`. A quota of 0 or less is no quota.
fn parse_space(body: serde_json::Value) -> Result<Option<Space>, DaemonError> {
    let unreadable = || DaemonError::eio("unreadable storage from the daemon");
    let space = body.get("space").ok_or_else(unreadable)?;
    if space.is_null() {
        return Ok(None);
    }
    let number = |key: &str| space.get(key).and_then(serde_json::Value::as_f64).filter(|n| n.is_finite());
    let (Some(used), Some(max)) = (number("usedSpace"), number("maxSpace")) else {
        return Err(unreadable());
    };
    if max <= 0.0 {
        return Ok(None);
    }
    // `as` saturates: a negative used is 0
    Ok(Some(Space { used: used as u64, max: max as u64 }))
}

/// A connection to the Unix socket, or an error once `timeout` passes: a connect to a full backlog (a daemon that is
/// alive but not accepting) otherwise waits for SO_SNDTIMEO, which std leaves unlimited. A timeout is WouldBlock.
fn connect_within(path: &Path, timeout: Duration) -> std::io::Result<UnixStream> {
    let (addr, len) = unix_addr(path)?;
    let fd = unsafe { libc::socket(libc::AF_UNIX, libc::SOCK_STREAM | libc::SOCK_CLOEXEC, 0) };
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    let fd = unsafe { OwnedFd::from_raw_fd(fd) };
    let timeout = timeout.max(Duration::from_millis(1)); // zero would mean no limit
    let limit = libc::timeval {
        tv_sec: timeout.as_secs() as libc::time_t,
        tv_usec: timeout.subsec_micros() as libc::suseconds_t,
    };
    let size = std::mem::size_of::<libc::timeval>() as libc::socklen_t;
    let set = unsafe { libc::setsockopt(fd.as_raw_fd(), libc::SOL_SOCKET, libc::SO_SNDTIMEO, (&raw const limit).cast(), size) };
    if set != 0 || unsafe { libc::connect(fd.as_raw_fd(), (&raw const addr).cast(), len) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(UnixStream::from(fd))
}

/// The address of a Unix socket path, for connect(2).
fn unix_addr(path: &Path) -> std::io::Result<(libc::sockaddr_un, libc::socklen_t)> {
    use std::os::unix::ffi::OsStrExt;
    let bytes = path.as_os_str().as_bytes();
    let mut addr: libc::sockaddr_un = unsafe { std::mem::zeroed() };
    if bytes.len() >= addr.sun_path.len() {
        return Err(std::io::Error::from_raw_os_error(libc::ENAMETOOLONG));
    }
    addr.sun_family = libc::AF_UNIX as libc::sa_family_t;
    for (dst, &src) in addr.sun_path.iter_mut().zip(bytes) {
        *dst = src as libc::c_char;
    }
    let len = std::mem::offset_of!(libc::sockaddr_un, sun_path) + bytes.len() + 1;
    Ok((addr, len as libc::socklen_t))
}

fn find_head_end(raw: &[u8]) -> Option<usize> {
    raw.windows(4).position(|w| w == b"\r\n\r\n")
}

fn content_length(head: &str) -> Option<usize> {
    head.lines().skip(1).find_map(|l| {
        let (name, value) = l.split_once(':')?;
        name.trim().eq_ignore_ascii_case("content-length").then(|| value.trim().parse().ok())?
    })
}

fn parse_reply(raw: &[u8]) -> Result<serde_json::Value, DaemonError> {
    let (status, json) = parse_answer(raw)?;
    if (200..300).contains(&status) {
        return json.ok_or_else(|| DaemonError::eio("unreadable reply from the daemon"));
    }
    Err(refusal_of(status, json))
}

/// An answer's status, and its body when that is JSON.
fn parse_answer(raw: &[u8]) -> Result<(u16, Option<serde_json::Value>), DaemonError> {
    const MALFORMED: &str = "malformed reply from the daemon";
    let split = find_head_end(raw).ok_or_else(|| DaemonError::eio(MALFORMED))?;
    let head = String::from_utf8_lossy(&raw[..split]);
    let status: u16 = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|c| c.parse().ok())
        .ok_or_else(|| DaemonError::eio(MALFORMED))?;
    let mut body = &raw[split + 4..];
    if let Some(len) = content_length(&head).filter(|len| *len <= body.len()) {
        body = &body[..len];
    }
    Ok((status, serde_json::from_slice(body).ok()))
}

/// The daemon's answer `status` (not a 2xx), with its JSON body `{error, code}` when it has one.
fn refusal_of(status: u16, json: Option<serde_json::Value>) -> DaemonError {
    let field = |name: &str| json.as_ref().and_then(|j| j.get(name)).and_then(|v| v.as_str());
    DaemonError {
        errno: errno_of_code(field("code")),
        message: field("error").map(String::from).unwrap_or_else(|| format!("the daemon answered {status}")),
        stuck: false,
        status: Some(status),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // What URLSearchParams does to a query value: `+` is a space, %XX is a byte, the bytes are UTF-8
    fn url_search_params_decode(value: &str) -> String {
        let bytes = value.as_bytes();
        let mut out = Vec::new();
        let mut i = 0;
        while i < bytes.len() {
            match bytes[i] {
                b'+' => out.push(b' '),
                b'%' => {
                    out.push(u8::from_str_radix(&value[i + 1..i + 3], 16).unwrap());
                    i += 2;
                }
                b => out.push(b),
            }
            i += 1;
        }
        String::from_utf8(out).unwrap()
    }

    #[test]
    fn a_query_value_round_trips_through_url_search_params() {
        let original = "a+b/c%d é";
        let encoded = encode_query_value(original);
        assert_eq!(encoded, "a%2Bb%2Fc%25d%20%C3%A9");
        assert_eq!(url_search_params_decode(&encoded), original);
        assert_eq!(encode_query_value("AZaz09-._~"), "AZaz09-._~");
        assert_eq!(encode_query_value(""), "");
    }

    #[test]
    fn storage_json_is_read_and_anything_else_is_refused() {
        let read = |v: serde_json::Value| parse_space(v);
        assert_eq!(
            read(serde_json::json!({ "space": { "usedSpace": 13_570_000_000u64, "maxSpace": 510_000_000_000u64 } })),
            Ok(Some(Space { used: 13_570_000_000, max: 510_000_000_000 }))
        );
        assert_eq!(read(serde_json::json!({ "space": null })), Ok(None));
        assert_eq!(read(serde_json::json!({ "space": { "usedSpace": 5, "maxSpace": 0 } })), Ok(None));
        assert_eq!(read(serde_json::json!({ "space": { "usedSpace": -5, "maxSpace": 10 } })), Ok(Some(Space { used: 0, max: 10 })));
        for bad in [
            serde_json::json!({}),
            serde_json::json!({ "space": { "usedSpace": 1 } }),
            serde_json::json!({ "space": { "usedSpace": "1", "maxSpace": 2 } }),
        ] {
            assert!(read(bad.clone()).is_err(), "{bad}");
        }
    }

    #[test]
    fn children_json_maps_to_online_entries() {
        let body = serde_json::json!({ "entries": [
            { "name": "photo.jpg", "type": "file", "size": 1234, "mtimeMs": 1_700_000_000_500u64 },
            { "name": "Docs", "type": "folder", "size": 0, "mtimeMs": 0 },
        ] });
        let entries = parse_children(body).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].name, "photo.jpg");
        assert_eq!(entries[0].kind, Kind::File);
        assert_eq!(entries[0].size, 1234);
        assert_eq!(entries[0].mtime, UNIX_EPOCH + Duration::from_millis(1_700_000_000_500));
        assert!(!entries[0].local);
        assert_eq!((entries[1].kind, entries[1].mtime), (Kind::Folder, UNIX_EPOCH));
    }

    #[test]
    fn children_entries_that_cant_be_names_are_skipped() {
        let body = serde_json::json!({ "entries": [
            { "name": "a/b", "type": "file", "size": 1, "mtimeMs": 0 },
            { "name": "..", "type": "folder", "size": 0, "mtimeMs": 0 },
            { "name": "", "type": "file", "size": 1, "mtimeMs": 0 },
            { "name": "x", "type": "symlink", "size": 1, "mtimeMs": 0 },
            { "name": "ok", "type": "file", "size": -5, "mtimeMs": -10 },
        ] });
        let entries = parse_children(body).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!((entries[0].size, entries[0].mtime), (0, UNIX_EPOCH));
        assert_eq!(parse_children(serde_json::json!({ "nope": [] })).unwrap_err().errno, libc::EIO);
    }

    /// #536: a name from Proton Drive that would lead out of its folder, or name no entry in it, is never listed, file,
    /// folder or Docs placeholder alike, whatever else the listing holds; the names around it still are
    #[test]
    fn children_named_to_climb_out_or_name_nothing_are_dropped() {
        let bad = ["", ".", "..", "../../.config/autostart/x.desktop", "a/b", "/", "a\0b", "\0", "dir/"];
        let mut wire = Vec::new();
        for (i, name) in bad.iter().enumerate() {
            let kind = if i % 2 == 0 { "file" } else { "folder" };
            wire.push(serde_json::json!({ "name": name, "type": kind, "size": 1, "mtimeMs": 0 }));
        }
        wire.push(serde_json::json!({ "name": "../plan.protondoc", "type": "file", "size": 1, "mtimeMs": 0,
            "placeholder": { "kind": "doc", "content": "{}" } }));
        for name in ["...", ".hidden", "..a", "a..", "ok.txt"] {
            wire.push(serde_json::json!({ "name": name, "type": "file", "size": 1, "mtimeMs": 0 }));
        }
        let entries = parse_children(serde_json::json!({ "entries": wire })).unwrap();
        let names: Vec<&str> = entries.iter().map(|e| e.name.to_str().unwrap()).collect();
        assert_eq!(names, ["...", ".hidden", "..a", "a..", "ok.txt"]);
    }

    #[test]
    fn a_placeholder_in_a_listing_carries_its_content() {
        let content = "{\"url\":\"https://docs.proton.me/doc?type=doc\"}\n";
        let body = serde_json::json!({ "entries": [
            { "name": "Plan.protondoc", "type": "file", "size": content.len(), "mtimeMs": 5000,
              "placeholder": { "kind": "doc", "content": content } },
            { "name": "a.txt", "type": "file", "size": 3, "mtimeMs": 0 },
        ] });
        let entries = parse_children(body).unwrap();
        assert_eq!(entries[0].placeholder.as_deref(), Some(content.as_bytes()));
        assert_eq!(entries[0].size, content.len() as u64);
        assert_eq!(entries[1].placeholder, None);
    }

    #[test]
    fn error_codes_map_to_errnos() {
        assert_eq!(errno_of_code(Some("ENOENT")), libc::ENOENT);
        assert_eq!(errno_of_code(Some("EEXIST")), libc::EEXIST);
        assert_eq!(errno_of_code(Some("EACCES")), libc::EACCES);
        assert_eq!(errno_of_code(Some("EIO")), libc::EIO);
        assert_eq!(errno_of_code(Some("EXDEV")), libc::EXDEV);
        assert_eq!(errno_of_code(Some("ENOTEMPTY")), libc::ENOTEMPTY);
        assert_eq!(errno_of_code(Some("EISDIR")), libc::EISDIR);
        // A Docs or Sheets placeholder, which can't be changed (#430)
        assert_eq!(errno_of_code(Some("EPERM")), libc::EPERM);
        // A download for an open that would leave the system disk under the reserve (#301)
        assert_eq!(errno_of_code(Some("ENOSPC")), libc::ENOSPC);
        // A change in the read-only Shared with me folder, and a file on the way to a path in it (#629)
        assert_eq!(errno_of_code(Some("EROFS")), libc::EROFS);
        assert_eq!(errno_of_code(Some("ENOTDIR")), libc::ENOTDIR);
        // A delete of a shared item whose edit is still to upload (#654)
        assert_eq!(errno_of_code(Some("EBUSY")), libc::EBUSY);
        assert_eq!(errno_of_code(Some("EWHAT")), libc::EIO);
        assert_eq!(errno_of_code(None), libc::EIO);
    }

    #[test]
    fn replies_parse_to_json_or_an_errno() {
        let ok = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}trailing";
        assert_eq!(parse_reply(ok).unwrap(), serde_json::json!({ "ok": true }));
        let refused = b"HTTP/1.1 400 Bad Request\r\n\r\n{\"error\":\"Hidden: a\",\"code\":\"EACCES\"}";
        let message = "Hidden: a".into();
        let hidden = DaemonError { errno: libc::EACCES, message, stuck: false, status: Some(400) };
        assert_eq!(parse_reply(refused).unwrap_err(), hidden);
        assert_eq!(parse_reply(b"HTTP/1.1 500 Oops\r\n\r\nnot json").unwrap_err().errno, libc::EIO);
        assert_eq!(parse_reply(b"HTTP/1.1 200 OK\r\n\r\nnot json").unwrap_err().errno, libc::EIO);
        assert_eq!(parse_reply(b"garbage").unwrap_err().errno, libc::EIO);
    }

    // A one-connection server on a temp socket that runs `answer` on the request's stream
    fn serve_once(name: &str, answer: impl FnOnce(UnixStream) + Send + 'static) -> DaemonClient {
        let socket = std::env::temp_dir().join(format!("protondrive-vfs-{name}-{}.sock", std::process::id()));
        let _ = std::fs::remove_file(&socket);
        let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        std::thread::spawn(move || {
            if let Ok((stream, _)) = listener.accept() {
                answer(stream);
            }
        });
        DaemonClient::new(socket)
    }

    #[test]
    fn a_reply_ends_at_its_content_length_even_if_the_connection_stays_open() {
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let client = serve_once("open", move |mut stream| {
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\"");
            std::thread::sleep(Duration::from_millis(50));
            let _ = stream.write_all(b":true}");
            let _ = rx.recv(); // holds the connection open until the test ends
        });
        let started = Instant::now();
        let reply = client.request("POST", "/vfs/hydrate", None, Duration::from_secs(5), &|| false);
        let _ = std::fs::remove_file(&client.socket);
        assert_eq!(reply.unwrap(), serde_json::json!({ "ok": true }));
        assert!(started.elapsed() < Duration::from_secs(2));
        drop(tx);
    }

    #[test]
    fn a_daemon_that_never_answers_fails_at_the_deadline() {
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let client = serve_once("stuck", move |_stream| {
            let _ = rx.recv();
        });
        let started = Instant::now();
        let reply = client.request("GET", "/vfs/children?path=", None, Duration::from_millis(300), &|| false);
        let _ = std::fs::remove_file(&client.socket);
        let err = reply.unwrap_err();
        assert_eq!((err.errno, err.stuck, err.status), (libc::EIO, true, None), "stuck: no answer");
        assert!(started.elapsed() >= Duration::from_millis(300) && started.elapsed() < Duration::from_secs(2));
        drop(tx);
    }

    #[test]
    fn a_connection_closed_without_an_answer_is_eio() {
        // Reads the request first: closing with it unread would reset the connection instead (EIO all the same)
        let client = serve_once("closed", |mut stream| {
            let _ = stream.read(&mut [0u8; 4096]);
        });
        let reply = client.hydrate("a.txt", None, &|| false);
        let _ = std::fs::remove_file(&client.socket);
        assert_eq!(reply.unwrap_err(), DaemonError::eio("the daemon closed the connection without answering"));
    }

    // A server that answers `reply` to every connection and hands each request's body to the test
    fn serve_recording(name: &str, reply: &'static str) -> (DaemonClient, std::sync::mpsc::Receiver<serde_json::Value>) {
        let socket = std::env::temp_dir().join(format!("protondrive-vfs-{name}-{}.sock", std::process::id()));
        let _ = std::fs::remove_file(&socket);
        let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                let mut raw = Vec::new();
                let mut buf = [0u8; 4096];
                // Until the request's body is in
                while let Ok(n @ 1..) = stream.read(&mut buf) {
                    raw.extend_from_slice(&buf[..n]);
                    let Some(end) = find_head_end(&raw) else { continue };
                    let len = content_length(&String::from_utf8_lossy(&raw[..end])).unwrap_or(0);
                    if raw.len() >= end + 4 + len {
                        let _ = tx.send(serde_json::from_slice(&raw[end + 4..]).unwrap_or(serde_json::Value::Null));
                        break;
                    }
                }
                let _ = write!(stream, "{reply}");
            }
        });
        (DaemonClient::new(socket), rx)
    }

    #[test]
    fn a_hydrate_says_which_app_opened_the_file_when_it_is_known() {
        let (client, bodies) = serve_recording("opener", "HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\":true}");
        assert_eq!(client.hydrate("Docs/a b.txt", Some("rg"), &|| false), Ok(None));
        assert_eq!(client.hydrate("Docs/a b.txt", None, &|| false), Ok(None));
        let _ = std::fs::remove_file(&client.socket);
        let got: Vec<serde_json::Value> = bodies.try_iter().collect();
        assert_eq!(
            got,
            [serde_json::json!({ "path": "Docs/a b.txt", "opener": "rg" }), serde_json::json!({ "path": "Docs/a b.txt" })]
        );
    }

    // A file of the Shared with me folder is downloaded into a cache of its own, which the daemon names (#629)
    #[test]
    fn a_hydrate_answers_the_path_the_daemon_names_if_any() {
        let reply = "HTTP/1.1 200 OK\r\nContent-Length: 33\r\n\r\n{\"ok\":true,\"path\":\"/cache/ab-cd\"}";
        let (client, _bodies) = serve_recording("hydrate-path", reply);
        assert_eq!(client.hydrate("Shared with me/a.txt", None, &|| false), Ok(Some(PathBuf::from("/cache/ab-cd"))));
        let _ = std::fs::remove_file(&client.socket);
    }

    #[test]
    fn a_shared_entry_is_marked_and_others_are_not() {
        let body = serde_json::json!({ "entries": [
            { "name": "Shared with me", "type": "folder", "size": 0, "mtimeMs": 0, "shared": true },
            { "name": "Docs", "type": "folder", "size": 0, "mtimeMs": 0 },
        ] });
        let entries = parse_children(body).unwrap();
        assert!(entries[0].shared);
        assert!(!entries[1].shared);
    }

    #[test]
    fn a_shared_listing_waits_longer_than_one_of_my_files() {
        let client = DaemonClient::new(PathBuf::from("/nowhere.sock"));
        assert_eq!(client.listing_timeout(false), CHILDREN_TIMEOUT);
        assert_eq!(client.listing_timeout(true), SHARED_CHILDREN_TIMEOUT);
        assert_eq!(SHARED_CHILDREN_TIMEOUT, Duration::from_secs(20));
    }

    #[test]
    fn renames_and_deletes_send_their_flags_only_when_set_and_always_a_deadline() {
        let (client, bodies) = serve_recording("changes", "HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\":true}");
        let now_ms = || std::time::SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64;
        let ahead = (CHANGE_TIMEOUT - DEADLINE_MARGIN).as_millis() as u64;
        let earliest = now_ms() + ahead;
        assert_eq!(client.rename("a.txt", "Docs/b.txt", false), Ok(()));
        assert_eq!(client.rename("a.txt", "b.txt", true), Ok(()));
        assert_eq!(client.delete("Docs", Removal::Unlink), Ok(()));
        assert_eq!(client.delete("Docs", Removal::Rmdir), Ok(()));
        assert_eq!(client.delete("Docs", Removal::Trash), Ok(()));
        assert_eq!(client.truncate("Docs/a.txt"), Ok(()));
        let latest = now_ms() + ahead;
        let _ = std::fs::remove_file(&client.socket);
        let mut got: Vec<serde_json::Value> = bodies.try_iter().collect();
        // When the helper stops waiting, so the daemon never does it later
        for body in &mut got {
            let deadline = body.as_object_mut().and_then(|b| b.remove("deadlineMs")).and_then(|d| d.as_u64());
            assert!(deadline.is_some_and(|d| (earliest..=latest).contains(&d)), "{body}: {deadline:?}");
        }
        assert_eq!(
            got,
            [
                serde_json::json!({ "from": "a.txt", "to": "Docs/b.txt" }),
                serde_json::json!({ "from": "a.txt", "to": "b.txt", "noReplace": true }),
                serde_json::json!({ "path": "Docs" }),
                serde_json::json!({ "path": "Docs", "onlyIfEmpty": true }),
                serde_json::json!({ "path": "Docs", "trash": true }),
                serde_json::json!({ "path": "Docs/a.txt" }),
            ]
        );
    }

    #[test]
    fn a_notice_is_posted_as_it_is_with_no_deadline() {
        let (client, bodies) = serve_recording("notice", "HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\":true}");
        // On a client of its own, as the drive's sender has: none of the listings' backoff
        let sender = client.on_same_socket();
        assert_eq!(sender.socket, client.socket);
        let body = serde_json::json!({ "path": "Docs/a b.txt", "refused": true, "replaced": false });
        assert_eq!(sender.notify("/vfs/closed", body.clone()), Ok(()));
        let _ = std::fs::remove_file(&client.socket);
        assert_eq!(bodies.try_iter().collect::<Vec<_>>(), [body]);
        assert_eq!(NOTICE_TIMEOUT, Duration::from_secs(5));
    }

    #[test]
    fn a_notice_the_daemon_took_succeeds_whatever_its_answer_says() {
        let answers = [
            ("notice-204", "HTTP/1.1 204 No Content\r\n\r\n"),
            ("notice-empty", "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"),
            ("notice-text", "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"),
        ];
        for (name, reply) in answers {
            let (client, _) = serve_recording(name, reply);
            let body = serde_json::json!({ "path": "a", "refused": true, "replaced": false });
            let sent = client.notify("/vfs/closed", body);
            let _ = std::fs::remove_file(&client.socket);
            assert_eq!(sent, Ok(()), "{name}");
        }
    }

    #[test]
    fn a_notice_that_fails_says_whether_the_daemon_answered() {
        // A daemon from before the route (404), one that refuses the body (400), or one failing on its side (500)
        for (status, body) in [(404, r#"{"error":"Not found"}"#), (400, r#"{"error":"Bad path"}"#), (500, "")] {
            let reply: &'static str =
                format!("HTTP/1.1 {status} X\r\nContent-Length: {}\r\n\r\n{body}", body.len()).leak();
            let (client, _) = serve_recording(&format!("notice-{status}"), reply);
            let failed = client.notify("/vfs/writing", serde_json::json!({ "path": "a", "replacing": true }));
            let _ = std::fs::remove_file(&client.socket);
            assert_eq!(failed.map_err(|e| e.status), Err(Some(status)));
        }
        // No daemon there: no answer
        let gone = DaemonClient::new(std::env::temp_dir().join("protondrive-vfs-no-such.sock"));
        let failed = gone.notify("/vfs/writing", serde_json::json!({ "path": "a", "replacing": true }));
        assert_eq!(failed.map_err(|e| e.status), Err(None));
    }

    #[test]
    fn a_refused_close_the_daemon_took_is_sent_once() {
        use crate::notices::{Notice, Notices};
        let answers = [
            ("notice-once-204", "HTTP/1.1 204 No Content\r\n\r\n"),
            ("notice-once-empty", "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"),
        ];
        for (name, reply) in answers {
            let (client, bodies) = serve_recording(name, reply);
            let sender = client.on_same_socket();
            let retry = Duration::from_millis(10);
            let notices = Notices::start_retrying_every(retry, move |n| sender.notify(n.route(), n.body()));
            let close = Notice::Closed { path: "cut.bin".into(), refused: true, replaced: false };
            let next = Notice::Writing { path: "next".into(), replacing: false };
            notices.send(close.clone());
            notices.send(next.clone());
            let got: Vec<serde_json::Value> =
                (0..2).filter_map(|_| bodies.recv_timeout(Duration::from_secs(5)).ok()).collect();
            let again = bodies.recv_timeout(Duration::from_millis(200));
            drop(notices);
            let _ = std::fs::remove_file(&client.socket);
            assert_eq!(got, [close.body(), next.body()], "{name}");
            assert!(again.is_err(), "{name}: sent again: {again:?}");
        }
    }

    #[test]
    fn a_refused_rename_or_delete_gives_the_daemons_errno() {
        let reply = "HTTP/1.1 400 Bad Request\r\nContent-Length: 42\r\n\r\n{\"error\":\"Can't replace b\",\"code\":\"EXDEV\"}";
        let (client, _) = serve_recording("refused", reply);
        let refused = client.rename("a", "b", false).unwrap_err();
        assert_eq!((refused.errno, refused.message.as_str()), (libc::EXDEV, "Can't replace b"));
        assert_eq!(client.delete("Docs", Removal::Rmdir).unwrap_err().errno, libc::EXDEV);
        let _ = std::fs::remove_file(&client.socket);
    }

    #[test]
    fn an_unreachable_daemon_is_eio() {
        let client = DaemonClient::new(std::env::temp_dir().join("protondrive-vfs-no-such.sock"));
        assert_eq!(client.children("").unwrap_err().errno, libc::EIO);
        assert_eq!(client.hydrate("a.txt", None, &|| false).unwrap_err().errno, libc::EIO);
        assert_eq!(client.rename("a.txt", "b.txt", false).unwrap_err().errno, libc::EIO);
        assert_eq!(client.delete("a.txt", Removal::Unlink).unwrap_err().errno, libc::EIO);
        assert_eq!(client.truncate("a.txt").unwrap_err().errno, libc::EIO);
    }

    // Runs `call` on its own thread and gives its result, or None if it is still blocked after `limit`
    fn within<T: Send + 'static>(limit: Duration, call: impl FnOnce() -> T + Send + 'static) -> Option<T> {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(call());
        });
        rx.recv_timeout(limit).ok()
    }

    #[test]
    fn a_daemon_whose_backlog_is_full_fails_within_the_deadline() {
        let socket = std::env::temp_dir().join(format!("protondrive-vfs-backlog-{}.sock", std::process::id()));
        let _ = std::fs::remove_file(&socket);
        let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        // Never accepted, with the smallest backlog, filled by connections that never get answered
        assert_eq!(unsafe { libc::listen(listener.as_raw_fd(), 0) }, 0);
        let (addr, len) = unix_addr(&socket).unwrap();
        let mut queued = Vec::new();
        for _ in 0..64 {
            let fd = unsafe { libc::socket(libc::AF_UNIX, libc::SOCK_STREAM | libc::SOCK_NONBLOCK | libc::SOCK_CLOEXEC, 0) };
            assert!(fd >= 0);
            let fd = unsafe { OwnedFd::from_raw_fd(fd) };
            if unsafe { libc::connect(fd.as_raw_fd(), (&raw const addr).cast(), len) } != 0 {
                break; // EAGAIN: the backlog is full
            }
            queued.push(fd);
        }
        let client = DaemonClient::new(socket.clone()).with_children_timeout(Duration::from_millis(300));
        let outcome = within(Duration::from_secs(3), move || {
            let started = Instant::now();
            (client.children("").map_err(|e| e.errno), started.elapsed())
        });
        let _ = std::fs::remove_file(&socket);
        let (reply, took) = outcome.expect("children() blocked on the full backlog");
        assert_eq!(reply.unwrap_err(), libc::EIO);
        assert!(took < Duration::from_secs(1), "took {took:?}");
        drop((queued, listener));
    }

    #[test]
    fn a_shared_listing_that_fails_slowly_never_backs_off_the_others() {
        let socket = std::env::temp_dir().join(format!("protondrive-vfs-shared-backoff-{}.sock", std::process::id()));
        let _ = std::fs::remove_file(&socket);
        let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        let connections = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counted = connections.clone();
        std::thread::spawn(move || {
            let mut held = Vec::new(); // accepted, never answered
            for stream in listener.incoming() {
                counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                held.push(stream);
            }
        });
        let client = DaemonClient::new(socket.clone()).with_children_timeout(Duration::from_millis(200));
        assert!(client.children_or_none("Shared with me/Team", true).is_none());
        assert!(client.children_or_none("Docs", false).is_none());
        std::thread::sleep(Duration::from_millis(50));
        let _ = std::fs::remove_file(&socket);
        assert_eq!(connections.load(std::sync::atomic::Ordering::SeqCst), 2, "My files' listing asked the daemon");
    }

    #[test]
    fn a_listing_that_fails_slowly_backs_off_the_next_ones() {
        let socket = std::env::temp_dir().join(format!("protondrive-vfs-backoff-{}.sock", std::process::id()));
        let _ = std::fs::remove_file(&socket);
        let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        let connections = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counted = connections.clone();
        std::thread::spawn(move || {
            let mut held = Vec::new(); // accepted, never answered
            for stream in listener.incoming() {
                counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                held.push(stream);
            }
        });
        let client = DaemonClient::new(socket.clone()).with_children_timeout(Duration::from_millis(300));
        let started = Instant::now();
        assert!(client.children_or_empty("").is_empty());
        assert!(client.children_or_empty("Docs").is_empty());
        let took = started.elapsed();
        std::thread::sleep(Duration::from_millis(50));
        let _ = std::fs::remove_file(&socket);
        assert!(took < Duration::from_millis(900), "the second listing waited too: {took:?}");
        assert_eq!(connections.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    // #516: a daemon from before streams, or one that says to open the file whole
    #[test]
    fn a_file_is_opened_whole_when_the_daemon_has_no_stream_for_it() {
        let opened = |name: &str, reply: &'static str| {
            let (client, bodies) = serve_recording(name, reply);
            let opened = client.stream_open("a.mkv", Some("vlc"), &|| false);
            assert_eq!(bodies.recv().unwrap(), serde_json::json!({ "path": "a.mkv", "opener": "vlc" }));
            opened
        };
        assert_eq!(opened("stream-404", "HTTP/1.1 404 X\r\n\r\n{\"error\":\"Not found\"}").unwrap(), None);
        assert_eq!(opened("stream-whole", "HTTP/1.1 200 OK\r\n\r\n{\"ok\":true,\"whole\":true}").unwrap(), None);
        let streamed = opened("stream-open", "HTTP/1.1 200 OK\r\n\r\n{\"stream\":\"id\",\"size\":70000000,\"version\":\"v2\"}");
        assert_eq!(streamed.unwrap(), Some(("id".into(), 70_000_000, "v2".into())));
        let refused = opened("stream-refused", "HTTP/1.1 400 X\r\n\r\n{\"error\":\"Hidden: a.mkv\",\"code\":\"EACCES\"}");
        assert_eq!(refused.unwrap_err().errno, libc::EACCES);
    }

    #[test]
    fn a_hydrate_stops_waiting_once_the_opener_is_interrupted() {
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let client = serve_once("interrupted", move |_stream| {
            let _ = rx.recv(); // the download goes on and on
        });
        let socket = client.socket.clone();
        let outcome = within(Duration::from_secs(5), move || {
            let started = Instant::now();
            let reply = client.hydrate("a.txt", None, &|| started.elapsed() > Duration::from_millis(300));
            (reply.map_err(|e| e.errno), started.elapsed())
        });
        let _ = std::fs::remove_file(&socket);
        drop(tx);
        let (reply, took) = outcome.expect("hydrate kept waiting for an interrupted opener");
        assert_eq!(reply.unwrap_err(), libc::EINTR);
        assert!(took < Duration::from_secs(2), "took {took:?}");
    }
}
