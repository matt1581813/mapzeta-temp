# maxliebscher/AllWeatherJS 体积云雕刻与光影参考笔记

2026-12-19。基于只读审查 [maxliebscher/AllWeatherJS](https://github.com/maxliebscher/AllWeatherJS)（Three.js WebGL2 / WebGPU 程序化天气与体积云库）的核心源码与实机截图，整理对 MapZeta `low3d` 低空体积云**近景雕刻、光照层次与风暴气象扩展**有直接借鉴价值的 5 项设计，同时明确其尺度与架构上的不可借鉴边界。

审阅源码与文档：`src/clouds/density.js`、`src/clouds/noise.js`、`src/clouds/light.js`、`src/clouds/march.js`、`src/clouds/sunbeams.js`、`docs/sky.md`、`docs/weather.md`、`docs/research.md`，以及仓库实机截图 `docs/media/cloud-bank.webp`、`evening-clouds.webp`、`weather-front.webp`、`after-sunset.webp`、`launch.jpg`。

与 [cloudSolarSystemReference.md](cloudSolarSystemReference.md) 互补：`Solar-System` 侧重真实地球尺度的轨道—地表一致性、缓存去条带与全弦长日照数学；`AllWeatherJS` 侧重地面近景云壳雕刻、风切变动态与戏剧化光影。

---

## 一、明确不借鉴的部分（宏观尺度与性能架构）

1. **假行星半径与超薄云壳（仅限山谷仰视天空盒）**：
   - `src/clouds/density.js` 写死 `airRadius = 42,000 m`（非真实地球 6,371 km）、整层云厚仅 `cloudDepth = 478 m`。
   - 无法支撑 2–3 km 真实厚度的浓积云（`Cumulus Congestus`），也无法用于 4 km 平飞、15 km 俯视或地球轨道视角。
2. **无 3D 缓存与大视距开销模型**：
   - 依赖全动态直接步进（48–76 主步 × 5–6 次光照步进 = 每像素约 300–450 次密度求值），靠降渲染分辨率到 432p–768p 与时域重投影维持帧率；不适配 MapZeta 2560×1440 高分辨率全视角与 1–3 ms 粗云缓存预算。
3. **无真实大尺度 WMO 气象分级**：
   - `weatherFieldMap` 仅为局部平铺 2D 噪声图，无淡积云 / 中积云 / 浓积云 / 层积云 / 云街的物理体系区分；且薄壳下沿在低角度厚云腹处仍有轻微弧形贴底接缝。

**取舍原则**：宏观底座坚持 MapZeta `low3d`（真实 6,371 km 地球、`48 m` 4 级环形 3D 缓存、`32³` Brick DDA、`128³` Eddington 光照缓存与 `plume` / `fluid` 真实天气骨架），**只吸收 `AllWeatherJS` 的近景雕刻、风切变、光照与风暴结构手法**。

---

## 二、值得吸收的 5 项核心技巧

### 1. 4 级“域折叠”云壳雕刻 + 仅在薄边触发最细 `fringe`（直接用于 `low3d` 细雕）
- **参考出处**：`src/clouds/noise.js`、`src/clouds/density.js`（L156–174）。
- **核心做法**：
  1. **极简双通道（RG）3D 周期噪声纹理（`96³`）**：
     - `R` 通道：3 频 Worley 凸鼓包（`0.59*W(5) + 0.29*W(11) + 0.12*W(21) + 0.19*P(11)`），负责饱满圆润的积云团；
     - `G` 通道：3 频 Perlin 平滑波浪（`0.83*P(5) + 0.30*P(11) + 0.15*P(21)`），负责相邻上升气流的连贯组织与域折叠偏移。
  2. **4 级逐层域折叠 + 核芯免啃洞**：
     - `billow`（1320 m）：大尺度鼓包主形态；
     - `grit`（345 m）：用 `billow.g * 92 m` 做域折叠偏移，雕出中尺度菜花台阶；
     - `fray`（94 m）：用 `grit.g * 28 m` 二次折叠，雕出被气流撕开的卷边；
     - `fringe`（34 m）：加硬门控 `if (mass < 0.115 || base < 0.078)`，**只在极薄云壳表面求值**——核心区零采样、绝不会把浓云内部啃成空洞马蜂窝。
  3. **同步侵蚀云体与云底（`mass` + `base`）**：
     - 侵蚀同时微调 `base` 高度与 `belly` 起伏，避免地面仰视时云底像一刀切死的硬纸板，从而在夕阳侧逆光下自然兜住暖色云腹层次。
- **MapZeta 落点**：`shaders/unifiedCloudLow3DMarch.wgsl`（`lcSculpt` / `lcSculptFast`）与 `ucLow3dDetailTex` 细雕阶段。

### 2. 高度二次方风切变前倾（稳底 + 动态前倾云头）
- **参考出处**：`src/clouds/density.js`（L82–83、L100–103）。
- **核心做法**：
  - 使用 `liftHeight = h * h * (0.6 + 0.76 * convection)` 驱动水平顺风偏移——在 $h \approx 0$ 处导数为 0，云底牢牢锚在 LCL 凝结面不漂移；越往上、且对流越强的云头越顺风前倾外探，呈现逼真的高空切变动态。
- **MapZeta 落点**：`shaders/unifiedCloudLow3DFieldBake.wgsl`（在 `plume` 与 `fluid` 的垂直切变项中引入 $h^2$ 非线性倾角，替代纯线性 `h - lclM` 倾斜）。

### 3. 三阶穿透 + 强一阶银边 + 单次头顶 `ceiling` AO 着色（低开销拉满夕阳与云腹立体感）
- **参考出处**：`src/clouds/light.js`（`lightCloud`，L117–143）、`src/clouds/march.js`（L116–122）。
- **核心做法**：
  1. **三阶光学厚度穿透**：`penetration = exp(-depth * vec3(1.06, 0.376, 0.098))`，一阶保住表面菜花凹凸阴影对比，三阶 `0.098` 保住厚云内部的暖色深层散射不发死黑。
  2. **三幂次前向金边/银边严格限定在一阶项**：
     `rim = 0.455 * mu^11 + 1.52 * mu^132 + 1.67 * mu^690` 只乘在 `penetration.x`（以及少量二阶项）上，使薄边和云隙爆出炽热金边，厚云体内部立刻冷回蓝紫天光。
  3. **单次头顶 `ceiling` 遮蔽采样**：在采样点正上方约 `33 m` 处做 1 次低精度粗密度读取，直接压暗悬挑云腹的环境光（`1 - 0.392 * smoothstep(0.15, 0.83, ceiling)`）并提亮无遮挡云顶，用极小代价显著增强云底悬挑的雕塑感。
  4. **强降水云腹冷蓝灰偏色**：在厚重云底按 `lightDepth + ceiling` 混入冷灰蓝调，区分晴天白云与阵雨黑云。
- **MapZeta 落点**：`shaders/unifiedCloudLow3DMarch.wgsl`（可复用 `lcField` 的 1 次垂向偏移查询做廉价 `ceiling` AO，配合现有 `128³` Eddington 漫散射缓存与前向银边项）。

### 4. 真实飑线 / 风暴锋面四段解剖结构
- **参考出处**：`src/clouds/density.js`（L124–154）。
- **核心做法**：将过境雷暴拆为物理可辨的四部分并叠加到基础场：
  - `roll`：冷出流前缘卷起的弧状滚轴云（Arcus / Shelf Cloud）；
  - `trunk`：中部厚重对流降水核心柱；
  - `anvil`：上部顺风铺展的云砧（`h ≈ 0.79`）；
  - `ragged`：阵风锋底部撕裂的碎积云/雨幡前缘（Pannus / Scud）；
  - 同时随锋面逼近自动抬升 `stratus` 层云项，从下方平滑封合晴空缝隙。
- **MapZeta 落点**：后续拓展强对流雷暴 / 锋面过境天气预设时直接参考该气象结构拆解。

### 5. 复用云影图的 8 采样丁达尔光束 & 零额外体积缓存的云内闪电
- **参考出处**：`src/clouds/sunbeams.js`（`sunWindow`）、`src/clouds/march.js`（`lightDischarge`，参考 Andrew Schneider GDC 2022 Slide 93）。
- **核心做法**：
  - **丁达尔光束**：不新建体积 pass，直接沿视线在已有 2D 云影图上做 8 次带足迹 mip 模糊的采样，将透光率乘以前向 Mie 瓣叠入空气散射，光柱严格与真实云隙对齐。
  - **云内闪电**：世界空间复用现有噪声生成稳定的放电空腔掩码，再用快速回击脉冲 + 慢速余晖调幅，不增加任何 3D 光照体积纹理。
- **MapZeta 落点**：中后期地表云影接入与雷暴特效阶段。

---

## 三、分阶段吸收排期建议

| 阶段 | 优先吸收项 | 说明 |
| --- | --- | --- |
| **近期（即将开始的 `low3d` 5 版细雕）** | **#1 4 级域折叠 + 边缘 `fringe` + 云腹柔化**、**#2 $h^2$ 风切变倾角**、**#3 单次头顶 `ceiling` AO + 强一阶金边** | 直接喂给 `Gemini Neon (XHigh)` 细雕阶段，显著提升大/中/小积云的近景边缘质感、云腹立体感与夕阳层次，不增加任何纹理槽位。 |
| **中后期（雷暴与场景集成）** | **#4 飑线四段结构**、**#5 8 采样云隙光束 & 云内闪电** | 在全场景地形云影与极端天气预设阶段按需引入。 |
