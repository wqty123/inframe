# #374 d0f6668 — TSF EDIT focus-proxy default promotion evaluation

日期：2027-01-03（Asia/Shanghai）
基线：`origin/main @ d0f66684e132d3135071ab966c7ceff901d04143`
分支：`feat/374-tsf-focus-proxy-default-eval`
Refs #374, Refs #323

## 决定

全部门禁在 required precondition 成立后 PASS，风险可控：本轮最小 PR **将 `spatialInkEditFocusProxy` 默认从 false 晋升为 true**，同时保留显式 false opt-out。新增单测/文档验证 #452 的 persisted-setting authority 仍成立；未改 `NEWTYPE_TSF_FOCUS_PROXY` 的 env-overrides-persisted 语义。

## 修改

- `runtime/src/settings.ts`：`DEFAULT_NEWTYPE_SETTINGS.spatialInkEditFocusProxy=true`；`persistedSettingsSchema.spatialInkEditFocusProxy` 缺省 `.default(true)`。显式保存 false 仍优先（用户选择不被默认覆盖）。
- `runtime/src/native-layer1-launch-env.ts` + `runtime/scripts/native-layer1-launch-env.mjs` 注释：默认状态改为 enabled；persisted false 仍清空两个继承 flags；true 仍注入双 1。启动器仍以持久化设置为唯一 authority。
- `runtime/assets/settings-page.html`：开关说明改为默认开启、取消勾选即显式关闭。
- `runtime/test/settings-web-mv3-and-focus-proxy.test.ts`、`native-layer1-launch-env.test.ts`、`settings-env-first-write-and-base64-fastpath.test.ts`、`runtime/scripts/web-mv3-settings-ui-controls-e2e.mjs`：更新默认断言并保留/加强 explicit false opt-out、inherited env 不能覆盖 false 的测试。
- `native/win-layer1/src/tsf_focus_proxy.rs` / `tsf_host.rs`：仅注释对齐（默认由 launcher 按设置注入；实际 code path 未变）。

## 评测门禁（d0f6668 构建；`NEWTYPE_DATA_DIR` 隔离 settings）

- 增量构建 `win-layer1.exe`：exit 0（11m34s；`CARGO_BUILD_JOBS=1`, `CARGO_TARGET_DIR=D:\newtype-cache\cargo-target`, GNU linker）。
- persisted opt-in 路径（独立 settings `spatialInkEditFocusProxy=true`，无直接 env override）：
  - `validate-spatial-ink-ime.py --duration 60 --ime 微软拼音` **PASS**：`pass/candidateSeen/commitSeen/foregroundContractOk/foregroundRestored/cursorUnchanged/escNoResidual/ttlNoResidual` 全 true；3 轮 commit→Esc cancel→commit：candidateSeen 0→1→2→3，commitSeen 0→1→1→2。
  - `hwnd_zero_system_border_audit.py --scope newtype`：启动 `checked=7 violations=0 enumerated=684`；proxy active `checked=13 violations=0 enumerated=686`。
  - 热键：`HOTKEYDIAG id=589886 key=Ctrl+Alt+Space pressed=true` 与 `pressed=false`（隔离触发关闭以便实际 chord 不被 ink 吞；HOTKEYSTYLE 仍 `0x04c00000→0x04000000`, ex `0x080801a0→0x080800a0`）。
  - TTL：Space→nihao 后 idle 16.5s，等待后的 wake（普通键）触发 reap：`routingActive=false`；随后 fresh Space 激活并再次 commit 成功。
  - destroyed previous HWND：`previous_destroyed ... destroyed=true active=false`；`IsWindow(proxy)=false`；`GHOST_STATIC_PROXY_COUNT=0`；after-degrade routingActive=false。
  - 显式 opt-out（persisted `spatialInkEditFocusProxy=false`）：20s 微软拼音冒烟 `pass=false, candidateSeen=false, commitSeen=false, foregroundUnchanged=true, cursorUnchanged=true, escNoResidual=true, ttlNoResidual=true`；after_space/after_nihao/after_1 的 `microInputGate.route=micro_input_bar`, `openMicroInputBar=true`；`TSFPROXY` log 0 行；无 crash/残留窗口。
- **晋升后默认（缺失 settings 文件、无 focus env）**：新的空 `NEWTYPE_DATA_DIR` 中无 settings.json，`native-layer1-launch-env.mjs` 输出 `1`；launcher 不导出 focus env 的父进程仍启动默认 focus-proxy；60s validator **PASS**，全部门 true，`candidateSeen=true, commitSeen=true`。晋升后 `--scope newtype` audit 仍 `checked=7 violations=0`。

## 观察与风险

- 首轮晋升后 validator 试跑前，前台刚从 Gemini 切到 hidden baseline fixture（0.3s）；既有的 UIA focus watcher 尚未把 `foreground_is_text_editable` 从 true 刷新，Space 被按 editable fail-safe 放行，因此未激活 TSFPROXY（exit 1）。保持同一 default stack、前置前台稳定后重跑：exit 0 PASS。这是既有 focus watcher warm-up/precondition 现象（validator 需要可编辑前台为空/不可编辑），不是默认值代码路径引入的回归；报告如实保留该首次失败输出。
- `NEWTYPE_TSF_FOCUS_PROXY=1` 继承 env 仍不能覆盖 persisted false（#452 合约）；默认从 settings 生效，显式 false 清 env 回退。
- 同一 `d0f6668` 上 promotion 前 opt-in 全部 gate PASS；晋升后 only default flip + UI/test/docs 变更；实际 proxy/hotkey/zero-border 实现未改。

## 单测

- promotion 相关 Node 定向单测：24 tests, 24 pass, 0 fail（settings default/persisted、launcher authority、first-write、launcher contract）。
- `cargo test --lib --locked`：见本地 `d0f6668-cargo-test.out.log`；结果 `755 passed, 0 failed（1.80s）`。
- `validate-spatial-ink-ime.py --self-test` PASS（此前同 build）。

## 清理

测试后 `interception.dll` 两处删除；`win-layer1`/39271/9333 listener/fixture/cargo/rustc=0；Microsoft Pinyin disabled；默认 override 与 active 搜狗输入法已恢复；未保留测试窗口。

证据（本地 S3，未入库）：`acceptance-editproxy-9a28/d0f6668-multiround-result.json`, `d0f6668-multiround-validator.stdout.txt`, `d0f6668-zero-border-startup.json`, `d0f6668-zero-border-active.json`, `d0f6668-ttl-test.json`, `previous-destroyed-test-result.json`, `d0f6668-optout-result.json`, `d0f6668-optout-debug.json`, `d0f6668-default-promotion-validator60-result.json`, `d0f6668-default-promotion-validator.out.txt`（首次失败保留）, `d0f6668-default-promotion-layer.err.log`, `d0f6668-cargo-test.out.log`。
