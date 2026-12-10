# 完整03段补充验收：帧率已取得，移动未通过

2026-11-16 对照条件纠正：[UE／Web 调用链复核](naniteInvocationComparison.md)发现留存的 UE 建图相机与 Web 输入不同，未证明运行时矩阵一致。下文 UE/Web 表格只保留各自历史数值，不构成同相机／同轨迹的性能对照；原始失败及测量记录均不改写。

后续[CPU诊断与最小修复](naniteFull03CpuProfile.md)已使用487页通过完全驻留/恢复/销毁功能门禁；profile下移动235.77FPS，随后叶簇投影补丁仅CPU验收、未GPU复测。本文继续保留下述184.67FPS及失败的原范围。

日期：2026-11-16。用户授权补跑一轮；本轮预算已终止，没有追加GPU测试。原始记录在`.ai/subagents_tasks/2026-11-15/nanite-full03-comparison/authorizedRecovery/`，实际源码/输入快照和原生结果在`artifacts/migration/naniteFull03Benchmark/authorizedRecovery/`。

## 结论

- 完整173个原生几何组件＋24个普通玻璃组件，2560×1440、NV/Lovelace、HDR/AA Off。
- 静止 **239.45 FPS**；移动 **184.67 FPS**。移动尚未达到240目标。
- 静止窗口通过完全驻留检查；移动窗口有一次真实补页，不能宣称是完全驻留纯移动结果。原生host保持FAILED，独立保存数据审计没有改写它。
- 128 MiB单次storage限制没有变成资源总容量限制：自动管理18个父buffer，实际页面驻留超过128 MiB。此次没有容量等待或WebGPU错误。
- 正常恢复、侧视和销毁未执行：当时host在移动窗口的提交数断言处退出。现已改进夹具，后续数值门禁失败会先保存失败、执行正常恢复/销毁，再返回失败；改进没有GPU复测。

## 条件、命令和身份

北京时间2026-11-16 08:30:05.377～08:31:14.304（UTC00:30:05.377～00:31:14.304）。物理主屏2560×1440/240Hz，canvas同尺寸、DPR1；实际RTX4080 Laptop对应Worker nvidia/lovelace。入口整卡GPU12%、空闲RAM约31.37GiB。

真实OffscreenCanvas、Worker rAF、Scene/FramePipeline/queue.submit/呈现；无应用限帧。每个窗口10秒预热＋20秒采样。全段同一原始meshopt/Range数据、矩阵、材质、双面与质量参数。原生运行中没有轮询被测Worker。GPU计时只在FPS窗口结束后进行。

```powershell
node --max-old-space-size=2000 --max-semi-space-size=16 tools/nanite/interop/runNativeFull03Benchmark.mjs tools/nanite/interop/webNativeFull03RecoveryConfig.json prepare
node --max-old-space-size=2000 --max-semi-space-size=16 tools/nanite/interop/runNativeFull03Benchmark.mjs tools/nanite/interop/webNativeFull03RecoveryConfig.json run
```

本轮没有修改产品TS/WGSL。原来182项相关测试、四个strict、三入口隔离构建是此前执行结果，本轮没有将其重复运行计为新测试。实际340个源码快照、402个输入文件经运行后独立SHA复核；帧序号逐条连续，实际接受帧数等于间隔样本数＋1。当前仅host runner相对本轮快照变化，属于独立目录选择和失败后继续正常生命周期的夹具修改。

## 性能样本

| 指标 | 静止 | 移动 |
| --- | ---: | ---: |
| FPS | 239.45 | 184.67 |
| 真实Scene接受帧／间隔样本 | 4790／4789 | 3695／3694 |
| 帧间隔p95／p99 | 4.30／4.40 ms | 9.30／11.40 ms |
| 最大帧间隔 | 25.00 ms | 16.60 ms |
| ≥25／≥50 ms | 1／0 | 0／0 |
| CPU帧wall均值／p95 | 0.722／1.10 ms | 4.132／8.50 ms |
| CPU帧wall p99／最大 | 1.40／2.30 ms | 10.20／12.50 ms |
| 整卡GPU均值／最大 | 39.6%／48% | 34.25%／44% |
| 整卡显存均值／最大 | 2020.4／2030 MiB | 2020／2023 MiB |
| 整卡功率均值 | 21.01 W | 21.19 W |
| 主机GPU有效样本 | 15 | 12 |
| 整机CPU采样均值／最大 | 50%／62% | 72.33%／100% |

整卡/整机数值含其他进程；采样器名义每秒一次，实际采样次数如表。整机CPU仅各3个低频样本，不能当成Scene线程CPU比例。CPU帧wall包含期间被抢占或等待的墙钟时间，尚无实际Worker CPU profile区分具体函数on-CPU与抢占；没有把25ms尾部归因GC。

窗口外各64帧GPU timestamp：静止正面render pass均值0.369ms，移动结束后**固定视角**均值0.543ms；每帧都是原encoder/pass/submit/呈现借用各1次，零丢弃，每组窗口外一次copy/map。后一项不是运动中的GPU耗时。Chrome时间戳有量化，不能用其倒数声称FPS。

## 原生门禁为何失败

| 窗口内增量 | 静止 | 移动 |
| --- | ---: | ---: |
| render pass | 4790 | 3695 |
| 原生encoder／submit | 4790／4790 | 3696／3696 |
| 新GPU buffer／compute pass／页安装 | 0／0／0 | 5／5／1 |
| 新Resource请求 | 0 | 1 |
| 新bundle | 0 | 28 |
| uniform writeBuffer | 0 | 727915（197次/接受帧） |
| LOD `_scan` | 0 | 平均189.92次/接受帧 |
| queue.onSubmittedWorkDone | 0 | 0 |

移动时下载并安装`mesh53/page14`，Range为`bytes=57652762-57730971`，传输78210B，展开驻留482604B；这是额外encoder/submit和临时上传/compute工作的同一来源。既有物理父buffer容量足够，未新增BANK，上传临时buffer在窗口结束前已退休，buffer声明字节与staging字节的端点增量均0。不是把额外提交解释成无害计数误差，也没有删去完全驻留断言。

两个窗口端点均无待处理请求、容量等待、Resource错误；原生未捕获WebGPU错误、主机错误、监控错误或内存限制触发。就绪耗时6020.2ms。原来的零位轴控制mesh154/page0已通过精确f32数值比较。

## 预热缺口已经离线复现

旧计划先把所有页标记为ready，再按最终选择的cluster/group收集页面。运行时是部分驻留，父part计数与group可用状态会改变遍历和预取请求；所选cut的union不等于请求集合的闭包。

生产`NativeLodState`对mesh53复现：原721个0.25°视角也会在83.5°请求page14；7201个0.025°视角于83.3°请求。这说明不能只把缺口归为旧角度采样不够密。

随后对全173个资源按真实部分驻留状态执行7201个视角，合并请求及传递依赖，再从新驻留状态重放：第一遍只增加mesh53/page14，第二遍零新增。487页共154324800B（147.18MiB），同一18buffer/190.07MiB物理池的生产成对分配器零失败。修正候选为任务目录`workingSetPlanDemandClosure.json`；没有覆盖原输入，也没有GPU复测，不宣称连续任意轨迹都已覆盖。

离线核对命令（均不启动浏览器）：

```powershell
node --max-old-space-size=2000 --max-semi-space-size=16 .ai/subagents_tasks/2026-11-15/nanite-full03-comparison/authorizedRecovery/summarizeSavedRun.mjs tools/nanite/interop/webNativeFull03RecoveryConfig.json
node --max-old-space-size=2000 --max-semi-space-size=16 .ai/subagents_tasks/2026-11-15/nanite-full03-comparison/authorizedRecovery/reproducePrewarmGap.mjs tools/nanite/interop/webNativeFull03RecoveryConfig.json
node --max-old-space-size=2000 --max-semi-space-size=16 .ai/subagents_tasks/2026-11-15/nanite-full03-comparison/authorizedRecovery/verifyPrewarmClosure.mjs tools/nanite/interop/webNativeFull03RecoveryConfig.json
```

## UE对照与下一步

| 模型管线 | 静止FPS | 移动FPS |
| --- | ---: | ---: |
| 历史UE5.9：不透明Nanite＋普通默认玻璃 | 311.06 | 308.60 |
| 本轮Web | 239.45 | 184.67（含一次补页） |

UE是历史未限帧offscreen吞吐，Web是浏览器240Hz真实呈现，不能把静止FPS差直接等同于渲染成本差。本轮移动明显低于240，CPU帧wall上涨、197次uniform写入/帧和189.92次LOD扫描/帧是具体检查入口；这些计数尚不能分别证明耗时贡献。整机CPU采样达到100%，也不能排除主机负载和抢占。

下一步应针对移动CPU路径获取真实Worker profile，区分LOD选择、模型uniform打包/上传、draw/bundle提交和抢占，再选择一项有证据的最小修改。此处没有假装已经通过性能验收，也没有为继续寻找性能问题自动追加GPU轮次。

## 保留、回滚及未完成

原第一次失败、此次失败、raw rows、host样本、loaded/static两张截图、输入与源码快照全部保留。静止截图已人工查看，模型可见；没有同视角像素oracle或任意交叉玻璃正确性验收。

本轮host修改前快照为任务目录`runnerBeforeRecovery.mjs`；修改清单/当前SHA/diff为`currentSources.json`、`changes.patch`、`rollback.json`。恢复前核对SHA；不得覆盖后续用户修改。新文件移除遵循同盘安全回收。

尚未完成：修正驻留清单的GPU验证、移动240 FPS、正常恢复/整段销毁归零、普通Viewer/HDR/TAA接入、动态BANK增减、packed/GPU-driven及完整九段。正式dist未替换，没有初始化Git，也没有新增代理。
