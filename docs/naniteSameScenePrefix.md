# Nanite 同场景前缀对照：通过相对性能验收并采用源码

2026-11-18。接续 [分开浏览器的并行前缀复验](naniteParallelPrefix.md)。本轮在同一个 Scene、设备和资源集合中完成串行／并行／并行／串行对照。相对性能条件全部通过，精确候选已写入 Source；正式 dist／Worker 没有替换，没有提交或推送。

**四段移动仍未达到 235／240 FPS，九段目标未完成。旧候选 CPU 上升现象没有在本组重现，但其原因尚未唯一确定；本轮也不证明长尾已解决。**

## 修改原因和范围

`src/render/features/virtualGeometry/shaders/nativeGpuDrawCompact.wgsl` 的 `prefixRanges()` 原来由一个 invocation 顺序读取各组件 indexCount、累加后写入 firstIndex。四段共 701 个 Nanite 组件，该操作在每个几何 BANK 的整理中重复。

候选改成一个 256-lane workgroup 的分块前缀扫描：

- 新增 1024B workgroup scratch；所有 lane 参与相同屏障。
- 保持组件顺序、u32 结果和跨块 carry；最后不足 256 项的块补零。
- 另外三个 entry point 字节不变。没有新增产品 pass、dispatch、GPUBuffer、读回、RPC、等待或逐帧配置检查。
- 保留之前接受的 [共享 MVP](naniteSharedProjection.md) 和 [共享 uniform 写入器](naniteSharedUniformWriter.md)。

这里优化的是已测量的 GPU 热点，并非已证实的功能错误。下表 GPU 整理时间是整个 compaction pass 的测量值，不是 prefix 函数单独计时。

## 同场景实验

- 一个浏览器、一个 Scene Worker、一个 Scene／collection／GPUDevice，真实 03／04／02／05 四段，701 Nanite＋112 玻璃组件。
- 实际 Worker 适配器为 NVIDIA／Lovelace；主显示器和 drawingBuffer 均为 2560×1440，普通呈现、240 应用目标；HDR／AA 关闭。
- 冷态准备并实际预热两个 prefix 程序，完成 60 秒轨迹预载。随后按 A／B／B／A 执行四个移动窗口，各 5 秒预热＋12 秒采样。
- 测试夹具只在窗口边界替换原管线数组的 `_pipelines[2]`。另外三个 compute pipeline、输出缓冲、资源、JS 函数和呈现路径共用；没有切换整套 pipeline。
- 每个边界检查 Scene／collection／device、另外三个 pipeline 和输出缓冲的真实身份。GPU 64 帧探针、参数读回及截图均在 FPS 窗口之外；窗口内新增下载为 0，没有轮询 Worker。
- 只有一组新原生测试，240 秒上限，预算已终止；本轮没有追加浏览器或旧长测。

### 四个原始窗口

| 窗口 | 实际提交 FPS | CPU wall 均值 ms | GPU 整理均值 ms | p95 ms | p99 ms | 最大间隔 ms | ≥25／≥50ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A1 串行 | 220.5813 | 0.908672 | 1.384448 | 8.260 | 10.650 | **41.685** | 1／0 |
| B1 并行 | 227.7141 | 0.840874 | 0.795648 | 7.095 | 9.750 | 13.615 | 0／0 |
| B2 并行 | 228.8301 | 0.814150 | 0.944128 | 6.885 | 9.525 | 15.320 | 0／0 |
| A2 串行 | 222.2481 | 0.885144 | 1.434624 | 8.125 | 10.410 | 14.225 | 0／0 |

A1 的 41.685ms 事件完整保留，但没有对应 trace，不能归因 GC、析构、系统调度或呈现等待。

### 模式汇总与冻结条件

FPS、CPU 和 GPU 均值为两段等长窗口的等权均值；p95／p99 合并同模式的原始间隔样本计算，最大值和长尾计数也来自实际样本。

| 指标 | 串行基线 | 并行候选 | 变化 |
| --- | ---: | ---: | ---: |
| 实际提交 FPS | 221.414683 | 228.272113 | +3.10% |
| CPU wall | 0.896908ms | 0.827512ms | −7.74% |
| uniform CPU 区间 | 0.394678ms | 0.355194ms | −10.01% |
| 模型准备 CPU 区间 | 0.202178ms | 0.188838ms | −6.60% |
| GPU 整理 | 1.409536ms | 0.869888ms | **−38.29%** |
| GPU 选择 | 0.329728ms | 0.343552ms | 保留原值，不称为整体 GPU 加速比例 |
| p95／p99 | 8.245／10.555ms | 6.960／9.725ms | 仅本组短窗口 |
| 最大间隔 | 41.685ms | 15.320ms | 无长尾因果结论 |
| ≥25／≥50ms | 1／0 | 0／0 | 不代表十分钟发生率 |

| 冻结接受条件 | 实际候选／基线 | 结果 |
| --- | ---: | --- |
| GPU 整理 ≤90% | 61.7145% | 通过 |
| 移动 FPS ≥99% | 103.0971% | 通过 |
| CPU wall ≤105% | 92.2627% | 通过 |

以前分开浏览器测到约 38% 的候选 CPU 上升，在本组没有重现。只能确认当前对照满足条件；不能用这一次结果解释或抹去旧失败。CPU／GPU 时钟和系统负载仍可能影响结果，不能将所有 CPU 区间下降都称为 shader 直接减少了 JS 工作。

## 正确性、负载与生命周期

- 9 次审计 × 701 组件 × 6 BANK＝**37,854 条间接绘制记录**全部通过，覆盖跨 256／512 边界及零 count。
- 正面、侧面两张真实 RGBA 图逐像素逐通道差异均为 **0**。
- 每帧仍为 4318 个 packet、813 套 binding、701 个 bundle range；上传 2 次／416B。四窗口没有新增下载。
- A1／B1／B2／A2 的回调数分别为 2648／2735／2747／2668，实际提交数为 2648／2734／2747／2668。**B1 有 1 次 cadence 拒绝**，其他三个窗口为 0。未修改限帧逻辑。
- 移动窗口整卡 GPU 采样：A1 41／53%，B1 31／41／40%，B2 41／40／34%，A2 52／43%。每 5 秒主机采样，不能代表峰值、进程独占占用或每帧 GPU 耗时。
- 移动窗口整卡显存为 2746–2760MiB，整组含初始化峰值为 **3405MiB**；浏览器进程树 private 峰值为 **2,499,665,920B**。整卡显存包含其他程序，不是场景独占显存。
- 移动样本主机全核 CPU 利用率为 20–62%；GPU SM 频率包括 2280／2475／2025MHz。CPU 性能计数器不能证明被测 Worker 核心频率。
- 测试结束先恢复原 prefix pipeline，再释放候选 pipeline／module；候选引用数最终均为 0。
- WebGPU 错误为 0；最终 buffer、texture、registry、pending 及 Resource metadata 的 entries／pages／pending／reservedBytes 全部为 0。

## 源码采用与验证

本任务唯一产品差异为上述 WGSL 文件：

- 串行基线 SHA-256：`67371f643cc714bc77b7418397f700b79b6851494bd9f0e45b339ec992ff0e39`。
- 已采用候选 SHA-256：`0d64277a94ac6a58ea284d5943e041002bb6c3ffc9079653787cfbbca86cdc1e`。

测试前 `prepared.json` 的 3629 条身份记录全部匹配。采用后的交付核验只允许产品 WGSL 从基线变为候选 SHA，其余输入保持原身份；详见本任务 `sourceDisposition.json`。原 `summary.sourceVerification` 保留的是采用前的事实，未重写为采用后状态。

| 检查 | 结果与记录 |
| --- | --- |
| 相关产品 CPU 测试 | 105／105，`unit-product.log` |
| 夹具切换／编译失败清理 | 2／2，`fixtureUnit.log` |
| 产品 strict 类型检查 | 4 项目，`strict-product.log` |
| 生成 Worker＋夹具 strict | 通过，`strict-final.log` |
| 主 WGSL 保留字扫描 | 117 文件，通过；非原生编译替代品 |
| 本任务额外 WGSL 扫描 | 2 文件，通过，`candidateWgsl.log` |
| 采用后隔离构建 | 3 入口／555 源码依赖，`acceptedBuild.log` |
| 原生 GPU 验证 | 本组真实 module／pipeline、参数及像素通过；另外三个 entry point 未变 |
| CodeGraph | 已同步，`codegraphSync.log` |

首次准备阶段的 strict 检查曾失败，涉及夹具回调类型、`.ts` 导入配置和 frustum union 的 fov 访问。均在启动原生测试前修正，保留 `strict-initial-failed.log`。`artifacts/migration/naniteSameScenePrefix/run/` 只有准备构建，不是第二组原生测试。

### 命令记录

工作目录为 `C:/gitcode/web/mapzeta`。以下用于追溯，本轮预算已结束，不表示授权再次运行原生组；原 `checked` 配置和输出保持不变。

```powershell
$env:NODE_OPTIONS='--max-old-space-size=2000 --max-semi-space-size=16'
$task='.ai/subagents_tasks/2026-11-18/naniteSameScenePrefix'
node "$task/runFixtureTests.mjs"
node node_modules/typescript/bin/tsc -p "$task/tsconfig.json" --noEmit
node tools/shaders/checkWgsl.mjs "$task/wgslConfig.json"
node "$task/runWebUeComparison.mjs" "$task/checkedNative.json" prepare
node "$task/runWebUeComparison.mjs" "$task/checkedNative.json" run
node "$task/runProductTests.mjs"
node tools/typecheck.mjs tools/projectConfig.json
node tools/build.mjs "$task/acceptedBuildConfig.json"
codegraph sync
```

Node 子测试保留 1000MiB old-space／8MiB semi-space，CPU 测试并发 2；没有放宽旧内存限制。上述顺序为记录汇总，实际原生启动前已完成准备和 strict；采用后又做相关产品检查。

## 证据与回滚

- 计划、配置、夹具、日志、汇总、基线／候选快照、`workspace.diff`、`sourceDisposition.json` 和 `delivery.json`：`.ai/subagents_tasks/2026-11-18/naniteSameScenePrefix/`。
- 原生输入身份、原始窗口、主机遥测和四张 PNG：`artifacts/migration/naniteSameScenePrefix/checked/`。`results.json`／`partial.json` 和所有不利样本保留。
- 回滚源文件：`.ai/subagents_tasks/2026-11-18/naniteSameScenePrefix/baseline/src/render/features/virtualGeometry/shaders/nativeGpuDrawCompact.wgsl`。
- 仅当当前产品文件仍精确匹配本次候选 SHA 时，才用该基线文件恢复上述单一 WGSL。若 SHA 已变化，先核对后续修改，不覆盖。之后按受影响范围重新检查和构建。

## 尚未完成

四段 235／240 FPS、其他五段及完整九段性能、top／共享实例／MASK、普通 Viewer 的 Nanite HDR／TAA 集成、旧 CPU 退化和长尾的唯一归因均未闭合。没有运行新 UE 组或正式 Worker 替换验收。

当前移动 CPU 仍主要消耗在 uniform 区间约 0.355ms、模型准备约 0.189ms、bundle 处理约 0.128ms；GPU 整理仍约 0.870ms。下一步应围绕这些已测边界继续定位，保留当前基线，不把本次相对通过当成整场景目标完成。
