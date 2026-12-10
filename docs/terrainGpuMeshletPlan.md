# 地形 GPU 构网与 Meshlet 渲染候选方案

日期：2026-11-10。状态：源码对照后的候选设计，尚未实现 GPU 地形构网、Meshlet、HZB 或间接绘制。不能用先前 CPU Terrain-RGB 的功能通过代替本方案验收。

同日补充：[旧 NPVG / Nanite 工程核查](legacyNaniteReview.md)确认已有 UE 层级构建、GPU Meshopt 解码和九段配对资产。后续应优先评估复用该实现，而非从 Three.js 的对象级 LOD 重建层级体系；建议先完成普通模型/簇模型共存的最小切片，再接地形 GPU 构网。此为核查后的实施顺序建议，尚未开始迁移或替代用户批准的范围。

## 用户要求与现状

- 用户要求地形采样更密集；高度场上传后在 GPU 构网，运行时不再由 CPU 遍历生成地形三角形。需要为未来 Nanite 式几何渲染设计，并参考 UE 与最新 Three.js。
- 当前 `createTerrainRgbMesh` 在 Resource Worker 上生成65×65表面顶点和法线；规则索引由`createTerrainGridIndices`在CPU生成。不是GPU构网，也不是Meshlet。
- 当前每瓦片4225表面顶点/8192表面三角形，另加260裙边顶点/512裙边三角形。源PNG512像素与输出65顶点不能混同。
- 地形来源已独立为`TerrainRgbProvider`，Viewer顶层terrain加载。保留此API边界，GPU实现不进入main。
- 交互预览默认开启Cesium HDR与TAA；普通SDK全局AA默认值尚未修改。当前GPU方案不以TAA替代几何细节。

## 已核实的参考

### UE 5.8.1

本机来源`D:/UE_5.8`，Build.version：5.8.1，Changelist56057345。只读核对关键路径，未修改UE，也未运行其性能测试。

- `Engine/Source/Runtime/Landscape/Private/LandscapeRender.cpp:3260`的`FLandscapeVertexBuffer::InitRHI`创建共享静态规则顶点数据；`:3308`的`FLandscapeSharedBuffers::CreateIndexBuffers`以CPU循环建立各LOD索引。它们按布局共享，不能描述成每帧CPU重构地形。
- `Engine/Shaders/Private/LandscapeVertexFactory.ush:673`附近从高度纹理读取当前/下一LOD高度及法线，并做位置/法线过渡。普通Landscape主要采用共享拓扑与GPU顶点阶段位移，不能声称UE所有地形都经Compute三角化。
- `Engine/Source/Runtime/Landscape/Private/LandscapeNaniteComponent.cpp:317`之后启用Nanite构建设置，随后导出Landscape网格、通过构建数据形成Nanite表示。不是直接将动态高度图当成现成Nanite簇。
- 官方[Using Nanite with Landscapes](https://dev.epicgames.com/documentation/en-us/unreal-engine/using-nanite-with-landscapes-in-unreal-engine)说明需要构建Nanite数据，同时保留原Landscape数据用于其他消费者；当前网页默认显示5.9，其版本与上述本机5.8.1源码必须区分。

### Three.js r187

2026-11-10查询[官网](https://threejs.org/)显示r187。[官方PR35191](https://github.com/mrdoob/three.js/pull/35191)已于2026-10-29合并。以下直接核对r187标签源码，不能仅凭旧版BatchedMesh判断其当前能力。

- [MeshletGeometryUtils.js](https://github.com/mrdoob/three.js/blob/r187/examples/jsm/utils/MeshletGeometryUtils.js)：64三角形Meshlet、最多6档简化LOD；CPU/meshoptimizer WASM进行焊接、简化、分簇和边界准备。其GPU驱动运行不意味着资产预处理全部在GPU。
- [MeshletDrawingPipeline.js](https://github.com/mrdoob/three.js/blob/r187/examples/jsm/pipelines/MeshletDrawingPipeline.js)：GPU先按对象/材质子几何实例的屏幕误差选择一档LOD，把该档写入instanceRecord，再对这一档的Meshlet执行视锥/法线锥、两阶段深度金字塔遮挡及间接绘制。这里的簇级剔除不等于UE式层级簇LOD选择。具有实际受限的工作预算、回读统计及材质能力边界；不能直接照搬大默认缓冲预算或溢出丢簇行为到全球地形。
- [VisibilityBufferDrawingPipeline.js](https://github.com/mrdoob/three.js/blob/r187/examples/jsm/pipelines/VisibilityBufferDrawingPipeline.js)：在Meshlet基础上增加可见性缓冲和小三角形Compute光栅化；这应当是后续独立选择，不是高度场GPU构网的前提。
- [官方示例](https://github.com/mrdoob/three.js/blob/r187/examples/webgpu_meshlets.html)明确区分普通Meshlet硬件光栅与Visibility Buffer路径。其大量实例几何的宣传三角数/FPS不能推导MapZeta高度图流式加载或手机性能。
- 另找到[SamG-Coder/Meshlet](https://github.com/SamG-Coder/Meshlet)的地形专用Three.js0.187/WebGPU试验。当前仅核对项目说明与目录，未审阅完整实现、未验证其性能或将其当作可直接移植产品代码。

## 建议架构

2026-11-10补充选型意见：以UE式簇层级、几何误差和驻留约束作为长期数据/选择合同，WebGPU执行参考Three.js r187的Compute、顶点拉取与间接绘制。MapZeta实现一套自己的簇执行路径；首版采用硬件光栅，与普通Primitive路径共用场景深度和表面输出合同。此为候选架构建议，不表示UE完整Nanite、Three.js执行器或原生几何格式已经移植。关键源码证据：UE `NaniteClusterCulling.usf`的`ShouldVisitChildInternal`、`SmallEnoughToDraw`及`RequestPageRange`；Three的对象LOD循环写`lodLevel`后按该LOD的`clusterCount`分派，簇阶段读取`instanceRecord.y & LOD_MASK`。同一普通对象内部的局部LOD适应、簇流式驻留和覆盖完整性不能直接由Three的当前对象级LOD替代。

### 1. 数据与运行时分开

Resource Worker下载并无颜色转换地解码Terrain-RGB，保留原始数值高度、NoData、邻边halo及高度范围。它可以计算数据统计，不再产出完整渲染顶点/三角形数组。

Scene Worker接收高度场后上传数值GPU存储，由Compute生成实际顶点/法线、规则索引或簇的程序化拓扑和必要边界。GPU结果直接进入同一Scene设备的渲染消费者，不回读完整网格再传回GPU。静态布局的索引模板在GPU生成一次并共享；高度变化或新瓦片才更新对应几何，稳定帧不重复构网。

CPU保留每瓦片Float64锚点/地理矩形和可查询的原始高程数据。GPU输出必须配合位置锚点与相机各自high/low相减，保持Reverse-Z。不能先用单精度绝对ECEF生成顶点再声称高低位精度仍然有效。WGSL无普通f64路径；局部相对计算的误差需要独立测试。

### 2. 高密度数据分块，不整瓦片固定最高密度常驻绘制

源像素分辨率、几何最高采样密度和最终可见LOD分别管理。计划支持257/513顶点边长的高密度候选，但这些不是当前已支持参数；应由瓦片覆盖的真实源像素足迹和屏幕误差决定需求。当前地理2×1瓦片与墨卡托源瓦片不一一对应，不能把512px简单宣称为每块地理瓦片513个一一对应样本。

将高度场拆成可独立选LOD、剔除和驻留的几何簇。首版可以对照Three的64三角形簇布局；最佳尺寸尚无本机测量结论。超过uint16范围的整体布局必须正确采用uint32或簇内局部索引，不能回绕。几何、法线、索引、簇表和待发布工作均按字节预算有界，不能只用100个瓦片软目标限制显存。

### 3. 地形与模型共享GPU簇执行器，保留各自数据来源

- 地形：高度场规则布局可以在GPU程序化创建簇和LOD表示，不必先CPU构出大网格再交meshoptimizer简化。
- 模型/Quantized-mesh：输入已经有实际三角拓扑，可由资源处理或离线构建形成簇数据；不要把规则高度场采样器套到它们上面。是否采用在线CPU/WASM预处理须在其模块中单独验收。
- CPU的瓦片视锥/地平线需求裁剪继续指导加载。GPU簇级选择处理更细的视锥、可证明安全的背面/法线锥、LOD和HZB遮挡。
- 公共GPU层消费簇边界、误差、材料身份、几何地址和驻留代际，产生可见簇列表与间接参数，交给原表面渲染语义。main不参与逐簇判断，不回读逐帧可见列表。
- 地形/模型共享HZB与相机/深度合同；Reverse-Z需匹配保守的深度归约和比较规则。相机切换、抖动、遮挡物变化和历史失效必须有恢复机制，不能仅靠上一帧深度永久丢失新显露地形。
- 原影像顺序、透明叠加与材质语义保持独立；透明影像不能误作实心遮挡物。LOD属于几何选择，不把透明排序塞进公共剔除判断。

### 4. 不照搬不兼容链路

首版采用GPU构网/簇选择与原硬件光栅，接原HDR双路径、真实motion/depth与TAA。Visibility Buffer、Compute小三角光栅和完整几何压缩/流式DAG放在后续独立验收，不创建占位执行器。WebGPU路径以实际支持的Compute/storage/indirect能力为基线，不能依赖尚未接入的Mesh Shader API。

GPU产生可见簇计数并写入有限材质批次的间接参数，避免逐帧CPU回读。预算不足时保留覆盖完整的较粗已驻留父级，不能像试验代码那样简单截断可见簇导致地形开洞。GPU资源退休沿原提交代际，不增加逐帧queue.onSubmittedWorkDone或无界in-flight。

## 落地与验收顺序

1. 冻结原CPU路径及同一高度场输入，完成独立GPU构网样例；用真实GPU读回作测试证据，正常产品路径不回读。验证拓扑、裙边、数值高度、法线、NoData、uint32和坐标精度。
2. 接入普通Viewer与有界发布，保留祖先覆盖、资源取消/恢复、拾取和高度查询。拾取按需要从同一高度场和相同三角划分计算候选点，不能以不同插值表面或全量GPU网格回读悄悄替换原语义。
3. 加入地形簇级LOD、跨LOD边界/法线与无裂缝过渡；先验收真实高密度线框，不能用Shader画格子代替实际几何。
4. 接通共享GPU簇选择/间接绘制，再接模型和共同HZB。记录实际绘制三角形、簇数和字节预算，与CPU/传统路径做受控对照。
5. 最后才考虑Visibility Buffer与更完整的虚拟几何流式数据结构。

所有阶段保留真实OffscreenCanvas、Worker rAF、WebGPU提交和呈现；不降低分辨率或依靠静止停帧改变比较条件。功能验收逐项进行，不自动追加129层或旧长测。
