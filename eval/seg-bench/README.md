# eval/seg-bench — Segmentation CPU Benchmark Harness (Refs #374)

Benchmark harness for measuring local ONNX segmentation models on **`LAPTOP-4K2AE18B`** (`i5-13500H` + `Iris Xe` CPU-only, `15.53 GB` RAM, `2560×1600 @ 125%` DPI).

> **重要声明**：本仓库不提交模型权重，也不编造跑分。在本地放置真实 ONNX 权重并执行 `bench_seg.py` 前，所有模型指标均为 **待实测**。

## 目标模型与默认路由状态

| Tier | Model | Precision | Input | Default | Latency p50/p95 | Peak RSS |
|---|---|---|---|---|---|---|
| T2c | `MobileSAM` image-encoder | fp32 / INT8 | ROI | 懒加载 / 停留 `≥250ms` 预取 | 待实测 | 待实测 |
| T2c | `MobileSAM` mask-decoder | fp32 / INT8 | embedding + point | 点击实时 | 待实测 | 待实测 |
| T2d | `FastSAM-s` | fp32 / INT8 | `512` (photo/texture only) | **默认关闭** | 待实测 | 待实测 |
| Aux | `OmniParser` | fp32 / INT8 | ROI | 按需 | 待实测 | 待实测 |

## 工程约束

- **线程上限**：`intra_op_num_threads <= max(1, logical_cores - 2)`，低优先级。
- **取消限制**：`RunOptions::terminate()` **仅在算子间生效**，不保证瞬时中断单个大算子。
- **内存门禁**：启动 `FastSAM-s` 前检查系统可用内存 `> 1.2 GB`（对照本机基线余量约 `2.37 GB`）。
- **抗抖动缓存键**：`MobileSAM` 4 MB ROI embedding 仅在 **`>15%` ROI tile 哈希变更** 或 **中心 `1/2` 区域亮度均值偏移 `>8/255`** 时失效，忽略光标闪烁与悬停高亮。

## 运行方式

```powershell
python eval/seg-bench/bench_seg.py --model path/to/mobilesam_encoder.onnx --name MobileSAM-encoder --runs 10 --warmup 2 --out eval/seg-bench/results.json
```

若权重不存在或未安装 `onnxruntime`，脚本不会报错伪造数据，而会如实写出 `status: "missing_weights"` 或 `"missing_runtime"`，并将指标标记为 `待实测`。
