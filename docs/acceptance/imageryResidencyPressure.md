# 20 层初始化的源就绪/数组驻留修正

**后续容量恢复已完成本项功能验收（2026-10-31）：** 已按真实首发账本实现三文件压力退休/回收/一次重试，补真实源缓存释放计数；1595CPU、strict4和11相关native门禁通过，原20层60秒前缀完整并恢复、20层仍可见、最终资源0。见[压力恢复](imageryPressureRecovery.md)。本项不是加载时间/GC长尾或完整首版验收；下文“待修复”描述其原始失败时点。

**后续移动结果（2026-10-31）：初始化修正不等于移动容量已修复。** 原600秒尝试移动27.8194秒时失败；相同60秒前缀在首发失败前捕获3071驻留，其中1317被活动/准备引用、1544仅由非活动缓存引用、210无批次保留。原色类别无空槽。按用户要求另测单层同一路径：5.099秒初始化，完整60秒与恢复通过、真实submit239.231FPS、最大27.4ms、≥25/50ms为1/0、GPU均值46.847%，正常资源归零；产品未改。见[单层复核与剩余问题](lodSingleMotion.md)。压力下的非活动影像缓存退休仍待修复；下文保留此前初始化阶段的原始结论。

2026-10-31。单图层 LOD 修正后的首版综合测试暴露本缺口。最终只保留一个产品文件中的提前占位修正；20层真实收敛和104组当前功能回归全部通过。初始化约70秒仍未达到原加载参照，不能报告十分钟性能通过。

## 真实失败

- 固定当前已验收源码后，以主屏 2560×1440、20 个独立 Esri URL、maximumLevel18、standard 大气、地球受光、内部 UE HDR/TAA、10000 km 椭球高度初始化。
- 原十分钟运行在测量窗口前失败：图层20报 `Imagery texture-array batch cannot be resolved within two pages or page budget.`；Scene 中3813纹理、1410 buffer、74未完成资源请求。原生 GC-only trace 完整导出，`dataLossOccurred=false`，但没有进入静止/移动窗口。
- 证据：`artifacts/migration/performance/lod18Current/runs/2026-10-31T03-57-29-552Z/`，进程退出1，未重跑此失败轮次。
- 新增独立功能诊断，先一个图层再20层。单层绘制35个地形瓦片、最高3级并收敛；187个驻留层中包含原颜色99个、线性颜色88个，35个发布状态均选择线性颜色。20层的首个60秒诊断未收敛，保留实际所有权和正常销毁归零：`artifacts/migration/imageryBudget/browser/2026-10-31T04-05-42-210Z/`。

不同颜色的 mip/reprojection 语义不能用同一个错误纹理冒充。当前保留原同步恢复语义，未移除所需兼容颜色批次。

## 最终保留的产品修改

`ImageryTextureLoader.ts`：源纹理上传/mipmap完成时只注册真实源；删除此处提前分配数组层的 `resolveBatch`。真正绘制消费者仍按原路径分配、复制并等待 native queue 接受后发布。

原接口中的图片 `ready` 已不代表数组 copy 完成，原代码此处只 reserve 而未调用 ensureResident；所以删除 reserve 不放宽真实绘制完成条件。无需求的原颜色/投影输入和缓存图片不再提前占据页容量；真实素材/当前命令继续保留，SourceError/取消/字节新鲜度检查未改变。

不增加帧循环参数检查、RPC、补帧、GPU-idle等待或新的pass，1GiB数组上限和原取消/退休身份检查不变。

## 未保留的容量回收试验

曾在 Pool/SurfaceDraw/LayerCollection 三文件增加明确容量错误、无保留批次引用层的回收及一次重试。新增两项CPU原生边界测试通过；完整候选的180秒有界诊断在69.138秒收敛，但实际回收调用0次，不能把收敛归因给这组机制。

按冻结消融计划，验证源码SHA后撤回这三处候选，仅保留Loader修改；对应两项新增试验规格完整保存到 `pressureCandidate/ImageryTextureArrayPool.test.ts`，不是删除原有核心断言。没有以“未调用”推断该机制在所有负载下无用，仅表明当前产品修复没有足够依据需要它。

最终简化版本在相同20源/18级/UE-TAA/主屏场景、相同180秒诊断截止下，69.722秒真实收敛，20层visible、pending0、35个绘制地形瓦片、最高3级，页面/WebGPU错误0；正常销毁texture/buffer/registry/请求全部0。该独立功能确认不构成加载时间等价或长尾性能统计结论。

## 当前验证状态

- 先加源就绪/驻留分离回归，旧实现1586通过/1失败；删除提前占位后1587通过。
- 未引用层回收试验曾1589/1589通过，随后按上述证据撤回；**当前最终源码1587/1587、四环境strict、普通三入口构建通过（456输入）**，不把未保留试验计入当前通过数。
- 第一处修改的真实单层通过；20层60秒仍未收敛，留存 `browser/2026-10-31T04-14-57-934Z/`，不能称完整修复。
- 完整容量候选的真实单层通过；20层60秒结束仍有275个影像任务，页面/WebGPU错误0，尚未触发回收。留存 `browser/2026-10-31T04-29-08-871Z/`，同样未通过收敛验收。
- 容量候选延长诊断：`convergence/2026-10-31T04-32-49-458Z/`。最终简化版本：`convergence/2026-10-31T04-39-12-168Z/`。HTTP平均约658ms、等待响应约221ms、纯下载约1.6ms为前一轮成功HTTP的请求级描述，另有7条取消记录未计入成功请求分位数。浏览器排队和网络等待占主要部分，不能把69秒全归为GPU上传或限帧。
- 180秒只用于有界故障诊断；原60秒初始化失败和加载25秒参照未改。当前两个约69秒样本均未达到原加载参照。
- 最终产品全部104组现有功能门禁于04:41:34Z—04:50:46Z新执行通过：`artifacts/migration/imageryBudget/regressionPlan.json`及 `regression/progress.json`，104次退出均0、没有复用旧源码结果或失败重跑。包含真实图层/缓存/双HDR/TAA以及最新大气端点/质量候选门禁。
- 最终简化版本成功HTTP1749条、取消2条；HTTP跨度69.214秒，就绪观察69.722秒；成功请求平均706.84ms，其中发出请求前约471.73ms、等待响应约233.79ms、纯下载约1.32ms。见 `retainedNetworkSummary.json`。发出请求前包含浏览器调度/连接相关等待，尚无实际HTTP协议和等待对象证据，不能擅自归为某个Chromium连接限制。

尚未完成：加载请求/排队分析及原加载参照、完整性能/GC/呈现和14模块总审计。当前收敛及功能回归不能推断600秒长测、235FPS或GC频率。

## 来源与回滚

- 原源码：`artifacts/migration/imageryBudget/loaderBefore.ts`、`ImageryTextureArrayPoolBefore.ts`、`ImagerySurfaceDrawBefore.ts`、`ImageryLayerCollectionBefore.ts`。
- 最终独立Loader修正：`artifacts/migration/imageryBudget/candidate/sourceSnapshot.json`，只有一个产品文件变化；其余455个产品/core输入与前一已验收版本一致。
- 未保留容量候选：`artifacts/migration/imageryBudget/pressureCandidate/sourceSnapshot.json`及`sourceDiff.json`；实验计划/验证恢复分别为 `ablationPlan.json`、`restoration.json`。
- 诊断/Node/strict/构建记录均在 `artifacts/migration/imageryBudget/`。不覆盖旧失败或历史构建；最终回滚只恢复Loader对应那处编辑，再按普通流程一起构建三个入口，保留后续无关修改。

未修改旧工程、初始化Git、提交/推送或创建代理；129层测试保持停止，迁移目标继续。
