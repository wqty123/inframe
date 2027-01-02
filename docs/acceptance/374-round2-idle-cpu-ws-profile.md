# #374 Round 2 空闲 CPU / 工作集热点剖析（cc1874d）

日期：2027-01-02（Asia/Shanghai）
基线：`cc1874d67c635b7ed65251ac053da45ea2b0a90d`；分支：`perf/374-profile-idle-cpu-ws`
Refs #374, Refs #323

## 0. 决策摘要

- 复核到的原始 Round 2 数据来自 98d93e8 的 idle 日志：`CPU 0.293 CPU-s/s`、`WS 167.66 MB`、WGC `heavy=28..33/2s`。本轮在 cc1874d 上用同一 idle-spin 脚本与同一台机器复现，说明这套测量对桌面状态/系统 working-set trim 极其敏感。
- **没有找到可以诚实归因给 WGC 脏矩形、哈希、拷贝、日志或 IPC 的低风险单点改动。** WGC 回调内全部处理（含 map/copy）实测只占 0.016 CPU-s/s，约为当次 0.274 CPU-s/s 的 5.8%；dirty rect 分类本身 <0.001 CPU-s/s。逐线程采样中 48–57% 的 CPU 落于三条**未符号化**线程（本轮无权限取栈），WGC capture thread 只占 13–15%。
- **WS 167.66 MB 不是泄漏或应用缓存无限增长**：同一 cc1874d 进程 WS 在 10 s 内 168.0→168.3 MB（+0.3 MB），重负载 30 s 内 161.94→162.18 MB；对同一进程调用 `EmptyWorkingSet` 后 WS 160.07→29.32 MB，而 PrivateBytes 144.96→145.02 MB 不变。84f6376 的旧二进制在本机重跑也得到 WS 166.57 MB（而不是当时的 44.01 MB）。44.01 是**同码在不同时刻/不同桌面状态下被 OS trim 到的工作集**，不能作为代码回归差值。
- 因此本分支只提交这份诚实剖析记录，不改 win-layer1 生产代码。需要在有 WPR/ETW 栈权限的环境对三条热线程取符号栈后，再判断是否值得改；当前证据不支持直接做架构改动。

## 1. 复现与基线漂移

同一台机器、2560×1600 显示器、16 逻辑核。仪器说明：
`NEWTYPE_WGC_DIAG=1` 时走 `wgc idle diagnostics` 日志；`NEWTYPE_WGC_PROFILE=1` 只存在于 verify-cc1874d 的临时 profiling 副本（未提交），在原 `on_frame_arrived` 上加了 `Instant` 分段计时并输出 `wgc phase profile`。

| 运行 | 条件 | CPU-s/s | WS start→end MB | WGC idle |
|---|---|---:|---:|---|
| 84f6376（验收 Round 1，原记录） | idle-spin，NEWTYPE_WGC_DIAG=1 | 0.141 | 159.63→44.01 | 旧脚本未捕获 |
| 98d93e8（验收 Round 2，原记录） | idle-spin，NEWTYPE_WGC_DIAG=1 | 0.293 | 166.98→167.66 | frames≈80/2s，heavy 28..33 |
| 84f6376 在本机重跑 | 同原脚本/原 exe，当前桌面 | 0.228 | 166.60→166.57 | 旧脚本未捕获 |
| cc1874d idle 初跑 | idle-spin，NEWTYPE_WGC_DIAG=1 | 0.247 | 167.27→167.33 | avg frames 42.7/2s，heavy total 4/18 win |
| cc1874d idle 复跑 | NEWTYPE_WGC_DIAG=1 | 0.095 / 0.120 | 156.65 / 156.82 | avg frames 31.2/2s，heavy 1/17 win |
| cc1874d idle 无 diag | 移除 NEWTYPE_WGC_DIAG | 0.141 | 157.05→156.45 | 无 diag |
| cc1874d ＋活跃脏矩形 | 下面 1.1 的触发循环，30 s | **0.270 / 0.274** | 161.45→161.78 / 161.94→162.18 | **heavy 44–61/2s**，accepted 1 Hz |
| 逐线程短测（heavy） | setInterval 250 ms，13–14 s | **0.288 / 0.274** | 未记 | 一组 heavy 28/30/32/36/2s，一组 44–61/2s |

结论：**同一个 84f6376 二进制在本机当前状态也从 0.141/44 变成 0.228/166.57**；cc1874d 的 idle 从 0.247/167 到 0.095/156 再回来也常见。Round 2 的“前后”差值至少大部分是桌面活动/OS trim 的状态差，而不是该区间内某个单点代码变化。

### 1.1 如何制造 `heavy=28..33/2s` 级活跃脏矩形

当前桌面自然 idle 时 WGC 只有 0–4 个 heavy/2s（frames 31–43/2s）。为了复现验收中的活跃脏矩形场景，我用官方 named-pipe RPC **`layer1.overlay.awakening {action:trigger}`** 的调用循环作控制负载（250 ms 周期，与 live acceptance 同一公开控制面；不触发 MCP，端口保持未使用）。该循环让 WGC 观测到持续的 large dirty rect：

- heavy 44–61/2s（重复短测也出现 28–36/2s 目标窗），frames 70–106/2s，accepted 始终为 1 Hz（lease 没有误激活）；
- 标准 idle-spin 测到 **0.270–0.274 CPU-s/s、WS 161.9→162.2 MB**，与验收的 0.293/167.66 同一量级。
- 注意：这包含 awakening wave 的 DComp/overlay 动画与 RPC 本身；它复刻的是“有大量 dirty rectangle 的活跃桌面”，不是纯自然壁纸动画的唯一因果。后文因此把 WGC 自身计时与进程总 CPU 分开看。

## 2. CPU 热点分布

### 2.1 WGC `on_frame_arrived` 分段（NEWTYPE_WGC_PROFILE）

30 s 重负载标准 idle-spin 内，总共 1732 次 WGC 回调，36 次通过 gate（1 Hz）。同一进程 OS CPU delta 8.563 s（0.274 CPU-s/s）。计时结果：

| 分段 | 30 s 总计 ms | CPU-s/s | 占 0.274 的比例 |
|---|---:|---:|---:|
| `on_frame_arrived` 总时间 | 466.3 | 0.0155 | 5.8% |
| ↳ `frame.buffer()/buffer_crop` map 阶段 | 119.8 | 0.0040 | 1.5% |
| ↳ row copy（BGRA 像素拷贝） | 328.0 | 0.0109 | 4.0% |
| ↳ dirty_regions / heavy 分类 / area / diag（other） | 18.5 | 0.0006 | 0.2% |

WGC capture 线程（`tid 4032`；逐线程测的另一进程为 `40956`）在 14 s heavy 阶段的 OS 线程 CPU delta 为 0.484 s（0.034 CPU-s/s，约占当轮 process delta 3.719 s 的 13%）；其中 `on_frame_arrived` 计时仅 0.3 s 量级，余量是 windows-capture/WinRT 在回调之外的内部开销。**把整个 WGC 线程都算上也只占十几分之一，不是 0.293 的主项。** dirty rect 分类/哈希类路径（本路径无哈希）接近 0。

### 2.2 逐线程 CPU（同进程 idle → heavy 的差分采样）

样本：`perf↑ active ` heavy 阶段 12.91 s，Process.TotalProcessorTime 3.719 s → 0.288 CPU-s/s。用 PowerShell `ProcessThread.TotalProcessorTime` 前后快照（和进程总 CPU 校验过，ThreadSum≈ProcessTotal）。列表为本轮 top 热线程：

| thread id | start (HH:mm:ss.fff) | CPU-s | 说明 |
|---|---:|---:|---|
| 45892 | 08:36:43.027 | 0.671 | 未符号化（三条同批线程之一） |
| 53100 | 08:36:43.027 | 0.579 | 未符号化（三条同批线程之一） |
| 4100 | 08:36:43.027 | 0.547 | 未符号化（三条同批线程之一） |
| **40956** | 08:36:42.664 | **0.484** | **WGC capture thread**，由 `wgc phase profile tid` 确认 |
| 48376 | 08:36:42.980 | 0.265 | 未符号化 |
| 53176 | 08:36:42.184 | 0.219 | 未符号化（较早启动的常驻线程） |
| 其余（含许多<0.1 s线程） | — | 0.373 | 长尾（sumThreadDelta=3.138 s，另有 0.581 s 为采样/线程churn差） |

- 三条 same-start 线程合计 1.797 s，占 thread-sum 的 57.2%（占 process delta 48.3%），但 **不是 WGC capture handler**：WGC tid 明确是 40956。完全去掉 `layer1.observe` 的 idle 采样中，三者同样出现并保持 0.6–0.7 s/13 s；其启动时刻也与 tokio 初始 16 线程批次（22.913–22.916）相差约 0.6 s。这些只是侧面证据，不把推断当作最终身份。
- 早期无 PROFILE 的纯 idle 逐线程采样也显示同样的三条热线程；`NEWTYPE_WGC_DIAG` 开关与这组线程无关。
- **无法进一步给这三条起名**：WPR CPU ETW 在本会话被策略拒绝（0xc5585011），无 PDB/符号且 Release 无 `nm` 符号；GetThreadDescription 在本工具链的 Rust named thread 上也返回空。不能用猜测冒充根因。
- 这说明下一步必须先做**带栈采样/符号**的 WPR/WPA 或在源码所有线程 spawn 点打 `GetCurrentThreadId` 标签，才可能识别这 3 条与 48376 的归属；“模块占比”当前唯一可证实的模块热点是 WGC capture 线程（13–15%）且其 handler 本体 5.8%。

### 2.3 日志 / diag 本身

- `NEWTYPE_WGC_DIAG=1` info 日志打开 vs 仅 warn（同 diag accounting）重复交替：info CPU 0.095 / 0.120，warn-only 0.105 / 0.100 / 0.083。差异在噪声内；WGC diag 日志不是 0.293 的来源。
- WGC 日志每次只有约 16 行/30 s 的小 event；`idle-spin-diagnostic` 的 stdout 捕获在 hello 阶段是 7 KB 量级。没有“日志背压”证据。

## 3. 工作集 WS 来源

cc1874d idle 稳定窗口的计数（Win32_PerfFormattedData_PerfProc_Process + Get-Process）：

| 指标 | 值 |
|---|---:|
| WorkingSet | 168.02 MB（Get-Process 167.96） |
| WorkingSetPrivate | 106.34 MB |
| PrivateBytes / PageFileBytes | 152.15 MB |
| Shared ≈ WS − WS-private | ≈61.7 MB |
| VirtualBytes | ≈61.1 GB（D3D/DComp 保留地址空间） |
| PeakWorkingSet | 184.7 MB |
| Threads / Handles | 59–60 / ~780 |

满载与稳定 10–20 s 采样：
- 纯 idle 样本序列：168.05→168.25 MB /20 s，仅 +0.3 MB；高负载 30 s：161.94→162.18 MB，+0.24 MB；没有单调泄漏/历史帧越积越多。

加载模块的 image size 前 14（`Get-Process.Modules`，注意是 image size 上界，不是逐页 resident WS）：

| module | image size MB |
|---|---:|
| igc64.dll（Intel 显卡用户态驱动，DComp/D2D/WGC 路径） | 86.72 |
| SogouPY.ime | 29.06 |
| igd10um64xe.DLL（Intel D3D 驱动） | 13.05 |
| EmbeddedBrowserWebView.dll（WebView2） | 9.41 |
| win-layer1.exe | 9.30 |
| windows.storage.dll / shell32.dll / d2d1.dll | 9.19 / 8.18 / 6.78 |
| OneCoreUAPCommonProxyStub / SogouTSF.ime / igd10iumd64 / PicFace64.dll 等 | 6.7–4.5 |

关键 trim 实验：对同一 cc1874d 进程，在 WS 160.07 MB、PrivateBytes 144.96 MB 时调用 `EmptyWorkingSet`，仅 500 ms 后 WS 变为 **29.32 MB**，PrivateBytes 144.96→145.02 MB 基本不变。这证明 167 MB 主要是 resident（含共享 image pages）而非未释放的私有 commit；Windows 没有自动 trim 的时段就显示 167，trim 后同一进程就是 29–44 MB。源码中没有调用 `SetProcessWorkingSetSize` / trim 的代码路径。

已排除 / 未见增长：WGC 帧缓冲不是每个成功帧都留副本（`pixels` ArcSwap 读最新帧、原地更新；30 s heavy 下只 +0.24 MB）；只读 image/Browser/IME 模块和 GPU 驱动模块的 resident pages 占大头候选。**152 MB PrivateBytes 确实还在**（即使 EmptyWorkingSet 后 PFC 仍 145 MB），本机没有权限做 WPR Heap/VMMap 的分配栈，因此不能把其中每一 MB 精确分成 D3D staging、DComp surface、WebView2 shared shm 或某缓存；这是下一步需要 VMMap/ETW 内存栈的边界。

## 4. 建议

1. 用带符号权限的 WPR CPU profile（WPA stack）抓同一 heavy 场景，目标线程就是上表 top3；在那之前不做“架构级”改造。若无法拿栈，可加代码级 thread tag 日志（在所有 spawn 点用 `GetCurrentThreadId`），先把 48% CPU 的名字确定下来。
2. 若之后想做低风险 WGC 省 CPU：可把 `dirty_regions()` / `monitor_dirty_area` 延迟到 `observe_active` 或 idle due gate 之后（`NEWTYPE_WGC_DIAG` 关闭时），避免 idle-gate 丢弃的帧做无用分类。**但它预期最多省下当前已测 WGC handler 总时间的 5.8%，不能解释 0.293→0.141，不应作为本轮结论的“根因修复”。**
3. WS 不应通过强制 `EmptyWorkingSet` 来“改善指标”（它不减少 PrivateBytes，会牺牲后续响应）。若有内存预算要求，先在 D3D/WGC/WebView2 分配处做 heap/ETW 归属再按 commit 优化。
4. 任何前后对比都要在同一桌面活动水平、同一 OS trim 状态下成对采样，并记录 WGC frames/heavy、WSPrivate、PrivateBytes、thread breakdown；否则 0.141↔0.293、44↔167 会被误读为代码回归。

## 5. 证据文件（本机，未入仓）

`D:\newtype-cache\idle-98d93e8.out.log`（原 Round2），`idle-84f6376.out.log`（原 Round1），
`idle-cc1874d-round2.out.log`，`idle-cc1874d-nodiag.out.log`，`idle-cc1874d-profile-heavy.out.log`（30 s heavy 仪器数据），
`idle-cc1874d-heavy-trigger.out.log`，`idle-84f6376-rerun.out.log`，以及本次 scratch 脚本。
`NEWTYPE_WGC_PROFILE` 的字段/分段计时只存在于 `D:\newtype-cache\verify-cc1874d` 的 profiling 副本，**没有写入本分支**；本 PR 仅包含此报告。
