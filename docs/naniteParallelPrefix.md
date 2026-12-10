# GPU 并行前缀复验：整理成本下降，整体性能未通过

后续更新（2026-11-18）：[同场景 ABBA 对照](naniteSameScenePrefix.md)已通过相对性能条件，精确候选已采用到 Source，正式 Worker 未替换。下文保留本轮失败与恢复记录；“当前默认”“尚未实现”均指本文当时状态。

2026-11-17。接续 [共享 uniform 写入器](naniteSharedUniformWriter.md)。本轮测量和正确性检查完成，**整体性能门禁失败，默认 Shader 已恢复，候选继续隔离**。不能把它报告为整个渲染性能修复完成。

## 修改范围及验证边界

唯一候选产品差异是 `src/render/features/virtualGeometry/shaders/nativeGpuDrawCompact.wgsl` 的 `prefixRanges()`：

- 基线一个 GPU invocation 串行读取 701 个组件的 indexCount，并依次写 firstIndex。
- 候选使用一个 256-lane workgroup 分块扫描，最后不足 256 的块补零；每块的总和作为下一块 carry。保留完全相同的组件顺序和 u32 结果。
- 新增 1024B workgroup 临时数组。没有新增 GPUBuffer、pass、dispatch、CPU 读回、帧等待或生产分支；其他三个 entry point 字节不变。
- 所有 lane 走相同的屏障；最后一块的非活动 lane 也参与。块末屏障保护 carry 读取结束后才覆写 scratch。

复用之前已隔离的精确候选，SHA 为 `0d64277a94ac6a58ea284d5943e041002bb6c3ffc9079653787cfbbca86cdc1e`。这次以最新共享 MVP／writer 的 CPU 版本为控制，不覆盖旧试验结论。

保持真实 Scene Worker／Resource Worker、OffscreenCanvas、原生 rAF、WebGPU submit 与 compositor，保持四段、精度、LOD、玻璃、画质及原绘制顺序；没有修改限帧器或正式 dist。

## 真实四段：一组新基线／候选

实际 NVIDIA/Lovelace，主屏与 drawingBuffer 均为 2560×1440，普通同步呈现、240 应用目标。03/04/02/05 为 701 Nanite＋112 玻璃组件。每组先走完整 60 秒轨迹，再静止／移动各 5 秒预热＋12 秒采样。GPU 探针在 FPS 窗口外。各一个浏览器、240 秒上限，没有追加组。

### 移动窗口

| 指标 | 串行基线 | 并行候选 |
| --- | ---: | ---: |
| GPU 整理，64 帧均值 | **1.393664 ms** | **0.822272 ms** |
| GPU 选择 | 0.325632 ms | 0.332800 ms |
| GPU surface | 0.092160 ms | 0.095232 ms |
| FPS | **237.42** | **233.51** |
| p95 / p99 | 4.245 / 7.220 ms | 5.825 / 8.375 ms |
| 最大间隔 | 13.005 ms | 14.020 ms |
| ≥25 / ≥50 ms | 0 / 0 | 0 / 0 |
| 帧 CPU wall | **0.633138 ms** | **0.873189 ms** |
| 模型准备 | 0.140591 ms | 0.203236 ms |
| uniform 写入／使用登记 | 0.266415 ms | 0.380564 ms |
| bundle 区间 | 0.101680 ms | 0.136288 ms |
| queue.submit CPU | 0.011857 ms | 0.013898 ms |
| rAF / 提交 / 限帧拒绝 | 2850 / 2850 / 0 | 2804 / 2804 / 0 |
| 每帧上传调用／字节 | 2 / 416 | 2 / 416 |
| 测量期新增下载 | 0 | 0 |

GPU 整理下降 **41.00%**，再次支持串行组件前缀是一个具体 GPU 成本来源。旧试验约 40.64% 的局部 GPU 收益在当前 CPU 版本上同方向复现。

但本组移动 FPS 下降 **1.65%**、帧 CPU wall 上升 **37.91%**。预先冻结的门槛为整理至少下降 10%、移动 FPS 不降低超过 1%、移动 CPU 不升高超过 5%。后两项未通过，因此没有启用候选。

多个不执行该 Shader 的 JS 区间也同步变慢。两个原生组只改变了 WGSL 输入，不能把 CPU 区间的全部差异称为新增 JS 工作，也不能反过来断言是环境导致、与 Shader 完全无关。GPU／浏览器间接作用、系统调度、CPU 频率和 V8 状态尚未分离。测量期未记录 CPU 线程运行时间／频率，不能猜测具体原因。

### 静止窗口

| 指标 | 基线 | 候选 |
| --- | ---: | ---: |
| FPS | 238.00 | 236.25 |
| p95 / p99 | 4.260 / 6.565 ms | 4.730 / 7.705 ms |
| 最大间隔 | 19.795 ms | 12.135 ms |
| ≥25 / ≥50 ms | 0 / 0 | 0 / 0 |
| CPU wall | 0.580546 ms | 0.605810 ms |
| uniform 上传 | 0 | 0 |

静止时 compaction 没有反复运行，仍存在两个时段的性能差异。本次短窗口没有大于等于 25ms 的事件，不证明旧长尾已解决，也不归因 GC。

## 正确性、负载和资源

- 每组 front、side、moving-end、restored 四个边界，均核对 **701 组件 × 6 几何 BANK**。检查 firstIndex 等于原始 indexCount 顺序累加、instanceCount／baseVertex／firstInstance 正确、结果不超过真实索引容量。包含跨 256／512 边界与零 count。两组共 33648 条间接绘制记录，全部通过。
- 正面和侧面两张真实 2560×1440 RGBA，逐像素逐通道差异 **0**。
- 所有读回、额外诊断复制／提交及 mapAsync 只存在于测试构建，位于 FPS 窗口之外；没有写入正式引擎。
- 4318 个包、813 套 bindings、701 个 bundle ranges 不变，真实新帧持续提交。
- 移动整卡 GPU：基线三次 54/54/54%，候选两次 40/41%；SM 采样均为 2475MHz。它是整卡低频采样，不能当作场景独占值或排除尖峰。
- 移动整卡显存：基线 2746–2750MiB，候选 2744–2745MiB。整组峰值为 2750／3490MiB；所有初始化／不利样本保留，含其他程序，不能据此断言此 Shader 增加约 740MiB。
- 浏览器进程树 private 峰值为 2420424704B／2404700160B。候选移动时主机 free RAM 从约 30.66GB 到 28.60GB，基线约 32.76–32.90GB；这是可见时段差异，不能据此唯一归因 CPU 变慢。
- WebGPU 错误均为 0；销毁后 buffer、texture、registry、pending、Resource metadata 全部归零，转移后的 detached 检查均为 0。
- WGSL 检查 117 文件、105 项相关 CPU 测试、四个 strict 项目通过。候选和恢复后的三个隔离入口均通过／555 个源码依赖。Shader 的实际 module／pipeline 在两个原生组都已执行，CPU 替身不算 WGSL 数值验证。

## 已恢复的源码与证据

恢复前重新核验候选去重后的 3622 个身份全部匹配；共同输入只改变这一个 WGSL 文件。恢复后再次核验原始清单 3624 条记录，仅允许该 Shader 回到基线 SHA，其余仍与候选输入相同。先保存候选源码和 diff，再确认当前恰为已测候选 SHA 后恢复：

- 当前默认 Source：`67371f643cc714bc77b7418397f700b79b6851494bd9f0e45b339ec992ff0e39`。
- 隔离候选：`0d64277a94ac6a58ea284d5943e041002bb6c3ffc9079653787cfbbca86cdc1e`。
- 当前 Shader、Compactor 及前两轮三个 CPU 优化文件均与本轮基线快照匹配；**共享 MVP／共享 writer 优化继续保留**。
- 正式 Worker／dist 没有替换，没有提交或推送。恢复后只构建，没有再开浏览器。

数据：`artifacts/migration/naniteParallelPrefix/{baseline,candidate}/`；计划、配置、运行器、审计注入、日志、summary、像素比较、workspace.diff、baseline／candidate 快照、sourceDisposition 和 delivery 位于 `.ai/subagents_tasks/2026-11-17/naniteParallelPrefix/`。原始旧试验与本轮不利结果全部保留。

## 下一步的实验设计

不要再重复相隔数分钟、分别重建浏览器／Scene 的两个顺序组，然后直接比较均值。下一次应使用一个浏览器、一个 Scene、同一设备／资源／V8 函数，冷态准备两种 prefix pipeline；只在测量窗口边界切换 `_pipelines[2]`，按基线／候选／候选／基线观察移动窗口。

其余三个 compaction pipeline、uniform writer、资源、机位轨迹和提交路径共用；同一窗口同时保存 CPU 边界、GPU 时间及主机状态。切换前后都验证间接参数，最后先恢复原 pipeline 再销毁候选租约，避免双重释放。不得把该试验开关搬进产品帧循环。

这个方案尚未实现或运行。本轮两组预算均已终止，不自动追加第三组。原生等待／CPU 时段变慢、九段 240FPS、普通 Viewer HDR/TAA 集成与旧长尾原因均未闭合。
