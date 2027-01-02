# #374 68d9dcc — VS2022 DWrite host mount live 验收

日期：2027-01-03（Asia/Shanghai）
基线：`origin/main @ 68d9dccc19b29e9843c426e91092b68341186347`（PR #458 已合入）
分支：`test/374-dwrite-host-mount-68d9dcc-live`
Refs #374, Refs #323

## 结论

**修后基线实机 PASS。** 原样执行任务指定的 `--mode live` 时 CLI 返回 exit 2（`unrecognized arguments: --mode live`）；68d9dcc 的脚本只有默认 live 状态和 `--dry-run`，没有 `--mode` 参数。新增 `--mode live|dry-run`（并保留原 `--dry-run`）后，在 VS2022 环境中实际运行 live：`pass=true, mode=live, errors=[]`，15 项 harness check 全 true；14 个单测通过；未见新的构建、生命周期或零边框缺陷。

## 唯一修复

- `scripts/dwrite_select_host_mount_validation.py`: CLI 增加 `--mode {live,dry-run}`；`run_validation` 将 supplied mode 同步到既有 `dry_run` 路由（live → 真实 fixture/build/hook；dry-run → static only）。`--dry-run` shorthand 保持兼容。
- `scripts/test_dwrite_select_host_mount_validation.py`: 增加 `test_mode_live_cli_flag_selects_live_and_mode_dry_run_is_static` 覆盖该接口。
- 未修改 README.md、docs/architecture.md、docs/v1-acceptance-tonight.md、runtime/src/。

## 环境与命令

- `D:\VS2022BuildTools\VC\Auxiliary\Build\vcvars64.bat`
- MSVC x64 19.44.35230.0（MSVC 14.44.35207）；Windows SDK 10.0.26100.0
- CMake 3.31.6-msvc6（VS 2022 内置）；生成器 `Visual Studio 17 2022`，`-A x64`
- MinHook-Detours v1.0.7 固定提交 `e7d5427ede9e658f1810e742822fab2936e058da` 校验通过。

运行（在 vcvars64 环境、仓库根目录）：
```text
py -3 scripts/dwrite_select_host_mount_validation.py --mode live \
  --build-dir D:/newtype-sessions/s3/acceptance-dwrite-68d9dcc-live/build \
  --json-out D:/newtype-sessions/s3/acceptance-dwrite-68d9dcc-live/live-report.json --verbose
py -3 -m unittest scripts.test_dwrite_select_host_mount_validation
```

## 实机结果

- `live-report.json`: `mode=live`, `pass=true`, `fullValidationExecuted=true`, `durationMs=39216`, `errors=[]`, `cargoRustcInvoked=false`。
- 从零 CMake 配置成功：`Windows SDK 10.0.26100.0`, `MSVC 19.44.35230.0`；build exit 0。
- harness exitCode 0；`RESULT pass=true observation_count=1 layouts_recorded=1 observations_emitted=1 geometry_emitted=1 teardown=true detached=true backend_clean=true state=Detached`。
- `OBSERVATION boundary=DrawTextLayout text_ok=true locale="en-us" handle_ok=true sequence=1 frame=1 geometry=true x=0.0195 y=0.0781 w=0.5288 h=0.1247 baseline=1 font_px=1`。
- 零边框：mount 前/后 fixture audit 均 `pass=true checkedCount=1 violationCount=0`；额外 `--scope newtype --include-hidden`（fixture 存活）`PASS checked=1 violations=0 enumerated=657 require_match=True`，fixture 关闭后 `--scope newtype --allow-empty` `PASS checked=0 violations=0 enumerated=655 require_match=False`。
- cleanup：`destroyed=true, remainingSameClass=0, leakCheckPass=true`。
- 单测：`Ran 14 tests ... OK`；新增 `--mode` 断言在 14 个中。

## 失败轨迹（诚实记录）

1. 运行任务原样给出的 `py -3 scripts/dwrite_select_host_mount_validation.py --mode live` → exit 2，stderr `error: unrecognized arguments: --mode live`（68d9dcc baseline 脚本之前没有此参数）。
2. 仅加入该 CLI 参数/测试后再跑；以上完整 live 报告为最终 PASS。没有引入编译或生命周期回归。

## 证据

本地 `D:\newtype-sessions\s3\acceptance-dwrite-68d9dcc-live`：`live-report.json`, `live-run.out.txt`, `unittest.out.txt`, `scope-newtype-during.json`, `scope-newtype-after.json`, `scope-newtype-audit.out.txt`, `build/Release/newtype_dwrite_select_host_harness.exe`。
初始失败 stderr：`D:\newtype-sessions\s3\acceptance-dwrite-68d9dcc-mode-fail.err.txt`。
