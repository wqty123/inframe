# Orthogonal 3-Axis Input Composition & Multimodal Attention Fusion

> **ARCHIVED — 历史 DAG / 过渡规划文档（Archived banner，不再维护）**
> 本文为 v0.2 / 早期 DAG 与包级规划期的历史资料，仅作追溯保留，**原文不删、不再更新**；文中的旧 `@inframe/*` / `packages/*` 拓扑、旧 IPC 草案与“规划中 / 待接线”状态**不代表当前实现或验收**。
> 当前基线 `origin/main @ cc1874d67c635b7ed65251ac053da45ea2b0a90d`（PR `#389`–`#400` 已合入）的架构与状态，请以 [`docs/architecture.md`](../architecture.md)、[`README.md`](../../README.md) 与 Issue [#374](https://github.com/wqty123/newtype/issues/374) 为准。

## 1. The Orthogonal 3-Axis Composition Principle

Every scenario in `newtype` (Scenarios A–G and future extensions) MUST decouple **how the user points**, **how the user expresses intent**, and **what action executes**. No scenario is hard-wired to a single modality.

```
[Axis 1: Targeting / Attention]     [Axis 2: Activation / Intent]     [Axis 3: Action / Surface]
  • Pointer Hover / Click             • Reserved Hotkey + Typing        • PDF Blank-Space Diagram (A)
  • Gaze Dwell (~200ms EVS)           • Voice (PTT or Gaze-Voice)       • Game In-Place Translation (B)
  • Selection / Focus                 • Quick Gesture / Click           • Global Language Policy (C)
  • Spatial Language ("左数第三个")                                      • Desktop Icon Move/Clean (D)
                 \                                 |                                 /
                  +------> (ResolvedTarget, NormalizedIntentCommand) ---------------+
                                                   |
                           Layer 1 Highlight -> Policy/Safety -> Execute -> Recall Ledger Rollback
```

### Concrete Equivalence Example (Desktop Icon)
- **Quiet / Keyboard-Mouse Path**: Hover pointer over desktop icon -> press reserved key (`Space`) -> type `"把这个移走"`.
- **Hands-Free / Eye-Voice Path**: Look at desktop icon (`gaze_dwell`) -> speak `"把这个移走"` (aligned via ~200ms Eye-Voice Span).
- **Hybrid Disambiguation Path**: Look near a dense cluster of icons -> nudge pointer OR add `"右上角那个"`.

All three produce the exact same `(ResolvedTarget, NormalizedIntentCommand)` tuple before reaching the desktop icon executor. Because moving/removing desktop icons alters user workspace state, the executor defaults to non-destructive relocation/archival and logs original grid coordinates + file path into the **Recall Ledger** so `"放回去"` restores it losslessly.

---

## 2. Multimodal Complementary Attention Fusion (`MultimodalDeicticResolver`)

Each available attention channel contributes an independent likelihood over the current **Visual Scene Graph** candidates $\{o_1, \dots, o_n\}$:

$$P(o_i \mid E_{\text{gaze}}, E_{\text{ptr}}, E_{\text{lang}}) \propto P_{\text{prior}}(o_i) \cdot \mathcal{L}_{\text{gaze}}(o_i)^{w_g} \cdot \mathcal{L}_{\text{ptr}}(o_i)^{w_p} \cdot \mathcal{L}_{\text{lang}}(o_i)^{w_l}$$

- **Pointer Likelihood ($\mathcal{L}_{\text{ptr}}$)**: High precision (`1.0` inside bounding box, sharp Gaussian falloff outside). Weighted down when pointer velocity indicates casual pass-through without dwell.
- **Gaze Likelihood ($\mathcal{L}_{\text{gaze}}$)**: 2D Gaussian calibrated to hardware uncertainty (`sigmaPx` ~ 60–90px for 1–3° webcam MediaPipe, ~15–25px for Tobii hardware).
- **Spatial & Attribute Language Likelihood ($\mathcal{L}_{\text{lang}}$)**: Deterministic ranking over matching entities along requested axes (`left_to_right`, `right_to_left`, `top_to_bottom`, `bottom_to_top`), ordinal index (`1`-based), semantic class (`person`, `icon`, `chart`), and visual attributes.
- **Confidence & Ambiguity Gate**:
  - `resolved`: `top1.probability >= 0.65` and `(top1.probability - top2.probability) >= 0.15`. Layer 1 draws a subtle confirmation ring around `top1`.
  - `ambiguous_top_k`: Otherwise, Layer 1 renders compact numbered badges (`①`, `②`) over the top candidates so a single glance or spoken number resolves ambiguity without modal dialogs.

---

## 3. Scenario G — Desktop Wallpaper / Visual Media Multimodal In-Place Edit

**User utterance**: *"我的壁纸好难看，请把这个人的衣服换成紫色"* (accompanied by hover, gaze, `"从左往右第三个"`, or any combination).

1. **Entity -> Part Grounding**:
   - `MultimodalDeicticResolver` locks onto the target `person` entity (`Entity Box`).
   - Part label `"衣服"` constrains open-vocabulary segmentation (e.g., Grounded-SAM / local segmentation worker) strictly inside `Entity Box` to generate a clean garment mask, preventing color bleed onto background or neighboring people.
2. **Original Asset Resolution (No Lossy Screenshot Editing)**:
   - On Windows, resolve the underlying full-resolution wallpaper file via `IDesktopWallpaper::GetWallpaper` (fallback: registry `HKCU\Control Panel\Desktop\WallPaper` / `TranscodedWallpaper`).
   - Transform screen-space `Entity Box` + garment mask into original wallpaper image coordinates (accounting for Fill / Fit / Span / Center scaling).
3. **Inpainting & Layer 1 Preview**:
   - Dispatch `(originalWallpaperPath, garmentMask, "change clothing color to purple; preserve lighting, folds, and all other pixels")` to the configured image-editing agent or local inpainting worker.
   - Render a flicker-free Layer 1 preview or apply immediately with a subtle auto-fading `"已换装 · 撤销"` micro-pill.
4. **Non-Destructive Commit & Recall Ledger Rollback**:
   - Save the edited image as a new file under `newtype` assets (never overwrite the user's original wallpaper file).
   - Record `{ previousWallpaperPath, previousHash, newWallpaperPath, monitorId }` in the **Recall Ledger**.
   - Apply via `IDesktopWallpaper::SetWallpaper` (fallback: `SystemParametersInfoW(SPI_SETDESKWALLPAPER)`). Saying `"还是原来好看，改回去"` restores the original file immediately.
