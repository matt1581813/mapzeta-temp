# Nanite CPU LOD：视锥共享与需求处理版本

后续独立[修改前后短测](naniteCpuLodStage3Performance.md)已经完成：移动提交吞吐+14.63%、CPU wall均值−17.17%，两机位PNG完全一致；两版静止各有一次≥50ms，长尾门槛未通过。以下保留本页CPU阶段的原范围和证据，不将其与后续原生预算混为一次执行。

2026-11-16。用户同意先聚焦 Nanite。按两个独立因素依次修改和验证，**两项 CPU 正确性验证完成**，不将本轮结果称为 GPU/性能原生验收。未启动浏览器、未追加长测或 TAA 验收、未替换正式 Worker / dist。

## 改了什么

仅三个产品文件：

| 文件 | 职责与修改 |
| --- | --- |
| `src/render/features/virtualGeometry/NativeModelCollection.ts` | 每次同步准备时用原权威 Camera 计算一次未抖动视锥，供原生组件和玻璃共用 |
| `src/render/features/virtualGeometry/NativeGeometrySet.ts` | 把同次视锥传给 LOD；按 `demandRevision` 而非“发生过扫描”决定是否执行原需求整理 |
| `src/render/features/virtualGeometry/NativeLodState.ts` | 可借用视锥，独立消费者继续自行计算；在现有请求页枚举中识别需求变化，发布需求处理版本 |

没有新增公共上下文类、相机快照、数组、字符串 key、pass、GPU owner、定时器、RPC、等待或提交者。仍由 Scene Worker 执行原生 rAF / OffscreenCanvas / submit；CPU Float64 MVP、high/low、Reverse-Z / greater-equal、LOD 阈值、迟滞和 cut 接受/取消保持原样。

### 因素一：同相机视锥计算 174→1

原来移动帧由 173 个 NativeLodState 各算一次视锥，集合处理玻璃时再算一次。Cesium 虽复用 CullingVolume/plane 容器，但每次仍重新计算六个平面。

现在集合计算一次，同步传入 Set / LOD 后用于玻璃判断；没有跨帧保存可变平面。独立 Set / LOD 未提供借用视锥时仍执行原计算，静止 LOD 仍按原版本复用选择结果。静止集合原本为玻璃计算的 1 次没有额外减少。可选参数用于区分集合和独立消费者，不是重复校验外部数据。

### 因素二：扫描不再等同于需求变化

原来任一相机变化会使 Set 在 LOD 扫描后执行 `_updateDemand()`，即使请求页列表没有改变。它会复制预取掩码、展开静态依赖、检查取消并扫描 BANK 发起请求。

现在 `demandRevision` 在以下情形推进：

- 首次选择，以及原生页就绪状态发生转换。
- 缺失页列表的有效 ID 或数量改变。

在原先枚举 `_needs`、写入 `requestedPages` 的同一循环比较有效 ID 和数量，不增加一遍数组扫描。每帧仍执行必要的 LOD 可见性/误差/迟滞选择；不通过降低更新频率节省成本。

**驻留变化即使列表相同也推进版本**，因为它可能解除后续请求的依赖，或影响预取的重新请求。这沿用原就绪状态计数。Set 只在原需求处理完成后记录已消费版本。显式 `preloadPages()`、`retryFailedPages()` 和容量通知继续直接执行原路径，未改资源操作身份、取消、迟到结果、安装交接或提交锁。

## 验证与实测工作量

每个因素都有独立修改前源码/SHA、补丁、配置、日志和输出。第二因素以已完成的视锥共享实现为基线，没有把两个因素的工作量变化混作同一实验。

### 精确选择对照

两边均编译真实生产 NativeLodState，采用原中国尊 03 段 173 个组件、原目录及真实 Camera；没有复制 LOD 算法或使用替代栅格器。比较完整 selected / spans / requestedPages 容器，以及原 revision、请求数、簇/三角形数、spanCount 和 selectionPasses。每因素共 **262095 次配对选择精确相同**。

| 驻留/转换样本 | 配对选择 | 因素一视锥调用，原→新 | 因素二需求整理触发条件，原→新 |
| --- | ---: | ---: | ---: |
| 原 487 页驻留，721 视角 | 124733 | 125454→721 | 124733→173 |
| 全 2944 页就绪，721 视角 | 124733 | 125454→721 | 124733→173 |
| 透视/正交、视口、页就绪和质量转换，73 视角 | 12629 | 12702→73 | 12629→407 |

视锥次数包括集合原有玻璃分支的一次计算。需求列原值为真实选择发生的次数，新值为生产 LOD 的需求版本推进次数；实际 Set 不再扫描 BANK 的行为另由下述生产集合测试验证。它们是调用/状态工作量，不是 CPU 毫秒或 FPS 收益。487 页样本没有动态完成新安装，不能推广为所有流式加载都只整理一次。

### 真实生产集合与生命周期

- 新视锥断言在旧实现先失败（集合 2 次而非 1 次），修改后通过；复用视锥时 LOD 不再独立计算。相机移动后仍更新平面。
- 需求测试中，真实集合移动 8 帧且已有需求不变：原来的 16 次 BANK 页就绪查询降为 0，LOD 仍增加 8 次扫描，cut 不变。
- 新增真实 Set / BANK / Pool 链路：保留未完成请求、不重复发起；视锥外取消；取消后迟到页不安装；显式离屏预取；错误不随帧自动重试；显式重试；容量不足暂存；释放容量后无需相机移动即可安装；不用的离屏预取释放交接锁后可逐出。仅外部 Resource RPC 和原生 GPU 边界使用现有夹具。
- 原有失败提交、槽位、跨 BANK 引用、安装取消、所有权退休及资源回收测试保留并通过。

### 检查结果

- 因素一：370 相关 CPU 测试通过，精确对照通过，四 strict、三入口隔离构建通过（549 源输入）。
- 因素二最终：373 相关 CPU 测试通过，精确对照通过，四 strict、三入口隔离构建通过（550 源输入），六个受影响 TS 文件格式等价检查及 lint 通过。
- 最终图：main 导入 render/resource 均 0；Scene 导入 main/resource 均 0；Resource 导入 main/render 均 0。三个输出写入独立 `.tmp/.build/`，未改正式 dist。549/550 为各自构建时整个工程的实际输入数，不把同期其他功能的输入变化归给本补丁。
- 没有全仓回归、补丁后原生 GPU、正常同步/解除同步 FPS 或长尾测试。之前第二阶段 638 次/秒不是本补丁后结果，不能据工作量比例推算帧率。

保留失败：两次红测试；第二因素首次补丁测试暴露测试夹具省略 orientation 导致相机方向重置，以及测试先关闭 Backend 再销毁借用者的清理顺序错误。修正测试输入和清理顺序后原断言通过，未放宽阈值。第一因素曾有一处新增测试 for 缺少花括号的 lint 失败，修正后通过；不属于产品算法缺陷。

## 文件与命令

任务目录：

- `.ai/subagents_tasks/2026-11-16/naniteSharedCullingStage3/`
- `.ai/subagents_tasks/2026-11-16/naniteDemandProcessingStage3/`

证据目录分别为 `artifacts/migration/naniteSharedCullingStage3/`、`artifacts/migration/naniteDemandProcessingStage3/`，保留 `selectionComparison.json`、`changes.patch`、`sources.json` 和隔离构建 metadata。源码快照与 SHA 在各目录，不覆盖前阶段和失败记录。第一因素 checkpoint 中的测试源码保留了随后仅补花括号前的文本；最终测试及第二因素基线另有保存。新增 BANK 生命周期测试的修改前文本是反向移除本次追加测试/导入重建的，已在 `additionalTestBaseline.json` 明确标记，未冒称为修改前快照。

已运行的最终 CPU、类型与构建：

```powershell
node --max-old-space-size=2000 --max-semi-space-size=16 tools/nanite/interop/runNativeResidencyUnit.mjs .ai/subagents_tasks/2026-11-16/naniteDemandProcessingStage3/unitConfig.json
node --max-old-space-size=2000 --max-semi-space-size=16 tools/typecheck.mjs .ai/subagents_tasks/2026-11-16/naniteDemandProcessingStage3/projectConfig.json
node --max-old-space-size=2000 --max-semi-space-size=16 tools/build.mjs .ai/subagents_tasks/2026-11-16/naniteDemandProcessingStage3/projectConfig.json
```

精确差分分别用各任务的 `verifySharedCulling.mjs selectionConfig.json`、`verifyDemandProcessing.mjs selectionConfig.json`，Node 1000/8MiB；测试子进程亦 1000/8MiB，并发2。测试/构建日志都在相应任务目录。差分输出排他创建，不覆盖旧结果。

回滚按后因素→前因素顺序，仅在当前 SHA 与对应快照匹配后恢复三个明确产品文件；不要覆盖其他线程的新修改。`sources.json` 记录每份来源、SHA 和基线，`changes.patch` 可审阅，不自动执行回滚或删除任何文件。

## 尚未完成

补丁后的有界原生性能对照、GPU 簇选择/间接绘制、GPU meshopt、普通 Viewer 接入以及完整九段验收仍未完成。本轮没有减少 `_scan` 的层级/簇工作、掩码清空或全长比较；这些仍是后续定位方向，不把扫描后 cut 未变认定为扫描都无用。下一次性能对照应单独冻结范围，保留像素、请求/安装、CPU/GPU、长尾和最终资源证据，不复用已经消费的第二阶段预算。
