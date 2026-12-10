# 场景遮挡剔除首版 · 2026-12-07

Scene Worker 的 WebGPUBackend 按视图持有一份 OcclusionPass。普通 glTF primitive 使用本帧已绘不透明表面的深度，MZTT 玻璃使用完整不透明表面的深度。玻璃合成后走主 TAA。视锥、地平线、LOD 选择和资源驻留由各自原有阶段负责。投影与真实栅格化一致，包括 TAA 抖动。

九段中国尊的 MZTT 不透明根簇和细节簇已接入逐簇遮挡。统计从已选中且已驻留的 GPU 绘制清单开始，按放置实例计数。地形 Nanite 和旧式索引绘制回退路径不在本轮范围。

MZTT 根和细节的簇玻璃按整段测试。每个可见段使用覆盖全段的世界包围球，根和细节批次分别写自己的 indirect 实例数。整段全遮时置零，部分被挡时保留该段原候选。GPU 保留原始选择结果。

普通静态不透明 glTF 按放置后的每个 primitive 测试。在原绘制顺序中，Nanite 不透明表面和直接绘制的前缀先写深度。缺少其他深度来源时，首个 primitive 直接绘制。随后构建 HZB，以模型实例为批次，在 GPU 写入各 primitive 的 `drawIndexedIndirect` 参数。绘制其余 primitive 时载入已有颜色、深度和 TAA 附件。后画的不透明物仍参与逐像素深度测试，可为后续玻璃提供遮挡。地形瓦片和 Nanite 地形作为被剔除对象尚未接入。

## 深度约定与成本

从本帧不透明 depth32float 构建 R32Float 最近四分之一边长起步的 mip 链，以 Reverse-Z 最小值保留区域最远深度。每个目标 texel 归约完整覆盖范围，包括奇数尺寸的边缘和部分重叠 texel。被测物用包围球外接立方体投影的屏幕范围和最近深度；跨近平面时保留。选择覆盖不超过 2×2 texel 的层级，只有全部区域严格遮挡才剔除。玻璃不提供遮挡深度。

2560×1440 时第一层为 640×360，后续缩小到 1×1，每次生成共 10 次归约 dispatch。普通 primitive 和玻璃在同一帧都参与剔除时，会用同一纹理分别构建前缀深度和最终不透明深度。普通模型每个参与实例一次间接参数 dispatch，玻璃每个参与的根或细节批次一次。原帧编码器统一提交。GPU 读回只用于验收，本轮没有测量 FPS 收益。

## 验证

- 原生 Worker 测试命令为 `npm run test:occlusion`。65×37 的真实 WebGPU 深度附件覆盖全遮、深度相等、候选在前、近平面保留标志、中心孔、末行末列单像素孔、重新遮挡和下一帧移除遮挡。
- 正式 Viewer，九段中国尊、普通 glTF 不透明遮挡墙、2560×1440、HDR/TAA。GPU 读回首帧 3993 个被选中的玻璃簇可绘制；全遮后为 0；相机转至反面第一帧为 3993；转回第一帧为 0；撤墙后为 3993。未发生资源重新选择才能恢复的等待。本次仅在测试夹具中读取间接参数。
- 初轮夹具发现 WGSL 的坐标构造类型错误，修复后通过原生编译。局部遮挡的方盒曾以为能挡住全部包围体，实测 4395 个候选保留 3534；作为不利样本保留。全遮挡场景改用足够宽的定向墙。
- 场景提交和 Pass 定义相关单测共 109 项通过。

[正式 Viewer 读回](D:/aitmp/mapzeta-nanite/occlusion-pass-1796611176613/final/new-result.json) · [原生深度与间接参数用例](D:/aitmp/mapzeta-nanite/occlusion-pass-1796611176613/native.log) · [局部遮挡原始结果](D:/aitmp/mapzeta-nanite/occlusion-pass-1796611176613/wall/new-result.json)

## 普通 glTF 的首帧恢复

正式 Viewer 加载九段中国尊，确认九段全部驻留。在 NVIDIA 原生 WebGPU 上，以 2560×1440、Unreal HDR 和 TAA 输出，验证两组各 8 个连续提交。每次从同一个命令编码器读取 indexed indirect 参数和最终呈现纹理的 2560×128 横带。像素数为横带内已知标记颜色的像素数。相机位姿在该次 Scene Worker 帧开始时生效。

| 遮挡关系 | 被挡末帧 | 转到另一侧的首帧 | 转回首帧 |
| --- | --- | --- | --- |
| 中国尊不透明塔身挡普通 glTF 品红标记 | #805，0 像素 | #806，30 像素 | #808，0 像素 |
| 普通 glTF 墙挡另一个 glTF 的红色 primitive | #897，0 像素 | #898，6,037 像素 | #900，0 像素 |
| 同一个 glTF 的绿色 primitive | #897，4,145 像素 | #898，4,019 像素 | #900，4,026 像素 |

两次反遮挡中，被测 primitive 的间接实例数都在首帧从 0 变为 1。绿色 primitive 的实例数始终为 1。浏览器、Viewer 和失败请求计数均为零。原生计算测试另覆盖深度相等、近平面和单像素孔洞，并检查每个 indexed indirect 记录的五个字段。

[原始读回](D:/aitmp/mapzeta-nanite/gltf-primitive-occlusion-1796612548238/final/new-result.json) · [逐帧断言结果](D:/aitmp/mapzeta-nanite/gltf-primitive-occlusion-1796612548238/final/summary.json) · [呈现纹理裁剪对照](D:/aitmp/mapzeta-nanite/gltf-primitive-occlusion-1796612548238/final/first-frame.png)

连续绕墙对照使用同一台 Viewer、同一组九段和同一 glTF。相机先在 45° 静止 12 帧，再每个提交移动 1° 至 85°。一条轨迹启用 primitive 剔除，另一条对照轨迹直接绘制。两条轨迹各 52 帧，红色 primitive 的可见/不可见结果逐帧相同，绿色 primitive 全程可见。GPU 在 51° 放行红色 primitive，其后几帧仍由墙的深度挡住。两条轨迹都在 58° 首次出现红色，首帧均为 1,614 像素。即使有保守包围体和 TAA，测试轨迹上的显示延后仍为 0 帧。[连续绕行对照原始逐帧结果](D:/aitmp/mapzeta-nanite/gltf-primitive-occlusion-1796612548238/orbit/new-result.json)

类型检查、构建、普通 glTF 像素验收、原生遮挡、TAA resolve 和 coverage 均通过。另运行 116 项关联单测，113 项通过，3 项依赖的旧版 full03 外部 catalog 缺失，未执行到业务断言。[单测日志](D:/aitmp/mapzeta-nanite/gltf-primitive-occlusion-1796612548238/unit.log)

## UE 对应位置

### MZTT 不透明簇的同帧复核

UE 在 Nanite 主阶段之后从栅格深度生成 HZB，再复核遮挡候选，绘制本帧露出的几何。MapZeta 使用上一轮可见簇来预绘本帧深度。GPU 重新分组时用放置实例内的持久簇号重新对应，新进入的候选中约四分之一可参与预绘。根和细节均使用本帧真实三角形和栅格投影。随后从同帧 HZB 对全部已选不透明簇做保守测试，按原有桶内顺序压紧可见引用，再执行原来的颜色绘制，使深度相等表面保持原绘制顺序。玻璃走原有透明通道。[UE 主阶段、HZB 与复核](D:/ue_code/UE_5.9-preview-source/Engine/Source/Runtime/Renderer/Private/Nanite/NaniteCullRaster.cpp:7104)

本地包围盒从选中簇的已安装顶点与索引生成，选簇重排时更新。GPU 按八个角点投影取得覆盖范围，跨近裁面时放行。历史可见性只决定哪些簇先贡献遮挡深度。即使上一帧被完全挡住，本帧也能直接复核。旧设备或超出单个包围盒存储绑定容量的批次沿用直接绘制。

#### 九段中国尊实测

NVIDIA Lovelace，2560×1440，Unreal HDR 与 TAA 开启。九段全部驻留，轨迹包含 11 个连续提交、每帧 1° 的绕行和两次大角度转向。每帧记录每个不透明桶的候选、深度种子及最终绘制引用。同一个命令编码器另外强制绘制同一份完整候选，使用相同相机、当帧 TAA 抖动、附件格式和绘制顺序。逐像素对照覆盖整个输出尺寸。下表的“双阶段均跳过”按两份实际绘制清单的并集计算。

| 场景和提交 | 不透明候选 | 跳过颜色绘制 | 深度与颜色均跳过 | 上帧被剔除、本帧实际出现在像素中的簇 |
| --- | ---: | ---: | ---: | ---: |
| 45° 静止，#791 | 21,663 | 4,495 | 4,344 | 0 |
| 46° 至 50°，#792–796，每帧范围 | 21,663 | 4,450–4,598 | 4,297–4,413 | 五帧累计 4 次 |
| 50° 转到 135°，首帧 #797 | 21,657 | 4,245 | 879 | 836 |
| 136° 转回 45°，首帧 #799 | 21,645 | 4,242 | 758 | 872 |

每一帧的不透明簇 ID、主不透明颜色和主深度，与全绘对照的差异都是 0 像素。簇 ID 使用放置身份、桶与实际首索引，在参考图上确实写出像素才算重新显露。以上颜色指玻璃与时间后处理之前的主不透明附件。浏览器、Viewer 和请求错误为零。此轮没有计量 GPU 净耗时。在 #797，深度与颜色各提交了 17,059 和 17,412 个簇实例，关闭该机制时仅在颜色通道提交 21,657 个。两类绘制单价不同。

首轮测试曾用三角形数量选择重排后的深度种子，连续移动时两阶段都跳过的簇仅有 17 个。最终版按持久簇号沿用可见结果。最初的深度参考只重放了标记簇，后续改为重放完整正式不透明绘制。正式表面在使用种子深度生成 HZB 后重新清深度。原生小场景还验证了 131 个簇跨工作组扫描块的保序压紧、重排和下一帧恢复，三步可见数量为 65、65、131。113 项帧图与后端单测、普通 glTF、TAA coverage 和 resolve 均通过。

[逐帧计数](D:/aitmp/mapzeta-nanite/opaque-cluster-1796613743203/summary.json) · [完整读回与簇身份](D:/aitmp/mapzeta-nanite/opaque-cluster-1796613743203/new-result.json) · [首轮不利结果](D:/aitmp/mapzeta-nanite/opaque-cluster-1796613743203/dense-depth-seed-result.json) · [运行夹具](D:/aitmp/mapzeta-nanite/opaque-cluster-1796613743203/run.mjs) · [原生回归](D:/aitmp/mapzeta-nanite/opaque-cluster-1796613743203/occlusion.log)

### 普通 primitive 与整段玻璃

UE 5.9 本机源码中，普通 primitive 在 SceneVisibility 层参与遮挡判断，查询方式与运行配置有关。DeferredShadingRenderer 按视图准备 HZB。Nanite 自身在 CullRaster 内做实例、层级和簇筛选。启用两阶段遮挡时，主阶段参考历史 HZB，主阶段栅格化后生成 HZB，再复核暂时被挡的候选。MapZeta 普通 glTF 和 MZTT 玻璃目前都使用本帧已经画出的不透明深度。

[UE 场景 HZB](D:/ue_code/UE_5.9-preview-source/Engine/Source/Runtime/Renderer/Private/DeferredShadingRenderer.cpp:575) · [普通 primitive 遮挡](D:/ue_code/UE_5.9-preview-source/Engine/Source/Runtime/Renderer/Private/SceneVisibility.cpp:2767) · [Nanite 主阶段与复核阶段](D:/ue_code/UE_5.9-preview-source/Engine/Source/Runtime/Renderer/Private/Nanite/NaniteCullRaster.cpp:7091)

