# #374 789ef1a — hidden `global_hotkey_app` zero-border fix

日期：2027-01-02（Asia/Shanghai）
基线：`origin/main @ 789ef1a94f2218849d78429eb700093c88a05227`
分支：`fix/374-global-hotkey-zero-border`
Refs #374, Refs #323

## 修复

`sense.rs::start_hotkeys` 在 `GlobalHotKeyManager::new()` 之后、注册 hotkey 之前调用 `strip_global_hotkey_helper_chrome()`：

- 用同一进程的 `EnumWindows` 按 class=`global_hotkey_app`（且 pid=`GetCurrentProcessId()`）找本进程 helper HWND；不改变 class、窗口过程或消息循环。
- 读 `GWL_STYLE`/`GWL_EXSTYLE`，清掉 `WS_BORDER | WS_DLGFRAME | WS_CAPTION` 与 `WS_EX_WINDOWEDGE`；随后按要求的 `SetWindowPos(SWP_FRAMECHANGED|SWP_NOMOVE|SWP_NOSIZE|SWP_NOZORDER|SWP_NOACTIVATE)` 刷新非客户区缓存。
- 重新读回 style/exstyle 检查；`NEWTYPE_TSF_DIAG=1` 时输出 `HOTKEYSTYLE` / `HOTKEYDIAG`（诊断调试，不影响产品行为）。

实际样式日志：
```text
HOTKEYSTYLE hwnd=133699712 style_before=0x4c00000 ex_before=0x80801a0 style_after=0x4000000 ex_after=0x80800a0 framechanged=true
```

## 真机复测

1. **`hwnd_zero_system_border_audit.py --scope newtype`（含 hidden）PASS**：
   - 启动后：`pass=true, checked=7, violations=0, enumerated=669`；
   - focus-proxy active 时：`pass=true, checked=13, violations=0, enumerated=675`。唯一此前阻塞的 hidden `global_hotkey_app` 已无违规位；代理 `Static` 窗口亦 0 violation。
2. **热键仍响应**：`NEWTYPE_RESERVED_HOTKEY=ctrl+alt+space`；在 ink trigger 关闭的隔离栈（避免我们的 Space-on-non-editable 吞掉该 chord）下真实注入 `Ctrl+Alt+Space`，回调日志：
```text
HOTKEYDIAG id=589886 key=Ctrl+Alt+Space pressed=true
HOTKEYDIAG id=589886 key=Ctrl+Alt+Space pressed=false
```
   另外直接 PostMessage(WM_HOTKEY) 到被剥离样式的 HWND 也产生 `pressed=true/false`——消息窗口功能保持；实际注册 chord 的 label 也命中，说明 register→WM_HOTKEY→callback 全链通。
3. **`validate-spatial-ink-ime.py --duration 60 --ime 微软拼音`（opt-in EDIT focus-proxy）仍 PASS**：exit 0（61.1s），`pass=true, candidateSeen=true, commitSeen=true, foregroundContractOk=true, foregroundRestored=true, cursorUnchanged=true, escNoResidual=true, ttlNoResidual=true`（`foregroundUnchanged=false`）。
4. **3轮连续**：commit (`candidate/commit 9→10/4→5`) → Space→nihao→Esc cancel（candidate 11, commit 5）→ Space→nihao→1 commit（12/6）；60s validator `pass=true`，全部 gate true。
5. **TTL 过期**：Space→nihao 后空闲 16.5s，`routingActive=false`；随后一次普通键唤醒 reaped（`TTL_REAPED_AFTER_WAKE true`），等待恢复后新 Space 又 activation 并 commit；最终 `candidateSeen=9, commitSeen=4, routingActive=false`。没有 stale session 或幽灵窗口。
6. `validate-spatial-ink-ime.py --self-test` PASS。
7. `cargo test --lib --locked`（`CARGO_BUILD_JOBS=1`）：**756 passed, 0 failed**；新增 `global_hotkey_helper_chrome_mask_strips_only_border_bits` 覆盖 mask。

结论：本轮已解决唯一剩余 `--scope newtype` 零边框阻塞（hidden global_hotkey_app 的 chrome bits），零边框 & hotkey & focus-proxy 真机复测均 PASS。默认值本轮未改动（按任务要求）。

## 清理

`interception.dll` 删除（cache + repo target）；`win-layer1`/listener 39271,9333/fixture/cargo/rustc 均 0；Microsoft Pinyin disabled；默认 override 与 active 搜狗输入法已恢复。

证据（本地 S3，未入库）：`acceptance-editproxy-9a28/789ef1a-zero-border-startup.json`, `789ef1a-zero-border.json`, `789ef1a-validator60-result.json`, `789ef1a-multiround-result.json`, `789ef1a-ttl-test.json`, `789ef1a-all-layer.err.log`, `789ef1a-live-run.out.txt`, `789ef1a-multiround3.out.txt`, `789ef1a-ttl-test.out.txt`。
