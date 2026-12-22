// What the drive tells the daemon about apps writing through it (#64): a file open for writing, and its last writer
// closing it. The posts go out from a queue, in order, on one thread of their own: no request of the drive ever waits
// on the daemon, and a daemon that is down or slow only delays them.
//
// They are best effort: a full queue drops the oldest, and one the daemon fails isn't sent again. The daemon falls back
// on watching the backing store, as for anything written there directly. A close that says a write was refused is
// the exception: the file may be cut short, and the daemon mustn't upload it as it is (#300). A full queue never drops
// that one, and while the daemon can't take it (not there, stuck, or failing on its side with a 5xx) it is sent
// again, with what came after it waiting behind it. A daemon that answers it with a 4xx understood it and said no,
// and would say no again: it is dropped then, and logged, so it can't hold up every notice after it.
//
// Nor does the drive ending lose one (#322): an orderly eject (a remount, a layout switch) ends the drive while the
// daemon goes on. The notices never dropped that are still queued then (refused closes first) go on being sent, and
// tried again, for up to NOTICE_DRAIN more; best-effort ones are dropped, then and after; and the end (finish, or the
// last handle going) waits for that.

use std::collections::VecDeque;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crate::daemon::{DaemonError, NOTICE_TIMEOUT};

/// How many best-effort notices wait at most; past that, the oldest one goes.
pub const NOTICE_QUEUE_MAX: usize = 1024;
/// How soon a refused close the daemon couldn't take is sent again.
pub const NOTICE_RETRY: Duration = Duration::from_secs(2);
/// How long refused closes still queued when the drive ends are still sent for (#322): a daemon that didn't answer one
/// in time is given one more try, with a second to spare. A try under way at its end runs out.
pub const NOTICE_DRAIN: Duration = Duration::from_secs(NOTICE_TIMEOUT.as_secs() + NOTICE_RETRY.as_secs() + 1);
/// How often at most the sender logs that a refused close still can't reach the daemon.
const NOTICE_STUCK_LOG_EVERY: Duration = Duration::from_secs(60);

/// One post to the daemon. Paths are relative to the drive's top, as in /vfs/rename.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Notice {
    /// An app opened the file for writing (the first of its writers), or its writers' session turned replacing (see
    /// fs.rs's WriteSession); and a replacing one again every KEEPALIVE_EVERY while it lasts
    Writing { path: String, replacing: bool },
    /// The file's last writer closed it: `refused` when a write or growth to it was refused for room (so it may be cut
    /// short), `replaced` when the session replaced it
    Closed { path: String, refused: bool, replaced: bool },
    /// The guard refused a write for lack of room on the system disk (#299): at most one every 30 s, as it logs them
    /// (see fs.rs's LocalRoom::report_to)
    Refused { needed: u64, available: u64 },
    /// An app let go of a working copy in the Shared with me folder (#635), by its open's token (its path for an older
    /// daemon): `refused` when a write or growth to it was refused for room, so it never uploads
    SharedClosed { token: Option<String>, path: String, refused: bool },
}

impl Notice {
    pub fn route(&self) -> &'static str {
        match self {
            Notice::Writing { .. } => "/vfs/writing",
            Notice::Closed { .. } => "/vfs/closed",
            Notice::Refused { .. } => "/vfs/refused",
            Notice::SharedClosed { .. } => "/vfs/shared/closed",
        }
    }

    pub fn body(&self) -> serde_json::Value {
        match self {
            Notice::Writing { path, replacing } => serde_json::json!({ "path": path, "replacing": replacing }),
            Notice::Closed { path, refused, replaced } => {
                serde_json::json!({ "path": path, "refused": refused, "replaced": replaced })
            }
            Notice::Refused { needed, available } => serde_json::json!({ "needed": needed, "available": available }),
            Notice::SharedClosed { token, path, refused } => {
                serde_json::json!({ "token": token, "path": path, "refused": refused })
            }
        }
    }

    /// A close after a refused write: the daemon must hear of it, so it is never dropped.
    fn never_dropped(&self) -> bool {
        // A working copy's close queues its upload: the daemon waits for it
        matches!(self, Notice::Closed { refused: true, .. } | Notice::SharedClosed { .. })
    }
}

// A panic in one thread mustn't make every later use fail on a poisoned lock
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

struct Queue {
    /// Each with its number, in the order queued (see wait_until_sent)
    notices: VecDeque<(u64, Notice)>,
    /// How many of them are best effort
    best_effort: usize,
    /// The drive ended (finish, or the last Notices gone): the sender sends only refused closes still queued, until
    /// `drain_until`, then stops
    ended: bool,
    drain_until: Option<Instant>,
    /// The sender has stopped (or never started): nothing queued would go out
    stopped: bool,
    /// The number the next notice queued gets, and the one the sender has in hand, if any
    next_seq: u64,
    in_flight: Option<u64>,
}

/// When the sender logs a refused close the daemon can't take yet: at its first failed try, then at most every
/// NOTICE_STUCK_LOG_EVERY, with how many tries it has taken so far.
#[derive(Default)]
struct StuckLog {
    tries: u32,
    logged: Option<Instant>,
}

impl StuckLog {
    /// Another try failed, at `now`: the tries so far, when a line is due.
    fn failed(&mut self, now: Instant) -> Option<u32> {
        self.tries = self.tries.saturating_add(1);
        let due = self.logged.is_none_or(|at| now.saturating_duration_since(at) >= NOTICE_STUCK_LOG_EVERY);
        if due {
            self.logged = Some(now);
        }
        due.then_some(self.tries)
    }
}

/// Whether a refused close the daemon didn't take is worth sending again: it wasn't reached, didn't answer in time,
/// or failed on its side (5xx). A 4xx is the daemon declining it, which it would do again.
fn worth_retrying(err: &DaemonError) -> bool {
    err.status.is_none_or(|status| status >= 500)
}

/// The queue, shared by Notices and its sender's thread, and the signal that it changed.
struct Shared {
    queue: Mutex<Queue>,
    changed: Condvar,
}

/// The queue of notices, and the thread that sends them. The thread ends once finish is called or the last
/// Arc<Notices> goes, as soon as no refused close is left to send, and at most NOTICE_DRAIN later.
pub struct Notices {
    shared: Arc<Shared>,
    drain: Duration,
    sender: Mutex<Option<JoinHandle<()>>>,
}

impl Notices {
    /// Starts the sender, which posts each notice through `send`.
    pub fn start(send: impl Fn(&Notice) -> Result<(), DaemonError> + Send + 'static) -> Arc<Notices> {
        Notices::start_draining(NOTICE_RETRY, NOTICE_DRAIN, send)
    }

    /// start, with refused closes sent again every `retry` (a test's, shorter than NOTICE_RETRY), and none sent once
    /// the drive ends.
    #[cfg(test)]
    pub(crate) fn start_retrying_every(
        retry: Duration,
        send: impl Fn(&Notice) -> Result<(), DaemonError> + Send + 'static,
    ) -> Arc<Notices> {
        Notices::start_draining(retry, Duration::ZERO, send)
    }

    /// start, with refused closes sent again every `retry`, and for up to `drain` once the drive ends.
    pub(crate) fn start_draining(
        retry: Duration,
        drain: Duration,
        send: impl Fn(&Notice) -> Result<(), DaemonError> + Send + 'static,
    ) -> Arc<Notices> {
        let queue =
            Queue { notices: VecDeque::new(), best_effort: 0, ended: false, drain_until: None, stopped: false, next_seq: 0, in_flight: None };
        let shared = Arc::new(Shared { queue: Mutex::new(queue), changed: Condvar::new() });
        let sending = shared.clone();
        let started = std::thread::Builder::new().name("notices".into()).spawn(move || {
            sending.run(retry, send);
            let mut queue = lock(&sending.queue);
            queue.stopped = true;
            queue.notices.clear();
            queue.best_effort = 0;
            queue.in_flight = None;
            drop(queue);
            sending.changed.notify_all();
        });
        let sender = match started {
            Ok(handle) => Some(handle),
            Err(err) => {
                log!("protondrive-vfs: couldn't start telling the daemon about writes ({err}): it watches files instead");
                lock(&shared.queue).stopped = true;
                None
            }
        };
        Arc::new(Notices { shared, drain, sender: Mutex::new(sender) })
    }

    /// The drive ended: waits until the refused closes still queued have gone out, at most NOTICE_DRAIN (and a send
    /// under way). A best-effort notice queued after this is dropped; one never dropped still goes out while the drain
    /// lasts. Later calls return at once.
    pub fn finish(&self) {
        {
            let mut queue = lock(&self.shared.queue);
            if !queue.ended {
                queue.ended = true;
                queue.drain_until = Some(Instant::now() + self.drain);
            }
        }
        self.shared.changed.notify_all();
        let sender = lock(&self.sender).take();
        if let Some(sender) = sender {
            let _ = sender.join();
        }
    }

    /// Queues `notice` for the daemon. Never waits on the daemon: it only takes the queue's lock, which the sender
    /// holds only to take a notice off it or put one back.
    pub fn send(&self, notice: Notice) {
        let mut queue = lock(&self.shared.queue);
        let drained = queue.drain_until.is_none_or(|until| Instant::now() >= until);
        if queue.stopped || (queue.ended && (!notice.never_dropped() || drained)) {
            return;
        }
        if !notice.never_dropped() {
            if queue.best_effort >= NOTICE_QUEUE_MAX {
                if let Some(oldest) = queue.notices.iter().position(|(_, n)| !n.never_dropped()) {
                    queue.notices.remove(oldest);
                    queue.best_effort -= 1;
                }
            }
            queue.best_effort += 1;
        }
        let seq = queue.next_seq;
        queue.next_seq += 1;
        queue.notices.push_back((seq, notice));
        drop(queue);
        self.shared.changed.notify_all();
    }
}

impl Notices {
    /// Waits until every notice queued so far is done with (sent, or dropped), at most `bound`: what was queued then
    /// reaches the daemon ahead of a request sent after this (a rename, #323). By their numbers: notices aren't always
    /// done with in the order queued.
    pub fn wait_until_sent(&self, bound: Duration) {
        let until = Instant::now() + bound;
        let mut queue = lock(&self.shared.queue);
        let target = queue.next_seq;
        let pending = |queue: &Queue| {
            queue.in_flight.is_some_and(|seq| seq < target) || queue.notices.iter().any(|(seq, _)| *seq < target)
        };
        while pending(&queue) && !queue.stopped {
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return;
            }
            queue = match self.shared.changed.wait_timeout(queue, left) {
                Ok((queue, _)) => queue,
                Err(poisoned) => poisoned.into_inner().0,
            };
        }
    }
}

impl Drop for Notices {
    fn drop(&mut self) {
        self.finish();
    }
}

impl Shared {
    /// The sender's thread: each notice in turn, until the last Notices goes. A refused close the daemon couldn't
    /// take goes back to the head of the queue, and is sent again after `retry`.
    fn run(&self, retry: Duration, send: impl Fn(&Notice) -> Result<(), DaemonError>) {
        // How the refused close at the head keeps failing, for the log
        let mut stuck = StuckLog::default();
        while let Some((seq, notice)) = self.next() {
            // Sent without the queue's lock: queueing never waits on the daemon
            let Err(err) = send(&notice) else {
                stuck = StuckLog::default();
                self.done_with_one();
                continue;
            };
            // Best effort: dropped
            if !notice.never_dropped() {
                self.done_with_one();
                continue;
            }
            let Notice::Closed { path, .. } = &notice else {
                self.done_with_one();
                continue;
            };
            if !worth_retrying(&err) {
                self.done_with_one();
                let status = err.status.unwrap_or_default();
                log!(
                    "protondrive-vfs: the daemon declined to hear that a write to {path:?} was refused ({status}: {}): \
                     it may upload the file as it is",
                    err.message
                );
                stuck = StuckLog::default();
                continue;
            }
            if let Some(tries) = stuck.failed(Instant::now()) {
                log!(
                    "protondrive-vfs: couldn't tell the daemon a write to {path:?} was refused (try {tries}, trying \
                     again every {retry:?}): {}",
                    err.message
                );
            }
            self.put_back(seq, notice);
            if !self.wait(retry) {
                return;
            }
        }
    }

    /// The notice at the head of the queue, taken off it, once there is one; once the drive ended, only a refused
    /// close, and None once there is none left or the drain is over.
    fn next(&self) -> Option<(u64, Notice)> {
        let mut queue = lock(&self.queue);
        loop {
            if queue.ended {
                if queue.drain_until.is_none_or(|until| Instant::now() >= until) {
                    return None;
                }
                let before = queue.notices.len();
                queue.notices.retain(|(_, n)| n.never_dropped());
                queue.best_effort = 0;
                if queue.notices.len() < before {
                    self.changed.notify_all(); // a wait_until_sent may be over
                }
                // Refused closes first: a working copy's close (#635) waiting on a stuck daemon mustn't use up the drain
                let refused = queue.notices.iter().position(|(_, n)| matches!(n, Notice::Closed { refused: true, .. }));
                let taken = match refused {
                    Some(at) => queue.notices.remove(at),
                    None => queue.notices.pop_front(),
                };
                queue.in_flight = taken.as_ref().map(|(seq, _)| *seq);
                return taken;
            }
            if let Some((seq, notice)) = queue.notices.pop_front() {
                if !notice.never_dropped() {
                    queue.best_effort -= 1;
                }
                queue.in_flight = Some(seq);
                return Some((seq, notice));
            }
            queue = self.changed.wait(queue).unwrap_or_else(|e| e.into_inner());
        }
    }

    /// The notice in hand went out, or was dropped.
    fn done_with_one(&self) {
        lock(&self.queue).in_flight = None;
        self.changed.notify_all();
    }

    /// A refused close, back at the head of the queue: what was queued behind it stays behind it.
    fn put_back(&self, seq: u64, notice: Notice) {
        let mut queue = lock(&self.queue);
        queue.in_flight = None;
        queue.notices.push_front((seq, notice));
    }

    /// Waits `retry`, whatever is queued meanwhile; false if the drive ends and its drain is over first.
    fn wait(&self, retry: Duration) -> bool {
        let mut until = Instant::now() + retry;
        let mut queue = lock(&self.queue);
        loop {
            if queue.ended {
                match queue.drain_until {
                    Some(drain_until) if Instant::now() < drain_until => until = until.min(drain_until),
                    _ => return false,
                }
            }
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return true;
            }
            queue = match self.changed.wait_timeout(queue, left) {
                Ok((queue, _)) => queue,
                Err(poisoned) => poisoned.into_inner().0,
            };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    fn writing(path: &str) -> Notice {
        Notice::Writing { path: path.into(), replacing: false }
    }

    fn refused_close(path: &str) -> Notice {
        Notice::Closed { path: path.into(), refused: true, replaced: false }
    }

    fn failed() -> DaemonError {
        DaemonError { errno: libc::EIO, message: "can't reach the daemon".into(), stuck: false, status: None }
    }

    fn answered(status: u16) -> DaemonError {
        let message = format!("the daemon answered {status}");
        DaemonError { errno: libc::EIO, message, stuck: false, status: Some(status) }
    }

    fn stuck() -> DaemonError {
        let message = "the daemon didn't answer within 5s".into();
        DaemonError { errno: libc::EIO, message, stuck: true, status: None }
    }

    /// Notices whose daemon fails the first try of the refused close of "cut.bin" with `err`, and takes everything
    /// else; what was delivered, and what was tried, in order.
    fn failing_once(err: DaemonError) -> (Arc<Notices>, Delivered, Delivered) {
        let (sent, tries) = (Delivered::default(), Delivered::default());
        let (recorded, tried) = (sent.clone(), tries.clone());
        let notices = Notices::start_retrying_every(Duration::from_millis(10), move |notice| {
            let mut tried = tried.lock().unwrap();
            tried.push(notice.clone());
            if *notice == refused_close("cut.bin") && tried.len() == 1 {
                return Err(DaemonError { message: err.message.clone(), ..err });
            }
            recorded.lock().unwrap().push(notice.clone());
            Ok(())
        });
        (notices, sent, tries)
    }

    /// Until `done` says so, at most 10 s.
    fn until(what: &str, done: impl Fn() -> bool) {
        let started = Instant::now();
        while !done() {
            assert!(started.elapsed() < Duration::from_secs(10), "{what} never happened");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// What reached the daemon, in order.
    type Delivered = Arc<Mutex<Vec<Notice>>>;

    fn delivered(sent: &Delivered) -> Vec<Notice> {
        sent.lock().unwrap().clone()
    }

    /// A send that holds the first notice it gets until the gate opens, and records each notice as delivered.
    struct Gate {
        held: Arc<(Mutex<(bool, bool)>, Condvar)>,
    }

    impl Gate {
        fn new() -> Gate {
            Gate { held: Arc::new((Mutex::new((false, false)), Condvar::new())) }
        }

        fn send(&self, sent: Delivered) -> impl Fn(&Notice) -> Result<(), DaemonError> + Send + 'static {
            let held = self.held.clone();
            move |notice| {
                let (state, changed) = &*held;
                let mut state = state.lock().unwrap();
                state.0 = true; // the sender is in
                changed.notify_all();
                while !state.1 {
                    state = changed.wait(state).unwrap();
                }
                sent.lock().unwrap().push(notice.clone());
                Ok(())
            }
        }

        /// Until the sender has a notice in hand and waits at the gate.
        fn until_held(&self) {
            let (state, changed) = &*self.held;
            let started = Instant::now();
            let mut state = state.lock().unwrap();
            while !state.0 {
                assert!(started.elapsed() < Duration::from_secs(10), "the sender never took a notice");
                state = changed.wait_timeout(state, Duration::from_millis(50)).unwrap().0;
            }
        }

        fn open(&self) {
            let (state, changed) = &*self.held;
            state.lock().unwrap().1 = true;
            changed.notify_all();
        }
    }

    #[test]
    fn each_notice_posts_its_route_and_body() {
        let posts = [
            (Notice::Writing { path: "Docs/a b.txt".into(), replacing: true }, "/vfs/writing"),
            (Notice::Closed { path: "Docs/a b.txt".into(), refused: false, replaced: true }, "/vfs/closed"),
            (Notice::Refused { needed: 10, available: 4_000_000_000 }, "/vfs/refused"),
        ];
        let bodies = [
            serde_json::json!({ "path": "Docs/a b.txt", "replacing": true }),
            serde_json::json!({ "path": "Docs/a b.txt", "refused": false, "replaced": true }),
            serde_json::json!({ "needed": 10, "available": 4_000_000_000u64 }),
        ];
        for ((notice, route), body) in posts.into_iter().zip(bodies) {
            assert_eq!((notice.route(), notice.body()), (route, body));
        }
    }

    #[test]
    fn notices_go_out_in_order() {
        let sent: Delivered = Arc::default();
        let (recorded, threads) = (sent.clone(), Arc::new(Mutex::new(Vec::new())));
        let named = threads.clone();
        let notices = Notices::start(move |notice| {
            named.lock().unwrap().push(std::thread::current().name().map(String::from));
            recorded.lock().unwrap().push(notice.clone());
            Ok(())
        });
        let closed = Notice::Closed { path: "a.txt".into(), refused: false, replaced: true };
        let all = [writing("a.txt"), closed, writing("b")];
        for notice in all.clone() {
            notices.send(notice);
        }
        until("the three notices going out", || delivered(&sent).len() == 3);
        assert_eq!(delivered(&sent), all);
        assert!(threads.lock().unwrap().iter().all(|t| t.as_deref() == Some("notices")), "{threads:?}");
    }

    #[test]
    fn sending_never_waits_for_the_daemon() {
        let gate = Gate::new();
        let notices = Notices::start(gate.send(Arc::default()));
        notices.send(writing("held"));
        gate.until_held();
        // The sender is stuck on the daemon: queueing still returns at once
        let started = Instant::now();
        for i in 0..2000 {
            notices.send(writing(&i.to_string()));
            notices.send(refused_close(&i.to_string()));
        }
        assert!(started.elapsed() < Duration::from_secs(1), "took {:?}", started.elapsed());
        gate.open();
    }

    #[test]
    fn a_full_queue_drops_the_oldest_best_effort_notice() {
        let (gate, sent) = (Gate::new(), Delivered::default());
        let notices = Notices::start(gate.send(sent.clone()));
        notices.send(writing("held"));
        gate.until_held();
        for i in 0..1030 {
            notices.send(writing(&i.to_string()));
        }
        // Never dropped, and drops nothing: a marker for the end
        notices.send(refused_close("end"));
        gate.open();
        until("the queue draining", || delivered(&sent).last() == Some(&refused_close("end")));
        let mut expected = vec![writing("held")];
        expected.extend((6..1030).map(|i| writing(&i.to_string())));
        expected.push(refused_close("end"));
        assert_eq!(delivered(&sent).len(), 1 + NOTICE_QUEUE_MAX + 1);
        assert_eq!(delivered(&sent), expected, "the first six are the ones gone");
    }

    #[test]
    fn a_failed_best_effort_notice_is_dropped() {
        let (sent, tries) = (Delivered::default(), Arc::new(Mutex::new(Vec::new())));
        let (recorded, tried) = (sent.clone(), tries.clone());
        // A close that wasn't refused is best effort too
        let lost_close = Notice::Closed { path: "lost".into(), refused: false, replaced: true };
        let failing = [writing("lost"), lost_close.clone()];
        let notices = Notices::start_retrying_every(Duration::from_millis(10), move |notice| {
            tried.lock().unwrap().push(notice.clone());
            if failing.contains(notice) {
                return Err(failed());
            }
            recorded.lock().unwrap().push(notice.clone());
            Ok(())
        });
        for notice in [writing("lost"), lost_close.clone(), writing("next")] {
            notices.send(notice);
        }
        until("the next notice going out", || delivered(&sent) == [writing("next")]);
        assert_eq!(*tries.lock().unwrap(), [writing("lost"), lost_close, writing("next")], "each tried once");
    }

    #[test]
    fn refused_closes_are_never_dropped_and_retry_in_order() {
        assert_eq!(NOTICE_RETRY, Duration::from_secs(2));
        // The daemon fails the refused close twice, then takes it; what was queued behind it waits
        let (sent, tries) = (Delivered::default(), Arc::new(Mutex::new(Vec::<(Notice, Instant)>::new())));
        let (recorded, tried) = (sent.clone(), tries.clone());
        let retry = Duration::from_millis(50);
        let notices = Notices::start_retrying_every(retry, move |notice| {
            let mut tried = tried.lock().unwrap();
            tried.push((notice.clone(), Instant::now()));
            if *notice == refused_close("cut.bin") && tried.len() <= 2 {
                return Err(failed());
            }
            recorded.lock().unwrap().push(notice.clone());
            Ok(())
        });
        notices.send(refused_close("cut.bin"));
        notices.send(writing("after.txt"));
        until("both going out", || delivered(&sent).len() == 2);
        assert_eq!(delivered(&sent), [refused_close("cut.bin"), writing("after.txt")], "delivered once, in order");
        let tries = tries.lock().unwrap();
        let tried: Vec<&Notice> = tries.iter().map(|(n, _)| n).collect();
        let cut = refused_close("cut.bin");
        assert_eq!(tried, [&cut, &cut, &cut, &writing("after.txt")]);
        for pair in tries.windows(2).take(2) {
            let waited = pair[1].1 - pair[0].1;
            assert!(waited >= retry, "tried again after {waited:?}");
        }

        // 2000 refused closes behind a full queue of best-effort notices: every one gets there, in order
        let (gate, sent) = (Gate::new(), Delivered::default());
        let notices = Notices::start(gate.send(sent.clone()));
        notices.send(writing("held"));
        gate.until_held();
        for i in 0..NOTICE_QUEUE_MAX {
            notices.send(writing(&i.to_string()));
        }
        for i in 0..2000 {
            notices.send(refused_close(&i.to_string()));
        }
        notices.send(writing("last")); // drops the oldest best-effort one, never a refused close
        gate.open();
        until("the queue draining", || delivered(&sent).last() == Some(&writing("last")));
        let closes: Vec<Notice> = delivered(&sent).into_iter().filter(|n| matches!(n, Notice::Closed { .. })).collect();
        assert_eq!(closes, (0..2000).map(|i| refused_close(&i.to_string())).collect::<Vec<_>>());
        let best_effort = delivered(&sent).len() - 2000;
        assert_eq!(best_effort, 1 + NOTICE_QUEUE_MAX, "the held one, and a full queue");
        assert!(!delivered(&sent).contains(&writing("0")), "the oldest went");
    }

    #[test]
    fn a_refused_close_the_daemon_declines_is_dropped_and_the_next_one_goes_out() {
        // A 4xx: the daemon understood it and said no, and will say no again
        for status in [400, 404] {
            let (notices, sent, tries) = failing_once(answered(status));
            notices.send(refused_close("cut.bin"));
            notices.send(writing("next"));
            until("the next notice going out", || delivered(&sent) == [writing("next")]);
            assert_eq!(delivered(&tries), [refused_close("cut.bin"), writing("next")], "{status}: tried once");
        }
    }

    #[test]
    fn a_refused_close_is_retried_while_the_daemon_cant_take_it() {
        // Not reached, not answering in time, or failing on its side (5xx)
        for err in [failed(), stuck(), answered(500), answered(503)] {
            let what = format!("{err:?}");
            let (notices, sent, tries) = failing_once(err);
            notices.send(refused_close("cut.bin"));
            notices.send(writing("next"));
            until("both going out", || delivered(&sent).len() == 2);
            assert_eq!(delivered(&sent), [refused_close("cut.bin"), writing("next")], "{what}");
            let cut = refused_close("cut.bin");
            assert_eq!(delivered(&tries), [cut.clone(), cut, writing("next")], "{what}: tried again");
        }
    }

    #[test]
    fn a_refused_close_that_keeps_failing_is_logged_at_most_once_a_minute() {
        assert_eq!(NOTICE_STUCK_LOG_EVERY, Duration::from_secs(60));
        let (start, s) = (Instant::now(), Duration::from_secs);
        let mut log = StuckLog::default();
        // The first failure, then a line a minute, with the tries so far
        assert_eq!(log.failed(start), Some(1));
        for t in (2..60).step_by(2) {
            assert_eq!(log.failed(start + s(t)), None, "{t} s on");
        }
        assert_eq!(log.failed(start + s(60)), Some(31));
        assert_eq!(log.failed(start + s(62)), None);
        assert_eq!(log.failed(start + s(120)), Some(33));
        // Once it got through, the next one that fails is logged at once
        let mut log = StuckLog::default();
        assert_eq!(log.failed(start + s(122)), Some(1));
    }

    /// A daemon that answers the refused close of "cut.bin" only at its third try (late), and takes everything else.
    fn answering_late() -> (impl Fn(&Notice) -> Result<(), DaemonError> + Send + 'static, Delivered) {
        let sent = Delivered::default();
        let (recorded, tries) = (sent.clone(), Arc::new(Mutex::new(0)));
        let send = move |notice: &Notice| {
            if *notice == refused_close("cut.bin") {
                let mut tries = tries.lock().unwrap();
                *tries += 1;
                if *tries < 3 {
                    return Err(failed());
                }
            }
            recorded.lock().unwrap().push(notice.clone());
            Ok(())
        };
        (send, sent)
    }

    #[test]
    fn a_refused_close_still_queued_goes_out_after_the_last_handle() {
        // An orderly eject: the drive's session ends with a refused close the daemon hasn't taken yet (#322)
        let (send, sent) = answering_late();
        let notices = Notices::start_draining(Duration::from_millis(10), Duration::from_secs(5), send);
        notices.send(refused_close("cut.bin"));
        notices.send(writing("best effort"));
        drop(notices); // waits for it
        assert_eq!(delivered(&sent), [refused_close("cut.bin")], "the refused close, never what's best effort");
    }

    #[test]
    fn finishing_waits_for_queued_refused_closes_with_handles_left() {
        let (send, sent) = answering_late();
        let notices = Notices::start_draining(Duration::from_millis(10), Duration::from_secs(5), send);
        let other = notices.clone(); // a thread of the drive's, say
        notices.send(refused_close("cut.bin"));
        notices.finish();
        assert_eq!(delivered(&sent), [refused_close("cut.bin")]);
        notices.send(refused_close("later.bin")); // after the end: nothing goes out, nothing waits
        drop(notices);
        drop(other);
        assert_eq!(delivered(&sent), [refused_close("cut.bin")]);
    }

    fn shared_closed(path: &str) -> Notice {
        Notice::SharedClosed { token: None, path: path.into(), refused: false }
    }

    #[test]
    fn once_the_drive_ends_refused_closes_go_first_and_late_best_effort_notices_are_dropped() {
        let (gate, sent) = (Gate::new(), Delivered::default());
        let notices = Notices::start_draining(Duration::from_millis(10), Duration::from_secs(5), gate.send(sent.clone()));
        notices.send(writing("held"));
        gate.until_held();
        notices.send(shared_closed("Shared/doc.odt"));
        notices.send(refused_close("cut.bin"));
        let finishing = {
            let notices = notices.clone();
            std::thread::spawn(move || notices.finish())
        };
        until("the end", || lock(&notices.shared.queue).ended);
        notices.send(writing("late")); // best effort, after the end: dropped
        gate.open();
        finishing.join().unwrap();
        let expected = [writing("held"), refused_close("cut.bin"), shared_closed("Shared/doc.odt")];
        assert_eq!(delivered(&sent), expected);
        notices.send(refused_close("after.bin")); // the drain over: kept nowhere
        assert!(lock(&notices.shared.queue).notices.is_empty());
    }

    #[test]
    fn the_wait_for_queued_refused_closes_is_bounded() {
        assert_eq!(NOTICE_DRAIN, NOTICE_TIMEOUT + NOTICE_RETRY + Duration::from_secs(1));
        let notices = Notices::start_draining(Duration::from_millis(10), Duration::from_millis(200), |_| Err(failed()));
        notices.send(refused_close("cut.bin"));
        let started = Instant::now();
        drop(notices);
        assert!(started.elapsed() < Duration::from_secs(2), "gave up once the drain was over");
    }

    #[test]
    fn waiting_until_sent_lets_what_was_queued_reach_the_daemon_first() {
        // A refused close queued just before a rename reaches the daemon ahead of it (#323)
        let (notices, sent, _) = failing_once(failed());
        notices.send(refused_close("cut.bin"));
        notices.wait_until_sent(Duration::from_secs(5));
        assert_eq!(delivered(&sent), [refused_close("cut.bin")]);
        // Bounded: a daemon that never takes it doesn't hold the rename up for ever
        let notices = Notices::start_retrying_every(Duration::from_millis(10), |_| Err(failed()));
        notices.send(refused_close("cut.bin"));
        let started = Instant::now();
        notices.wait_until_sent(Duration::from_millis(100));
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn waiting_until_sent_isnt_ended_by_later_notices_dropped_first() {
        let (gate, sent) = (Gate::new(), Delivered::default());
        let notices = Notices::start(gate.send(sent.clone()));
        notices.send(refused_close("cut.bin"));
        gate.until_held(); // in hand, the daemon slow to take it
        let (done, waited) = mpsc::channel();
        let waiting = notices.clone();
        let waiter = std::thread::spawn(move || {
            waiting.wait_until_sent(Duration::from_secs(10));
            let _ = done.send(());
        });
        for i in 0..=NOTICE_QUEUE_MAX {
            notices.send(writing(&format!("f{i}"))); // the last one drops the oldest of these
        }
        assert_eq!(waited.recv_timeout(Duration::from_millis(200)), Err(mpsc::RecvTimeoutError::Timeout));
        gate.open();
        waited.recv_timeout(Duration::from_secs(5)).expect("over once the refused close is out");
        waiter.join().unwrap();
        assert_eq!(delivered(&sent)[0], refused_close("cut.bin"));
    }

    #[test]
    fn the_sender_ends_with_the_last_handle() {
        let (alive, ended) = mpsc::channel::<()>();
        let notices = Notices::start(move |_| {
            let _ = &alive; // held by the sender's thread, and let go when it ends
            Ok(())
        });
        let other = notices.clone();
        drop(notices);
        assert_eq!(ended.recv_timeout(Duration::from_millis(300)), Err(mpsc::RecvTimeoutError::Timeout), "one is left");
        drop(other);
        assert_eq!(ended.recv_timeout(Duration::from_secs(5)), Err(mpsc::RecvTimeoutError::Disconnected));
    }
}
