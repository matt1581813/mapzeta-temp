# 完整03段移动CPU：已定位热点并消除叶簇的多余投影

2026-11-16 对照条件补充：[UE／Web 调用链复核](naniteInvocationComparison.md)确认历史 UE 建图相机与 Web 输入不同，未取得一致运行时矩阵。本文的 Web profile 和计数保持有效，但不得与历史 UE FPS 当作同相机／同轨迹的性能差。meshopt 在 Resource CPU/WASM，当前完全驻留移动窗口没有新解码／安装。

2026-11-16。范围是173个原生几何组件＋24个普通玻璃组件的移动CPU成本，模型管线、HDR/AA Off。证据与源码快照分别在任务目录`.ai/subagents_tasks/2026-11-15/nanite-full03-comparison/cpuProfileRecovery/`和`artifacts/migration/naniteFull03Benchmark/cpuProfileRecovery/`。

## 已完成与未完成

- 已取得真实Scene Worker的静止/移动CPU profile，各覆盖10秒预热＋20秒测量及窗口外GPU定点探针。
- 487页请求闭包通过真实GPU完全驻留门禁，窗口内零新增请求/安装/compute/buffer/queue完成等待；恢复、侧视和正常销毁完成，最终账本归零。
- 已把热点映射回原始TS，确认LOD为最大可归因部分；修复一处不影响选择语义的多余投影计算。
- 补丁通过249466次真实组件/视角选择的精确对照、182项相关测试、四个strict及受影响TS格式等价/lint检查。
- **补丁后没有GPU/FPS复测**，不能把诊断FPS或投影调用下降当成补丁的FPS收益。正式dist未替换。
- 移动trace的8MiB环形区发生覆盖，`dataLossOccurred=true`，开始标记缺失；只能使用保留下来的同线程片段。没有完整解释此前184.67FPS、37.6ms间隔或历史原生长停顿。

## 两次工具启动均保留

本次CPU定位共启动浏览器2次：

1. `cpuProfile/`在CPU采样开始前FAILED。复用的DevtoolsConnection需要`--enable-automation`，runner漏传，Browser.getBrowserCommandLine拒绝返回。模型已加载，但没有profile；旧claim、日志、源码和结果保持失败。
2. `cpuProfileRecovery/`补齐参数，把连接自检提前到模型加载之前，完成唯一一组profile采集及正常生命周期。没有再追加候选或长测。

第二次运行UTC02:56:27.489～02:57:39.580，即北京时间10:56:27.489～10:57:39.580。入口整卡GPU6%、空闲RAM约27.22GiB；实际Scene Worker为nvidia/lovelace，物理主屏和canvas2560×1440/240Hz、DPR1。真实OffscreenCanvas、Worker rAF、原Scene/FramePipeline/queue.submit/呈现，无应用限帧。CPU采样1ms，移动trace为toplevel/devtools.timeline/user marks/V8与CppGC事件；未启用Debugger或强制GC。

## 优化前的诊断窗口

这些数值包含CPU profiler，移动还包含trace观察开销，不是无观察器的产品性能对照。

| 指标 | 静止 | 移动 |
| --- | ---: | ---: |
| FPS | 238.80 | 235.77 |
| p95／p99间隔 | 4.30／5.10 ms | 4.30／7.20 ms |
| 最大间隔 | 30.10 ms | 37.60 ms |
| ≥25／≥50 ms | 1／0 | 1／0 |
| CPU帧wall均值／p95／p99 | 0.790／1.30／1.50 ms | 2.580／3.40／4.50 ms |
| CPU帧wall最大 | 5.20 ms | 8.90 ms |
| 整卡GPU均值／最大 | 35.07%／42% | 36.46%／43% |
| 整卡显存均值 | 2029.73 MiB | 2030.69 MiB |
| 整机CPU低频样本 | 49%、82%、54% | 36%、74%、49% |

就绪6501.5ms，实际安装487页；管理器18个父buffer、199307304B容量，逻辑预算208666624B。静止4777个真实接受帧，移动4717个；间隔样本分别4776/4716，逐条接受序号连续。移动uniform上传929249次，仍为197次/接受帧；新bundle28个。两个窗口每接受帧只有一个原render pass/encoder/submit/呈现借用，零新增Resource请求、几何buffer、compute、安装或queue.onSubmittedWorkDone。

恢复/侧视分别观察到Scene serial16438/16512，待处理请求均0。正常销毁后buffers/textures/registry/pending和Manager收费均0；Resource元数据entries/pages/pending/reservedBytes均0，1022个转移buffer均已detached。无非预期WebGPU、Resource、主机或监控错误。

与上轮184.67FPS相比，输入增加一页，观察条件和整机CPU负载也不同；当时产品代码尚未修改。不能将改善归于本补丁、单次漏页、系统抢占或某一种观察器效果。

## CPU profile的事实

静止22156个样本；移动29665个，其中idle8643个，非idle21022个。下表是**移动非idle采样数比例**，按原始栈最近的实际子系统归属，互斥计数；不是精确线程CPU毫秒。

| 类别 | 样本 | 非idle比例 |
| --- | ---: | ---: |
| LOD选择，包括_scan、投影、可见性、掩码比较 | 6669 | 31.72% |
| uniform打包/页写入/上传 | 2548 | 12.12% |
| 请求与驻留更新 | 786 | 3.74% |
| draw/bundle | 643 | 3.06% |
| 相机/模型矩阵 | 537 | 2.55% |
| V8 GC | 456 | 2.17% |
| 其它编码/提交 | 226 | 1.08% |
| 其它可见栈 | 753 | 3.58% |
| 未归因的(program) | 8404 | 39.98% |

主要self样本为NativeLodState._scan3037、projectNativeEdgeScales1296、NativeLodState._visible1059、_equal985，另有prepared uniform矩阵writer830、_updateDemand586、原生writeBuffer473。V8会内联函数，self采样位置不等于源码某一行独占成本；8404个(program)不能自行解释为GPU服务、GC或抢占。静止即使没有uniform上传，仍有writeUniforms等准备工作，属于后续线索，本次未一并改动。

### 线程执行与等待的边界

丢失之前段落的trace中，结束标记确定了实际Scene线程pid41432/tid58168。保留1346个有thread-time字段的FireAnimationFrame任务，合计wall2962.903ms、thread CPU2922.349ms，差40.554ms（约1.37% wall）。因此这段保留片段的帧执行主要消耗CPU，不能把差值进一步区分为OS抢占或原生阻塞，也不能推广至完整窗口及上轮184FPS。

保留片段的同线程MinorGC295次、合计100.296ms、最大0.972ms；MajorGC2次、合计3.790ms、最大1.921ms。没有完整trace去给37.6ms尾部作同次归因，不宣称它是或不是GC引起。

## 实施的唯一产品补丁

文件：`src/render/features/virtualGeometry/NativeLodState.ts`，仅修改_scan的cluster循环。

原选择条件是在可见性通过后，先执行完整projectNativeEdgeScales，再判断`projectedErrorPass || streamingLeaf`。streaming-leaf为真时，其投影结果不会影响选择，却仍计算切线、平方根和投影区间。

现在保留相同可见性检查，若streaming-leaf为真就选中并进入下一个cluster；非叶簇执行原来的投影和阈值比较。父层级的投影、原生leaf状态修正、迟滞、请求、coverage、锁和提交全部不变。没有改质量、帧率、缓存策略、shader、物理buffer或坐标/深度约定，也没有新增分配或重复参数校验。

### 精确选择对照

两套模块均编译真实生产实现：控制组使用GPU诊断当时冻结的NativeLodState字节，候选使用修改后源码。只在两组相同的真实projectNativeEdgeScales入口添加计数，不替换数学算法、不使用假场景。

每种状态173个组件×721视角=124733次选择，两种合计249466次。全长selected掩码、有效spans/requestedPages、revision/spanCount/requestCount/clusterCount/triangleCount/selectionPasses逐项精确相等。

| 驻留状态 | 修改前投影调用 | 修改后 | 减少 |
| --- | ---: | ---: | ---: |
| 实测用487页 | 12330699 | 6657593 | 5673106，46.01% |
| 全2944页ready | 12176528 | 12028002 | 148526，1.22% |

收益随原生叶簇/驻留状态变化；不能将46.01%解释为LOD总耗时或FPS提高46.01%。控制组和候选的选择digest及源码SHA见任务目录leafSelectionComparison.json。

## 验证命令与证据

```powershell
node --max-old-space-size=2000 --max-semi-space-size=16 tools/nanite/interop/runNativeFull03Benchmark.mjs tools/nanite/interop/webNativeFull03CpuProfileRecoveryConfig.json prepare
node --max-old-space-size=2000 --max-semi-space-size=16 tools/nanite/interop/runNativeFull03Benchmark.mjs tools/nanite/interop/webNativeFull03CpuProfileRecoveryConfig.json run
node --max-old-space-size=2000 --max-semi-space-size=16 .ai/subagents_tasks/2026-11-15/nanite-full03-comparison/cpuProfileRecovery/analyzeCpuProfiles.mjs tools/nanite/interop/webNativeFull03CpuProfileRecoveryConfig.json
node --max-old-space-size=2000 --max-semi-space-size=16 .ai/subagents_tasks/2026-11-15/nanite-full03-comparison/cpuProfileRecovery/verifyLeafSelection.mjs tools/nanite/interop/webNativeFull03CpuProfileRecoveryConfig.json
node --max-old-space-size=2000 --max-semi-space-size=16 tools/nanite/interop/runNativeResidencyUnit.mjs tools/nanite/interop/nativeFull03UnitConfig.json
node --max-old-space-size=2000 --max-semi-space-size=16 tools/typecheck.mjs tools/projectConfig.json
```

182/182相关测试、四个strict通过；受影响TS的AST等价格式化/lint通过，CPU差分通过。未运行全仓回归、补丁后GPU/性能/长期测试，不宣称所有性能问题解决。

原生结果、342个源码快照、402个输入身份均独立SHA核对；trace和profile原件约60.12MB输出保留。原生诊断使用的是**修改前**产品，快照不会被候选覆盖。当前SHA/diff/回滚清单见本任务currentSources.json、changes.patch、rollback.json；NativeLodState修改前文件在baseline/NativeLodState.ts。回滚先核对当前SHA，不覆盖用户后续修改，新文件按同盘安全回收处理。
