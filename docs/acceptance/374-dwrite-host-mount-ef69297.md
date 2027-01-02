# #374 DWrite selective host-mount validation on ef69297 — toolchain blocker record

日期：2027-01-02（Asia/Shanghai）

任务基线：`origin/main @ ef69297`。
Refs #374, Refs #323

## 结果

**真实 C++ DWrite host-mount validation 没有完成，不能报 PASS。** 本机没有 Visual Studio / Build Tools / `vswhere.exe` / `vcvars64.bat` / `cl.exe`；尝试用本地 CMake + GCC16 适配 PR #416 harness 仍未成功（见下）。没有 harness 运行，因此没有真实 `IDWriteFactory`/`ID2D1DCRenderTarget` 挂载、没有 MinHook attach，也没有 hook 安装。

## ef69297 上通过的离线验证

- `py -3 -m unittest scripts.test_dwrite_select_host_mount_validation`: **11 tests, OK**（exit 0）。
- 隐藏、离屏、零系统边框 fixture 存在时，`py -3 scripts/hwnd_zero_system_border_audit.py --scope newtype`: **PASS**, `checked=1`, `violations=0`, `require_match=True`。无任何 newtype HWND 时原样执行同一命令会 fail-closed（`checked=0`, reason=`no matching HWNDs selected`）；因此用 PR #416 自带的 `create_headless_fixture()` 在独立进程中创建 1×1 隐藏 fixture 后执行同一 `--scope newtype` 审计。未留窗口。
- 每次 live mount preflight 里的 fixture audit 与 cleanup 都是：`hwndAudit.pass=true`, `checkedCount=1`, `violationCount=0`, `cleanup.destroyed=true`, `remainingSameClass=0`, `leakCheckPass=true`。

## 已经做过的工具链探测

`vswhere.exe`、`vcvars64.bat`、`cl.exe`、`cmake.exe` 均不在 PATH；以下路径均不存在：

```text
C:\Program Files (x86)\Microsoft Visual Studio\Installer\vswhere.exe
C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Tools\MSVC
C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\vcvars64.bat
C:\Program Files\Microsoft Visual Studio\2022\Community\Common7\Tools\VsDevCmd.bat
C:\Program Files\Microsoft Visual Studio\2022\Community\vcvars64.bat
D:\newtype-cache\vsbuildtools
```

`whoami` 为 `LAPTOP-4K2AE18B\FB`，`IS_ADMIN=False`。尝试 `winget install Microsoft.VisualStudio.2022.BuildTools` + `VC.Tools` workload 时安装结束为 **exit 1602**（未能完成），未得到 VC 工具链或 `vswhere`。

## 用临时本地工具链继续尝试（未解决）

1. 通过 pip 将 CMake 4.5.2 安装到 `D:\newtype-cache\cmake-py`；dry-run preflight 的 `cmake_available` 才转 true。
2. 默认 MinGW GCC 8.1.0：CMake configure 失败，原因为 `CMakeLists.txt` 要求 **C23**，GCC 8.1 不支持（exit 1，错误 `requires the language dialect "C23"`）。
3. 下载 w64devkit 2.12.1（GCC 16.2.0）到 `D:\newtype-cache\w64devkit-2.12.1`，用 `--cmake <path> --generator Ninja --minhook-source D:\newtype-cache\minhook-detours-v1.0.7 --build-dir D:\newtype-sessions\s3\dwrite-select-host-build-v3` 重跑；CMake configure 成功，build exit 1。
4. MinHook-Detours v1.0.7 的 `phnt`/SlimDetours 源码按 MSVC/Windows SDK 编写；GCC16 缺少 `minidumpapiset.h`、`ntlsa.h`/`lsalookup.h`、SAL 宏（如 `_Deref_post_count_`）等。补充公开 SDK 头文件与极窄兼容 shim 后仍停在 `suppress.h`、C 模式下的 `static_assert` 等，未得到可运行 exe。**没有修改 PR #416 的已合并 harness/CMake 源码来绕过这些错误**。
5. 最终 orchestrator 输出：`dwrite_select_host_mount_validation: FAIL mode=live exit=1`，`staticPreflightPass=True`，`runtimeReady=True`，`build.ok=False`，`harness=null`，`errors=["RuntimeError: CMake build failed"]`。

## 复现命令（ef69297）

```powershell
py -3 scripts/dwrite_select_host_mount_validation.py --dry-run --json-out <out>
py -3 -m unittest scripts.test_dwrite_select_host_mount_validation
# 以下在原机默认环境应为：x64 VS 2022 Developer Prompt / CMake + MSVC
py -3 scripts/dwrite_select_host_mount_validation.py --build-dir <temp-build-dir> --json-out <out> --verbose
```

临时 CMake/Ninja/GCC 路径执行过的 live 尝试（未 pass）：

```powershell
$env:PATH = 'D:\newtype-cache\w64devkit-2.12.1\w64devkit\bin;' + $env:PATH
$env:CFLAGS = '-D_WIN32_WINNT=0x0A00 -DWINVER=0x0A00 -DNTDDI_VERSION=0x0A000000 -include D:/newtype-sessions/s3/acceptance-dwrite-ef69297/mingw_compat.h'
$env:CXXFLAGS = $env:CFLAGS
py -3 scripts\dwrite_select_host_mount_validation.py --cmake D:\newtype-cache\cmake-py\cmake\data\bin\cmake.exe --generator Ninja --minhook-source D:\newtype-cache\minhook-detours-v1.0.7 --build-dir D:\newtype-sessions\s3\dwrite-select-host-build-v3 --json-out <out> --verbose
```

## 需要的前置条件

在具有管理员权限的 Visual Studio 2022 Build Tools（`Microsoft.VisualStudio.Workload.VCTools`，x64）环境或等价 MSVC 工具链 + CMake ≥3.24 + x64 Developer Prompt 下，用未修改的 PR #416 harness 重跑 live mount。GCC16 + 兼容 shim 的尝试不能替代。

## 本地证据（S3，未入库）

`D:\newtype-sessions\s3\acceptance-dwrite-ef69297\`：`dryrun-report.json`, `mount-report.json`（最终 FAIL）、`mount-report-gcc8-cmakefail.json`, `mount-report-gcc16-missingheader.json`, `mount-report-gcc16-ntlsa.json`, `mount-report-gcc16-lsalookup.json`, `zero-border-audit.json`, `zero-border-audit-with-fixture.out.txt`, `unittest.out.txt`, `toolchain-probe.txt`, `build-gcc16.out.txt`, `build-gcc16.err.txt`。

注：任务开始后再次 `git fetch origin main` 时，`origin/main` 已从 `ef69297` 前进 2 个提交到 `9a28bfe`；本分支按任务要求保持在 `ef69297`，没有合并/改动后续提交或受保护文件。
