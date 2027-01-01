# #374 低延迟收口：空闲 CPU 根因与可选依赖复用评估

> **ARCHIVED — 历史测量记录（Archived banner，不再维护）**
> 本文的数值、根因与 `fdaf6696` 基线是当时快照，仅作追溯保留，**原文不删、不再更新**；不代表当前主线状态或真机验收。
> 当前基线 `origin/main @ cc1874d67c635b7ed65251ac053da45ea2b0a90d`（PR `#389`–`#400` 已合入）；当前结构与状态请以 [`docs/architecture.md`](../architecture.md) 与 [`README.md`](../../README.md) 为准。

日期：2027-01-02（Asia/Shanghai）
基线：`main @ fdaf669608affdc17180c8851c81797f5210c04e`
Refs #374, Refs #373, Refs #323

## 0. 结论摘要

- **空闲单核约 55% 是稳态（steady-state）问题，不是启动瞬态。** 本机在 fdaf6696 Release 上从 warm-up 后开始测得的 30 s 诊断窗口为 0.306 CPU-s/s（11.703 CPU-s / 38.307 s）；其中一直存在的最大无名工作者约 0.23–0.33 CPU-s/s。
- **根因不是新增的 P-1…P-6 代码，而是原有 Round81/86 WGC “observe demand” 租约策略。** 任何 `SenseHandle::observe` 都无条件刷新 300 ms `last_observe_ms`；runtime 的 Layer1 连接器默认每 40 ms 发一次 metadata-only 长轮询，于是租约永不到期，WGC 的 heavy frame 一直被留在 10 Hz 级，而不是空闲应有的 ≤1 Hz。sha 范围核对显示 `sense.rs`、`window_monitor.rs`、`scroll.rs` 在 79454c4..fdaf6696 间零 diff。
- **修复**：仅 `include_uia || include_ocr` 的场景级 observe 才刷新 WGC demand lease。metadata-only 事件长轮询仍能拿到 capture metadata，但不会阻止空闲合并。`visual_samples` 被有意排除：指针 heartbeat 可能在鼠标静止时仍使其非空。
- **可选依赖本轮不新增**：`i_overlay` 无当前调用点且引入 edition 2024/MSRV 1.88 依赖簇；`tiny-skia 0.11.4` 已随 resvg 锁定并可直接用 `resvg::tiny_skia`（新加 0.12 会产生双版本）；`xxhash-rust` 只作为待 microbenchmark 的候选，不在未测收益前改 Cargo/许可证门禁。
- `eval/seg-bench` 的不诚实测量点已收紧：动态/未知输入不再静默填 1，FastSAM 内存门禁 fail-closed，RSS 改为进程峰值，schema versions 与原始延迟可复现，并加入 stdlib 单测。

## 1. 空闲 CPU：测量（修复前）

### 1.1 30 s idle-spin diagnostic（fdaf6696 Release）

命令：`node native/win-layer1/scripts/idle-spin-diagnostic.mjs --exe D:\newtype-cache\cargo-target\release\win-layer1.exe --duration-seconds 30 `
（脚本使用其自带 PIPE 常量 `inframe-layer1-v2`；daemon 仍监听 legacy pipe alias，所以该诊断能连上；不是本次伪造的数值。）

| 指标 | 修复前实测 |
|---|---:|
| startupReadyMs | 7410 |
| measuredWallSeconds | 38.307 s |
| cpuSecondsBefore / After | 3.094 / 14.797 |
| CPU delta | 11.703 CPU-s |
| **CPU-s per wall-s** | **0.306**（1.0 = 一个逻辑核满载） |
| threads start/end/max | 60 / 60 / 60 |
| working set MB start/end/max | 156.13 / 108.03 / 156.25 |
| pipe p95 | 通过（≤50 ms），observe 首帧通过 |
| check `cpuRateWithinThreshold`（≤0.30） | **false**（其余检查均 true） |
| clean shutdown / zero lingering | true |

历史 79454c4 的 acceptance 记录为 0.197 CPU-s/s。当前值约 0.306，和 issue 评论的“单核约 55%”处于同一量级，会随动画壁纸/刷新率/其他 poller 变化；**不是常数，也不是启动瞬态**：warm-up 后 38 s 的积分仍高，且采样各段没有衰减。

### 1.2 每线程归属（两次 10 s 窗口）

- 最大单线程（无名，windows-capture 提供者线程）：10 s 内 2.3–3.3 CPU-s，即约 0.23–0.33 个核。
- 随后是几个无名 worker（tokio 等）：每个约 0.25–0.8 CPU-s/10s。
- 合计与 0.306–0.50 CPU-s/s 的进程读数一致。

### 1.3 WGC 诊断（`NEWTYPE_WGC_DIAG=1`）

每 2 s 日志稳定出现 `frames=43..68`、`heavy=40..68`、`skipped=25..50`，即 **accepted = frames - skipped ≈ 9–10/s**。
WGC 原始回调约 21–34/s，多数为 heavy；按当前 lease 本应 active 时 10 Hz、inactive 时 1 Hz。
**在断开本会话自己的客户端后，乃至本会话从未连接时，仍是 9–10 accepted/s。** 同一 daemon 的 shutdown 日志出现两个 client_id（本会话仅开一个连接），且当时系统中唯一与 layer1 相关的旧进程是 `D:\tmp\newtype-acceptance-1b34c02\runtime\dist\src\layer1-mcp-main.js --port 39272`（只读核对，未触碰）。这与“旧连接器一直在长轮询”一致；`handle64` 的全局搜索未捕获 named pipe 句柄，故连接者归属只作旁证、不单独作为结论。

### 1.4 根因链（静态确认）

1. `native/win-layer1/src/sense.rs` 的 `SenseHandle::observe` 无条件 `self.shared.last_observe_ms.store(now_ms(), ...)`；生产调用点只有 `ipc.rs` 的 `METHOD_OBSERVE` → `self.sense.observe(&params)`。
2. WGC callback 读取这个时间戳；`monitor_observe_is_active` 租约 300 ms。active 时 heavy frame 受 100 ms gate 限制（≈10/s），inactive 时全部帧合并到 1000 ms（≤1/s）。被接收的 heavy 帧会走完整 `frame.buffer()` + full-monitor copy + Arc COW。
3. `runtime/src/layer1-client.ts` 的 `startPolling` 默认 `waitEventsMs=40`；每次 response 后 `arm(0)` 立即再发下一次。`scenePollMs` 默认 Infinity，所以 `includeScene` 一直 false → `includeUia:false, includeOcr:false`。daemon 侧 long-poll 每 10 ms fallback 一次。一个连接器就足够每 40–100 ms 刷新租约。
4. 所以虽然用户“空载”，WGC 仍被长期视为 active。**没有任何新 timer、也没有新的 P-1…P-6 调用点造成这个数字**；修复前这与 Round81/86 的既有策略一致。

### 1.5 修复与验证

修复（sense.rs）：`if request.include_uia || request.include_ocr { last_observe_ms.store(now_ms(), ...); }`。
新增纯 helper 与单测 `metadata_only_observe_does_not_renew_wgc_demand_lease`。
不把 `visual_samples` 非空算作 demand：`throttle_pointer_sample` 的 200 ms heartbeat 会让 visual sample 请求在指针静止时也一直非空。

### 1.6 修复后实测（fdaf6696 + 本 PR，同机 Release）

**WGC（NEWTYPE_WGC_DIAG=1，自建客户端已断开）：** 2 s 窗口 `frames=73..85`、`heavy=0`、`small=73..85`、`skipped=71..83` → accepted = 2 / 2 s = **1.0/s**（修复前 9–10/s）。原始 WGC 回调仍约 36–42/s，但 idle gate 已让几乎所有 heavy/small 帧被跳过。

**idle-spin diagnostic（同脚本，30 s）：**

| 指标 | 修复前 | 修复后 |
|---|---:|---:|
| cpuSecondsDelta / measuredWallSeconds | 11.703 / 38.307 | 8.328 / 32.567 |
| **CPU-s per wall-s**（1.0 = 单核满载） | **0.306** | **0.256** |
| startupReadyMs | 7410 | 1610 |
| pass（阈值 ≤0.30） | false | **true**（全部检查通过） |
| clean shutdown / zero lingering | true | true |

修复后每线程采样中最大无名工作者的 10 s delta 从 2.3–3.3 降到约 1.06 CPU-s（单次），说明 WGC heavy copy 的 10× 放大已消除。**残余 0.25 CPU-s/s 仍高于 79454c4 文档中的 0.197**，本轮没有把它说成已完全解决——后续项见第 4 节（scroll-probe UIA cadence / long-poll 10 ms fallback / 旧客户端参数 / WGC callback per-frame 开销）。

**编译与单测：** 与 Cargo 槽位互斥（确认无其他 cargo/rustc 后）以 `CARGO_BUILD_JOBS=1`、`CARGO_TARGET_DIR=D:\\newtype-cache\\cargo-target` 执行：
- `cargo test --lib --locked`：**735 passed / 0 failed**（含新增 `sense::platform::tests::metadata_only_observe_does_not_renew_wgc_demand_lease`；编译时间 5m34s）。
- `cargo build --release --locked`：成功（13m44s，1 warning 为无关既有整合代码死代码）。
- `python -m unittest discover -s eval/seg-bench -p 'test_*.py'`：10 tests OK。
- 注意：首次 build 时使用了共享 target 中别会话源码的旧指纹；已 touch `sense.rs` 强制重新编译后取得上述 fresh 结果（旧 artifact 中的 2 个无关失败不再出现）。


## 2. 可选依赖复用评估（本轮不加依赖）

使用 crates.io API 与当前 Cargo.lock（2027-01-02 核对）；没有运行新的依赖编译。

| 候选 | 版本 / 许可 / 工具链 | 当前复用/差距 | 结论 |
|---|---|---|---|
| `i_overlay` | 9.5.0 MIT OR Apache-2.0，edition 2024，`rust-version=1.88`；会带入 `i_float`/`i_shape`/`i_key_sort`/`i_tree` 等 | 当前只有矩形布尔的小 helper；没有任意形状 union/offset 的调用点；轮廓来自 marching squares，不是 polygon boolean。 | **本轮 No-go**。不为了候选而引入闭包与 MSRV 抬升；等出现真实 polygon-boolean 需求并用 Windows GNU 专项测量后再评估。 |
| `tiny-skia` | 0.12.0 BSD-3-Clause；Cargo.lock 已锁 0.11.4（随 resvg 0.44） | `diagram.rs` 已用 `resvg::tiny_skia`；Direct2D 是主路径，CPU fallback 仍是自写栅格器。 | **不加 0.12（会双版本）**。若有需要直接复用已锁定的 `resvg::tiny_skia`（0.11.4）；替换 fallback 无当前 p95 证据。 |
| `xxhash-rust` | 0.8.21 BSL-1.0（Boost Software License，非 Business Source），zero normal deps；`xxh3` feature | `tile_field.rs` 现有手写串行 u32 mixer，已有 `cpu_stats_hash_us` 计时字段；库代码注释本已写 XXH3 名字。 | **P2 条件候选**。需先做 1000-tile 全屏 update 的同一机器 A/B microbenchmark，并且把 BSL-1.0 显式加入 `deny.toml` allowlist 后再引入；无测量收益就不加。 |

本轮**不修改 Cargo.toml/Cargo.lock/deny.toml 与 THIRD_PARTY_NOTICES**；这些内容只作评估记录。hash 值仅内存里用于 cache equality，不是持久化/wire 格式，所以未来替换不影响协议。

## 3. eval/seg-bench：修正与测试

原 harness 的问题与本次处理：

- 动态 dim 原来被静默替换为 1，`tensor(float16)`/int32/uint8/bool 也都被猜成 float32 或 int64。现在按 `inp.type` 显式映射；动态/零/负 dim 返回 `invalid_input_spec`，或用新 `--input-shape NAME=D1,D2,...` 显式覆盖；未知 dtype 也 hard fail。
- `peakRssMb` 原来只是运行后 `psutil` 的当前 RSS（且 psutil 缺失时静默 null）。现在 Windows 用 `GetProcessMemoryInfo` 的 `PeakWorkingSetSize`（Linux 用 `/proc/self/status` 的 VmHWM），不可测时显式 `rssMeasurement: "unavailable"`。
- FastSAM 内存门禁原来对未知内存 fail-open，且 1200 MB 边界与 README 的 `>1.2 GB` 不一致。现在 `available is None or <= 1200` 都跳过，结果带 `memoryGate` 和 `skipReason`。
- `--runs 0`/负 warmup 原来被静默 clamp。现在 CLI 与 `bench_model` 都拒绝。
- 增加可复现元数据：schemaVersion 2、generatedAt、modelSha256、输入 spec（shape/dtype/来源）、inputFill=zeros、原始 latenciesMs、p50/p95/min/max、Python/numpy/onnxruntime 版本、host 信息；Windows 尽力请求 `BELOW_NORMAL_PRIORITY_CLASS` 并记录 `priorityClass`。
- 新增 `eval/seg-bench/test_bench_seg.py`（仅 stdlib，10 项断言），并在 CI runtime job 加了一步同名 unittest discover（`eval/**` 已触发 runtime filter）。

仍待实测：真实 ONNX 权重、p50/p95 与 peak RSS。本次测试没有编造 ONNX 数值；缺失权重路径有独立断言。

## 4. 后续（不在本轮 PR）

- 用真实权重跑 seg-bench；增加 representative image fill/output validation 与真实峰值内存。
- 如果 post-fix 残留仍高：再评估 scroll-probe UIA cadence（每次 observe 的 query_window_info）、long-poll 的 10 ms fallback、以及是否有外部旧 client 仍发送 include_uia/include_ocr=true。
- 想引入 xxhash 前先做同机 A/B；i_overlay 等出现 polygon boolean 的真实功能需求后再竞标。