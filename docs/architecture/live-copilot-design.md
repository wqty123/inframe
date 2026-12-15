# Live Co-Pilot — Speculative Actuation with Human Priority

`@inframe/live-copilot` is the actuation core behind scenarios where the agent does things on screen while the user watches and can take over at any instant (voice+video guided editing, form filling, in-place rewrites). The package owns **no timers, no I/O and no OS handles**: it is a deterministic state machine driven by host events, so every transition is unit-testable.

## 1. State machine

```text
                 startListening()                startActing()
      ┌──────┐ ─────────────────▶ ┌───────────┐ ──────────────▶ ┌────────┐
      │ idle │                    │ listening │                 │ acting │◀──────────┐
      └──────┘ ◀───────────────── └───────────┘ ◀────────────── └────────┘           │
         ▲        stopListening()        ▲       plan completes / rejected           │ confirm()
         │                               │                                             │
         │ reset()                physical pointer / key          ┌────────────────────┴───┐
         │                        during acting or pause         │ paused_for_confirmation │
  ┌────────────────┐ ◀──────────────────────────────────────────  └────────────────────────┘
  │ human_override │                                              reject() / tick() timeout → rollback + abort
  └────────────────┘
         │ double Esc (from any state) → idle, panic stop, rollback
```

| State | Meaning |
|---|---|
| `idle` | nothing loaded, nothing running |
| `listening` | user is speaking / gesturing; a plan may be loaded and speculated, nothing is actuated |
| `acting` | the plan loop is executing steps (including injected pointer motion) |
| `paused_for_confirmation` | stopped on an irreversible step, waiting for `confirm()` / `reject()` |
| `human_override` | physical input preempted the run; committed actions were rolled back; needs `reset()` or a new `loadPlan()` |

A plan run returns to the state it was started from (`listening` or `idle`) when it completes, is rejected, times out or fails. A takeover or panic stop always lands in `human_override` / `idle`.

## 2. Plans and steps

```ts
type CopilotStep = {
  id: string;
  label: string;
  irreversible?: boolean;     // pauses for confirm() when pauseBeforeIrreversible (default true)
  action?: IReversibleAction; // executed via CopilotTransactionPort (TransactionCoordinator) or prepare/commit directly
  run?: (ctx) => void | Promise<void>; // injected actuation (synthetic input, clipboard, agent call …)
  target?: { x: number; y: number };   // screen-space pointer goal animated by moveCursorTowards()
};
```

- `loadPlan(plan)` is refused with `COPILOT_BUSY` while acting or awaiting confirmation; it replaces any previous plan otherwise and raises the coaching overlay.
- Steps execute strictly in order. Each step emits `step_started` → (`step_completed` | `step_skipped` + `plan_aborted`).
- A step that throws aborts the plan with reason `step_failed`, rolls back every earlier committed action LIFO and returns to the resume state.
- A step with `target` blocks until the host has moved the cursor onto the target through `moveCursorTowards(target, dtMs)` (or the move is aborted by an override). Without a known cursor the target is reported once as an injected pointer event and does not block.

## 3. Speculative actuation

While the user is still talking (state `listening`) the host may call `speculate()`. It runs `prepare()` on the next pending step's `IReversibleAction` and caches it, emitting `speculation_prepared`. When `startActing()` (or `confirm()` for a pre-staged irreversible step) reaches that step, the action is committed **without calling `prepare()` again**. If the plan is cleared or replaced while `prepare()` is in flight, the staged action is rolled back. Staged-but-never-committed actions are discarded (`rollback()`, best effort) on rejection, timeout, takeover and panic stop.

## 4. Human priority

| Input | Effect |
|---|---|
| `onPhysicalPointerMove(true)` / `onPhysicalKey(true)` | ignored — synthetic (injected) events never preempt |
| `onPhysicalPointerMove(false)` / `onPhysicalKey(false)` while `acting` or `paused_for_confirmation` | synchronous takeover: run token invalidated, pending confirmation settled, state → `human_override`, then (async) staged actions discarded and committed actions rolled back LIFO; emits `human_override`, `step_skipped`, `plan_aborted(reason: human_override)`, `rollback` |
| same while `idle` / `listening` / `human_override` | returns `false`, no effect |
| `onEscKey(nowMs, false)` twice within `doubleEscWindowMs` (default 300 ms) | panic stop from any state: → `idle`, emits `panic_stop`, rolls back; returns `true` |
| `onEscKey(nowMs, true)` | ignored; injected Esc does not count toward the chord |
| `reset()` | clears the interrupted plan, pending confirmation and cursor waiters; → `idle` |

The synchronous return value of the override handlers is authoritative for the host's input router (it must stop forwarding synthetic input immediately); the rollback itself completes asynchronously and `whenSettled()` resolves once the run loop, the rollback, and any settled confirmation have all finished.

## 5. Pointer actuation

`advanceCursor(current, target, dtMs, speedPxPerSec)` is a pure straight-line stepper that never overshoots. `moveCursorTowards(target, dtMs)` applies it with `speed = cursorBaseSpeedPxPerSec * cursorSpeedMultiplier` (defaults 900 px/s × 1), emits `pointer_injected` only when the cursor actually moved, and wakes a waiting plan step on arrival. `planCursorPath(from, to, { speedPxPerSec, frameMs })` pre-computes the same path for replay or buffering. Coordinates are screen-space pixels; the host is responsible for converting them to OS input events and tagging those events as injected (`isInjected = true`).

## 6. Confirmation and time

`confirm()` approves and resumes; `reject()` aborts the plan (`plan_aborted(reason: rejected)`) and rolls back. `tick(nowMs)` (called from the host frame/tick loop) auto-rejects a pending confirmation after `confirmationTimeoutMs` (default 15 000, `0` disables) with reason `confirmation_timeout`, and hides the coaching overlay once `nowMs >= expiresAtMs`.

## 7. Coaching overlay

`loadPlan` sets `{ visible: true, title: plan.title ?? plan.id, lines, expiresAtMs }`; irreversible steps are annotated `"<label> (asks first)"`. It is emitted as a `coaching` event, readable via `getCoachingOverlay()`, hidden by `dismissCoaching()`, `tick()` expiry, plan completion, or any abort/takeover.

## 8. Ports and observation

- `CopilotTransactionPort { execute(action, withPreview?) }` — `TransactionCoordinator` from `@inframe/ledger-store` satisfies it. When absent the controller performs `prepare()` / `commit()` itself and keeps the LIFO rollback stack.
- `CopilotLedgerPort { appendEvent({ ts, sessionId, kind: 'action_exec', payload }) }` — a `LedgerStore` satisfies it; every commit, rollback and failed step is recorded with `payload.copilot = 'step_committed' | 'rollback' | 'step_failed'`. Ledger failures never block actuation or rollback.
- `onEvent` / `onEvent(listener)` receive the full `CopilotEvent` union (state changes, plan/step lifecycle, confirmations, injected pointer frames, overrides, panic stops, rollbacks, coaching). A throwing listener is isolated.
- `rollbackAll()` performs a manual undo of still-committed actions (e.g. voice “放回去”) and returns the `RollbackReport`; actions already rolled back are not attempted twice.

## 9. What is out of scope for this package

- Audio/video stream transport (WebRTC / local encoder), speech-to-text and plan generation from utterances — the host or a separate worker turns voice+video into a `CopilotPlan`.
- OS-level input injection (`SendInput` / Win32) and scene providers (`WinUiaSceneProvider`, `PixelSegmentationProvider`) — hosts implement `CopilotStep.run` / `CopilotStep.action` on top of those.
- Keeping a second rollback stack inside a `CopilotTransactionPort`: when a transaction port is injected the controller still calls `action.rollback()` directly for its own LIFO undo; the port's `TransactionCoordinator` ledger then records the original commit, and the controller records the rollback event in its own ledger port.
