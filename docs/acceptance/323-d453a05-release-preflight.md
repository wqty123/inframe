# d453a05 非 Cargo 发布前体检 & launcher settings dry-run 全路径（rebase 到 a206582）

- **最初基线**：`origin/main @ d453a055dbd863205865440eede490604b615781`（2027-01-03）
- **当前 rebase 基线**：`origin/main @ a206582e3a2356c6691f81555cce62b654a15606`（含 `#452` persisted-only 权威 + `#456` 默认开启）
- **分支**：`test/323-d453a05-launcher-and-preflight`
- **范围**：非 Cargo 发布前检查 + 真实临时 `NEWTYPE_DATA_DIR/settings.json` → `runtime/scripts/native-layer1-launch-env.mjs` → `scripts/start-newtype.ps1 -Action start -DryRun` 全路径。未启动真实 daemon/runtime（dry-run），未运行 Cargo/rustc。
- **结论**：**PASS（本范围）**。`#456` 将 `DEFAULT_NEWTYPE_SETTINGS.spatialInkEditFocusProxy` 与 persisted schema 默认值升为 `true`（显式 `false` 是 opt-out），而 `#452` persisted-only 权威仍成立：`readSpatialInkEditFocusProxySetting()` 只读 `snapshot.persisted.spatialInkEditFocusProxy`，继承环境变量不能绕过持久化值。

## 1. 真实 settings/env 矩阵（test-launcher.ps1；全部由真实 probe + DryRun 产生）

临时根路径形如 `...\Temp\newtype launcher 测试 <guid>`（含空格与中文）；临时 `NEWTYPE_DATA_DIR` 为 `...\data 测试 settings`。夹具真实复制（非 mock）`runtime/scripts/native-layer1-launch-env.mjs`、编译产物 `native-layer1-launch-env.js` / `settings.js` / `env-compat.js`、`runtime/package.json` 与真实 `node_modules/zod`。每个 case 先直接运行 probe 断言输出，再运行 `start-newtype.ps1 -Action start -DryRun -RepoRoot <tmp> -McpPort 50171`，断言退出 0、output 的 `layer1 focus-proxy env:` 行、以及 dry-run 不修改调用者的 focus-proxy 环境。

| 用例 | settings / env | probe → DryRun |
|---|---|---|
| 缺省 | settings.json 不存在，env 未设 | `1` → `NEWTYPE_TSF_FOCUS_PROXY=1 NEWTYPE_TSF_FOCUS_PROXY_BARE=1`（#456 默认开启） |
| false | `spatialInkEditFocusProxy:false`，env 未设 | `0` → `disabled (remove both)` |
| true | `spatialInkEditFocusProxy:true`，env 未设 | `1` → 两 flags=`1` |
| 缺省 + 继承 env=1 | file 不存在 + `NEWTYPE_TSF_FOCUS_PROXY=1` + `..._BARE=1` | `1` → 两 flags=1（默认 true，env 不改写持久化权威） |
| false + 继承 env=1 | file false + env=1 + BARE=1 | `0` → disabled（persisted-only opt-out 仍生效） |
| true + 继承 env=0 | file true + env=0 + BARE=1 | `1` → 两 flags=1 |
| 损坏 JSON + 继承 env=1 | 截断 `{"version":1,"spatialInkEditFocusProxy":true` + env=1 | `1` → 两 flags=1（损坏 JSON 回退 #456 默认 true） |

本测试保留 `#452` 的 `Set-NewtypeLayer1FocusProxyLaunchEnv` / `Restore-NewtypeLayer1FocusProxyLaunchEnv` helper 契约断言（disabled 清两 flags、restore 恢复、enabled 注入）。同时断言夹具路径实际包含空格与中文字符、真实 probe 文件存在且被 PowerShell 调用、每个 case 的 `no process, PID file or log was created`（dry-run 不启动进程）、以及调用者 focus-proxy env 不被修改。**没有 mock probe。**

## 2. Rebase 后执行的命令（a206582）

| 命令 | 结果 |
|---|---|
| `npm --prefix runtime run build` | exit 0；tsc + copy-vendor |
| `powershell -File scripts/test-launcher.ps1` | exit 0；**40 个 ok、0 个 not ok**；standalone 实测约 62.6s |
| `node --test runtime/dist/test/native-layer1-launch-env.test.js runtime/dist/test/newtype-launcher-contract.test.js` | exit 0；**10/10 pass** |

`#456` 更新了 `native-layer1-launch-env.test.ts` 的缺省 true、显式 false 与 CLI cwd/env 测试；`newtype-launcher-contract.test.ts` 保留 `Set-/Restore-...` helper token 断言。原 d453a05 体检阶段（rebase 前）完整 `npm --prefix runtime test` 为 1253 pass / 2 个与本改动无关的并发 flake（ledger 临时目录 EBUSY、UIA diff 5ms 中位阈值），两者隔离重跑分别 3/3、7/7 pass；120→240s 的 spawn timeout 适配仍保留。

## 3. 改动与边界

- `scripts/test-launcher.ps1`：真实 probe 夹具 + 中文/空格路径 + persisted-only settings/env 矩阵（按 `#456` 缺省 true）；保留 `#452` helper 断言。
- `runtime/test/newtype-launcher-contract.test.ts`：spawn timeout 120s → 240s。
- 本报告：`docs/acceptance/323-d453a05-release-preflight.md`（已更新到 `#456` 语义）。
- 未改 `start-newtype.ps1`、`native-layer1-launch-env.ts`、`native/win-layer1`、`README.md`、`docs/architecture.md`、`docs/v1-acceptance-tonight.md`、`runtime/package.json`；无 Cargo/rustc 调用。
- 限制：仅 `DryRun`，没有实际 daemon/runtime 启动或真实 IME/物理桌面链路；不把 dry-run 结论冒充 live 验收。
