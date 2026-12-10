# GPU 准备即时唤醒：吞吐线索成立，候选已隔离

2026-11-02。承接 `legacyPerformanceCodeAudit.md` 第二项。产品最终恢复已验收的 492 输入基线；没有替换普通 dist、正式 Worker 或 SDK/core 包。整体 M14.5 仍未通过。

## 实施范围

候选只修改 `PublicationQueue.ts` 的默认原生调度：零延迟任务经同 Scene Worker MessageChannel 续跑，正延迟仍为原 timer。保留所有原 FIFO、预算、帧 lead/deadline、防饥饿、取消与关闭合同；没有修改 ResourceClient、Runtime、限帧器、LOD、画质或 Worker 所有权。

取消后已投递的 port 消息不能撤回，因此使用单个待处理令牌识别旧消息。Node 的 ref/unref 能力只在构造时识别，待处理任务保持进程存活、空闲队列允许退出。它们是实际异步所有权状态，不是逐帧参数重检。

## 测试先行与功能结果

| 阶段 | 实际结果 |
| --- | --- |
| 原实现 + 新测试 | 68 项：64 通过、4 失败；真实 ScenePreparation 的 12 项准备使用 12 次 timer |
| 候选针对性 | 68 全通过 |
| 候选完整 CPU | 1768 全通过 |
| 候选四环境 strict / 三入口隔离构建 | 通过；460 构建源 |
| 原生 publicationQueue / loadBudget / resourceClient / imageryLayers | 四组各一次，全部通过；包含真实 20 层添加/合成/移除断言 |
| 恢复后完整 CPU / 四环境 strict | 1763 全通过 |

新测试覆盖真实默认 channel 链、正延迟 timer、帧 active/pending、旧取消消息、新回调隔离、两端关闭、Node 空闲退出和待处理任务完成；原注入时钟测试继续覆盖 FIFO/截止/预算/错误/防饥饿，实际 ResourceClient GPU preparation 路径没有子 Worker RPC。原生四组的 1292 个来源/输出/结果引用另作内容寻址归档。

组件夹具最初因 GPUQueue.submit 的 TS overload 要求 undefined 而非 void，类型检查失败；修正测试钩子签名后四环境通过。失败日志保留，未发生原生重跑。

## 四独立 Scene 的有限组件

主屏及 drawingBuffer 均为 2560×1440@240Hz，顺序基线/候选/候选/基线，分别执行 **100 个真实 schedulePreparation 操作，不是 100 影像层**。每项向同一原生 GPU buffer 写入独立四字节槽；每个 Scene 预热 8 帧、继续提交 240 个实际新帧。原生产 Runtime/Scene/Camera/FramePipeline/FrameScheduler/ResourceClient 都执行；两构建仅 PublicationQueue 一项编译输入不同。

| Scene | 100 项完成 wall | 完成跨越的新帧 | FPS | 间隔 p95 / p99 / 最大 | ≥25 / ≥50 ms | CPU 帧 wall 均值 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 基线 0 | 70.900 ms | 17 | 239.96 | 4.4 / 4.7 / 5.9 ms | 0 / 0 | 0.1304 ms |
| 候选 1 | 12.100 ms | 3 | 240.01 | 4.3 / 4.8 / 5.7 ms | 0 / 0 | 0.1000 ms |
| 候选 2 | 9.000 ms | 2 | 240.01 | 4.4 / 4.5 / 5.6 ms | 0 / 0 | 0.1108 ms |
| 基线 3 | 70.700 ms | 17 | 240.03 | 4.3 / 4.4 / 4.4 ms | 0 / 0 | 0.1025 ms |

相对基线运行中位数 70.8 ms，候选完成时间少 82.91%/87.29%，满足预先的 20% 且 20 ms 时间门槛。这不是完整加载期或稳定 GPU 吞吐的提升，也不是 GC 归因；本轮只有四个独立 Scene，不能将 960 帧当成 960 次独立重复。

四次实际写入/读回 1…100 全部相符，FIFO 0…99，准备请求主/子 Worker RPC 为 0，防饥饿额外授予为 0。每测量帧保持 1 pass、1 encoder、1 submit、1 canvas borrow，completion wait 为 0。唯一诊断 copy/map/submit 在 240 帧窗口结束后执行。错误为 0，正常销毁最终 GPU/request 账本为 0，每次两个 Worker 都关闭。

整卡仅 7 个一秒样本，GPU 均值 29.86%、范围 5–97%；显存均值 2537.29 MiB、范围 2460–2662。保留 97% 不利峰值；该采样包含初始化、测量、截图、释放，不能把峰值或全卡占用归给引擎，也不足以据此建立 GPU 成本的等价结论。

## 保留的失败和最终决定

组件进程以失败退出：原全幅 PNG 字节相等断言未通过。离线解码发现候选与基线仅 114 个像素不同，边界为 `(230,23)–(292,33)`，对应 main DOM 标签中的 `baseline/candidate` 字样。同变体两次 PNG 完全相同，其他所有已观测像素相同。

这是截图将叠加 DOM 标签一起采入的夹具问题证据，**不是已证实的场景画质回归**。但标签下面未被遮挡的完整原生 canvas 数据没有采集；不能事后屏蔽区域、放宽断言或把原失败改写为通过。预算终止，不重跑、不改名重试。时间、GPU buffer 和帧/生命周期记录仍是实际已取得的独立观测。

按冻结计划将候选及测试/工具按原逻辑路径同盘归档到 `artifacts/migration/imageryPreparationWakeup/candidateSource/`；恢复原队列和测试，未永久删除。恢复后的正式来源身份、输出、包及归档校验见 `finalIntegrity.json`。这次不采用候选，不宣称准备队列产品修复或综合性能验收完成。

## 证据与后续

- 冻结计划：`artifacts/migration/imageryPreparationWakeup/plan.md`。
- 原始结果：`artifacts/migration/imageryPreparationWakeup/component/2026-11-02T04-00-58-985Z/results.json`。
- 原始完整计时/PNG/编译来源：上述运行目录；离线核对：`artifacts/migration/imageryPreparationWakeup/offlineReview.json`，912 个编译来源/输出引用已核验。
- 原生功能与终止预算：`artifacts/migration/imageryPreparationWakeup/budget.json`，四组实际结果路径均保留。
- 候选来源：`artifacts/migration/imageryPreparationWakeup/candidateArchiveManifest.json`；原始产品/测试：同目录 `beforePatch/`。
- 实际命令：`node tools/runUnitTests.mjs tools/imageryPreparationWakeupConfig.json`、`node tools/typecheck.mjs tools/imageryPreparationWakeupConfig.json`、`node tools/build.mjs tools/imageryPreparationWakeupConfig.json`、四个原 feature runner、`node tools/runPublicationWakeupComparison.mjs tools/publicationWakeupComparisonConfig.json`。候选配置/脚本已隔离归档；复现需先在独立工作区恢复其逻辑路径，不直接运行归档脚本或重开已终止预算。

代码对比的结论仍是四处差异。即时唤醒的准备吞吐线索已量化，**没有解释 100 层就绪后 GPU 99% / 166FPS**。下一因素应根据生产计数分别检查 mesh UV/T 所有权和未变材质批次；CPU mapping/scan 的可恢复分段独立处理。保留 Scene Worker 权威和资源直连，不增加每帧检查或同步。
