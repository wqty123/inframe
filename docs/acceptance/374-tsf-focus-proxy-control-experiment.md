# #374 TSF focus-proxy control experiment — negative result

日期：2027-01-02（Asia/Shanghai）
实验基线：`ca3de3e7b3a61bb02f77fdf73a994c0a8cc25853`（随后并入 `ef69297`）。
Refs #374, Refs #323

## 结论

Control A（当前 `WS_EX_NOACTIVATE` overlay TSF context）与 Treatment B（瞬时真实焦点代理 EDIT/TSF 窗口）都没有让 Microsoft Pinyin 在这个 TSF host 路径上消费按键：`TestKeyDown` = eaten false，`candidateSeen=false`，`commitSeen=false`。

Treatment B 做到了 foreground/键盘焦点成功切换，但没有改变 TSF 对按键的判定。即使补上最小 `ITextStoreACP`，并在每次 `TestKeyDown` 前重新 `SetFocus(document_mgr)`，`ITfThreadMgr::GetFocus()` 仍返回另一个 document，`eaten` 仍为 false。实验源码已 revert；**未 commit / push / PR**。

## Control A — 现有 NOACTIVATE overlay context

`validate-spatial-ink-ime.py --duration 60 --ime 微软拼音`：exit 1（61.12 s）。
- `pass=false`; `candidateSeen=false`; `commitSeen=false`; `promptTextSeen=false`; `candidateVisibleAtEnd=false`。
- `foregroundUnchanged=true`; `cursorUnchanged=true`; `escNoResidual=true`; `ttlNoResidual=true`。
- after Space: `tsfHost.routingActive=true`, `candidateVisible=false`；`microInputGate={route:'micro_input_bar', reason:'tsf_host_unverified'}`。
- windows-rs `TestKeyDown` 返回 `Ok(BOOL(0))`（eaten=false）；本轮未记录 raw HRESULT。

## Treatment B 系列

共同结构：overlay 线程创建顶层 `EDIT` 窗口，`SetForegroundWindow` + `SetFocus(edit)`，记录前一 foreground HWND；commit / Esc / focus loss 时销毁并恢复。后续按硬 UX 约束改成 **1×1、离屏、alpha-0、`WS_EX_TOOLWINDOW | WS_EX_LAYERED`、无边框 `WS_POPUP`**（无标题栏、边框、背景或任务栏图标；无可见 fixture）。

| 迭代 | 变体 | 结果 |
|---|---|---|
| B1 | 首次 focus 切换（`SetForegroundWindow` 触发 `OnSetFocus` 回调） | 重入 `RefCell` panic：`already mutably borrowed`；改为先释放 borrow 再调用 |
| B2 | 顶层 EDIT 标题被 `GetWindowText` 读为文本，触发假 commit | `commitSeen` 假增 2；清空窗口标题后消除，无有效候选 |
| B3 | 可见顶层 EDIT focus proxy，无 textstore | focus_ok、foreground_ok；`OnSetFocus proxy_active=true`；所有 `eaten=false`；candidate/commit false；exit 1 |
| B4 | textstore 移植首次编译 | import 块错位，编译失败；无 validator 结果 |
| B5 | `ITextStoreACP` + `ITfContextOwnerCompositionSink` + 1×1 alpha-0 隐形代理 | TSF 调用 `GetStatus`/`RequestLock`/`GetSelection`；focus 后 `focus_doc != own_doc`；全部 `eaten=false`；candidate/commit false |
| B6 | proxy focus 后一次性 `SetFocus(document_mgr)` | `reassert ok=true` 但 `focus_doc` 仍是另一个文档；`eaten=false` |
| B7 | 每个按键前 `SetFocus(document_mgr)` 再 `TestKeyDown` | `focus_doc=0x17B92520CC0` vs `own_doc=0x17B92520990`；每键 reassert ok=true；**所有键 `eaten=false`** |

### B7 最终 validator 输出（exit 1，61.58 s）

- `pass=false`; `candidateSeen=false`; `commitSeen=false`; `promptTextSeen=false`; `candidateVisibleAtEnd=false`。
- `foregroundUnchanged=false`; `cursorUnchanged=false`; `escNoResidual=true`; `ttlNoResidual=true`。
- after Space / nihao / 1 都是 `routingActive=true, candidateVisible=false`；micro gate 仍为 `micro_input_bar / tsf_host_unverified`。
- 无 candidate window，无 composition，无提交。

失败模式：焦点切到真实 EDIT 窗口后，TSF `GetFocus` 文档与我们拥有 textstore 的 document 不同；每次 `SetFocus(document_mgr)` 调用返回成功，但随后的 `GetFocus` 仍返回另一个文档，Microsoft Pinyin 的 `OnTestKeyDown` 仍不消费。

## 独立 sanity reference（不是 TSF-host 路径）

一个普通可见顶层窗口 + child `EDIT` + 真实键盘焦点（SetForegroundWindow + AttachThreadInput + SetFocus(edit)）下，Interception 输入 `nihao` 时截图出现真实微软拼音候选（`1 你好 2 号 …`），`GetWindowText` 为空；按 `1` 后文本变为 `你好`。此结果说明机器/输入法可用，但不经过 TSF host 的 `TestKeyDown`/candidate tracker，且该 probe 窗口在硬 UX 约束发布前使用；窗口已关闭。

## 清理

- 两处临时 `interception.dll` 删除（`Test-Path=False`）。
- stack 停止、headless fixture 关闭；无 `win-layer1`、39271/9333 listener、Cargo/rustc。
- 已恢复搜狗默认与 fresh-process profile，禁用微软拼音 profile。
- 实验源码全部 revert；`git status` clean；分支本地 `feat/374-tsf-focus-proxy` 停在 `ca3de3e7`，未提交/推送，无 PR。
- 无 boxed `micro_input_bar` 改动；该分支只有逻辑 `MicroInputBarController`，没有新 UI 窗口。

## 证据归档（本地 S3，未入库）

`D:\newtype-sessions\s3\acceptance-focus-proxy\REPORT.md`；Control A: `controlA-ime-result.json`；B7: `controlB7-ime-result.json`, `controlB7-layer1.log`, `controlB7-run.out.txt`；B3/B5/B6: `controlB3-run.out.txt`, `controlB5-run.out.txt`, `controlB6-run.out.txt`；prototype: `tsf-focus-proxy-treatment.patch`, `tsf_focus_proxy.rs`；standalone proof: `D:\newtype-sessions\s3\focus-proxy-probe.json`, `focus-proxy-probe-nihao.png`。
