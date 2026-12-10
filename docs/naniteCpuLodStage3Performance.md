# Nanite LOD 短测：移动改善，静止长尾未通过

2026-11-16，用户同意进行一组修改前后短测。**两版执行、像素、恢复和资源回收通过；候选移动吞吐提高 14.63%、CPU 帧 wall 均值下降 17.17%，但静止仍有一次 60.8ms 间隔，未通过静止长尾绝对线。**仅一次短配对，不能称稳定收益或停顿已修复。没有追加测试，正式 Worker/dist 未替换。

## 条件与源码

- 中国尊 03 段 173 个原生组件、24 个普通玻璃组件、487 页驻留；HDR/AA Off。
- 主屏和 drawingBuffer 2560×1440、DPR1；实际 Scene Worker NVIDIA/Lovelace，Chrome 157.0.8103.52。
- 保留真实双 Worker、OffscreenCanvas、原生 Worker rAF、原 queue.submit 和 compositor 呈现。独立 Chrome 开启原解除同步参数，**FPS 为真实提交吞吐，不是显示器扫描帧率**。
- 基线→候选，各一个浏览器，120 秒看门狗；静止与移动各预热10秒、测20秒。GPU timestamp 为窗口外原64帧探针。未启用 CPU profile、trace 或强制 GC。
- 基线北京时间20:56:38.102～20:57:51.136；候选20:58:24.634～20:59:40.429。
- 独立冻结858份源码及3份基线覆盖；两版各348份实际编译源，400项共同输入 SHA 一致。唯一三个共同源码差异是 NativeLodState、NativeGeometrySet、NativeModelCollection；Resource Worker JS/map 文件完全相同，浏览器二进制 SHA 相同。
- 基线仅恢复[本轮两项 LOD 修改](naniteCpuLodStage3.md)之前的三个文件，其余使用同一当前快照，保留同期其他工作。候选三个文件在结束后仍与冻结 SHA 一致。

## 性能对比

每个静止/移动测量窗口均约20秒，不外推为10分钟频率。

| 指标 | 基线静止 | 候选静止 | 基线移动 | 候选移动 |
| --- | ---: | ---: | ---: | ---: |
| 真实提交/秒 | 1320.05 | 1297.08 | 497.74 | 570.56 |
| CPU帧wall均值 ms | 0.1506 | 0.1688 | 1.7634 | 1.4606 |
| CPU帧wall p95/p99 ms | 0.30/0.40 | 0.30/0.40 | 2.70/3.50 | 2.20/2.70 |
| 帧间隔p95/p99 ms | 1.00/1.20 | 1.10/1.40 | 3.10/3.90 | 2.60/3.50 |
| 最大间隔 ms | 68.90 | 60.80 | 35.60 | 26.30 |
| ≥25ms次数 | 2 | 1 | 1 | 3 |
| ≥50ms次数 | 1 | 1 | 0 | 0 |
| 实际接受帧 | 26402 | 25943 | 9956 | 11413 |
| 窗口外GPU pass均值 ms，64帧 | 0.200704 | 0.198656 | 0.239616 | 0.241664 |
| uniform打包/帧 | 0 | 0 | 198 | 198 |
| uniform上传/帧 | 0 | 0 | 2 | 2 |
| uniform上传字节/帧 | 0 | 0 | 50336 | 50336 |

移动吞吐 **+14.63%**，CPU均值 **−17.17%（约0.303ms/帧）**。两项优化一起参与本次原生配对，不能分摊各自贡献；此前独立 CPU 机制对照仍保留。

静止吞吐 **−1.74%**，CPU均值增加约0.0182ms。候选移动≥25ms次数反而从1增到3，即使最大值下降也不能称所有长尾均改善。两版静止各有一次≥50ms，**均未通过本轮静止无≥50ms的绝对线**。原runner的`passed`只表示其原有执行和生命周期断言通过，不覆盖额外的长尾门槛。

ready为6704.2/7285.9ms，两版均满足<25秒；静止/移动吞吐均满足≥235次/秒，移动最大均<60ms。没有trace，不能把这些间隔归因于GC、原生注销、呈现背压、抢占或任一线程等待。`longIntervals.json`保留全部7个≥25ms事件及相邻行；当前帧CPU wall不是前面整个间隔的归因。

本轮基线497.74次/秒不同于上轮638.17次/秒，不能跨不同时段叠加百分比。本次只有一组顺序配对，系统负载不完全一致，收益幅度尚未证明可重复。

## GPU、显存与主机负载

| 指标 | 基线静止 | 候选静止 | 基线移动 | 候选移动 |
| --- | ---: | ---: | ---: | ---: |
| 整卡GPU均值/最大 % | 86.21/95 | 84.62/96 | 36.77/52 | 39.00/47 |
| 整卡显存均值/最大 MiB | 2316.00/2316 | 2308.31/2340 | 2313.46/2388 | 2307.62/2308 |
| 整机CPU均值/最大 % | 48.00/60 | 77.33/90 | 51.33/57 | 46.67/90 |
| GPU样本/CPU样本 | 14/3 | 13/3 | 13/3 | 13/3 |

整卡/整机统计包含其他进程，不等于此场景独占开销。候选静止CPU负载明显不同，不能单独归因于本补丁。解除同步静止提供约1300次新提交/秒，与普通240Hz运行的GPU占用不可直接比较。

移动 GPU pass 定点时间约0.240→0.242ms；这不是窗口内同时测得的总 GPU 帧耗时，不能直接从CPU/frame间隔中相减，也不能由整卡利用率差反推GPU工作量。没有增加shader/pass、几何、LOD质量或显存容量；两版GPU buffer记录均201403608B，几何Manager容量均199307304B。

## 正确性与生命周期

- 正面/侧面在性能窗口之后采用同一有效逻辑cut和玻璃顺序，再经正常Set提交结算；两张PNG文件字节及SHA完全一致。不是所有运动机位的逐帧像素证明。
- 每个接受帧均一个encoder/render pass/submit；稳定窗口没有新请求、几何buffer、compute、页安装或queue completion。移动各28个新bundle，静止均0。
- 移动LOD扫描约189.349/189.258次/帧，cut版本累计均28次、变化组件均21个。此次减少公共视锥和重复需求整理，没有降低正常LOD扫描频率。
- 无非预期WebGPU、Resource、页面、主机监控或窗口错误，正常恢复正面、侧视和销毁完成。
- 最终buffers/textures/registry/pending、buffer/staging字节、Manager backing/收费/退休和Resource元数据均0，转移buffer全部detached。
- 新冻结三入口构建通过，550份源输入，未覆盖dist。373项相关CPU、两因素各262095次精确选择差分和strict/lint为此前刚完成且三个候选源码SHA匹配的验证；本轮没有重复全仓CPU或TAA门禁。

## 证据与命令

任务：`.ai/subagents_tasks/2026-11-16/naniteCpuLodStage3Performance/`。
证据：`artifacts/migration/naniteCpuLodStage3Performance/`。

每版`results.json`含原始行与主机采样；`comparison.json`、`pixelComparison.json`、`longIntervals.json`、`currentSourceIdentity.json`为本次审计输出，源码/输入/普通构建清单与PNG完整保留。

```powershell
node --max-old-space-size=2000 --max-semi-space-size=16 .ai/subagents_tasks/2026-11-16/naniteCpuLodStage3Performance/runFrozenBuild.mjs .ai/subagents_tasks/2026-11-16/naniteCpuLodStage3Performance/projectConfig.json
node --max-old-space-size=2000 --max-semi-space-size=16 .ai/subagents_tasks/2026-11-16/naniteCpuLodStage3Performance/runPerformance.mjs .ai/subagents_tasks/2026-11-16/naniteCpuLodStage3Performance/baselineConfig.json prepare
node --max-old-space-size=2000 --max-semi-space-size=16 .ai/subagents_tasks/2026-11-16/naniteCpuLodStage3Performance/runPerformance.mjs .ai/subagents_tasks/2026-11-16/naniteCpuLodStage3Performance/baselineConfig.json run
```

候选使用同一入口和`candidateConfig.json`，同样先prepare再run；两个run均已完成，claim已消费，不可自动重跑。主Node2000/16MiB、Chrome isolate1000/8MiB、私有内存上限8GiB、证据128MiB/版；入口GPU<60%和RAM≥4GiB门槛通过。没有重试或扩大样本。

离线审计用任务目录`analyzeSavedModelRuns.mjs analysisConfig.json`（Node1000/8MiB），不启动浏览器，输出排他创建。回滚参见[两个因素的来源、补丁和SHA](naniteCpuLodStage3.md)，恢复前先核实当前修改；本轮只新增测试工具/证据/文档，不再修改产品代码。

## 结论与剩余事项

保留两项有精确正确性与工作量依据的优化；本次实测支持移动CPU工作减少，但静止长尾未过，不能把这一组测试或正式发布标记为性能全通过。预算已终止，停止追加样本。后续仍需单独决定长尾定位范围，以及GPU簇选择、GPU meshopt、普通Viewer与九段场景的分阶段工作。
