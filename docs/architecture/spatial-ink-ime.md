# Spatial Ink 中文 IME 候选窗跟随规划（issue #96/#98/#111）

> **ARCHIVED — 历史 DAG / 过渡规划文档（Archived banner，不再维护）**
> 本文为 v0.2 / 早期 DAG 与包级规划期的历史资料，仅作追溯保留，**原文不删、不再更新**；文中的旧 `@inframe/*` / `packages/*` 拓扑、旧 IPC 草案与“规划中 / 待接线”状态**不代表当前实现或验收**。
> 当前基线 `origin/main @ cc1874d67c635b7ed65251ac053da45ea2b0a90d`（PR `#389`–`#400` 已合入）的架构与状态，请以 [`docs/architecture.md`](../architecture.md)、[`README.md`](../../README.md) 与 Issue [#374](https://github.com/wqty123/newtype/issues/374) 为准。

状态：规划（v1 仅支持 ASCII 直接键入与 Unicode 文本注入；本文件固定后续实现边界，避免重新设计）。

ADR-2a 现状（Round 50）：`native/win-layer1/src/tsf_host.rs` 已接到 overlay 线程（present_frame service）：ITfContextOwner / ThreadMgrEventSink / UIElementSink / TextEditSink / KeyEventSink、非阻塞 hook 队列与 TestKeyDown/KeyDown 路由、`ink_text`→`spatialInkPrompt` 缓冲路径均已接线，`NEWTYPE_TSF_HOST=0` 可紧急回退旧 ASCII/Unicode 路径。真机微软拼音 1 分钟验收仍须运行 `validate-spatial-ink-ime.py`，未通过前不宣称 #96/#132 已完成。

## 目标

- 在无框墨迹（Spatial Ink）激活时，中文拼音输入通过系统输入法组合，候选窗跟随墨迹光标位置。
- 保持零焦点窃取、零窗口 chrome：不创建可见编辑窗口，不抢占宿主焦点。
- 不改变默认 100% 透传策略：只有墨迹激活且前台不可编辑时才拦截按键。

## 现状（v1）

- `spatial_ink.rs` 在一次空间锚点上维护 `INK_POINTS`，L1 host 页面维护文本缓冲；ASCII 与编辑键经 `ink_key` JSON 转发。
- 非 ASCII 文本由 runtime 走受控粘贴/Unicode 注入，不进入半组合状态。
- 钩子已用 `KeySwallowMap` 配对吞掉被拦截按键的抬起，避免 KEYUP 泄漏。

## 设计（v2 落地时）

1. **按键路径（ADR-2a 更正）**：`ink_forward_key` 只把 `ink_key` JSON 发给 L1 页面，没有 OS 键盘消息到达 WebView2；overlay 是 no-activate、WebView2 无键盘焦点，不能假设 WebView2 自身的 TSF 会处理组合。ADR-2a 改为在 daemon 的 overlay 线程创建宿主 `ITfThreadMgr`（`tsf_host.rs` 已接 overlay service：hook 线程只经非阻塞 try_lock 队列投递 raw vk，overlay 线程走 ITfKeystrokeMgr / TsfKeyRouter；消费不发 ink_key，未消费复用旧 JSON）。不手写拼音状态机。
2. **输入投递**：`ICoreWebView2CompositionController3` 仅覆盖指针/鼠标/拖放输入，**不存在 `SendKeyboardInput` 键盘接口**（webview2-com 0.39 绑定亦无此方法）；中文 IME 不能靠升级该绑定解决，必须走原生 TSF `ITfThreadMgr` / `ITfUIElementSink` 路线（见第 3 条）。
3. **候选窗跟随**：原生 COM vtable 包装 `ITfThreadMgr` / `ITfUIElementSink` 跟踪组合矩形，经 `SetCompositionWindow` 相对 overlay HWND 定位候选窗；位置来源于 `spatial_ink::ink_region_rect_for()` 的墨迹光标，坐标必须为物理像素（已减虚拟桌面原点）。
4. **生命周期**：`ink_set_active(false)`、TTL 熔断、连接断开时必须结束组合并释放 TSF/COM 引用；Esc 撤销最后一个锚点时同步取消组合。
5. **回退**：绑定不可用或 IME 激活失败时回退到 v1 ASCII/Unicode 路径，不阻塞其它 RPC；候选窗坐标始终裁剪到虚拟桌面范围。

## 测试计划（真机）

- 墨迹内输入中文（微软拼音）：组合串显示、候选窗跟随 `ink_activate_at` 位置、Enter 提交后产生 `spatialInkPrompt` 事件。
- 激活前按住 Shift / 双 Shift 场景不丢修饰键；多锚点续写时候选窗跟随当前锚点。
- 零失焦：前台窗口/宿主光标在墨迹激活与提交全程不变化；连接断开后不残留组合窗口或键盘钩子。
- 性能：组合期间 `observe`/`paint` p95 不受影响（与 `bench-ipc.mjs` 红线一致）。
