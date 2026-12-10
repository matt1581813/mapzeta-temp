# MapZeta 目录与执行架构

日期：2026-10-27。状态：架构基线；规划文件按模块逐步建立。当前实施状态见 [migrationProgress.md](migrationProgress.md)，历史框架记录见 [frameworkStatus.md](frameworkStatus.md)，完整范围见 [firstRelease.md](firstRelease.md)。

2026-11-01 核对：正式三入口仍保持 main / Scene Worker / Resource Worker 分工。当前构建中 main 图含 19 个 main 输入、0 个 render/resource 输入；Scene 图含 194 个 render 输入，Resource 图含 8 个 resource 输入，二者均不导入 main。Scene Worker 独占场景、相机、LOD、GPU、Shader、HDR/TAA、原生 rAF 和提交；资源端通过专用 MessagePort 直连 Scene。证据为 `artifacts/migration/finalReleaseAudit/workerOwnership.json`。下文按切片追加的“待接”描述保留当时边界，当前功能以各验收与最新检查点为准。

## 1. 组织原则

**固定约束（用户于2026-11-02再次确认）：以Worker渲染为主。** Scene Worker独占完整渲染链及原生出帧，main仅承担宿主与API职责；后续兼容层、功能迁移和性能优化也遵守这一所有权。正式三入口依赖隔离和真实OffscreenCanvas/Worker rAF/submit均属于验收边界。

根据用户决定，MapZeta 以执行位置和功能归属组织代码。CesiumJS 1.146.0 是算法、地理行为和常用 API 概念的参照，目录结构自行设计。首版实现用户已经验收的功能集合，改变目录不改变交付范围。

语言方案为 **TypeScript + WGSL**：TypeScript开启strict，编译为JavaScript ESM；WGSL保存GPU算法。主引擎保持一个包，独立计算包维护在packages/cesiumCore，通过npm workspace及锁文件连接；以上游@cesium/core 0.1.0为基础，本地版本0.1.0-mapzeta.3。Node满足其>=22要求；TypeScript 7.0.2和esbuild 0.28.2等工具版本已固定。最初框架仅清屏，当前模型与地球Shader已随功能逐项迁入。

四个源码主目录：

| 目录 | 执行位置 | 所有权 |
| --- | --- | --- |
| `src/main/` | 主线程 | Viewer、DOM 输入、公共句柄、通信端和带版本的状态镜像 |
| `src/render/` | Scene Worker | 权威场景、相机、渲染编排、领域效果及唯一 GPU 所有者 |
| `src/resource/` | Resource Worker | 请求/取消、解码、几何及可卸载的 CPU 准备、有界缓存和调度 |
| `src/shared/` | 被各端按需导入 | 纯数据协议、无环境依赖的计算、确有多个执行端使用的基础算法 |
| `widgets/Source/` | 主线程 | 用户指定的独立DOM控件目录；当前Timeline通过已有ClockHandle接入，Worker不得导入 |

2026-11-10：用户将Timeline明确放在`widgets/Source/Timeline/`；这是main侧界面的源码归属，不增加新的执行端。构建校验将widgets纳入main-only边界；主线程TS编译根包含src与widgets，公共types/index.d.ts由普通构建生成转发入口，仍保持包根类型导入。

shared 的实例仍各属于自己的线程；目录名称不表示共享内存。GPU 对象、场景可变状态、DOM、网络调度器不进入 shared。

## 2. 目录与主要文件

以下是职责和主要文件规划；按实现切片逐步创建，不批量生成空类/执行器。独立职责或实际复用需求成立时再拆分辅助文件。

```text
mapzeta/
├─ src/
│  ├─ index.ts                         公共导出
│  ├─ main/
│  │  ├─ Viewer.ts                     创建、配置、Worker 连接和销毁
│  │  ├─ input/CanvasInput.ts          DOM 输入采集
│  │  ├─ bridge/SceneWorkerClient.ts   命令批次、响应及事件交接
│  │  └─ handles/
│  │     ├─ SceneHandle.ts
│  │     ├─ CameraHandle.ts
│  │     ├─ ModelHandle.ts
│  │     └─ ImageryLayerHandle.ts
│  ├─ render/
│  │  ├─ sceneWorker.ts               渲染 Worker 构建入口
│  │  ├─ runtime/
│  │  │  ├─ SceneWorkerRuntime.ts     初始化、消息派发、生命周期
│  │  │  └─ FrameScheduler.ts         唯一渲染循环
│  │  ├─ scene/
│  │  │  ├─ Scene.ts                  对象、需求和场景状态
│  │  │  ├─ Camera.ts                 权威相机状态
│  │  │  └─ CameraController.ts       相机操作算法
│  │  ├─ pipeline/
│  │  │  ├─ FramePipeline.ts          功能顺序与资源依赖
│  │  │  ├─ FrameState.ts             可复用的当前帧数据
│  │  │  ├─ FrameTransaction.ts       提交/取消与状态发布
│  │  │  ├─ scenePassDefinitions.ts   Pass 语义
│  │  │  └─ contracts/               FrameView/SceneDepth同帧借用；表面/颜色/motion/GBuffer合同随消费者接入
│  │  ├─ resources/
│  │  │  ├─ ResourceClient.ts         专用资源通道、准入、图像发布
│  │  │  ├─ CacheClient.ts            缓存分区控制与提交后事件
│  │  │  ├─ CacheByteClient.ts        借用 Blob、共享、代际检查和单向终止
│  │  │  └─ SceneResourceCache.ts     Viewer 分区连接、来源本地绑定与匹配失效
│  │  ├─ gpu/
│  │  │  ├─ WebGPUBackend.ts          device/context、编码、提交
│  │  │  ├─ GpuResourceManager.ts     GPU 资源身份和退休
│  │  │  ├─ ShaderSystem.ts           模块、布局、管线准备与缓存
│  │  │  ├─ GBufferManager.ts         已定义布局的 MRT 目标生命周期
│  │  │  ├─ SceneColorTarget.ts       已验收的四格式颜色目标，等待普通环境消费者
│  │  │  └─ shaderLibrary/            实际跨功能共用的 WGSL 片段
│  │  └─ features/
│  │     ├─ globe/                    地球表面、瓦片、LOD
│  │     ├─ imagery/                  图层、重投影、mipmap、纹理数组
│  │     ├─ model/                    模型状态、GPU 几何、材质与运动
│  │     ├─ environment/
│  │     │  ├─ atmosphere/
│  │     │  └─ celestial/
│  │     ├─ postProcess/
│  │     │  ├─ hdr/                   Cesium/内部 UE HDR
│  │     │  └─ bloom/                 首版已验收太阳 Bloom
│  │     └─ temporalReconstruction/   TAA 与历史管理
│  ├─ resource/
│  │  ├─ resourceWorker.ts
│  │  ├─ ResourceWorkerRuntime.ts
│  │  ├─ scheduling/RequestScheduler.ts
│  │  ├─ loaders/
│  │  │  ├─ ImageLoader.ts
│  │  │  └─ GltfLoader.ts
│  │  └─ cache/
│  │     ├─ CacheService.ts           通道内唯一 native 缓存/Blob lease 所有者
│  │     ├─ ResourceBlobCache.ts      HTTP 策略、事务凭据与接受后写入
│  │     └─ IndexedBlobStore.ts       原生 IndexedDB 事务/容量/fence
│  └─ shared/
│     ├─ protocol/
│     │  ├─ SceneProtocol.ts          主线程与 Scene Worker
│     │  ├─ ResourceProtocol.ts       资源请求、结果、取消
│     │  └─ CacheProtocol.ts          控制、借用字节/current、单向通知
│     ├─ data/                       明确的数据记录和二进制布局
│     ├─ geo/                        确有缺失时补充纯地理组合；ENU/HPR 已由 core 提供
│     └─ scheduling/FrameTaskQueue.ts 多执行端复用的纯队列算法
├─ tests/                            结构对应源码，另有浏览器集成测试
├─ examples/                         公开 API 展示和验收场景
├─ tools/                            构建、测量和部署工具
├─ docs/
├─ .skill/
├─ .tmp/.build/                      可重建的中间产物
├─ dist/                            成套交付产物
└─ artifacts/                       需保留的验证结果
```

功能目录以维护单元组织。例如 `render/features/model/` 中的 Model.ts、几何/绘制准备与 `shaders/` 一起维护；GltfLoader.ts 在 resource 中，因为解析和场景/GPU 状态具有不同所有者。两端通过明确的模型数据记录交接。

类/主要类型文件使用大驼峰；函数、工厂、定义表和入口使用小驼峰；目录使用小驼峰。测试跟随主体，例如 `tests/shared/geo/Transforms.test.ts`。文件名表达职责，不要求对应 Cesium 原文件，也不为每个小函数建立独立文件。

## 3. 执行和依赖关系

```text
主线程 main
  ├─ 初始 OffscreenCanvas / 初始化数据 ─→ render/sceneWorker
  ├─ 用户输入、配置变更、显式查询       ─→ Scene Worker
  └─ 状态摘要、必要事件、错误           ←─ Scene Worker

Scene Worker：runtime → scene + pipeline → features + gpu → compositor
                          ↕ 专用 MessagePort
Resource Worker：请求/取消 → CPU 准备/缓存 → 数据结果

各端按需使用 shared 与 @cesium/core
```

首轮由 main 建立 Viewer 的 Worker 连接、OffscreenCanvas 交接和资源端口。资源数据通过专用端口直达 Scene Worker；普通请求/结果不经主线程逐条中转。Worker 数和资源并行度有界，不能按图层或每个任务无限新增 Worker。

Scene、pipeline、features、gpu 都在同一个 Scene Worker 内，普通函数直接调用；Shader/BindGroup 失效判断在那里完成，不跨线程询问。runtime 负责装配和消息生命周期，只有 FrameScheduler 驱动渲染，不能再建第二个场景状态或第二条帧循环。

2026-11-01 用户再次确认：以 Worker 为主的渲染执行边界必须持续保留。模型、地形、大气、HDR、TAA 及后续功能都遵守此边界。当前 `Viewer.create` 真实交接 OffscreenCanvas，`SceneWorkerRuntime` 创建 Scene/GPU/帧循环；构建工具 `tools/build.mjs` 检查依赖图，禁止 main 入口包含 render/resource 执行实现，也禁止 Worker 导入 main 实现。

模块依赖约定：

- main → shared，以及按需的 @cesium/core；构建工具用独立 Worker 入口生成产物，主线程执行图不包含 render/resource 实现。
- render → shared、@cesium/core 和 render 内部模块；resource → shared、@cesium/core 和 resource 内部模块。跨执行端走协议，不互相导入对方运行时。
- shared 不反向依赖任何执行端；协议本身采用明确的数据字段与所有权，不导入场景或 GPU 对象。
- render 内，pipeline 编排功能，features 可以读取独立的 pipeline/contracts 并使用 gpu。gpu 接受资源/布局/工作描述，不反向导入具体地球、模型或效果。
- 跨功能交接明确的数据/资源；正常调用保持直接，不为目录分层增加通用消息总线、反射派发或无意义包装。

## 4. Shader 与渲染合同

功能专用 WGSL 与功能同目录，例如：

- `render/features/model/shaders/modelSurface.wgsl`
- `render/features/environment/atmosphere/shaders/skyView.wgsl`
- `render/features/postProcess/hdr/shaders/cesiumToneMapping.wgsl`
- `render/features/temporalReconstruction/shaders/temporalResolve.wgsl`

已有多个消费者的坐标、深度、颜色等基础 WGSL 可以进入 gpu/shaderLibrary；没有共享需求的代码留在功能内。GPU Shader 模块/布局/管线仍统一由 ShaderSystem 管理；变体组合发生在构建或准备阶段，稳定帧使用已准备结果。目录安排不是 FPS 收益的证明。

Scene 和功能模块决定物体、LOD、材质、效果输入/输出和更新条件；gpu 提供通用创建、编码和执行能力。GBuffer 通道的含义和写入/消费合同由 pipeline/contracts 定义，GBufferManager 管理该布局所需的附件、替换及释放。

首版保留已验收五 MRT/GBuffer 管理和前向/MRT 调试对照，完整 PBR/延迟光照仍按功能基线列为后续。设备限额在初始化/资源准备边界按附件格式/字节预算、采样纹理、绑定等分别检查，不能用一个“槽位数”代表所有限制。

新增工作先归入已有语义 Pass。旧工程 [Pass 合同](C:/gitcode/web/cesium_webgpu/cesium-1.142/.ai/.doc/webgpu-scene-pass-contract-2026-10-25.md) 提供已审阅的语义参照；其 31 项不是固定 native pass 数。只有真实附件/依赖和顺序允许才合并物理 pass，不能只以零 draw 或对象数判断。

后处理保持已有大气/日月/太阳 Bloom、HDR 合成、可选的一次 TAA 和显示变换语义。Cesium HDR、内部 UE HDR、原兼容显示各有明确输入编码和准入范围；未验收的组合不能默认为支持。opaque/mask/blend 的合同明确，首版普通模型能力仍是原 opaque 切片。GI 可以服务前向和延迟，HDR 不以 GI 为前置。

启用 TAA 时，普通 glTF 和 Nanite 几何共用 Scene Worker 的一次主 TAA 和同一套场景历史。先绘制不透明几何，再由 OIT 将 Nanite 玻璃合成到场景颜色，最后由主 TAA 重建合成画面。对于位置固定的 MZTT 玻璃，OIT 将最近可见玻璃表面的 Reverse-Z 深度编码到已有运动附件。相机移动时，主 TAA 用该深度和相机矩阵回投玻璃采样点。玻璃透明度在 OIT 合成阶段使用，这条链路无需单独的 TAA 透明度附件。

## 5. @cesium/core 与坐标

计算包以官方`@cesium/core 0.1.0`为基础，按用户2026-10-30决定维护在`packages/cesiumCore`，本地版本`0.1.0-mapzeta.3`。原数学Source保留，新增独立天文运算用strict TypeScript并生成ESM/声明。MapZeta通过npm workspace使用该包；这是本地派生版，不是官方同名版本的新能力。

可直接导入Cartesian3、Matrix4、Quaternion、椭球、投影、包围体以及FixedFrameTransforms。ENU/HPR仍是原对象，主入口Transforms保持同一身份。Simon1994/IAU月面姿态、TEME、EOP/XYS插值及ICRF↔ITRF矩阵统一由计算包导出；不建立重复数学包装。`AstronomyJsonLoader`仅定义加载能力；主线程native fetch、Scene的ResourceClient、DOM、Worker调度和GPU编码不进入计算包。参数、构建与验收边界见[计算包说明](corePackage.md)。`shared/geo`保留应用层确有必要的组合入口；不把LOD/场景策略或GPU编码当成基础运算机械迁入core。

- 对外经纬度便捷入口用度，高度用米；Cartographic 内部保持 core 的弧度语义。默认 WGS84，模型高度为椭球高。
- 主线程可以一次计算模型放置矩阵。ECEF、轨道及计算变换保持双精度；GPU统一Cesium式high/low位置与相机分别相减，RTC局部顶点仅作为该路径的一部分，不是替代方案。详见[坐标精度约定](coordinatePrecision.md)。
- glTF 源坐标轴/节点变换与地理摆放分别处理；相机控制和 LOD 不受 TAA jitter 干扰。
- Reverse-Z/WebGPU 0..1 深度统一定义；同帧颜色、深度、motion 和大气使用同一份可复用 View。
- motion 使用顶左原点 UV、previousUV-currentUV、不含 jitter；缺少前态、切镜等具有明确有效性。
- core 实例不跨线程共享。消息传递数值或明确所有权的数组/缓冲区，不依赖结构化克隆保存类原型。
- 高频算法支持 result 参数时复用输出；纯数学保持同步。类型检查不是零分配或零 GC 保证。

@cesium/engine、@cesium/widgets 用作源码/行为参照，不是默认产品运行依赖。未来 Cesium shell 调用 main 的公共 API，内核不反向依赖兼容层。

## 6. TypeScript 与后续 WASM

TypeScript 改善的是开发期对协议、配置、资源状态和数据形状的检查，通常仍编译为 JavaScript。TS 类型会擦除，不能代替 Worker 消息、文件/网络数据等外部输入边界的必要运行时验证，也不会自动降低 GC 或提升 FPS。参数通过责任入口以后，内部不重复校验稳定值。

后续若使用 Rust/WASM，通常需要将选定算法重写为 Rust 并验证数值/生命周期，不是直接把 TS 工程编译过去。现在先建立适合替换的计算边界：

| 适合评估批量 WASM 的计算 | 保留在当前 TS/WebGPU 层的工作 |
| --- | --- |
| 批量坐标变换、包围体/可见性计算 | DOM、用户 API、Worker 通信与生命周期 |
| 瓦片选择/LOD 中经测量确认的计算热点 | GPU 资源、Shader/管线、命令记录及提交 |
| 网格解码、几何处理等 CPU 密集任务 | HDR/TAA 等 WGSL 执行和渲染效果编排 |

实际抽取按测量结果决定；一次性小矩阵计算继续直接用 core。计算输入/输出采用明确的数值数组、布局、单位和批次，说明原地写入、调用期与保留期、缓冲区所有权。需要稳定 ID/索引的数据不依赖 JS 对象引用构成外部协议。

避免逐顶点/逐向量跨 JS/WASM 调用；每个批次完成一段有意义的计算，并计入复制和边界开销。保留当前 core 的数值参照和真实场景测试。尚未实施 WASM 时，不预建双后端、通用 FFI、Rust 包或 SharedArrayBuffer 同步体系。

## 7. 帧、配置与资源生命周期

正常可见页面静止仍提供真实新帧，Worker rAF 自主驱动渲染，主线程不逐帧指挥。目标 240 FPS 不等于设备保证。系统逐帧任务、中档 60 Hz Worker 任务、默认约 12 Hz 主线程任务保持已接受语义；低帧率不积累补执行。共享的 FrameTaskQueue 只复用算法，不跨线程传回调或共享队列实例。

输入和可覆盖配置可以按语义合并；增删对象、图层顺序等有序操作不能随意丢弃。低频镜像和事件只发送需要的数据，不为每一帧克隆/序列化完整场景。参数检查和稳定派生计算留在接收/配置/资源创建边界。

资源和配置先准备候选，再在合法边界发布。编码、队列提交接受、GPU 工作完成和呈现是不同状态。历史、前态和候选有效性只在相应提交被接受后推进；取消不发布。普通帧不逐帧等待 onSubmittedWorkDone，CPU readback 等完成需求单独处理。

GPU 拥有者依据编码、提交、引用和设备代次退休资源；稳定 TextureView/BindGroup/CPU 容器复用。已结束 encoder、已提交 command buffer 遵守一次性生命周期。不得通过无界驻留、旧帧回放或定时器补帧掩盖停顿。

失败同时保留请求状态、实际 active 状态和原因，旧尺寸/设备不匹配时不能假装恢复。resize、显隐、移除、迟到结果及销毁由真实实现验证。详细验收范围以 firstRelease 为准。

## 8. 实施和交付

当前大气介质生产者在`render/features/environment/atmosphere`；公共数值配置类型/owner/预设在`shared/environment`，暂未接普通Viewer配置。Medium仅借用原frame encoder，帧预算最多两块合并为一个compute pass，依据原Backend serial结算；Shader模块/管线/绑定、纹理/缓冲仍由原GPU owner管理。稳定帧不重复派生配置或创建介质pass，分块参数表在prepare一次上传。同帧Sky/AP/high horizon生产者已独立验收；AtmosphereMedium显式retainCurrent/releaseLease只保留实际完成的T/MS像素，不保留旧dispatch UBO/groups。AtmosphereViewRenderer借用Camera权威positionWC和同帧矩阵/物理viewport，两组输出/四个稳定组合，变化时一个compute pass，无变化不pack/upload/建pass。front非历史；samplingUniformSlot仅encode后当前事务有效。普通NaturalEnvironment current/pending与SceneColorTarget合成、日月和HDR消费者仍待迁移，不能把测试手动组合当作普通环境已接入。

当前普通Viewer环境已接入`NaturalEnvironment`，同一Backend/FrameTransaction生成并消费真实T/MS、Sky/AP/high horizon。表面先写SceneColorTarget，再以一个原兼容融合pass输出真实canvas，仍单次submit。SceneFrameEffect是Scene Worker本地固定调用契约，不跨线程调用。Backend的depth/canvas token与环境color/绑定一起准备后原子采用；失败保持旧画面，迟到清理有界。共享天文算法在`shared/astronomy`，Scene Clock与缓存状态在`render/features/environment/celestial`；真实日月位置不在main逐帧计算。默认/禁用仍原单surface pass，稳定帧无大气compute或重复参数上传。见[大气合成验收](acceptance/atmosphereComposite.md)。

普通日月现由`CelestialEnvironment`拥有稳定程序、当前/候选月图与固定数值地址；`CelestialTargets`归尺寸相关environment record，resize复用程序/月图，clear知识只随真实submit提交。有大气绑定真实日/月层到原兼容大气合成；无大气使用原celestial+兼容display融合，不创建真空LUT。surfaceClear仅是同Worker本地稳定颜色借用，不跨线程。可见地球引用来自实际Globe owner；隐藏时不遮挡，移除边界同步解除引用。原112/192字节参数按真实数字revision更新，不逐帧捕获/JSON/重算存储配置。见[日月集成验收](acceptance/celestialIntegration.md)；日月透射现由AtmosphereCelestialTransmissionPass借用原View保活的T，在一个MRT pass输出两体FP16并保持alpha；透明黑输入只有在输出真实提交清空后才跳过后续空透射。消费者随同record先于View退休，最终合成读取透射层。见[透射验收](acceptance/celestialTransmission.md)。solarBloom、独立Cesium/UE HDR、完整motion和TAA仍未完成。

工具链和三个入口（main、Scene Worker、Resource Worker）已建立并通过框架验证；上面的完整目录树仍包含后续规划文件。下一步按 migrationPlan.md 先迁测试，再逐项恢复已验收功能。

测试按真实生产模块组织，数值对照、Worker/GPU、画质和性能分别记录。工具/诊断不进入正式包。首版通过要求保持在 firstRelease.md，129 层测试继续停止；未采集指标不能填作通过。

中间产物使用 .tmp/.build，交付使用 dist，需保留的测试证据使用 artifacts。依赖和新工程构建已准备；当前未初始化 Git、未改旧工程，也未替换旧正式 Worker。

太阳专用Bloom位于`render/features/postProcess/bloom`：SunBloomRenderer拥有原四段目标/固定参数，SunBloomResources拥有实际程序和绑定。NaturalEnvironment按原body→transmission→Bloom→composite顺序借用同一encoder，一次submit；四段参数地址彼此独立。原solarBloom family现implemented，31语义身份不变；隐藏/裁剪/禁用时选择已准备direct绑定。大气disabled时无消费者的mediumKey不决定结构/ready，enabled时仍保留真实generation条件。Scene17/Resource9，见[太阳Bloom验收](acceptance/solarBloom.md)。独立双HDR、完整MRT/motion及TAA继续迁移。

独立后处理基础由`render/features/postProcess/PostProcessStageContract`、`PostProcessPipeline`和`PostProcessTargetSet`拥有：创建时固定颜色/尺寸/顺序契约，复用已有FrameGraph/Executor及SceneColorTarget；严格last<first才复用同尺寸/格式临时颜色。原encoder/depth只在当前帧借用，原Backend提交接受后结算历史，endFrame清空借用。没有第二资源注册表、rAF或submit。该helper经真实GPU功能验收但尚未替换普通环境融合显示；见[验收](acceptance/postProcessPipeline.md)，不由此声明双HDR/TAA完成。

双HDR数据配置位于`shared/postProcess`，HdrConfiguration只在实际输入变更边界捕获/验证/共享不可变组；render专属`hdr/CesiumHdrSettings`由权威快照派生稳定operator/输入profile，禁止稳定帧轮询旧public getter或normalize。两链参数独立、full replacement与patch分开；还未连接普通API/Scene HDR显示消费者，不宣称配置已应用。每个参数的单位/默认/范围在HdrTypes中，见[配置验收](acceptance/hdrConfiguration.md)。

独立HDR显示消费者现位于`postProcess/hdr/HdrDisplayConsumer`，共用`PostProcessColorPass`的真实native缓存/参数/退休。原64字节native曝光/tone/1gamma与兼容sRGB分开，input借用common HDR，output view同步借用后清空；同帧参数改变后旧地址已用才换地址。参数私有存储在编码失败时也可能已有B，修改前先撤销cache有效性，恢复A必须重写，不能仅用上次成功的A身份决定复用。原540数值和实际故障像素通过；普通HDR合成/影像/公开API还未接此消费者，见[验收](acceptance/cesiumHdrDisplay.md)。

无大气共同HDR现由`postProcess/hdr/HdrCompositeConsumer`输出RGBA32float，原16字节独立surface/Sun/Moon存储补偿/coverage数学保留。configurePhotometry只在实际入口/源变化派生；encode只消费固定vec4。其后真实HdrDisplayConsumer已在原PostProcessPipeline/FrameTransaction中验证单scratch、同encoder/submit、故障恢复及归零。普通几何仍UNORM，接入时必须一起准备/发布匹配的pipeline格式与影像输入profile，不得只改附件，也不得用混合后的pow代替采样输入校正；大气HDR和公开配置还未完成。见[合成验收](acceptance/hdrComposition.md)。

几何格式/profile的准备现已在实际renderer验收：`SurfaceColorFormat`限定presentation与RGBA16float两种角色，模型三变体及Globe共用native/fill程序按实际需求准备。采用只换已有命令pipeline；模型实际当前format参与新加载/镜像配置，Globe真实publication边界为迟到结果选择当前程序。`ImageryColorProfile`属于候选/当前记录，拥有共享16byte gamma及group1；保留MVP group0与material/page group2，取消或撤下后释放。原UNORM/mips在每层混合前执行Cesium gamma，兼容Shader不改，不重载源图。普通公开HDR owner/大气HDR仍待下一切片接入；test-only消费者不是产品公开HDR通过。见[格式与profile验收](acceptance/surfaceColorProfiles.md)。

大气共同HDR现在复用同一个AtmosphereComposite的准备/绑定/512byte参数/退休实现：创建output=hdr时选择原sceneLinear片段和RGBA32float，默认仍融合兼容。线性源直接采样，兼容UNORM变体作一次输入sRGB解码；共同输出排除显示映射和白平衡。AtmosphereHdrProfile只承载配置期已准备的Cesium/UE/physical语义，保留原mode0/1/2/3及独立背景处理，稳定帧无配置校验。输出view仅在同步encode中借用并在所有退出路径清除。普通公开HDR owner/候选采用/resize仍待接入，独立probe不替代该验收；见[大气HDR验收](acceptance/atmosphereHdrComposition.md)。

## 实际时间输入所有权（2026-10-31）

TemporalGeometry只借用原FramePipeline/Backend；前者用base Camera做剔除、private FrameView更新栅格数值，后者在同一个forwardOpaque物理pass写color/motion/surface。Model/Globe/Imagery在真实资源准备及发布处建立group3读者，内容身份不携带GPU或draw引用。当前和待发布extent读者由各feature显式释放，history/姿态/相位只随accepted submit前进。普通Off没有历史目标或额外pass。绑定第四组直接替换原命令，resize清空旧呈现租约，uniform页通过Backend统一注销。见[实际输入验收](acceptance/temporalSurface.md)；公开TAA owner、线性HDR之后/display之前的resolve与完整resize/质量仍待接入。
## Nanite 加载组

主线程的 `SceneAssetLoader` 只保存组身份与读取上限。Scene Worker 的 `ModelCollection` 按组管理 `NaniteLoaderGroup`，每个活跃组有一个 `AssetReadQueue`，首次需要时创建一个 GPU meshopt 解码器和一个细节批调度器。同组 MZTT 段保有各自的可见性、依赖页和驻留状态。根及目录读取和按优先级选出的细节批共用调度额度；细节准备结果按批次顺序交给原有安装流程。移除模型通过其原有取消信号撤销需求，最后一个成员离开后销毁队列持有的资源。

创建加载组沿用场景的 Resource Worker、资源缓存和现有 MZTT GPU 池。旧式 Nanite manifest 保留其既有几何池布局。普通 glTF 与 3D Tiles 在通用加载器中保留独立的输入契约，当前未接入该调度。
