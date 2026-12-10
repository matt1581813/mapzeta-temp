# 当前20层完整性能：移动容量失败，未验收

2026-10-31。按冻结计划仅执行一次，保留失败后停止，没有自动重跑。本轮基于`uniformConsumerOwnership/checkpoint`源码，20独立Esri源/18级上限、2560×1440、UE/TAA/standard、SSE2及1GiB数组预算。真实Worker rAF/OffscreenCanvas/submit保留。

## 已完成与失败范围

完整初始化89658ms，确认20层可见、pending0，再完成60000ms完全就绪静止。原种子600000ms移动计划只执行到207191.8ms（约3分27秒），首个`ImageryArrayCapacityError`中止测量。恢复和正常viewer销毁验收没有完成，不能宣称最终GPU资源0。浏览器与实际测试进程已退出，退出码1；PID61644、工具会话11939均已终止，不再轮询/重启。

| 指标 | 完全就绪静止60秒 | 失败前移动207.19秒 |
| --- | ---: | ---: |
| 真实submit FPS | 194.554 | 225.071 |
| 间隔p95 / p99 | 7.9 / 9.1ms | 6.8 / 8.6ms |
| 最大间隔 | 46.7ms | 61.1ms |
| ≥25 / ≥50ms | 2 / 0 | 23 / 6 |
| 静止CPU frame wall均值 / p95 | 3.993 / 6.1ms | 失败前原始摘要保留 |
| 静止submit调用wall均值 / 最大 | 0.023 / 0.6ms | 原始摘要保留 |

静止整卡GPU均值65.42%、最大88%（59样本），包含其他进程。额外一个移动期主机功率/频率快照单独保存，不能用一次快照确认外部负载或功率限制。加载未达到25秒参照，静止/移动吞吐未达到235FPS参照；移动最大间隔也超过60ms，且存在功能失败，**本轮整体不通过**。

完整34.77MB GC-only trace无丢失。离线只分析已完成的初始化/静止窗口，没有把failed-samples改名为完整移动窗口；失败前移动仅由其真实submit原始数字列生成摘要。不从本轮推断所有长尾的GC对象类型或原生Present等待对象。

## 首发容量账本改变了下一步方向

这是调用真实layer failure处理器**之前**保存的账本，不使用全部图层失败后的空场景状态判断首因：

| 项目 | 首发值 |
| --- | ---: |
| 数组页 / 已分配预算 | 16 / 1073737728字节，接近1GiB |
| 实际驻留 / 总槽位 | 2399 / 3072 |
| 原色category | 1536槽，空闲0 |
| 线性category | 1536槽，空闲673 |
| 活动/准备批次驻留 | 2388 |
| 仅非活动缓存驻留 | 0 |
| 无批次保留驻留 | 11 |
| 活动tile / 非活动tile | 57 / 0 |
| material状态 / published | 77 / 48 |
| 原色batch / 派生batch | 234 / 175 |

此前非活动缓存退休实际执行了10次，已保存每次释放量与耗时；这次不是该路径从未触发。首发时已经没有非活动tile可释放，继续扫描它们不能解决这个边界。

源码核对确认：`ImagerySurfaceDraw.stage()`先准备并retain原色batch，`_prepareColorVariant()`另retain线性batch；线性发布后原色batch继续保留。所有48个published记录在线性路径，另外29个未发布记录的默认selectedColor计入原诊断rawSelected，因此不能将rawSelected29当成29个实际原色绘制。`ImageryTextureLoader`确实为两种颜色语义生成不同mip/重投影链，不能靠同纹理换view格式合并整条mip链。

当前直接故障边界是**原色category不能继续准入**，而不是总驻留槽全部用满。仍需区分：未使用原色备用batch保留了多少槽、每页是否存在可退休的全空页、线性空闲槽是否分散在仍被使用的页中。当前账本只保存category汇总，不能据此断言673空闲中必有整张空页，也不能把2388活动/准备驻留全当成实际采样必需资源。

下一步先对category/reader保留边界做确定性原实现测试，并补仅首发调用的每页与已发布reader角色事实，再选择最小产品修正；不直接增加预算、降低层数/画质、修改LOD/限帧器或猜测性统一raw/linear mip链。静止CPU持续开销的profile另外保留待办，先解决此功能失败。

## 原始证据与复现

- 配置：`tools/imageryTwentyLayerCurrentPerformanceConfig.json`。
- 命令：`node tools/runRandomMotionPerformance.mjs tools/imageryTwentyLayerCurrentPerformanceConfig.json`；本轮有限预算已用完，修复前不重跑挑结果。
- 原始目录：`artifacts/migration/imageryTwentyLayerCurrentPerformance/runs/2026-10-31T08-33-52-527Z/`。
- 汇总：同根`failureSummary.json`、`stationarySummary.json`、`launch.json`、`run.log`及`movingPowerSnapshot.json`。
- 失败图层状态、firstFailureBudget、10次pressureRecoveries、failed数字样本、完整原始trace与构建/源码闭包均保留。

本轮失败不推翻已经独立通过的单层LOD、warmup或uniform消费者功能，也不把这些局部通过作为20层总验收。整体迁移、14模块总审计、同环境原生Cesium加载比较及移动实机性能保持未完成。
