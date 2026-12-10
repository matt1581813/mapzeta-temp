# 并发影像发布：容量恢复后的错误重试判定

2026-10-31。本项只验收一个已确定性复现的发布错误：共享数组已经腾出容量，另一个等待中的发布任务仍因自己这次没有释放新槽位而把旧容量错误上报为图层失败。产品仅修改 `src/render/features/imagery/ImageryLayerCollection.ts`；之前 RGBA8 兼容存储、LOD、限帧、画质和 1 GiB 预算保持原值。

## 单层 LOD 结论仍然独立

用户要求先用一个图层隔离 LOD，已有两次有限复核完成，见[单层证据](imagerySingleLayerCurrent.md)：50 m 固定视角 2.405 秒就绪，实际成功影像请求到 18 级，地形独立绘制到 21 级；相同 60 秒移动前缀 239.447 FPS，最大间隔 13.2 ms，≥25/50 ms 均为 0。该两轮不等同于当前补丁后的重新执行，不能把单层通过外推成多层容量通过。

## 兼容存储候选长测：失败全部保留

原始命令：

```text
node tools/runRandomMotionPerformance.mjs tools/imageryCompatibleStoragePerformanceConfig.json
```

实际 PID 3004 / 执行会话 20470 已结束，exit 1，不再轮询或自动重启。冻结计划为 20 个独立 Esri 源、最高影像 18 级、2560×1440@240 Hz、standard 大气、UE HDR/TAA、SSE2、原种子 20261024、1 GiB 数组预算；真实 OffscreenCanvas、Worker rAF、queue.submit 和呈现路径保留。入口整卡 GPU 7%。运行使用兼容存储功能检查点的 556 个产品/计算包文件，**不包含本项后续重试修正**。

初始化 62.089 秒，既未满足 25 秒参照，也超过原 60 秒初始化截止。180 秒仅是保留失败的看门狗，不能视作放宽验收。

以下为成功 `queue.submit()` 入口时间统计，不是 rAF 参数或扫描完成时间：

| 指标 | 充分就绪静止 60 秒 | 失败前移动 361.895 秒 |
| --- | ---: | ---: |
| 实际新帧数 | 12754 | 84546 |
| FPS | 212.561 | 233.624 |
| p95 / p99 间隔 | 7.8 / 8.9 ms | 5.1 / 7.8 ms |
| 最大间隔 | 28.4 ms | 87.2 ms |
| ≥25 / ≥50 ms | 1 / 0 | 18 / 5 |
| 帧 CPU wall 均值 / 最大 | 3.392 / 13.1 ms | 1.997 / 12.5 ms |
| submit 调用 wall 均值 / 最大 | 0.016 / 0.7 ms | 见原始汇总 |

静止期整卡 GPU 均值 69.610%、最大 82%，59 个样本中 39 个达到或超过 60%；显存均值 6237.95 MiB、最大 6295 MiB。被测浏览器各进程合计 CPU 为 160.984% 单核等价，32 逻辑核整机归一约 5.031%。Scene 已用 JS 堆约 25.06→29.68 MiB；固定数字探针内存另计。稳定帧每帧 texture/bindGroup/buffer 创建为 0，presentation view 为 1，render/compute pass 为 4/1，command encoder/buffer 为 1/1，35 次 writeBuffer；显式 destroy 不等于 Dawn wire 注销。

移动失败没有返回完整的主机 CPU/GPU/堆阶段边界，不伪造移动专属数值。整轮 500 个主机样本 GPU 均值 69.524%、最大 100%，显存均值 6114.94 MiB、最大 6380 MiB，含初始化、静止、失败移动、trace 导出和其他应用。高负载样本全部保留，不能凭这些数值把高负载归因于其他应用。

静止 Scene minor/major 为 239/6 次，V8 暂停并集 147.896 ms，含清扫的裁剪并集 186.266 ms。失败移动前缀 minor/major 为 756/113 次，约 2.401 次/秒，V8 暂停并集 1846.400 ms，含清扫并集 3067.753 ms。87.2 ms 间隔与同线程 GC/清扫重叠 75.239 ms；另一个 50.8 ms 间隔重叠为 0。只能说明各自重叠，不能统一归因为 GC，也不能由此识别回收对象类型。

与旧版相同 207.192 秒计划前缀相比，本次为 231.506 FPS、≥25/50 ms 8/1，旧版为 225.071 FPS、23/6。但网络、负载及异步发布时序不同，**不把一次前缀差异当作因果性能提升**。本次仍因容量错误失败，未正常完成恢复/Viewer 销毁，不能宣称最终 GPU/请求计数为 0。171 个网络失败记录均为 `ERR_ABORTED`；此轮首发错误为容量而非网络。页面/console 错误集合为空，图层最终失败 20 个。

## 首发证据与源码调用链

原始结果：`artifacts/migration/imageryCategoryPressure/candidateLong/runs/2026-10-31T09-24-52-573Z/`。含完整 trace、原始数字样本、首次失败账本及构建源文件身份；trace 无数据丢失。

记录在集合第一次 `_fail()` 之前，**已经经过失败候选清理和压力恢复，不是最初 reservation 失败瞬间**：

- 16 个兼容物理页，共 3072 槽，驻留 2447、空闲 625；所有页为同一兼容 category。
- 实际 active/preparing 驻留 2447，非活动缓存/无引用驻留均为 0。
- 实际 sampled 1071、raw 备用独占 989、preparing raw 340、pending derived 100；这些角色除 raw 备用独占外可能重叠，不能直接求和。
- 41 个已发布记录全选 linear，另有 10 个未发布记录；没有准备中的 raw profile。源纹理逻辑字节约 937.33 MiB，独立于约 1 GiB 已分配数组页，不等于整卡显存。
- 已执行 20 次压力恢复。最后两次处于同一帧 113227：第一次 3072→2447，实际释放 625 槽；约 2.4 ms 后第二次 2447→2447，没有新释放槽位。之后首次上报容量错误。

对应源码链：

```text
ImagerySurfaceDraw._prepareColorVariant()
  → 真实线性数组准入失败
  → 清理失败 variant / surface，异步拒绝传播
ImageryLayerCollection._publish() catch
  → 释放本任务候选
  → _releaseCachedResidencies()
  → 旧条件：本次释放量 === 0，直接再次抛出先前错误
  → _fail(layer)，图层永久失败
```

共享池的容量可以在异步拒绝传播期间被另一个发布任务或失败候选清理释放。“自己没有再释放新槽位”不是“当前池没有可用槽位”。同次首发记录与该源码分支吻合；确定性组件红测进一步证明这个可达错误机制，不能把所有未来容量失败都归于它。

## 最小修改与功能验证

`_publish()` 仍只对 `ImageryArrayCapacityError` 回收并**最多重试一次**，只是取消“回收增量必须大于 0 才能重试”的错误前提，交由下一次真实准入判断当前容量。保留旧可见 draw，直到完整替换就绪；保留真实源/native 错误、取消/设备生命周期和最终超容量错误。

没有新增逐帧逻辑、参数检查、容器、RPC、计时器、GPU 等待、资源池或资源保留。

在原 `ImagerySurfaceDraw.test.ts` 中新增两项，使用实际 Collection/ResourceClient/SurfaceDraw/Pool。仅原生 GPU 端口和外部线性源完成边界使用现有夹具：

1. 四个实际槽位中保留一个 active 图像的 raw/linear、一个待回收来源及两个发布任务共享的 raw。同时放行两个派生源后，两个真实准备先失败，第一次恢复腾出空间，第二次恢复新增释放为 0。补丁前真实图层失败一次；补丁后两份完整命令均发布，旧 active 身份不变、预算仍 256 字节、最终源 lease 为 0。
2. 两个槽位均被真实 active 消费者保留，新目标确实无法放入。回收为 0，仍只执行两次 staging/一次 recovery，错误一次，原命令及 128 字节预算不变，没有无界等待队列。

验证：

- 新并发用例补丁前红测失败，保留 `concurrentRecovery/red.log`；补丁后该文件 29/29 通过。
- 全部 CPU 测试 **1617/1617**；四套 strict 通过。
- 普通三个入口构建通过，457 个产品源输入；Scene23 / Resource9 / core `0.1.0-mapzeta.3` 未变。
- **12 组相关浏览器检查全部新执行通过**：imageryLayers、imageryLayerBudget、imageryLod、imageryLodDemand、imageryPersistentCache、imageryCacheGpu、imageryOcclusion、imageryDiscardReady、surfaceColorProfiles、ordinaryCesiumHdr、ordinaryUnrealHdr、temporalEnvironment。实际像素/资源恢复由各门禁原断言验证；没有重新声称 104 组全局通过。

本项验收的是有界重试正确性。**修正后的原 20 层 600 秒尚未执行**，361.895 秒失败样本不得改写为成功；稀有 GC/非 GC 长尾、静止持续 CPU、高负载下帧率、原生 Cesium 同环境加载、移动实机 60 FPS、module5/14 模块总审计仍未完成。129 层保持停止。

## 证据、命令和回滚

- 兼容存储长测计划/启动/完成记录、summary、失败 GC/长尾摘要：`artifacts/migration/imageryCategoryPressure/candidateLong/`。
- 本项原件及 SHA、红绿测试、unit/strict/build、12 组门禁与当前检查点：`artifacts/migration/imageryCategoryPressure/concurrentRecovery/`。
- 离线汇总复用了项目实际-submit 和区间并集函数；当时汇总先核对 556 个来源文件，随后才实施本项产品修改。历史结果始终绑定旧检查点，不指代本项候选。

```text
node --test .tmp/.build/unitConcurrentRecovery/ImagerySurfaceDraw.test.js
node tools/runUnitTests.mjs tools/projectConfig.json
node tools/typecheck.mjs tools/projectConfig.json
node tools/build.mjs tools/projectConfig.json
node tools/runMigrationRegression.mjs artifacts/migration/imageryCategoryPressure/concurrentRecovery/regressionPlan.json
```

局部 Node 测试 JS 由实际 TS 入口及 `.wgsl` text loader 经 esbuild 编译；不包含业务算法副本。详见保留的测试源码和日志。

回滚仅撤回 Collection 中本项重试条件及对应注释，原件与 SHA 见 `concurrentRecovery/baseline.json`。核对后续编辑后再恢复，重建三入口；测试/记录按需要独立撤回并遵守同盘安全回收规则。不要回退之前的兼容存储、LOD、缓存退休或呈现纹理修正。无旧工程或 Git 修改。
