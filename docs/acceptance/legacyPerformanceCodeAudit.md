# 旧优化 Cesium 与当前 MapZeta：性能机制源码复核

2026-11-02。响应用户“先对比代码，找出未迁入的优化”。本轮只读检查产品和旧工程，新增本报告及证据记录；覆盖索引候选暂不实施。没有启动浏览器、追加长测、修改限帧、替换正式 Worker 或改变画质。

## 版本与证据

- 旧版依据 `C:/gitcode/web/cesium_webgpu/cesium-1.142/.ai/.doc/2026-10-27-taa-deployment/candidate-K993vT/manifest.json`。本轮所检查的 21 个旧关键文件，当前文件及原 sourceStore 字节均与正式部署 SHA 相同；不是拿旧 Git HEAD 或未采用的试验当基线。
- 当前依据 `artifacts/migration/imageryRestoreDistribution/checkpoint/sourceSnapshot/manifest.json`，492 个产品/core 输入全部相同。未改动 `src/`、计算包、普通 dist 或已验收 SDK 包。
- 实际核验及离线材质尺寸计算：`artifacts/migration/legacyPerformanceCodeAudit/sourceIdentityAndMaterialSize.json`。
- 这是代码机制核验，不是新的性能或因果验收。下列“已确认”指实现差异已核实，不代表已经量化每项对 FPS、GPU 或 GC 的贡献。

## 一、确认遗漏或未等价保留的四项

### 1. 小批次 Shader / 材质容量分档没有迁入

**旧版：** `GlobeSurfaceWebGPUProgram.js:53` 的 `_textureArrayCapacity()` 将真实数组批次向上取到 2、4、8……256 的有限容量，`_acquire()` 用该容量选择 program。`createGlobeSurfaceUniformLayouts.js` 和 `GlobeSurfaceWGSL.js` 使用同一容量建立材质布局及数组声明。单图还有原 scalar 路径。

**当前：** `src/render/globe/imagery/ImagerySurfaceDraw.ts:36` 固定 `capacity=256`、`materialBytes=12320`；`_initialize()` 准备固定材质布局，`_addBatch():180` 每批都分配 12,320 字节。各影像 fragment WGSL 也固定三组 `array<vec4f,256>`。这不是恢复了旧容量分档。

已有真实输入采集 `imagerySourceIdentity/live/runs/2026-11-01T16-41-43-310Z/initialStage.json` 的瓦片 `3/12/1` 有 300 条关联、120 个原生批次，79 批为 2 项、22 批为 3 项、19 批为 4 项：

| 实际项数 | 批次数 | 旧规则容量 | 旧材质逻辑块字节 | 当前固定块字节 |
| --- | ---: | ---: | ---: | ---: |
| 2 | 79 | 2 | 128 | 12,320 |
| 3 | 22 | 4 | 224 | 12,320 |
| 4 | 19 | 4 | 224 | 12,320 |

按旧规则应用于这一份已保存直方图，材质逻辑块总量为 19,296 字节，当前为 1,478,400 字节，约 76.62 倍。**这仅是声明块尺寸计算**：旧 uniform page 的地址对齐、页空闲、其他块、管线及资源开销没有计入，不能说实际显存或 GPU 耗时相差 76 倍。当前 CPU 也只上传实际前缀；shader 仍按实际 count 循环，不能说每批实际执行了 256 次采样。

判断：这是直接关联当前大量 2–4 项小批次的明确漏迁。优先做容量分档的单因素验证；是否降低 GPU 时间仍待真实原生对照。不得同时改变数组页放置、分批顺序、shader 颜色算法或图层参与量。

### 2. GPU 准备队列的即时续跑机制没有迁入实际调用链

**旧版：** `SceneRenderContext.js:234` 创建 `SceneWebGPULoadStagingQueue`；`:1014/:1030` 将真实 draw preparation unit/batch 交给它。`SceneWebGPULoadStagingQueue.js:61` 的生产默认 scheduler 在 `delay<=0` 时使用同 Worker 的 `MessageChannel`，正延迟才使用 `setTimeout`。该正式优化用于避免连续零延迟 timer 嵌套后的钳制；并不额外授予预算。

**当前：** `SceneWorkerRuntime.ts:76` 普通入口连接 ResourceClient，未注入其他 scheduler；`ResourceClient.ts:81` 创建 PublicationQueue。`schedulePreparation()` 的本地 GPU 准备也通过该队列结算。`PublicationQueue.ts:148` 的唯一生产默认调度始终调用 `setTimeout(callback,delay)`，没有即时 MessageChannel 路径。

这里应比较旧 **GPU staging** 与当前实际承接 GPU preparation 的统一发布路径，不能只因旧资源发布队列也曾使用 timer，就认定 GPU 续跑优化已经迁移。现有 FIFO、deadline、防饥饿等功能断言不会证明两者唤醒吞吐等价。

判断：实现遗漏成立；影响的是有待发布/准备工作的加载吞吐。没有本轮 timer nesting 的实际采样，不能宣称所有任务都受 4ms 延迟，更不能据此解释完全就绪时的 GPU 满载。修复应保持正延迟、帧 deadline、FIFO、取消与关闭合同，不添加补帧或跨 Worker RPC。

### 3. 几何生命周期复用与材质按变化捕获没有完整保留

**旧版：** `GlobeSurfaceTileWebGPUResources` 将实际 vertex/index GPU 资源归 mesh 所有。`:500/:612` 的 `beginDrawSelection/appendDrawSelection/finishDrawSelection` 比较上一选择，仅变化时捕获 texture/material 前缀，未变 material 直接复用。`GlobeSurfaceWebGPUConsumer` 另用 `_uniformMaterialRecord` 和空间 revision 避免重新处理稳定材质和几何。

**当前实际链路：**

1. `ImageryLayerCollection.ts:31` 图像通知设置 tile dirty；`:123` `_update()` 在 dirty 更新时新建完整 `images/leases`，没有与上一份完整采样选择做等价判定。
2. `:150–163` `_publish()` 为候选重新调用 `ImagerySurfaceDraw.stage/prepare`，准备成功再释放旧 current，生命周期正确，但没有保留未变子批次。
3. `ImagerySurfaceDraw.ts:138–139` 每次 stage 都重新生成并上传 UV/T、创建 coordinates GPUBuffer；这次调用可能只是影像准备进度变化，底层 mesh/publication 并未变化。
4. `:175–181` 每批新建三份实际前缀 typed array、材质 GPUBuffer，随后准备绑定；旧批次释放时退休该材质。BindGroupCache 自身存在，但新材质 buffer 身份不同，不能复用上一批的同一绑定。

判断：这不是“每个静止帧都在重新创建”；当前稳定帧已有复用，不能抹掉该成果。缺口在图像陆续完成、LOD/内容更新时的重复几何准备与整批重建，可增加移动加载期对象创建/退休。具体浪费频率尚未采集，不能将它直接认定为某次 CppGC/Dawn 停顿根因。后续应分别验证 **mesh 所有的 UV/T 复用**、**未变采样选择/批次复用**，不一次混改。

### 4. CPU 映射/关联扫描的可恢复分段没有等价迁入

**旧版：** `GlobeSurfaceTile.js:381` 的 `processImagerySkeletons()` 接收 `maximumLayers/workDeadline`，保存剩余层；`:692` 的 `processImagery()` 保存关联 cursor，遵守 transition 上限和共同截止，真正到达尾部才确认完成。`QuadtreePrimitive` 同时保留 bounded sweep、ready continuation 与优先级服务关系。

**当前：** `ImageryLayerCollection.ts:117` `_rebuild()` 同步遍历全部可见层和每层映射、创建/acquire 全部关联；`:134` `_reconcileDemand()` 扫完整关联；`:123` `_update()` 再扫描并构造准备输入。调用来自 `GlobeSurface.prepareFrame()` 的 prepare/demand。此处没有对应的 mapping/scan 游标或时间切片。

已有 `FrameLoadBudget`、PublicationQueue、native 请求额度、dirty flag 和过时需求取消均真实存在；它们不能抢占进入上述同步循环后的工作。新的源纹理加载状态机与旧实现不同，不需要照搬旧所有状态字段，但这条 CPU 分段合同没有等价实现。

判断：高层数、新瓦片/配置变化时可能形成同步尖峰；不是每个稳定帧重做全部映射。当前 100 层平均帧 wall 约 1.028ms、整卡 GPU 约 99.17%，不能把这个 CPU 缺口直接说成持续 166FPS 的唯一原因。应先测单个真实 mapping/scan turn，再决定最小迁移边界，不能重走越切越碎、吞吐下降的旧问题。

## 二、已迁入的优化，不再当作缺项重复实施

已检查实际生产路径：

- 两页纹理数组、单来源驻留、原层序、第三页拆批和 256 上限：ImageryTextureArrayPool / ImagerySurfaceDraw。旧版也没有“任意 100 层必然一个 draw”的保证。
- mipmap parent/mip view、固定管线、临时 binding 生命周期：TextureMipmapGenerator。
- 普通地表 RenderBundle 与连续批次范围复用：IndexedRenderBundleCache，Backend surface pass 已调用，旧早期报告中“尚未迁入”的结论不适用于当前源码。
- 标准 GPUTexture 呈现附件简写：WebGPUBackend 初始化时选择 selectPresentationAttachment，旧早期“每帧显式新建 view”缺口已修。
- uniform 页、稀疏 span 上传、数值容器与真实提交/取消：UniformPageSet、UniformValueHistory、FrameTransaction；没有恢复旧逐帧 JSON 视角 key。
- Worker 权威边界、资源专用端口、任务频率、需求取消、保守完整遮挡、Clock 回流修正均已迁入。当前旧文件和当前源码的静态检查不代表所有动态性能已通过。

Scene Worker 仍独占 Scene/Camera/LOD/GPU/Shader/HDR/TAA/native Worker rAF/submit；main 不承接渲染，Resource 继续专用 MessagePort 直连。

## 三、不能误归为漏迁的两类差异

### 性能场景不完全相同

旧已验收普通 20 层常用本地 NaturalEarthII、Geographic2、共享 URL、HDR/AA Off。当前 20 层是按层区分 URL 的在线 Esri、Mercator18、UE HDR/TAA。已保存的**同负载** 20 层长测中，旧 238.69FPS / GPU41.81%，当时 MapZeta 239.42FPS / GPU39.07%；此为当时 489 输入的历史实测，不冒充当前 492 输入已经重新跑过该场景。

当前 20 层初始化 76.316s；保存的 Network 有 1,794 个唯一 URL、约 75.736s 请求跨度、代理 127.0.0.1:7890、HTTP/1.1、6 条连接。它是现实加载边界；请求跨度不是全部 CPU/逐请求因果证明，也不能从 580ms 跨度外余量推导精确引擎耗时。不能通过删层 URL 区分或降到 LOD2 宣称优化通过。

旧 TAA 100 层 201.97FPS 那轮为 Mercator2、所有 alpha0.5、Cesium HDR/TAA、不同随机种子；当前原100为10服务×10、Mercator8、alpha1/.08、HDR/AA Off。另一次真正匹配的旧100长测发生恢复失败且只有123.12FPS，不能拿它当健康基线计算提升。旧版也存在高图层分批和 GPU 满载，不能假设以前100层已全面解决。

### raw FP16 是已证明必要的精度修正

旧无光照/效果关闭路径可使用 canvas UNORM；当前有影像时维持 raw RGBA16float 和一次兼容最终输出。该主动差异是为了修复固定真实输入在101/15分批下11级量化差；当前修复后恢复最大差1。它增加原 direct 场景的色附件/最终输出成本，需单列，但不能直接退回 UNORM 丢掉已通过的恢复质量。

旧 shader 也在取样后乘矩形 mask，旧版没有本轮草拟的覆盖索引裁剪。该草案是新优化，不是补迁旧成果；本次优先转回上述有源码证据的遗漏。

## 四、后续实施顺序与验收边界

1. 首先验证小批次容量分档：它直接作用于现有120个2–4项小批次，不改变绘制顺序、颜色和采样内容；需记录新增有限管线的准备成本与资源，保留原像素/生命周期/冷热切换断言，再单因素原生比较 GPU 时间。
2. 独立补回 GPU preparation 即时唤醒：先迁原 scheduler/取消/正延迟的相关测试，再测试真正承接 GPU 准备的普通 ResourceClient 调用链；不以加载预算放宽代替。
3. 分别处理 mesh UV/T 生命周期复用和未变批次识别，先以真实生产实现计数证明重复创建，再测移动加载；不增加全帧快照树、字符串 key 或无界缓存。
4. CPU 映射/扫描根据真实单次耗时迁入可恢复分段，并同时约束吞吐，不直接沿用旧8层/8项常量当作新架构最佳值。

每项先基线、后单项补丁，按功能逐项验收。所有旧终止预算继续终止；不自动重跑失败驻留探针或旧20/100长测，不运行129层。本轮未实施产品补丁、未跑 CPU 回归/新的性能测试。**M14.5 保持未通过，整体迁移目标 active。**

## 五、后续实测更新：容量分档未采用

第一项容量分档已按独立冻结计划实施并测试，详见 [容量验收](imageryMaterialCapacity.md)。材质声明字节减少 98.27%，但 512 尺度小批/两批原生组件 GPU 均值分别增加 15.21%/18.55%，超过预设回退线；全图差 0。候选已归档，492 产品/core、普通构建和私有包恢复原身份，恢复后 1763 CPU 与四环境 strict 通过。原生回归保留 9 通过/1 失败，不声称全门禁通过。

因此第一项仍是已确认的实现差异，**不能继续当作已经证明有收益、应该直接迁入的优化**。下一项独立验证 GPU preparation 即时唤醒；本报告开头“仅只读”的范围描述的是原代码核验阶段，后续试验的实际范围以各独立验收记录为准。

第二项即时唤醒也已做独立候选，详见 [即时唤醒验收记录](imageryPreparationWakeup.md)：68 针对性/1768 CPU/strict4/隔离构建及四组原生功能通过；100 项实际准备从基线 70.9/70.7 ms 降为 12.1/9.0 ms，仍约240FPS。这里100是准备操作，不是影像层。全幅截图比较把 main 标签的 baseline/candidate 字形差异计入，原组件门禁失败保留，不改断言、不重跑。候选已同盘归档、原492产品/构建/包恢复，恢复后1763CPU/strict4通过；此项尚未采用，也没有证明整体100层GPU满载的根因。
