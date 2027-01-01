# eval/seg-bench — Segmentation CPU Benchmark Harness (Refs #374)

Benchmark harness for measuring local ONNX segmentation models on **\`LAPTOP-4K2AE18B\`** (\`i5-13500H\` + \`Iris Xe\` CPU-only, \`15.53 GB\` RAM, \`2560×1600 @ 125%\` DPI).

> **重要声明**：本仓库不提交模型权重，也不编造跑分。在本地放置真实 ONNX 权重并执行 \`bench_seg.py\` 前，所有模型指标均为 **待实测**。

## 目标模型与默认路由状态

| Tier | Model | Precision | Input | Default | Latency p50/p95 | Peak RSS |
|---|---|---|---|---|---|---|
| T2c | \`MobileSAM\` image-encoder | fp32 / INT8 | ROI | 懒加载 / 停留 \`≥250ms\` 预取 | 待实测 | 待实测 |
| T2c | \`MobileSAM\` mask-decoder | fp32 / INT8 | embedding + point | 点击实时 | 待实测 | 待实测 |
| T2d | \`FastSAM-s\` | fp32 / INT8 | \`512\` (photo/texture only) | **默认关闭** | 待实测 | 待实测 |
| Aux | \`OmniParser\` | fp32 / INT8 | ROI | 按需 | 待实测 | 待实测 |

## 工程约束

- **线程上限**：\`intra_op_num_threads <= max(1, logical_cores - 2)\`；Windows 下尽力请求 \`BELOW_NORMAL_PRIORITY_CLASS\`（输出 \`priorityClass\` 如实记录，未成功则 \`unchanged\`）。
- **取消限制**：\`RunOptions::terminate()\` **仅在算子间生效**，不保证瞬时中断单个大算子。
- **内存门禁**：\`--fastsam-gate\` 在可用内存不足或无法确定时 **fail-closed** 跳过（要求 \`available > 1.2 GB\`，恰好 1200 MB 也跳过）；结果带 \`memoryGate\` 与 \`skipReason\`。（2.37 GB 为本机某次基线观测值，仅作 indicative，不是硬编码前提。）
- **抗抖动缓存键**：\`MobileSAM\` 4 MB ROI embedding 仅在 **\`>15%\` ROI tile 哈希变更** 或 **中心 \`1/2\` 区域亮度均值偏移 \`>8/255\`** 时失效，忽略光标闪烁与悬停高亮。

## 运行方式

\`\`\`powershell
python eval/seg-bench/bench_seg.py --model path/to/mobilesam_encoder.onnx --name MobileSAM-encoder --runs 10 --warmup 2 --out eval/seg-bench/results.json
\`\`\`

符号尺寸的模型输入不会被静默替换成 \`1\`：要么显式传入覆盖，要么如实返回 \`invalid_input_spec\`：

\`\`\`powershell
python eval/seg-bench/bench_seg.py --model path/to/model.onnx --input-shape image=1,3,1024,1024
\`\`\`

若权重不存在或未安装 \`onnxruntime\`，脚本不会报错伪造数据，而会如实写出 \`status: "missing_weights"\` 或 \`"missing_runtime"\`，并将指标标记为 \`待实测\`。

### 测量口径（schemaVersion 2）

- 只计时 \`session.run\` 调用；\`warmup\` 与输入构造不计入 \`latenciesMs\`。
- \`p50Ms\` 为原始样本中位数；\`p95Ms\` 为排序后 \`round((n - 1) * 0.95)\` 下标的样本（nearest-rank，不插值）。
- \`peakRssMb\` = 整个进程生命周期峰值工作集（Windows \`GetProcessMemoryInfo.PeakWorkingSetSize\` / Linux \`VmHWM\`）；不可测时 \`rssMeasurement: "unavailable"\` 且 \`peakRssMb: null\`，不再用轮询快照冒充 peak。
- \`inputFill: "zeros"\`：输入为零填充，这是延迟基线口径而非代表性像素工作负载；\`inputSpec\` 记录每个输入的实际 shape/dtype 及其来源（\`model\` 或 \`override\`）。
- 结果同时记录 \`modelSha256\`、\`generatedAt\`、Python/numpy/onnxruntime 版本、CPU 平台与逻辑核数、原始 \`latenciesMs\`，便于复现。
- 输入 dtype 由 \`inp.type\` 明确映射（float16/float32/float64/整数/uint/bool）；未知类型直接 \`invalid_input_spec\`，不再一律猜成 \`int64\`。

## 测试

\`\`\`powershell
python -m unittest discover -s eval/seg-bench -p 'test_*.py' -v
\`\`\`

测试仅依赖 Python 标准库；CI 的 runtime job 在 \`eval/**\` 变更时执行该命令。无 ONNX 权重不阻塞测试（缺失权重路径有独立断言）。
