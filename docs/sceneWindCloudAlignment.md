# MapZeta 体积云 v2 与 `SceneWindHub` 全球风场跨线对齐契约

> **文档目的**：对齐并行推进的两条主线——**体积云 v2 线**（会话 `61973189-089c-4296-bd01-dcefd8536178`）与 **全尺度风场 / 物理线 `SceneWindHub`**（会话 `5a25b2ad-935e-4f53-a8e9-b21a1b5ba2f3`），锁定 WebGPU 采样纹理槽位预算、全球→局部风场唯一权威归口、Resource Worker 气象解码共用边界及未来合龙契约。  
> **生效范围**：本契约不修改 `src/render/features/volume/unifiedClouds/**` 任何现有代码；作为双方后续 Gate 0 与分阶段实施的共同硬约束。

---

## 1. WebGPU 采样纹理槽位预算对齐（彻底解除 `16 / 16` 悬崖）

### 1.1 现状问题（源码核实）

- [WebGPUBackend.ts](../src/render/gpu/WebGPUBackend.ts) 采用默认 `adapter.requestDevice()`，遵循 WebGPU 1.0 Core 单 Shader Stage 默认红线：
  - `maxSampledTexturesPerShaderStage = 16`（跨 `@group(0..3)` 累加）
  - `maxStorageBuffersPerShaderStage = 8`
  - `maxStorageTexturesPerShaderStage = 4`
  - `rg16float` / `r16float` 非法用作 `STORAGE_BINDING`
- 当前 [CloudPipelineLibrary.ts](../src/render/features/volume/unifiedClouds/core/CloudPipelineLibrary.ts) 中：
  - `ucMarch` 已占满 **`16 / 16`**（`@group(1)` 15 张 + `@group(2)` `ucLightGridTex` 1 张）；
  - `ucSceneCompositePrepass` 已占满 **`16 / 16`**（`@group(1)` 10 张 + `@group(2)` 6 张）。
- `61973189` 原 Cloud v2 决策中将主 March 目标暂定为 `≤ 14 / 16`（仅迁出 STBN），在同时接入 **3D 风体（+1）**、**3D NWP 云水场（+1）** 与未来局部地形云/灾害热羽后仍会再次撞上 `16 / 16` 硬墙。

### 1.2 新的统一槽位红线（供 Cloud v2 采纳）

> **硬目标**：Cloud v2 重构拆解 `UnifiedCloudRenderer` 时，将 `ucMarch` **云自身核心刚需采样纹理压至 `≤ 9 ~ 10 / 16`**，为未来 2 年跨系统 3D 体积数据留出 **`6 ~ 7` 个固定余量槽**。

| 优化手段 | 对应现有绑定（[unifiedCloudAtmoLut.wgsl](../src/render/features/volume/unifiedClouds/shaders/unifiedCloudAtmoLut.wgsl)） | 槽位收益 |
| :--- | :--- | :---: |
| **① 拆分 Pass 专属 `@group(1)` 布局**（废除大锅饭） | `ucMarch` 移除仅用于天空/合成的 `ucSkyViewTex`(B10)、`ucAerialTex`(B11)；`ucComposite` 移除 `Shape`(B2)、`Detail`(B3)、`Curl`(B4)、`STBN`(B5)、`VDB`(B6) | **-2 ~ -5 槽** |
| **② 2D 气象与云图合并为 `texture_2d_array`** | `ucMidCloudTex`(B12) 与 `ucHighCloudTex`(B14) 同为 `2048² RGBA`，直接合并为 `ucShellCloudArray`（-1 槽）；`ucWeatherTex`(B0, `512²`) 与 `ucTurbulenceTex`(B1, `128²`) 统一至 `512²` 合入 `ucLocalWeatherArray`（-1 槽，Phase 2 退居烘焙 Pass）；未来夜光/2D 雷达作为 `ucGlobalCloudTex`(B13) 新 Slice 扩展（**0 新增槽**） | **-2 ~ -3 槽** |
| **③ 纯查表噪声与离散光源迁入 Buffer** | `ucStbnTex`(B5) 迁入只读 `u32` Storage Buffer（与 Cloud v2 决策一致）；未来雷暴闪电动态点光源走 UBO / Storage Buffer（**0 纹理槽**） | **-1 槽** |
| **④ 3D 噪声零显存膨胀打包** | 实测 `ucShapeTex` 为 `128³ R8`、`ucDetailTex` 与 `ucCurlTex` 同为 `64³`；不升采样硬拼 `Shape(128³)`，而是将 `Detail(R) + 无散度 Curl(GBA)` 打包进单张 `64³ rgba8unorm` `ucDetailCurlTex`（-1 槽、0 显存膨胀），`Shape/VDB` 在 Phase 2 退居烘焙 Pass | **-1 槽** |
| **⑤ 按消费阶段精确声明 `visibility`** | 避免在 `BindGroupLayout` 中无差别填 `VERTEX \| FRAGMENT`，防止各阶段互相白占名额 | 防止跨阶段虚占 |

### 1.3 跨系统渲染管线槽位隔离共识

- **PBR 模型 / Nanite**：独立 Render Pass 与 Pipeline，各自从 `0 / 16` 独立计槽；与云的 `16` 槽互不干扰。未来植物摇曳在 Vertex Stage 采风（占 VS 2 槽，0 FS PBR 槽），水面风浪在 Fragment Stage 采风（仅占 FS 2 槽）。
- **未来 Lumen GI**：Lumen 内部计算（Surface Cache / SDF / Screen Probe / 降噪）全在独立 Pass，与 `ucMarch` 零冲突；云与 Lumen **互不读对方内部纹理**，仅在主光照 Resolve Pass 通过轻量 **`cloudShadowMap`（1 槽）+ 已有 `skyIrradiance`** 握手。
- **未来 `ucMarch` 跨系统 3D 扩展槽位规划**（基于瘦身后 `8 ~ 9 / 16`）：
  - `SceneWindHub` 宏观 3D 风体（`MacroWindView`）：**`+1` 槽**
  - Cloud v2 原生 3D NWP 云水/湿气场（WRF / 雷达 `qc/qi`）：**`+1` 槽**
  - 局部地形 DEM 高程（仅 3D 贴山云海需要时，可并入 Weather 2D Array 或单占）：**`0 ~ +1` 槽**
  - 大尺度灾害热羽 / 火积云标量场（可选）：**`0 ~ +1` 槽**
  - **满配总计 `11 ~ 13 / 16`**，桌面与移动端 WebGPU Core 均保有 `3 ~ 5` 槽安全余量。

---

## 2. 全球风场 `SceneWindHub` 与 Cloud v2 `UcWindVolume` 统一对齐契约

### 2.1 单一权威归口：避免两套风场并存撕裂

- **唯一权威所有者**：全引擎只保留一套风场权威系统 **`SceneWindHub`**（归属 Scene Worker，接入 `FrameTransaction` 事务提交与双代原子发布）。
- **按消费者分化 GPU 视图（统一物理语义、统一时间端点、不强绑同一大杂烩 BindGroup）**：
  1. **`LocalWindView`（建筑 CFD / 幕墙破坏 / 262K 碎片 / 刚体 / RK2 流线 / 切片 / 未来植物与烟羽）**：
     - 挂载在空闲 `@group(1)`，极简 **4 项绑定 / `0` Storage Buffer**：`256 B` UBO + 1 Sampler + 2 张 `rgba16float` 3D 纹理（时间双端点 `V0(t0)` / `V1(t1)`，`rgb = fluidWeight * velEcefMps`, `a = fluidWeight`）。
     - 关闭态绑常驻 `1×1×1` 哑纹理 + 保留无风变体，确保 **0 Dispatch、0 采样开销**。
  2. **`MacroWindView`（对接 Cloud v2 `UcWindVolume` 与远距离大气/轨道风场）**：
     - 由 `SceneWindHub` 统一生产与维护，Cloud v2 **不再单独建设平行的气象风加载器与风场计算管线**，在 Cloud v2 Phase 3 仅通过 **`1` 张只读 `rgba16float` 3D 纹理视图**接入 `ucMarch` / Flow-Map / 斜雨幕 / 3D 风运动矢量。

### 2.2 双方 Day-1 必须共同锁定的 7 条数学、物理与线程铁律

| 契约项 | 双方统一冻结规格 |
| :--- | :--- |
| **1. MZWX 解码统一迁回 Resource Worker** | 双方评审均已实证 [UnifiedCloudSceneOwner.ts](../src/render/features/volume/unifiedClouds/UnifiedCloudSceneOwner.ts) 当前在 Scene Worker 执行 `decodeWeatherExchangePackage` 违反三端边界。统一在 **Resource Worker** 建设公共气象解码任务（复用 [WeatherExchangeFormat.ts](../src/shared/volume/WeatherExchangeFormat.ts) 与 [GlobalWeatherStateManifest.ts](../src/shared/volume/GlobalWeatherStateManifest.ts)，I-frame 关键帧平面常驻 Resource Worker 有界缓存，仅 Transfer 解码输出缓冲防止 detach 崩溃），一份解码结果同时供给云与风，杜绝双份下载与双份解码。 |
| **2. 世界坐标与跨网格矢量插值** | CPU 权威位置与锚点保持 **WGS84 Float64 ECEF**；所有风速统一为相对地球固连系的 **m/s**；跨网格（全球 ↔ 区域 ↔ 局部、或极区邻接）插值**一律先还原为 ECEF 3D 矢量再插值**，严禁在高纬直接插值 `(windE, windN)`。 |
| **3. 极点零奇点切基与宏观造场** | 局部壳对齐 Gnomonic 切基 $(\mathbf{E}_O, \mathbf{N}_O, \mathbf{U}_O)$ 统一采用 CPU Float64 **球面平行移动（Rodrigues 最小旋转）**（48 km 预热 / 64 km 双代原子切换），禁用 `cross([0,0,1], U)`。全球无数据宏观造场采用单位球 3D 笛卡尔流函数 $\mathbf{V} = \frac{1}{R}\mathbf{n}\times\nabla_{\mathbf{n}}\psi$，两极 $C^\infty$ 连续无奇点。 |
| **4. 垂直高度域与垂直速度单位** | 宏观/中观风体统一覆盖 **`0 .. 19,968 m`**（兼容 18 km 超级台风顶 + 低空 LCL 非线性加密映射）；所有高度接口显式标注 `ellipsoid \| MSL \| AGL \| geopotential`；严格区分垂直速度 $w$（`m/s`）与气压垂直速度 $\omega$（`Pa/s`，负值上升），严禁写死 `200 hPa = 12 km`。 |
| **5. 时间体系与 Storm-Relative 插值** | 显式分离 `requestedTime / simulationTime / availableTime / displayTime`；移动台风/移动嵌套域的每个时间端点携带独立地理变换 $X_0, X_1$，支持 **Storm-Relative 轨迹对齐插值**（避免台风移动导致欧拉插值眼壁重影/98.17% 透射率误差）。 |
| **6. 科学溯源、有效性与量化诚实标注** | 拆分记录 **数据来源**（`real-nwp \| real-cfd \| procedural`）、**派生方式**（`native \| diagnosed \| terrain-downscaled \| gpu-cfd`）、**有效性**（`valid \| effective-calm \| valid-clear \| missing \| unresident`）与 **质量/量化精度**。明确标注 `MZWX v1` 默认 `balanced` 6-bit 风速量化步长（`±60 m/s` 下 `1.905 m/s`）；单层 10 m 风外推到高空必须标 `diagnosed / procedural`，绝不冒充 3D 实测 NWP。 |
| **7. 台风源参数解耦与纬度一致性** | 建立共享 `CycloneSource` 物理描述（真 `m/s` 最大风速、中心大地经纬、轨迹、最大风速半径、入流角与高层流出廓线），避免受限于现有云 WGSL `windMag * 0.48`（封顶 `~57.6 m/s`）编码；同步统一云侧气旋中心的大地纬度 vs 椭球映射球纬度换算（见 [GlobalWeatherSystem.ts](../src/render/features/volume/unifiedClouds/weather/GlobalWeatherSystem.ts)）。 |

---

## 3. 并行推进与零冲突合龙分工

| 阶段 / 责任线 | 风场 / 物理线（`5a25b2ad`） | 体积云 v2 线（`61973189`） | 合龙方式 |
| :--- | :--- | :--- | :--- |
| **当前阶段（严格隔离）** | **0 行修改 `unifiedClouds/**` 与 `tools/unifiedCloudLab/**`**；落地 `shared/wind/`、`resource/loaders/wind/`、`render/features/wind/`，并在 [NaturalEnvironment.ts](../src/render/features/environment/NaturalEnvironment.ts) 外层协调器旁路旧 Scene Worker MZWX 解码，通过 `UnifiedCloudRenderer` 公开方法同源喂云和风。 | 继续独立推进 Cloud v2 Gate 0 与模块拆分；Phase 1 将 MZWX 解码迁出 `UnifiedCloudSceneOwner` 时，**直接复用风场线在 `resource/loaders/wind/` 建好的统一 Resource Worker 解码接口**，避免重复造轮子。 | 无代码冲突，两边各自可独立回滚。 |
| **合龙阶段（Cloud v2 Phase 2–3 + 风场 Phase 2–3）** | 补齐 0–20 km 宏观/中观 `MacroWindView`（含全球 Rossby 环流、DEM 地形降尺度、MZWX v2 多气压层 / WRF 3D 适配器），对外暴露稳定只读 `rgba16float` 3D 视图。 | 在 `ucMarch` 瘦身至 `≤ 9~10 / 16` 槽后，将 `CloudAtmosphereHub` 的 `UcWindVolume` 直接指向 `SceneWindHub.MacroWindView`（**仅占 1 槽**），驱动 3D 云平流、双相 Flow-Map、斜雨幕与台风眼壁旋转。 | 太空 3,600 km 台风 → 20 km 体积云平流 → 528 m 建筑 CFD 绕流 → 幕墙剥离 / 植物 / 烟羽 / 水面 100% 同源联动。 |

---

## 4. 今日暂不锁死（留待各自 Gate 0 实测后敲定）

- Cloud v2 主 March 最终 `@group` 编号与内部 `Flow-Map` 打包方式；
- `MacroWindView` 最终常驻分辨率与 Near/Far 级联层数（由 Cloud v2 Gate 0 与风场 Phase 2 联合压测显存确定）；
- `LocalWindView` 建筑 CFD 默认档位是 `64³` 还是 `96³`（由风场 M0 / Gate 0 原生 GPU Timestamp 实测定档）。
