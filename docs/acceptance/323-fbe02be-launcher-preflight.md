# #323 fbe02be 启动链与零边框预检契约验收

日期：2027-01-03（Asia/Shanghai）
基线：`origin/main @ fbe02bebd37e492535020fdebc0df5ab6e7175f0`
分支：`test/323-start-launcher-and-border-preflight`
Refs #323, Refs #374

本轮是纯非 Cargo 的契约核对：验证 #444 的 `spatialInkEditFocusProxy` 启动 env 透传与 #446 之后的 `hwnd_zero_system_border_audit.py` 单测/fixture；发现缺省设置会被继承的 `NEWTYPE_TSF_FOCUS_PROXY=1` 错误打开，已做最小修复并补测试。

## 结果摘要

- 发现并修复：`readSpatialInkEditFocusProxySetting()` 原先读 settings store 的 **effective** settings，导致 settings 缺省/为 false 时，继承的 `NEWTYPE_TSF_FOCUS_PROXY=1` 仍让 launch probe 输出 `1`。现已改为读取 `snapshot.persisted.spatialInkEditFocusProxy`：**只有持久化 true 才启用**；false/缺省一律 fail-closed，清理继承的 `NEWTYPE_TSF_FOCUS_PROXY*`。
- 保留并通过的语义：持久化 true 时注入 `NEWTYPE_TSF_FOCUS_PROXY=1` 与 `NEWTYPE_TSF_FOCUS_PROXY_BARE=1`；仅继承 env 不能当 opt-in；false/缺省、缺失或非法 settings 不会开启。
- 启动器 env 临时设置与恢复逻辑已抽到 `newtype-common.ps1` 的 `Set-NewtypeLayer1FocusProxyLaunchEnv` / `Restore-NewtypeLayer1FocusProxyLaunchEnv`，`start-newtype.ps1` 在 daemon `Start-Process` 前后调用，并在 `finally` 恢复父进程 env。
- `hwnd_zero_system_border_audit.py` 的 12 个 Python 单测/fixture（含新增的真实 hidden fixture CLI 退出码用例）全绿；未改审计脚本本体。

## 1. 启动 env 契约

复现（修复前）：`NEWTYPE_DATA_DIR` 指向不存在 settings 的临时目录，同时继承 `NEWTYPE_TSF_FOCUS_PROXY=1` `NEWTYPE_TSF_FOCUS_PROXY_BARE=1`，运行 `runtime/scripts/native-layer1-launch-env.mjs` 输出 `1`；等于缺省设置被祖先环境变量偷偷打开，违反 fail-closed。

最小修复：

- `runtime/src/native-layer1-launch-env.ts`：改用 `snapshot.persisted.spatialInkEditFocusProxy === true` 作为启动 authority；`buildNativeLayer1SpawnEnv` 先删除两个继承 key，true 才同时写回 `1`。
- 未改 `runtime/src/settings*.ts`；settings 页面对 env override 的展示逻辑不动，只收紧 native-layer1 的启动 env 判定。
- 新增/更新 contract tests（`runtime/test/native-layer1-launch-env.test.ts`，`scripts/test-launcher.ps1`，`runtime/test/newtype-launcher-contract.test.ts`）：
  - 缺省/缺失 settings + 继承两个 flag=1 → probe `0`、spawn env 两 key 被移除；
  - persisted false + 继承 flag=1 → 两 key 移除；
  - persisted true + 继承 `0`/`0` 冲突 → spawn env 同时为 `1`；
  - 从临时目录 cwd 调 probe CLI，`NEWTYPE_DATA_DIR` 路径解析正确；
  - PowerShell helper：enabled=false 清除两个继承 env，enabled=true 两者均为 `1`，restore 恢复原值；
  - `start-newtype.ps1` 调用 helper 的静态契约 token。

## 2. 零边框 audit 单测 / 真实 hidden fixture

命令：`py -3 scripts/test_dwrite_select_host_mount_validation.py` → **Ran 12 tests, OK**（真实 hidden fixture 相关测试在 Windows 执行）。

新增的 CLI 退出码用例：

- 创建真实 hidden `Newtype.DwriteSelectHostFixture.*` HWND 后调用 `hwnd.main(['--scope','fixture','--class-prefix', <exact class>])` → **exit 0 / PASS / checked=1 / violations=0**；
- close 后同命令 → **exit 1 / FAIL / checked=0 / reason=no matching HWNDs selected**；
- 补齐原先只测 `audit_records` / `audit_hwnds`、未覆盖脚本 `main()` 返回码的空白。

附加核对（未改脚本）：从 repo 外 cwd 直接执行 `py -3 <repo>/scripts/test_dwrite_select_host_mount_validation.py` 仍全绿，`Path(__file__).resolve().parent` 的导入路径解析正常。

## 3. 验证命令

```text
npm --prefix runtime run build                                              # PASS
node --test runtime/dist/test/native-layer1-launch-env.test.js runtime/dist/test/newtype-launcher-contract.test.js  # 10 passed
py -3 scripts/test_dwrite_select_host_mount_validation.py                 # 12 passed
node --test runtime/dist/test/docs-notices-audit.test.js runtime/dist/test/readme-p1-mcp-contract.test.js            # 6 passed
```

相对链接检查：见最终 PR 检查记录；文档改动仅新增本报告。零 Cargo / rustc。
