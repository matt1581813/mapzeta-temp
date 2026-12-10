# 原生虚拟几何：运行时 LOD 与驻留方案

2026-11-13。**已完成的是原生目录核实、根 cut 功能修复和该修复的有限验收。本文后续运行时模块为待实现设计，不是功能完成清单。**

后续：[独立LOD目录与单页增量安装](naniteIncremental.md)与[动态LOD/真实提交cut事务](naniteRuntimeSelection.md)已经分阶段实现并完成各自有限验收。本文原“尚未实现”描述保留设计时点；物理淘汰、普通Viewer接入及完整场景性能仍未完成。上一阶段runner的原failed记录不改写。

参照 UE 5.9 源码 commit `726c6b8ecaf688541ecab4dac2c4829a86afec84`；沿用中国尊原生 v3 包，不重新生成模型或修改原 UE 工程。前置结果见 [多簇安装](naniteWebPages.md) 和 [float32 像素验收](naniteWebPixelF32.md)。

## 1. 本次确认和修复

`readNativeGeometryPages.ts` 原先在实际根页中筛选 `ROOT_LEAF(0x1)`，但这个标志也出现在一个未完整驻留的跨页组中。mesh90 根页簇14..22是这个组的9簇，组的另外5簇在细节页。原先把这9簇与父组同时绘制，得到1069三角形。

现在同时要求 `ROOT_GROUP(0x8)` 与 `ROOT_LEAF(0x1)`：当前固定根 cut 为簇6..13、504三角形。它是只有根数据时的完整 fallback cut，**并不表示相机很远时不能再选择更粗的根内 LOD**。完整 cut 仍用 `FULL_LEAF(0x4)`，没有改变。

实际 parent fixup 对应下表；组身份为 `(fixup所在资源页,groupIndex)`，几何所在页与 fixup 所在页不能混为一谈。

| 组 | 几何组成 | 三角形 | 原生 fixup 明确替换的父簇 |
| --- | --- | ---: | --- |
| (0,2) | 根页0..1，共2簇 | 126 | 根内层级，不能从缺少parent fixup推断无父子关系 |
| (0,1) | 根页2..5，共4簇 | 252 | 同上 |
| (0,0) | 根页6..13，共8簇 | 504 | (1,2)完整就绪前保留的根fallback |
| (1,2) | 根页14..22 + 细节页0..4，共14簇 | 882 | 根页6..13，8个父簇 |
| (1,1) | 细节页5..31，共27簇 | 1764 | 根页14..22和细节页0..4，两个parent记录/14簇 |
| (1,0) | 细节页32..60，共29簇 | 3500 | 细节页5..31，27个父簇 |

因此 **8→14→27→29** 的跨页替换链已经由49个真实父簇索引核实；2/4/8的根内选择还须遵守Hierarchy误差范围，不能伪造一棵简单距离树。更一般的资源可能由一个子组替换多个父组的部分簇，运行时必须保留DAG和原生父簇子集，不能要求所有资源都是这条单链。

## 2. 不能混用的三类关系

1. **转码依赖**：`PageDependencies` 是uint16数组，某页安装时要读取哪些已验证的页/引用地址。不是LOD覆盖树。
2. **覆盖关系**：group的全部part、PageRangeKey及parent cluster子集共同决定何时能替换父覆盖。跨页part不可单独发布。
3. **提交借用**：当前CPU编码/待提交命令引用了哪个物理BANK槽。逻辑淘汰不允许回收仍被未提交命令引用的地址。

相应pin独立计数。转码完成后可以释放不再需要的转码源；不能因此撤销当前cut覆盖pin，也不能把历史转码依赖永久当GPU驻留pin。

### 原生元数据语义

- HierarchyNode为240字节、4路；`NumChildren`为9位，assembly index为16位。
- `MinLODError`的负号表示streaming fallback状态。原生 `ApplyFixups()` 在父part的 `LeafCounter` 0↔非0时切换符号。运行时分离静态误差幅度、初始符号和动态可用性，不能只取abs，也不能把负值直接当普通SSE。
- `MaxParentLODError=+Infinity`是合法根哨兵，不能用统一finite校验拒绝。
- PageRangeKey为count5/start25/HAS_STREAMING_PAGES1/MULTI_RANGE1。MULTI_RANGE通过PageRangeLookup读多个非连续范围，不能默认全部连续。
- `ChildStartReference`的内部节点索引、canonical根引用和运行时物理槽地址分开存储；不把过往UE运行时地址写回持久格式。

## 3. 线程和文件所有权

以下是实施时的目标文件，**本轮没有创建空类或占位pass**。

| 边界/目标文件 | 实际职责 |
| --- | --- |
| `shared/nanite/NativeLodDirectory.ts` | 有版本的目录/组/part/父簇子集及元数据传输类型；只在消息入口验证 |
| `shared/nanite/NativePageRequest.ts` | 资源身份、单页Range、内容hash、取消/请求代际；不是整个闭包重下载请求 |
| `resource/loaders/nanite/readNativeLodDirectory.ts` | 一次目录准入，解析Hierarchy/根引用/范围字典/覆盖关系；不解码几何 |
| `resource/loaders/nanite/loadNativePage.ts` | 复用已有HTTP额度/Range/meshopt/校验，交付新增页；不创建额外请求队列 |
| `resource/loaders/nanite/NativePageCache.ts` | 有字节上界的已验证原生CPU页与转码pin；稳定身份复用，失败/取消不发布半包 |
| `render/features/virtualGeometry/NativeGeometryBank.ts` | Scene独占物理GPU缓冲/BANK槽、资源代际和内存账本；不用纹理array层数表达几何槽 |
| `render/features/virtualGeometry/NativePageInstaller.ts` | 只安装新增页，两个已有独立/引用阶段，复用pipeline/bindings；不重装已驻留页 |
| `render/features/virtualGeometry/NativeLodState.ts` | Scene独占可用性/误差/需求/覆盖状态和预分配遍历存储 |
| `render/features/virtualGeometry/NativeGeometrySet.ts` | 普通帧prepare入口、候选cut、真实submit serial结算、批量需求与显式移除 |
| `.../shaders/nativeLodSelect.wgsl` | 真正接GPU选择时实现Hierarchy遍历、可见簇与有界需求输出，归既有几何选择阶段 |
| `.../shaders/nativeGeometryPull.wgsl` | 若采用紧凑驻留，作为既有模型材质的几何读取变体，不另造opaque渲染链 |

当前 `loadNativeGeometry()` + `NativeRootGeometry.createPages()` 是固定闭包验收工具，**不能在相机每次变化时调用它重建整个闭包来冒充增量流式**。旧单簇/固定cut入口保持明确范围，逐步让新消费者替代，不悄悄改变其公开契约。

main只持有API/句柄/配置/低频通知；Scene负责相机、LOD、GPU、Shader和提交。Resource经已有专用端口直连Scene；几何不经main中转，也不为LOD增加主线程RPC、渲染定时器或第二个rAF。

## 4. 先取得目录，再按需取得几何

v3已经有独立Range、Hierarchy、RootOffsets和根引用，但**细节part的几何地址及父簇fixup仍藏在各细节页中**。仅把Hierarchy传给Scene不足以在未下载几何前取得完整覆盖关系。

下一实施片先在离线打包时提取 `native-lod-directory-v1` 逻辑目录：

- 数据集/UE commit、资源及每页内容身份；Hierarchy/RootOffsets/RootReferences/PageRangeLookup的身份和范围。
- 每组需要的资源页；每part的资源页/firstCluster/numClusters/HierarchyLocation；每parent的part定位及父簇子集。
- 每页转码依赖、安装输出上界、原生簇计数和初始leaf计数。
- 二进制目录的长度/校验/hash；循环、越界、跨资源引用和不一致的父簇映射在离线及Resource入口拒绝。

这是一项**尚未写入当前v3包的扩展**。格式实现时显式版本化并重新生成；不手改旧manifest、不把本轮JSON诊断报告当成发布协议。目录可与根数据独立读取，随后只请求目标组所缺几何与转码依赖。不能为获取LOD信息先下载全部细节页。

批量需求记录用数值resource/page身份与revision，不生成每帧字符串key/Set/快照。未过期请求复用；新的相机需求合并、过期需求取消，无界排队和重复下载不允许。Resource缓存未来可接已存在URL资源缓存策略，内容身份必须隔离资源版本。

## 5. 驻留布局与预算

mesh90的实测口径：

| 项目 | 字节 | 含义 |
| --- | ---: | --- |
| 原生bulk | 116329 | 根/细节原始字节，含fixup，不是HTTP压缩长度 |
| 去fixup的磁盘页载荷 | 115984 | FPageStreamingState.PageSize之和；不是GPU驻留量 |
| UE固定槽容量 | 163840 | 1×32768根槽 + 1×131072细节槽；不表示槽内实际已用字节 |
| 当前展开位置+法线 | 379128 | 15797安装顶点×24；含多个LOD及簇边界重复 |
| 当前完整cut索引 | 42000 | 3500×12 |
| 原有相关元数据 | 574 | Hierarchy、RootOffsets、根引用、StreamingStates、依赖/范围字典；不含新增目录 |

原生transcode后packed GPU实际使用量本轮没有测量。早期 `nativeDirectory.json` 把磁盘载荷误名为nativeResidentBytes，已作废该口径；使用 `nativeDirectoryVerified.json`。

比较两条实施路径：

| 布局 | 可复用现状 | 成本/限制 |
| --- | --- | --- |
| 单页独立f32输出、小批BANK | 复用现有两阶段解码及VERTEX/INDEX consumer，便于先验收增量正确性 | 要同时计入全部LOD顶点、全部必要索引、raw/参数暂存和切换重叠，不能用完整cut索引量估算全部簇索引；大场景膨胀明显 |
| 紧凑resident + vertex pulling | 减少永久f32展开、与原生紧凑页更接近 | 需要真实WGSL transcode/pulling和几何source变体，不能把磁盘页直接当可绘制GPU页，也不能每次顶点读取重复任意引用链 |

**先以小规模单页增量安装证明不重装、覆盖与生命周期，再验证紧凑resident/pulling作为完整场景的目标。** 不预留覆盖所有九段的大arena，不在缺乏测量时锁死f32常驻架构。BANK按设备真实limits和配置字节上限分批创建，不等同于WebGPU纹理array的层数。

准入必须同时包含：当前cut、保留fallback、pending cut、转码输入/输出暂存、覆盖pin及编码借用的退休区。预算不足时继续画已存在完整cut，合并排队或明确报告无法准入；不能抢占活跃覆盖、无限扩容或逐帧等GPU-idle。CPU缓存、GPU预算及最大未完成请求分别有界。

## 6. 安装、cut发布和退休

### 页状态

`absent → requested → cpuReady → installing → installed`。实际失败/取消转回可重试absent或明确failed；失效资源代际的结果只清理，不覆盖新结果。安装状态与当前cut是否引用这页是两件事。

### 一次真实转换

1. Scene依据当前相机/viewport/model/config/驻留revision生成目标需求；Resource只读取缺失页。
2. 新组的全部part与转码依赖就绪后，为候选槽准入；父cut仍保留。只encode新增几何，先独立数据、再已消解的引用数据。
3. 两阶段安装及槽映射有完整所有权后，构造候选cut；所有涉及的父簇子集按同一次转换处理。不能见到一个子part就删父簇。
4. 既有prepareFrame借用候选draw；记录编码前 `backend.frameSubmissionSerial` 和这次cut revision。
5. 下一次该集合prepare时，仅处理pending转换：serial前进才确认上一候选被queue接受，否则保留/恢复旧cut。暂停后的显式移除/销毁也先结算实际serial，再清理，不能依赖永远会到来的下一帧。
6. 成功后撤销旧覆盖pin，按资源/槽实际借用退休。失败/取消释放候选pin与分配、保留旧父cut；需求仍有效才重新准备，不盲目自动重试。

`FramePipeline.completed` 不能当提交证明：`queue.submit()`接受后，afterFrame观察者仍可能抛错。必须按真实serial结算，沿用Backend现有FrameTransaction的语义；不为本功能创建一套空的全局transaction回调框架。

**提交接受不等于GPU完成。** BANK复用必须先解除所有未提交CPU/encoder借用，并保证新write/install在同一queue上排在旧draw之后；禁止从异步回调越过此顺序改写槽。已提交native资源由WebGPU维护执行期引用。不能用serial伪称GPU完成，也不需要为此每帧 `onSubmittedWorkDone()`。不同资源代际的缓存draw/bundle在变更入口失效，不能继续引用已重新分配的槽。

稳定帧直接复用cut、draw容器和配置，不扫描全部资源做防御校验；只遍历真正pending转换。保留必要的取消、资源代际和提交状态判断，不用逐帧参数校验替代所有权。

## 7. LOD、剔除和既有渲染通道

- 单位统一：原生LOD误差为UE厘米，Scene模型空间米，CPU ECEF/轨道仍双精度；GPU保持high/low分别相减和Reverse-Z。
- 选择依据原生Hierarchy的Min/MaxParent误差、边界球及可用性。透视必须考虑投影、边界球/近面和变换尺度；正交按世界单位/像素。参考 `NaniteCullingCommon.ush:GetProjectedEdgeScales`、`NaniteClusterCulling.usf:ShouldVisitChildInternal`，不以裸距离阈值替代。
- SSE配置以物理像素为单位；抖动通过明确像素阈值/滞回处理。非均匀缩放、近面、+Infinity根哨兵和部分缺页各有独立回归，不随便加epsilon。
- 相机/view/viewport/model/config/驻留revision改变才重新准备选择输入；稳定帧不序列化比较矩阵。最终簇可见性与LOD选择走有界GPU输出/indirect路径；异步需求反馈是稀疏批量，不每帧同步readback阻塞出帧。
- 普通GLB/3D Tiles/地形可保留primitive粒度，虚拟几何用cluster粒度；两者共用已有材质、forwardOpaque/MRT/depth、HDR/TAA和透明语义。几何选择粒度不同不要求两套场景管线。
- 视锥/地平线影响资源需求；遮挡为后续真实HZB执行；LOD不冒充遮挡，透明排序不进入LOD判断。GI未来扩展需求buffer圈与当前可见范围分开。
- 本阶段不改变玻璃组织/透明渲染，不宣称NativeRootPrimitive已经接好完整材质、HDR/TAA、运动矢量。新增几何读取变体必须补这些真实消费者的验收后才能替换普通渲染。

## 8. 逐项实施与验收

| 阶段 | 完成条件 | 当前状态 |
| --- | --- | --- |
| 目录和根覆盖 | 原生布局/父簇关系可追溯；根GPU索引不泄漏跨页part；full像素门槛不变 | 本轮通过，根没有独立UE粗LOD像素oracle |
| 目录格式/增量安装 | 单独取目录；root→新增detail不再下载/创建/转码root；两页引用正确；错误/取消/重访与资源归零 | 未实现/未验收 |
| runtime LOD/原子cut | 正交/透视/近面/缩放；8→14→27→29及回退无重叠/空洞；真实submit故障及观察者异常 | 未实现/未验收 |
| 有界驻留/淘汰 | current+pending+retiring受预算约束；解除pin才复用；完整场景与缺页恢复 | 未实现/未验收 |
| 场景集成/性能 | 完整03→逐段到九段、保留玻璃；HDR/TAA；物理分辨率静止/移动、显存/下载/长尾 | 未执行，不宣称240FPS |

每步先迁真实测试，再实施；不通过放宽期望或临时假几何验收。每阶段单独冻结有限测试预算，保留全部不利样本，不自动增加长测轮次，也不重开停止的129层测试。

## 9. 本轮证据、命令和回滚

证据：`D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-13-native-lod-foundation/`。

- baseline/及SHA清单保存修改前实现；`baseline-red.log`为新回归对冻结原实现的真实预期失败，`cpu-verified.log`为候选48项通过。
- 严格TS：resource/render/tests通过；最初测试夹具的unknown类型错误及修正日志保留。main没有改动，本轮未重跑main、全量CPU或正式构建。
- 目录检查4项CPU测试通过，包括非连续范围、非法字典、真实父簇关系及内存口径；`nativeDirectoryVerified.json`包含输入及7个UE源码文件SHA。
- 一次准备/一次浏览器、180秒预算：root/full控制均通过，实际2560×1440。root真实1512索引只归属簇6..13；full3500三角数值拓扑通过，三视角PNG最大差0。root画面自比较不作为独立粗LOD像素证明。
- 三个Scene/Resource实例（root、full、GLB oracle）各32个稳定真实提交，窗口新增buffer/compute/queue-completion wait均0；移动与恢复后显式销毁，buffer/texture/registry/request均0、Resource关闭、WebGPU错误0。
- 此为功能验收，不报告未测量的FPS、p95/p99、长尾、GC、GPU时间、完整九段驻留或网络流式性能。

```powershell
node --max-old-space-size=2048 --test tools/nanite/interop/inspectNativeLodDirectory.test.mjs
node --max-old-space-size=2048 tools/nanite/interop/inspectNativeLodDirectory.mjs tools/nanite/interop/nativeLodDirectoryConfig.json
node --max-old-space-size=2048 tools/nanite/interop/runWebNativePages.mjs tools/nanite/interop/webNativeLodFoundationConfig.json
```

上面目录输出采用wx，已有报告不覆盖；GPU预算已TERMINAL，最后一条仅作已执行命令记录，不能重跑追加。相关48项CPU编译/执行命令见证据 `red-green.json`。

回滚仅针对本次文件：冻结基线已保留原Resource筛选、测试与测试runner；恢复前先核对当前SHA及后续修改。没有Git初始化/提交/推送，没有写dist或替换正式Worker，无需回滚部署。旧失败记录和磁盘/GPU口径纠正记录均保留。
