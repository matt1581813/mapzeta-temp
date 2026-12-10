# 旧 NPVG / Nanite 工程核查与 MapZeta 复用建议

## 2026-11-11 补充：原Web透明排序

只读源码复核确认旧工程已有逐像素链表OIT，以及多来源共享场景级屏幕池/resolve/composite的路径，值得作为MapZeta普通几何与簇几何共用透明模块的主要来源。另有按原命令包围体距离排序的近似分支，不能混同逐像素排序。当前公开层数列表明确为4/8/16/32、默认32；用户记忆中的128层试验尚未找到，不能假称已确认或据此否定其他版本。

当前OIT收集为无背面剔除，与中国尊双面玻璃合同相容，能帮助对照UE实验透明pass的单面缺口；但RGBA8节点、普通/log深度、尾部近似、池溢出及帧内数组/检查不能原样搬入MapZeta。完整源码位置、身份与限制见[透明核查报告](../artifacts/migration/naniteUe/2026-11-11-web-transparency-review/report.md)。此次未修改旧工程或运行新GPU测试。

日期：2026-11-10。范围：阅读旧会话的近期交接信息、当前源码、后续文档、代表性测试和磁盘资产。不是对全部文件的逐行审计，也不是新一轮浏览器或性能验收。旧工程保持只读；本轮未修改产品源码、替换正式 Worker、重建模型或启动 GPU 测试。

## 结论

旧工程已经具备 UE 生成层级、GPU 层级选择、GPU Meshopt 解码、几何数据流送、跨模型驻留与批量间接绘制。应将它作为 MapZeta 簇渲染的主要迁移来源，避免另起一套简化分簇器后再重写这些能力。Three.js r187 继续作为 WebGPU 执行方式的参考；其对象/材质子几何级 LOD 不替代旧 NPVG 的簇层级合同。

迁移的是数据合同、算法和测试。旧 Cesium Model/Overlay 装配、独立的资源调度方式、普通/log 深度及历史试验开关不能原样接入 MapZeta。普通网格与簇网格仍应共用 Scene Worker、相机精度、场景深度、材质/运动输出和 HDR/TAA，保留两条几何执行路径。

## 核实来源及证据边界

- 会话：[Nanite移植 (2)](codex://threads/019f5e75-1fac-7e52-89d8-6747f9d74d28)。近期交接仍以八月问题为主；九月后续记录提供了更晚的实测结果，不能只复述会话末尾数字。
- 旧根目录：`C:/gitcode/web/cesium_webgpu/cesium-1.142`。HEAD 为 `60f077b5ee14e1ebccf0f0df259240f86de594c1`，工作区已有其他改动；核查时 NPVG 源码与 Specs 子目录没有已跟踪 diff。没有回退或修改任何旧文件。
- 核心路径：`packages/engine/Source/Scene/Model/Extensions/Npvg/`，70 个 JS 文件；对应 Specs 目录有 41 个 Spec 文件。数量仅表示目录规模，不表示本轮全部执行或逐行审阅。
- 重点阅读了 Parser/Container、Hierarchy/Shaders、Meshopt 解码、Loader/驻留发布、反馈控制、场景批处理、HZB，以及相应的真实断言。
- 最新旧测试入口：[九段续查](C:/gitcode/web/cesium_webgpu/cesium-1.142/test/npvg-nine-unified-glass-20260919/CONTINUATION.md)、[遮挡缺陷记录](C:/gitcode/web/cesium_webgpu/cesium-1.142/test/npvg-nine-unified-glass-20260919/tasks/2026-09-20/triangleAudit/occlusion/README.md)、[移动/整栋验证](C:/gitcode/web/cesium_webgpu/cesium-1.142/test/npvg-nine-unified-glass-20260919/tasks/2026-09-20/triangleAudit/occlusion/motionValidation/README.md)。其中旧授权、进程和待运行命令属于历史记录，本轮没有恢复执行。
- 本轮磁盘检查、资产数量、哈希及 23 个源码/清单身份见 [核查记录](../artifacts/migration/naniteReference/review-2026-11-10.json)。

## 实际链路与迁移边界

| 旧模块 | 已核实能力 | MapZeta 处理建议 |
| --- | --- | --- |
| `Tools/npvg/buildNpvgAsset.mjs` 及 pipeline | 调用 UE 5.3.2 Shipping BridgeApi 生成层级；压缩元数据、root/detail 数据、container、部署 Pack；约束 root 策略、量化与来源哈希 | 保留为独立离线工具，先消费已有冻结输出，不在浏览器内重造 UE 构建器 |
| `NpvgParser`、`NpvgV3Container`、`NpvgHierarchy` | 显式版本/字节布局、层级 DAG、簇/组/依赖和连续 GPU words | 格式解析与预处理进入 Resource Worker；共享已验证的数值布局，保留 NPVG 输入适配边界 |
| `NpvgMeshoptGpuDecoder`、`NpvgSemanticGpuPageAssembler` | 真实 WGSL 属性/索引解码与语义组装；有 GPU 读回和参考字节/三角绕序断言 | 迁至 Scene Worker 的簇几何模块，用现有 GPU owner 编码。原测试先迁，再改接口 |
| `NpvgGpuHierarchyShaders`、selector/emitter | 按簇误差遍历、请求缺失数据、子依赖未齐时保留父簇、Main/Post 候选复查、间接输出 | 保留算法语义，改用 MapZeta 相机、Reverse-Z、GPU Buffer 和提交合同；不能简化成整模型只选一档 LOD |
| `NpvgGlobalGpuPagePool`、驻留/场景协调器 | 场景共享物理存储、跨模型预算、资源代际、在途帧读保护、异步安装后发布 | 迁移所有权与状态规则；对接现有资源发布、取消和退休机制，不复制另一套 FrameScheduler |
| `NpvgHierarchyFeedbackController` / Runtime | 资源 generation 与 viewSequence 分离，旧反馈不得改动当前选择、请求或拾取 | 保留并迁移回归；重新界定“绘制集合已发布”和“当前需求已完成”，不能只看 pending 数量 |
| `NpvgSceneBatchRenderer`、pulling renderer | 跨资源 arena、间接参数/批次，稳定输入时避免重复 GPU copy | 复用布局与失效思路；按真实资源/材质/代际变化更新，不整类搬入四千行运行时 |
| `NpvgGpuHzb` | 历史深度复制/归约、层级遮挡输入 | 作为算法与故障夹具来源，重新实现场景共用的 Reverse-Z DepthPyramid；原算法有已记录的正确性缺陷 |

以上是迁移建议，不代表这些类已经出现在 MapZeta。NPVG 文档的 Page 指压缩几何数据块，与影像 texture-array 的 Bank、采样槽位或纹理维度无关。

## 不能直接照搬的具体问题

### 深度和 HZB 覆盖

当前旧源码仍保留如下行为：

- `NpvgGpuHzb.js:36` 的缩小采用固定 2×2 **max**；`:70` 的 mip 尺寸向下取整。奇数末行/列可能未覆盖，2560×1440 的后续 mip 也会出现奇数尺寸。
- `NpvgGpuHierarchyShaders.js:685` 的 `sphereOccluded` 使用普通深度/log 深度、`floor(log2())` 选 mip，随后只采矩形四角，没有确认实际覆盖不超过 2×2 texel。
- 同文件 `:789` 的递归遮挡使用 LOD 球加误差；与最终绘制簇的几何边界不是同一概念。

九月独立 GPU 夹具已经证明前两项会误剔除，修正只在隔离候选中验证；当前源码中仍能读到原公式。因此迁移时先保留孔洞、奇数尺寸、全遮挡和露出恢复用例，再实现 Reverse-Z 版本。在本项目近处大、远处小、清深度为 0 的约定下，保守 HZB 应覆盖整个区域并保存最远深度（min），使用相匹配的最近包围体深度和比较方向。还必须处理近平面、深度产生时的投影/抖动、历史有效性，不能仅把 max 换成 min。

### 高频对象与所有权

`NpvgGpuHzb.build():191` 每次执行都会创建输入/输出视图及 BindGroup，各 mip 再次创建。`NpvgHierarchyResourceManager.js:1568` 把 HZB 放在资产资源中，Runtime `:2608` 从该资源构建。这里可以确认旧代码有重复创建路径；本轮没有测量它占多少帧时间，也不能声称每帧必然为九模型各构建一次。

MapZeta 需要场景级深度/HZB 所有者，按附件身份、尺寸和代际准备并复用视图/绑定。已有内部类型和配置在入口验证，不能把旧 build 内的稳定尺寸检查机械搬到逐帧路径。必要的代际、取消、失效和释放判断继续保留。

旧驻留器还存在批次 GPU 完成后再验证解码状态/发布驻留的逻辑（`NpvgGpuPageResidencyManager.js:5162`、`:5253`）。这不是所有帧都必须等待的依据，也不是可以无条件删除的等待。迁移时应把实际上传批次的完成、失败回滚与发布接到现有所有者，避免新增逐帧 `onSubmittedWorkDone()` 或另一套提交循环。

### 加载完成、父级覆盖和透明

- 九月文档记录：到屋顶时底部细节被跨资源淘汰，返回时重新安装；`pending=0` 时仍可能有未发布 cut 和需求确认，不能表示画面完整。
- 下载与 CPU 解码许可分离的修复已经存在于 `NpvgLoader._decodeScheduledPackPage` 和驻留器 Pack 请求分支。不要重新把慢网络放入 CPU 解码并发许可中。
- 旧视角 drain 阻塞新反馈、预算推进使反馈过期都有回归记录；不是单纯加并发即可解决。
- BLEND 几何使用叶级详细数据及零几何 routing root。它没有不透明简化父簇那样的可见兜底。完整玻璃不能靠“根已经加载”保证。
- 原子追加的 tuple 顺序可以改变透明混合及同深度覆盖颜色；选择集合正确不等于画面相同。旧固定排序试验是诊断，不是已验收的通用透明算法。
- 最终几何球遮挡候选在受控整栋静态对照有收益，但默认 LOD 历史与快速切层视觉未通过。本轮不将其标为已可直接合入的优化。

旧 Pack 缓存实验虽然降低部分加载计时，却使快速切层的视觉门槛未通过，后来撤回。不能只凭缓存收益恢复它；MapZeta 的通用缓存需保留自己的失效、生命周期和回归合同。

## 可继续使用的真实测试资产

九段配对清单均在旧目录 `test/npvg-nine-unified-glass-20260919/`：

- 普通 GLB：`glb/glb.manifest.json`，实际输入位于 `inputs/`。
- 簇版本：`npvg/npvg.manifest.json`，每段的 packed GLB、Pack manifest、startup 和数据都在 `npvg/models/`。
- 这是保留源结构的九段重建，不是已删除的八月 source-only 合并诊断。

| 模型 | 普通 GLB 字节 | primitive / BLEND 数 | 几何 Page 数 | Pack 数 |
| --- | ---: | ---: | ---: | ---: |
| bottom | 468,848,152 | 8 / 2 | 2,909 | 771 |
| top | 423,819,520 | 12,482 / 2,675 | 2,710 | 843 |
| 01 | 633,990,748 | 5,784 / 1,408 | 3,852 | 1,145 |
| 02 | 545,761,108 | 5,545 / 1,408 | 3,306 | 982 |
| 03 | 619,734,392 | 6,766 / 1,664 | 3,756 | 1,117 |
| 04 | 585,720,684 | 6,742 / 1,664 | 3,524 | 1,039 |
| 05 | 644,632,540 | 7,711 / 1,920 | 3,865 | 1,142 |
| 06 | 546,265,604 | 6,646 / 1,664 | 3,278 | 961 |
| 07 | 633,274,512 | 7,600 / 1,920 | 3,792 | 1,135 |

这里统计的是 GLB mesh primitive 定义，不能当场景实例数、当前可见簇或单帧绘制三角数。普通 GLB 总计 5,102,047,260 字节；压缩 Pack 合计 2,003,180,230 字节，另有清单、startup 和约 32.7 MB 的 packed GLB 元数据。这些是磁盘/传输量，不是运行显存。

本轮检查了全部 9,135 个 Pack 和 36 个 startup 的存在性及长度；36 个 startup、9 个原始 packed GLB、9 个 Pack manifest 的 SHA256 均与记录匹配。七个米制 placement 包装 GLB 另记录实际 SHA。普通与 packed 的材质 JSON 九组相等，但不表示两条渲染链已经视觉等价。**没有重新哈希全部 Pack 或 5.10 GB 普通 GLB，也没有重新解码验证几何。**

本机当前 Shipping BridgeApi 哈希为 `11da7fcb0f9011c5c7da5fe7dd2ac8729ca61b8577c6a278a79a29518e4a6e96`，与本轮检查的九月 bottom 冻结构建配置匹配。八月文档的工具漂移问题不能直接外推为九月该基线仍不匹配；本轮没有执行重建。

使用时必须保留两个区别：

1. 01–07 普通 GLB 清单外乘 0.3048，NPVG 对应条目已加米制包装，不能再乘一次。保留所有原节点变换；bottom 自身也有缩放节点，不能凭清单 `scale=1` 删除它。`UNREAL_XZY_METERS` 与当前 glTF→地理局部轴变换需按数据来源分别适配，再接 Float64 / high-low 合同。
2. packed GLB 是 NPVG 元数据/部署入口，其普通 geometry 可能是极小占位数据。普通渲染对照必须使用 `inputs/` 的完整原模型，不能关闭 NPVG 后拿 packed GLB 作基线。

### 小型夹具

旧 `Specs/Data/Models/NPVG/` 留有 DeferredTriangle、FeatureQuantized、MultiLevel、V2UnitSquare。它们是 V1/V2 格式，并非九段 V3 Pack 资产；MultiLevel、UnitSquare 还带贴图，不能宣称当前 MapZeta 简单 glTF 加载器已能直接打开。

更适合先迁的机制测试包括：

- `NpvgMeshoptGpuDecoderSpec.js:381`：真实 Meshopt 压缩输入→真实 GPU 解码→字节及三角绕序比较；其他用例覆盖索引宽度和顶点格式。
- `NpvgSceneBatchRendererSpec.js:2535`：九资源第二次稳定 prepare 不增加 copy/dispatch。此项用 FakeBackend，是生命周期/失效单元断言，不是 GPU 性能结果。
- `NpvgHierarchyFeedbackControllerSpec.js:654`：过期发布反馈不得更新 picker、draw 或页请求。
- `triangleAudit/occlusion/runHzbCoverage.mjs` 与 `motionValidation/runPostReveal.mjs`：孔洞/奇数 mip、Main/Post 露出、细节缺失时恢复父簇的原硬件夹具。

## 对 MapZeta 目录及实施顺序的调整建议

沿用 main/render/resource/shared 边界。以下路径是候选职责，尚未创建空实现：

| 位置 | 职责 |
| --- | --- |
| `src/shared/geometry/` | 普通/簇几何身份、实例/材质映射、簇层级数值布局和协议 |
| `src/resource/loaders/npvg/` | NPVG 容器/Pack 解析、传输与 CPU 解压，复用通用缓存；向 Scene Worker 交付有界数据 |
| `src/render/geometry/cluster/` | GPU Meshopt 解码、驻留、层级选择、可见簇/间接绘制；专用 WGSL 放本目录 shaders |
| `src/render/visibility/` | 场景级 Primitive 可见性与共享 Reverse-Z DepthPyramid；普通对象到 Primitive，簇对象继续细分 |
| 现有 `ModelCollection` / `FramePipeline` / surface 合同 | 两种几何加入同一帧，复用相机、材质输出、motion、深度及 HDR/TAA；不新增 Worker 或 GPU owner |

普通地形、GLB、3D Tiles 不因使用同一场景而被强制转成簇。透明材质归属表面/透明渲染合同，LOD 留在几何选择中；只有符合规则的不透明/裁剪表面能充当遮挡深度。

建议先闭合“普通静态模型 + 一份 NPVG”的共存切片，再接地形的 GPU 高密度构网。这是发现已有 NPVG 实现之后对原地形优先草案的调整建议，尚未代替用户批准的实施范围。

1. **先迁回归和共同合同。** 保留原断言，接真实 Scene Worker GPU，验证解码、父子覆盖、取消/资源代际、Reverse-Z HZB 孔洞/露出和高低位坐标。测试从小数据开始，不为接入夹具顺手承诺支持全部 V1/V2 历史格式。
2. **完成普通/簇共存的最小场景。** 两个方向互相遮挡、相机移动/瞬移/正交、resize、TAA 抖动和运动输出均需检查。仍沿用已有语义 pass；若 Main/HZB/Post 依赖需要物理 pass，明确输入输出后再加入。
3. **单段实景。** 从 bottom 开始，先验收明确限定的不透明路径；如果使用材质筛选，它只是诊断，不能叫完整资产通过。当前 `GltfAsset.ts:120` 明确不支持透明/材质扩展，需要相应能力就绪后才能做完整普通 GLB 对照。不得删除玻璃或吞掉不支持项冒充加载成功。
4. **完整九段回归。** 材质合同就绪后，使用原九段及单位/相机；覆盖屋顶→底部、旧视角请求舍弃、跨模型淘汰、根/玻璃覆盖、pending cut 发布和恢复。再做有界全分辨率性能对照，不先重启大规模长测。
5. **地形接入。** Terrain-RGB 在 GPU 构网并产生符合共同几何合同的数据，保留接边、法线、裙边和跨 LOD 覆盖验证。旧 NPVG 支持模型层级不等于已经提供高度场 GPU 三角化。

本轮结果是可复用来源、具体迁移风险和测试输入已核实。MapZeta 尚未接入 NPVG、簇渲染或共同遮挡；没有新的 FPS、GC、显存或 GPU 性能通过结论。
