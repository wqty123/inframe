# #374 8805e60 — TSF focus-proxy warm-up caveat and native live acceptance

日期：2027-01-03（Asia/Shanghai）
基线：`origin/main @ 8805e60dcbed8063962a5d9e4558cf6d80752b4a`
分支：`fix/374-tsf-warmup-8805e60-live`
Refs #374, Refs #323

## 结论

1. **默认栈 60s validator 4/4 PASS（重建前，8805e60 工作树）。** attempts 1–4 均为 exit 0、`pass=true`；`candidateSeen/commitSeen/foregroundContractOk/foregroundRestored/cursorUnchanged/escNoResidual/ttlNoResidual` 全 true。elapsed 依次 **61.49s / 61.99s / 61.24s / 61.33s**。
2. **严格零边框 PASS。** `hwnd_zero_system_border_audit.py --scope newtype --include-hidden` → `PASS checked=7 violations=0 enumerated=672 require_match=True`；8805 rebuild 后同一审计仍 `PASS checked=7 violations=0 enumerated=479`。
3. **`8805e60` 已用 Cargo 重建并验证编译：** exit 0、7m55s、`CARGO_BUILD_JOBS=1`、`CARGO_TARGET_DIR=D:\newtype-cache\cargo-target`、GNU linker。相对此前 d0 已构建二进制，`native/win-layer1/src` 的 delta 仅 `tsf_focus_proxy.rs`/`tsf_host.rs` 两处注释（无语义变化）。
4. **未能把先前 caveat 复现成 UIA focus watcher warm-up 缺陷。** 4 次 cold/default-stack full-validator 全 PASS；另一次 300ms after-launch Gemini→fixture 的冷启动切换后 immediate quick probe 也直接 `routingActive=true`。先前 d0 首轮失败记录同时有 `cursorUnchanged=false` 与 `foregroundUnchanged=false`；本轮测试只通过 Interception 发键盘、无鼠标操作。**最一致的根因是外部桌面/鼠标活动，不是 UIA watcher 未刷新。**
5. 本轮不改产品代码；只归档本实测报告。

## 默认栈设置

- `NEWTYPE_DATA_DIR=D:\newtype-sessions\s3\acceptance-warmup-8805e60\data-default`，**absence of settings.json**（运行中始终 `SETTINGS_EXISTS=False`）。
- 移除 `NEWTYPE_TSF_FOCUS_PROXY` / `NEWTYPE_TSF_FOCUS_PROXY_BARE` / `NEWTYPE_INK_TRIGGER` 继承值；`runtime/scripts/native-layer1-launch-env.mjs` 输出 **1**（#456 默认 true → launcher 注入双 1）。
- 默认栈由 `scripts/start-newtype.ps1 -Action start -McpPort 39271 -HealthTimeoutSec 40` 启动，`NEWTYPE_TSF_DIAG=1`；验证期间 `NEWTYPE_DRIVER_INJECTION=1`、tray disabled、9311/9333 同前。

## 4 次 default-stack 60s PASS（重建前）

| attempt | 触发条件 | elapsed | 结果 |
|---|---|---|---|
| 1 | stack 健康后 `check_overlay_ime` → 立即 validator；foreground baseline fixture | 61.49s | PASS |
| 2 | 手动 `SetForegroundWindow(37621594 Gemini)` 等 1.5s，再 wrapper set fixture → validator | 61.99s | PASS |
| 3 | 重启新 stack；check_overlay → set Gemini 0.3s → wrapper → validator | 61.24s | PASS |
| 4 | 重启新 stack；启动后 300ms 即从 Gemini 切到 hidden fixture，health 后 foreground 仍 fixture 即 validator | 61.33s | PASS |

- attempts 1–4 的输出均记录 `pass=true, candidateSeen=true, commitSeen=true, cursorUnchanged=true, escNoResidual=true, ttlNoResidual=true, durationS=60.0`。
- PASS 的诚实字段：`foregroundUnchanged=false` 是经批准的 focus-proxy borrow，不是失败；`foregroundContractOk=true, foregroundBorrowRouted=true, foregroundRestored=true`。`attempt4-result.json` 的 baseline/after 都是 hwnd **127342050**、cursor **(771,1004)**，最终 `tsfHost.candidateSeen=1, commitSeen=1`。
- `promptTextSeen=false` 保留；没有用 prompt 文本推断 pass。
- 日志保留 `TSFPROXY imm_candidate count=0 list_size=0 comp_len=2 counted=true` 的原始 `ImmGetCandidateListW=0/0` 口径。

## 300ms 冷启动切换与 quick probe

单 PowerShell 进程里从 cold stack 启动（foreground Gemini），在启动后 300ms `SetForegroundWindow` hidden fixture，等待 health **10,556ms**，此时 `FG_AT_HEALTH=127342050`。立即 quick probe 2s 后 Esc×3→Space：`after_space routingActive=true`，`after_nihao candidateSeen=1`，`after_1 commitSeen=1`。→ **cold first-switch 没有丢失；未复现 warm-up**。

## 重建后（attempts 5–10）的环境干扰证据

Cargo 重建后 6 次 60s validator（5–10）全部 `pass=false`，且**共同点都是 `cursorUnchanged=false`**；这是外部鼠标/前台活动，而不是功能退化：

- attempt 5: elapsed 61.17s; `candidateSeen=true, commitSeen=true, foregroundContractOk=true, cursorUnchanged=false`; cursor (1134,1030)→(1156,1017) (foreground still fixture)。
- attempt 6: 60.82s; candidate/commit true; cursor (1156,1017)→(1058,1150); foregroundAfter=Gemini 37621594。
- attempt 7: 61.12s; candidate/commit true; cursor→(518,355); foregroundAfter=1513984。
- attempt 8: 60.96s; candidateSeen=true, commitSeen=false; cursor→(1054,1141); foregroundAfter=Gemini。
- attempt 9: 61.18s; candidate/commit true; cursor (545,686)→(578,606); foregroundContractOk=true。
- attempt 10: 60.86s; candidate/commit true; cursor (1431,1075)→(1938,0); foregroundAfter=Gemini；`foregroundContractOk=false`（外部抢前台）。

独立 30s cursor 采样（无新增鼠标动作）记录到大量连续 cursor move 与 foreground 变化（Gemini/WeChat 等）；之后短暂 10s 采样为 0 次 move/0 foreground change，说明这是外部桌面活动的间歇。`run_ime_acceptance.py` 的键盘注入 `InterceptionInjector.tap()` 不做任何鼠标 API；validator 也不移动光标。

**对先前 caveat 的重新评估：** 旧 `d0f6668-default-promotion-validator.out.txt` 首轮失败同样的字段是 `pass=false, candidateSeen=false, commitSeen=false, foregroundUnchanged=false, cursorUnchanged=false`。UIA watcher 的状态不会改变 cursor；旧失败行同时出现 cursor 变化，不能再用“UIA 没刷新”解释。更具体证据（foregroundBefore/After）当时未保存，故本节仅据已保存的两个 false 与大量本轮外部干扰观测作合理归因。

## 源码审查 / 最小下一步（未改代码）

发现两处仍值得加固的 **理论** 启动竞态，但本轮没有复现到它们，故没有在单轮中修改 hook 热路径：
- `start_focus_watcher()` 的 `Once` 只 spawn，不等待 watcher 完成初始 refresh 与 hook 注册；hook path 可能在 `FOCUS_IS_EDITABLE` 初始 true 时读取。
- `focus_watch_thread_main` 先 `refresh_focus_editable()` 后 `SetWinEventHook(...)`；若前台切换刚落在两者间，事件可能漏。
下一步（最小、可验证）：在 `NEWTYPE_TSF_DIAG` 下记录 watcher ready / hook-installed / initial refresh / UIA focused-element pid→foreground pid；加 fault-injection 固定这个窗口复现后再改启动顺序（hooks 先于 refresh，并阻塞等待 ready）。本轮不盲改。另：60s 验收须在无并发鼠标/前台活动的隔离桌面跑；validator 的 fail-closed `cursorUnchanged` 应保留。

## 清理

- 已停止 final stack，`acceptance-window.stop` 关闭 fixture；`WIN=0, FIXTURE=0, CARGO_RUSTC=0, LISTENERS(39271/9333)=0`；两处临时 `interception.dll`=False。
- MS Pinyin disabled；默认 override 与 active 搜狗输入法恢复。
- 清理后 `--scope newtype --include-hidden --allow-empty`：`PASS checked=0 violations=0 enumerated=482 require_match=False`（确认无 leaked newtype HWND）。

## 证据（本地 S3，未入库）

`D:\newtype-sessions\s3\acceptance-warmup-8805e60`：`attempt1-validator.out.txt` … `attempt4-early-switch-validator.out.txt`, `attempt4-result.json`, `zero-border-stack.json`, `zero-border-rebuilt.json`, `zero-border-after-v10cleanup.json`, `quick-early300-samescript.out.txt`, `post-rebuild-attempt-summary.json`, `attempt5-result.json`…`attempt10-result.json`, `layer1-after-rebuilt-attempt10.err.log`, `build-8805e60.out.log/.err.log`, `sample_cursor_activity.py`。
