# MapZeta 低空体积云（`low3d`）架构、粗云底座与开源参考路线 — Carbon 独立审核任务书

- **日期**：2026-12-19
- **审核分支**：`feat/low3d-cloud-carbon-review`
- **审核对象**：MapZeta 低空体积云 `low3d` 管线（Sprint 1 + Sprint 2 粗云底座、`plume` vs `fluid` 双宏观生成器）及 12 个开源参考项目的吸收/否决策略
- **当前阶段**：**仅专注低空云（`midCloudEnabled: false, highCloudEnabled: false`）**，先锁死**粗云大形与气象物理自洽性（`low3dDetail=0`）**；待审核拍板粗云底座后，下一阶段才启动大（`Cumulus Congestus`）/ 中（`Cumulus Mediocris`）/ 小（`Cumulus Humilis`）三类云的 5 版细雕。

---

## 0. 给 Carbon 的审核指令（可直接作为审核 Prompt）

> 请你以**苛刻、独立、零客套**的图形学与大气渲染架构师视角，对当前分支 `feat/low3d-cloud-carbon-review` 中的 `low3d` 低空体积云方案进行全面审查。
>
> **审核要求**：
> 1. **禁止夸奖与和稀泥**，直接指出代码、数学、气象物理假设、多尺度（地面仰视 → 2–4 km 平飞 → 15 km 俯视 → 未来 100 km/地球轨道）过渡以及性能/显存上的真实隐患。
> 2. **必须结合源码与实机白模截图审查**：先读本文档与同目录 5 张实机截图，再直接核对第 2 节列出的 WGSL / TS 源码，以及第 5 节的 12 个开源项目参考笔记（重点含 `3merillon/Solar-System` 与 `maxliebscher/AllWeatherJS`）。
> 3. **禁止重复推荐第 4 节已实测否决的路线**（除非你能证明其否决前提有误并给出全新解法）。
> 4. 请逐项回答第 6 节的 **7 个核心审核问题**，并按第 7 节格式给出可执行裁决与整改优先级（P0 / P1 / P2）。

---

## 1. MapZeta 硬性约束与质量红线

1. **真实地球与高精度**：6,371 km 真地球椭球，CPU 双精度 + GPU 观察者相对高精度（禁止 42 km 假地球半径或 `length(worldPos) - R` 粗糙相减），统一 Reverse-Z（禁止 log depth）。
2. **线程与资源红线**：Scene Worker 独占 WebGPU / rAF / `queue.submit`；`low3d` 步进 pass 采样纹理槽位硬锁定 **独立 `7/16`、主场景 `8/16`**，现有 `v1`/`v2` 管线与全部 34+ 单元/契约测试必须保持 100% 通过。
3. **物理真实性红线**：任何标榜“物理”的宏观云生成器，**必须严格一一对应真实可观测的低空气象天气**——不得用 2D Voronoi 脊线、高空波纹/网眼（*Altocumulus*）或平铺假云毯冒充低空物理对流云。
4. **性能目标**：2560×1440 / 1920×1080 实时持续渲染；当前实测 `low3d` 粗云白模（`low3dDetail=0`）`1.07–3.00 ms`，全细节版 `6.1–10.6 ms`（后续仍需继续压帧时）。

---

## 2. 当前已实现架构与源码索引

### 2.1 `low3d` 核心流水线（4 级环形 48 m 3D 缓存 + 32³ Brick DDA + 128³ Eddington 光照）

| 模块 | 文件路径 | 职责说明 |
| --- | --- | --- |
| 契约与气象预设 | [LowCloudContracts.ts](../../src/render/features/volume/unifiedClouds/lowCloud/LowCloudContracts.ts) | 4 级环形级联几何（L0 `48 m` → L3 `1600 m`）、`Low3DMacroModel = 'plume' \| 'fluid'`、`Low3DRealismMode = 'physical' \| 'cinematic'`、6 种 WMO 低云预设（大/中/小积云高度阶梯：`Humilis 280–520 m`、`Mediocris 880–1350 m`、`Congestus 1950–2700 m`、`Stratocumulus`、`CumulusRadiatus`、`StratusOvercast`）。 |
| 3D 缓存与烘焙调度 | [LowCloudVolumeCache.ts](../../src/render/features/volume/unifiedClouds/cache/LowCloudVolumeCache.ts) | 管理 `256×256×256 rgba8unorm` 场缓存、`128×128×128` Eddington 漫散射光照缓存、`32³` 保守 Brick 掩码、双代锚点与逐帧分摊刷新。 |
| 渲染器与管线装配 | [UnifiedCloudRenderer.ts](../../src/render/features/volume/unifiedClouds/UnifiedCloudRenderer.ts) · [CloudPipelineLibrary.ts](../../src/render/features/volume/unifiedClouds/core/CloudPipelineLibrary.ts) · [CloudAssetBaker.ts](../../src/render/features/volume/unifiedClouds/core/CloudAssetBaker.ts) | `low3d` 渲染主控、纹理槽位契约守卫（`7/16` / `8/16`）、GPU 烘焙 `128³` 球穹 Worley + 拉丝细节纹理 `ucLow3dNoise128`。 |
| 公共气象与哈希 | [unifiedCloudLow3DCommon.wgsl](../../src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DCommon.wgsl) | 与 CPU 逐比特一致的哈希、`lcDomeWorley3` 球穹 3D Worley、**`lcWeatherPlume`（模型 0）** 与 **`lcWeatherFluid`（模型 1）**。 |
| 2D 环境场烘焙 | [unifiedCloudLow3DEnvBake.wgsl](../../src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DEnvBake.wgsl) | 按 `lcMacroModel()` 烘焙 4 级 2D 气象场至 `ucLow3dEnvTex`。 |
| 热泡点过程烘焙 | [unifiedCloudLow3DPlumeBake.wgsl](../../src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DPlumeBake.wgsl) | 仅 `macroModel == plume` 执行 Neyman-Scott 聚簇热泡分桶（每 Tile ≤16）；`fluid` 模式下直接跳过（`0.0 ms`）。 |
| 3D 体积场烘焙 | [unifiedCloudLow3DFieldBake.wgsl](../../src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DFieldBake.wgsl) | `macroModel == 0` 执行多叶热泡叠加 + 3D 域扭曲；`macroModel == 1` 执行 `lcBakeFluidField`（连续 3D Perlin-Worley 流体场，零 metaball）。 |
| 保守空域 Brick 归约 | [unifiedCloudLow3DBrickReduce.wgsl](../../src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DBrickReduce.wgsl) | 带 `-115 m` 雕刻保护带归约 `32³` 64-bit 子砖掩码，支持大步长空域 DDA 跳过。 |
| 光照缓存烘焙 | [unifiedCloudLow3DLightBake.wgsl](../../src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DLightBake.wgsl) | `128³` 3D 光照缓存，使用 Eddington 保守漫散射透射率 `1 / (1 + 0.13 * tau)` 修复夕阳云底死黑。 |
| 主步进与着色 | [unifiedCloudLow3DMarch.wgsl](../../src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DMarch.wgsl) | 级联过渡、保守 Brick DDA 跳空、`lcSculpt` / `lcSculptFast`（当前粗云审核用 `low3dDetail=0` 关闭细节）、近距微鼓包斜率阴影。 |
| 单元测试与契约 | [LowCloudContracts.test.ts](../../tests/render/volume/unifiedClouds/LowCloudContracts.test.ts) | 含哈希逐比特一致性、非锥形与真悬挑检验、槽位预算锁死、WMO 高度单调性等契约测试（全 34 项 `unifiedClouds` 测试均绿）。 |
| 独立实验台 | [tools/unifiedCloudLab/main.ts](../../tools/unifiedCloudLab/main.ts) · [sceneWorker.ts](../../tools/unifiedCloudLab/sceneWorker.ts) | 独立 WebGPU 实验台，支持 URL 参数即时切换管线、宏模型、细节强度与物理/视觉模式。 |

### 2.2 可复现验证与实机交互命令

```powershell
# 1. WGSL 保留字检查 + 单元测试 + 类型检查
npm run check:wgsl
npm run test:wgsl
npm run typecheck

# 2. 构建并运行统一云 34 项单元与契约测试
npx esbuild tests/render/volume/unifiedClouds/LowCloudContracts.test.ts tests/render/volume/unifiedClouds/CloudClipmapGeometry.test.ts tests/render/volume/unifiedClouds/CloudPhase1Contracts.test.ts tests/render/volume/unifiedClouds/CloudPhase2Contracts.test.ts tests/render/volume/unifiedClouds/CloudStateSource.test.ts tests/shared/UnifiedCloudOptions.test.ts --bundle --platform=node --format=esm --loader:.wgsl=text --outdir=.tmp/.build/test-unified-clouds
node --test .tmp/.build/test-unified-clouds/render/volume/unifiedClouds/LowCloudContracts.test.js .tmp/.build/test-unified-clouds/render/volume/unifiedClouds/CloudClipmapGeometry.test.js .tmp/.build/test-unified-clouds/render/volume/unifiedClouds/CloudPhase1Contracts.test.js .tmp/.build/test-unified-clouds/render/volume/unifiedClouds/CloudPhase2Contracts.test.js .tmp/.build/test-unified-clouds/render/volume/unifiedClouds/CloudStateSource.test.js .tmp/.build/test-unified-clouds/shared/UnifiedCloudOptions.test.js

# 3. 构建并启动独立 WebGPU CloudLab
node tools/unifiedCloudLab/build.mjs
python tools/unifiedCloudLab/serve.py 41908
```

实机 URL（关闭细雕，纯审粗云大形）：
- `fluid`（锋面与海洋连续云带）：`http://127.0.0.1:41908/?pipeline=low3d&low3dDebug=full&low3dDetail=0&low3dMacro=fluid`
- `plume`（物理热对流积云）：`http://127.0.0.1:41908/?pipeline=low3d&low3dDebug=full&low3dDetail=0&low3dMacro=plume&low3dMode=physical`
- `plume`（视觉连片云海）：`http://127.0.0.1:41908/?pipeline=low3d&low3dDebug=full&low3dDetail=0&low3dMacro=plume&low3dMode=cinematic`

---

## 3. 待裁决的两条粗云路线与实机白模对比（含已知缺陷自曝）

以下全部截图均为 **1920×1080 真实 WebGPU 渲染、`low3dDetail=0`（零高频雕琢白模）**、同机位（上排 15/12 km 俯视、中排 4.2/2.6/2.0 km 平飞、下排地面仰视；三列对应 大 `Congestus` / 中 `Mediocris` / 小 `Humilis`）：

### 方案 1 · `fluid`（连续 3D 流体场，Tailfin + Gonchar 路线）
- **对应天气**：天气尺度锋面云带与海洋边界层气团（`Stratocumulus` 连片海湾云被 → `Congestus` 锋面隆起对流山脊 → `Mediocris` 冷锋后破碎海洋云带 → `Humilis` 浅薄破碎沿海云块）。
- **实机截图**：
  - 9 视角总览：[fluid_9pack.jpg](low3dCarbonReview/fluid_9pack.jpg)
  - 4.2 km 夕阳平飞浓积云：[fluid_flight_4200m_congestus.jpg](low3dCarbonReview/fluid_flight_4200m_congestus.jpg)
  - 12 km 海洋层积云：[fluid_stratocumulus_12km.jpg](low3dCarbonReview/fluid_stratocumulus_12km.jpg)
- **已暴露缺陷（需 Carbon 审查根因与修复优先级）**：
  1. **俯视白模等高线波纹**：15 km 俯视平缓云顶能看到轻微木纹/等高线涟漪（根因疑似 `ucLow3dFieldTex` 8-bit `rgba8unorm` 距离场量化 + `128³` 粗光照 Z 切片 + 无细节噪声遮蔽）。
  2. **平坦层积云下可见 L0/L1 级联接缝**：`fluid_stratocumulus_12km.jpg` 底部中央在完全平坦的白模上能隐约看到级联过渡边线。
  3. **地面仰视单团耸立感偏弱**：相较 `plume`，地面仰视偏横向铺展，单朵孤立积云的垂直雕塑感需要靠后续细雕与 $h^2$ 风切变/云腹雕刻补足。

### 方案 2 · `plume`（点过程 Neyman-Scott 3D 多叶热泡叠加）
- **对应天气**：午后陆地/海岛热对流积云群（清晰独立云团与干净蓝天间隔；`physical` 模式对流积云 `slabWeight = 0` 无假云毯，`cinematic` 模式叠加大尺度连片云海）。
- **实机截图**：
  - 物理优先 9 视角：[plume_physical_9pack.jpg](low3dCarbonReview/plume_physical_9pack.jpg)
  - 视觉优先 9 视角：[plume_cinematic_9pack.jpg](low3dCarbonReview/plume_cinematic_9pack.jpg)
- **已暴露缺陷（需 Carbon 审查）**：
  1. **15 km 以上高空有“离散撒点聚簇”感**：与未来地球轨道连续卫星锋面云带衔接天然不如连续流体场自然。
  2. **层积云/阴天被迫双场拼接**：每 Tile 上限 16 个热泡，高覆盖率层积云/阴天必须外挂连续 `Q_bank` 云被，两套场交界调参脆弱。
  3. **热泡烘焙额外开销**：相较 `fluid` 直接 0 ms 跳过 `PlumeBake`，`plume` 存在热泡分桶与逐热泡循环求值开销。

### 方案 3 · 按真实天气自动分工（折中方案）
- 对流积云（`Humilis` / `Mediocris` / `Congestus` / 云街）走 `plume`，层积云 / 阴天 / 锋面走 `fluid`。
- **隐患**：不同天气类型之间无法通过连续参数渐变过渡，切换时需硬切或交叉淡入，且需同时长期维护两套 3D 烘焙路径。

---

## 4. 已实测踩坑并彻底否决的路线（避免重复讨论）

1. **离散 VDB 网格堆砌（`ucVdbAtlasTex`）**：实测出现明显棋盘堆砌感与“发泡面团”质感，已否决。
2. **静态 320 m 粗体素密度盒（Cloud v2 早期迁移 `cloud-lab`）**：无法兼顾精细侵蚀，已否决。
3. **传统 2.5D 垂直挤压高度图**：产生尖顶女巫帽与垂直纸片幕墙，已否决。
4. **过散的 4–5 km 细高独立云柱**：用户明确指出云太散且菜花过高不符合低空物理比例，已重调至真实宽厚比与三级高度阶梯。
5. **物理对流积云下硬铺 `slabWeight` 层状云毯**：已拆分 `physical`（对流零假云毯）与 `cinematic` 模式。
6. **Voronoi `dynamics` 生成器（Open/Closed Cells + 正弦波云街）**：用户实机审图后明确否决并要求废除——2D Voronoi 脊线阈值化必然产生非物理的“融化奶酪拉丝 / 变形虫连桥”，且把中/高空云纹（*Altocumulus undulatus / lacunosus / perlucidus*）混进了低空层。相关代码已全部删除。

---

## 5. 全部 12 个开源参考项目矩阵与取舍评估（请 Carbon 审查取舍是否得当）

### A. 本轮新深度拆解的 2 个重点参考项目（含本地详细工程笔记）

| # | 开源项目 | 源码地址 | 计划吸收的精华 | 明确不借鉴的部分 | 本地笔记 |
| --- | --- | --- | --- | --- | --- |
| 11 | **3merillon/Solar-System** | https://github.com/3merillon/Solar-System | **行星尺度积分与多尺度一致性 6 项硬核数学**：① `rgba16float` 缓存解耦薄垂直包络 + 按掠射步宽解析积分（根治云顶等高线）；② 1 行 Jensen 团簇有效消光（保证地面→15 km→轨道通透一致，不发黑变厚板）；③ 单一连续对数预算的两段壳层积分（穿越 LCL 云底不丢地平线远云、零跳变）；④ 近景全分辨率 + 远景低分辨率分频步进（带深度 `guide` 轮廓回退）；⑤ 16-knot 全弦长日照剖面图（晨昏线无 4× 拖影 + 云/地形/水面共用）；⑥ 同介质轨道云图 + 球面刚体旋转平流 + 相机相对稳健径向高度。 | **不抄其云形与天气场**：单张 `48³` 周期纹理 5 八度叠加，实机截图显示轨道呈重复棉球点群、近景偏糊雾团，缺少 WMO 气象分层与立体菜花雕刻。 | [cloudSolarSystemReference.md](../cloudSolarSystemReference.md) |
| 12 | **maxliebscher/AllWeatherJS** | https://github.com/maxliebscher/AllWeatherJS | **近景云壳雕琢、风切变与戏剧化光影 5 项技巧**：① 极简 `96³` RG8（Worley 鼓包 + Perlin 波浪）做 4 级逐层域折叠（`billow → grit → fray → fringe`），最细 `fringe` 仅在薄壳表面求值绝不啃空云芯，且同步微雕云底 `base` 消除硬平板腹；② $h^2$ 高度二次方风切变前倾（稳云底 + 动态前倾云头）；③ 三阶穿透 + 强一阶三幂次银边 + 1 次头顶 `ceiling` 粗采样 AO（低开销拉满夕阳金边与悬挑云腹立体感）；④ 真实飑线四段结构（`roll` 滚轴 / `trunk` 雨柱 / `anvil` 云砧 / `ragged` 碎云）；⑤ 复用 2D 云影图的 8 采样丁达尔光束 & 零额外体积缓存的云内闪电。 | **不抄其宏观框架与性能模型**：写死 `airRadius = 42 km` 假地球与 `478 m` 超薄云壳，仅为局部山谷仰视天空盒；直接步进 300–450 次密度求值/像素，无法用于 2560×1440 高空/轨道与 2–3 km 真实浓积云。 | [cloudAllWeatherReference.md](../cloudAllWeatherReference.md) |

### B. 前期横向拆解与底座引用的 10 个开源项目

| # | 开源项目 | 地址 | 参考 / 借鉴了什么 | 局限与当前取舍 |
| --- | --- | --- | --- | --- |
| 1 | **felixpy/tailfin** | https://github.com/felixpy/tailfin | 飞行模拟导向的大尺度连贯云群分布、独立云顶高度幂律、保守高频切削与低开销空域跳过（`fluid` 路线核心灵感之一）。 | 无全球球面地球、WMO 多层云系与真实气象驱动；仅取自然云群分布与克制高频思路。 |
| 2 | **clouds.gonchar.ai** | https://clouds.gonchar.ai/ | 3 级嵌套流体弯折、饱满顺滑奶油质感零噪点中尺度体积光影，以及宏观→微观同介质平滑过渡理念（与 tailfin 组合构成 `fluid` 底座）。 | 偏单层艺术化程序云，缺少 WMO 中/高云、深对流塔与真实气象场。 |
| 3 | **lovisdotio/cloud-lab** | https://github.com/lovisdotio/cloud-lab | 级联域扭曲雕花椰菜立体感、3D 英雄塔骨架、LCL 平底切片与 3D 光照缓存思路。 | 仅限固定小盒孤立云团，无地球曲率；其静态粗 3D 密度盒已实测否决。 |
| 4 | **shuya-tamaru/volmetric_cloud** | https://github.com/shuya-tamaru/volmetric_cloud | 经典 Nubis 风格近景低空积云边缘柔化雕刻手感（`curlWispiness`）与慢速垂直翻涌细节。 | 仅限平地小尺度单视角，拉远易平铺重复；精华已在早期吸收，不再叠加。 |
| 5 | **takram-design-engineering/three-geospatial**（及 WebGPU 移植 `ly05010419/three-geospatial`） | https://github.com/takram-design-engineering/three-geospatial | 早期宏观云层覆盖分布、4 层天气布局与真实体积噪声资产参考（详见 [cloudForkReference.md](../cloudForkReference.md)）。 | 早期基线参考，不直接主导 `low3d` 3D 体积形态。 |
| 6 | **sebh/UnrealEngineSkyAtmosphere** | https://github.com/sebh/UnrealEngineSkyAtmosphere | Sébastien Hillaire（2020）大气散射 LUT（透射率、多散射、天空视图、空气透视）标准参考实现（详见 [cloudMediumPerformanceReferences.md](../cloudMediumPerformanceReferences.md)）。 | 属大气散射底座，保持稳定衔接即可。 |
| 7 | **Qendolin/webigeo-clouds**（TU Wien weBIGeo） | https://github.com/Qendolin/webigeo-clouds | 原生 WebGPU / WGSL 地理尺度气象云（ICON-D2）的粗细步进与升采样 WGSL 对照。 | 偏气象网格体数据体渲染，无程序化高精积云造型。 |
| 8 | **Unity-Technologies/Graphics**（HDRP Volumetric Clouds） | https://github.com/Unity-Technologies/Graphics | 连续空采样切粗搜、回退步进与朝光简化密度查询参考。 | 偏传统 2.5D 高度挤出范式，不照搬其造型。 |
| 9 | **Skybolt / SmartClouds** | （见 [cloudRenderingHandoff-2026-12-07.md](../cloudRenderingHandoff-2026-12-07.md)） | 早期宏观卫星云带与晴隙分布思路；曾试“薄边厚核”（因耗时 4.94→6.22 ms 已回退）。 | 仅保留历史经验教训，不再回退使用。 |
| 10 | **CesiumGS/cesium（1.146.0）** | https://github.com/CesiumGS/cesium | MapZeta 本地数学、时间、坐标与历表派生包 `packages/cesiumCore` 迁移基线。 | 引擎数学底座，非云渲染算法。 |

---

## 6. 请 Carbon 重点裁决的 7 个核心审核问题

1. **粗云宏观底座裁决（最关键）**：在 `fluid` 为主 / `plume` 为主 / 按天气分工三者中，结合 MapZeta“真地球数字孪生 + 地面仰视/平飞/15 km 俯视/未来轨道一体化”的目标，你推荐哪条主线？为什么？如果选 `fluid` 为主，它在地面仰视单团立体感上最容易踩什么坑，能否单靠细雕 + 宏观参数补足，还是必须保留 `plume` 互补？
2. **俯视等高线波纹与 L0/L1 级联接缝根因核实**：请核查 [unifiedCloudLow3DFieldBake.wgsl](../../src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DFieldBake.wgsl)、[unifiedCloudLow3DMarch.wgsl](../../src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DMarch.wgsl) 与 [LowCloudVolumeCache.ts](../../src/render/features/volume/unifiedClouds/cache/LowCloudVolumeCache.ts)：
   - 把 `ucLow3dFieldTex` 从 `rgba8unorm` 升到 `rgba16float`（显存由 64 MB 翻倍至 128 MB，带宽翻倍）vs 保持 `rgba8unorm` 但采用 `Solar-System` 的“解耦平滑形状 + 解析垂直包络积分”或收窄 `sdfBandM`，哪种性价比最高、对 2560×1440 帧时最友好？
   - `fluid_stratocumulus_12km.jpg` 里的 L0/L1 级联缝来自 `lcSpanRatio` 混合区间（`0.88..1.0`）、`lcLight` 与 `lcField` 采样偏差，还是 `lcBakeFluidField` 中与 `voxelXY` 无关的频谱混叠？
3. **气象物理自洽性审查**：检视 `lcWeatherFluid`（`Stratocumulus` / `Congestus` / `Mediocris` / `Humilis`）和 `lcWeatherPlume` + `LowCloudContracts.ts` 预设——大/中/小三级云的水平尺度、云顶高度分布、覆盖率阈值和晴空通道，是否还有隐藏的“伪物理”或“高空/中空云串味”问题？
4. **纹理与性能架构隐患**：`low3d` 目前 4 级级联共用 1 张 `256×256×256` 3D 纹理（L0 占 112 层 Z，L1–L3 各占 48 层 Z，`dz = 58.5 m / 138 m`）。随着后续开启全细节 4 级域折叠雕刻（吸收 `AllWeatherJS` 思路）并面向 2560×1440：
   - 现有 `32³` Brick DDA 与 `-115 m` 保护带是否会因大位移细雕（或 `fringe`）漏裁剪 / 产生空砖切边？
   - `128³` Eddington 光照缓存（`1 / (1 + 0.13 * tau)`）与 `AllWeatherJS` 风格的“三阶穿透 + 强一阶银边 + 1-tap 头顶 `ceiling` AO”如何融合，才不会重复压暗或把夕阳烧过曝？
5. **12 个开源项目取舍纠偏**：我们对 `Solar-System`（吸收 6 项工程数学、否决其造型）和 `AllWeatherJS`（吸收 5 项雕刻与光影、否决其 42 km 假地球）以及前期 10 个项目的取舍，有没有**漏掉关键好点子**或**误把不兼容 MapZeta 的做法放进了近期计划**？
6. **轨道 → 局部协调性前瞻**：如果现在锁定 `fluid`（或分工方案），当前 `lcWeatherFluid` 的 2D 天气坐标（基于局部 `airmassShift` 平面投影）将来对接 `Solar-System` 风格的球面刚体平流与全球轨道云图时，需要现在就预留什么接口或坐标约定，才能避免将来推倒重来？
7. **下一阶段“大/中/小 3 类云 × 5 版细雕”方案审查**：准备在粗云定稿后启动 5 版细雕对照，你建议这 5 个版本应该按哪 5 个正交维度拉开差异（而不是微调 5 个差不多参数的变体），以最快收束出最佳造型与光影？

---

## 7. 期望 Carbon 返回的审核报告结构

1. **核心裁决（一句话给出底座选择 + 理由）**
2. **P0 / P1 / P2 缺陷与架构隐患清单**（必须标注精确文件路径与函数名/行号范围）
3. **等高线与级联缝的推荐修复方案（给出显存/带宽/画质权衡）**
4. **12 个开源项目取舍纠偏（增补 / 砍掉 / 调整排期）**
5. **5 版细雕的正交实验矩阵建议**（每版明确：核心雕琢假设、着色/AO 变化、预期优缺点、验收机位）
