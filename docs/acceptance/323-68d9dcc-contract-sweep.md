# 68d9dcc runtime 构建 / 契约 / 全量串行测试验收

- 日期：2027-01-03（Asia/Shanghai）
- 基线：`origin/main @ 68d9dccc19b29e9843c426e91092b68341186347`（已含 PR #458–#462）
- 分支：`test/323-68d9dcc-runtime-and-contract-sweep`
- 约束：零 Cargo / rustc；未改 `native/win-layer1/`、README、architecture、v1-acceptance、`local-do-overlay.ts` 或 cross-PR gate。
- 结果：**最终全量串行 1275 pass / 0 fail**；指定 5 个契约测试 29 pass / 0 fail。发现并最小修复 1 个 cwd 路径解析缺陷。

## 1. 实测表

| 命令 | 结果 |
|---|---|
| `npm --prefix runtime run build` | exit 0（tsc + copy-vendor） |
| `npm --prefix runtime run web-mv3:build` | exit 0（manifest sha256 `08fd6dc06fdbd31a680bb595969e0500076d65dfa01f697af21e7088daffc99c`，引用 4 files / 41,213 bytes） |
| `node --test runtime/dist/test/readme-p1-mcp-contract.test.js runtime/dist/test/docs-notices-audit.test.js runtime/dist/test/host-border-style-sampler.test.js runtime/dist/test/connector-primitive.test.js runtime/dist/test/native-layer1-launch-env.test.js` | **29 passed / 0 failed** |
| 清理 ignored `runtime/dist` 后重新 build + web-mv3:build，再跑上表 5 个契约文件 | 同样 **29 passed / 0 failed** |
| `node --test --test-concurrency=1 runtime/dist/test/*.test.js`（repo root，clean dist） | **1275 passed / 0 failed**，1228 subtest roots，365.5s |

## 2. 发现并最小修复：W1 契约测试依赖 cwd

按本派单命令在 repo root 执行时，`runtime/dist/test/w1-production-wiring.test.js` 报：

```text
ENOENT: no such file or directory, open D:\newtype-sessions\s4\native\win-layer1\assets\l1-host\host.js
```

根因：`runtime/test/w1-production-wiring.test.ts` 用 `path.resolve(process.cwd(), '../native/.../host.js')`。历史上 `npm --prefix runtime test` 把 cwd 设为 `runtime/` 时成立；直接按派单从 repo root 跑 `node --test ...` 时 cwd 是 repo root，`../native` 就指到了 repo 外。

最小修复（[w1-production-wiring.test.ts](../../runtime/test/w1-production-wiring.test.ts)）：改为从 `import.meta.url` 的测试文件路径向上查找含 `native/win-layer1/assets/l1-host/host.js` 的 repo root（不依赖 cwd），读取同一 host.js 并保留原 ink_state true/false 断言。修复后该文件从 repo root 3/3、从 runtime cwd 也通过。

说明：第一次带旧 `runtime/dist` 的失败里还出现 `occlusion-and-cleanup.test.js` 的 `SyntaxError: ... does not provide an export named clampRectToViewport`。该文件在 68d9dcc 的 `runtime/test` 与 git 树中不存在，是跨分支遗留的 ignored 编译产物（`runtime/dist/` 构建不会自动清理消失的旧测试）。已删除 ignored `runtime/dist` 并从干净状态重新 build；此后全量串行全绿，未修改生产源码或该旧产物。

## 3. 最终全量串行证据

```text
1..1228
# tests 1275
# suites 15
# pass 1275
# fail 0
# duration_ms 365477.7115
```

全量运行中 UIA/ledger 计时与 SQLite 清理用例均通过（#454 稳定化后的阈值）；未发现新的产品回归或新合入 PR 引入的 flake。

## 4. 改动范围

- `runtime/test/w1-production-wiring.test.ts`：cwd-independent host.js 路径解析。
- `docs/acceptance/323-68d9dcc-contract-sweep.md`：本验收记录。
- 无生产源码/原生代码改动；无 Cargo/rustc 调用。

Refs #323, Refs #374
