# DComp 唤醒波纹：真实入口接线与单纹理显存瘦身

> 当前基线：`origin/main @ cc1874d67c635b7ed65251ac053da45ea2b0a90d`（2027-01-02）。PR `#398` / `#400` 已合入；PR `#400` 在 Win11 Release 真机通过 `smoke_awakening_wave.py`（exit 0 / `SMOKE OK`）。

关联：#374 / #323。该改动不新增 MCP primitive，只增加本地 named-pipe 控制面 RPC。

## 1. 真实可调用入口

### 1.1 `layer1.overlay.awakening`

`protocol.rs` 定义 `METHOD_OVERLAY_AWAKENING`；`ipc.rs` 在 `handle_rpc_for_client` 的早分支中解析并调用 `OverlayHandle::awakening`。
请求参数（严格 `deny_unknown_fields`，类型/范围错误直接 `-32602` fail-closed）：

| action | 参数 | 行为 |
|---|---|---|
| `trigger` | 可选 `maxRadiusPx`(默认 1500，≤4096)、`staggerMs`(默认 45，≤2000)、`ringDurationMs`(默认 360，≤5000) | 在 overlay 线程调用 `DcompPipeline::trigger_awakening_wave` |
| `dissolve` / `cancel` | 可选 `reason`(≤200 bytes，默认 `rpc`) | 触发 `input.nack` 同款的 1-frame root 溶散 |
| `status` | 无 | 只读结构快照（不触碰 COM） |

成功响应同时是结构输出：`texture.{dimensionPx,bytes,budgetBytes,baseOuterRadiusPx,localCenterPx,innerRatio}`、`center`、`ringCount`、`placements[{ringIndex,scale,offsetX,offsetY,outerRadiusPx,innerRadiusPx}]`、`scaleRule`、`generation`、`active`/`changed`/`available`、`durationMs`。

调用链（只在 overlay 线程触碰 DirectComposition 对象）：

```
ipc.rs parse/validate
  -> OverlayHandle::awakening(AwakeningRequest)
  -> OverlayCommand::Awakening { request, reply }
  -> overlay_thread 命令循环中的 apply_awakening_request
  -> DCOMP_PIPELINE.with(|pipeline| pipeline.trigger_awakening_wave(...))
  -> DcompAwakeningWave::trigger_at (window centre = width/2, height/2)
  -> 成功: region_dirty=true -> refresh_overlay_region -> present_frame -> glint_frame_end -> flush_commit (device.Commit)
```

失败路径：无 DComp pipeline、`trigger_at` 的校验/COM 错误都以带上下文的字符串返回（`ring {i} SetContent(shared ring texture) failed: HRESULT`、`ring {i} ... failed` 等），controller 立即 `dissolve_on_input_nack` + root opacity 0，且不会写入 window region/唤醒提示；不存在静默成功。对已激活波的重新 trigger 失败也会走这条溶解路径：`trigger_at` 的 `controller.trigger` 错误会先 dissolve，`DcompPipeline::trigger_awakening_wave` 的 Err 分支无条件 `mark_commit_pending()`，overlay 命令处理器即使收到 Err 也置 `region_dirty=true`，确保旧的已提交 opacity 被下一帧 0 覆盖。IPC 还会在 f64→f32 转换后重新校验有限且 >0，拒绝 `1e-45` 这类下溢成 0 的值。

`SetContent` 的绑定对象现在是 `IDCompositionDevice2::CreateSurface` 返回的 `IDCompositionSurface`（不是容易被误用成无效内容的裸对象），一次创建、一次 `SetContent` 绑定所有 ring visual。

### 1.2 `input.nack` 1-frame 溶散

- `input_preemption.rs` 新增 `set_physical_input_nack_callback`，在 `note_physical_input` 的**所有** kind（mouse/key/esc/target_invalid）上以 `try_lock` 非阻塞触发；原 Esc-only 的 ephemeral ink cancel 回调保持不变。
- `Layer1Daemon::start` 注册回调：先读 `crate::overlay::awakening_wave_active()` relaxed 提示（无波时零开销，不会让空闲鼠标移动唤醒 overlay），8 ms 节流后 `OverlayCommandSender::dissolve_awakening_async()` -> `OverlayCommand::AwakeningInputNack`。
- overlay 线程处理该命令：`pipeline.dissolve_awakening_on_input_nack()` -> `root_effect.SetOpacity2(0.0)` -> `region_dirty=true` -> 同帧 `device.Commit()`。所有 ring 的 opacity 都由 root effect 统一压到 0，所以是 1-frame 溶散。
- RPC 的 `dissolve` action 走同一个 `dissolve_awakening_on_input_nack` 路径。
- 自然结束：trigger 后按 `duration_ms+16` 设置 overlay 线程的一次性定时器；到期后调用 `dissolve_awakening_on_input_nack`，清除 region/活动提示并强制下一帧提交。

### 1.3 窗口区域与零焦点

- `OverlayWindowState.awakening_region` 只保存当前波的中心/半径/到期时刻；`refresh_overlay_region` 在波生效时把该方框（+2 px 安全边）并入 `SetWindowRgn`，否则硬裁剪会把波纹裁成不可见。到期/溶散后 region 回到 patches+spatial ink 的正常几何。
- 未修改 overlay 的窗口样式或创建路径；仍然是 `CLICK_THROUGH_EX_STYLE`：`WS_EX_NOACTIVATE` (0x08000000) + `WS_EX_TOOLWINDOW` (0x00000080) + `WS_EX_TRANSPARENT` (0x00000020)，不调用 `SetForegroundWindow`，不显示任务栏/Alt+Tab 入口。`smoke_awakening_wave.py` 在 trigger 后通过 `layer1.state.exStyle` 复查这 3 个 bit。

### 1.4 DirectComposition 设备创建与 Win11 `E_NOINTERFACE`

- 根因（真机探针）：`DCompositionCreateDevice3` 的 `iid` 只能是 `IDCompositionDevice` 或 `IDCompositionDesktopDevice`。传入 `IDCompositionDevice3` 时 Win11 返回 `E_NOINTERFACE (0x80004002)`，随后旧 fallback `DCompositionCreateDevice` 得到的对象不实现 `IDCompositionDevice2`（`create1(Device) -> Device2 false`），于是 `DcompAwakeningWave::new` 的 `device.cast::<IDCompositionDevice2>()` 失败。
- 修复：改请求文档允许的 `IDCompositionDevice`（同一对象再 QI 到 `IDCompositionDevice3` 取 blur tier，并 QI 到 `IDCompositionDevice2` 给 virtual surface 与 shared sheet 用）；`DCompositionCreateDevice3` 不可用时先试 `DCompositionCreateDevice2::<IDCompositionDevice>`（同样暴露 Device2），最后才用 legacy `DCompositionCreateDevice`。真机探针确认 `create3(Device)->Device2 true / Device3 true`、`create2(Device)->Device2 true / Device3 false`、`create3(Device3) ERR`。
- 回归单测 `dcomp_device_creation_uses_documented_iid_and_exposes_device2` 同时做源码契约断言（不得再出现 `Device3` IID）和本机 D3D11/DComp 探针（无桌面时 graceful skip）。

## 2. 显存瘦身（75.7 MiB -> 1 MiB）

旧实现：4–6 个 `IDCompositionVirtualSurface`，每个按自己外径分配正方形（1500 px / 4–6 圈时为 64.5–86.9 MiB；5 圈约 75.7 MiB）。
新实现：**一个 512×512 premultiplied BGRA `IDCompositionSurface`**，只 paint 一次（带抗锯齿的 D2D ellipse stroke），所有 ring visual 复用这张纹理。

- `AWAKENING_RING_TEXTURE_DIM_PX = 512`，`bytes = 512*512*4 = 1,048,576`（1 MiB）；硬预算 `AWAKENING_RING_TEXTURE_BUDGET_BYTES = 4*1024*1024`（4 MiB）；单测有常量断言 + `println!`。
- 纹理几何：`localCenter = 256`，`padding = 8`，`baseOuter = 248`，`innerRatio = 0.72`（base inner = 178.56，stroke width = 69.44）。
- 每圈不再分配纹理：只设置 `IDCompositionScaleTransform::SetScaleX2/SetScaleY2`（通过 `IDCompositionVisual::SetTransform` 挂上），外加 root effect 的 `IDCompositionAnimation` opacity。零逐帧 CPU 重绘，全部由 iGPU compositor 完成。

### 缩放/偏移数学

DirectComposition 的 `Transform` 在 `OffsetX/OffsetY` **之后**应用（见 `IDCompositionVisual::SetTransform` 文档）。设纹理本地中心 `c=256`，波中心 `C=(center_x,center_y)`，圈目标外半径 `R`：

```text
scale  = R / baseOuter            # 每圈 SetScaleX2(scale) / SetScaleY2(scale)
offset = (C - c) / scale           # 每圈 SetOffsetX2 / SetOffsetY2
scale transform centre = (c, c)    # SetCenterX2/SetCenterY2

DComp 实际映射: local p -> c + scale * (p + offset - c)
  p = c          -> C
  p = c + baseOuter -> C + outerRadiusPx
```

`build_awakening_ring_placements` 严格验证 `0 <= inner < outer`、有限值、`outer <= 4096`、inner 比率与共享纹理一致，并返回 `AwakeningRingPlacement { ring_index, scale, offset_x, offset_y, outer_radius_px, inner_radius_px }`。

环半径按 `outer[i] = maxRadius * 0.72^(n-1-i)`、`inner[i] = 0.72*outer[i]` 生成（n=4..=6），因此 `inner[i] == outer[i-1]`：4–6 个同心带仍连续贴合并严格错峰（delay = 45ms*i）。默认 5 圈、center=(640,360) 的示例：

| ring | outer px | inner px | scale | offsetX |
|---:|---:|---:|---:|---:|
| 0 | 403.11 | 290.24 | 1.6254 | 236.24 |
| 1 | 559.87 | 403.11 | 2.2575 | 170.10 |
| 2 | 777.60 | 559.87 | 3.1355 | 122.47 |
| 3 | 1080.00 | 777.60 | 4.3548 | 88.18 |
| 4 | 1500.00 | 1080.00 | 6.0484 | 63.49 |

（`offsetY = (360-256)/scale`；以上数字由单测同款公式计算，实际响应 JSON 的 `placements` 会给运行时的真值。）

## 3. 单测与受控 smoke

单测（`cargo test --lib --locked`）：

- `overlay_dcomp::tests::p3_awakening_wave_enforces_4_to_6_ring_bands_stagger_and_1_frame_nack_dissolve`
- `overlay_dcomp::tests::p3_shared_ring_texture_keeps_scale_offset_math_and_4mib_budget`（打印 1 MiB 预算，断言 512×512×4 与 offset/scale 关系）
- `overlay::platform::awakening_wave_rpc_tests::awakening_region_rect_covers_wave_and_survives_origin_translation`
- `overlay::platform::awakening_wave_rpc_tests::awakening_outcome_reports_shared_texture_budget_and_placement_math`
- `ipc::tests::overlay_awakening_rpc_contract_is_explicit_and_reports_texture_budget`

受控 smoke（需要已在运行的 daemon，本地 named pipe `\\.\pipe\newtype-layer1-v2`；不碰其它端口/目录）：

```powershell
# repo root
python native/win-layer1/scripts/smoke_awakening_wave.py
# 可选：只读状态 / 只 trigger（不 dissolve） / 取消
python native/win-layer1/scripts/smoke_awakening_wave.py --action status
python native/win-layer1/scripts/smoke_awakening_wave.py --action trigger
python native/win-layer1/scripts/smoke_awakening_wave.py --action dissolve --reason input.nack
```

脚本走同一个公开 RPC：`status -> trigger -> 校验 texture bytes<=4MiB 与 scale/offset -> layer1.state 校验 exStyle 的 NOACTIVATE/TOOLWINDOW/TRANSPARENT -> dissolve -> status`，并打印结构 JSON。

`--debug-nack` 在 trigger 后调用 `layer1.debugSimulateInput {"kind":"mousemove"}`，经真实 `note_physical_input` -> nack 回调路径，随后 status 应为 `active:false`。该 debug 输入 RPC 只在 debug build 可用（release 会被拒绝）；默认 cycle 不需要它。

PR `#400` 已在 Win11 Release 真机通过 `smoke_awakening_wave.py`（exit 0 / `SMOKE OK`；trigger generation 1、5 rings、texture 1,048,576 B ≤ 4,194,304 B、dissolve `active=false`、无焦点抢占）。真实像素/视觉观感（4–6 圈错峰是否清晰）仍需人工在实机上看一次；以上脚本和单测证明的是调用链、结构预算与数学关系，不替代主观视觉验收。
