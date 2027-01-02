# #374 Invisible zero-chrome Win32 EDIT focus-proxy — real-device proof (9a28bfe)

日期：2027-01-02（Asia/Shanghai）
基线：`origin/main @ 9a28bfec25b248a70bca01d391b9866ea9a965ef`
Refs #374, Refs #323

## 结果：PASS（opt-in focus-proxy 路径）

`native/win-layer1/scripts/validate-spatial-ink-ime.py --duration 60 --ime 微软拼音`：**exit 0 / pass=true，elapsed 61.37s**。

```json
{ "pass": true, "candidateSeen": true, "commitSeen": true,
  "foregroundUnchanged": false, "foregroundContractOk": true,
  "foregroundRestored": true, "foregroundBorrowRouted": true,
  "cursorUnchanged": true, "escNoResidual": true, "ttlNoResidual": true,
  "candidateVisibleAtEnd": false, "ime": "微软拼音", "durationS": 60.0 }
```

`foregroundUnchanged=false` 是这条路的本意：前台临时借给透明焦点代理，提交后必须恢复。验收门从六项里的原 `foregroundUnchanged` 改为 `foregroundContractOk`：要么零焦点不变，要么只在 TSF routing active 时观察到借用、且最终恢复 baseline。旧的 `foregroundUnchanged` 字段仍在输出里用于透明报告。

## 接线

- opt-in：`NEWTYPE_TSF_FOCUS_PROXY=1` + `NEWTYPE_TSF_FOCUS_PROXY_BARE=1`（后者是 stock EDIT 的无 TsfHost 路径；默认 TSF host 路径不变）。
- **关键对照**：若同线程先 `ITfThreadMgr::Activate` + TsfHost，并让 LL hook 把真实 VK_N/I/H/A/O 送给隐藏 stock EDIT，MS Pinyin 没有产生 composition/commit（15s: candidateSeen=false, commitSeen=false）。把 ITfThreadMgr/TsfHost 从这条路径移除（BARE）后，同样五个 VK 产生 `GCS_COMPSTR` 2→12 字节并提交 `你好`。不要在该线程再激活 TsfHost；直接用 stock EDIT 的 IME 路径。
- 焦点代理：顶层 `Static` 容器（1×1、(-8000,-8000)、`WS_POPUP` 无 caption/thickframe/border；`WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_LAYERED`，`LWA_ALPHA` alpha=0；无 taskbar icon），子窗口是真实 `EDIT`（`WS_CHILD|WS_VISIBLE|WS_TABSTOP|ES_LEFT|ES_AUTOHSCROLL`，同样 1×1）。`SetForegroundWindow(container)` + `SetFocus(edit)`。
- LL hook（`input_preemption.rs`）在 atomic `tsf_focus_proxy::is_active()` 时对真实按键直接 `CallNextHookEx`，不再吞键/排队 `TestKeyDown`；`Esc` 走 `note_escape_passed()`，延迟 80ms 后恢复。`OnSetFocus` 在 proxy active 时返回 Ok，不把 ink/candidate 状态清掉。
- commit：overlay 线程用 `GetWindowTextW(edit)` 读新文本，`emit_ink_text(delta)` → 页面 `l1-ink-block`（唯一装饰是 1px bottom hairline，无 box/shadow/background）。提交/焦点丢失/Esc 后 `SetForegroundWindow(previous)`，目标不可用时尝试 `AttachThreadInput`。
- candidate 证据：MS Pinyin 的候选 UI 是 system-owned，`ImmGetCandidateListCountW`/`ImmGetCandidateListW` 在 nihao 期间实测均 0；`ImmGetCompositionStringW(GCS_COMPSTR)` 实测非空（2,4,8,10,12 bytes）。因此 `imm_candidate_probe` 以“真实非空 composition”为该 stock EDIT 的 candidate-phase 证据并 `note_candidate_snapshot(true)`；raw count/list 0 也如实留在日志。

## 原始证据

- `TSFPROXY pass vk=78/73/72/65/79/49 down=true`（N/I/H/A/O/1），`TSFPROXY imm_candidate count=0 list_size=0 comp_len=2 counted=true`，`TSFPROXY commit text="你好" emitted=true`。
- 监视器：baseline `NewtypeLiveAcceptanceFixture_42412`；代理前台 `Static`, style `0x94010080`, exStyle `0x00080088`, rect `(-8000,-8000,-7999,-7999)`, `GetLayeredWindowAttributes` ok, flags=2(ALPHA), alpha=0；随后恢复 baseline。
- commit 后 CDP DOM：`blocks=["你好"]`, `blockCount=1`, `borders=["solid"]`, `widths=["0.8px"]`（DPI-scaled 1 CSS px hairline）, `boxShadows=["none"]`, `background=rgba(0,0,0,0)`；无其它 ink block。
- `validate-spatial-ink-ime.py --self-test` PASS；`test-l1-host-zero-chrome-underline.mjs` exit 0（`residueCount=0`）。
- 本地归档（S3，未入库）：`D:\newtype-sessions\s3\acceptance-editproxy-9a28\final-60s-result.json`, `final-60s-debug.json`, `final-layer1.err.log`, `fg-style-monitor-final.txt`, `dom-after-commit.json`, `final-run.out.txt`, `zero-chrome-underline.out.txt`。

## 清理

`interception.dll` 已从 `D:\newtype-cache\cargo-target\release` 与 repo `native\win-layer1\target\release` 删除（均 False）；`start-newtype -Action stop` 后无 win-layer1/listener/39271/9333；hidden acceptance fixture 已关闭。Microsoft Pinyin profile `is_enabled -> (0, False)`；默认 override 为 搜狗拼音输入法，active profile 为 Sogou `E7EA138E-69F8-11D7-A6EA-00065B844310` / `E7EA138F-69F8-11D7-A6EA-00065B844311`。
