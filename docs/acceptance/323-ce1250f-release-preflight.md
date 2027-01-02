# ce1250f 非 Cargo 发布前体检报告

- **基线**：`origin/main @ ce1250ff4d589a5f090d57fae6bcb546be516afe`
- **分支**：`chore/323-release-preflight-and-notices-audit`
- **日期**：2027-01-02（Asia/Shanghai）
- **范围**：只覆盖派单列出的非 Cargo 发布前检查与第三方声明/许可证审计。未运行 Cargo/rustc，未验证 Rust 编译、cargo-deny 执行或 Win32 真机硬件链路。
- **结论**：**PASS（完成本范围非 Cargo 发布前检查；发现并修复 1 个明确的可选 Interception 动态库声明缺口，无未解决的派单范围内阻塞项）**

## 1. 执行的非 Cargo 发布前检查

| # | 命令 | 结果 |
| --- | --- | --- |
| 1 | `npm --prefix runtime run build` | exit 0；tsc 成功；copy-vendor 复制 8 个 floating-ui 文件 |
| 2 | `py -3 native/win-layer1/scripts/validate-l1-host.py` | exit 0；输出完整 JSON 检查结果，无 fail |
| 3 | `py -3 native/win-layer1/scripts/validate-spatial-ink-ime.py --self-test` | exit 0；`selfTest=true`、`pass=true`，14 个 check 全 true |
| 4 | `node --test runtime/dist/test/docs-notices-audit.test.js runtime/dist/test/readme-p1-mcp-contract.test.js` | exit 0；tests 6 / pass 6 / fail 0（含修改后的 docs-notices gate） |
| 5 | `py -3 -m unittest scripts.test_dwrite_select_host_mount_validation` | exit 0；Ran 11 tests — OK |

本次全部只读/构建检查均在 **未调用 cargo/rustc** 的情况下完成。修改声明文件后重跑了 `npm --prefix runtime run build` 与第 4 项（6/6 PASS）；第 2、3、5 项不读取被改文档，首轮与修改前基线均 exit 0。

## 2. THIRD_PARTY_NOTICES / package / lock / deny 审计

### 2.1 runtime 依赖与 package-lock 一致性

- `runtime/package.json` 的 dependencies 为 `@modelcontextprotocol/node 2.1.2`、`@modelcontextprotocol/server 2.5.0`、`idiomorph 0.9.0`、`koffi ^3.5.0`（锁定 3.5.0）、`perfect-freehand 1.2.3`、`rbush 4.0.1`、`zod 4.6.7`；optionalDependency `sqlite-vec 0.1.9`；devDependency `@types/rbush 4.0.0`。
- `package-lock.json` 为 lockfileVersion 3；其 **runtime workspace entry 的 dependencies / optionalDependencies / devDependencies 与 runtime/package.json 完全一致**。
- 42 个外部 node_modules 条目全部带有 license 字段：MIT 29、Apache-2.0 5、0BSD 1、ISC 1、MIT OR Apache 6（其中 sqlite-vec 及其平台包装为 optional）。**没有 GPL/AGPL 条目**，也没有缺 license 字段的外部条目。
- perfect-freehand lock entry：version `1.2.3`，resolved `https://registry.npmjs.org/perfect-freehand/-/perfect-freehand-1.2.3.tgz`，integrity `sha512-bHZSfqDHGNlPpgH2yxXgPHlQSPpEbo+qg7li0M78J9vNAi2yjwLeA4x79BEQhX44lEWpCLSFCeRZwpw0niiXPA==`，license `MIT`；与 package.json 的精确版本一致。

### 2.2 Notice 的 perfect-freehand / vendored 证据

- THIRD_PARTY_NOTICES 中已有 **perfect-freehand 1.2.3 | MIT** 行，列有上游来源、`native/win-layer1/assets/l1-host/vendor/perfect-freehand/LICENSE`、`vendor/perfect-freehand/index.mjs` 与 `versions.json` 版本证据；并明确指出同一 1.2.3 MIT 包在 runtime/package.json/lock 的 npm copy 与本仓库 vendor copy 是同一版本。npm 包里的 LICENSE 与 vendor LICENSE 字节一致。
- `versions.json` 中 perfect_freehand 的 `sha256=f8e295b412c5d28ece0793c18c5f4c9b17b219304037bfcdcf55594bee483b80` 与对实际 vendor `index.mjs` 重算的 SHA-256 一致；`upstreamSha256=a02e221f71a757e46915a51d8f5ffc8d1788d9134e063b3edd21f429c973d46c` 记录在案；licenseFile 存在且为 MIT 正文（Copyright (c) 2021 Stephen Ruiz Ltd）。
- idiomorph 0.9.0 | 0BSD 行及 license 文件存在；`versions.json` 中其 vendored SHA-256 `bd8f80d1…` 与实测一致。
- 对 notices 中 29 个 `…` 路径样式 token 的检查：27 个字面路径全部存在；另外 2 个是 `floating-ui.core.*` / `floating-ui.utils.*` 通配文档写法，不是坏链接。未发现 notice 本地路径/脚本链接断链。

### 2.3 deny.toml（静态核对，未执行 cargo deny）

- 实际文件为 `native/win-layer1/deny.toml`（仓库根无 deny.toml）。
- `[licenses] allow` 在 MIT、Apache-2.0、BSD-2/3、ISC、Zlib、MPL-2.0、Unicode-3.0、0BSD、Unlicense 之外，**明确列入 GPL-1/2/3、LGPL-2/2.1/3、AGPL-1/3 的 only/or-later 变体**（注释记录 GPL/AGPL 不再禁止的政策放松）。文件中没有将这些 copyleft license 放进禁令或拒绝列表。**未发现 GPL/AGPL 被误禁。**
- `[bans]`：`wildcards = "deny"`、`multiple-versions = "warn"`；仅 documented skip `windows = =0.62.2`（向 0.101 收敛的跟踪项）。这是依赖纪律，不是 GPL/AGPL 禁令。
- 按红线未运行 `cargo deny` / `cargo` / `rustc`；此节结论来自静态阅读 deny.toml，不冒充实际工具执行。

### 2.4 发现并最小修复的缺口：可选 interception.dll 策略

- `native/win-layer1/src/input_backends.rs` 明确写着 Interception userspace library（`interception.dll`，LGPL）是 **optional dynamic runtime loading，never statically linked or vendored**；实际 `LoadLibraryW` 仅在 `NEWTYPE_DRIVER_INJECTION=1` 或 true/on 时启用，且需用户态 DLL 与 filter driver 都存在；否则 `interception_available()` 返回 false，走 tagged SendInput fallback。`child_session.rs` 也将其标为 explicit opt-in，非 child-session 自动路径。上游双许可（非商业 LGPL / 单独商业许可）。
- 但 THIRD_PARTY_NOTICES 原先的 **Dynamically loaded dependencies** 表没有列出这只已实际动态加载的库。已做最小修复：
  1. 在 THIRD_PARTY_NOTICES 的 Dynamic dependencies 表增加 Interception (interception.dll) 行：未在 checkout 固定版本、上游双许可、官方来源、无本地 DLL/license 文件、仅动态加载、显式 opt-in、缺件时 unavailable + SendInput fallback。
  2. 在 Notes 增加同一策略说明。
  3. docs-notices-audit.test.ts 增加 3 条针对该行、`NEWTYPE_DRIVER_INJECTION=1` 与 not-vendored 的断言，防止再次漏记。

## 3. 边界与诚实限制

- 本报告不是“全仓库所有第三方代码/所有许可证法律意见”；是 ce1250f 上的非 Cargo 发布前清单与声明/包/lock/deny 对照。
- npm 依赖的上游 license 文本未逐一重新下载比对；使用 package-lock 中记录的 SPDX license 与已可用的本地包/license 文件作依据。vendored 的 perfect-freehand / idiomorph 另以上游哈希和本地文件做了交叉核对。
- 不将本轮未执行的 cargo build/test/deny、Rust 单元测试、Win32 物理驱动/真机测试声称为通过。
