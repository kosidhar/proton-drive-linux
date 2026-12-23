// A large online-only file read in parts, as an app asks for them (#516): the daemon fetches each part into its cache
// and names the file there. The drive opens that file at once, so a part stays readable while an app reads it, whatever
// the daemon removes from its cache meanwhile.

use std::collections::VecDeque;
use std::fs::{File, OpenOptions};
use std::os::unix::fs::{FileExt, OpenOptionsExt};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use fuser::Errno;

/// The parts an open keeps at hand, so that most reads ask the daemon nothing: enough for an app that reads in two
/// places at once (a film's picture and its sound, say)
const HELD: usize = 4;

/// Part of a file: the daemon's file with it, and which bytes of the whole it is.
#[derive(Clone)]
pub struct Part {
    pub start: u64,
    pub len: u64,
    pub file: Arc<File>,
}

impl Part {
    fn holds(&self, offset: u64) -> bool {
        (self.start..self.start + self.len).contains(&offset)
    }
}

/// A version of a file, by its size and what the daemon calls it
pub type Version = (u64, String);

/// One open of a file read in parts. All of it is of the version the daemon opened, whose size is `size`.
pub struct Streamed {
    pub id: String,
    pub size: u64,
    /// Which version it is, as the daemon calls it
    version: String,
    /// The part read last comes last
    held: Mutex<VecDeque<Part>>,
    failed: AtomicBool,
}

impl Streamed {
    pub fn new(id: String, size: u64, version: String) -> Streamed {
        Streamed { id, size, version, held: Mutex::new(VecDeque::new()), failed: AtomicBool::new(false) }
    }

    pub fn version(&self) -> Version {
        (self.size, self.version.clone())
    }

    fn held_at(&self, offset: u64) -> Option<Part> {
        let mut held = self.held.lock().unwrap_or_else(PoisonError::into_inner);
        let at = held.iter().position(|part| part.holds(offset))?;
        let part = held.remove(at)?;
        held.push_back(part.clone());
        Some(part)
    }

    fn hold(&self, part: Part) {
        let mut held = self.held.lock().unwrap_or_else(PoisonError::into_inner);
        held.retain(|other| other.start != part.start);
        held.push_back(part);
        while held.len() > HELD {
            held.pop_front();
        }
    }

    /// The bytes an app reads, all it asked for up to the file's end, from the parts `part_at` gives.
    fn read_with(&self, offset: u64, size: u32, part_at: &dyn Fn(u64) -> Result<Part, Errno>) -> Result<Vec<u8>, Errno> {
        let end = offset.saturating_add(u64::from(size)).min(self.size);
        let mut bytes = vec![0u8; end.saturating_sub(offset) as usize];
        let mut done = 0;
        while done < bytes.len() {
            let at = offset + done as u64;
            let part = part_at(at)?;
            if !part.holds(at) {
                return Err(Errno::EIO);
            }
            let within = at - part.start;
            let n = (part.len - within).min((bytes.len() - done) as u64) as usize;
            // A part cut short is an error, never the end of the file
            part.file.read_exact_at(&mut bytes[done..done + n], within).map_err(|_| Errno::EIO)?;
            done += n;
        }
        Ok(bytes)
    }

    /// A read the parts at hand answer; None when the daemon has to be asked.
    pub fn read_held(&self, offset: u64, size: u32) -> Option<Result<Vec<u8>, Errno>> {
        match self.read_with(offset, size, &|at| self.held_at(at).ok_or(Errno::EAGAIN)) {
            Err(errno) if errno.code() == libc::EAGAIN => None,
            read => Some(read),
        }
    }

    /// A read that has `fetch` get the parts that aren't at hand: may take as long as the network does.
    pub fn read(&self, offset: u64, size: u32, fetch: &dyn Fn(u64) -> Result<Part, Errno>) -> Result<Vec<u8>, Errno> {
        self.read_with(offset, size, &|at| match self.held_at(at) {
            Some(part) => Ok(part),
            None => {
                let part = fetch(at)?;
                self.hold(part.clone());
                Ok(part)
            }
        })
    }

    /// Whether this is the open's first failure: an app may try again and again, and the log tells of it once.
    pub fn first_failure(&self) -> bool {
        !self.failed.swap(true, Ordering::Relaxed)
    }
}

/// The part the daemon named, only when it is a file right inside its stream cache once every link is followed: the
/// drive reads parts from nowhere else. NotFound for one the daemon has removed since: it is to be asked for again.
pub fn open_part(cache: &Path, named: &Path, start: u64) -> std::io::Result<Part> {
    let real = std::fs::canonicalize(named)?;
    if real.parent() != Some(std::fs::canonicalize(cache)?.as_path()) {
        return Err(std::io::Error::other("the daemon named a file outside the stream cache"));
    }
    let file = OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(&real)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(std::io::Error::other("the part isn't a file"));
    }
    Ok(Part { start, len: meta.len(), file: Arc::new(file) })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::path::PathBuf;

    const PART: u64 = 10;

    /// A folder of a test's own, gone with it
    struct Folder(PathBuf);
    impl Folder {
        fn new(name: &str) -> Folder {
            let dir = std::env::temp_dir().join(format!("protondrive-vfs-streams-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(dir.join("cache")).unwrap();
            Folder(dir)
        }
        fn cache(&self) -> PathBuf {
            self.0.join("cache")
        }
    }
    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn content(size: u64) -> Vec<u8> {
        (0..size).map(|i| (i * 7) as u8).collect()
    }

    /// What fetches the parts of a file of `size` bytes, noting each one's number
    fn fetcher<'a>(dir: &'a Folder, size: u64, asked: &'a RefCell<Vec<u64>>) -> impl Fn(u64) -> Result<Part, Errno> + 'a {
        move |at| {
            let n = at / PART;
            asked.borrow_mut().push(n);
            let (start, end) = (n * PART, ((n + 1) * PART).min(size));
            let path = dir.cache().join(format!("p{n}"));
            std::fs::write(&path, &content(size)[start as usize..end as usize]).unwrap();
            Ok(open_part(&dir.cache(), &path, start).unwrap())
        }
    }

    #[test]
    fn reads_across_parts_and_to_the_end_of_the_file() {
        let (dir, asked) = (Folder::new("across"), RefCell::new(Vec::new()));
        let (s, fetch) = (Streamed::new("id".into(), 34, "v".into()), fetcher(&dir, 34, &asked));
        let whole = content(34);
        assert_eq!(s.read(0, 4, &fetch).unwrap(), whole[..4]);
        assert_eq!(*asked.borrow(), [0], "the first bytes take one part");
        assert_eq!(s.read(8, 20, &fetch).unwrap(), whole[8..28]);
        assert_eq!(*asked.borrow(), [0, 1, 2]);
        assert_eq!(s.read(28, 100, &fetch).unwrap(), whole[28..], "cut to the file's end");
        assert_eq!(s.read(34, 10, &fetch).unwrap(), b"");
        assert_eq!(s.read(u64::MAX, 10, &fetch).unwrap(), b"");
        assert_eq!(*asked.borrow(), [0, 1, 2, 3]);
    }

    #[test]
    fn parts_at_hand_answer_without_the_daemon_also_once_they_left_its_cache() {
        let (dir, asked) = (Folder::new("held"), RefCell::new(Vec::new()));
        let (s, fetch) = (Streamed::new("id".into(), 100, "v".into()), fetcher(&dir, 100, &asked));
        assert!(s.read_held(0, 5).is_none());
        s.read(0, 5, &fetch).unwrap();
        std::fs::remove_file(dir.cache().join("p0")).unwrap();
        assert_eq!(s.read_held(2, 8).unwrap().unwrap(), content(100)[2..10]);
        assert!(s.read_held(5, 10).is_none(), "half of it isn't at hand");
        assert_eq!(s.read_held(100, 5).unwrap().unwrap(), b"", "past the end");
        // The one read longest ago goes first
        for n in 1..HELD as u64 {
            s.read(n * PART, 1, &fetch).unwrap();
        }
        s.read(0, 1, &fetch).unwrap();
        s.read(HELD as u64 * PART, 1, &fetch).unwrap();
        assert!(s.read_held(0, 1).is_some());
        assert!(s.read_held(PART, 1).is_none());
    }

    #[test]
    fn a_failed_or_short_or_wrong_part_is_an_error_never_a_short_read() {
        let (dir, asked) = (Folder::new("failed"), RefCell::new(Vec::new()));
        let (s, fetch) = (Streamed::new("id".into(), 30, "v".into()), fetcher(&dir, 30, &asked));
        let failing = |at: u64| if at < PART { fetch(at) } else { Err(Errno::ENOSPC) };
        assert_eq!(s.read(5, 10, &failing).unwrap_err().code(), libc::ENOSPC);
        let wrong = |_: u64| fetch(0);
        assert_eq!(s.read(25, 1, &wrong).unwrap_err().code(), libc::EIO);
        s.read(20, 1, &fetch).unwrap();
        OpenOptions::new().write(true).open(dir.cache().join("p2")).unwrap().set_len(3).unwrap();
        assert_eq!(s.read(20, 10, &fetch).unwrap_err().code(), libc::EIO);
        assert!(s.first_failure());
        assert!(!s.first_failure());
    }

    #[test]
    fn opens_parts_only_right_inside_the_cache() {
        let dir = Folder::new("inside");
        let cache = dir.cache();
        std::fs::write(cache.join("p"), "part").unwrap();
        std::fs::write(dir.0.join("secret"), "x").unwrap();
        std::os::unix::fs::symlink(dir.0.join("secret"), cache.join("link")).unwrap();
        std::fs::create_dir_all(cache.join("sub")).unwrap();
        std::fs::write(cache.join("sub/p"), "x").unwrap();
        assert_eq!(open_part(&cache, &cache.join("p"), 40).unwrap().len, 4);
        for outside in ["../secret", "link", "sub", "sub/p"] {
            let refused = open_part(&cache, &cache.join(outside), 0).err().map(|e| e.kind());
            assert!(refused.is_some_and(|kind| kind != std::io::ErrorKind::NotFound), "{outside}");
        }
        assert_eq!(open_part(&cache, &cache.join("gone"), 0).err().unwrap().kind(), std::io::ErrorKind::NotFound);
    }
}
