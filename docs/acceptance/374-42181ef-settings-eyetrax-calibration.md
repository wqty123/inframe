# 42181ef EyeTrax 9 点眼动校准 settings 入口 — 实测记录

- 日期：2027-01-03（Asia/Shanghai）
- 基线：`origin/main @ 42181ef7536d7f88f4ed255dd22d938ba3686b37`
- 分支：`feat/342-settings-eyetrax-calibration-entry`
- Refs #342, Refs #374
- 约束：零 Cargo / rustc；未改 `native/win-layer1/`、README、architecture、v1-acceptance、Cargo/DWrite 文件。

## 结果

在 `/settings` 新增 **「EyeTrax 9 点眼动校准」** card：可见状态、最后更新时间、解析路径、当前 run 状态与一次性启动按钮。后端 `POST /api/settings/eyetrax-calibration` 以非阻塞子进程调用原生 `eyetrax.calibration.run_9_point_calibration` 并 `GazeEstimator.save_model` 到解析模型路径。

## 实现摘要

- 模型路径不写死盘符：`resolveEyetraxModelPath()` 用 `os.homedir()` 推导 `~/.newtype/eyetrax-model.pkl`；`NEWTYPE_EYETRAX_MODEL` 存在时覆盖（支持 `~/` 展开）。
- `GET /api/settings` (`eyetraxCalibration.model` / `run`) 与 `/api/status` 返回：`exists`、`path`/`resolvedPath`/`expectedPath`、`source`（default/env）、`updatedAt`/`updatedAtMs`、`sizeBytes`、缺省时的 expected-path 文案与 `NEWTYPE_EYETRAX_MODEL` hint。
- 后端：`POST /api/settings/eyetrax-calibration`（同源校验与 MCP HTTP 路由白名单一致）；成功 → 202；already running → 409 `calibration_already_running`；python/eyetrax unavailable 或 spawn 失败 → 503 `python_unavailable` / `spawn_failed`；非 POST → 405。
- 子进程复用 `layer1-mcp` 的 `probeEyetraxPythonAsync` / `eyetraxPythonAvailableAsync`（通过 lazy import，避免 settings-http 循环依赖）；`NEWTYPE_GAZE_PYTHON` 仍为显式 override。Python source imports `eyetrax.calibration.run_9_point_calibration`，调用 `run_9_point_calibration(estimator)`，用临时 `.tmp` + `os.replace` 写模型到解析路径；Node 不阻塞事件循环并保存 run 状态/错误。
- 设置页 2s refresh 展示 live model 状态；启动后按钮先禁用并显示 `运行中…`，成功保存模型后显示 `完成` 与新时间；`foreground`/`dialog`/`iframe` 未引入。

## 验证（本机已运行）

| 命令 | 结果 |
|---|---|
| `npm --prefix runtime run build` | exit 0 |
| `npm --prefix runtime run web-mv3:build` | exit 0 |
| `node --test runtime/dist/test/eyetrax-calibration.test.js runtime/dist/test/settings-page.test.js runtime/dist/test/settings-web-mv3-and-focus-proxy.test.js runtime/dist/test/round70-settings-page.test.js runtime/dist/test/round76-settings-page-slice2.test.js` | **24 passed / 0 failed** |
| `npm --prefix runtime run settings:eyetrax-calibration-e2e` | exit 0；真实 Edge 159 headless（UA `Edg/159.0.0.0`） |
| `npm --prefix runtime run web-mv3:settings-ui-e2e` | exit 0（既有 settings UI E2E 无回归） |

### Edge 159 headless EyeTrax 设置 E2E 事实

- 初始：`EyeTrax 9 点眼动校准` button visible/enabled；model `缺失（未校准）`；updated `—`；路径显示临时目录（含空格）中的 model path；hint 同时含 expected path 与 `NEWTYPE_EYETRAX_MODEL`；无 dialog/iframe。
- 点击 button 后：`runState=运行中…`，button disabled；spawn 仅 1 次。
- 模拟校准子进程写出模型：`modelState=已找到`，`runState=完成`，`updated` 非空，button 重新启用；`/api/settings` 返回 `model.exists=true`、`run.state=succeeded`；清理 `browserExited/serverClosed/tempRemoved/profileRemoved=true`。
- 说明：UI E2E 用注入的确定性 fake child 模拟 OpenCV calibration 过程（当前测试机无 eyetrax/摄像头），验证的是真实 `/settings` 页面 + 真实 HTTP API + 真实 model 状态；**没有声称实际 9 点视线采样或 OpenCV GUI 已在真机通过**。

## 范围

改动集中在 settings UI、settings 后端 API、EyeTrax calibration module、相关测试和本记录；没有修改被禁文件与 S3 Cargo/DWrite 文件。

Refs #342, Refs #374
