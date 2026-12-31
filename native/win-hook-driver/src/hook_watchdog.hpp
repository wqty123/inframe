#pragma once

// 1-second host heartbeat watchdog for L4 hook drivers (M4-2).
//
// When the newtype host stops sending heartbeats (agent crash, disconnect,
// stdio EOF), `HookWatchdogCoordinator::Tick(now_ms)` auto-runs
// `RollbackAll()` on every registered subsystem and then `DetachCleanly()` on
// every subsystem, in registration order, returning the target surface to its
// original rendering path. Timeout defaults to 1000 ms and is injectable for tests.

#include <cstdint>
#include <string>
#include <vector>

namespace newtype::hook {

/// Optional whitelisted L4 hook group (e.g. DirectWrite shadow cache, DXGI Present).
class IHookSubsystem {
public:
    virtual ~IHookSubsystem() = default;
    virtual const char* Name() const = 0;
    /// Attaches the subsystem's detours. Must leave no partial detours on failure.
    virtual bool Attach(std::string* error) = 0;
    /// Undoes every visual/state change so the target renders its original output.
    virtual void RollbackAll() = 0;
    /// Removes all detours. Must be idempotent and safe to call after RollbackAll().
    virtual void DetachCleanly() = 0;
    virtual bool IsAttached() const = 0;
};

class HeartbeatWatchdog {
public:
    static constexpr uint64_t kDefaultTimeoutMs = 1000;

    explicit HeartbeatWatchdog(uint64_t timeout_ms = kDefaultTimeoutMs)
        : timeout_ms_(timeout_ms == 0 ? kDefaultTimeoutMs : timeout_ms) {}

    void Arm(uint64_t now_ms) {
        armed_ = true;
        last_heartbeat_ms_ = now_ms;
    }

    void Disarm() { armed_ = false; }

    /// Refreshes the last-heartbeat timestamp; arms the watchdog if not yet armed.
    void Heartbeat(uint64_t now_ms) {
        if (!armed_) {
            Arm(now_ms);
            return;
        }
        if (now_ms > last_heartbeat_ms_) {
            last_heartbeat_ms_ = now_ms;
        }
    }

    bool IsArmed() const { return armed_; }
    uint64_t LastHeartbeatMs() const { return last_heartbeat_ms_; }
    uint64_t TimeoutMs() const { return timeout_ms_; }

    bool IsExpired(uint64_t now_ms) const {
        if (!armed_) {
            return false;
        }
        if (now_ms < last_heartbeat_ms_) {
            return false;
        }
        return (now_ms - last_heartbeat_ms_) >= timeout_ms_;
    }

private:
    uint64_t timeout_ms_ = kDefaultTimeoutMs;
    bool armed_ = false;
    uint64_t last_heartbeat_ms_ = 0;
};

/// Coordinates rollback + clean detach across all registered hook subsystems.
class HookWatchdogCoordinator {
public:
    static constexpr uint64_t kDefaultTimeoutMs = HeartbeatWatchdog::kDefaultTimeoutMs;

    explicit HookWatchdogCoordinator(uint64_t timeout_ms = kDefaultTimeoutMs) : watchdog_(timeout_ms) {}

    void Register(IHookSubsystem* subsystem) {
        if (subsystem != nullptr) {
            subsystems_.push_back(subsystem);
        }
    }

    void Arm(uint64_t now_ms) {
        torn_down_ = false;
        watchdog_.Arm(now_ms);
    }

    void Disarm() { watchdog_.Disarm(); }

    /// Host heartbeat. Arms when cold, otherwise refreshes the deadline.
    /// Returns true while the watchdog is armed (healthy).
    bool OnHeartbeat(uint64_t now_ms) {
        if (!torn_down_) {
            watchdog_.Heartbeat(now_ms);
        }
        return watchdog_.IsArmed();
    }

    /// Call periodically with the host monotonic clock. When the heartbeat is
    /// stale (>= timeout_ms) and teardown has not run yet, runs
    /// `RollbackAll()` on all subsystems, then `DetachCleanly()` on all
    /// subsystems, and returns true. Idempotent afterwards.
    bool Tick(uint64_t now_ms) {
        if (torn_down_ || !watchdog_.IsArmed() || !watchdog_.IsExpired(now_ms)) {
            return false;
        }
        torn_down_ = true;
        watchdog_.Disarm();
        RunRollbackAll();
        RunDetachCleanly();
        return true;
    }

    /// Explicit teardown path (e.g. Scenario F shutdown). Runs rollback + detach
    /// exactly once and disarms the watchdog. Returns true when it executed.
    bool Teardown() {
        if (torn_down_) {
            return false;
        }
        torn_down_ = true;
        watchdog_.Disarm();
        RunRollbackAll();
        RunDetachCleanly();
        return true;
    }

    bool Triggered() const { return torn_down_; }
    size_t RegisteredCount() const { return subsystems_.size(); }
    uint64_t TimeoutMs() const { return watchdog_.TimeoutMs(); }

private:
    void RunRollbackAll() {
        for (auto* subsystem : subsystems_) {
            if (subsystem != nullptr) {
                subsystem->RollbackAll();
            }
        }
    }

    void RunDetachCleanly() {
        for (auto* subsystem : subsystems_) {
            if (subsystem != nullptr) {
                subsystem->DetachCleanly();
            }
        }
    }

    HeartbeatWatchdog watchdog_;
    std::vector<IHookSubsystem*> subsystems_;
    bool torn_down_ = false;
};

} // namespace newtype::hook
