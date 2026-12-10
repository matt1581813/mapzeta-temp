# GPU LOD 批处理短性能对照

2026-11-17。用户授权的单组短测已结束；四个测量窗、两段 GPU 计时、场景恢复和资源关闭均通过。**批处理减少选择/编码开销和 GPU 选择工作，但本组整帧 CPU wall 未改善，尚不能作为整体加速验收。未替换正式 Worker。**

后续独立的 [5μs时钟与分段ABBA诊断](naniteGpuLodCpuAttribution.md) 未复现本组CPU上升，已定位共同CPU阶段；本组原始不利结果仍完整保留，不能用新组覆盖或直接比较两组绝对均值。

## 条件与边界

- Chrome 157.0.8103.79，实际 Scene Worker `nvidia/lovelace`，主屏 2560×1440、240 Hz，canvas backing 同分辨率；真实 OffscreenCanvas、Worker rAF、原 FrameScheduler、queue.submit/compositor。
- 与上一组正确性通过版本相同的 8 个组件、相同矩阵/质量/轨迹，GPU 选择之外的几何和实际模型渲染共享；HDR Off / AA Off。
- 产品/测试执行源码与已通过的 SHA 核对后构建，本组保存 351 源输入及 25 输出/资产的身份，结束再次核对全部 376 项。
- 顺序：独立静止 1200 帧、批静止 1200 帧、独立移动 2400 帧、批移动 2400 帧；每窗预热 120 帧。各 GPU 计时另测相同轨迹 64 帧，不混入 CPU 测量。
- 一个浏览器组、240 秒看门狗；入口整卡 GPU <60%、RAM ≥4 GiB，进程家族私有 ≤8 GiB、证据 ≤128 MiB。没有扩场景、追加长测或强制 GC。

## 实际逐帧结果

FPS 为实际被接受的 Worker 新帧提交率，以 N−1 个开始到开始间隔计算；不代表显示器实际扫出的独立画面数量。

| 指标 | 独立静止 | 批处理静止 | 独立移动 | 批处理移动 |
| --- | ---: | ---: | ---: | ---: |
| 实际提交 FPS | 240.01 | 240.00 | 239.90 | 240.00 |
| 间隔 p95 / ms | 4.3 | 4.3 | 4.3 | 4.3 |
| 间隔 p99 / ms | 4.3 | 4.4 | 4.4 | 4.4 |
| 最大间隔 / ms | 4.5 | 5.2 | 11.7 | 7.7 |
| ≥25 / ≥50 ms 次数 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| 整帧 CPU wall 均值 / ms | 0.13475 | 0.12342 | 0.20121 | 0.21683 |
| 整帧 CPU wall p95 / ms | 0.3 | 0.2 | 0.3 | 0.4 |
| 整帧 CPU wall p99 / ms | 0.3 | 0.3 | 0.4 | 0.5 |
| 整帧 CPU wall 最大 / ms | 0.5 | 0.5 | 0.7 | 2.3 |
| 选择准备+编码 CPU wall 均值 / ms | 0.00292 | 0.00242 | 0.04367 | 0.02921 |
| compute pass / 帧 | 0 | 0 | 8 | 1 |
| 选择 workgroup / 帧 | 0 | 0 | 8 | 8 |
| writeBuffer 次数 / 帧 | 0 | 0 | 10 | 4 |
| writeBuffer 字节 / 帧 | 0 | 0 | 3488 | 2436 |

移动选择准备+编码均值减少 **33.1%**，compute pass 减少 **87.5%**，上传次数减少 **60%**，上传字节减少 **30.16%**。两条路径都执行了 19,200 个组件 workgroup，未通过少选择组件或降低质量换取差异。

移动整帧 CPU wall 均值却增加 **7.77%（0.01563 ms）**，p95/p99 也更高，保留该不利结果。静止均值降低 8.41%。每 240 帧分块趋势已保存：移动独立路径从前段约 0.23 ms 降至后段约 0.17 ms，批路径由前段约 0.18 ms 升至后段约 0.29 ms。单次顺序测量不能区分时间漂移、运行环境与路径成本，不能据此声称已确认某个产品函数回退或归因 GC。

CPU wall 包括轨迹更新和真实 FramePipeline/render/submit 调用；选择字段只包含 driver.prepareFrame + encode。不是线程 CPU 时间或 CPU 利用率，也没有独立的 queue.submit wall 记录。CPU 单帧数值大多以 0.1 ms 阶梯出现，微小阶段均值是窗口估计，不能视为逐帧精密计时。

## 独立 GPU 时间戳窗口

按每帧全部 compute 求和比较，避免将独立路径 8 个 pass 的单 pass 均值与批路径 1 个 pass 均值比较。

| 64 帧窗口均值 / ms | 独立 GPU | 批处理 GPU |
| --- | ---: | ---: |
| 选择 compute 总和 / 帧 | 0.233472 | 0.039936 |
| render 总和 / 帧 | 0.027648 | 0.027648 |
| pass 内时间总和 / 帧 | 0.261120 | 0.067584 |

观察到较低的 GPU 选择计时，render 相同。但所有原生 pass 时间都落在 **65.536 μs** 网格上，部分为零；零不是无成本，不能把表格的小数位或约 82.9% 的样本差值当成精密、可重复收益。

窗口内时间戳解析/复制命令位于 pass 之间，数量随 pass 数变化；`instrumentedFrameSpanMs` 的差异包含这些诊断命令，不能当作普通产品整帧 GPU 加速。每窗口只在结束后复制/映射一次，实际 64 帧、无丢帧/丢 pass；未逐帧等待 GPU completion。

## 整卡及内存粗采样

主机 5 秒采样共 6 次，按完成时间粗略对齐；GPU 查询与进程内存查询异步，非精确帧对齐。

| 指标 | 独立静止 | 批处理静止 | 独立移动 | 批处理移动 |
| --- | ---: | ---: | ---: | ---: |
| 样本数 | 1 | 1 | 2 | 2 |
| 整卡 GPU / % | 35 | 38 | 29–33 | 26–29 |
| 整卡显存 / MiB | 2794 | 2788 | 2766–2809 | 2786–2813 |
| 任务进程家族私有内存 / MiB | 684.7 | 690.5 | 671.3–676.4 | 698.2–706.5 |

全过程这些整卡样本为 26–38%，显存 2766–2813 MiB。它们包括桌面及其他程序，不是本进程独占 GPU/显存；每窗 1–2 个样本不足以精确判断占用收益。两套选择器为同设备对照同时保留，不能据此比较两种实现单独部署时的显存。

## 正确性、生命周期与交付

- 每个 CPU 窗口实际 render/submit 均等于所测帧数；无新增 buffer、render bundle 或 completion 调用，CPU LOD 扫描为 0。静止 writeBuffer 和选择 dispatch 均为 0，保持真实新帧。
- 结束后恢复近处视角，GPU mask、缺失请求和全部间接绘制参数再次精确匹配 CPU oracle。逐帧移动像素未在本组比较；上一组同源码的 10 场景、30 PNG 精确验收继续单独保留。
- 非预期 WebGPU/页面错误为 0；buffer/texture/Registry/请求、Manager backing/计费/退休、Resource 元数据和页全部关闭到 0。
- Manager 最高计费 2,910,804 B，是本夹具的 Manager 预算记录，不是整个场景显存。
- 没有 Source 产品改动、正式 Worker 替换、Git 初始化或提交。新增加的是独立测试配置、运行器、分析和证据。

证据：`artifacts/migration/naniteGpuLodBatch/performance/` 的 `results.json`（原始逐帧及 GPU 查询）、`summary.json`、`longIntervals.json`、`prepared.json`、源码快照及 `last-labelled.png`。任务、日志和唯一预算记录位于 `.ai/subagents_tasks/2026-11-17/naniteGpuLodBatchPerformance/`。

```powershell
$env:NODE_OPTIONS='--max-old-space-size=2000 --max-semi-space-size=16'
node .ai/subagents_tasks/2026-11-17/naniteGpuLodBatchPerformance/analyzePerformance.mjs .ai/subagents_tasks/2026-11-17/naniteGpuLodBatchPerformance/nativeConfig.json
```

本组终止，不自动增加样本。当前应保留局部开销收益和整帧 CPU 不利结果；正式默认接入前，下一项是针对选择准备/编码以外的 FramePipeline、绘制准备和提交耗时做归因，区分本次时间漂移与路径成本，不凭一次顺序短测直接固化加速结论。
