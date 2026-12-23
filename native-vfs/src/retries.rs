//! The opens told to look their path up again (#752), which the kernel does once: a second time, the app gets the error.
//! So until such an open is done, no other one starts to read its file in parts, which could have it told so again.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// How long one is waited for. It is back within a moment, unless its app was killed.
const BACK_WITHIN: Duration = Duration::from_secs(2);

/// Each by its path and the thread that opens it; `until` is None once it is back.
#[derive(Default)]
pub struct Retries {
    all: Vec<Retry>,
    last_id: u64,
}

struct Retry {
    id: u64,
    rel: PathBuf,
    tid: u32,
    until: Option<Instant>,
}

impl Retries {
    /// It was told to look again at `now`.
    pub fn told(&mut self, rel: &Path, tid: u32, now: Instant) {
        self.all.retain(|retry| retry.until.is_none_or(|until| now < until));
        self.last_id += 1;
        self.all.push(Retry { id: self.last_id, rel: rel.to_path_buf(), tid, until: Some(now + BACK_WITHIN) });
    }

    /// An open has come. If it is one of them, it has as long as it takes from now on, until `done` with what this gives.
    pub fn back(&mut self, rel: &Path, tid: u32) -> Option<u64> {
        let retry = self.all.iter_mut().find(|retry| retry.until.is_some() && retry.rel == rel && retry.tid == tid)?;
        retry.until = None;
        Some(retry.id)
    }

    /// It is open, or failed. The thread may be at its next open already, which can be one of them too.
    pub fn done(&mut self, id: u64) {
        self.all.retain(|retry| retry.id != id);
    }

    /// Whether an open of the path by another thread is one of them.
    pub fn others(&self, rel: &Path, tid: u32, now: Instant) -> bool {
        self.all.iter().any(|retry| retry.rel == rel && retry.tid != tid && retry.until.is_none_or(|until| now < until))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_open_told_to_look_again_keeps_others_off_until_it_is_done() {
        let (film, now) = (Path::new("film.mkv"), Instant::now());
        let mut retries = Retries::default();
        assert!(!retries.others(film, 2, now));
        retries.told(film, 1, now);
        assert!(retries.others(film, 2, now));
        assert!(!retries.others(film, 1, now), "never itself");
        assert!(!retries.others(Path::new("other.mkv"), 2, now));
        let id = retries.back(film, 1).unwrap();
        assert!(retries.others(film, 2, now + 100 * BACK_WITHIN), "however long its download takes");
        retries.done(id);
        assert!(!retries.others(film, 2, now));
    }

    #[test]
    fn an_open_that_ends_late_leaves_the_next_one_of_its_thread_alone() {
        let (film, now) = (Path::new("film.mkv"), Instant::now());
        let mut retries = Retries::default();
        retries.told(film, 1, now);
        let first = retries.back(film, 1).unwrap();
        retries.told(film, 1, now);
        let second = retries.back(film, 1).unwrap();
        retries.done(first);
        assert!(retries.others(film, 2, now));
        retries.done(second);
        assert!(retries.all.is_empty());
    }

    #[test]
    fn one_that_never_comes_back_is_not_waited_for() {
        let (film, now) = (Path::new("film.mkv"), Instant::now());
        let mut retries = Retries::default();
        retries.told(film, 1, now);
        assert!(!retries.others(film, 2, now + BACK_WITHIN));
        retries.told(film, 3, now + BACK_WITHIN);
        assert_eq!(retries.all.len(), 1, "nor kept");
        assert!(retries.back(film, 9).is_none());
        assert!(retries.others(film, 2, now + BACK_WITHIN), "another open is not it");
    }
}
