//! M2-4 Watchdog & Monotonic Clock Domain primitives.
//!
//! * [`RingBuffer`] — bounded drop-oldest queue used to route high-frequency
//!   pointer / gaze streams from the native daemon to the host without
//!   unbounded memory growth or head-of-line blocking.
//! * [`ClockHandshake`] — QPC <-> `performance.now()` mapping exchanged once at
//!   startup so IPC v1 `*_qpc_us` timestamps share the host monotonic clock
//!   domain (see `docs/architecture/architecture-contract.md`).
//! * [`JobObjectWatchdog`] (Windows) — Win32 Job Object with
//!   `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` so the daemon exits with the host.

use serde::{Deserialize, Serialize};
use std::collections::VecDeque;

/// Bounded FIFO that drops the oldest element when full (drop-oldest policy).
#[derive(Debug, Clone)]
pub struct RingBuffer<T> {
    capacity: usize,
    items: VecDeque<T>,
    dropped: u64,
    pushed: u64,
}

impl<T> RingBuffer<T> {
    /// Creates a buffer with `capacity >= 1`; zero is clamped to 1 so the
    /// buffer can never lose its latest element.
    pub fn new(capacity: usize) -> Self {
        let capacity = capacity.max(1);
        Self {
            capacity,
            items: VecDeque::with_capacity(capacity),
            dropped: 0,
            pushed: 0,
        }
    }

    /// Pushes an item, evicting and returning the oldest item when full.
    pub fn push(&mut self, item: T) -> Option<T> {
        self.pushed += 1;
        if self.items.len() == self.capacity {
            let evicted = self.items.pop_front();
            self.dropped += 1;
            self.items.push_back(item);
            evicted
        } else {
            self.items.push_back(item);
            None
        }
    }

    /// Removes and returns the oldest item.
    pub fn pop(&mut self) -> Option<T> {
        self.items.pop_front()
    }

    /// Removes up to `max_items` oldest items in FIFO order.
    pub fn drain_oldest(&mut self, max_items: usize) -> Vec<T> {
        let take = max_items.min(self.items.len());
        self.items.drain(..take).collect()
    }

    pub fn capacity(&self) -> usize {
        self.capacity
    }

    pub fn len(&self) -> usize {
        self.items.len()
    }

    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    pub fn is_full(&self) -> bool {
        self.items.len() == self.capacity
    }

    pub fn dropped_count(&self) -> u64 {
        self.dropped
    }

    pub fn pushed_count(&self) -> u64 {
        self.pushed
    }

    pub fn iter(&self) -> impl Iterator<Item = &T> {
        self.items.iter()
    }

    pub fn snapshot(&self) -> Vec<T>
    where
        T: Clone,
    {
        self.items.iter().cloned().collect()
    }

    pub fn clear(&mut self) {
        self.items.clear();
    }
}

/// Startup handshake that binds the daemon's QPC clock to the host's
/// `performance.now()` monotonic clock (microseconds since host origin).
///
/// Both sides compute:
/// `monotonic_us(qpc) = monotonic_now_us + (qpc - qpc_now) * 1_000_000 / qpc_frequency`
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClockHandshake {
    /// QPC ticks per second (`QueryPerformanceFrequency`).
    pub qpc_frequency: u64,
    /// QPC value sampled when the handshake was produced.
    pub qpc_now: u64,
    /// `performance.now() * 1000` (microseconds) sampled at the same instant.
    pub monotonic_now_us: u64,
}

impl ClockHandshake {
    /// Builds a handshake from explicit samples. Returns `None` when
    /// `qpc_frequency == 0` (clock domain cannot be established).
    pub fn new(qpc_frequency: u64, qpc_now: u64, monotonic_now_us: u64) -> Option<Self> {
        if qpc_frequency == 0 {
            return None;
        }
        Some(Self {
            qpc_frequency,
            qpc_now,
            monotonic_now_us,
        })
    }

    /// Converts a QPC timestamp to the host monotonic microsecond domain.
    /// Returns `None` when the clock domain is invalid or the result would
    /// overflow `u64`/go negative (checked arithmetic, fail-closed).
    pub fn qpc_to_monotonic_us(&self, qpc: u64) -> Option<u64> {
        if self.qpc_frequency == 0 {
            return None;
        }
        let delta_ticks = qpc as i128 - self.qpc_now as i128;
        let delta_us = delta_ticks.checked_mul(1_000_000)? / self.qpc_frequency as i128;
        let value = self.monotonic_now_us as i128 + delta_us;
        if value < 0 || value > u64::MAX as i128 {
            return None;
        }
        Some(value as u64)
    }

    /// Converts a host monotonic microsecond timestamp back to QPC ticks.
    /// Returns `None` when invalid or when the result would be negative/overflow.
    pub fn monotonic_us_to_qpc(&self, monotonic_us: u64) -> Option<u64> {
        if self.qpc_frequency == 0 {
            return None;
        }
        let delta_us = monotonic_us as i128 - self.monotonic_now_us as i128;
        let delta_ticks = delta_us.checked_mul(self.qpc_frequency as i128)? / 1_000_000;
        let value = self.qpc_now as i128 + delta_ticks;
        if value < 0 || value > u64::MAX as i128 {
            return None;
        }
        Some(value as u64)
    }
}

/// Uses `QueryPerformanceCounter` / `QueryPerformanceFrequency` on Windows and
/// a monotonic `Instant`-based synthetic 1 GHz clock elsewhere (for host-side
/// tests / non-Windows builds).
pub fn query_qpc() -> (u64, u64) {
    #[cfg(windows)]
    {
        use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};
        let mut counter = 0i64;
        let mut frequency = 0i64;
        let ok_counter = unsafe { QueryPerformanceCounter(&mut counter) }.is_ok();
        let ok_freq = unsafe { QueryPerformanceFrequency(&mut frequency) }.is_ok();
        if ok_counter && ok_freq && counter >= 0 && frequency > 0 {
            return (counter as u64, frequency as u64);
        }
    }
    // Fallback: 1 GHz synthetic clock derived from a process-wide std Instant epoch.
    use std::sync::OnceLock;
    use std::time::Instant;
    static EPOCH: OnceLock<Instant> = OnceLock::new();
    let epoch = EPOCH.get_or_init(Instant::now);
    let nanos = epoch.elapsed().as_nanos().min(u64::MAX as u128) as u64;
    (nanos, 1_000_000_000)
}

#[cfg(windows)]
pub mod job_object {
    use std::mem::size_of;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob, JobObjectExtendedLimitInformation,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows::Win32::System::JobObjects::SetInformationJobObject;
    use windows::Win32::System::Threading::GetCurrentProcess;

    /// Win32 Job Object configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
    /// When the host (or this process) closes the last handle, every process in
    /// the job is terminated by the kernel — no orphan daemons.
    pub struct JobObjectWatchdog {
        handle: HANDLE,
    }

    // The handle is owned exclusively by this watchdog; callers must ensure
    // cross-thread use is synchronized by the caller.
    unsafe impl Send for JobObjectWatchdog {}

    impl JobObjectWatchdog {
        /// Creates an unnamed job object with KILL_ON_JOB_CLOSE set.
        pub fn create_kill_on_close() -> Result<Self, String> {
            let handle = unsafe { CreateJobObjectW(None, PCWSTR::null()) }
                .map_err(|e| format!("CreateJobObjectW failed: {e}"))?;
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = unsafe {
                SetInformationJobObject(
                    handle,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const std::ffi::c_void,
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            };
            if let Err(err) = ok {
                unsafe {
                    let _ = CloseHandle(handle);
                }
                return Err(format!(
                    "SetInformationJobObject(JobObjectExtendedLimitInformation) failed: {err}"
                ));
            }
            Ok(Self { handle })
        }

        /// Assigns `process` to this job. Returns an explicit error when the
        /// process is already in a non-nestable job or access is denied.
        pub fn assign_process(&self, process: HANDLE) -> Result<(), String> {
            unsafe { AssignProcessToJobObject(self.handle, process) }
                .map_err(|e| format!("AssignProcessToJobObject failed: {e}"))
        }

        /// Assigns the current process so it dies together with the host.
        pub fn assign_current_process(&self) -> Result<(), String> {
            self.assign_process(unsafe { GetCurrentProcess() })
        }

        /// Queries whether `process` is a member of this job.
        pub fn contains_process(&self, process: HANDLE) -> Result<bool, String> {
            let mut result = windows::Win32::Foundation::BOOL(0);
            unsafe { IsProcessInJob(process, self.handle, &mut result) }
                .map_err(|e| format!("IsProcessInJob failed: {e}"))?;
            Ok(result.as_bool())
        }

        /// Queries whether the current process belongs to this job.
        pub fn contains_current_process(&self) -> Result<bool, String> {
            self.contains_process(unsafe { GetCurrentProcess() })
        }

        pub fn raw_handle(&self) -> isize {
            self.handle.0 as isize
        }
    }

    impl Drop for JobObjectWatchdog {
        fn drop(&mut self) {
            if !self.handle.is_invalid() {
                unsafe {
                    let _ = CloseHandle(self.handle);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ring_buffer_drops_oldest_when_full() {
        let mut buffer: RingBuffer<u32> = RingBuffer::new(3);
        assert_eq!(buffer.capacity(), 3);
        assert!(buffer.is_empty());
        assert!(buffer.push(1).is_none());
        assert!(buffer.push(2).is_none());
        assert!(buffer.push(3).is_none());
        assert!(buffer.is_full());
        assert_eq!(buffer.push(4), Some(1));
        assert_eq!(buffer.push(5), Some(2));
        assert_eq!(buffer.snapshot(), vec![3, 4, 5]);
        assert_eq!(buffer.len(), 3);
        assert_eq!(buffer.pushed_count(), 5);
        assert_eq!(buffer.dropped_count(), 2);
        assert_eq!(buffer.pop(), Some(3));
        assert_eq!(buffer.snapshot(), vec![4, 5]);
        assert_eq!(buffer.drain_oldest(1), vec![4]);
        assert_eq!(buffer.drain_oldest(10), vec![5]);
        assert!(buffer.is_empty());
    }

    #[test]
    fn ring_buffer_zero_capacity_is_clamped_to_one() {
        let mut buffer: RingBuffer<&str> = RingBuffer::new(0);
        assert_eq!(buffer.capacity(), 1);
        assert!(buffer.push("a").is_none());
        assert_eq!(buffer.push("b"), Some("a"));
        assert_eq!(buffer.snapshot(), vec!["b"]);
        assert_eq!(buffer.iter().copied().collect::<Vec<_>>(), vec!["b"]);
        buffer.clear();
        assert!(buffer.is_empty());
    }

    #[test]
    fn ring_buffer_handles_high_frequency_250hz_stream() {
        // 2 seconds of 250 Hz samples through a 64-slot ring buffer: latest
        // samples survive, counters stay exact, memory stays bounded.
        let mut buffer: RingBuffer<u64> = RingBuffer::new(64);
        for seq in 0..500u64 {
            buffer.push(seq);
        }
        assert_eq!(buffer.len(), 64);
        assert_eq!(buffer.pushed_count(), 500);
        assert_eq!(buffer.dropped_count(), 436);
        let snapshot = buffer.snapshot();
        assert_eq!(snapshot.first().copied(), Some(436));
        assert_eq!(snapshot.last().copied(), Some(499));
    }

    #[test]
    fn handshake_maps_qpc_to_host_monotonic_domain() {
        // 10 MHz QPC (Windows typical), handshake at qpc=1_000_000 -> 250_000 us.
        let handshake = ClockHandshake::new(10_000_000, 1_000_000, 250_000).expect("valid handshake");
        assert_eq!(handshake.qpc_to_monotonic_us(1_000_000), Some(250_000));
        assert_eq!(handshake.qpc_to_monotonic_us(1_001_000), Some(250_100));
        assert_eq!(handshake.qpc_to_monotonic_us(1_000_000_000), Some(349_250_000));
        // Earlier QPC is allowed as long as the result stays non-negative.
        assert_eq!(handshake.qpc_to_monotonic_us(990_000), Some(249_000));
        assert_eq!(handshake.qpc_to_monotonic_us(0), Some(150_000));
        // Way before the origin underflows: fail closed.
        let early = ClockHandshake::new(10_000_000, 10_000_000, 100).unwrap();
        assert_eq!(early.qpc_to_monotonic_us(0), None);
    }

    #[test]
    fn handshake_round_trips_and_rejects_invalid_frequency() {
        let handshake = ClockHandshake::new(3_000_000, 42, 7_000).expect("valid");
        let us = handshake.monotonic_us_to_qpc(7_500).expect("convert");
        assert_eq!(us, 1_542); // 7_500 - 7_000 = 500us -> 1_500 ticks + 42
        assert_eq!(handshake.monotonic_us_to_qpc(7_000), Some(42));
        assert!(ClockHandshake::new(0, 0, 0).is_none());
        let mut invalid = handshake;
        invalid.qpc_frequency = 0;
        assert_eq!(invalid.qpc_to_monotonic_us(1), None);
        assert_eq!(invalid.monotonic_us_to_qpc(1), None);
    }

    #[test]
    fn handshake_does_not_overflow_on_extreme_inputs() {
        let handshake = ClockHandshake::new(10_000_000, 0, 0).unwrap();
        assert_eq!(handshake.qpc_to_monotonic_us(u64::MAX), None);
        assert_eq!(handshake.monotonic_us_to_qpc(u64::MAX), None);
        assert_eq!(handshake.monotonic_us_to_qpc(0), Some(0));
    }

    #[test]
    fn query_qpc_returns_positive_frequency() {
        let (counter_a, frequency) = query_qpc();
        assert!(frequency > 0);
        let (counter_b, frequency_b) = query_qpc();
        assert_eq!(frequency, frequency_b);
        assert!(counter_b >= counter_a);
    }

    #[cfg(windows)]
    #[test]
    fn job_object_kills_on_close_and_contains_current_process() {
        use super::job_object::JobObjectWatchdog;
        let job = JobObjectWatchdog::create_kill_on_close().expect("create kill-on-close job");
        // The test process may already belong to an outer job (CI runners do);
        // Windows 8+ supports nested jobs, so assignment must succeed.
        job.assign_current_process().expect("assign current process to job");
        assert_eq!(job.contains_current_process(), Ok(true));
        assert!(job.raw_handle() != 0);
        // Dropping closes the handle; KILL_ON_JOB_CLOSE would terminate the
        // process, so the test keeps `job` alive until the end of scope.
    }
}
