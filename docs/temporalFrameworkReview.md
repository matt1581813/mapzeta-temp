# TAA／时域框架与材质适配：UE 5.9 源码对照

2026-11-16后续状态见[公共时域框架首批实现](temporalFramework.md)：场景TAA框架接入、补缺验收及正式默认Worker验证已完成，并已固化。本文下方保留审核前记录，不代表云或未来功能已经实现。

2026-11-15。状态：源码审阅及下一阶段设计，**不是框架已经实现的声明**。本轮没有修改渲染行为、运行GPU测试或消耗新的测试额度。

同日后续决定：用户要求先建设公共框架并接入现有场景TAA，云、形变和新材质响应按后续功能需要增加。当前实施范围以[公共时域框架首批计划](../.ai/subagents_tasks/2026-11-15/temporal-framework-foundation/task.md)为准：不新增TemporalReconstructionPlan，复用现有后处理计划；后续云优先验证PRO建议的B路线。本文下方四文件及A优先建议保留为审核前设计记录，不作为当前派发依据；UE源码对照事实不变。

## 1. 回到用户原来的要求

此前讨论包括“场景和云的两个历史为什么不能统一”“TAA是否应做成插件式，后续水体如何接入”“参考UE 5.9”。要交付的是不同渲染信号、材质和时域算法之间的明确适配层，不只是让云与现有TAA同时开启。

当前结论：**需要补齐公共框架，但不应为每个物体或每种材质建立一套TAA。** 现有场景TAA、云专用重建和后处理管理可以复用；缺少的是算法策略入口、信号契约、材质时域输出及合成计划之间的完整连接。

此前 `temporalSignalClassification.md` 把“云与无云场景分别重建，再在场景TAA后合成”作为既定方向，这一步定得过早。本次源码确认UE常规云路线不是这个顺序；该方案调整为待验证的替代路线，不能称为UE默认架构。

## 2. 审阅版本与范围

- 本地源码：`D:/ue_code/UE_5.9-preview-source`。
- Build.version：5.9.0，目录为preview源码；不宣称这是已发布的最新稳定版本。
- Git HEAD：`726c6b8ecaf688541ecab4dac2c4829a86afec84`。
- 核对了主TAA/TSR入口、材质输出、velocity写入和消费、透明分层、体积云、水SSR以及Lumen时域入口。没有通读整个UE，也没有重新编译或运行UE。
- 25份UE文件、15份MapZeta文件的实际读取身份保存在 `.ai/.doc/2026-11-15-temporal-framework-review/sourceIndex.json`；此外按调用关系读取了相邻辅助定义。

## 3. UE实际上有三种扩展边界

### 3.1 场景级算法策略

`EMainTAAPassConfig`区分Disabled、Gen4 TAA、TSR、ThirdParty。`PostProcessing.cpp`将同一主场景输入分派到相应实现。

`ITemporalUpscaler`提供第三方算法入口：输入包括SceneColor、SceneDepth、SceneVelocity、TemporalJitterPixels、PreExposure、输出矩形和匹配的PrevHistory；输出是全分辨率颜色和NewHistory。history标识须与算法兼容，不能跨实现盲复用。

这是**替换主场景重建算法**的接口，不是每种材质提供一个TAA回调。内部默认TSR输入比第三方接口更丰富，另含PostDOFTranslucencyResources、FlickeringInputTexture等。不能把第三方接口当作UE内部所有能力的完整列表。

### 3.2 按信号使用专门的累积策略和历史

Gen4的`ETAAPassConfig`包含Main/Upsampling/SuperSampling、SSR、LightShaft、DOF、Hair等配置。同一通用入口可以处理不同信号，但参数、元数据与history不是同一份。

实际例子：单层水SSR调用`AddTemporalAAPass`，设置`ScreenSpaceReflections`配置，使用独立`WaterSSRHistory`，之后才把反射合成到水面。它不是“每个水材质各开一个TAA”。Lumen反射有自己的二阶矩/累计帧数等history，screen-probe gather也有专用重投影路径；这些发生在相应光照阶段。

云使用`FVolumetricRenderTargetViewStateData`保存tracing/reconstruction RT、深度、视图区域、采样相位、前曝光和有效性，独立进行重建。不能用普通表面raw depth历史替代云的代表距离/积分语义。

### 3.3 材质给重建器提供信息

材质参与当前颜色、深度、运动和历史可信度的生成。最终TAA/TSR读取这些屏幕空间输入，不需要逐材质遍历并执行JavaScript回调。

因此应区分：**算法可替换、信号有各自history、材质提交统一的时域信息**。

## 4. UE材质如何适配

| UE入口 | 实际作用 | MapZeta需要对应的合同 |
| --- | --- | --- |
| `GetMaterialPreviousWorldPositionOffset`、`PreviousFrameSwitch` | 在生成velocity时计算前一帧顶点形变；不只使用上一帧模型矩阵 | 允许几何/材质提供previous local position或previous deformation；由渲染对象提供正确前态 |
| `bHasPixelAnimation` | 标记UV/着色动画不能完全由几何velocity解释，影响TSR的着色稳定性判断 | 独立的像素动画信息，不能仅用材质对象是否换引用来推断 |
| `bEnableResponsiveAA` | Gen4路径可用stencil标记responsive像素；当前源码相应分支使用1/4新帧贡献 | 可声明降低历史依赖的策略，不等同于整个物体完全关闭TAA |
| `Temporal Responsiveness`输出 | 逐像素表达运动信息可信程度；源码定义normal/medium/full三级语义 | 材质常量策略与可选逐像素输出；算法必须真正消费，不能只暴露一个无效config |
| `Output Depth and Velocity` | 透明材质可参与velocity/depth pass；另有depth-only生成方式 | 透明覆盖、深度和运动贡献规则；不能把颜色alpha混合方式直接用于motion |
| `TranslucencyPass` | 透明内容可以选择不同的渲染/合成位置 | 明确进入主时域之前、单独透明输入或主时域之后，按真实能力准入 |
| `Motion Vector World Offset (Per-Pixel)` | 修改运动矢量的逐像素偏移输入 | 后续自定义运动扩展点，先定义空间/单位/当前前帧含义，不能随意写UV偏移 |

### UE 5.9的Temporal Responsiveness需特别准确理解

材质节点说明定义：0为正常累积；(0,0.5]为中等程度不匹配、更积极拒绝；(0.5,1]为运动信息完全不可靠、拒绝历史。当前实现将这些区间编码为状态位，并不是任意连续值直接等于history权重。

实际链路已追到：

```text
材质TemporalResponsiveness输出
 → BasePass或VelocityShader
 → Common.ush编码velocity附加位
 → TSRDilateVelocity
 → TSRDecimateHistory的0x20标记
 → TSRRejectShading用0x23/0x30掩码把该位纳入历史拒绝/复活限制
```

不能只搜索独立的`0x20`而漏掉组合掩码消费者。

此节点和MotionVectorWorldOffset在本地头文件中标为Experimental。`r.Velocity.TemporalResponsiveness.Supported`、像素运动偏移支持开关初始值为0，实际还受平台能力和shader permutation条件控制。头文件也明确Nanite/非Nanite支持范围不同。这里确认的是源码合同及实现路径，**没有证明本地所有平台默认启用这些能力**。MapZeta应借鉴语义，不能照抄UE的packed velocity、stencil位或64位原子写入方式。

### 前帧形变比“调TAA参数”更基础

UE的velocity shader分别取得当前/前一帧顶点位置，再分别应用当前/前帧WPO，最后投影为运动。`PreviousFrameSwitch`在编译前帧表达式时选PreviousFrame输入。

例如草摆动、骨骼动画、morph或水面位移，即使模型矩阵不变，顶点也在运动。只传上一帧矩阵仍会产生错误velocity。UV流动、发光动画又可能没有对应几何运动，需要像素动画/响应信息，不能假装几何velocity已经解释所有颜色变化。

## 5. 透明、云、水体的合成位置不能混为一谈

`PostProcessing.cpp`中，主重建入口接收DOF之后、motion blur之前的场景输入。TSR还可以单独接收AfterDOF透明资源，由其内部执行相应组合和着色拒绝。AfterMotionBlur等更晚内容有另一条路线，不自动进入之前的主时域历史。

`DeferredShadingRenderer.cpp`的常规体积云路径先重建VolumetricRenderTarget，再在适当的雾/水体阶段合成到SceneColor，之后才进入PostProcessing中的主TAA/TSR。因而：

```text
UE常规方向：云专用重建 → 线性场景合成 → 主TAA/TSR → 后续显示处理
```

**有独立云history，并不推导出云必定在主TAA之后合成。** 两级处理可能共存，承担不同职责。水体SSR也先做信号专用去噪，再参与场景后处理。

MapZeta接入时优先验证上述UE式顺序，同时保留“主场景重建后单独合成某类内容”的明确扩展点。后者是项目选择，必须证明遮挡、运动和显示空间正确，不能借“避免双重TAA”直接定案。两条路线都需要解释混合像素的历史依据；不能把云front直接覆盖成几何depth，也不能无条件使用背后地表velocity代表云。

## 6. MapZeta当前完成了什么、缺什么

| 能力 | 已有实现 | 本次判定 |
| --- | --- | --- |
| 场景历史与提交事务 | `TemporalHistory`、`TemporalSceneHistory`、`TemporalFrameState` | 已有；保留accepted-submit、设备代际、extent和曝光合同 |
| 静态地形/刚体运动与局部内容变化 | `TemporalSurfaceState`、`TemporalSurfaceShaders` | 已有；不是完整形变/透明材质适配 |
| 材质发布身份 | `TemporalMaterialState`保存geometry/material/composition token | 已有；这是CPU发布连续性，不是UE式逐像素材质时域输出 |
| MRT辅助输入 | color + rg16float motion + rg32float surface | 已有；尚无完整pixelAnimation/response数据通路 |
| 场景TAA算法 | `TemporalResolvePass`、`TemporalDisplayResolve` | 已有；公开mode目前只有off/taa，没有实现TSR策略 |
| 独立云重建 | `clouds/CloudTemporalHistory/Resolve` | 冻结NV组件功能已通过；普通Viewer共存尚未接入 |
| 通用算法/信号适配入口 | 无完整公共策略和信号合同 | 未完成，分类文档不等于实现 |
| 形变材质、透明、像素动画合同 | 当前公开静态opaque模型数据主要是位置、变换和颜色 | 不完整；不能声称草、水、玻璃已经自然兼容 |
| 云与主TAA的组合 | `HdrScenePasses`的TAA仍固定读取commonHdr | 未接通；仅解除云AA限制会绕开cloudHdr |

现有`TemporalSurfaceShaders.vertex`把同一个localPosition交给前帧刚体变换，没有previous deformation入口。现有surface标记表达background/invalid/terrain/rigid前深度，也不能直接当作未来材质策略枚举；须保留现有数值ABI。

## 7. 建议落实的框架结构

### A. 算法策略合同

准备期选择scene的TAA实现，未来再接真实TSR或其他重建器。策略声明支持的分辨率、输入通道、材质提示和history版本，返回已经准备好的编码阶段与输出。不同算法不直接复用不兼容history；不把当前尚未实现的TSR加入可用模式冒充支持。

生命周期统一到prepare/adopt、encode、accepted-submit结算、明确失效、retire；具体GPU对象仍由现有Backend创建/退休。没有第二个设备、rAF、提交队列或每帧Promise/RPC。

### B. 按信号的强类型输入

先连接已有的scene-color和cloud两个真实消费者：

- scene-color：颜色域/预曝光、输入输出extent、current/previous jitter、depth、velocity、有效性/响应信息。
- cloud：颜色、opacity、代表距离及其单位、采样完整性/相位、相机与曝光约定；不强行伪装成表面motion+depth。

公共部分是准备和提交合同、资源身份、诊断/预算；history纹理、拒绝和过滤由信号策略持有。未来SSR/GI实际实现后再加入相应输入，避免一个全是可选字段的万能对象和空实现。

### C. 材质/几何输出合同

几何适配器提供static/rigid/deformed/custom-motion的真实能力及前态；材质提供覆盖、像素动画和normal/responsive/current-only语义。几何运动有效性、内容发布改变、遮挡拒绝与颜色动画需要分开表达。

| 元素 | 应提供的信息 | 使用方式 |
| --- | --- | --- |
| 地形/影像 | 静态位置、LOD/影像发布连续性 | 继续现有场景TAA，改变区域局部拒绝 |
| 普通刚体/普通不透明Nanite | 真实前后变换、可追踪的几何/材质身份 | 普通表面策略，不因Nanite名字另开TAA |
| 草、骨骼、morph | 当前和前帧变形后的顶点、对应coverage | 生成正确motion；masked覆盖与颜色/velocity一致 |
| 流动UV、发光动画 | pixelAnimation；必要时逐像素response或可证明的自定义motion | 不用零几何motion冒充着色稳定 |
| 玻璃/粒子 | alpha/coverage、透明深度与velocity贡献规则、合成阶段 | 不用颜色混合方式平均多层velocity；明确不能表示的多层情况 |
| 水 | 表面形变、材质动画；反射/折射信号另行说明 | 表面与其SSR/GI历史分开，后者在相应feature中处理 |
| 云 | 代表前沿、完整性、体积信号变化 | 云专用策略；动态天气/风场以后仍需真实运动依据 |

配置与能力在材质创建/变更边界验证，帧内使用已准备的数值/绑定，不重新解析策略。主线程只发送可序列化配置；不能把主线程函数当Worker shader hook传过去。自定义shader输出通过引擎的准备/编译边界接入。

### D. 合成计划

语义上独立表达信号重建、场景重建、HDR合成和显示，再由现有PostProcessPipeline决定物理pass。无云的TAA/display融合可以保留；融合条件须满足输入、history写入、颜色域及附件依赖。

不能为每类对象创建一个物理pass，也不能为了保住固定pass数把云RGB写入错误的history。SSR/GI先在所属feature完成专用处理，再提供场景着色输入。扩展“插件式”入口应在策略与信号准备层，不在每个draw中动态查表调用用户回调。

### 建议新增的四份核心文件（尚未创建）

| 建议路径 | 职责 |
| --- | --- |
| `src/shared/materials/TemporalMaterialPolicy.ts` | 可序列化材质策略类型；真实归一化接到材质配置入口 |
| `src/render/features/temporalReconstruction/TemporalSignal.ts` | scene/cloud分立输入及公共frame/输出合同 |
| `src/render/features/temporalReconstruction/TemporalReconstructionStrategy.ts` | 已准备算法/信号策略接口、能力与history兼容性 |
| `src/render/features/temporalReconstruction/TemporalReconstructionPlan.ts` | 将真实策略接入现有PostProcessPipeline，处理组合与融合条件 |

扩展现有TemporalSurfaceState/Pipeline/Shader与HDR owner，不为本任务搬动或拆分现有大文件，不再增加通用HistoryManager或空的water/GI实例。

## 8. MRT与性能约束

新增材质提示需要真实GPU传输，不能只加TS字段。第一候选可评估把**需要提示的变体**的motion从rg16float扩为rgba16float，额外通道保存明确定义的flags/response，保持MRT数量和采样纹理数量不变。它不是免费：每像素多4字节，2560×1440约多14.06MiB，且增加写/读带宽。

若颜色为rgba16float，三个附件存储量合计24B/sample；颜色rgba32float时为32B/sample。实际启用前仍需在设备/管线准备入口核对 `maxColorAttachments`、`maxColorAttachmentBytesPerSample`、格式支持、插值/输出类型及采样绑定预算，不能凭桌面卡假定所有设备兼容。

这只是待比较的数据布局，不在本次审阅中直接改ABI。不占用影像预留的BANK槽位，不偷用surface中已有前深度/有效性编码；现有无提示路径是否保持原格式由实际变体成本与测试决定。稳定帧不新增对象、配置检查、源码拼接、资源注册或同步等待。

## 9. 实施及验收顺序

1. 固定上述合同，把现有场景TAA作为第一个策略接入；无云Off/TAA、Cesium/UE两种HDR及原融合路径保持行为一致。
2. 落实材质信息从配置到WGSL再到resolve的真实通路。用刚体、可控顶点形变、UV/发光动画和透明coverage夹具验证，尤其验证current-only真的拒绝history、响应模式没有全屏失效。
3. 接独立云策略与可选择的合成位置，首先验证UE式顺序；如保留after-scene-temporal路线，必须有画质/运动/遮挡对照依据。不会因为框架接口统一而合并两份history。
4. 验证相机跳变、resize、曝光/HDR切换、准备失败、取消、提交拒绝与恢复。前态按实际accepted-submit推进，不能把未呈现模拟状态当上一帧。
5. GPU先检查真实编译、motion/response/depth输入、history拒绝图、稳定资源和像素结果，再做主屏移动/停止质量与有界性能验证。CPU替身不证明WGSL可编译；保留已发现target保留字事故的教训。

本次只做设计审阅。没有完成以上框架编码，不把现有云组件的22/42/6/64通过当作通用材质适配通过；不追加任何GPU测试。

## 10. 关键源码定位

| 证据 | 本地源码位置 |
| --- | --- |
| 场景算法配置、信号配置 | [TemporalAA.h](D:/ue_code/UE_5.9-preview-source/Engine/Source/Runtime/Renderer/Private/PostProcess/TemporalAA.h:18) |
| 第三方主重建接口及history | [TemporalUpscaler.h](D:/ue_code/UE_5.9-preview-source/Engine/Source/Runtime/Renderer/Public/TemporalUpscaler.h:12) |
| 实际TAA/TSR/第三方分派 | [PostProcessing.cpp](D:/ue_code/UE_5.9-preview-source/Engine/Source/Runtime/Renderer/Private/PostProcess/PostProcessing.cpp:1129) |
| responsive、像素动画与透明选项 | [Material.h](D:/ue_code/UE_5.9-preview-source/Engine/Source/Runtime/Engine/Public/Materials/Material.h:545) |
| 逐像素响应的三级语义 | [MaterialExpressionTemporalResponsivenessOutput.h](D:/ue_code/UE_5.9-preview-source/Engine/Source/Runtime/Engine/Public/Materials/MaterialExpressionTemporalResponsivenessOutput.h:14) |
| 当前/前帧形变生成velocity | [VelocityShader.usf](D:/ue_code/UE_5.9-preview-source/Engine/Shaders/Private/VelocityShader.usf:61) |
| velocity附加位编码 | [Common.ush](D:/ue_code/UE_5.9-preview-source/Engine/Shaders/Private/Common.ush:1809) |
| TSR响应位实际进入拒绝 | [TSRRejectShading.usf](D:/ue_code/UE_5.9-preview-source/Engine/Shaders/Private/TemporalSuperResolution/TSRRejectShading.usf:145) |
| 旧Gen4响应权重 | [TemporalAA.usf](D:/ue_code/UE_5.9-preview-source/Engine/Shaders/Private/TemporalAA.usf:2331) |
| 云合成先于后处理 | [DeferredShadingRenderer.cpp](D:/ue_code/UE_5.9-preview-source/Engine/Source/Runtime/Renderer/Private/DeferredShadingRenderer.cpp:3828) |
| 云独立history | [VolumetricRenderTargetViewStateData.h](D:/ue_code/UE_5.9-preview-source/Engine/Source/Runtime/Renderer/Private/VolumetricRenderTargetViewStateData.h:18) |
| 水SSR使用专用history | [SingleLayerWaterRendering.cpp](D:/ue_code/UE_5.9-preview-source/Engine/Source/Runtime/Renderer/Private/SingleLayerWaterRendering.cpp:1749) |
| 当前MapZeta材质连续性 | [TemporalSurfaceState.ts](../src/render/features/temporalReconstruction/TemporalSurfaceState.ts:25) |
| 当前MapZeta前帧位置入口 | [TemporalSurfaceShaders.ts](../src/render/features/temporalReconstruction/TemporalSurfaceShaders.ts:15) |
| 当前MapZeta固定HDR/TAA连接 | [HdrScenePasses.ts](../src/render/features/postProcess/hdr/HdrScenePasses.ts:438) |
