// Real mounts of the built helper over temp dirs, with a fake daemon on a temp socket. They run only with
// PROTONDRIVE_VFS_MOUNT_TESTS=1, and always unmount, even when an assertion fails. They need more than 5 GB free
// where TMPDIR points (/tmp by default): the drive refuses writes that would leave its backing store's disk with
// less than that (#295). The two tests that depend on that room skip, with a message on stderr, rather than fail
// when the disk has less (#302).

use std::collections::HashMap;
use std::ffi::CString;
use std::io::{Read, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{DirBuilderExt, FileExt, MetadataExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Output, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

const FIXTURE: &[u8] = b"downloaded from Proton Drive\n";
const LIMIT: Duration = Duration::from_secs(20);

fn enabled() -> bool {
    std::env::var("PROTONDRIVE_VFS_MOUNT_TESTS").as_deref() == Ok("1")
}

/// The drive's 5 GB reserve plus the 100 MB the disk-dependent tests write.
const LOCAL_RESERVE_BYTES_FOR_TESTS: u64 = 5_000_000_000 + 100_000_000;

/// Whether the disk TMPDIR points at has `needed` bytes available; says so on stderr when it hasn't.
fn has_room(needed: u64) -> bool {
    let st = statvfs(&std::env::temp_dir());
    let block = if st.f_frsize == 0 { st.f_bsize } else { st.f_frsize };
    if st.f_bavail.saturating_mul(block) >= needed {
        return true;
    }
    eprintln!("skipped: needs {needed} bytes free where TMPDIR points");
    false
}

fn file(name: &str, size: u64) -> Value {
    json!({ "name": name, "type": "file", "size": size, "mtimeMs": 1_700_000_000_000u64 })
}

fn folder(name: &str) -> Value {
    json!({ "name": name, "type": "folder", "size": 0, "mtimeMs": 1_700_000_000_000u64 })
}

/// A Docs or Sheets placeholder as the daemon lists it (#430): a file whose content the drive serves itself.
fn placeholder(name: &str, kind: &str, content: &str) -> Value {
    json!({ "name": name, "type": "file", "size": content.len(), "mtimeMs": 1_700_000_000_000u64,
            "placeholder": { "kind": kind, "content": content } })
}

/// What the fake daemon answers: listings from a map, and hydrate copying FIXTURE into the backing store after a
/// delay (200 ms unless told otherwise), through a staging file as the daemon does, or refusing with a code. Renames
/// and deletes are recorded with their bodies and, unless refused, applied to the map and the backing store as the
/// daemon would. What the drive says of files open for writing (#64) is recorded as it is.
struct Fake {
    children: Mutex<HashMap<String, Vec<Value>>>,
    hydrate_delay: Duration,
    refusals: HashMap<String, &'static str>,
    rename_refusals: HashMap<String, &'static str>,
    /// Renames from these refused with EXDEV while they have no local copy, as the daemon refuses an online-only file
    /// replacing another
    exdev_while_online: Vec<String>,
    /// What GET /vfs/space answers: the account's storage, or nothing known (#181)
    space: Value,
    /// How long a delete takes to answer
    delete_delay: Duration,
    /// When true, GET /vfs/children returns 500 to simulate a transient daemon error (#408)
    fail_children: AtomicBool,
    /// Listings get no answer for longer than the helper waits (#803)
    silent: AtomicBool,
    /// Open GET /fm/events subscribers; each receives NDJSON lines to send as HTTP chunks (#408)
    events: Mutex<Vec<mpsc::Sender<String>>>,
    /// Folders whose listing takes this long, as one of the Shared with me folder fetched live from Proton (#629)
    slow_listings: HashMap<String, Duration>,
    /// Files read in parts, by path: the content now, which an open keeps to its close (#516)
    streams: Mutex<HashMap<String, Arc<Vec<u8>>>>,
    /// The streams opened, by number, and the parts asked for, as (stream, part)
    opened: Mutex<Vec<Arc<Vec<u8>>>>,
    parts: Mutex<Vec<(usize, u64)>>,
    /// Parts that can't be had
    failing_parts: Mutex<Vec<u64>>,
    /// How long opening one takes the daemon
    stream_takes: Mutex<Duration>,
    /// The next part named is gone by the time it is opened
    vanishing: AtomicBool,
}

/// How long the fake daemon's parts are
const PART: u64 = 1 << 20;

impl Fake {
    fn new(children: HashMap<&str, Vec<Value>>) -> Fake {
        Fake {
            children: Mutex::new(children.into_iter().map(|(k, v)| (k.to_string(), v)).collect()),
            hydrate_delay: Duration::from_millis(200),
            refusals: HashMap::new(),
            rename_refusals: HashMap::new(),
            exdev_while_online: Vec::new(),
            space: Value::Null,
            delete_delay: Duration::ZERO,
            fail_children: AtomicBool::new(false),
            silent: AtomicBool::new(false),
            events: Mutex::new(Vec::new()),
            slow_listings: HashMap::new(),
            streams: Mutex::new(HashMap::new()),
            opened: Mutex::new(Vec::new()),
            parts: Mutex::new(Vec::new()),
            failing_parts: Mutex::new(Vec::new()),
            stream_takes: Mutex::new(Duration::ZERO),
            vanishing: AtomicBool::new(false),
        }
    }

    fn slow_listing(mut self, path: &str, delay: Duration) -> Fake {
        self.slow_listings.insert(path.to_string(), delay);
        self
    }

    fn slow_deletes(mut self, delay: Duration) -> Fake {
        self.delete_delay = delay;
        self
    }

    fn with_space(mut self, used: u64, max: u64) -> Fake {
        self.space = json!({ "usedSpace": used, "maxSpace": max });
        self
    }

    fn slow(mut self, delay: Duration) -> Fake {
        self.hydrate_delay = delay;
        self
    }

    fn refusing(mut self, path: &str, code: &'static str) -> Fake {
        self.refusals.insert(path.to_string(), code);
        self
    }

    /// Renames from `from` are refused with `code` (after the daemon's own noReplace check, as the daemon does).
    fn refusing_rename(mut self, from: &str, code: &'static str) -> Fake {
        self.rename_refusals.insert(from.to_string(), code);
        self
    }

    fn exdev_while_online(mut self, from: &str) -> Fake {
        self.exdev_while_online.push(from.to_string());
        self
    }
}

#[derive(Default)]
struct Calls {
    children: AtomicUsize,
    hydrates: AtomicUsize,
    renames: Mutex<Vec<Value>>,
    deletes: Mutex<Vec<Value>>,
    truncates: Mutex<Vec<String>>,
    writings: Mutex<Vec<Value>>,
    closes: Mutex<Vec<Value>>,
    refused_writes: Mutex<Vec<Value>>,
    /// What was asked of the Shared with me folder's edits (#635): { route, body }
    shared: Mutex<Vec<Value>>,
}

/// Whether a rename names the Shared with me folder at either end (#635)
fn in_shared(body: &Value) -> bool {
    [&body["from"], &body["to"]].iter().any(|p| p.as_str().is_some_and(|p| p.starts_with("Shared with me/")))
}

struct FakeDaemon {
    socket: PathBuf,
    fake: Arc<Fake>,
    calls: Arc<Calls>,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl FakeDaemon {
    fn start(socket: &Path, backing: &Path, mountpoint: &Path, fake: Fake) -> FakeDaemon {
        let listener = UnixListener::bind(socket).unwrap_or_else(|e| panic!("bind {}: {e}", socket.display()));
        let calls = Arc::new(Calls::default());
        let stop = Arc::new(AtomicBool::new(false));
        let fake = Arc::new(fake);
        let (backing, mountpoint, shared_fake, counted, stopping) =
            (backing.to_path_buf(), mountpoint.to_path_buf(), fake.clone(), calls.clone(), stop.clone());
        let thread = thread::spawn(move || {
            for stream in listener.incoming() {
                if stopping.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(stream) = stream else { continue };
                let (backing, mountpoint, fake, counted) =
                    (backing.clone(), mountpoint.clone(), shared_fake.clone(), counted.clone());
                thread::spawn(move || serve(stream, &backing, &mountpoint, &fake, &counted));
            }
        });
        FakeDaemon { socket: socket.to_path_buf(), fake, calls, stop, thread: Some(thread) }
    }

    fn set_children(&self, dir: &str, entries: Vec<Value>) {
        self.fake.children.lock().unwrap().insert(dir.to_string(), entries);
    }

    fn set_fail_children(&self, fail: bool) {
        self.fake.fail_children.store(fail, Ordering::SeqCst);
    }

    fn event_subscribers(&self) -> usize {
        self.fake.events.lock().unwrap().len()
    }

    fn send_event(&self, event: Value) {
        let line = format!("{event}\n");
        self.fake.events.lock().unwrap().retain(|tx| tx.send(line.clone()).is_ok());
    }

    fn hydrate_calls(&self) -> usize {
        self.calls.hydrates.load(Ordering::SeqCst)
    }

    fn children_calls(&self) -> usize {
        self.calls.children.load(Ordering::SeqCst)
    }

    fn renames(&self) -> Vec<Value> {
        self.calls.renames.lock().unwrap().clone()
    }

    fn deletes(&self) -> Vec<Value> {
        self.calls.deletes.lock().unwrap().clone()
    }

    fn shared_calls(&self) -> Vec<Value> {
        self.calls.shared.lock().unwrap().clone()
    }

    fn truncates(&self) -> Vec<String> {
        self.calls.truncates.lock().unwrap().clone()
    }

    fn writings(&self) -> Vec<Value> {
        self.calls.writings.lock().unwrap().clone()
    }

    fn closes(&self) -> Vec<Value> {
        self.calls.closes.lock().unwrap().clone()
    }

    fn refused_writes(&self) -> Vec<Value> {
        self.calls.refused_writes.lock().unwrap().clone()
    }
}

impl Drop for FakeDaemon {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        self.fake.events.lock().unwrap().clear(); // closes any open /fm/events stream threads
        let _ = UnixStream::connect(&self.socket); // wakes the accept loop
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

// URLSearchParams' decoding, which is what the daemon does to the query
fn query_decode(value: &str) -> String {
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

fn serve(mut stream: UnixStream, backing: &Path, mountpoint: &Path, fake: &Fake, calls: &Calls) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut raw = Vec::new();
    let mut buf = [0u8; 4096];
    let (head, body) = loop {
        let Ok(n) = stream.read(&mut buf) else { return };
        if n == 0 {
            return;
        }
        raw.extend_from_slice(&buf[..n]);
        let Some(split) = raw.windows(4).position(|w| w == b"\r\n\r\n") else { continue };
        let head = String::from_utf8_lossy(&raw[..split]).to_string();
        let length = head
            .lines()
            .find_map(|l| l.strip_prefix("Content-Length: ").and_then(|v| v.trim().parse::<usize>().ok()))
            .unwrap_or(0);
        if raw.len() >= split + 4 + length {
            break (head, raw[split + 4..split + 4 + length].to_vec());
        }
    };
    let mut request_line = head.lines().next().unwrap_or("").split_whitespace();
    let (method, target) = (request_line.next().unwrap_or(""), request_line.next().unwrap_or(""));
    if method == "GET" && target == "/fm/events" {
        let (tx, rx) = mpsc::channel::<String>();
        let header = "HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
        let hello = format!("{}\n", json!({ "type": "hello", "syncDir": mountpoint.display().to_string(), "mode": "virtual" }));
        if stream.write_all(header.as_bytes()).is_err()
            || write!(stream, "{:x}\r\n{}\r\n", hello.len(), hello).is_err()
            || stream.flush().is_err()
        {
            return;
        }
        fake.events.lock().unwrap().push(tx);
        while let Ok(line) = rx.recv() {
            if write!(stream, "{:x}\r\n{}\r\n", line.len(), line).is_err() || stream.flush().is_err() {
                break;
            }
        }
        let _ = stream.write_all(b"0\r\n\r\n");
        return;
    }
    let (status, reply) = match (method, target.split_once('?')) {
        ("GET", Some(("/vfs/children", query))) => {
            calls.children.fetch_add(1, Ordering::SeqCst);
            if fake.silent.load(Ordering::SeqCst) {
                thread::sleep(Duration::from_secs(4));
            }
            if fake.fail_children.load(Ordering::SeqCst) {
                (500, json!({ "error": "Daemon busy" }))
            } else {
                let path = query.strip_prefix("path=").map(query_decode).unwrap_or_default();
                if let Some(delay) = fake.slow_listings.get(&path) {
                    thread::sleep(*delay);
                }
                (200, json!({ "entries": fake.children.lock().unwrap().get(&path).cloned().unwrap_or_default() }))
            }
        }
        ("GET", None) if target == "/vfs/space" => (200, json!({ "space": fake.space })),
        // Large files read in parts (#516), from a cache beside the backing store
        ("POST", None) if target == "/vfs/stream" => {
            let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
            let copying = body["opener"] == json!("cp");
            let takes = *fake.stream_takes.lock().unwrap();
            thread::sleep(takes);
            let content = fake.streams.lock().unwrap().get(body["path"].as_str().unwrap_or("")).cloned();
            match content.filter(|_| !copying) {
                Some(content) => {
                    let mut opened = fake.opened.lock().unwrap();
                    opened.push(content.clone());
                    let version = format!("{:p}", Arc::as_ptr(&content));
                    (200, json!({ "ok": true, "stream": (opened.len() - 1).to_string(), "size": content.len(), "version": version }))
                }
                None => (200, json!({ "ok": true, "whole": true })),
            }
        }
        ("POST", None) if target == "/vfs/stream/read" => {
            let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
            let stream: usize = body["stream"].as_str().and_then(|s| s.parse().ok()).unwrap_or(usize::MAX);
            let n = body["offset"].as_u64().unwrap_or(0) / PART;
            fake.parts.lock().unwrap().push((stream, n));
            let content = fake.opened.lock().unwrap().get(stream).cloned().unwrap_or_default();
            let cache = backing.parent().map(|root| root.join("stream-cache")).unwrap_or_default();
            let (start, end) = (n * PART, ((n + 1) * PART).min(content.len() as u64));
            let path = cache.join(format!("{stream}-{n}"));
            let vanish = fake.vanishing.swap(false, Ordering::SeqCst);
            if fake.failing_parts.lock().unwrap().contains(&n) {
                (400, json!({ "error": "couldn't download this part", "code": "EIO" }))
            } else {
                let _ = std::fs::create_dir_all(&cache);
                if !vanish {
                    let _ = std::fs::write(&path, &content[start as usize..end as usize]);
                }
                (200, json!({ "ok": true, "path": path, "start": start, "length": end - start }))
            }
        }
        // Edits of items shared with Editor access (#635): working copies made beside the backing store, never in it
        ("POST", None) if target.starts_with("/vfs/shared/") => {
            let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
            calls.shared.lock().unwrap().push(json!({ "route": target, "body": body.clone() }));
            let work = backing.parent().map(|root| root.join("shared-work")).unwrap_or_default();
            match target {
                "/vfs/shared/write" | "/vfs/shared/create" => {
                    let _ = std::fs::create_dir_all(&work);
                    let copy = work.join(body["path"].as_str().unwrap_or("").replace('/', "_"));
                    let fresh = target.ends_with("create") || body["truncate"] == json!(true);
                    let made = if fresh || !copy.exists() {
                        std::fs::write(&copy, if fresh { &b""[..] } else { FIXTURE })
                    } else {
                        Ok(())
                    };
                    match made {
                        Ok(()) => (200, json!({ "ok": true, "path": copy })),
                        Err(err) => (400, json!({ "error": err.to_string(), "code": "EIO" })),
                    }
                }
                _ => (200, json!({ "ok": true })),
            }
        }
        // In the Shared with me folder, the daemon's edits decide; nothing of the backing store changes (#635)
        ("POST", None) if target == "/vfs/rename" && in_shared(&without_deadline(&body)) => {
            calls.renames.lock().unwrap().push(without_deadline(&body));
            (200, json!({ "ok": true }))
        }
        ("POST", None) if target == "/vfs/rename" => {
            let body = without_deadline(&body);
            calls.renames.lock().unwrap().push(body.clone());
            let (from, to) = (body["from"].as_str().unwrap_or(""), body["to"].as_str().unwrap_or(""));
            match fake_rename(backing, fake, from, to, body["noReplace"] == json!(true)) {
                Ok(()) => (200, json!({ "ok": true })),
                Err(code) => (400, json!({ "error": "Refused", "code": code })),
            }
        }
        ("POST", None) if target == "/vfs/truncate" => {
            let body = without_deadline(&body);
            let path = body["path"].as_str().unwrap_or("").to_string();
            let deadline_wrong = body.get("deadlineMs").is_some();
            let noted = if deadline_wrong { format!("{path} (deadline missing or wrong)") } else { path.clone() };
            calls.truncates.lock().unwrap().push(noted);
            match fake_truncate(backing, fake, &path) {
                Ok(()) => (200, json!({ "ok": true })),
                Err(code) => (400, json!({ "error": "Refused", "code": code })),
            }
        }
        ("POST", None) if target == "/vfs/delete" => {
            let body = without_deadline(&body);
            calls.deletes.lock().unwrap().push(body.clone());
            thread::sleep(fake.delete_delay);
            match fake_delete(backing, fake, body["path"].as_str().unwrap_or(""), body["onlyIfEmpty"] == json!(true)) {
                Ok(()) => (200, json!({ "ok": true })),
                Err(code) => (400, json!({ "error": "Refused", "code": code })),
            }
        }
        // Notices: no deadline, since they change nothing
        ("POST", None) if ["/vfs/writing", "/vfs/closed", "/vfs/refused"].contains(&target) => {
            let notices = match target {
                "/vfs/writing" => &calls.writings,
                "/vfs/closed" => &calls.closes,
                _ => &calls.refused_writes,
            };
            notices.lock().unwrap().push(serde_json::from_slice(&body).unwrap_or(Value::Null));
            (200, json!({ "ok": true }))
        }
        ("POST", None) if target == "/vfs/hydrate" => {
            let n = calls.hydrates.fetch_add(1, Ordering::SeqCst);
            let path = serde_json::from_slice::<Value>(&body).ok().and_then(|b| b["path"].as_str().map(String::from));
            thread::sleep(fake.hydrate_delay);
            match path {
                Some(path) if fake.refusals.contains_key(&path) => {
                    (400, json!({ "error": "Refused", "code": fake.refusals[&path] }))
                }
                Some(path) => {
                    // The test may be over by now (a slow download outlives a killed opener): no unwraps here
                    let staging = backing.join(format!(".proton-drive-tmp-hydrate-{n}"));
                    let placed = std::fs::write(&staging, FIXTURE).and_then(|_| std::fs::rename(&staging, backing.join(&path)));
                    match placed {
                        Ok(()) => (200, json!({ "ok": true })),
                        Err(err) => (400, json!({ "error": err.to_string(), "code": "EIO" })),
                    }
                }
                None => (400, json!({ "error": "Missing path", "code": "EIO" })),
            }
        }
        _ => (404, json!({ "error": "Not found" })),
    };
    let payload = reply.to_string();
    let _ = write!(
        stream,
        "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    );
}

/// A change's body as the test checks it: the helper's deadline (which must be 55 s from now) taken out, or
/// left in, marked, when it is missing or wrong, so the test's comparison fails.
fn without_deadline(raw: &[u8]) -> Value {
    let mut body: Value = serde_json::from_slice(raw).unwrap_or(Value::Null);
    let now_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
    let deadline = body.as_object_mut().and_then(|b| b.remove("deadlineMs")).and_then(|d| d.as_u64());
    // The helper's 60 s, less the margin it leaves for a change that starts just in time to finish
    if !deadline.is_some_and(|d| d > now_ms + 50_000 && d <= now_ms + 55_000) {
        body["deadlineMs"] = json!(format!("missing or wrong: {deadline:?}"));
    }
    body
}

fn split_path(path: &str) -> (&str, &str) {
    path.rsplit_once('/').unwrap_or(("", path))
}

/// Whether the fake's listings or the backing store have something at `path`.
fn fake_has(backing: &Path, children: &HashMap<String, Vec<Value>>, path: &str) -> bool {
    let (parent, name) = split_path(path);
    backing.join(path).symlink_metadata().is_ok()
        || children.get(parent).is_some_and(|entries| entries.iter().any(|e| e["name"] == name))
}

// The daemon's rename as far as the tests need it: the local copy moves, and so does the listing entry
fn fake_rename(backing: &Path, fake: &Fake, from: &str, to: &str, no_replace: bool) -> Result<(), &'static str> {
    let mut children = fake.children.lock().unwrap();
    if !fake_has(backing, &children, from) {
        return Err("ENOENT");
    }
    if no_replace && fake_has(backing, &children, to) {
        return Err("EEXIST");
    }
    if let Some(code) = fake.rename_refusals.get(from) {
        return Err(code);
    }
    if fake.exdev_while_online.iter().any(|f| f == from) && backing.join(from).symlink_metadata().is_err() {
        return Err("EXDEV");
    }
    if backing.join(from).symlink_metadata().is_ok() {
        let target = backing.join(to);
        std::fs::create_dir_all(target.parent().unwrap()).map_err(|_| "EIO")?;
        std::fs::rename(backing.join(from), target).map_err(|_| "EIO")?;
    }
    let ((from_parent, from_name), (to_parent, to_name)) = (split_path(from), split_path(to));
    let moved = children.get_mut(from_parent).and_then(|entries| {
        let at = entries.iter().position(|e| e["name"] == from_name)?;
        Some(entries.remove(at))
    });
    if let Some(mut entry) = moved {
        entry["name"] = json!(to_name);
        let entries = children.entry(to_parent.to_string()).or_default();
        entries.retain(|e| e["name"] != to_name);
        entries.push(entry);
    }
    let under: Vec<String> =
        children.keys().filter(|k| k.starts_with(&format!("{from}/")) || *k == from).cloned().collect();
    for key in under {
        let entries = children.remove(&key).unwrap();
        children.insert(format!("{to}{}", &key[from.len()..]), entries);
    }
    Ok(())
}

// The daemon's truncate: an online-only file listed here gets an empty local file, parents and all
fn fake_truncate(backing: &Path, fake: &Fake, path: &str) -> Result<(), &'static str> {
    let children = fake.children.lock().unwrap();
    if backing.join(path).symlink_metadata().is_ok() {
        return Err("EEXIST");
    }
    let (parent, name) = split_path(path);
    let listed = children.get(parent).is_some_and(|e| e.iter().any(|e| e["name"] == name && e["type"] == "file"));
    if !listed {
        return Err("ENOENT");
    }
    let target = backing.join(path);
    std::fs::create_dir_all(target.parent().unwrap()).map_err(|_| "EIO")?;
    std::fs::File::create_new(&target).map(|_| ()).map_err(|_| "EIO")
}

// The daemon's delete: the local copy and the listing entry go; with onlyIfEmpty, only a folder holding nothing
fn fake_delete(backing: &Path, fake: &Fake, path: &str, only_if_empty: bool) -> Result<(), &'static str> {
    let mut children = fake.children.lock().unwrap();
    if !fake_has(backing, &children, path) {
        return Err("ENOENT");
    }
    let local = backing.join(path);
    if only_if_empty {
        let local_items = std::fs::read_dir(&local).map(|d| d.count()).unwrap_or(0);
        if local_items > 0 || children.get(path).is_some_and(|entries| !entries.is_empty()) {
            return Err("ENOTEMPTY");
        }
    }
    let removed = match local.symlink_metadata() {
        Ok(meta) if meta.is_dir() => std::fs::remove_dir_all(&local),
        Ok(_) => std::fs::remove_file(&local),
        Err(_) => Ok(()),
    };
    removed.map_err(|_| "EIO")?;
    let (parent, name) = split_path(path);
    if let Some(entries) = children.get_mut(parent) {
        entries.retain(|e| e["name"] != name);
    }
    children.retain(|k, _| k != path && !k.starts_with(&format!("{path}/")));
    Ok(())
}

fn mounted(mountpoint: &Path) -> bool {
    let mounts = std::fs::read_to_string("/proc/self/mounts").unwrap_or_default();
    let wanted = mountpoint.to_str().unwrap();
    mounts.lines().any(|l| l.split(' ').nth(1) == Some(wanted))
}

fn fusermount(args: &[&str], mountpoint: &Path) -> bool {
    Command::new("fusermount3")
        .args(args)
        .arg(mountpoint)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

/// Linux's `sockaddr_un.sun_path` holds 108 bytes including the trailing NUL, so a bound Unix socket path must fit in
/// 107 bytes.
const MAX_UNIX_SOCKET_PATH: usize = 107;

/// Picks a bindable Unix socket path for one test harness. Uses `root/control.sock` when it fits within Linux's
/// `sun_path` limit; otherwise falls back to a short private directory under `/tmp` so a long `TMPDIR` never makes
/// `UnixListener::bind` panic (#249). Returns `(socket_path, fallback_dir_to_clean_up)`.
fn socket_path_for(root: &Path, pid: u32, id: usize) -> (PathBuf, Option<PathBuf>) {
    let in_root = root.join("control.sock");
    if in_root.as_os_str().as_bytes().len() <= MAX_UNIX_SOCKET_PATH {
        return (in_root, None);
    }
    let dir = PathBuf::from(format!("/tmp/pdvfs-{pid}-{id}"));
    (dir.join("c.sock"), Some(dir))
}

/// One test's temp dirs, fake daemon and mounted helper. Dropping it unmounts (lazily if it must), reaps the helper
/// and removes the temp dirs, but never while anything is still mounted there.
struct Harness {
    root: PathBuf,
    mountpoint: PathBuf,
    backing: PathBuf,
    socket: PathBuf,
    socket_dir: Option<PathBuf>,
    daemon: Option<FakeDaemon>,
    helper: Option<Child>,
    /// Starts the helper with --shared-work, beside the backing store, as the daemon does (#635)
    editing: bool,
    /// Whether the helper reads large files in parts (#516)
    streaming: bool,
}

impl Harness {
    fn new() -> Harness {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let pid = std::process::id();
        let id = NEXT.fetch_add(1, Ordering::SeqCst);
        let root = std::env::temp_dir().join(format!("protondrive-vfs-test-{pid}-{id}"));
        let _ = std::fs::remove_dir_all(&root);
        let (mountpoint, backing) = (root.join("mnt"), root.join("backing"));
        std::fs::create_dir_all(&mountpoint).unwrap();
        std::fs::create_dir_all(&backing).unwrap();
        let (socket, socket_dir) = socket_path_for(&root, pid, id);
        if let Some(dir) = &socket_dir {
            let _ = std::fs::remove_dir_all(dir);
            std::fs::DirBuilder::new().mode(0o700).create(dir).unwrap();
        }
        Harness { root, mountpoint, backing, socket, socket_dir, daemon: None, helper: None, editing: false, streaming: false }
    }

    fn start_daemon(&mut self, children: HashMap<&str, Vec<Value>>) {
        self.start_fake(Fake::new(children));
    }

    fn start_fake(&mut self, fake: Fake) {
        self.daemon = Some(FakeDaemon::start(&self.socket, &self.backing, &self.mountpoint, fake));
    }

    fn daemon(&self) -> &FakeDaemon {
        self.daemon.as_ref().unwrap()
    }

    fn stderr(&self) -> String {
        std::fs::read_to_string(self.root.join("helper.log")).unwrap_or_default()
    }

    fn mount(&mut self) {
        let log = std::fs::File::create(self.root.join("helper.log")).unwrap();
        self.mount_with_stderr(Stdio::from(log));
    }

    /// Mounts with the helper's stderr going where given (its log, normally)
    fn mount_with_stderr(&mut self, stderr: Stdio) {
        let mut command = Command::new(env!("CARGO_BIN_EXE_protondrive-vfs"));
        command.arg("--mountpoint").arg(&self.mountpoint).arg("--backing").arg(&self.backing).arg("--socket").arg(&self.socket);
        if self.streaming {
            command.arg("--stream-cache").arg(self.root.join("stream-cache"));
        }
        if self.editing {
            command.arg("--shared-work").arg(self.root.join("shared-work"));
        }
        let helper = command
            .stdout(Stdio::null())
            .stderr(stderr)
            .spawn()
            .unwrap();
        self.helper = Some(helper);
        let started = Instant::now();
        while !mounted(&self.mountpoint) {
            if let Some(status) = self.helper.as_mut().unwrap().try_wait().unwrap() {
                panic!("the helper exited with {status} before mounting: {}", self.stderr());
            }
            assert!(started.elapsed() < LIMIT, "the helper never mounted: {}", self.stderr());
            thread::sleep(Duration::from_millis(20));
        }
        // It is in the mount table before the helper and the kernel are done agreeing on it, and an unmount in between is
        // a mount that failed (#751). The kernel holds this question until they are
        std::fs::metadata(&self.mountpoint).unwrap();
    }

    fn path(&self, rel: &str) -> PathBuf {
        self.mountpoint.join(rel)
    }

    /// Unmounts as the user's eject does, and gives the helper's exit status.
    fn eject(&mut self) -> ExitStatus {
        let started = Instant::now();
        // The desktop looks at a drive that has just been mounted, which keeps it busy for a moment (#751)
        while !fusermount(&["-u"], &self.mountpoint) {
            assert!(started.elapsed() < LIMIT, "fusermount3 -u failed");
            thread::sleep(Duration::from_millis(20));
        }
        let helper = self.helper.as_mut().unwrap();
        loop {
            if let Some(status) = helper.try_wait().unwrap() {
                self.helper = None;
                return status;
            }
            assert!(started.elapsed() < LIMIT, "the helper didn't exit after the unmount");
            thread::sleep(Duration::from_millis(20));
        }
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        for _ in 0..5 {
            if !mounted(&self.mountpoint) {
                break;
            }
            if !fusermount(&["-u"], &self.mountpoint) {
                fusermount(&["-u", "-z"], &self.mountpoint);
            }
            thread::sleep(Duration::from_millis(100));
        }
        if let Some(mut helper) = self.helper.take() {
            let started = Instant::now();
            while helper.try_wait().ok().flatten().is_none() && started.elapsed() < Duration::from_secs(5) {
                thread::sleep(Duration::from_millis(20));
            }
            let _ = helper.kill();
            let _ = helper.wait();
        }
        self.daemon = None;
        if let Some(dir) = &self.socket_dir {
            let _ = std::fs::remove_dir_all(dir);
        }
        if !mounted(&self.mountpoint) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }
}

/// Runs a command with a time limit, so a hung mount fails the test instead of hanging it.
fn run(command: &mut Command) -> Output {
    let child = command.stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let pid = child.id();
    thread::spawn(move || {
        let _ = tx.send(child.wait_with_output());
    });
    match rx.recv_timeout(LIMIT) {
        Ok(output) => output.unwrap(),
        Err(_) => {
            unsafe { libc::kill(pid as i32, libc::SIGKILL) };
            panic!("{command:?} took over {LIMIT:?}");
        }
    }
}

fn ls(dir: &Path) -> Vec<String> {
    let output = run(Command::new("ls").arg("-A").arg(dir));
    assert!(output.status.success(), "ls {dir:?}: {}", String::from_utf8_lossy(&output.stderr));
    let mut names: Vec<String> = String::from_utf8(output.stdout).unwrap().lines().map(String::from).collect();
    names.sort();
    names
}

fn errno_of_open(path: &Path, flags: i32) -> Option<i32> {
    let path = CString::new(path.as_os_str().as_bytes()).unwrap();
    let fd = unsafe { libc::open(path.as_ptr(), flags) };
    if fd >= 0 {
        unsafe { libc::close(fd) };
        return None;
    }
    std::io::Error::last_os_error().raw_os_error()
}

#[test]
fn ls_shows_local_and_online_only_entries_without_temp_files() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    std::fs::write(h.backing.join("local.txt"), b"local").unwrap();
    std::fs::write(h.backing.join(".proton-drive-tmp-hydrate-1234"), b"partial").unwrap();
    std::fs::create_dir(h.backing.join("Shared")).unwrap();
    std::fs::write(h.backing.join("Shared/inner.txt"), b"inner").unwrap();
    std::fs::write(h.backing.join("Shared/.proton-drive-tmp-99-1-x"), b"partial").unwrap();
    h.start_daemon(HashMap::from([
        (
            "",
            vec![
                file("local.txt", 999),
                file("photo.jpg", 123_456),
                folder("Docs"),
                folder("Shared"),
                folder("a+b é"),
                file(".proton-drive-tmp-remote", 1),
            ],
        ),
        ("Shared", vec![file("more.pdf", 10), file("inner.txt", 77)]),
        ("a+b é", vec![file("deep.txt", 5)]),
    ]));
    h.mount();

    assert_eq!(ls(&h.mountpoint), [".xdg-volume-info", "Docs", "Shared", "a+b é", "local.txt", "photo.jpg"]);
    assert_eq!(ls(&h.path("Shared")), ["inner.txt", "more.pdf"]);
    assert_eq!(ls(&h.path("a+b é")), ["deep.txt"]);
    assert_eq!(std::fs::metadata(h.path("local.txt")).unwrap().len(), 5, "the local copy wins");
    for temp in [".proton-drive-tmp-hydrate-1234", "Shared/.proton-drive-tmp-99-1-x"] {
        let missing = std::fs::metadata(h.path(temp)).unwrap_err();
        assert_eq!(missing.kind(), std::io::ErrorKind::NotFound, "{temp}");
    }
    let info = run(Command::new("cat").arg(h.path(".xdg-volume-info")));
    assert_eq!(info.stdout, b"[Volume Info]\nName=Proton Drive\n");
    assert_eq!(h.daemon().hydrate_calls(), 0);
}

#[test]
fn stat_of_an_online_only_file_shows_its_remote_size() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    h.start_daemon(HashMap::from([("", vec![file("photo.jpg", 123_456), folder("Docs")])]));
    h.mount();

    let photo = std::fs::metadata(h.path("photo.jpg")).unwrap();
    assert!(photo.is_file());
    assert_eq!(photo.len(), 123_456);
    assert_eq!(photo.blocks(), 0);
    assert_eq!(photo.mode() & 0o777, 0o644);
    assert_eq!(photo.uid(), unsafe { libc::getuid() });
    let docs = std::fs::metadata(h.path("Docs")).unwrap();
    assert!(docs.is_dir());
    assert_eq!(docs.mode() & 0o777, 0o755);
    assert_eq!(h.daemon().hydrate_calls(), 0);
}

#[test]
fn cat_of_an_online_only_file_downloads_it_once() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    h.start_daemon(HashMap::from([("", vec![file("report.txt", FIXTURE.len() as u64)])]));
    h.mount();

    let first = run(Command::new("cat").arg(h.path("report.txt")));
    assert!(first.status.success(), "cat: {}", String::from_utf8_lossy(&first.stderr));
    assert_eq!(first.stdout, FIXTURE);
    assert_eq!(h.daemon().hydrate_calls(), 1);
    assert_eq!(std::fs::read(h.backing.join("report.txt")).unwrap(), FIXTURE);
    // Now it is local: it opens without another download
    assert_eq!(run(Command::new("cat").arg(h.path("report.txt"))).stdout, FIXTURE);
    assert_eq!(h.daemon().hydrate_calls(), 1);
}

#[test]
fn a_noatime_open_of_an_online_only_file_is_refused_without_a_download() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    h.start_daemon(HashMap::from([("", vec![file("photo.jpg", 123_456)])]));
    h.mount();

    assert_eq!(errno_of_open(&h.path("photo.jpg"), libc::O_RDONLY | libc::O_NOATIME), Some(libc::EACCES));
    // A thumbnailer is refused too: a shell exec'd under a thumbnailer's name (comm comes from the name it is run by)
    // opens the file itself. Not cat, which may be a multicall binary that won't run under another name, and a
    // symlink rather than a copy, which a parallel test's fork could hold open for writing (ETXTBSY)
    let thumbnailer = h.root.join("gnome-thumbnail-factory");
    std::os::unix::fs::symlink(std::fs::canonicalize("/bin/sh").unwrap(), &thumbnailer).unwrap();
    let refused = run(Command::new(&thumbnailer).args(["-c", "exec 3< \"$1\"", "sh"]).arg(h.path("photo.jpg")));
    assert!(!refused.status.success());
    let stderr = String::from_utf8_lossy(&refused.stderr);
    assert!(stderr.contains("Permission denied"), "{stderr}");
    assert_eq!(h.daemon().hydrate_calls(), 0);
}

#[test]
fn unmounting_ends_the_helper_with_exit_code_0() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    h.start_daemon(HashMap::new());
    h.mount();

    let status = h.eject();
    assert_eq!(status.code(), Some(0), "helper stderr: {}", h.stderr());
    assert!(!mounted(&h.mountpoint));
}

#[test]
fn mounts_as_protondrive_with_the_drives_options() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    h.mount();

    let mounts = std::fs::read_to_string("/proc/self/mounts").unwrap();
    let wanted = h.mountpoint.to_str().unwrap();
    let line = mounts.lines().find(|l| l.split(' ').nth(1) == Some(wanted)).unwrap();
    let fields: Vec<&str> = line.split(' ').collect();
    assert_eq!((fields[0], fields[2]), ("protondrive", "fuse.protondrive"), "{line}");
    let options: Vec<&str> = fields[3].split(',').collect();
    assert!(options.contains(&"noatime") && options.contains(&"default_permissions"), "{line}");
    assert!(!options.contains(&"allow_other"), "{line}");
    // Free space is the backing store's
    let (drive, backing) = (statvfs(&h.mountpoint), statvfs(&h.backing));
    assert_eq!((drive.f_blocks, drive.f_bsize, drive.f_frsize), (backing.f_blocks, backing.f_bsize, backing.f_frsize));
}

// #181, #295: Disk Usage and df show the account's storage, and its free space as what is available, even when this
// computer has less room (the guard keeps its disk from filling)
#[test]
fn the_drive_reports_the_accounts_storage() {
    if !enabled() || !has_room(LOCAL_RESERVE_BYTES_FOR_TESTS) {
        return;
    }
    let mut h = Harness::new();
    let backing = statvfs(&h.backing);
    let block = backing.f_frsize;
    let local_free = backing.f_bavail * block;
    // A quota bigger than the local disk's room, nearly all of it free
    let max = local_free * 4 + 1_000_000_000;
    let used = 2_000_000_000;
    h.start_fake(Fake::new(HashMap::new()).with_space(used, max));
    h.mount();
    // The helper asks for it on its own thread as it starts: wait for it to be in
    let deadline = Instant::now() + Duration::from_secs(10);
    let drive = loop {
        let drive = statvfs(&h.mountpoint);
        if drive.f_blocks != backing.f_blocks || Instant::now() > deadline {
            break drive;
        }
        thread::sleep(Duration::from_millis(100));
    };
    let near = |bytes: u64, want: u64| bytes.abs_diff(want) < block * 2;
    assert!(near(drive.f_blocks * block, max), "total {}", drive.f_blocks * block);
    let used_bytes = drive.f_blocks.saturating_sub(drive.f_bfree) * block;
    assert!(near(used_bytes, used), "used {used_bytes}");
    let (free, available) = (drive.f_bfree * block, drive.f_bavail * block);
    assert!(near(free, max.saturating_sub(used)) && near(available, max.saturating_sub(used)), "free {free}, available {available}");
    assert!(available > local_free, "available {available}: the cloud's, not this computer's {local_free}");
}

// #295: what is written through the drive lands on this computer before it uploads, so a write that would leave the
// system disk with less than 5 GB is refused (here by growing a file sparsely past the disk's room), and nothing
// that was there is touched
#[test]
fn a_write_that_would_leave_the_system_disk_under_5_gb_is_refused() {
    if !enabled() || !has_room(LOCAL_RESERVE_BYTES_FOR_TESTS) {
        return;
    }
    let mut h = Harness::new();
    h.start_daemon(HashMap::new());
    h.mount();

    std::fs::write(h.path("a.txt"), b"hello").unwrap();
    // The helper hears of a close a moment after it: opened again before that, both would be one write session (#756)
    until("the first close reaching the daemon", || h.daemon().closes().len() == 1);
    let file = std::fs::OpenOptions::new().read(true).write(true).open(h.path("a.txt")).unwrap();
    let backing = statvfs(&h.backing);
    let local_free = backing.f_bavail * backing.f_frsize;
    let errno = |result: std::io::Result<()>| result.err().and_then(|err| err.raw_os_error());
    // By ftruncate, by a write past the end, and by truncate(2) on its path
    assert_eq!(errno(file.set_len(local_free)), Some(libc::ENOSPC));
    assert_eq!(errno(file.write_all_at(b"x", local_free)), Some(libc::ENOSPC));
    assert_eq!(errno(run_truncate(&h.path("a.txt"), local_free)), Some(libc::ENOSPC));
    assert_eq!(std::fs::read(h.backing.join("a.txt")).unwrap(), b"hello");
    assert_eq!(std::fs::metadata(h.path("a.txt")).unwrap().len(), 5);
    // Logged, for whoever wonders why with so much free space shown, but not once per refusal
    let logged = h.stderr().matches("refused a write that would leave the system disk").count();
    assert_eq!(logged, 1, "{}", h.stderr());
    // And the daemon hears of it as the log does, once, with what was asked and what the disk had (#299): the first
    // refusal, by ftruncate, asked for all but the file's 5 bytes
    until("the refusal reaching the daemon", || !h.daemon().refused_writes().is_empty());
    let refused = h.daemon().refused_writes();
    assert_eq!(refused.len(), 1, "{refused:?}");
    let (needed, available) = (refused[0]["needed"].as_u64(), refused[0]["available"].as_u64());
    assert_eq!(needed, Some(local_free - 5), "{refused:?}");
    // Refused, so what it had was short of the asked bytes and the reserve
    assert!(available.is_some_and(|available| available < local_free - 5 + 5_000_000_000), "{refused:?}");
    // An overwrite in place always goes through
    file.write_all_at(b"HELLO", 0).unwrap();
    assert_eq!(std::fs::read(h.backing.join("a.txt")).unwrap(), b"HELLO");
    // As each writer closes it, the daemon hears (#64): the first made it, so replaced it; the second's growths were
    // refused, so it may be cut short
    drop(file);
    until("the second close reaching the daemon", || h.daemon().closes().len() == 2);
    let closed = |refused: bool, replaced: bool| json!({ "path": "a.txt", "refused": refused, "replaced": replaced });
    assert_eq!(h.daemon().closes(), [closed(false, true), closed(true, false)]);
}

/// truncate(2) by path, as truncate(1) without an open file does.
fn run_truncate(path: &Path, size: u64) -> std::io::Result<()> {
    let path = c_path(path);
    match errno_of(unsafe { libc::truncate(path.as_ptr(), size as libc::off_t) }) {
        None => Ok(()),
        Some(errno) => Err(std::io::Error::from_raw_os_error(errno)),
    }
}

fn statvfs(path: &Path) -> libc::statvfs {
    let path = CString::new(path.as_os_str().as_bytes()).unwrap();
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    assert_eq!(unsafe { libc::statvfs(path.as_ptr(), &mut st) }, 0);
    st
}

#[test]
fn a_mount_that_fails_exits_with_code_2() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    let (backing, socket) = (h.backing.clone(), h.socket.clone());
    let helper = |mountpoint: &Path| {
        run(Command::new(env!("CARGO_BIN_EXE_protondrive-vfs"))
            .arg("--mountpoint")
            .arg(mountpoint)
            .arg("--backing")
            .arg(&backing)
            .arg("--socket")
            .arg(&socket))
    };
    assert_eq!(helper(&h.root.join("missing")).status.code(), Some(2));
    h.mount();
    let second = helper(&h.mountpoint);
    assert_eq!(second.status.code(), Some(2), "{}", String::from_utf8_lossy(&second.stderr));
    assert!(h.helper.as_mut().unwrap().try_wait().unwrap().is_none(), "the first helper keeps serving");
}

#[test]
fn without_the_daemon_local_entries_keep_working() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    std::fs::write(h.backing.join("local.txt"), b"local").unwrap();
    h.mount();

    let started = Instant::now();
    assert_eq!(ls(&h.mountpoint), [".xdg-volume-info", "local.txt"]);
    assert_eq!(run(Command::new("cat").arg(h.path("local.txt"))).stdout, b"local");
    assert!(started.elapsed() < Duration::from_secs(2), "took {:?}", started.elapsed());
}

// #803: opening Shared with me while the daemon was too busy to answer for 3 s said that the folder was deleted
#[test]
fn a_daemon_too_busy_to_answer_takes_nothing_online_only_out_of_the_drive() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    let shared = json!({ "name": "Shared with me", "type": "folder", "size": 0, "mtimeMs": 0, "shared": true });
    h.start_daemon(HashMap::from([("", vec![shared, folder("Docs"), file("film.mp4", 9)]), ("Docs", vec![file("a.txt", 5)])]));
    h.mount();
    let all = [".xdg-volume-info", "Docs", "Shared with me", "film.mp4"];
    assert_eq!(ls(&h.mountpoint), all);
    assert_eq!(ls(&h.path("Docs")), ["a.txt"]);

    h.daemon().fake.silent.store(true, Ordering::SeqCst);
    std::thread::sleep(Duration::from_millis(1100)); // past what the helper and the kernel keep
    assert!(ls(&h.path("Shared with me")).is_empty(), "it opens");
    assert_eq!(ls(&h.mountpoint), all);
    assert_eq!(ls(&h.path("Docs")), ["a.txt"]);
    assert_eq!(std::fs::metadata(h.path("film.mp4")).unwrap().len(), 9);
}

// Final review M-1: with no daemon, every listing logs that it shows local files only; with stderr unwritable (a full
// disk under vfs.log) that write fails, and eprintln! panicked the session thread, ending the drive (exit 101)
#[test]
fn an_unwritable_log_never_takes_the_drive_down() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    std::fs::write(h.backing.join("local.txt"), b"local").unwrap();
    let full = std::fs::OpenOptions::new().write(true).open("/dev/full").unwrap();
    h.mount_with_stderr(Stdio::from(full));

    for _ in 0..3 {
        assert_eq!(ls(&h.mountpoint), [".xdg-volume-info", "local.txt"]);
        assert_eq!(run(Command::new("cat").arg(h.path("local.txt"))).stdout, b"local");
    }
    // The daemon comes up, and refuses to download an online-only file: that failure is logged too, after the reply
    h.start_fake(Fake::new(HashMap::from([("", vec![file("remote.txt", 5)])])).refusing("remote.txt", "EIO"));
    thread::sleep(Duration::from_millis(1100)); // the listing cached without the daemon goes stale
    assert_eq!(errno_of_open(&h.path("remote.txt"), libc::O_RDONLY), Some(libc::EIO));
    assert_eq!(h.daemon().hydrate_calls(), 1);
    assert_eq!(ls(&h.mountpoint), [".xdg-volume-info", "local.txt", "remote.txt"]);
    assert!(h.helper.as_mut().unwrap().try_wait().unwrap().is_none(), "the helper is still serving");
    assert_eq!(h.eject().code(), Some(0));
}

#[test]
fn a_download_bigger_than_its_listed_size_reads_whole_the_first_time() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    // The daemon lists a file without a claimed size as 0
    h.start_daemon(HashMap::from([("", vec![file("zero.txt", 0), file("short.txt", 5)])]));
    h.mount();

    for name in ["zero.txt", "short.txt"] {
        // The kernel now holds the listed size
        assert!(std::fs::metadata(h.path(name)).unwrap().len() < FIXTURE.len() as u64);
        let first = run(Command::new("cat").arg(h.path(name)));
        assert_eq!(String::from_utf8_lossy(&first.stdout), String::from_utf8_lossy(FIXTURE), "{name}");
    }
}

/// A large file's content: `size` bytes that differ by place and by version
fn film(size: usize, version: u8) -> Arc<Vec<u8>> {
    Arc::new((0..size).map(|i| ((i / 7) as u8).wrapping_mul(31) ^ (i >> 16) as u8 ^ version).collect())
}

/// A mounted drive whose film.mkv, online-only, is read in parts (#516)
fn streaming_harness(content: &Arc<Vec<u8>>) -> Harness {
    let mut h = Harness::new();
    h.streaming = true;
    let mut fake = Fake::new(HashMap::from([("", vec![file("film.mkv", content.len() as u64)])]));
    fake.streams = Mutex::new(HashMap::from([("film.mkv".to_string(), content.clone())]));
    h.start_fake(fake);
    h.mount();
    h
}

fn parts_asked(h: &Harness) -> Vec<(usize, u64)> {
    h.daemon().fake.parts.lock().unwrap().clone()
}

#[test]
fn a_file_opened_the_moment_its_download_ends_is_there() {
    if !enabled() {
        return;
    }
    const FILES: usize = 60;
    let names: Vec<String> = (0..FILES).map(|n| format!("notes-{n}.txt")).collect();
    let mut h = Harness::new();
    let listed = names.iter().map(|name| file(name, FIXTURE.len() as u64)).collect();
    h.start_fake(Fake::new(HashMap::from([("", listed)])).slow(Duration::ZERO));
    h.mount();
    let mut failed = Vec::new();
    for name in &names {
        let path = h.path(name);
        let downloaded = AtomicBool::new(false);
        thread::scope(|scope| {
            let others: Vec<_> = (0..3)
                .map(|_| {
                    scope.spawn(|| {
                        while !downloaded.load(Ordering::SeqCst) {
                            std::fs::metadata(&path)?;
                            drop(std::fs::File::open(&path)?);
                        }
                        std::io::Result::Ok(())
                    })
                })
                .collect();
            let first = std::fs::read(&path);
            downloaded.store(true, Ordering::SeqCst);
            failed.extend(first.err().map(|err| format!("{name}: {err}")));
            failed.extend(others.into_iter().filter_map(|o| o.join().unwrap().err()).map(|err| format!("{name}: {err}")));
        });
    }
    assert!(failed.is_empty(), "{} failed: {failed:?}", failed.len());
}

#[test]
fn a_large_file_is_read_in_parts_and_stays_online_only() {
    if !enabled() {
        return;
    }
    let content = film(3 * PART as usize + 1234, 0);
    let h = streaming_harness(&content);
    let path = h.path("film.mkv");

    let head = run(Command::new("head").arg("-c").arg("100").arg(&path));
    assert!(head.stdout == content[..100], "{}", String::from_utf8_lossy(&head.stderr));
    assert_eq!(parts_asked(&h), [(0, 0)], "the first bytes take one part");

    let film = std::fs::File::open(&path).unwrap();
    assert_eq!(film.metadata().unwrap().len(), content.len() as u64);
    let mut middle = [0u8; 4000];
    film.read_exact_at(&mut middle, 2 * PART - 2000).unwrap();
    assert!(middle == content[2 * PART as usize - 2000..][..4000], "across two parts");
    assert_eq!(parts_asked(&h)[1..], [(1, 1), (1, 2)]);
    drop(film);

    assert!(run(Command::new("cat").arg(&path)).stdout == *content, "the whole of it");
    assert_eq!(h.daemon().hydrate_calls(), 0);
    assert_eq!(std::fs::read_dir(&h.backing).unwrap().count(), 0, "nothing in the backing store");
}

#[test]
fn a_program_that_copies_files_gets_the_whole_checked_download() {
    if !enabled() {
        return;
    }
    let content = film(2 * PART as usize, 0);
    let h = streaming_harness(&content);
    let copy = h.root.join("copy");
    assert!(run(Command::new("cp").arg(h.path("film.mkv")).arg(&copy)).status.success());
    assert_eq!(std::fs::read(&copy).unwrap(), FIXTURE, "what the download placed");
    assert_eq!(h.daemon().hydrate_calls(), 1);
    assert_eq!(parts_asked(&h), []);
}

#[test]
fn a_file_playing_in_parts_can_be_copied_meanwhile_and_plays_on() {
    if !enabled() {
        return;
    }
    let content = film(3 * PART as usize, 0);
    let h = streaming_harness(&content);
    let playing = std::fs::File::open(h.path("film.mkv")).unwrap();
    let mut bytes = [0u8; 4000];
    playing.read_exact_at(&mut bytes, 0).unwrap();
    assert!(bytes == content[..4000]);

    let copy = h.root.join("copy");
    assert!(run(Command::new("cp").arg(h.path("film.mkv")).arg(&copy)).status.success());
    assert_eq!(std::fs::read(&copy).unwrap(), FIXTURE, "what the download placed");
    assert_eq!(h.daemon().hydrate_calls(), 1);
    assert!(h.backing.join("film.mkv").exists(), "and it stays on this computer");

    playing.read_exact_at(&mut bytes, 2 * PART).unwrap();
    assert!(bytes == content[2 * PART as usize..][..4000], "a part nobody had read yet");
}

#[test]
fn a_part_that_cant_be_had_is_a_read_error_and_the_rest_still_reads() {
    if !enabled() {
        return;
    }
    let content = film(3 * PART as usize, 0);
    let h = streaming_harness(&content);
    h.daemon().fake.failing_parts.lock().unwrap().push(1);
    let film = std::fs::File::open(h.path("film.mkv")).unwrap();
    let mut buf = vec![0u8; 5000];
    let failed = film.read_at(&mut buf, PART + 10).unwrap_err();
    assert_eq!(failed.raw_os_error(), Some(libc::EIO));
    // Half in a good part, half in a bad one: an error too, never a short read an app takes for the end
    assert_eq!(film.read_at(&mut buf, PART - 100).unwrap_err().raw_os_error(), Some(libc::EIO));
    film.read_exact_at(&mut buf, 2 * PART).unwrap();
    assert!(buf == content[2 * PART as usize..][..5000]);
    h.daemon().fake.failing_parts.lock().unwrap().clear();
    film.read_exact_at(&mut buf, PART + 10).unwrap();
    assert!(buf == content[PART as usize + 10..][..5000], "and it reads once the part comes");
    assert_eq!(h.stderr().matches("couldn't read a part of a file").count(), 1, "{}", h.stderr());
}

#[test]
fn a_part_gone_before_it_is_opened_is_asked_for_again() {
    if !enabled() {
        return;
    }
    let content = film(PART as usize, 0);
    let h = streaming_harness(&content);
    h.daemon().fake.vanishing.store(true, Ordering::SeqCst);
    // One read of the app's own: some versions of cat try again by themselves
    let mut buf = vec![0u8; 5000];
    std::fs::File::open(h.path("film.mkv")).unwrap().read_exact_at(&mut buf, 10).unwrap();
    assert!(buf == content[10..][..5000]);
    assert_eq!(parts_asked(&h), [(0, 0), (0, 0)]);
}

#[test]
fn an_open_reads_one_version_and_a_newer_one_never_mixes_with_it() {
    if !enabled() {
        return;
    }
    let (old, new) = (film(3 * PART as usize, 0), film(2 * PART as usize + 77, 0x55));
    let h = streaming_harness(&old);
    let path = h.path("film.mkv");
    let first = std::fs::File::open(&path).unwrap();
    let mut buf = vec![0u8; 3000];
    first.read_exact_at(&mut buf, 0).unwrap();

    // Changed elsewhere, with the first still open
    h.daemon().fake.streams.lock().unwrap().insert("film.mkv".into(), new.clone());
    h.daemon().set_children("", vec![file("film.mkv", new.len() as u64)]);
    let second = std::fs::File::open(&path).unwrap();
    for at in [0, PART - 1000, PART + 5000, 0] {
        first.read_exact_at(&mut buf, at).unwrap();
        assert!(buf == old[at as usize..][..3000], "the first open at {at}");
        second.read_exact_at(&mut buf, at).unwrap();
        assert!(buf == new[at as usize..][..3000], "the second open at {at}");
    }
    assert_eq!(second.metadata().unwrap().len(), new.len() as u64);

    // Downloaded whole meanwhile, to be changed: what an app reads and saves there is that file's, and the first still
    // reads its own
    let mut local = std::fs::OpenOptions::new().read(true).append(true).open(&path).unwrap();
    first.read_exact_at(&mut buf, 0).unwrap();
    assert!(buf == old[..3000]);
    local.write_all(b"added").unwrap();
    let whole = [FIXTURE, b"added"].concat();
    assert_eq!(std::fs::read(&path).unwrap(), whole);
    assert_eq!(std::fs::read(h.backing.join("film.mkv")).unwrap(), whole);
    first.read_exact_at(&mut buf, 2 * PART).unwrap();
    assert!(buf == old[2 * PART as usize..][..3000]);
}

/// A file mapped into memory, as some programs read and write large files
struct Mapped {
    at: *mut libc::c_void,
    len: usize,
}

impl Mapped {
    fn new(file: &std::fs::File, len: usize, writable: bool) -> Mapped {
        let protection = if writable { libc::PROT_READ | libc::PROT_WRITE } else { libc::PROT_READ };
        let fd = std::os::fd::AsRawFd::as_raw_fd(file);
        // SAFETY: a new mapping of an open file, unmapped when this goes
        let at = unsafe { libc::mmap(std::ptr::null_mut(), len, protection, libc::MAP_SHARED, fd, 0) };
        assert_ne!(at, libc::MAP_FAILED, "mmap: {}", std::io::Error::last_os_error());
        Mapped { at, len }
    }

    fn read(&self, offset: usize, len: usize) -> Vec<u8> {
        assert!(offset + len <= self.len);
        // SAFETY: inside the mapping, whose file keeps its length
        unsafe { std::slice::from_raw_parts((self.at as *const u8).add(offset), len) }.to_vec()
    }

    fn write(&self, offset: usize, byte: u8) {
        assert!(offset < self.len);
        // SAFETY: as for read, and only writable mappings are written to
        unsafe { (self.at as *mut u8).add(offset).write_volatile(byte) };
    }
}

impl Drop for Mapped {
    fn drop(&mut self) {
        unsafe { libc::munmap(self.at, self.len) };
    }
}

/// Mapping a file that is read in parts, shared, takes Linux 6.6
fn maps_streams() -> bool {
    let release = std::fs::read_to_string("/proc/sys/kernel/osrelease").unwrap();
    let mut numbers = release.split(['.', '-']).map(|n| n.trim().parse::<u32>().unwrap_or(0));
    (numbers.next().unwrap_or(0), numbers.next().unwrap_or(0)) >= (6, 6)
}

// #752: the kernel keeps one set of pages for each file it knows, which everything that maps the file shares
#[test]
fn a_version_mapped_to_be_changed_never_shares_pages_with_an_old_one_still_mapped() {
    if !enabled() || !maps_streams() {
        return;
    }
    let old = film(3 * PART as usize, 0);
    let h = streaming_harness(&old);
    let path = h.path("film.mkv");
    let first = std::fs::File::open(&path).unwrap();
    let old_map = Mapped::new(&first, old.len(), false);
    assert_eq!(old_map.read(0, 29), old[..29]);

    let whole = std::fs::OpenOptions::new().read(true).write(true).open(&path).unwrap();
    let new_map = Mapped::new(&whole, FIXTURE.len(), true);
    assert_eq!(old_map.read(0, 29), old[..29]);
    assert_eq!(String::from_utf8_lossy(&new_map.read(0, 29)), String::from_utf8_lossy(FIXTURE), "the version downloaded");
    new_map.write(0, b'D');
    assert_eq!(old_map.read(0, 29), old[..29], "what is written to the new one stays out of the old one");
    assert!(old_map.read(2 * PART as usize, 5000) == old[2 * PART as usize..][..5000], "which reads on to its own end");
    assert_eq!(first.metadata().unwrap().len(), old.len() as u64);
    drop(new_map);
    whole.sync_all().unwrap();
    let saved = [b"D", &FIXTURE[1..]].concat();
    assert_eq!(String::from_utf8_lossy(&std::fs::read(h.backing.join("film.mkv")).unwrap()), String::from_utf8_lossy(&saved));
    assert_eq!(std::fs::read(&path).unwrap(), saved);
    assert_eq!(std::fs::metadata(&path).unwrap().len(), saved.len() as u64);
}

#[test]
fn two_versions_read_in_parts_and_mapped_at_once_each_keep_their_own_pages() {
    if !enabled() || !maps_streams() {
        return;
    }
    let (old, new) = (film(3 * PART as usize, 0), film(2 * PART as usize + 77, 0x55));
    let h = streaming_harness(&old);
    let path = h.path("film.mkv");
    let first = std::fs::File::open(&path).unwrap();
    let old_map = Mapped::new(&first, old.len(), false);
    let same = std::fs::File::open(&path).unwrap();
    assert_eq!(same.metadata().unwrap().ino(), first.metadata().unwrap().ino(), "one version, one file");
    assert!(old_map.read(0, 5000) == old[..5000]);

    h.daemon().fake.streams.lock().unwrap().insert("film.mkv".into(), new.clone());
    h.daemon().set_children("", vec![file("film.mkv", new.len() as u64)]);
    let second = std::fs::File::open(&path).unwrap();
    let new_map = Mapped::new(&second, new.len(), false);
    for at in [0, PART as usize - 1000, PART as usize + 5000, 2 * PART as usize] {
        assert!(new_map.read(at, 77) == new[at..][..77], "the new one at {at}");
        assert!(old_map.read(at, 77) == old[at..][..77], "the old one at {at}");
    }
    assert_eq!(second.metadata().unwrap().len(), new.len() as u64);
    assert_eq!(first.metadata().unwrap().len(), old.len() as u64);
}

#[test]
fn a_file_written_over_while_it_is_read_in_parts_is_saved_and_its_close_heard() {
    if !enabled() {
        return;
    }
    let old = film(2 * PART as usize, 0);
    let h = streaming_harness(&old);
    let path = h.path("film.mkv");
    let first = std::fs::File::open(&path).unwrap();
    std::fs::OpenOptions::new().write(true).open(&path).unwrap().write_all(b"DOWN").unwrap();
    until("the close reaching the daemon", || h.daemon().closes().len() == 1);
    assert_eq!(h.daemon().closes(), [json!({ "path": "film.mkv", "refused": false, "replaced": false })]);
    std::fs::write(&path, b"new").unwrap();
    until("the second close reaching the daemon", || h.daemon().closes().len() == 2);
    assert_eq!(std::fs::read(h.backing.join("film.mkv")).unwrap(), b"new");
    let mut buf = vec![0u8; 3000];
    first.read_exact_at(&mut buf, PART).unwrap();
    assert!(buf == old[PART as usize..][..3000]);
    // An app that gets to the old number is told to look the path up again, not that the file is gone
    let again = std::fs::File::open(format!("/proc/self/fd/{}", std::os::fd::AsRawFd::as_raw_fd(&first)));
    assert_eq!(again.unwrap_err().raw_os_error(), Some(libc::ESTALE));
}

#[test]
fn an_open_that_was_downloading_while_the_file_changed_gets_the_new_versions_pages() {
    if !enabled() || !maps_streams() {
        return;
    }
    let (old, new) = (film(2 * PART as usize, 0), film(2 * PART as usize + 77, 0x55));
    let mut h = Harness::new();
    h.streaming = true;
    let mut fake = Fake::new(HashMap::from([("", vec![file("film.mkv", old.len() as u64)])])).slow(Duration::from_millis(700));
    fake.streams = Mutex::new(HashMap::from([("film.mkv".to_string(), old.clone())]));
    h.start_fake(fake);
    h.mount();
    let path = h.path("film.mkv");
    let first = std::fs::File::open(&path).unwrap();
    let old_map = Mapped::new(&first, old.len(), false);
    assert_eq!(old_map.read(0, 29), old[..29]);

    let opening = path.clone();
    let editor = thread::spawn(move || std::fs::OpenOptions::new().read(true).write(true).open(opening));
    let since = Instant::now();
    while h.daemon().hydrate_calls() == 0 {
        assert!(since.elapsed() < Duration::from_secs(5), "never downloaded");
        thread::sleep(Duration::from_millis(5));
    }
    // Meanwhile a newer version is opened to be read in parts, under a number of its own, and the old one is closed
    h.daemon().fake.streams.lock().unwrap().insert("film.mkv".into(), new.clone());
    h.daemon().set_children("", vec![file("film.mkv", new.len() as u64)]);
    let second = std::fs::File::open(&path).unwrap();
    assert_ne!(second.metadata().unwrap().ino(), first.metadata().unwrap().ino());
    drop((first, old_map));

    let edited = editor.join().unwrap().expect("opens, whatever else has the file open");
    let map = Mapped::new(&edited, FIXTURE.len(), true);
    assert_eq!(String::from_utf8_lossy(&map.read(0, 29)), String::from_utf8_lossy(FIXTURE));
    assert_eq!(edited.metadata().unwrap().ino(), std::fs::metadata(&path).unwrap().ino(), "the file at the path");
    edited.set_len(10).expect("and it is written to as any file is");
    assert_eq!(std::fs::read(&path).unwrap(), FIXTURE[..10]);
    let mut part = [0u8; 100];
    second.read_exact_at(&mut part, PART).unwrap();
    assert!(part == new[PART as usize..][..100], "the one read in parts reads on");
}

#[test]
fn an_open_answered_after_the_file_changed_never_joins_the_old_version() {
    if !enabled() {
        return;
    }
    let (old, new) = (film(PART as usize + 100, 0), film(PART as usize + 77, 0x55));
    let h = streaming_harness(&old);
    let path = h.path("film.mkv");
    let first = std::fs::File::open(&path).unwrap();
    // Opened while the daemon takes its time; the path leaves the old version's number meanwhile, and all else is closed
    *h.daemon().fake.stream_takes.lock().unwrap() = Duration::from_millis(500);
    let opening = path.clone();
    let reader = thread::spawn(move || std::fs::File::open(opening));
    thread::sleep(Duration::from_millis(150));
    drop(std::fs::OpenOptions::new().write(true).open(&path).unwrap());
    let left = first.metadata().unwrap().ino();
    drop(first);
    h.daemon().fake.streams.lock().unwrap().insert("film.mkv".into(), new.clone());
    h.daemon().set_children("", vec![file("film.mkv", new.len() as u64)]);

    let read = reader.join().unwrap().unwrap();
    assert_ne!(read.metadata().unwrap().ino(), left);
    assert_eq!(read.metadata().unwrap().ino(), std::fs::metadata(&path).unwrap().ino());
    let mut part = [0u8; 100];
    read.read_exact_at(&mut part, 3000).unwrap();
    assert!(part == new[3000..][..100]);
}

#[test]
fn apps_opening_one_file_at_the_same_moment_never_fail() {
    if !enabled() {
        return;
    }
    const FILES: usize = 60;
    let content = film(PART as usize + 100, 0);
    let names: Vec<String> = (0..FILES).map(|n| format!("film-{n}.mkv")).collect();
    let mut h = Harness::new();
    h.streaming = true;
    let listed = names.iter().map(|name| file(name, content.len() as u64)).collect();
    let mut fake = Fake::new(HashMap::from([("", listed)])).slow(Duration::ZERO);
    fake.streams = Mutex::new(names.iter().map(|name| (name.clone(), content.clone())).collect());
    h.start_fake(fake);
    h.mount();
    let mut failed = Vec::new();
    for name in &names {
        let path = h.path(name);
        let _first = std::fs::File::open(&path).unwrap();
        let written = AtomicBool::new(false);
        thread::scope(|scope| {
            let readers: Vec<_> = (0..3)
                .map(|_| {
                    scope.spawn(|| {
                        while !written.load(Ordering::SeqCst) {
                            drop(std::fs::File::open(&path)?);
                        }
                        std::io::Result::Ok(())
                    })
                })
                .collect();
            let writer = std::fs::OpenOptions::new().write(true).open(&path);
            written.store(true, Ordering::SeqCst);
            failed.extend(writer.err().map(|err| format!("{name}, to be written: {err}")));
            failed.extend(readers.into_iter().filter_map(|r| r.join().unwrap().err()).map(|err| format!("{name}, read: {err}")));
        });
    }
    assert!(failed.is_empty(), "{} failed: {failed:?}", failed.len());
}

#[test]
fn a_file_open_to_be_written_is_not_read_in_parts() {
    if !enabled() {
        return;
    }
    let content = film(2 * PART as usize, 0);
    let h = streaming_harness(&content);
    let path = h.path("film.mkv");
    let mut writer = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
    assert_eq!(h.daemon().hydrate_calls(), 0, "nothing is written yet");
    let mut first = [0u8; 10];
    let reader = std::fs::File::open(&path).unwrap();
    reader.read_exact_at(&mut first, 0).unwrap();
    assert_eq!(first, FIXTURE[..10]);
    writer.write_all(b"DOWN").unwrap();
    reader.read_exact_at(&mut first, 0).unwrap();
    assert_eq!(&first, b"DOWNloaded");
    assert_eq!(parts_asked(&h), []);
}

#[test]
fn an_old_version_mapped_into_memory_never_shows_in_a_newer_one_downloaded_whole() {
    if !enabled() {
        return;
    }
    let old = film(3 * PART as usize, 0);
    let h = streaming_harness(&old);
    let path = h.path("film.mkv");
    let first = std::fs::File::open(&path).unwrap();
    // SAFETY: a read-only mapping of an open file, unmapped below; only its first page is read once the file is shorter
    let map = unsafe {
        libc::mmap(std::ptr::null_mut(), old.len(), libc::PROT_READ, libc::MAP_PRIVATE, std::os::fd::AsRawFd::as_raw_fd(&first), 0)
    };
    assert_ne!(map, libc::MAP_FAILED);
    let mapped_start = || unsafe { std::slice::from_raw_parts(map as *const u8, FIXTURE.len()) }.to_vec();
    assert_eq!(mapped_start(), old[..FIXTURE.len()]);

    // Downloaded whole to be changed, and the app with the mapping reads on: that fills the kernel's page anew
    let whole = std::fs::OpenOptions::new().read(true).write(true).open(&path).unwrap();
    assert_eq!(mapped_start(), old[..FIXTURE.len()]);
    let mut read = vec![0u8; FIXTURE.len()];
    whole.read_exact_at(&mut read, 0).unwrap();
    assert_eq!(String::from_utf8_lossy(&read), String::from_utf8_lossy(FIXTURE), "the app that opened it whole");
    let again = std::fs::File::open(&path).unwrap();
    assert_eq!(mapped_start(), old[..FIXTURE.len()]);
    again.read_exact_at(&mut read, 0).unwrap();
    assert_eq!(String::from_utf8_lossy(&read), String::from_utf8_lossy(FIXTURE), "one opened once it is here");
    unsafe { libc::munmap(map, old.len()) };
}

#[test]
fn a_file_still_open_whole_is_not_read_in_parts_once_its_space_is_freed() {
    if !enabled() {
        return;
    }
    let content = film(2 * PART as usize, 0);
    let h = streaming_harness(&content);
    let path = h.path("film.mkv");
    let whole = std::fs::OpenOptions::new().read(true).write(true).open(&path).unwrap();
    std::fs::remove_file(h.backing.join("film.mkv")).unwrap();
    let online_only = || std::fs::metadata(&path).is_ok_and(|meta| meta.len() == content.len() as u64);
    until("online-only again", online_only);
    let mut first = [0u8; 10];
    std::fs::File::open(&path).unwrap().read_exact_at(&mut first, 0).unwrap();
    assert_eq!(first, FIXTURE[..10]);
    assert_eq!((h.daemon().hydrate_calls(), parts_asked(&h).len()), (2, 0));

    drop(whole);
    std::fs::remove_file(h.backing.join("film.mkv")).unwrap();
    until("online-only once more", online_only);
    until("read in parts once nothing has it open whole", || {
        // The close reaches the helper after drop returns (#783): an open before that downloads the file whole again, and
        // it would then stay here, never read in parts
        let _ = std::fs::remove_file(h.backing.join("film.mkv"));
        std::fs::File::open(&path).unwrap().read_exact_at(&mut [0u8; 10], 0).unwrap();
        !parts_asked(&h).is_empty()
    });
}

#[test]
fn a_file_opened_whole_while_its_stream_is_being_opened_is_read_whole_by_both() {
    if !enabled() {
        return;
    }
    let content = film(2 * PART as usize, 0);
    let h = streaming_harness(&content);
    let path = h.path("film.mkv");
    *h.daemon().fake.stream_takes.lock().unwrap() = Duration::from_secs(1);
    let reader = thread::spawn({
        let path = path.clone();
        move || {
            let mut first = [0u8; 10];
            std::fs::File::open(path).unwrap().read_exact_at(&mut first, 0).unwrap();
            first
        }
    });
    thread::sleep(Duration::from_millis(300));
    let whole = std::fs::OpenOptions::new().read(true).write(true).open(&path).unwrap();
    assert!(!reader.is_finished(), "opened whole while the other waited for its stream");
    assert_eq!(reader.join().unwrap(), FIXTURE[..10]);
    assert_eq!(parts_asked(&h), []);
    drop(whole);
}

#[test]
fn a_large_file_can_be_mapped_into_memory() {
    if !enabled() {
        return;
    }
    let content = film(2 * PART as usize + 5, 0);
    let h = streaming_harness(&content);
    let script = "import mmap,sys\nf=open(sys.argv[1],'rb')\ntry: m=mmap.mmap(f.fileno(),0,access=mmap.ACCESS_READ)\nexcept OSError as e: sys.exit(19 if e.errno==19 else 1)\nsys.stdout.buffer.write(m[:])";
    let mapped = run(Command::new("python3").arg("-c").arg(script).arg(h.path("film.mkv")));
    let release = std::fs::read_to_string("/proc/sys/kernel/osrelease").unwrap();
    let mut numbers = release.split(['.', '-']).map(|n| n.trim().parse::<u32>().unwrap_or(0));
    let kernel = (numbers.next().unwrap_or(0), numbers.next().unwrap_or(0));
    if kernel < (6, 6) && mapped.status.code() == Some(19) {
        return eprintln!("skipped: this kernel can't map files opened with direct I/O (it takes Linux 6.6)");
    }
    assert!(mapped.stdout == *content, "{}", String::from_utf8_lossy(&mapped.stderr));
}

#[test]
fn an_opener_killed_while_its_file_downloads_is_let_go() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    h.start_fake(Fake::new(HashMap::from([("", vec![file("big.iso", 29)])])).slow(Duration::from_secs(10)));
    h.mount();

    let mut opener =
        Command::new("cat").arg(h.path("big.iso")).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
    let started = Instant::now();
    while h.daemon().hydrate_calls() == 0 {
        assert!(started.elapsed() < Duration::from_secs(5), "the open never asked for a download");
        thread::sleep(Duration::from_millis(20));
    }
    thread::sleep(Duration::from_secs(1));
    opener.kill().unwrap();
    let killed = Instant::now();
    while opener.try_wait().unwrap().is_none() {
        assert!(killed.elapsed() < Duration::from_secs(2), "the killed opener is still stuck in open");
        thread::sleep(Duration::from_millis(20));
    }
    // The mount still answers
    assert_eq!(ls(&h.mountpoint), [".xdg-volume-info", "big.iso"]);
}

#[test]
fn a_sniff_open_never_contacts_the_daemon() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    h.start_daemon(HashMap::from([("", vec![file("photo.jpg", 123_456)])]));
    h.mount();

    // A readdir fetches the listing without making entries in the kernel. A lookup 0.7 s later is answered from that
    // listing, and the kernel trusts the entry for 1 s. At 1.2 s the helper's listing has expired but the kernel's
    // entry hasn't, so the open reaches the helper with no lookup in front of it
    assert_eq!(std::fs::read_dir(&h.mountpoint).unwrap().count(), 2);
    thread::sleep(Duration::from_millis(700));
    std::fs::metadata(h.path("photo.jpg")).unwrap();
    thread::sleep(Duration::from_millis(500));
    let before = h.daemon().children_calls();
    assert_eq!(errno_of_open(&h.path("photo.jpg"), libc::O_RDONLY | libc::O_NOATIME), Some(libc::EACCES));
    assert_eq!(h.daemon().children_calls(), before, "the sniff refreshed the listing");
    assert_eq!(h.daemon().hydrate_calls(), 0);
}

#[test]
fn a_refused_download_reaches_the_app_as_enoent_eacces_or_eio() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    let names = ["gone.txt", "hidden.txt", "odd.txt"];
    h.start_fake(
        Fake::new(HashMap::from([("", names.iter().map(|n| file(n, 5)).collect())]))
            .refusing("gone.txt", "ENOENT")
            .refusing("hidden.txt", "EACCES")
            .refusing("odd.txt", "EXDEV"),
    );
    h.mount();

    assert_eq!(errno_of_open(&h.path("gone.txt"), libc::O_RDONLY), Some(libc::ENOENT));
    assert_eq!(errno_of_open(&h.path("hidden.txt"), libc::O_RDONLY), Some(libc::EACCES));
    assert_eq!(
        errno_of_open(&h.path("odd.txt"), libc::O_RDONLY),
        Some(libc::EIO),
        "only ENOENT, EACCES, ENOSPC and EIO pass"
    );
}

// #301: the daemon refuses to download a file for an open that would leave the system disk with less than the reserve.
// The app gets ENOSPC ("No space left on device"): as it opens the file to read, or at its first write or size change
// when it opens it write-only (that download waits for them). It isn't an error, so the helper doesn't log it
#[test]
fn an_open_refused_for_room_reaches_the_app_as_enospc_and_isnt_logged() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    h.start_fake(
        Fake::new(HashMap::from([("", vec![file("big.iso", 5), file("odd.txt", 5)])]))
            .refusing("big.iso", "ENOSPC")
            .refusing("odd.txt", "EXDEV"),
    );
    h.mount();

    // To read, or to read and write: refused as it opens
    assert_eq!(errno_of_open(&h.path("big.iso"), libc::O_RDONLY), Some(libc::ENOSPC));
    assert_eq!(errno_of_open(&h.path("big.iso"), libc::O_RDWR), Some(libc::ENOSPC));
    // Write-only: it opens, and its first write is refused
    let fd = unsafe { libc::open(c_path(&h.path("big.iso")).as_ptr(), libc::O_WRONLY) };
    assert!(fd >= 0, "a write-only open downloads nothing yet: {}", std::io::Error::last_os_error());
    let wrote = errno_of(unsafe { libc::write(fd, b"x".as_ptr().cast(), 1) } as i32);
    unsafe { libc::close(fd) };
    assert_eq!(wrote, Some(libc::ENOSPC));
    // Its close says it was refused for room, as one whose write the guard refused does. Waited for before the next
    // open: the kernel releases an open after close(2) returns, and an open before that would join its session
    until("the close reaching the daemon", || !h.daemon().closes().is_empty());
    let refused = json!({ "path": "big.iso", "refused": true, "replaced": false });
    assert_eq!(h.daemon().closes(), std::slice::from_ref(&refused));
    // Or at its first size change: truncate(1) opens it write-only, then ftruncates
    let cut = run(Command::new("truncate").args(["-s", "4"]).arg(h.path("big.iso")));
    assert!(!cut.status.success());
    assert!(String::from_utf8_lossy(&cut.stderr).contains("No space left on device"), "{cut:?}");
    until("the second close reaching the daemon", || h.daemon().closes().len() == 2);
    assert_eq!(h.daemon().closes(), [refused.clone(), refused]);
    assert_eq!(h.daemon().hydrate_calls(), 4);
    assert!(!h.backing.join("big.iso").exists(), "nothing came down");
    // A download that failed is logged as before: once its line is there, a line for the refusals would be too
    assert_eq!(errno_of_open(&h.path("odd.txt"), libc::O_RDONLY), Some(libc::EIO));
    until("the failed download's line", || h.stderr().contains("couldn't download \"odd.txt\""));
    let log = h.stderr();
    assert!(!log.contains("big.iso"), "{log}");
}

/// Runs a shell script with the paths as $1, $2, ...
fn sh(script: &str, args: &[&Path]) -> Output {
    run(Command::new("sh").arg("-c").arg(script).arg("sh").args(args))
}

fn assert_ok(output: &Output, what: &str) {
    assert!(output.status.success(), "{what}: {}", String::from_utf8_lossy(&output.stderr));
}

fn c_path(path: &Path) -> CString {
    CString::new(path.as_os_str().as_bytes()).unwrap()
}

/// The errno a syscall's -1 left, or None when it returned 0 or more.
fn errno_of(result: i32) -> Option<i32> {
    (result < 0).then(|| std::io::Error::last_os_error().raw_os_error().unwrap())
}

fn renameat2(from: &Path, to: &Path, flags: u32) -> Option<i32> {
    let (from, to) = (c_path(from), c_path(to));
    errno_of(unsafe { libc::renameat2(libc::AT_FDCWD, from.as_ptr(), libc::AT_FDCWD, to.as_ptr(), flags) })
}

fn trash_name() -> String {
    format!(".Trash-{}", unsafe { libc::getuid() })
}

#[test]
fn writing_a_new_file_puts_it_in_the_backing_store() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    h.start_daemon(HashMap::new());
    h.mount();

    assert_ok(&sh("umask 027; echo hi > \"$1\"", &[&h.path("new.txt")]), "echo");
    assert_eq!(std::fs::read(h.backing.join("new.txt")).unwrap(), b"hi\n");
    // With the app's umask, and only that
    assert_eq!(std::fs::metadata(h.backing.join("new.txt")).unwrap().mode() & 0o777, 0o640);
    assert_eq!(ls(&h.mountpoint), [".xdg-volume-info", "new.txt"]);
    assert_eq!(run(Command::new("cat").arg(h.path("new.txt"))).stdout, b"hi\n");
    assert_ok(&run(Command::new("mkdir").arg(h.path("Made"))), "mkdir");
    assert!(h.backing.join("Made").is_dir());
    assert_eq!(ls(&h.mountpoint), [".xdg-volume-info", "Made", "new.txt"]);
    assert_eq!(h.daemon().hydrate_calls(), 0);
    assert_eq!((h.daemon().renames(), h.daemon().deletes()), (vec![], vec![]));
}

#[test]
fn truncating_an_online_only_file_empties_it_here_without_a_download() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    let online = |name: &str| file(name, FIXTURE.len() as u64);
    let names = ["online.txt", "redirected.txt", "opened.txt", "cut.txt"];
    h.start_daemon(HashMap::from([("", names.iter().map(|n| online(n)).collect())]));
    h.mount();

    // truncate(1) opens for writing without O_TRUNC, then ftruncates; the daemon makes the empty file
    assert_ok(&run(Command::new("truncate").args(["-s", "0"]).arg(h.path("online.txt"))), "truncate");
    assert_eq!(std::fs::metadata(h.backing.join("online.txt")).unwrap().len(), 0);
    assert_eq!(std::fs::metadata(h.path("online.txt")).unwrap().len(), 0);
    // A shell redirect opens with O_TRUNC
    assert_ok(&sh(": > \"$1\"", &[&h.path("redirected.txt")]), "redirect");
    assert_eq!(std::fs::metadata(h.backing.join("redirected.txt")).unwrap().len(), 0);
    assert_eq!(h.daemon().truncates(), ["online.txt", "redirected.txt"]);
    // Opened write-only (for appending, so not truncated) and closed untouched: nothing to download
    assert_ok(&sh("exec 3>> \"$1\"", &[&h.path("opened.txt")]), "open write-only");
    assert!(!h.backing.join("opened.txt").exists());
    assert_eq!(h.daemon().hydrate_calls(), 0);
    // Cut to a size short of what it is: that part has to come from the cloud first
    assert_ok(&run(Command::new("truncate").args(["-s", "4"]).arg(h.path("cut.txt"))), "truncate -s 4");
    assert_eq!(h.daemon().hydrate_calls(), 1);
    assert_eq!(std::fs::read(h.backing.join("cut.txt")).unwrap(), &FIXTURE[..4]);
    assert_eq!(h.daemon().truncates().len(), 2);
}

#[test]
fn appending_to_an_online_only_file_downloads_it_first() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    h.start_daemon(HashMap::from([("", vec![file("log.txt", FIXTURE.len() as u64)])]));
    h.mount();

    assert_ok(&sh("echo more >> \"$1\"", &[&h.path("log.txt")]), "append");
    assert_eq!(h.daemon().hydrate_calls(), 1);
    let expected = [FIXTURE, b"more\n"].concat();
    let appended = std::fs::read(h.backing.join("log.txt")).unwrap();
    assert_eq!(String::from_utf8_lossy(&appended), String::from_utf8_lossy(&expected));
}

#[test]
fn mv_renames_through_the_daemon_and_ls_shows_it_at_once() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    let names = ["a.txt", "other.txt", "raced.txt", "taken.txt"];
    // raced.txt: a rename whose target the cloud has taken since the kernel looked
    let listing = HashMap::from([("", names.iter().map(|n| file(n, 5)).collect())]);
    h.start_fake(Fake::new(listing).refusing_rename("raced.txt", "EEXIST"));
    h.mount();
    assert_eq!(ls(&h.mountpoint), [".xdg-volume-info", "a.txt", "other.txt", "raced.txt", "taken.txt"]);

    assert_ok(&run(Command::new("mv").arg(h.path("a.txt")).arg(h.path("b.txt"))), "mv");
    let last = h.daemon().renames().last().cloned().unwrap();
    assert_eq!((&last["from"], &last["to"]), (&json!("a.txt"), &json!("b.txt")), "{last}");
    // At once, though the listing was cached a moment ago
    assert_eq!(ls(&h.mountpoint), [".xdg-volume-info", "b.txt", "other.txt", "raced.txt", "taken.txt"]);
    assert_eq!(std::fs::metadata(h.path("a.txt")).unwrap_err().kind(), std::io::ErrorKind::NotFound);
    assert_eq!(std::fs::metadata(h.path("b.txt")).unwrap().len(), 5);

    // mv -n onto an existing name: the kernel knows the name is taken and refuses it without asking, and nothing moves
    let before = h.daemon().renames().len();
    let _ = run(Command::new("mv").arg("-n").arg(h.path("other.txt")).arg(h.path("taken.txt")));
    assert_eq!(renameat2(&h.path("other.txt"), &h.path("taken.txt"), libc::RENAME_NOREPLACE), Some(libc::EEXIST));
    assert_eq!(h.daemon().renames().len(), before);
    assert_eq!(ls(&h.mountpoint), [".xdg-volume-info", "b.txt", "other.txt", "raced.txt", "taken.txt"]);
    // The daemon's own EEXIST for a no-replace rename reaches the app
    assert_eq!(renameat2(&h.path("raced.txt"), &h.path("new.txt"), libc::RENAME_NOREPLACE), Some(libc::EEXIST));
    assert_eq!(h.daemon().renames().last(), Some(&json!({ "from": "raced.txt", "to": "new.txt", "noReplace": true })));
    // An exchange can't be done
    let before = h.daemon().renames().len();
    assert_eq!(renameat2(&h.path("other.txt"), &h.path("taken.txt"), libc::RENAME_EXCHANGE), Some(libc::EINVAL));
    assert_eq!(h.daemon().renames().len(), before);
    assert_eq!(h.daemon().hydrate_calls(), 0);
}

#[test]
fn rm_deletes_through_the_daemon_without_a_download() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    h.start_daemon(HashMap::from([("", vec![file("online.txt", 5), file("keep.txt", 1)])]));
    h.mount();
    assert_eq!(ls(&h.mountpoint), [".xdg-volume-info", "keep.txt", "online.txt"]);

    assert_ok(&run(Command::new("rm").arg(h.path("online.txt"))), "rm");
    assert_eq!(h.daemon().deletes(), [json!({ "path": "online.txt" })]);
    assert_eq!(ls(&h.mountpoint), [".xdg-volume-info", "keep.txt"]);
    assert_eq!(h.daemon().hydrate_calls(), 0);
}

#[test]
fn rmdir_deletes_only_an_empty_folder_and_rm_r_empties_one_first() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    h.start_daemon(HashMap::from([
        ("", vec![folder("Full"), folder("Empty"), folder("Tree")]),
        ("Full", vec![file("x.txt", 1)]),
        ("Tree", vec![file("a.txt", 1), folder("sub")]),
        ("Tree/sub", vec![file("b.txt", 1)]),
    ]));
    h.mount();

    let full = run(Command::new("rmdir").arg(h.path("Full")));
    assert!(!full.status.success());
    assert!(String::from_utf8_lossy(&full.stderr).contains("not empty"), "{}", String::from_utf8_lossy(&full.stderr));
    assert_eq!(h.daemon().deletes(), [json!({ "path": "Full", "onlyIfEmpty": true })]);
    assert_ok(&run(Command::new("rmdir").arg(h.path("Empty"))), "rmdir");
    assert_eq!(h.daemon().deletes().last(), Some(&json!({ "path": "Empty", "onlyIfEmpty": true })));

    assert_ok(&run(Command::new("rm").arg("-r").arg(h.path("Tree"))), "rm -r");
    let mut tree: Vec<String> = h.daemon().deletes()[2..].iter().map(|d| d.to_string()).collect();
    tree.sort();
    let mut expected: Vec<String> = [
        json!({ "path": "Tree/a.txt" }),
        json!({ "path": "Tree/sub/b.txt" }),
        json!({ "path": "Tree/sub", "onlyIfEmpty": true }),
        json!({ "path": "Tree", "onlyIfEmpty": true }),
    ]
    .iter()
    .map(|d| d.to_string())
    .collect();
    expected.sort();
    assert_eq!(tree, expected);
    assert_eq!(ls(&h.mountpoint), [".xdg-volume-info", "Full"]);
    assert_eq!(h.daemon().hydrate_calls(), 0);
}

#[test]
fn an_atomic_save_over_an_online_only_file_renames_onto_it() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    h.start_daemon(HashMap::from([("", vec![file("doc.txt", 100)])]));
    h.mount();

    assert_ok(&sh("printf new > \"$1\"", &[&h.path("doc.txt.tmp")]), "write the temp file");
    assert_ok(&run(Command::new("mv").arg(h.path("doc.txt.tmp")).arg(h.path("doc.txt"))), "mv");
    // mv's first, no-replace try is refused by the kernel, which knows doc.txt is there: only the plain rename comes
    assert_eq!(h.daemon().renames(), [json!({ "from": "doc.txt.tmp", "to": "doc.txt" })]);
    assert_eq!(std::fs::read(h.backing.join("doc.txt")).unwrap(), b"new");
    assert_eq!(run(Command::new("cat").arg(h.path("doc.txt"))).stdout, b"new");
    assert_eq!(ls(&h.mountpoint), [".xdg-volume-info", "doc.txt"]);
    assert_eq!(h.daemon().hydrate_calls(), 0);
}

#[test]
fn saving_into_an_online_only_folder_makes_that_folder_here() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    h.start_daemon(HashMap::from([
        ("", vec![folder("Online"), folder("Deep")]),
        ("Online", vec![file("old.txt", 5)]),
        ("Deep", vec![folder("Er")]),
    ]));
    h.mount();

    assert_ok(&sh("echo hi > \"$1\"", &[&h.path("Online/new.txt")]), "echo");
    assert_eq!(std::fs::read(h.backing.join("Online/new.txt")).unwrap(), b"hi\n");
    assert_eq!(std::fs::read_dir(h.backing.join("Online")).unwrap().count(), 1, "only the new file is here");
    assert_eq!(ls(&h.path("Online")), ["new.txt", "old.txt"]);
    assert_ok(&run(Command::new("mkdir").arg(h.path("Deep/Er/New"))), "mkdir");
    assert!(h.backing.join("Deep/Er/New").is_dir());
    assert_eq!(h.daemon().hydrate_calls(), 0);
}

#[test]
fn an_online_only_file_replacing_another_is_downloaded_then_renamed_over_it() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    h.start_fake(
        Fake::new(HashMap::from([("", vec![file("a.txt", FIXTURE.len() as u64), file("b.txt", 3)])]))
            .exdev_while_online("a.txt"),
    );
    h.mount();

    let mv = run(Command::new("mv").arg(h.path("a.txt")).arg(h.path("b.txt")));
    assert_ok(&mv, "mv");
    // EXDEV, the download, then the same rename again: never mv's delete-then-copy, which loses the target
    let rename = json!({ "from": "a.txt", "to": "b.txt" });
    assert_eq!(h.daemon().renames(), [rename.clone(), rename]);
    assert_eq!(h.daemon().hydrate_calls(), 1);
    assert_eq!(h.daemon().deletes(), Vec::<Value>::new());
    assert_eq!(std::fs::read(h.backing.join("b.txt")).unwrap(), FIXTURE);
    assert_eq!(ls(&h.mountpoint), [".xdg-volume-info", "b.txt"]);
}

#[test]
fn offline_an_online_only_file_replacing_another_fails_and_the_target_stays() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    std::fs::write(h.backing.join("local.txt"), b"only here").unwrap();
    h.start_fake(
        Fake::new(HashMap::from([("", vec![file("a.txt", FIXTURE.len() as u64), file("local.txt", 9)])]))
            .exdev_while_online("a.txt")
            .refusing("a.txt", "EIO"),
    );
    h.mount();

    let mv = run(Command::new("mv").arg(h.path("a.txt")).arg(h.path("local.txt")));
    assert!(!mv.status.success());
    assert_eq!(h.daemon().renames(), [json!({ "from": "a.txt", "to": "local.txt" })]);
    assert_eq!(h.daemon().hydrate_calls(), 1);
    assert_eq!(h.daemon().deletes(), Vec::<Value>::new());
    assert_eq!(std::fs::read(h.backing.join("local.txt")).unwrap(), b"only here");
    assert_eq!(ls(&h.mountpoint), [".xdg-volume-info", "a.txt", "local.txt"]);
}

#[test]
fn appending_to_an_online_only_file_listed_short_lands_at_its_real_end() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    h.start_daemon(HashMap::from([("", vec![file("log.txt", 5)])]));
    h.mount();
    assert_eq!(std::fs::metadata(h.path("log.txt")).unwrap().len(), 5);

    assert_ok(&sh("echo more >> \"$1\"", &[&h.path("log.txt")]), "append");
    let expected = [FIXTURE, b"more\n"].concat();
    let appended = std::fs::read(h.backing.join("log.txt")).unwrap();
    assert_eq!(String::from_utf8_lossy(&appended), String::from_utf8_lossy(&expected));
}

#[test]
fn changing_an_online_only_file_by_path_downloads_it_first() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    let names = ["cut.txt", "touched.txt", "private.txt"];
    h.start_daemon(HashMap::from([("", names.iter().map(|n| file(n, FIXTURE.len() as u64)).collect())]));
    h.mount();

    // truncate(2) to a size short of what it is
    assert_eq!(errno_of(unsafe { libc::truncate(c_path(&h.path("cut.txt")).as_ptr(), 4) }), None);
    assert_eq!(std::fs::read(h.backing.join("cut.txt")).unwrap(), &FIXTURE[..4]);
    assert_ok(&run(Command::new("touch").arg(h.path("touched.txt"))), "touch");
    assert_eq!(std::fs::read(h.backing.join("touched.txt")).unwrap(), FIXTURE);
    assert_ok(&run(Command::new("chmod").arg("600").arg(h.path("private.txt"))), "chmod");
    assert_eq!(std::fs::metadata(h.backing.join("private.txt")).unwrap().mode() & 0o777, 0o600);
    assert_eq!(std::fs::read(h.backing.join("private.txt")).unwrap(), FIXTURE);
    assert_eq!(h.daemon().hydrate_calls(), 3);
    assert_eq!(h.daemon().truncates(), Vec::<String>::new());
}

#[test]
fn what_was_looked_up_in_a_renamed_folder_is_found_under_its_new_name() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    std::fs::create_dir(h.backing.join("Folder")).unwrap();
    std::fs::write(h.backing.join("Folder/child.txt"), b"child").unwrap();
    h.start_daemon(HashMap::from([("", vec![folder("Folder")]), ("Folder", vec![file("online.txt", 5)])]));
    h.mount();
    assert_eq!(std::fs::metadata(h.path("Folder/child.txt")).unwrap().len(), 5);
    let dir = std::fs::File::open(h.path("Folder")).unwrap();

    assert_ok(&run(Command::new("mv").arg(h.path("Folder")).arg(h.path("Renamed"))), "mv");
    // Past the kernel's cache, the folder still open is asked about by its number, which must mean Renamed now
    thread::sleep(Duration::from_millis(1200));
    for name in ["child.txt", "online.txt"] {
        let name = CString::new(name).unwrap();
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        let found = unsafe { libc::fstatat(std::os::fd::AsRawFd::as_raw_fd(&dir), name.as_ptr(), &mut st, 0) };
        assert_eq!(errno_of(found), None, "{name:?}");
    }
    assert_eq!(std::fs::metadata(h.path("Renamed/child.txt")).unwrap().len(), 5);
}

#[test]
fn links_and_special_files_are_refused() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    std::fs::write(h.backing.join("x"), b"x").unwrap();
    h.start_daemon(HashMap::new());
    h.mount();

    // ln's message doesn't tell EPERM from EACCES, the syscall does
    assert!(!run(Command::new("ln").arg("-s").arg("x").arg(h.path("y"))).status.success());
    let (x, y) = (c_path(&h.path("x")), c_path(&h.path("y")));
    assert_eq!(errno_of(unsafe { libc::symlink(x.as_ptr(), y.as_ptr()) }), Some(libc::EPERM));
    assert_eq!(errno_of(unsafe { libc::link(x.as_ptr(), y.as_ptr()) }), Some(libc::EPERM));
    assert_eq!(errno_of(unsafe { libc::mkfifo(y.as_ptr(), 0o644) }), Some(libc::EPERM));
    assert_eq!(ls(&h.mountpoint), [".xdg-volume-info", "x"]);
}

#[test]
fn the_drives_own_names_cant_be_changed() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    std::fs::write(h.backing.join("a.txt"), b"a").unwrap();
    h.start_daemon(HashMap::new());
    h.mount();
    let trash = h.path(&trash_name());

    assert_eq!(renameat2(&h.path(".xdg-volume-info"), &h.path("v"), 0), Some(libc::EPERM));
    assert_eq!(renameat2(&h.path("a.txt"), &h.path(".xdg-volume-info"), 0), Some(libc::EPERM));
    assert_eq!(errno_of(unsafe { libc::unlink(c_path(&h.path(".xdg-volume-info")).as_ptr()) }), Some(libc::EPERM));
    assert_eq!(renameat2(&trash, &h.path("t"), 0), Some(libc::EPERM));
    assert_eq!(renameat2(&trash.join("info"), &h.path("t"), 0), Some(libc::EPERM));
    assert_eq!(errno_of(unsafe { libc::rmdir(c_path(&trash.join("files")).as_ptr()) }), Some(libc::EPERM));
    assert_eq!(errno_of(unsafe { libc::rmdir(c_path(&trash).as_ptr()) }), Some(libc::EPERM));
    assert_eq!(errno_of_open(&h.path(".proton-drive-tmp-x"), libc::O_CREAT | libc::O_WRONLY), Some(libc::EPERM));
    let temp_folder = c_path(&h.path(".proton-drive-tmp-y"));
    assert_eq!(errno_of(unsafe { libc::mkdir(temp_folder.as_ptr(), 0o755) }), Some(libc::EPERM));
    std::fs::write(h.backing.join(".proton-drive-tmp-z"), b"z").unwrap();
    assert_eq!(renameat2(&h.path(".proton-drive-tmp-z"), &h.path("z"), 0), Some(libc::ENOENT));
    assert_eq!((h.daemon().renames(), h.daemon().deletes()), (vec![], vec![]));
}

/// st_dev of a path, following symlinks.
fn device_of(path: &Path) -> u64 {
    std::fs::metadata(path).unwrap().dev()
}

#[test]
fn gio_trash_deletes_through_the_daemon_and_leaves_the_trash_empty() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    h.start_daemon(HashMap::from([
        ("", vec![file("online.txt", 5), folder("Folder")]),
        ("Folder", vec![file("in.txt", 1)]),
    ]));
    h.mount();
    let trash = h.path(&trash_name());
    let meta = std::fs::symlink_metadata(&trash).unwrap();
    assert!(meta.is_dir());
    assert_eq!((meta.mode() & 0o7777, meta.uid()), (0o700, unsafe { libc::getuid() }));

    // gio trash must only ever see paths of this mount: anywhere else it could use the desktop's own trash
    let home = PathBuf::from(std::env::var_os("HOME").unwrap());
    for name in ["online.txt", "Folder"] {
        let target = h.path(name);
        assert!(mounted(&h.mountpoint));
        assert_ne!(device_of(&h.mountpoint), device_of(&home), "the mount must be its own file system");
        assert_eq!(device_of(target.parent().unwrap()), device_of(&h.mountpoint), "{target:?} must be in the mount");
        let trashed = run(Command::new("gio")
            .arg("trash")
            .arg(&target)
            .env("GIO_USE_VFS", "local")
            .env_remove("GTK_USE_PORTAL")
            .env_remove("GIO_USE_PORTALS"));
        assert_ok(&trashed, "gio trash");
    }
    let trashed = [json!({ "path": "online.txt", "trash": true }), json!({ "path": "Folder", "trash": true })];
    assert_eq!(h.daemon().deletes(), trashed);
    assert_eq!(h.daemon().hydrate_calls(), 0);
    assert_eq!(h.daemon().renames(), Vec::<Value>::new());
    assert_eq!(ls(&trash.join("info")), Vec::<String>::new());
    assert_eq!(ls(&trash.join("files")), Vec::<String>::new());
    assert_eq!(ls(&h.mountpoint), [".xdg-volume-info"]);
    let list = run(Command::new("gio").args(["trash", "--list"]));
    let listed = String::from_utf8_lossy(&list.stdout);
    assert!(!listed.contains(h.mountpoint.to_str().unwrap()), "{listed}");
}

/// An inotify watch on folders, as gvfsd-trash keeps one on each trash's files/ to count what is in it.
struct Inotify {
    fd: i32,
    watches: Vec<(i32, PathBuf)>,
    /// What has been heard so far: the folder, the event's mask and the name it is about
    heard: Vec<(PathBuf, u32, String)>,
}

impl Inotify {
    fn new() -> Inotify {
        let fd = unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) };
        assert!(fd >= 0, "inotify_init1: {}", std::io::Error::last_os_error());
        Inotify { fd, watches: Vec::new(), heard: Vec::new() }
    }

    fn watch(&mut self, dir: &Path) {
        self.watch_for(dir, libc::IN_CREATE | libc::IN_DELETE | libc::IN_MOVED_FROM | libc::IN_MOVED_TO);
    }

    fn watch_for(&mut self, dir: &Path, mask: u32) {
        let wd = unsafe { libc::inotify_add_watch(self.fd, c_path(dir).as_ptr(), mask) };
        assert!(wd >= 0, "inotify_add_watch {dir:?}: {}", std::io::Error::last_os_error());
        self.watches.push((wd, dir.to_path_buf()));
    }

    /// Whether an event in `mask` about `name` in `dir` is heard within `limit`.
    fn hears(&mut self, dir: &Path, mask: u32, name: &str, limit: Duration) -> bool {
        let started = Instant::now();
        loop {
            self.read_events();
            if self.heard.iter().any(|(d, m, n)| d == dir && m & mask != 0 && n == name) {
                return true;
            }
            let left = limit.saturating_sub(started.elapsed());
            if left.is_zero() {
                return false;
            }
            let mut ready = libc::pollfd { fd: self.fd, events: libc::POLLIN, revents: 0 };
            unsafe { libc::poll(&mut ready, 1, left.as_millis().clamp(1, 1000) as i32) };
        }
    }

    fn read_events(&mut self) {
        // struct inotify_event: wd, mask, cookie, len, then the name padded with NULs to len
        let mut buf = [0u8; 4096];
        loop {
            let n = unsafe { libc::read(self.fd, buf.as_mut_ptr().cast(), buf.len()) };
            if n <= 0 {
                return;
            }
            let mut at = 0;
            while at + 16 <= n as usize {
                let field = |i: usize| u32::from_ne_bytes(buf[at + i..at + i + 4].try_into().unwrap());
                let (wd, mask, len) = (field(0) as i32, field(4), field(12) as usize);
                let name = buf[at + 16..at + 16 + len].split(|&b| b == 0).next().unwrap_or_default();
                if let Some((_, dir)) = self.watches.iter().find(|(w, _)| *w == wd) {
                    self.heard.push((dir.clone(), mask, String::from_utf8_lossy(name).into_owned()));
                }
                at += 16 + len;
            }
        }
    }
}

impl Drop for Inotify {
    fn drop(&mut self) {
        unsafe { libc::close(self.fd) };
    }
}

/// Makes a file that mustn't be there yet (O_EXCL, as GIO makes a .trashinfo), writes `content` and closes it.
fn write_new(path: &Path, content: &[u8]) {
    let mut made = std::fs::OpenOptions::new().write(true).create_new(true).open(path).unwrap();
    made.write_all(content).unwrap();
}

// Files' Trash icon counts what gvfsd-trash hears of in each trash's files/: an item moved in adds one, and only a
// delete takes it off again (#236). The drive deletes what is moved into its files/, and drops the .trashinfo written
// in info/ along the way, so a watcher must hear both go, whichever of them is ready last.
#[test]
fn watchers_of_the_trash_hear_each_trashed_item_and_its_trashinfo_go() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    std::fs::write(h.backing.join("local.txt"), b"local").unwrap();
    std::fs::create_dir(h.backing.join("Folder")).unwrap();
    std::fs::write(h.backing.join("Folder/in.txt"), b"in").unwrap();
    h.start_daemon(HashMap::from([("", vec![file("online.txt", 5)])]));
    h.mount();
    let trash = h.path(&trash_name());
    let (files, info) = (trash.join("files"), trash.join("info"));
    let trashinfo = |name: &str| info.join(format!("{name}.trashinfo"));
    let content = |name: &str| format!("[Trash Info]\nPath={name}\nDeletionDate=2026-11-14T10:00:00\n").into_bytes();
    // The folder's entries are in the kernel's cache as it is trashed
    assert_eq!(ls(&h.path("Folder")), ["in.txt"]);
    let mut watch = Inotify::new();
    watch.watch(&files);
    watch.watch(&info);

    // GLib 2.88's order: an empty placeholder, an empty temp file renamed over it, then one with the content, and
    // only then the item into files/. The .trashinfo goes as the item does
    write_new(&trashinfo("online.txt"), b"");
    write_new(&info.join("online.txt.trashinfo.0VNPX3"), b"");
    assert_eq!(renameat2(&info.join("online.txt.trashinfo.0VNPX3"), &trashinfo("online.txt"), 0), None);
    write_new(&info.join("online.txt.trashinfo.CJNPX3"), &content("online.txt"));
    assert_eq!(renameat2(&info.join("online.txt.trashinfo.CJNPX3"), &trashinfo("online.txt"), 0), None);
    assert_eq!(renameat2(&h.path("online.txt"), &files.join("online.txt"), 0), None);

    // The item into files/ first, its content renamed into place after: the .trashinfo goes at that rename
    write_new(&trashinfo("local.txt"), b"");
    assert_eq!(renameat2(&h.path("local.txt"), &files.join("local.txt"), 0), None);
    write_new(&info.join("local.txt.trashinfo.ABCDEF"), &content("local.txt"));
    assert_eq!(renameat2(&info.join("local.txt.trashinfo.ABCDEF"), &trashinfo("local.txt"), 0), None);

    // A folder into files/ first, its .trashinfo written in place and closed after: it goes as it is closed
    write_new(&trashinfo("Folder"), b"");
    assert_eq!(renameat2(&h.path("Folder"), &files.join("Folder"), 0), None);
    let mut placeholder = std::fs::OpenOptions::new().write(true).open(trashinfo("Folder")).unwrap();
    placeholder.write_all(&content("Folder")).unwrap();
    drop(placeholder);

    for name in ["online.txt", "local.txt", "Folder"] {
        assert!(watch.hears(&files, libc::IN_MOVED_TO, name, LIMIT), "{name} never moved in: {:?}", watch.heard);
        let gone = watch.hears(&files, libc::IN_DELETE, name, Duration::from_secs(5));
        assert!(gone, "no delete of files/{name} was heard: {:?}", watch.heard);
        let info_gone = watch.hears(&info, libc::IN_DELETE, &format!("{name}.trashinfo"), Duration::from_secs(5));
        assert!(info_gone, "no delete of info/{name}.trashinfo was heard: {:?}", watch.heard);
        for gone in [files.join(name), trashinfo(name)] {
            let found = std::fs::symlink_metadata(&gone).map_err(|e| e.kind());
            assert_eq!(found.err(), Some(std::io::ErrorKind::NotFound), "{gone:?}");
        }
    }
    let trashed = ["online.txt", "local.txt", "Folder"].map(|path| json!({ "path": path, "trash": true }));
    assert_eq!(h.daemon().deletes(), trashed);
    assert_eq!(h.daemon().hydrate_calls(), 0);
    assert_eq!(ls(&files), Vec::<String>::new());
    assert_eq!(ls(&info), Vec::<String>::new());
    assert_eq!(ls(&h.mountpoint), [".xdg-volume-info"]);
}

// The daemon can take longer to delete than the kernel keeps an entry (1 s): by the time the item goes from files/,
// the kernel looks its name up again, and must still hear it go
#[test]
fn watchers_of_the_trash_hear_an_item_go_after_a_slow_delete() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    std::fs::write(h.backing.join("slow.txt"), b"slow").unwrap();
    std::fs::create_dir(h.backing.join("Slow")).unwrap();
    std::fs::write(h.backing.join("Slow/in.txt"), b"in").unwrap();
    h.start_fake(Fake::new(HashMap::new()).slow_deletes(Duration::from_millis(1500)));
    h.mount();
    let files = h.path(&trash_name()).join("files");
    let mut watch = Inotify::new();
    watch.watch(&files);

    for name in ["slow.txt", "Slow"] {
        assert_eq!(renameat2(&h.path(name), &files.join(name), 0), None);
        let gone = watch.hears(&files, libc::IN_DELETE, name, Duration::from_secs(5));
        assert!(gone, "no delete of files/{name} was heard: {:?}", watch.heard);
        let found = std::fs::symlink_metadata(files.join(name)).map_err(|e| e.kind());
        assert_eq!(found.err(), Some(std::io::ErrorKind::NotFound), "{name}");
    }
    let trashed = ["slow.txt", "Slow"].map(|path| json!({ "path": path, "trash": true }));
    assert_eq!(h.daemon().deletes(), trashed);
    assert_eq!(ls(&files), Vec::<String>::new());
}

// Without its unlinker, the drive still trashes as it did before #236: the names go, the kernel's entries with them,
// and the log says so once, naming nothing
#[test]
fn the_drive_still_trashes_once_its_unlinker_is_gone() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    for name in ["secret-one.txt", "secret-two.txt"] {
        std::fs::write(h.backing.join(name), b"x").unwrap();
    }
    h.start_daemon(HashMap::new());
    h.mount();
    let pid = h.helper.as_ref().unwrap().id();
    let children = children_of(pid);
    assert_eq!(children.len(), 1, "the helper's children: {children:?}");
    let comm = std::fs::read_to_string(format!("/proc/{}/comm", children[0])).unwrap();
    assert_eq!(comm.trim_end(), "trash-unlinker");
    unsafe { libc::kill(children[0] as i32, libc::SIGKILL) };
    let files = h.path(&trash_name()).join("files");

    for name in ["secret-one.txt", "secret-two.txt"] {
        assert_eq!(renameat2(&h.path(name), &files.join(name), 0), None, "{name}");
    }
    let trashed = ["secret-one.txt", "secret-two.txt"].map(|path| json!({ "path": path, "trash": true }));
    assert_eq!(h.daemon().deletes(), trashed);
    assert_eq!(ls(&files), Vec::<String>::new());
    let started = Instant::now();
    while !h.stderr().contains("unlinker stopped") && started.elapsed() < Duration::from_secs(5) {
        thread::sleep(Duration::from_millis(20));
    }
    let log = h.stderr();
    assert_eq!(log.matches("unlinker stopped").count(), 1, "{log}");
    assert!(!log.contains("secret"), "{log}");
    // Reaped, not left a zombie
    let started = Instant::now();
    while std::fs::metadata(format!("/proc/{}", children[0])).is_ok() && started.elapsed() < Duration::from_secs(5) {
        thread::sleep(Duration::from_millis(20));
    }
    assert!(std::fs::metadata(format!("/proc/{}", children[0])).is_err(), "the unlinker wasn't reaped");
}

/// The FUSE connection of a test mount: its number in /sys/fs/fuse/connections.
fn connection_of(mountpoint: &Path) -> u32 {
    let wanted = mountpoint.to_str().unwrap();
    let ours = std::env::temp_dir().join("protondrive-vfs-test-");
    assert!(wanted.starts_with(ours.to_str().unwrap()), "only ever a test mount: {wanted}");
    let mountinfo = std::fs::read_to_string("/proc/self/mountinfo").unwrap();
    let line = mountinfo.lines().find(|l| l.split(' ').nth(4) == Some(wanted)).expect("the test mount in mountinfo");
    let (major, minor) = line.split(' ').nth(2).unwrap().split_once(':').unwrap();
    assert_eq!(major, "0");
    minor.parse().unwrap()
}

/// The processes `pid` started that are still running.
fn children_of(pid: u32) -> Vec<u32> {
    let Ok(tasks) = std::fs::read_dir(format!("/proc/{pid}/task")) else { return Vec::new() };
    let lists = tasks.flatten().map(|t| std::fs::read_to_string(t.path().join("children")).unwrap_or_default());
    lists.flat_map(|l| l.split_whitespace().filter_map(|p| p.parse().ok()).collect::<Vec<u32>>()).collect()
}

/// The threads of `pid` in uninterruptible sleep (D), by name.
fn waiting_threads(pid: u32) -> Vec<String> {
    let Ok(tasks) = std::fs::read_dir(format!("/proc/{pid}/task")) else { return Vec::new() };
    let stats = tasks.flatten().map(|t| std::fs::read_to_string(t.path().join("stat")).unwrap_or_default());
    // pid (comm) state ...: comm may hold spaces and parentheses
    let waiting = stats.filter_map(|s| {
        let (open, close) = (s.find('(')?, s.rfind(')')?);
        (s.get(close + 2..close + 3) == Some("D")).then(|| s[open + 1..close].to_string())
    });
    waiting.collect()
}

/// Waits up to `limit` for the helper to be reaped: its exit status, if it was.
fn reaped(helper: &mut Child, limit: Duration) -> Option<ExitStatus> {
    let started = Instant::now();
    while started.elapsed() < limit {
        if let Some(status) = helper.try_wait().unwrap() {
            return Some(status);
        }
        thread::sleep(Duration::from_millis(20));
    }
    None
}

// An unlink in the trash waits on the kernel's lock of files/ for as long as the next rename into it holds it, which
// is as long as the daemon takes to delete. A helper killed meanwhile (a systemd stop, a logout) must still go, and its
// connection with it, so that the app's renames return: nothing in the helper may be stuck on that lock (#236)
#[test]
fn a_helper_killed_while_trashes_queue_up_goes_and_the_renames_return() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    let n = 8;
    for k in 0..n {
        std::fs::write(h.backing.join(format!("i{k}.txt")), b"x").unwrap();
    }
    h.start_fake(Fake::new(HashMap::new()).slow_deletes(Duration::from_millis(1000)));
    h.mount();
    let connection = connection_of(&h.mountpoint);
    let pid = h.helper.as_ref().unwrap().id();
    let files = h.path(&trash_name()).join("files");
    assert!(files.is_dir());
    let started_with = children_of(pid);
    let (tx, renamed) = std::sync::mpsc::channel();
    for k in 0..n {
        let (from, to, tx) = (h.path(&format!("i{k}.txt")), files.join(format!("i{k}.txt")), tx.clone());
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(100 * k as u64));
            let _ = tx.send((k, renameat2(&from, &to, 0)));
        });
    }
    // Each rename holds files/ through its delete. An unlink there that comes after the next rename took the lock
    // waits, uninterruptibly, behind it: that is when the helper is killed
    let (started, mut since) = (Instant::now(), None::<Instant>);
    let waiting = loop {
        let mut waiting = waiting_threads(pid);
        waiting.extend(children_of(pid).into_iter().flat_map(waiting_threads));
        since = if waiting.is_empty() { None } else { since.or(Some(Instant::now())) };
        if since.is_some_and(|at| at.elapsed() >= Duration::from_millis(300)) {
            break Some(waiting);
        }
        if started.elapsed() > Duration::from_secs(n as u64 + 2) {
            break None;
        }
        thread::sleep(Duration::from_millis(10));
    };
    // Killed whatever was seen, so that the test always ends the same way
    unsafe { libc::kill(pid as i32, libc::SIGKILL) };
    let status = reaped(h.helper.as_mut().unwrap(), Duration::from_secs(5));
    if status.is_none() {
        // Ends the connection, which frees whatever is stuck, so the test leaves nothing behind
        let _ = std::fs::write(format!("/sys/fs/fuse/connections/{connection}/abort"), b"1");
        assert!(reaped(h.helper.as_mut().unwrap(), LIMIT).is_some(), "the helper outlived its connection");
    }
    h.helper = None;
    let returned: Vec<usize> =
        (0..n).filter_map(|_| renamed.recv_timeout(Duration::from_secs(5)).ok()).map(|(k, _)| k).collect();
    let left = |pid: &u32| std::fs::metadata(format!("/proc/{pid}")).is_ok();
    let started = Instant::now();
    while started_with.iter().any(left) && started.elapsed() < Duration::from_secs(5) {
        thread::sleep(Duration::from_millis(20));
    }
    assert!(waiting.is_some(), "no unlink ever waited on files/");
    assert!(status.is_some(), "the helper outlived SIGKILL until its connection was aborted: {waiting:?} waited");
    assert_eq!(returned.len(), n, "renames still waiting after the helper went: only {returned:?} returned");
    let stayed: Vec<&u32> = started_with.iter().filter(|p| left(p)).collect();
    assert!(stayed.is_empty(), "the helper's children outlived it: {stayed:?}");
}

#[test]
fn a_read_write_open_of_an_online_only_file_downloads_it_whole_at_open() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    // The daemon lists a file without a claimed size as 0
    h.start_daemon(HashMap::from([("", vec![file("zero.txt", 0), file("short.txt", 5)])]));
    h.mount();

    for (i, name) in ["zero.txt", "short.txt"].into_iter().enumerate() {
        // The kernel now holds the listed size
        assert!(std::fs::metadata(h.path(name)).unwrap().len() < FIXTURE.len() as u64);
        let mut opened = std::fs::OpenOptions::new().read(true).write(true).open(h.path(name)).unwrap();
        assert_eq!(h.daemon().hydrate_calls(), i + 1, "{name} is downloaded as it opens");
        let mut first = Vec::new();
        opened.read_to_end(&mut first).unwrap();
        assert_eq!(String::from_utf8_lossy(&first), String::from_utf8_lossy(FIXTURE), "{name}");
    }
}

#[test]
fn an_open_file_deleted_or_replaced_through_the_drive_still_changes_through_its_descriptor() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    std::fs::write(h.backing.join("gone.txt"), b"going").unwrap();
    std::fs::write(h.backing.join("replaced.txt"), b"old content").unwrap();
    h.start_daemon(HashMap::new());
    h.mount();
    let rw = |name: &str| std::fs::OpenOptions::new().read(true).write(true).open(h.path(name)).unwrap();

    let gone = rw("gone.txt");
    assert_ok(&run(Command::new("rm").arg(h.path("gone.txt"))), "rm");
    gone.set_len(2).expect("ftruncate on a deleted file");
    gone.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o600)).expect("fchmod on a deleted file");
    assert_eq!(gone.metadata().unwrap().len(), 2);

    let replaced = rw("replaced.txt");
    assert_ok(&sh("printf new > \"$1\" && mv \"$1\" \"$2\"", &[&h.path("save.tmp"), &h.path("replaced.txt")]), "save");
    replaced.set_len(3).expect("ftruncate on a replaced file");
    assert_eq!(replaced.metadata().unwrap().len(), 3);
    assert_eq!(std::fs::read(h.backing.join("replaced.txt")).unwrap(), b"new");
}

/// Until `done` says so: the drive's notices go out on a thread of its own, after the app's close has returned.
fn until(what: &str, done: impl Fn() -> bool) {
    let started = Instant::now();
    while !done() {
        assert!(started.elapsed() < LIMIT, "{what} never happened");
        thread::sleep(Duration::from_millis(20));
    }
}

// #64: a copy over a file replaces it, which the daemon hears of as the copy opens it, and again as it closes it
#[test]
fn cp_over_a_file_posts_writing_then_closed_replaced() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    std::fs::write(h.backing.join("a.txt"), b"the version from before").unwrap();
    let outside = h.root.join("outside.txt");
    std::fs::write(&outside, b"the new version").unwrap();
    h.start_daemon(HashMap::new());
    h.mount();

    assert_ok(&run(Command::new("cp").arg(&outside).arg(h.path("a.txt"))), "cp");
    until("the close reaching the daemon", || !h.daemon().closes().is_empty());
    assert_eq!(h.daemon().writings(), [json!({ "path": "a.txt", "replacing": true })]);
    assert_eq!(h.daemon().closes(), [json!({ "path": "a.txt", "refused": false, "replaced": true })]);
    assert_eq!(std::fs::read(h.backing.join("a.txt")).unwrap(), b"the new version");
    // Reading it says nothing
    assert_eq!(run(Command::new("cat").arg(h.path("a.txt"))).stdout, b"the new version");
    thread::sleep(Duration::from_millis(200));
    assert_eq!((h.daemon().writings().len(), h.daemon().closes().len()), (1, 1));
}

// #300's main case: a copy over an online-only file, which the drive empties without a download (an O_TRUNC open)
// before the copy writes it. Its session replaces the file from the start, as the daemon hears at the first writer,
// and its close says so: a later close like it is what lifts a hold on a file the guard cut short
#[test]
fn cp_over_an_online_only_file_posts_writing_replacing_then_closed_replaced() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    let outside = h.root.join("outside.txt");
    std::fs::write(&outside, b"the new version").unwrap();
    h.start_daemon(HashMap::from([("", vec![file("a.txt", FIXTURE.len() as u64)])]));
    h.mount();

    assert_ok(&run(Command::new("cp").arg(&outside).arg(h.path("a.txt"))), "cp");
    until("the close reaching the daemon", || !h.daemon().closes().is_empty());
    assert_eq!(h.daemon().truncates(), ["a.txt"]);
    assert_eq!(h.daemon().hydrate_calls(), 0);
    assert_eq!(h.daemon().writings(), [json!({ "path": "a.txt", "replacing": true })]);
    assert_eq!(h.daemon().closes(), [json!({ "path": "a.txt", "refused": false, "replaced": true })]);
    assert_eq!(std::fs::read(h.backing.join("a.txt")).unwrap(), b"the new version");
    thread::sleep(Duration::from_millis(200));
    assert_eq!((h.daemon().writings().len(), h.daemon().closes().len()), (1, 1));
}

// #64: an append edits the file in place, local or online-only (downloaded by its first write)
#[test]
fn an_append_posts_a_close_that_isnt_replacing() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    std::fs::write(h.backing.join("log.txt"), b"one\n").unwrap();
    h.start_daemon(HashMap::from([("", vec![file("online.txt", FIXTURE.len() as u64)])]));
    h.mount();

    for name in ["log.txt", "online.txt"] {
        assert_ok(&sh("echo more >> \"$1\"", &[&h.path(name)]), "append");
    }
    until("both closes reaching the daemon", || h.daemon().closes().len() == 2);
    let notice = |path: &str| json!({ "path": path, "replacing": false });
    assert_eq!(h.daemon().writings(), [notice("log.txt"), notice("online.txt")]);
    let closed = |path: &str| json!({ "path": path, "refused": false, "replaced": false });
    assert_eq!(h.daemon().closes(), [closed("log.txt"), closed("online.txt")]);
    assert_eq!(std::fs::read(h.backing.join("log.txt")).unwrap(), b"one\nmore\n");
    assert_eq!(std::fs::read(h.backing.join("online.txt")).unwrap(), [FIXTURE, b"more\n"].concat());
}

// #249: a long TMPDIR must not make binding the fake daemon's Unix socket panic
#[test]
fn a_long_tmpdir_falls_back_to_a_short_bindable_socket_path() {
    let short_root = PathBuf::from("/tmp/protondrive-vfs-test-1-0");
    let (sock, fallback) = socket_path_for(&short_root, 1, 0);
    assert_eq!(sock, short_root.join("control.sock"));
    assert_eq!(fallback, None);

    // Exactly at the 107-byte limit stays in root; one byte over falls back
    let suffix = "/control.sock";
    let exact_dir = format!("/tmp/{}", "a".repeat(MAX_UNIX_SOCKET_PATH - 5 - suffix.len()));
    let exact_root = PathBuf::from(&exact_dir);
    assert_eq!(exact_root.join("control.sock").as_os_str().as_bytes().len(), MAX_UNIX_SOCKET_PATH);
    assert_eq!(socket_path_for(&exact_root, 1, 0).1, None);

    let over_root = PathBuf::from(format!("{exact_dir}a"));
    assert_eq!(over_root.join("control.sock").as_os_str().as_bytes().len(), MAX_UNIX_SOCKET_PATH + 1);
    let pid = std::process::id();
    let (sock, fallback) = socket_path_for(&over_root, pid, 999_999);
    let dir = fallback.expect("long root must fall back to a short directory");
    assert!(sock.as_os_str().as_bytes().len() <= MAX_UNIX_SOCKET_PATH, "{}", sock.display());
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    let listener = UnixListener::bind(&sock).expect("fallback socket path must be bindable");
    drop(listener);
    let _ = std::fs::remove_dir_all(&dir);
}

// #408: open Files windows watch the folder with inotify; hiding a folder (or removing an item remotely) must emit
// IN_DELETE without sending a daemon delete, even when the hidden folder had cached children in the kernel.
#[test]
fn watchers_hear_a_hidden_folder_and_file_disappear() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    std::fs::create_dir_all(h.backing.join("xyz/sub")).unwrap();
    std::fs::write(h.backing.join("xyz/in.txt"), b"inside").unwrap();
    std::fs::write(h.backing.join("xyz/sub/deep.txt"), b"deep").unwrap();
    std::fs::write(h.backing.join("a.txt"), b"hello").unwrap();
    h.start_daemon(HashMap::from([
        ("", vec![folder("xyz"), file("a.txt", 5)]),
        ("xyz", vec![file("in.txt", 6), folder("sub")]),
        ("xyz/sub", vec![file("deep.txt", 4)]),
    ]));
    h.mount();

    until("the helper subscribing to /fm/events", || h.daemon().event_subscribers() > 0);
    // Open root and xyz and lookup nested children so kernel dcache truly holds cached child dentries
    assert_eq!(ls(&h.mountpoint), [".xdg-volume-info", "a.txt", "xyz"]);
    assert_eq!(ls(&h.path("xyz")), ["in.txt", "sub"]);
    assert!(std::fs::metadata(h.path("xyz/in.txt")).unwrap().is_file());
    assert!(std::fs::metadata(h.path("xyz/sub/deep.txt")).unwrap().is_file());

    let mut watch = Inotify::new();
    watch.watch(&h.mountpoint);

    // Simulate Hide from this computer on xyz and remote deletion of a.txt outside FUSE
    std::fs::remove_dir_all(h.backing.join("xyz")).unwrap();
    std::fs::remove_file(h.backing.join("a.txt")).unwrap();
    h.daemon().set_children("", vec![]);
    h.daemon().set_children("xyz", vec![]);
    let root = h.mountpoint.display().to_string();
    h.daemon().send_event(json!({
        "type": "changed",
        "paths": [root, format!("{root}/xyz"), format!("{root}/a.txt")],
        "subtrees": [format!("{root}/xyz")],
    }));

    assert!(
        watch.hears(&h.mountpoint, libc::IN_DELETE | libc::IN_ISDIR, "xyz", Duration::from_secs(5)),
        "watcher must hear hidden folder xyz disappear: {:?} (stderr: {})",
        watch.heard,
        h.stderr()
    );
    assert!(
        watch.hears(&h.mountpoint, libc::IN_DELETE, "a.txt", Duration::from_secs(5)),
        "watcher must hear removed file a.txt disappear: {:?}",
        watch.heard
    );
    assert!(
        watch.heard.iter().any(|(d, m, n)| d == &h.mountpoint && n == "xyz" && (*m & libc::IN_DELETE != 0) && (*m & libc::IN_ISDIR != 0)),
        "folder removal must set IN_ISDIR: {:?}",
        watch.heard
    );
    assert_eq!(ls(&h.mountpoint), [".xdg-volume-info"]);
    assert!(h.daemon().deletes().is_empty(), "announcing external removal must never call /vfs/delete");
}

// #408: unhiding a folder or adding a remote online-only file emits IN_CREATE to open watchers without creating
// anything in the local backing store.
#[test]
fn watchers_hear_an_unhidden_folder_and_remote_file_appear() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    h.start_daemon(HashMap::from([("", vec![])]));
    h.mount();

    until("the helper subscribing to /fm/events", || h.daemon().event_subscribers() > 0);
    assert_eq!(ls(&h.mountpoint), [".xdg-volume-info"]);

    let mut watch = Inotify::new();
    watch.watch(&h.mountpoint);

    // Simulate Unhide of Restored/ and remote arrival of cloud.txt (both online-only)
    h.daemon().set_children("", vec![folder("Restored"), file("cloud.txt", 42)]);
    h.daemon().set_children("Restored", vec![file("doc.txt", 10)]);
    let root = h.mountpoint.display().to_string();
    h.daemon().send_event(json!({
        "type": "changed",
        "paths": [root, format!("{root}/Restored"), format!("{root}/cloud.txt")],
        "subtrees": [format!("{root}/Restored")],
    }));

    assert!(
        watch.hears(&h.mountpoint, libc::IN_CREATE, "Restored", Duration::from_secs(5)),
        "watcher must hear unhidden folder Restored appear: {:?} (stderr: {})",
        watch.heard,
        h.stderr()
    );
    assert!(
        watch.hears(&h.mountpoint, libc::IN_CREATE, "cloud.txt", Duration::from_secs(5)),
        "watcher must hear remote file cloud.txt appear: {:?}",
        watch.heard
    );
    assert!(
        watch.heard.iter().any(|(d, m, n)| d == &h.mountpoint && n == "Restored" && (*m & libc::IN_CREATE != 0) && (*m & libc::IN_ISDIR != 0)),
        "folder creation must set IN_ISDIR: {:?}",
        watch.heard
    );
    assert_eq!(ls(&h.mountpoint), [".xdg-volume-info", "Restored", "cloud.txt"]);
    assert!(!h.backing.join("Restored").exists(), "announcing online-only folder must not create backing dir");
    assert!(!h.backing.join("cloud.txt").exists(), "announcing online-only file must not create backing file");
}

// #629: the read-only Shared with me folder. An item shared while a window shows the folder appears in it, as a new item
// of My files does: the helper's announcement gets past the kernel's permission check. Yet nothing can be made there, and
// nothing reaches the backing store.
#[test]
fn watchers_of_the_shared_folder_hear_a_new_share_and_nothing_can_be_made_there() {
    if !enabled() {
        return;
    }
    let shared = |mut entry: Value| {
        entry["shared"] = json!(true);
        entry
    };
    let mut h = Harness::new();
    h.start_daemon(HashMap::from([("", vec![shared(folder("Shared with me"))]), ("Shared with me", vec![])]));
    h.mount();
    until("the helper subscribing to /fm/events", || h.daemon().event_subscribers() > 0);
    let dir = h.mountpoint.join("Shared with me");
    assert!(ls(&dir).is_empty());

    let mut watch = Inotify::new();
    watch.watch(&dir);
    h.daemon().set_children(
        "Shared with me",
        vec![shared(folder("Team")), shared(file("a.txt", 3)), shared(placeholder("Notes.protondoc", "doc", "{}"))],
    );
    let root = h.mountpoint.display().to_string();
    h.daemon().send_event(json!({
        "type": "changed",
        "paths": [format!("{root}/Shared with me")],
        "subtrees": [format!("{root}/Shared with me")],
    }));
    for name in ["Team", "a.txt"] {
        assert!(
            watch.hears(&dir, libc::IN_CREATE, name, Duration::from_secs(5)),
            "a window on Shared with me must hear {name} appear: {:?} (stderr: {})",
            watch.heard,
            h.stderr()
        );
    }

    let refused = |result: std::io::Result<()>| result.unwrap_err().raw_os_error();
    assert_eq!(refused(std::fs::create_dir(dir.join("new"))), Some(libc::EROFS));
    assert_eq!(refused(std::fs::write(dir.join("new.txt"), b"x")), Some(libc::EROFS));
    assert_eq!(refused(std::fs::create_dir(dir.join("Team/new"))), Some(libc::EROFS));
    // Links and deletes too, a Doc's included (#633)
    assert_eq!(refused(std::os::unix::fs::symlink("a.txt", dir.join("link"))), Some(libc::EROFS));
    assert_eq!(refused(std::fs::hard_link(dir.join("a.txt"), dir.join("hard"))), Some(libc::EROFS));
    assert_eq!(refused(std::fs::hard_link(dir.join("a.txt"), h.mountpoint.join("hard"))), Some(libc::EROFS));
    assert_eq!(refused(std::fs::remove_file(dir.join("Notes.protondoc"))), Some(libc::EROFS));
    assert_eq!(refused(std::fs::remove_file(dir.join("a.txt"))), Some(libc::EROFS));
    assert_eq!(refused(std::fs::remove_dir(dir.join("Team"))), Some(libc::EROFS));
    assert!(!h.backing.join("Shared with me").exists(), "nothing shared reaches the backing store");
}

// #801: the Files extension has Files read the folder's icon again by giving the folder the owner it has: that changes
// nothing, so it is allowed, and the kernel tells the windows that show the drive. A change of anything else is refused.
#[test]
fn the_shared_folder_keeps_its_owner_when_told_to_and_windows_hear_of_it() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    let mut top = folder("Shared with me");
    top["shared"] = json!(true);
    h.start_daemon(HashMap::from([("", vec![top]), ("Shared with me", vec![])]));
    h.mount();
    let dir = h.mountpoint.join("Shared with me");
    let before = std::fs::metadata(&dir).unwrap();
    let mut watch = Inotify::new();
    watch.watch_for(&h.mountpoint, libc::IN_ATTRIB);

    std::os::unix::fs::chown(&dir, Some(before.uid()), Some(before.gid())).unwrap();
    assert!(watch.hears(&h.mountpoint, libc::IN_ATTRIB, "Shared with me", Duration::from_secs(5)), "{:?}", watch.heard);
    let after = std::fs::metadata(&dir).unwrap();
    assert_eq!((after.uid(), after.gid(), after.mode()), (before.uid(), before.gid(), before.mode()));

    let refused = |result: std::io::Result<()>| result.unwrap_err().raw_os_error();
    assert_eq!(refused(std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))), Some(libc::EROFS));
    let now = std::fs::FileTimes::new().set_modified(std::time::SystemTime::now());
    assert_eq!(refused(std::fs::File::open(&dir).and_then(|d| d.set_times(now))), Some(libc::EROFS));
    assert!(!h.backing.join("Shared with me").exists(), "nothing shared reaches the backing store");
}

// #635: a mount whose Shared with me folder has w.txt, which the owner may change, and the daemon's edits behind it
fn editing_harness() -> (Harness, PathBuf) {
    let shared = |mut entry: Value| {
        entry["shared"] = json!(true);
        entry
    };
    let mut writable = shared(file("w.txt", 3));
    writable["writable"] = json!(true);
    let mut h = Harness::new();
    h.editing = true;
    h.start_daemon(HashMap::from([("", vec![shared(folder("Shared with me"))]), ("Shared with me", vec![writable])]));
    h.mount();
    let dir = h.mountpoint.join("Shared with me");
    assert_eq!(ls(&dir), ["w.txt"]);
    (h, dir)
}

fn heard_shared(h: &Harness, route: &str) -> bool {
    let started = Instant::now();
    while started.elapsed() < LIMIT {
        if h.daemon().shared_calls().iter().any(|c| c["route"] == json!(route)) {
            return true;
        }
        thread::sleep(Duration::from_millis(20));
    }
    false
}

#[test]
fn a_gedit_style_save_in_the_shared_folder_reaches_the_daemon_as_create_write_rename() {
    if !enabled() {
        return;
    }
    let (h, dir) = editing_harness();
    std::fs::write(dir.join(".goutputstream-AB"), b"saved").unwrap();
    std::fs::rename(dir.join(".goutputstream-AB"), dir.join("w.txt")).unwrap();
    assert!(heard_shared(&h, "/vfs/shared/closed"), "{:?} (stderr: {})", h.daemon().shared_calls(), h.stderr());
    let calls = h.daemon().shared_calls();
    assert_eq!(calls[0], json!({ "route": "/vfs/shared/create", "body": { "path": "Shared with me/.goutputstream-AB" } }));
    assert!(calls.iter().any(|c| c["route"] == json!("/vfs/shared/closed")
        && c["body"]["path"].as_str().is_some_and(|p| p.ends_with(".goutputstream-AB") || p.ends_with("w.txt"))));
    let renames = h.daemon().renames();
    assert_eq!(renames.last().map(|r| (r["from"].clone(), r["to"].clone())), Some((json!("Shared with me/.goutputstream-AB"), json!("Shared with me/w.txt"))));
    assert_eq!(std::fs::read(h.root.join("shared-work/Shared with me_.goutputstream-AB")).unwrap(), b"saved");
    assert!(!h.backing.join("Shared with me").exists(), "nothing shared reaches the backing store");
}

#[test]
fn an_editor_save_in_place_writes_the_working_copy_and_the_close_is_told() {
    if !enabled() {
        return;
    }
    let (h, dir) = editing_harness();
    let mut file = std::fs::OpenOptions::new().write(true).truncate(true).open(dir.join("w.txt")).unwrap();
    file.write_all(b"edited").unwrap();
    file.sync_all().unwrap();
    drop(file);
    assert!(heard_shared(&h, "/vfs/shared/closed"), "{:?} (stderr: {})", h.daemon().shared_calls(), h.stderr());
    let calls = h.daemon().shared_calls();
    assert_eq!(calls[0], json!({ "route": "/vfs/shared/write", "body": { "path": "Shared with me/w.txt", "truncate": true } }));
    assert_eq!(std::fs::read(h.root.join("shared-work/Shared with me_w.txt")).unwrap(), b"edited");
    assert!(!h.backing.join("Shared with me").exists(), "nothing shared reaches the backing store");
}

// #654: rm, rmdir and Files' Move to Trash of items shared with Editor access go to the daemon, which moves them to
// the sharer's trash; nothing stays in the drive's own trash
#[test]
fn deletes_in_the_shared_folder_reach_the_daemon_as_unlink_rmdir_and_trash() {
    if !enabled() {
        return;
    }
    let shared = |mut entry: Value| {
        entry["shared"] = json!(true);
        entry["writable"] = json!(true);
        entry
    };
    let mut h = Harness::new();
    h.editing = true;
    h.start_daemon(HashMap::from([
        ("", vec![shared(folder("Shared with me"))]),
        ("Shared with me", vec![shared(file("w.txt", 3)), shared(file("x.txt", 3)), shared(folder("Team"))]),
        ("Shared with me/Team", vec![]),
    ]));
    h.mount();
    let dir = h.mountpoint.join("Shared with me");
    std::fs::remove_file(dir.join("w.txt")).unwrap();
    std::fs::remove_dir(dir.join("Team")).unwrap();
    let trashed = run(Command::new("gio")
        .arg("trash")
        .arg(dir.join("x.txt"))
        .env("GIO_USE_VFS", "local")
        .env_remove("GTK_USE_PORTAL")
        .env_remove("GIO_USE_PORTALS"));
    assert_ok(&trashed, "gio trash");
    assert_eq!(
        h.daemon().deletes(),
        [
            json!({ "path": "Shared with me/w.txt" }),
            json!({ "path": "Shared with me/Team", "onlyIfEmpty": true }),
            json!({ "path": "Shared with me/x.txt", "trash": true }),
        ]
    );
    let trash = h.path(&trash_name());
    assert_eq!(ls(&trash.join("files")), Vec::<String>::new());
    assert_eq!(ls(&trash.join("info")), Vec::<String>::new());
    assert!(!h.backing.join("Shared with me").exists(), "nothing shared reaches the backing store");
}

// The guard keeps the disk from filling through a working copy as through the backing store (#295, #635)
#[test]
fn a_shared_write_that_would_fill_the_disk_is_refused() {
    if !enabled() || !has_room(LOCAL_RESERVE_BYTES_FOR_TESTS) {
        return;
    }
    let (h, dir) = editing_harness();
    let file = std::fs::OpenOptions::new().read(true).write(true).open(dir.join("w.txt")).unwrap();
    let backing = statvfs(&h.backing);
    let local_free = backing.f_bavail * backing.f_frsize;
    let errno = |result: std::io::Result<()>| result.err().and_then(|err| err.raw_os_error());
    assert_eq!(errno(file.set_len(local_free)), Some(libc::ENOSPC));
    assert_eq!(errno(file.write_all_at(b"x", local_free)), Some(libc::ENOSPC));
}

// #629: listings in the Shared with me folder are live from Proton, and may be slow. The helper has a few threads for
// the kernel's requests: a window per shared folder listed at once must not take them all, and hold up My files.
#[test]
fn slow_shared_listings_never_hold_up_my_files() {
    if !enabled() {
        return;
    }
    let shared = |mut entry: Value| {
        entry["shared"] = json!(true);
        entry
    };
    let names = ["A", "B", "C", "D", "E", "F"];
    let mut fake = Fake::new(HashMap::from([
        ("", vec![shared(folder("Shared with me"))]),
        ("Shared with me", names.iter().map(|n| shared(folder(n))).collect()),
    ]));
    for name in names {
        fake = fake.slow_listing(&format!("Shared with me/{name}"), Duration::from_secs(3));
    }
    let mut h = Harness::new();
    h.start_fake(fake);
    h.mount();
    let dir = h.mountpoint.join("Shared with me");
    assert_eq!(ls(&dir), names);
    std::fs::write(h.backing.join("mine.txt"), b"mine").unwrap();

    let listers: Vec<_> = names
        .iter()
        .map(|name| {
            let folder = dir.join(name);
            thread::spawn(move || std::fs::read_dir(&folder).map(|entries| entries.count()))
        })
        .collect();
    thread::sleep(Duration::from_millis(300));
    let started = Instant::now();
    assert_eq!(std::fs::read(h.mountpoint.join("mine.txt")).unwrap(), b"mine");
    let took = started.elapsed();
    for lister in listers {
        assert_eq!(lister.join().unwrap().unwrap(), 0);
    }
    assert!(took < Duration::from_secs(1), "My files waited {took:?} on the shared folder's listings");
}

// #408: emblem/state-only events (such as sync status updates) must not emit spurious IN_CREATE or IN_DELETE.
#[test]
fn non_membership_events_do_not_fire_spurious_create_or_delete() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    std::fs::write(h.backing.join("keep.txt"), b"keep").unwrap();
    h.start_daemon(HashMap::from([("", vec![file("keep.txt", 4), folder("Cloud")])]));
    h.mount();

    until("the helper subscribing to /fm/events", || h.daemon().event_subscribers() > 0);
    assert_eq!(ls(&h.mountpoint), [".xdg-volume-info", "Cloud", "keep.txt"]);

    let mut watch = Inotify::new();
    watch.watch(&h.mountpoint);

    let before_calls = h.daemon().children_calls();
    let root = h.mountpoint.display().to_string();
    h.daemon().send_event(json!({
        "type": "changed",
        "paths": [root, format!("{root}/keep.txt"), format!("{root}/Cloud")],
        "subtrees": [],
    }));
    until("the event to reconcile root", || h.daemon().children_calls() > before_calls);

    assert!(
        !watch.hears(&h.mountpoint, libc::IN_CREATE | libc::IN_DELETE, "keep.txt", Duration::from_millis(300)),
        "unchanged entry must not trigger create/delete: {:?}",
        watch.heard
    );
    assert!(watch.heard.is_empty(), "expected no inotify events, got {:?}", watch.heard);
}

// #408: a parent subtree event must also reconcile deeper open folders whose own path was collapsed into `subtrees`.
#[test]
fn watchers_hear_changes_in_a_nested_open_folder_from_a_parent_subtree_event() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    h.start_daemon(HashMap::from([
        ("", vec![folder("Projects")]),
        ("Projects", vec![folder("App")]),
        ("Projects/App", vec![file("old.txt", 3)]),
    ]));
    h.mount();

    until("the helper subscribing to /fm/events", || h.daemon().event_subscribers() > 0);
    // Open only Projects/App (not Projects itself) and watch it
    assert_eq!(ls(&h.path("Projects/App")), ["old.txt"]);
    let mut watch = Inotify::new();
    watch.watch(&h.path("Projects/App"));

    h.daemon().set_children("Projects/App", vec![file("new.txt", 3)]);
    let root = h.mountpoint.display().to_string();
    h.daemon().send_event(json!({
        "type": "changed",
        "paths": [root],
        "subtrees": [format!("{root}/Projects")],
    }));

    assert!(
        watch.hears(&h.path("Projects/App"), libc::IN_DELETE, "old.txt", Duration::from_secs(5)),
        "nested watcher must hear old.txt removed: {:?}",
        watch.heard
    );
    assert!(
        watch.hears(&h.path("Projects/App"), libc::IN_CREATE, "new.txt", Duration::from_secs(5)),
        "nested watcher must hear new.txt added: {:?}",
        watch.heard
    );
    assert_eq!(ls(&h.path("Projects/App")), ["new.txt"]);
}

// #408: replacing a file with a folder of the same name (or vice versa) outside FUSE emits delete then create with the
// new kind, without corrupting seen_dirs.
#[test]
fn watchers_hear_an_entry_replaced_between_file_and_folder() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    h.start_daemon(HashMap::from([("", vec![file("item", 5)])]));
    h.mount();

    until("the helper subscribing to /fm/events", || h.daemon().event_subscribers() > 0);
    assert_eq!(ls(&h.mountpoint), [".xdg-volume-info", "item"]);
    assert!(std::fs::metadata(h.path("item")).unwrap().is_file());

    let mut watch = Inotify::new();
    watch.watch(&h.mountpoint);

    h.daemon().set_children("", vec![folder("item")]);
    let root = h.mountpoint.display().to_string();
    h.daemon().send_event(json!({
        "type": "changed",
        "paths": [root, format!("{root}/item")],
        "subtrees": [],
    }));

    assert!(
        watch.hears(&h.mountpoint, libc::IN_DELETE, "item", Duration::from_secs(5)),
        "watcher must hear old file removed: {:?}",
        watch.heard
    );
    assert!(
        watch.hears(&h.mountpoint, libc::IN_CREATE, "item", Duration::from_secs(5)),
        "watcher must hear new folder created: {:?}",
        watch.heard
    );
    assert!(
        watch.heard.iter().any(|(d, m, n)| d == &h.mountpoint && n == "item" && (*m & libc::IN_CREATE != 0) && (*m & libc::IN_ISDIR != 0)),
        "replacement folder must emit IN_CREATE | IN_ISDIR: {:?}",
        watch.heard
    );
    assert!(std::fs::metadata(h.path("item")).unwrap().is_dir());
}

// #408: if /vfs/children fails transiently during reconcile, online-only entries must NOT be wiped from open windows.
#[test]
fn a_transient_daemon_listing_error_does_not_wipe_online_only_entries() {
    if !enabled() {
        return;
    }
    let mut h = Harness::new();
    h.start_daemon(HashMap::from([("", vec![folder("CloudDir"), file("cloud.txt", 12)])]));
    h.mount();

    until("the helper subscribing to /fm/events", || h.daemon().event_subscribers() > 0);
    assert_eq!(ls(&h.mountpoint), [".xdg-volume-info", "CloudDir", "cloud.txt"]);

    let mut watch = Inotify::new();
    watch.watch(&h.mountpoint);

    h.daemon().set_fail_children(true);
    let before_calls = h.daemon().children_calls();
    let root = h.mountpoint.display().to_string();
    h.daemon().send_event(json!({
        "type": "changed",
        "paths": [root],
        "subtrees": [],
    }));
    until("the failed children fetch to happen", || h.daemon().children_calls() > before_calls);

    assert!(
        !watch.hears(&h.mountpoint, libc::IN_DELETE, "CloudDir", Duration::from_millis(300)),
        "transient daemon error must not fire IN_DELETE: {:?}",
        watch.heard
    );
    assert!(watch.heard.is_empty(), "expected no inotify events on transient error, got {:?}", watch.heard);

    // Once the daemon recovers, subsequent real removals still work
    h.daemon().set_fail_children(false);
    h.daemon().set_children("", vec![file("cloud.txt", 12)]);
    h.daemon().send_event(json!({
        "type": "changed",
        "paths": [root, format!("{root}/CloudDir")],
        "subtrees": [format!("{root}/CloudDir")],
    }));
    assert!(
        watch.hears(&h.mountpoint, libc::IN_DELETE, "CloudDir", Duration::from_secs(5)),
        "after recovery, real removals must still fire IN_DELETE: {:?}",
        watch.heard
    );
}

#[test]
fn a_docs_placeholder_reads_from_memory_and_refuses_every_change() {
    if !enabled() {
        return;
    }
    let content = "{\"url\":\"https://docs.proton.me/doc?type=doc&mode=open&volumeId=v&linkId=l\"}\n";
    let mut h = Harness::new();
    h.start_daemon(HashMap::from([
        ("", vec![placeholder("Plan.protondoc", "doc", content), file("a.txt", 3), folder("Docs")]),
        ("Docs", vec![placeholder("Inner.protondoc", "doc", content)]),
    ]));
    h.mount();

    assert_eq!(ls(&h.mountpoint), [".xdg-volume-info", "Docs", "Plan.protondoc", "a.txt"]);
    let meta = std::fs::metadata(h.path("Plan.protondoc")).unwrap();
    assert!(meta.is_file());
    assert_eq!((meta.mode() & 0o777, meta.len()), (0o444, content.len() as u64));
    let cat = run(Command::new("cat").arg(h.path("Plan.protondoc")));
    assert_eq!(cat.stdout, content.as_bytes());

    let plan = h.path("Plan.protondoc");
    let eperm = Some(libc::EPERM);
    // The kernel refuses a writer or a truncation of a 0444 file before the helper hears of it
    let kernel_refusal = [Some(libc::EACCES), eperm];
    assert!(kernel_refusal.contains(&errno_of_open(&plan, libc::O_WRONLY)));
    assert!(kernel_refusal.contains(&errno_of_open(&plan, libc::O_RDWR)));
    assert!(kernel_refusal.contains(&errno_of_open(&plan, libc::O_RDONLY | libc::O_TRUNC)));
    assert_eq!(errno_of_open(&plan, libc::O_RDONLY | libc::O_APPEND), eperm);
    assert_eq!(std::fs::remove_file(&plan).unwrap_err().raw_os_error(), eperm);
    assert_eq!(std::fs::rename(&plan, h.path("Docs/Plan.protondoc")).unwrap_err().raw_os_error(), eperm);
    assert_eq!(std::fs::rename(&plan, h.path("Renamed.protondoc")).unwrap_err().raw_os_error(), eperm);
    assert_eq!(std::fs::rename(h.path("a.txt"), &plan).unwrap_err().raw_os_error(), eperm);
    assert_eq!(std::fs::set_permissions(&plan, std::os::unix::fs::PermissionsExt::from_mode(0o644)).unwrap_err().raw_os_error(), eperm);
    let truncated = run(Command::new("truncate").args(["-s", "0"]).arg(&plan));
    assert!(!truncated.status.success());
    // Setting the times (utimensat with named ones, as the owner may) reaches the helper; touch itself opens first
    let times = [libc::timespec { tv_sec: 1000, tv_nsec: 0 }; 2];
    let set = unsafe { libc::utimensat(libc::AT_FDCWD, c_path(&plan).as_ptr(), times.as_ptr(), 0) };
    assert_eq!((set, std::io::Error::last_os_error().raw_os_error()), (-1, eperm), "utimensat");
    assert!(!run(Command::new("touch").arg(&plan)).status.success(), "touch");
    let gio_trash = |path: &Path| {
        run(Command::new("gio")
            .arg("trash")
            .arg(path)
            .env("GIO_USE_VFS", "local")
            .env_remove("GTK_USE_PORTAL")
            .env_remove("GIO_USE_PORTALS"))
    };
    // Move to Trash of one document is refused, and nothing is deleted
    assert!(!gio_trash(&plan).status.success(), "gio trash of a placeholder");
    assert!(h.daemon().deletes().is_empty(), "{:?}", h.daemon().deletes());
    assert_eq!(std::fs::read(&plan).unwrap(), content.as_bytes());

    assert_eq!(std::fs::read(&plan).unwrap(), content.as_bytes(), "unchanged");
    let daemon = h.daemon();
    assert_eq!(daemon.hydrate_calls(), 0);
    assert!(daemon.renames().is_empty(), "{:?}", daemon.renames());
    assert!(daemon.deletes().is_empty(), "{:?}", daemon.deletes());
    assert!(daemon.truncates().is_empty(), "{:?}", daemon.truncates());
    assert!(daemon.writings().is_empty() && daemon.closes().is_empty());

    // Move to Trash of a folder holding a document still works: exactly one delete, of the folder
    assert_ok(&gio_trash(&h.path("Docs")), "gio trash of a folder holding a placeholder");
    assert_eq!(h.daemon().deletes(), [json!({ "path": "Docs", "trash": true })]);
}
