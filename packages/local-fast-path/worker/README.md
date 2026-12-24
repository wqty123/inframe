# 参考本地翻译 Worker（`worker/inframe-local-worker.mjs`）

本目录提供 `@inframe/local-fast-path` 的参考本地翻译 worker（M1-3）：一个**无构建步骤、无第三方依赖**的纯 ESM Node 脚本（Node ≥ 22），实现 `ProcessWorkerTranslationEngine` 的 newline-delimited JSON stdio 协议，并把每个 `translate_batch` 请求中的条目逐条代理到本机运行的 Ollama / llama.cpp（OpenAI 兼容）HTTP 服务。

它扮演两个角色：

- **接入参考实现**：演示一个符合 `ProcessWorkerTranslationEngine` 协议的本地 worker 应具备的行为（配对门控、类型化错误帧、流水线请求、超时、优雅退出、回环网络围栏）。
- **本地 LLM 质量基线**：无需专用 NMT 权重即可跑通 `ja -> zh-CN` / `en -> zh-CN` 的端到端翻译与基准测试（延迟显著高于 40ms/batch 预算，见下文「延迟说明」）。

```
worker/
  inframe-local-worker.mjs   # 参考 worker（Node 直接运行，无 npm 依赖）
  README.md                  # 本文档
```

## 1. 协议摘要

与 `packages/local-fast-path/src/engine.ts` 的 `ProcessWorkerTranslationEngine` 完全一致：**stdin 每行一个 JSON 请求，stdout 每行一个 JSON 响应**。stdout 只输出协议帧；日志（含 `ready` 行）一律写 stderr，由引擎通过 `onDiagnostic` 以 `[stderr] ...` 转发。

**请求帧**（引擎 → worker stdin）：

```json
{"id":"req-1","type":"translate_batch","modelId":"local-llm-ja-zh","items":[
  {"id":"a","text":"おはよう","sourceLang":"ja","targetLang":"zh-CN","domainHint":"game_dialogue"},
  {"id":"b","text":"Start game","sourceLang":"en","targetLang":"zh-CN","domainHint":"ui"}
]}
```

- `sourceLang` 可能省略（当引擎未配置 `defaultSourceLang` 时）；worker 将其视为 `auto`，`auto->zh-CN` 不在支持列表内，会返回 `UNSUPPORTED_PAIR`。
- `domainHint` 可选：`ui` / `game_dialogue` / `paper` / `general`，仅用于拼接确定性的 system prompt 补充说明。

**成功响应帧**（worker → stdout）：

```json
{"id":"req-1","type":"result","translations":{"a":"早上好","b":"开始游戏"}}
```

**错误响应帧**（worker → stdout）：

```json
{"id":"req-1","type":"error","code":"HTTP_ERROR","message":"Provider returned HTTP 500: model crashed"}
```

引擎收到错误帧后会以 `LOCAL_ENGINE_WORKER_ERROR` 拒绝该批次，`err.details.workerCode` 即上表的 `code`，`err.details.requestId` 为请求 `id`，`err.message` 为 worker 的 `message`。

### worker 错误码

| `code` | 触发条件 | worker 是否存活 |
|---|---|---|
| `UNSUPPORTED_PAIR` | 条目的 `sourceLang->targetLang` 不是 `ja->zh-CN` / `en->zh-CN`（整批在发起任何 HTTP 请求前拒绝） | 是 |
| `INVALID_REQUEST` | 未知 `type`、缺少 `items` 数组、条目缺 `id`/`text`/`targetLang` | 是 |
| `HTTP_ERROR` | provider 返回非 2xx（`message` 含状态码与最多 200 字符的响应片段） | 是 |
| `INVALID_RESPONSE` | 响应体不是 JSON、缺少 `message.content`（Ollama）或 `choices[0].message.content`（OpenAI 兼容）、或译文为空 | 是 |
| `TIMEOUT` | 单个条目请求超过 `--timeout-ms`（`AbortController` 中止） | 是 |
| `REDIRECT_FORBIDDEN` | provider 返回 3xx 重定向（`fetch` 以 `redirect: 'error'` 调用，绝不跟随） | 是 |
| `PROVIDER_UNAVAILABLE` | 连接失败 / 读取响应失败 | 是 |
| `INTERNAL_ERROR` | 未预期异常（仅记录到 stderr 并回帧，不退出进程） | 是 |

### 行处理与生命周期

- 空行、仅含空白的行被忽略；非 JSON 行、缺少非空字符串 `id` 的行只记 stderr 并忽略（引擎侧对应请求会按自身超时处理）。
- 多个请求可并发/流水线写入 stdin（无需等待上一条响应）：worker 并发执行各批次，但**按请求到达顺序**输出响应帧（`id` 与请求一一对应、顺序一致）；单个批次内的条目按顺序逐条请求 provider（对单槽位的本地推理服务更友好）。
- stdin EOF：等待在途请求全部完成并冲刷 stdout 后以退出码 `0` 退出；空闲时 EOF 立即退出。
- `SIGTERM` / `SIGINT`：以退出码 `0` 退出（配合引擎 `close()` 的 grace 期）。
- 配置错误（非回环 `--base-url`、缺少 `--model`、未知参数、非法 `--provider` 等）：在读取 stdin 之前向 stderr 输出 `[inframe-local-worker] configuration error: ...` 并以退出码 `2` 退出，stdout 不输出任何帧。
- **不发送 `hello` / `ready` 协议帧**：`ProcessWorkerTranslationEngine` 不要求握手帧，任何无 `id` 的 stdout 行都会被当作诊断信息；就绪提示只写到 stderr。

## 2. 启动本地推理服务

### Ollama（`--provider ollama`，默认 `http://127.0.0.1:11434`）

```bash
# 仅监听回环地址（默认即是 127.0.0.1:11434）
OLLAMA_HOST=127.0.0.1:11434 ollama serve
ollama pull qwen2.5:7b-instruct
```

worker 调用 `POST <base>/api/chat`，请求体：

```json
{
  "model": "<--model>",
  "messages": [
    {"role": "system", "content": "<确定性翻译指令>"},
    {"role": "user", "content": "<原文>"}
  ],
  "stream": false,
  "options": {"temperature": 0}
}
```

并从响应中读取 `message.content`。

### llama.cpp server（`--provider llama-cpp`，默认 `http://127.0.0.1:8080`）

```bash
llama-server \
  -m models/qwen2.5-7b-instruct-q4_k_m.gguf \
  --host 127.0.0.1 --port 8080 \
  -c 4096 -ngl 99
```

`--provider llama-cpp` 与别名 `--provider openai` 等价，均调用 `POST <base>/v1/chat/completions`（若 `--base-url` 已以 `/v1` 结尾则拼接为 `<base>/chat/completions`），请求体为 OpenAI Chat Completions 兼容格式：

```json
{
  "model": "<--model>",
  "messages": [
    {"role": "system", "content": "<确定性翻译指令>"},
    {"role": "user", "content": "<原文>"}
  ],
  "temperature": 0,
  "stream": false
}
```

并从响应中读取 `choices[0].message.content`（推理内容 `reasoning_content` 不会被使用）。任何兼容该路由的本地服务（vLLM、LM Studio、Ollama 的 `/v1` 端点等）都可作为 provider；`--base-url` 指向服务根地址（如 `http://127.0.0.1:8080`）。

### 翻译行为

- 支持的配对只有 `ja->zh-CN` 与 `en->zh-CN`（与引擎的 `SUPPORTED_LOCAL_PAIRS` 一致，fail-closed）。
- system prompt 为固定文本（按 配对 → 输出约束 → 换行/占位符保留 → 领域提示 的固定顺序拼接，无时间戳/随机内容）；要求模型只输出译文、保持行数与换行、原样保留 `{name}`、`%s`、`%1$s`、`<tag>`、URL 等占位符。`temperature: 0`、`stream: false`。
- 译文仅做首尾空白裁剪，以及去掉整段被单个 Markdown 代码围栏包裹的外层围栏；不会重写内部换行或占位符。

## 3. 命令行参数与环境变量

```
node worker/inframe-local-worker.mjs [options]
```

| 参数 | 环境变量（CLI 优先） | 说明 |
|---|---|---|
| `--provider <ollama\|llama-cpp\|openai>` | `INFRAME_LOCAL_WORKER_PROVIDER` | provider 协议，默认 `ollama`；`openai` 是 `llama-cpp` 的别名 |
| `--model <name>` | `INFRAME_LOCAL_WORKER_MODEL` | **必填**。传给 provider 的模型名（如 `qwen2.5:7b-instruct` 或 `.gguf` 名称） |
| `--base-url <url>` | `INFRAME_LOCAL_WORKER_BASE_URL` | provider 根地址；默认 `http://127.0.0.1:11434`（ollama）或 `http://127.0.0.1:8080`（llama-cpp/openai） |
| `--timeout-ms <n>` | `INFRAME_LOCAL_WORKER_TIMEOUT_MS` | 单条目 provider 请求超时，默认 `8000`（范围 1..600000） |
| `--allow-remote`（可写 `--allow-remote=1`） | `INFRAME_LOCAL_WORKER_ALLOW_REMOTE=1` | 显式允许非回环 `--base-url`（会把文本发往本机之外） |
| `--help`, `-h` | — | 打印用法到 stdout 并退出 0 |

所有带值参数同时支持 `--flag value` 与 `--flag=value` 两种写法。

## 4. 回环安全围栏

- 默认**只允许回环回环主机**：`127.0.0.1`、`localhost`、`::1`（URL 解析后严格比对，`[::1]` 形式等价）。`127.0.0.2` 等其他地址同样被拒绝。
- `--base-url` 必须是 `http:` 或 `https:`；拒绝内嵌凭据（`user:pass@`）、查询串与片段。
- 非回环地址且未显式 opt-in 时，worker 在启动阶段直接失败（退出码 `2`），stderr 示例：

  ```
  [inframe-local-worker] configuration error: Refusing non-loopback base URL "http://192.168.1.10:11434" (host "192.168.1.10"): the local fast path must not send text off-machine by default. Pass --allow-remote or set INFRAME_LOCAL_WORKER_ALLOW_REMOTE=1 only if you explicitly trust that endpoint.
  ```

  即使 stdin 已有请求也不会读取或外发任何文本。
- 只有显式传入 `--allow-remote` 或设置 `INFRAME_LOCAL_WORKER_ALLOW_REMOTE=1` 时才允许非回环地址；此时 worker 的 `ready` 日志会标注 `network=REMOTE(allow-remote)`。远程部署请自行使用 `https://` 并确认信任该端点。
- 所有 provider 请求固定 `redirect: 'error'`，回环服务无法通过 3xx 把原文/译文重定向到其他主机；重定向会作为 `REDIRECT_FORBIDDEN` 错误帧返回，worker 继续存活。
- 本 worker 不访问任何云端翻译 API，也没有内置云端回退。

## 5. 接入 `ProcessWorkerTranslationEngine`

`ProcessWorkerTranslationEngine` 接受任意 `command`/`args`，直接用 Node 启动本脚本即可（路径按你的仓库/安装位置调整）：

```ts
import { ProcessWorkerTranslationEngine, FastPathPipeline } from '@inframe/local-fast-path';

const workerPath = 'packages/local-fast-path/worker/inframe-local-worker.mjs'; // 仓库内相对路径

const engine = new ProcessWorkerTranslationEngine({
  command: process.execPath,
  args: [
    workerPath,
    '--provider', 'ollama',                 // 或 'llama-cpp' / 'openai'
    '--model', 'qwen2.5:7b-instruct',       // 必须与 provider 中已拉取的模型一致
    '--base-url', 'http://127.0.0.1:11434', // 可省略（按 provider 取默认值）
    '--timeout-ms', '8000',
  ],
  modelId: 'ollama-qwen2.5-7b-instruct-q4', // 写入缓存键；权重/量化变化时必须同步修改
  defaultSourceLang: 'ja',
  requestTimeoutMs: 15_000,                 // 建议大于 worker 的 --timeout-ms
  onDiagnostic: (line) => console.error(line),
});

// 直接批量翻译
const translations = await engine.translateBatch([
  { id: 'a', text: 'おはよう', sourceLang: 'ja', targetLang: 'zh-CN' },
  { id: 'b', text: 'Start game', sourceLang: 'en', targetLang: 'zh-CN', domainHint: 'ui' },
]);
console.log(translations.get('a'), translations.get('b'));

// 或接入 FastPathPipeline（缓存 + 视口合批）
const pipeline = new FastPathPipeline({ localEngine: engine, maxBatchSize: 8, flushWindowMs: 20 });
const result = await pipeline.enqueue({ id: 'c', text: 'セーブ', sourceLang: 'ja', targetLang: 'zh-CN', domainHint: 'ui' });

pipeline.dispose();
await engine.close(); // 关闭 stdin + SIGTERM，worker 以 0 退出
```

也可用环境变量代替 CLI 参数（`env: { INFRAME_LOCAL_WORKER_PROVIDER: 'llama-cpp', INFRAME_LOCAL_WORKER_MODEL: '...' }`，引擎会把 `env` 合并进子进程环境）。

外部直接驱动协议时（调试/自定义宿主），stdin 写入 `translate_batch` 行、stdout 读取 `result`/`error` 行即可，例如：

```bash
echo '{"id":"req-1","type":"translate_batch","modelId":"m","items":[{"id":"a","text":"おはよう","sourceLang":"ja","targetLang":"zh-CN"}]}' \
  | node packages/local-fast-path/worker/inframe-local-worker.mjs --provider ollama --model qwen2.5:7b-instruct
```

### 错误与超时语义（引擎侧）

| 场景 | 引擎抛出的 `LocalEngineError` |
|---|---|
| worker 错误帧（上表任意 `code`） | `LOCAL_ENGINE_WORKER_ERROR`，`details.workerCode`、`details.requestId` |
| 引擎 `requestTimeoutMs` 先于 worker `--timeout-ms` 触发 | `LOCAL_ENGINE_TIMEOUT`；worker 之后的迟到帧被引擎按未知/超时请求记入诊断 |
| worker 进程崩溃/被杀 | `LOCAL_ENGINE_PROCESS_EXITED`（下次调用自动重启 worker） |
| 引擎 `close()` 或关闭期间在途请求 | `LOCAL_ENGINE_CLOSED` |
| 不支持的配对（未设 `allowUnsupportedPairs`） | `LOCAL_ENGINE_UNSUPPORTED_PAIR`（不会启动 worker） |

## 6. 运行基准测试

worker 与 `runLocalTranslationBenchmark` 直接组合即可测量真实 provider 的每批延迟与缺失译文数：

```ts
import { ProcessWorkerTranslationEngine, runLocalTranslationBenchmark } from '@inframe/local-fast-path';

const engine = new ProcessWorkerTranslationEngine({
  command: process.execPath,
  args: ['packages/local-fast-path/worker/inframe-local-worker.mjs', '--provider', 'llama-cpp', '--model', 'qwen2.5-7b-instruct-q4_k_m.gguf'],
  modelId: 'llamacpp-qwen2.5-7b-q4',
  defaultSourceLang: 'ja',
  requestTimeoutMs: 30_000,
});

// 建议先跑一次小批量预热（首次请求会触发 provider 加载模型）
await engine.translateBatch([{ id: 'warmup', text: 'おはよう', sourceLang: 'ja', targetLang: 'zh-CN' }]);

const report = await runLocalTranslationBenchmark({
  engine,
  batchSize: 4,
  corpus: [
    { id: 'j1', text: 'おはよう', sourceLang: 'ja', targetLang: 'zh-CN' },
    { id: 'j2', text: 'こんにちは', sourceLang: 'ja', targetLang: 'zh-CN' },
    { id: 'e1', text: 'Start game', sourceLang: 'en', targetLang: 'zh-CN', domainHint: 'ui' },
    { id: 'e2', text: 'Settings', sourceLang: 'en', targetLang: 'zh-CN', domainHint: 'ui' },
  ],
  targetMsPerBatch: 40,
});
console.log(report.meanBatchMs, report.maxBatchMs, report.withinTarget, report.missingTranslations, report.byPair);
await engine.close();
```

CLI 参数的 `--timeout-ms` 应小于引擎的 `requestTimeoutMs`（默认 8s < 10s），这样 provider 超时由 worker 以 `TIMEOUT` 错误帧上报，而不是让引擎超时并在诊断里留下迟到响应。

## 7. 延迟说明（重要）

- 本 worker 以**逐条 LLM 调用**实现翻译：每个条目一次 `POST /api/chat` 或 `/v1/chat/completions`（`temperature: 0`、`stream: false`）。一个批次含 N 条文本即产生 N 次串行生成；本地 7B 级量化模型单条生成通常为**数百毫秒到数秒**（另加首次请求的模型加载时间）。
- 因此它**不会满足** M1-3 的 `< 40ms/batch` 验收预算，`runLocalTranslationBenchmark` 的 `withinTarget` 对 LLM 后端应为 `false`。这是预期结果：本 worker 是**协议接入参考 + 本地 LLM 质量基线**，而不是低延迟 NMT 引擎。
- 需要 `< 40ms/batch` 的快速路径时，请在同一 `ProcessWorkerTranslationEngine` 协议后面换成专用小模型 NMT（ONNX Runtime / llama.cpp 批处理翻译 runner / 专用 NMT daemon），只需保证 `translate_batch` → `result`/`error` 的 JSON 行格式一致；或者在 `FastPathPipeline` 中把本 LLM 引擎放在 `cloudFallback` 位置之外、由缓存承担重复文本命中。
- 如果只用本 worker 做交互式翻译，请按实际硬件放宽 `--timeout-ms`（worker）与 `requestTimeoutMs`（引擎），并在 `FastPathPipeline` 中利用 SHA-256 缓存与视口合批（`flushWindowMs`）摊销调用次数。

## 8. 测试

测试位于 `test/worker-script.test.ts`（编译到 `dist/test/`），用真实回环 HTTP 假 provider（`node:http`、端口 0）实现 Ollama 与 OpenAI 兼容路由，并通过真实 `ProcessWorkerTranslationEngine` 与直接 stdio 驱动 worker：

```bash
cd inframe
npx tsc -b packages/local-fast-path
node --test packages/local-fast-path/dist/test/*.test.js
```

覆盖：`ja->zh-CN` / `en->zh-CN` 批量翻译与请求体校验（Ollama、llama.cpp、`openai` 别名与环境变量配置）、不支持配对的类型化错误且 worker 存活、HTTP 500 / 非 JSON / 缺失 `content` / 超时错误帧且 worker 存活、拒绝 3xx 重定向且不触达重定向目标、非回环地址启动期拒绝（含 `--allow-remote` 与环境变量 opt-in）、流水线请求按序响应、忽略空行/非 JSON 行、stdin EOF 干净退出（退出码 0）。
