# #374 d0f6668 — VS2022 DWrite selective host mount validation

日期：2027-01-03（Asia/Shanghai）
基线/同步：`origin/main @ d0f66684e132d3135071ab966c7ceff901d04143`；提交前并发合入使 main 推进，已 rebase 到 `a206582e3a2356c6691f81555cce62b654a15606`（#454/#455/#453/#456，本 PR 文件无重叠）。
分支：`test/374-dwrite-host-mount-d0f6668`
Refs #374, Refs #323

## 结论

**真实 C++/Win32 DirectWrite 主机挂载 PASS。** 使用新安装的 VS 2022 Build Tools 在 d0f6668 上完成 `dwrite_select_host_mount_validation.py` live 运行：`pass=true`，观察/几何/teardown 全部门 true，`--scope newtype` 零边框审计为 `violations=0`；fixture `finally` cleanup 后同类 HWND 残留 0。

## 工具链

- `D:\VS2022BuildTools\VC\Auxiliary\Build\vcvars64.bat`
- MSVC x64 `cl.exe` 19.44.35230.0（`D:\VS2022BuildTools\VC\Tools\MSVC\14.44.35207\bin\Hostx64\x64\cl.exe`）
- Windows SDK `10.0.26100.0`；CMake `3.31.6-msvc6`（VS 2022 内置），`-G "Visual Studio 17 2022" -A x64`
- MinHook-Detours `v1.0.7` `e7d5427ede9e658f1810e742822fab2936e058da` 校验通过；未启动 cargo/rustc（本脚本不做 Cargo）。

实际命令：
```text
vcvars64.bat
py -3 scripts/dwrite_select_host_mount_validation.py --cmake D:/VS2022BuildTools/Common7/IDE/CommonExtensions/Microsoft/CMake/CMake/bin/cmake.exe \
  --generator "Visual Studio 17 2022" --architecture x64 \
  --minhook-source D:/newtype-cache/minhook-detours-v1.0.7 \
  --build-dir D:/newtype-sessions/s3/dwrite-host-build-vs2022-d0f6668 \
  --json-out D:/newtype-sessions/s3/acceptance-dwrite-vs2022-d0f6668/mount-report.json --verbose
```

## 真实构建中发现的 harness 缺陷与修复

VS2022 安装后先出现 3 类真实阻塞，均已在代码/构建脚本中修复并复测：

1. **CMake 3.31 VS generator 把路径中的反斜杠当转义**：`build_or_reuse` 将 `str(minhook)`（`\m`）传入 `-DNEWTYPE_MINHOOK_DETOURS_SOURCE_DIR`，`add_executable` 报 `Invalid character escape '\m'`。修：`minhook.as_posix()`。
2. **MSVC 的 C23 方言入口**：CMake 3.31 对 MSVC 拒绝 `CMAKE_C_STANDARD 23`；改成对 MSVC 的 MinHook C 源文件单独设 `/std:clatest`（`typeof` 需要），非 MSVC 保持原来的 C23。
3. **真实运行时 0xC0000005（首次构建成功但 harness 崩溃）**：`MinHookDetoursBackend::Install` 把栈上 `LPVOID original` 的地址传给 `MH_CreateHook`；MinHook-Detours 会长期保存该 `ppOriginal` 指针，`MH_DisableHook -> SlimDetoursDetachEx` 时读已失效的 trampoline 指针。Windows Application Error：`0xc0000005`, fault offset `0x0000000000012f40`；链接 MAP + disasm 落在 `SlimDetoursDetachEx` 的 `movzx ecx, byte ptr [rsi+3Eh]`（`pTrampoline->cbRestore`）。修：先 emplace 节点式 `hooks_` 的 `HookRecord`，再将 `&record.original` 传给 `MH_CreateHook`，指针与 hook 同寿命（unordered_map 节点引用不因 rehash 失效）。
4. **输出契约两处**：C++ 未设 `std::boolalpha`，输出 `text_ok=1` 被 Python validator 的 `is True` 判为 false；DirectWrite `GetLocaleName` 在本机返回小写 `en-us`，C++/validator 比较 `en-US` 为 false。修：`std::cout << std::boolalpha`，并做 ASCII 大小写不敏感 locale 比较（附单测）。

## 最终 PASS 证据

- `mount-report.json`：`pass=true, durationMs=10095`；`build.ok=true`；`errors=[]`；`cargoRustcInvoked=false`。
- `harness.checks` 15 项全 true：`result.pass/observation_count/layouts_recorded/observations_emitted/geometry_emitted/teardown/detached/backend_clean/state`，以及 `observation.boundary/text_ok/handle_ok/locale/geometry/sequence`。
- 真实 observation：`boundary=DrawTextLayout text_ok=true locale="en-us" handle_ok=true sequence=1 frame=1 geometry=true x=0.0195 y=0.0781 w=0.5288 h=0.1247 baseline=1 font_px=1`。
- RESULT：`pass=true observation_count=1 layouts_recorded=1 observations_emitted=1 geometry_emitted=1 teardown=true detached=true backend_clean=true state=Detached`。
- 零边框：harness fixture 启动审计 `checked=1 violations=0`；`--scope newtype --include-hidden`（fixture 存活时）`PASS scope=newtype checked=1 violations=0 enumerated=661 require_match=True`；关闭 fixture 后 `--scope newtype --allow-empty` `PASS checked=0 violations=0 enumerated=659 require_match=False`（0 泄漏）。
- cleanup：`destroyed=true, remainingSameClass=0, leakCheckPass=true`；mount 前后 `hwndAudit` 均 pass；`check_scope` runner 退出 0。
- `py -3 scripts/test_dwrite_select_host_mount_validation.py`：13 tests OK（含新增小写 locale 测试）。

## 复现性

`d0f6668` 上连续第二次完整运行：`pass=true`, durationMs 10095, `errors=[]`（`mount-run-final2.out.txt`）。rebase 到 `a206582` 后又在最终树重跑：`pass=true`, durationMs 22555, `errors=[]`（`mount-run-final3-after-rebase.out.txt`）；13 个单测仍 OK。

## 修改文件（相对于 d0f6668）

- `scripts/dwrite_select_host_mount_validation.py` — minhook CMake define 用 POSIX 路径
- `scripts/dwrite_select_host/CMakeLists.txt` — MSVC C 方言 `/std:clatest` per-C-source，保留非 MSVC C23
- `native/win-hook-driver/src/minhook_detours_backend.hpp` — ppOriginal 生命周期修复
- `scripts/dwrite_select_host/dwrite_selective_host_harness.cpp` — boolalpha + 大小写不敏感 locale
- `scripts/test_dwrite_select_host_mount_validation.py` — 小写 locale 回归测试
- `docs/acceptance/374-d0f6668-dwrite-vs2022-host-mount.md` — 本报告

## 证据与失败记录（本地 S3，未入库）

目录 `D:\newtype-sessions\s3\acceptance-dwrite-vs2022-d0f6668`：`mount-report.json`, `mount-run-final1.out.txt`, `mount-run-final2.out.txt`, `scope-newtype-during.json`, `scope-newtype-after.json`, `scope-newtype-audit.out.txt`, `dwrite-unit-tests.out.txt`, `harness-disasm.txt`。真实失败轨迹：`mount-run.out.txt`（路径反斜杠 configure fail）、`mount-run-c11fixed.out.txt` / `mount-run-clatestflags.out.txt`（MSVC typeof）、`mount-run-sourceprops.out.txt`（build pass 但 harness 0xc0000005）、`mount-run-lifetime-fix.out.txt`（不再崩溃但仍 pass=false，bool/locale 契约）, `mount-run-final3-after-rebase.out.txt`。
