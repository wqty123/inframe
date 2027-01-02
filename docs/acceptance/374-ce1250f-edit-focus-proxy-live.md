# #374 ce1250f EDIT focus-proxy live acceptance

日期：2027-01-02（Asia/Shanghai）
基线：`origin/main @ ce1250ff4d589a5f090d57fae6bcb546be516afe`
分支：`test/374-edit-focus-proxy-ce1250f-live`
Refs #374, Refs #323

## 构建

`CARGO_BUILD_JOBS=1`、`CARGO_TARGET_DIR=D:\newtype-cache\cargo-target`、GNU self-contained linker；`cargo build --release --locked --bin win-layer1` 成功（4.86s，增量）。

## Opt-in 真机序列（60s validator，pass=true）

环境：`NEWTYPE_TSF_FOCUS_PROXY=1`、`NEWTYPE_TSF_FOCUS_PROXY_BARE=1`；`validate-spatial-ink-ime.py --duration 60 --ime 微软拼音` exit 0：

```json
{ "pass": true, "candidateSeen": true, "commitSeen": true,
  "foregroundUnchanged": false, "foregroundContractOk": true,
  "foregroundRestored": true, "cursorUnchanged": true,
  "escNoResidual": true, "ttlNoResidual": true, "candidateVisibleAtEnd": false }
```

4 次连续 session（起始计数 candidate/commit=0/0）：
1. Space→nihao→1 **commit** → settled：1/1；
2. Space→nihao→Esc **cancel** → settled：2/1（无 commit）；
3. Space→nihao **不做选择，等 TTL**：3/1；`TTL_EXPIRED=True`，`routingActive=false`（从停止输入轮询到 23.28s 后），`TSFPROXY close why=ink-inactive ... destroyed=true restored=true`；
4. TTL 后再次 Space→nihao→1 **commit** → settled：4/2（恢复后新代理正常）。

每轮均有各自 `TSFPROXY active` / `pass vk` / `commit text="你好"`（或 Esc 路径）日志；TTL 后 proxy 被 teardown，foreground 恢复 baseline `0xABD190A`。无 `completed` 残留、无旧 previous 僵死。

## 原前台窗口销毁回退

在组合期间关闭原 baseline 窗口（独立 `previous_destroyed_test.py`）：`TSFPROXY previous_destroyed hwnd=0x741976 destroyed=true active=false now=0x23E0F5A`；`IsWindow(proxy)=false`；`GHOST_STATIC_PROXY_COUNT=0`；之后 `tsfHost.routingActive=false, candidateVisible=false`。

## 零系统边框审计（关键：严格命令为 FAIL）

代理 active 时执行 `py -3 scripts/hwnd_zero_system_border_audit.py --scope newtype`：

```text
HWND zero-system-border audit: FAIL
scope=newtype checked=13 violations=1 enumerated=679 require_match=True
violation hwnd=8854162 pid=54968 class=global_hotkey_app title='' processName=win-layer1.exe
style=0x04C00000 exStyle=0x080801A0 visible=false
violations=[WS_BORDER, WS_DLGFRAME, WS_CAPTION, WS_EX_WINDOWEDGE]
```
- **不是** focus-proxy 窗口：本次 proxy `Static`（hwnd 10296262，style 0x94010080，exStyle 0x00080088，alpha-0）`violations=[]`；overlay/fixture 等其余已检查窗口 0 violation。
- 额外诊断 `--scope newtype --no-include-hidden`：PASS，checked=3 violations=0。说明唯一违规来自既有的隐藏 `global_hotkey_app` helper 顶层窗口（global-hotkey crate），不是本轮 EDIT 代理。
- **严格要求的 `--scope newtype` 没有全绿，因此本轮不能声称零系统边框。**

## 默认关闭（env unset）回归 1 轮

确认真实的 unset：`FOCUS_PROXY_ENV_UNSET=True`、`BARE_ENV_UNSET=True`。20s 默认路径：`pass=false; candidateSeen=false; commitSeen=false; foregroundUnchanged=true; cursorUnchanged=true; escNoResidual=true; ttlNoResidual=true`；运行期间 `TSFPROXY_*` 日志行数 = 0（未激活代理）。这与合入前文档化的默认 TSF-host 路径结果一致（`374-6cde259-v1-live-acceptance.md`: candidate/commit false, foregroundUnchanged true）；默认路径行为未变。默认值本次未修改。

## 是否具备切换默认值

**不具备全部条件，建议维持 opt-in，不在本轮切默认。** 虽然 opt-in 4 轮、TTL、销毁 previous 回退均真实通过，但规定命令 `hwnd_zero_system_border_audit.py --scope newtype` 仍因隐藏 `global_hotkey_app` 的 border bits 报 FAIL；必须先修这个非 proxy 的隐藏窗口样式（或由 owner 明确排除范围）再重新审。另默认 unset 路径当前仍不能完成微软拼音提交（与历史相同），不能被描述为已默认可用。

## 清理

`interception.dll` 删除（cache+repo）；`win-layer1`/listener(39271,9333)/fixture/cargo/rustc=0；Microsoft Pinyin disabled，默认 override 与 active 搜狗已恢复。

证据（本地 S3，未入库）：`acceptance-editproxy-9a28/ce1250f-multisession-result.json`, `ce1250f-validator.stdout.txt`, `ce1250f-zero-border.json`, `ce1250f-zero-border-visible.json`, `previous-destroyed-test-result.json`, `ce1250f-default-unset-result.json`, `ce1250f-all-layer.err.log`, `ce1250f-live-run.out.txt`。
