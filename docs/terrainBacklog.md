# 地形系统现状、全球海岸线记录与后续待办

日期：2026-12-28（北京时间）  
关联基线：[terrainArchitecturePlan.md](terrainArchitecturePlan.md)、[terrainNaniteAndHeightfieldPlan.md](terrainNaniteAndHeightfieldPlan.md)、[terrainGpuMeshletPlan.md](terrainGpuMeshletPlan.md)、[coordinatePrecision.md](coordinatePrecision.md)。

---

## 一、已完成并实机验收的基线（截至 2026-12-28）

1. **双标准地形输入与缓存闭环（T1 / T2）**
   - **高精度 `Terrain-RGB`**：支持 Mapbox `0.1 m`、AWS Terrarium `3.9 mm`、自定义 `1 mm` `rgb24` 以及 `rgba32` / `float32` 契约；纯字节无损 PNG 解码、`Float64` 瓦片基准高程、`Uint16 / Uint32` 拓扑（最高 `257×257`）、`normalMode: 'auto' | 'computed' | 'none'`、404 熔断与瞬时网络退避重试、统一 `SceneResourceCache` 持久化缓存。
   - **`Cesium Quantized-Mesh 1.0`**：完整支持 `layer.json` 静态/动态 `metadata.available` 稀疏可用性、gzip 解压、ZigZag + HWM（含 PDOK 16-bit 模回绕）、八面体法线、裙边、边缘重采样回退、`QuantizedMeshProvider.createWorldTerrainAsync`（`assetId=1`）与 `createWorldBathymetryAsync`（`assetId=2426648`）。
2. **Terrain Nanite 三路线几何与双向遮挡（T3）**
   - **路线 A（特殊 3D 工程地形）**：悬挑/倒挂/矿坑 OBJ & LandXML 1.2 → `MZN v1` 编译，走通用 Nanite 模型管线，与地形同屏渲染。
   - **路线 B（原生不规则 TIN）**：`TerrainTinClusterPool` + `TerrainTinNanitePipeline`，100% 保留 Quantized-Mesh 原始不规则 Delaunay TIN，按 128 三角/簇空间分簇，GPU Compute 视锥/地平线/背面锥/Two-Pass HZB 剔除与单次 `drawIndexedIndirect`。
   - **路线 C（GPU 高度场细分）**：`TerrainHeightfieldPool` + `TerrainNanitePipeline`，4×4 双三次 WGS84 曲面 + `r32float` 高度图集 + GPU Compute 自适应四叉树细分、CDLOD 平滑形变、微裙边与 Two-Pass HZB。
   - **统一卫星影像直通**：路线 B / 路线 C 各自持有懒分配 `TerrainImageryAtlas`（空闲 `< 4 KiB`），单次间接绘制采样预合成卫星影像（零回退至经典逐瓦片绘制），通过物理光照、HDR、TAA、Wireframe 全变体实机验收。
   - **全局双向 HZB 遮挡**：地形 ↔ Nanite MZN 模型 ↔ 普通 glTF 共享同一套 Reverse-Z History/Current HZB 金字塔，半透明玻璃 OIT 隔离不污染不透明深度。
3. **垂直夸张、多尺度双向修改高度图与纯海底水下地形（M1 / M2 / M3）**
   - **M1 地形垂直夸张**：`verticalExaggeration` + `verticalExaggerationRelativeHeight`（对齐 Cesium 1.146），热更新零瓦片重载，裙边、包围盒、高度查询与相机防撞同步缩放。
   - **M2 动态裁剪 / 挖洞 / 压平 / 栅格高度印章**：`TerrainModificationMap` 非破坏性 Edit Stack + 最多 8 页多尺度 ROI 紧密分箱（`> 4×` 尺度自动分箱防互相稀释）+ `rgba32float` 闭式仿射/截断算子 + `128×128` 保守 `Min/Max/AnyEdit(OR)/AllClip(AND)` 8 级金字塔 + 窄带解析像素裁剪 + Quantized-Mesh 命中编辑区自动 **路线 B+C 混合分流**。
   - **M3 纯海底水下地形**：负高程海底渲染（无参考水面版）、祖先高程包络继承与深海包围盒保护、收缩球体地平线剔除、基于未夸张真实水深的 Beer-Lambert 吸收 / 5 级测深色谱 / `fwidth` 抗锯齿等深线、下潜 3D 体积水下雾。
4. **Layer A 裸地形高度场全球底图**
   - `BareTerrainHeightfield` 维护全球固定经纬度 `r32float` 高度 + `r8uint` 元数据纹理，增量 Blit 新驻留瓦片，支持修改后真实物理高度 `h_mod` 与开洞哨兵标记（稳态帧零 GPU 开销）。

---

## 二、已记录问题专题：全球海岸线低级 LOD 粗糙问题（2026-12-28）

### 问题现象与实测事实
使用 Cesium Quantized-Mesh 地形（`World Terrain (1)` 或 `World Bathymetry (2426648)`）直接表现全球海岸线时，前几级 LOD（`L0 ~ L7`）海岸线呈明显大折角锯齿，且远洋/非融合区较糙：

1. **减面判据决定**：Quantized-Mesh 低级 LOD 按**垂直高程误差**抽稀，而海岸线属于“垂直高差极小（`+1 m ~ -1 m` 近共面）但水平曲折极大”的边界，抽稀后岸线退化为数公里级的稀疏三角边；仅凭片段内 `hMod < seaLevel` 切水陆必然露出折线锯齿。
2. **数据源能力差异（2026-12-28 实测）**：
   - `Cesium World Bathymetry (2426648)`：陆海一体全球覆盖，但 `layer.json` 仅含 `["metadata", "octvertexnormals"]`，**不含 `watermask`**；高精融合区（夏威夷/旧金山金门海峡/瑞士湖泊 `L16`、澳洲大堡礁 `L13`、蒙特雷峡谷 `L11`）陆海都很细，非融合内陆与远洋深海（珠峰、大峡谷、马里亚纳海沟）仅到 GEBCO 2023 `L9`（~450 m）。
   - `Cesium World Terrain (1)`：全球陆地高精（`L14 ~ L16`）且带 `256×256` `watermask` 扩展，但海域压平为 `0 m` 无海底。
   - `AWS Terrarium`：免 Token 全球陆海一体（陆地 SRTM/USGS 较清晰，测试台默认限 `maximumLevel: 12`，S3 实际发至 `z15`），但远洋海底底层为旧版 ETOPO1（~1.8 km），海底精细度显著弱于 `2426648`。
3. **当前着色器尚未消费 `waterMask`**：解码器已解析 `.terrain` 中的 `waterMask` 字节数组（`src/shared/terrain/QuantizedMesh.ts`），但路线 B/C GPU 着色器目前尚未绑定和采样它。

### 推荐解决方向（留待专项立项）
- **主方案（推荐，兼顾视觉岸线 + 全球海洋 + 流体固壁）**：**全球多级海岸线 SDF / 水陆掩膜瓦片金字塔**。
  - 用全球矢量海陆数据（OSM Water Polygons / GSHHG / Natural Earth）离线预烘焙轻量多级 **Signed Distance Field（海岸线距离场，SDF）**，几何与海岸线彻底解耦。
  - `L0 ~ L16` 全部获得像素级锐利平滑岸线（零三角锯齿）；同时提供**离岸距离 `d`**，可直接驱动浅水颜色渐变、拍岸浪花（foam）与全球流体模拟的精确海岸固壁边界。
- **辅助方案**：把 `Quantized-Mesh` 扩展 `watermask`（`256×256`）接进单通道 GPU 图集（`r8unorm`），在存在 `watermask` 的源（如 `World Terrain (1)` 或自建瓦片）上即时启用像素级水陆区分。
- **自建数据方案**：生产级若需全球高精陆地 + 高精海底 + 锐利岸线兼得，由后端融合 Copernicus 30 m / LiDAR 与 GEBCO 2023 / 多波束测深，并在 `L0 ~ L7` 切片时加入海岸线约束边或打包水陆掩膜。

---

## 三、地形系统尚未完成的事项清单

### P0：原架构核心缺口（直接阻塞全球流体模拟与注记系统）

1. **Layer B 实时复合表面高度场（`CompositeSurfaceHeightfield`，独立位于 `src/render/features/heightfield/` + `src/main/heightfield/`）**
   - 目前仅落地了 Layer A 全局底图（`BareTerrainHeightfield`），原计划 **T4** 整体尚未开发：
     - **局部高精度多级嵌套环 / 活跃 ROI 调度器**（`HeightfieldClipmapScheduler`）：同时服务 Layer A（局部高精度裸地）与 Layer B（局部高精度复合表面），支持 `camera-follow`（注记）与 `fixed-roi`（城市洪涝/溃坝精细流体）、Toroidal 环形滚动与脏区合并，确保静止帧 0 重绘。
     - **增量顶视正交光栅 Pass**（`HeightfieldModelRasterPass`）：以 Layer A 为底，将相交的 Nanite（复用 `NanitePagePool`）、glTF 建筑/桥梁与路线 A 工程地形叠加光栅到 Layer B（`r32float` 最高表面高程 + `r16uint` 表面类别与模型 ID），并联动模型加载、隐藏、GPU 炸开及破坏事件自动标脏局部区域。
     - **公开主线程句柄与下游消费契约**：暴露 `SurfaceHeightfieldHandle`（`main`）、面向全球流体 Compute 的零拷贝 `getHeightfieldGpuBindings()`（Layer A + Layer B 联合绑定），以及公共 WGSL `sampleSurfaceHeightfield.wgsl`（供万级注记在 GPU 批量求高、区分贴裸地/贴模型顶与防穿模）。
2. **全球海岸线多级 SDF / 水陆掩膜接入**（见第二节）
   - 接入 `Quantized-Mesh` `watermask` GPU 图集采样；并立项落地全球多级海岸线 SDF 瓦片金字塔。

### P1：渲染管线合流、地表材质与水体

3. **地形 PBR 地表细节材质系统**（对应 [terrainArchitecturePlan.md](terrainArchitecturePlan.md) 第 4 节）
   - 构建草/泥/岩石/沙/雪三组共享材质数组（`BaseColor / Normal / SurfaceParameters`）+ 瓦片局部材质 ID/权重图（splat）混合 + 陡坡岩壁防拉伸混合与远近过渡（远景卫星影像 ↔ 近景米制细节纹理）。
4. **延迟管线 GBuffer / VisBuffer 统一与地形阴影合流**
   - 当前路线 B/C Terrain Nanite 为直接前向硬件光栅，待云阶段收口切延迟管线时：
     - 对接统一延迟 GBuffer 输出（Albedo / Normal / Roughness-Metallic / Motion / Depth），与模型和前向玻璃 OIT 共享同一套光照模型；
     - 接入太阳级联阴影（CSM）与地形自阴影（山体投射阴影到山谷与建筑、建筑投射阴影到地形）；
     - 评估地形是否进一步并入统一 `r32uint` VisBuffer Resolve（目前路线 B/C 在 240 FPS 硬件光栅下已具 Two-Pass HZB，是否转 VisBuffer 视 GBuffer 带宽与小三角实测而定）。
5. **物理水体表面（海洋 / 湖泊 / 河流）**
   - 当前 M3 为纯海底渲染（不含水面）；后续需结合全球海岸线 SDF、Layer A/B 高度场与真实水深 $(h_{\text{sea}} - h_{\text{mod}})$ 补齐水面波浪（Gerstner / FFT）、水下折射/吸收透明过渡、菲涅尔反射与近岸拍岸浪花。

### P2：交互编辑扩展、贴地标绘与数据源增强

6. **双向高度图实时 GPU 画刷 / 流体冲刷原地回写**
   - `TerrainModificationMap` 底层已具备 `heightStamps`（`'replace' | 'add' | 'min'`），后续补充直接 GPU 侧增量脏页写入接口（供流体侵蚀/泥沙淤积或交互式地形刷实时笔刷，无需每帧走 CPU 全量重排 `PreparedTerrainSurfaceModifiers`）以及编辑栈撤销/重做 API。
7. **地形 GPU 精确拾取与贴地矢量标绘（Ground Primitives / Decals）**
   - 当前修改/夸张态下 `GlobeSurface.pick` 采用 CPU 射线步进；后续可对接 `SceneDepthPicker` 读 Reverse-Z 深度实现像素级一致拾取，并支持矢量折线/面/贴花在地形夸张与动态挖洞/压平下自动贴合地表。
8. **更多 DEM 编码格式与垂直基准支持**
   - 无损 WebP 解码扩展（支持 Mapterhorn、MapTiler `terrain-rgb-v2` 等 WebP 地形源）；
   - `GeoTIFF / COG` 基于 HTTP Range 的分块/概览流式解码（Resource Worker 侧）；
   - `EGM96 / EGM2008` 大地水准面高（正高）↔ WGS84 椭球高内置网格换算（消除不同源垂直基准几十米偏差）。
9. **正交相机专项测试与旧经典路径收敛**
   - 补齐 Terrain Nanite（路线 B/C + 动态修改 + 水下）在正交投影及超长时漫游下的专项回归测试；评估关闭 Nanite 时的旧经典 `GlobeSurface` 绘制路径是否长期维护（当前未同步 GPU 夸张/挖洞/水下着色）或作为无 DEM 纯椭球/低配回退。
