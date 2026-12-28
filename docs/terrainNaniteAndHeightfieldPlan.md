# MapZeta 地形 Nanite 与实时双层高度场架构方案

日期：2026-12-26（北京时间）  
状态：已与用户确认核心架构决策，作为地形几何下一阶段（T1–T4）的实施基线。  
前置关联：[terrainArchitecturePlan.md](terrainArchitecturePlan.md)、[terrainGpuMeshletPlan.md](terrainGpuMeshletPlan.md)、[coordinatePrecision.md](coordinatePrecision.md)、[mznFormat.md](mznFormat.md)。

---

## 1. 目标与系统边界

本方案面向 **MapZeta 地形几何系统**，一次性统筹以下 4 项核心能力：

1. **实时复合表面高度场（Composite Surface Heightfield / DSM）**：包含**地形 + 建筑/桥梁等三维模型表面**，在 GPU 侧实时增量维护，直接服务后续**全球流体模拟**（建筑绕流、淹没深度、屋顶积水）与**注记系统**（贴模型顶、贴地、自动避让防穿模）。
2. **实时纯地形高度场（Bare Terrain Heightfield / DEM）**：与复合表面高度场独立并行，实时提供裸地表高程，用于流体床面高程、贴地查询以及区分“裸地 vs 模型障碍物”。
3. **双标准地形输入源（全部前端实时构造，不另建后端专有地形格式）**：
   - **高精度 `Terrain-RGB`**（默认兼容 Mapbox `0.1 m`，同时支持自定义 `base/interval` 达到厘米/毫米级精度，并预留 `RGBA32` / `Float32` 扩展）；
   - **`Cesium Quantized-Mesh 1.0`**（`layer.json` + `.terrain`）。
4. **地形 Nanite 方案（Terrain Nanite）**：统一接入 MapZeta 现有 Nanite 虚拟几何设施（`NanitePagePool`、`NaniteSceneTable`、Two-Pass 双向 HZB、`r32uint` VisBuffer），实现高密度无裂缝连续 LOD 与山体↔建筑双向遮挡。

### 明确的系统边界
- **纯 2.5D 地理地表走地形系统**：支持规则高度场与自适应地形 TIN，全部由前端从标准源实时解码/构簇。
- **特殊 3D 工程地形走模型路线**：悬崖倒挂、溶洞、地下矿坑、超高精度实景扫描与倾斜摄影统一走现有 `MZN v1` / glTF 模型路线；通过**实时复合表面高度场（Layer B）**自动汇入流体模拟与注记感知。
- **材质与渲染管线演进边界**：地形 Nanite 首期先接现有影像合成系统（[ImagerySurfaceDraw.ts](../src/render/globe/imagery/ImagerySurfaceDraw.ts) / `ImageryCompositeTargets`），同时在 `visResolveTerrain` 中冻结抽象表面属性接口，后续待云工作收口后无缝接入**专门的地形 PBR 纹理系统**与**延迟管线 GBuffer**。

---

## 2. 总体架构与线程隔离

严格遵循 MapZeta 三入口隔离约定（`main / render / resource / shared`）：

```text
[main 主线程]
  ├─ TerrainRgbProvider (支持高精度 encoding 配置) / QuantizedMeshProvider
  └─ Globe / FluidHeightfield / LabelHeightAnchor 公共 API（仅传配置与句柄，不触碰 GPU/解码）
          │
          ▼
[Resource Worker 资源线程]
  ├─ 高精度 Terrain-RGB 无损解码（禁颜色管理/预乘，输出 Float64 基准 + Float32 相对高度 + Halo + NoData）
  └─ Quantized-Mesh 1.0 解码（gzip + ZigZag + HWM + Uint16/Uint32 + 八面体法线 + 水体 Mask + 轻量莫顿切簇）
          │  (专用 MessagePort 直连 Scene Worker)
          ▼
[Scene Worker 渲染线程 — 独占 GPU / LOD / HZB / Heightfield]
  ├─ 1. 地形四叉树与需求调度（复用 GlobeSurface SSE / 祖先回退 / 替换队列 / 高度查询）
  ├─ 2. 地形 Nanite 几何层
  │     ├─ 规则高度场池 (r32float 含 Halo) ──► GPU Compute 自适应步长实时构簇 (≤128 三角/簇)
  │     ├─ Quantized-Mesh 簇页 ──────────────► 直接装入统一 NanitePagePool
  │     └─ 统一 Two-Pass HZB + r32uint VisBuffer ──► 专用 visResolveTerrain（首期接影像，预留地形纹理/GBuffer）
  └─ 3. 实时双层高度场服务（GPU 增量脏区维护，静止帧 0 重绘）
        ├─ Layer A: BareTerrainHeightfield（全球固定底图 + 局部高精嵌套环/ROI）
        └─ Layer B: CompositeSurfaceHeightfield（Layer A + 增量顶视正交光栅化 Nanite/glTF 模型）
```

---

## 3. 双地形数据源规格

### 3.1 高精度 `Terrain-RGB`

基于现有 [TerrainRgb.ts](../src/shared/terrain/TerrainRgb.ts) 与无损字节解码器 [decodeTerrainRgbPng.ts](../src/resource/loaders/terrain/decodeTerrainRgbPng.ts) 扩展，保持向后兼容：

- **编码描述 `TerrainHeightEncoding`**（均在入口严格白名单校验）：
  - `rgb24`（默认）：`height = base + (R * 65536 + G * 256 + B) * interval`
    - 默认值：`base = -10000`, `interval = 0.1`（完全兼容 Mapbox 0.1 m 标准）；
    - 高精度示例：`base = -500`, `interval = 0.001`（**1 mm 精度**，24-bit 可覆盖 `-500 m ~ +16,277.215 m`，完整覆盖地球陆地极值）。
  - `rgba32`（预留扩展）：`height = base + ((R * 16777216 + G * 65536 + B * 256 + A) >>> 0) * interval`，支持显式 `noDataCode`（如 `0`），满足更高动态范围与亚毫米级编码。
  - `float32`（预留扩展）：直接读取小端 IEEE 754 `Float32` 栅格（可选 Zstd/gzip），供后续本地高精 DEM / COG 直接接入。
- **高精度不丢位规则**：
  - 延续纯字节 PNG 解码，严禁经由浏览器 `ImageBitmap` / Canvas 颜色管理或 Alpha 预乘污染高程通道；
  - 瓦片内部高程以 **`referenceHeight`（Float64 瓦片基准高程）+ `Float32` 相对高程** 表示，避免高海拔区 `Float32` 绝对值 ULP 损失；
  - CPU 经纬度/椭球变换维持 `Float64`，GPU 坐标严格走 `translateHighLowRelativeToEye` 与 Reverse-Z。
- **网格与索引上限升级**：
  - [TerrainMeshData.ts](../src/shared/terrain/TerrainMeshData.ts) 扩展 `indices: Uint16Array | Uint32Array`、`edges: Uint16Array | Uint32Array`、`indexFormat: 'uint16' | 'uint32'`；
  - `gridSize` 从 `17 | 33 | 65 | 129` 扩展支持 `257`（并在 T3 地形 Nanite 阶段交由 GPU 构簇按需细化至 257/513 等效采样，不再在 CPU 展开高密网格）。

### 3.2 `Cesium Quantized-Mesh 1.0`

新增 `QuantizedMeshProvider`（`main`）、`QuantizedMeshProtocol`（`shared`）与 `QuantizedMeshLoader`（`resource`）：

- **元数据与稀疏可用性**：解析 `layer.json`（`tiles` 模板、`bounds`、`projection: EPSG:4326 | EPSG:3857`、`available` 分层矩形表、`extensions` 声明），接入四叉树可用性剪枝，避免无效 404 请求与空洞。
- **二进制 `.terrain` 解码（Resource Worker）**：
  - 支持 gzip 解压（复用浏览器 `DecompressionStream('gzip')` / 已有受限解压路径）；
  - 解析 88 字节标准头（`center`、`minHeight`、`maxHeight`、`boundingSphere`、`horizonOcclusionPoint`）；
  - ZigZag 解码 `u / v / height`，在 Float64 下换算为瓦片局部 ECEF 相对坐标与地理 UV / `webMercatorT`；
  - High-Water-Mark 解码 `Uint16` / `Uint32` 三角索引，严格校验越界与畸形数据；
  - 解析四条边顶点索引（`west / south / east / north`）并生成无裂缝裙边（或边缘锁缝元数据）；
  - 可选扩展按实测解析：
    - `octvertexnormals`（Extension ID 1）：八面体法线解码为真实 ECEF 法线；
    - `watermask`（Extension ID 2）：`1×1` 或 `256×256` 水陆掩码（同步写入高度场辅助位，供流体与水体着色消费）；
    - `metadata`（Extension ID 4）：按需读取子瓦片 `available` 延续表。
- **统一地形输出契约**：`TerrainMeshData` 兼容规则网格与可变拓扑 TIN，`TerrainHeightQuery`、`TerrainFill`、`GlobeSurface` 与 `ImagerySurfaceDraw` 对两种源统一消费。

---

## 4. 地形 Nanite 方案（Terrain Nanite）

### 4.1 统一簇构网与驻留

| 输入源 | 构簇方式 | 输出载体 |
| --- | --- | --- |
| **高精度 `Terrain-RGB`** | Resource Worker 仅输出 `r32float` 相对高度场 + 1–2px Halo；Scene Worker 通过 **GPU Compute 构簇 Pass** 将高度块即时切分为 ≤128 三角/簇的标准地形 Nanite 簇，按簇内高差/曲率自动选低/中/高步长（平坦区自动降密，陡峭山脊保满密），并输出 3D 包围盒、法线锥、屏幕误差与裙边/锁缝 | 装入统一 `NanitePagePool`（独立 Terrain Bank 或共享池），实例注册入 `NaniteSceneTable` |
| **`Quantized-Mesh 1.0`** | Resource Worker 解码 `.terrain` 后按三角重心莫顿码（Morton Code）排序并切分为 ≤128 三角/簇（复用后端已完成的自适应简化，不在前端重跑 QEM） | 打包为相同 Compact 簇格式装入同一 `NanitePagePool` |

### 4.2 统一裁剪、双向 HZB 与 VisBuffer Resolve

- **Two-Pass 双向 HZB 遮挡**：地形簇与建筑簇共用同一套 `NaniteCullPipeline` 与 `NaniteHzbPyramid`：
  - 山体写入 Reverse-Z 深度并进入 HZB，自动遮挡山后建筑与远处山谷；
  - 城市密集建筑群写入深度进入 HZB，反向剔除被建筑完全遮挡的地形簇。
- **`r32uint` VisBuffer 与专用 `visResolveTerrain`**：
  - 地形簇光栅化到同一张 `r32uint` VisBuffer（通过 `materialFlags` / `surfaceType` 标志位与建筑簇区分），彻底消除高密度地形的像素级 Overdraw；
  - 专用 `visResolveTerrain` Pass 复用解析透视校正重心坐标与 `ddx/ddy`（避免 2×2 Quad 跨细小三角导数撕裂）：
    - **首期着色**：按瓦片地理 UV / `webMercatorT` 采样现有 [ImageryCompositeTargets](../src/render/globe/imagery/ImageryCompositeTargets.ts) / [ImageryTextureArrayPool](../src/render/globe/imagery/ImageryTextureArrayPool.ts)，完整保留现有影像层序、透明度、HDR 与 TAA 运动矢量输出；
    - **后续扩展槽**：在 `visResolveTerrain` 内抽离 `TerrainSurfaceMaterial` 求值接口，未来接入**专门的地形 PBR 细节纹理**（BaseColor/Normal/SurfaceParameters 纹理数组 + ID/权重图混合）及**延迟管线 GBuffer** 时，无需改动任何几何构簇、剔除或高度场链路。

---

## 5. 实时双层高度场服务（面向全球流体模拟与注记）

### 5.1 两层独立 GPU 高度场定义

| 高度场层 | 纹理格式与通道 | 含义与来源 | 典型消费者 |
| --- | --- | --- | --- |
| **Layer A：实时裸地形高度场 (`BareTerrainHeightfield`)** | `height`: `r32float`（相对椭球面米制高程，NaN = NoData/开挖）<br>`meta`: `r8uint`（bit0 有效、bit1 水体 Mask、bit2 开挖/裁剪标记） | `Terrain-RGB` 瓦片直接拷贝/重采样写入；`Quantized-Mesh` 瓦片按需顶视正交光栅写入 | 全球流体床面高程 $z_b$、贴地注记、贴地线/模型贴地查询 |
| **Layer B：实时复合表面高度场 (`CompositeSurfaceHeightfield`)** | `height`: `r32float`（$\max(\text{Layer A}, \text{Models})$ 复合顶面高程）<br>`surfaceMeta`: `r16uint`（高 4 bit 表面类别：裸地 / 不透明建筑 / 玻璃 / 桥梁等；低 12 bit 模型或图元标识） | 以 Layer A 为初始底面，通过**增量脏区顶视正交光栅 Pass**将活跃区内的 Nanite（直接复用 `NanitePagePool`）与 glTF 模型表面光栅叠加到同一高度网格 | 全球流体障碍物碰撞/绕流/屋顶积水判定、注记自动贴建筑顶与防穿模避让 |

### 5.2 双层空间组织（兼顾全球状态连续性与局部精细精度）

为避免“仅随相机滚动的 Clipmap 导致全球流体离屏状态丢失”的问题，采用**固定全球底图 + 局部高精嵌套环/ROI** 双层架构：

1. **全球固定经纬度底图（Camera-Independent Global Grid）**：
   - 分辨率可配置（默认 `2048×1024` 或 `4096×2048`，覆盖 `[-180°, 180°] × [-90°, 90°]`），由地球低级地形瓦片流式就绪时增量回填并常驻；
   - **完全独立于相机位置**，供全球尺度大洋 / 流域 / 大气底层边界条件连续演进，不因视角切换而重置。
2. **局部高精度多级嵌套环 / 活跃 ROI（Local High-Res Clipmap / ROI）**：
   - 支持两种锚定模式：**跟随相机焦点**（用于全场景注记贴合与交互观察）或 **绑定指定地理 ROI 区域**（用于城市洪涝/溃坝/局部精细流体模拟）；
   - 3–5 级嵌套环（例如每环 `512²` 或 `1024²`，最内环覆盖 ~512 m–2 km，分辨率 0.5–2 m/px，外环逐级 2× 放大平滑衔接到全球底图）；
   - **增量脏区更新**：相机平移采用环形滚动（Toroidal Scroll）只重绘新进入的边缘条带；当某块地形升档或某栋 Nanite 建筑加载、形变、破坏时，仅标脏其世界包围盒对应的局部瓦片/环区重绘，**静止无变更帧 0 重绘开销**。

### 5.3 下游零回读消费契约

- **全球流体模拟接口**：`scene.terrainHeightfield.getGpuBindings()` 直接暴露 Layer A 与 Layer B 的 `GPUTextureView`、地理范围/环参数 Uniform Buffer 与版本号，流体 Compute Pass 在同一 WebGPU Device 上零拷贝绑定。
- **注记系统接口**：
  - GPU 侧提供 `sampleHeightfield(lonLat, mode: 'terrain' | 'composite')` 公共 WGSL 函数库，支持万级注记在 GPU 批量求高、区分贴裸地/贴模型顶，并结合 Reverse-Z 深度做防遮挡淡隐；
  - CPU 侧保留 `TerrainHeightQuery`（高精度同步/异步查询），与 GPU 高度场共享同一高程真值。

---

## 6. 分阶段实施路线（按已确认顺序：优先双数据源）

| 阶段 | 名称 | 核心交付 | 独立验收标准 |
| --- | --- | --- | --- |
| **T1** | **高精度 `Terrain-RGB` + 裸地形高度场底层** | 1. 扩展 `TerrainRgbProvider` / `TerrainRgb.ts` / `decodeTerrainRgbPng.ts` 支持自定义 `base/interval`（毫米级 RGB24）及 `rgba32/float32` 预留；<br>2. 升级 `TerrainMeshData` 支持 `Uint16/Uint32` 与 `gridSize = 257`、`Float64` 瓦片基准高程；<br>3. 建立 `BareTerrainHeightfield` 托管高度场池与全球固定底图增量填充骨架 | 1 mm 自定义编码无损单测通过；257 网格 `Uint32` 与现有 `ImagerySurfaceDraw` / HDR / TAA / `TerrainHeightQuery` 零回归；全球底图实时反映驻留高程 |
| **T2** | **`Cesium Quantized-Mesh 1.0` 完整接入** | 1. 新增 `QuantizedMeshProvider` + `layer.json` 稀疏 `availability` 解析；<br>2. Resource Worker 实现 `.terrain` gzip / ZigZag / HWM / `Uint16|Uint32` / 八面体法线 / 水体 Mask / 边缘裙边解码；<br>3. 接入 `GlobeSurface` 四叉树、影像贴合、`TerrainHeightQuery` 与顶视光栅回写 Layer A 裸地形高度场 | 真实公开/本地 Quantized-Mesh 瓦片渲染无裂缝、法线/高度查询精确、水体 Mask 写入 Layer A、与现有 Terrain-RGB 可自由切换 |
| **T3** | **地形 Nanite 核心（GPU 构簇 + 双向 HZB + VisBuffer）** | 1. `Terrain-RGB` 切换为 GPU Compute 自适应步长实时构簇（Resource Worker 彻底退出 CPU 构网）；<br>2. `Quantized-Mesh` 接入轻量莫顿切簇，与高度场簇共用 `NanitePagePool` / `NaniteSceneTable`；<br>3. 接入 Two-Pass 双向 HZB（山体↔建筑互遮挡）与 `r32uint` VisBuffer；<br>4. 实现 `visResolveTerrain`（首期接现有影像预合成，预留专门地形纹理与 GBuffer 输出接口） | 257+ 等效高密线框无裂缝；山体遮挡后方中国尊/模型且建筑群反向遮挡地形簇；支持簇/LOD/线框调试视图；原生 WGSL 编译全过且帧率不低于现有 CPU 路径 |
| **T4** | **实时复合表面高度场（叠模型）+ 流体/注记契约** | 1. 实现局部高精度嵌套环 / ROI 管理器与环形滚动脏区调度；<br>2. 实现增量顶视正交光栅 Pass，将 Nanite / glTF 模型叠加至 Layer B（含表面类别与模型 ID）；<br>3. 对接建筑加载/破坏/形变脏区联动；<br>4. 提供流体 Compute 绑定契约与注记 GPU 批量求高示例/验收测试 | 静止帧高度场重绘开销 = 0；建筑破坏/移动后 Layer B 实时更新；万级注记贴地/贴建筑顶无穿模；模拟流体 Compute 可直接读取 Layer A/B 区分裸地与建筑障碍 |

---

## 7. 关键质量与精度红线

1. **坐标与深度**：严格遵守 [coordinatePrecision.md](coordinatePrecision.md)——CPU 双精度、GPU High/Low 相对相机、统一 Reverse-Z、禁止 log 深度。
2. **零帧内阻塞**：Resource Worker 负责解码/解压/切簇，Scene Worker 负责 GPU 构簇/高度场/渲染；热路径零逐帧 GPU 回读、零 `onSubmittedWorkDone` 串行等待。
3. **验证门禁**：每阶段须通过对应单测、`npm run check:wgsl`、真实 Chromium 原生 WebGPU WGSL/管线编译验证，以及真实可见 OffscreenCanvas 帧率与截图验收。

---

## 8. 详细工程实施计划（文件级拆分与验收门禁）

严格按已确认顺序 **T1 → T2 → T3 → T4** 推进，每阶段完成后独立跑通单测、构建、WGSL 编译与 Chromium 实机验收再进入下一阶段。

### 阶段 T1：高精度 `Terrain-RGB` + 拓扑上限升级 + 裸地形高度场底层

**目标**：解锁自定义厘米/毫米级 Terrain-RGB 编码、突破 `Uint16` / `gridSize=129` 限制、建立裸地形高度场（Layer A）基础数据层与全球底图骨架，同时保证现有 `GlobeSurface` / `ImagerySurfaceDraw` / HDR / TAA / `TerrainHeightQuery` 零回归。

- **1.1 协议与编码扩展（`shared` + `main`）**
  - [src/shared/terrain/TerrainRgb.ts](../src/shared/terrain/TerrainRgb.ts)：新增 `TerrainHeightEncoding`（默认 `{ kind: 'rgb24', base: -10000, interval: 0.1 }`，支持自定义 `base/interval` 如 `0.001` 毫米级，预留 `rgba32` / `float32` 判别联合与入口白名单校验）；`gridSize` 扩展至 `17 | 33 | 65 | 129 | 257`。
  - [src/main/terrain/TerrainRgbProvider.ts](../src/main/terrain/TerrainRgbProvider.ts)：透传 `encoding` 选项，保持不可变对象边界。
  - [src/shared/terrain/TerrainMeshData.ts](../src/shared/terrain/TerrainMeshData.ts)、[src/shared/tiling/createTerrainGridIndices.ts](../src/shared/tiling/createTerrainGridIndices.ts)、[src/shared/terrain/createTerrainGridEdges.ts](../src/shared/terrain/createTerrainGridEdges.ts)：索引与四边类型升级为 `Uint16Array | Uint32Array`，增加 `indexFormat: 'uint16' | 'uint32'` 与 `referenceHeight: number`（Float64 瓦片基准高程）。
- **1.2 无损高精度解码（`resource`）**
  - [src/resource/loaders/terrain/decodeTerrainRgbPng.ts](../src/resource/loaders/terrain/decodeTerrainRgbPng.ts)：按 `TerrainHeightEncoding` 参数化解码，计算每瓦片 `referenceHeight`（Float64）+ 相对高程（Float32），保留 alpha=0 / `noDataCode` → `NaN`；不经浏览器色彩管理或预乘。
  - [src/resource/loaders/terrain/createTerrainRgbMesh.ts](../src/resource/loaders/terrain/createTerrainRgbMesh.ts)：兼容 `gridSize=257`（`Uint32` 索引）与自定义 `heightRange`，并随包输出纯数值高度网格切片（含 1px Halo + min/max）供 Layer A 裸地形高度场复用。
- **1.3 Scene 端适配与 Layer A 骨架（`render`）**
  - [src/render/features/globe/GlobeSurface.ts](../src/render/features/globe/GlobeSurface.ts)、[EllipsoidSurfaceTile.ts](../src/render/features/globe/EllipsoidSurfaceTile.ts)、[ImagerySurfaceDraw.ts](../src/render/globe/imagery/ImagerySurfaceDraw.ts)：支持 `uint16 | uint32` 共享索引与高密瓦片发布。
  - 新增 `src/render/features/globe/heightfield/BareTerrainHeightfield.ts` + WGSL：建立 **全球固定经纬度底图**（默认 `2048×1024` `r32float` + `r8uint` meta）与托管瓦片高度场缓存池；低级地形瓦片发布时增量写入全球底图。
- **T1 验收门禁**：
  - 1 mm 自定义编码（`base=-500, interval=0.001`）在珠峰 8848.862 m 处的解码+重建误差 < 0.001 m；
  - `gridSize=257`（`Uint32` 索引）与 `ImagerySurfaceDraw`、HDR/TAA、`TerrainHeightQuery` 全通；
  - 既有 `TerrainRgb.test.ts`、`GlobeSurfaceRefinement.test.ts` 等全部单测通过，无回归。

---

### 阶段 T2：`Cesium Quantized-Mesh 1.0` 完整接入

**目标**：在不破坏 T1 的前提下完整打通 `Quantized-Mesh 1.0`，实现 `Terrain-RGB` 与 `Quantized-Mesh` 共用同一套四叉树、影像贴合、高度查询与裸地形高度场。

- **2.1 公共 Provider 与协议（`main` + `shared`）**
  - 新增 `src/main/terrain/QuantizedMeshProvider.ts`、`src/shared/terrain/QuantizedMesh.ts`、`src/shared/protocol/GlobeProtocol.ts` 扩展：支持传入 `url`（自动或显式解析 `layer.json`）、`bounds`、`maximumLevel`、`heightReference`、`requestVertexNormals`、`requestWaterMask`。
  - 新增 `src/shared/terrain/QuantizedMeshAvailability.ts`：解析 `layer.json` 稀疏 `available` 矩形树（支持 Mars3D 310 KB 级大可用性表 O(log N) 快速查询），并合并瓦片 Extension 4 的动态 `metadata.available`。
- **2.2 二进制 `.terrain` 解码器（`resource`）**
  - 新增 `src/resource/loaders/terrain/decodeQuantizedMesh.ts` + `QuantizedMeshLoader.ts`：
    - gzip 自动解压（支持预解压流与原始 gzip 字节，受控内存上限）；
    - 88B Header 解析（`center`、`min/maxHeight`、`boundingSphere`、`horizonOcclusionPoint`）；
    - ZigZag 顶点解码 + Float64 经纬度/椭球转局部 ECEF 坐标 + 地理 UV / `webMercatorT`；
    - High-Water-Mark `Uint16` / `Uint32` 三角索引解码与边界校验；
    - 四边顶点索引排序与无裂缝裙边生成；
    - Extension 1（八面体法线 `octvertexnormals`）、Extension 2（水体掩码 `watermask`）、Extension 4（`metadata`）。
- **2.3 `GlobeSurface` 多源统一与 Layer A 回写（`render`）**
  - 抽离 `src/render/resources/TerrainSourceLoader.ts` 统一抽象，使 `GlobeSurface` 无感知调度 `Terrain-RGB` 与 `Quantized-Mesh`（含 `availability` 剪枝、`TerrainFill` 兼容、`TerrainHeightQuery` TIN 射线/重心求交）。
  - 新增轻量顶视正交光栅 Pass，将新驻留的 `Quantized-Mesh` 瓦片高程 + 水体掩码写入 `BareTerrainHeightfield`（Layer A），实现双数据源高度场语义 100% 统一。
- **T2 验收门禁**：
  - 本地冻结样本 `plateauFuji10.terrain`、`plateauRoot.terrain`、`marsRoot.terrain`、`marsQinling10.terrain`、`marsQuantizedMesh.json` 字节级解码单测全过；
  - 本地生成的多级 `Quantized-Mesh` 金字塔（含 >65,535 顶点 `Uint32` 瓦片、八面体法线、水体掩码）在 Chromium 渲染无裂缝、高度查询与解析真值误差 < 0.05 m、Layer A 高度场正确填充。

---

### 阶段 T3：地形 Nanite 核心（GPU 构簇 + 双向 HZB + VisBuffer + 影像 Resolve）

**目标**：将双数据源地形全面升级为统一 Nanite 簇渲染，实现高密细节、平坦区自适应降密、山体↔建筑双向 HZB 遮挡与零 Overdraw VisBuffer。

- **3.1 GPU Compute 高度场实时构簇（`render` + WGSL）**
  - Resource Worker 彻底退出 `Terrain-RGB` 的 CPU 构网，仅上传 `r32float` 相对高度块（含 1–2px Halo）到 Scene Worker 高度场池；
  - 新增 `src/render/features/globe/nanite/TerrainHeightfieldClusterBuilder.ts` + `shaders/terrainBuildClusters.wgsl`：
    - 单瓦片按 4×4 / 8×8 子块并行 Compute 构簇（每簇 ≤128 三角）；
    - 依据簇内高差/曲率自动选择步长（平坦区 2×2/4×4、陡峭山脊 8×8/16×16），减少 70%+ 平坦区冗余三角；
    - 生成簇 3D 包围盒、法线锥、屏幕误差、边界锁缝/裙边，直接写入托管簇池（`NanitePagePool` Terrain Bank）。
- **3.2 `Quantized-Mesh` 轻量空间切簇（`resource` + `render`）**
  - 新增 `src/resource/loaders/terrain/clusterizeQuantizedMesh.ts`：在 Resource Worker 将 `.terrain` 三角网按莫顿码切分为 ≤128 三角紧凑簇（不跑 QEM），直接装入同一 `NanitePagePool` 与 `NaniteSceneTable`。
- **3.3 统一 Two-Pass 双向 HZB 与 `visResolveTerrain`（`render` + WGSL）**
  - 扩展 `NaniteSceneTable` / `NaniteCullPipeline` / `NaniteVisibilityPass` 标识地形簇（`surfaceType = terrain`），地形簇与建筑簇**共跑同一套 Two-Pass HZB 遮挡剔除与 `r32uint` VisBuffer 光栅**；
  - 新增 `src/render/features/virtualGeometry/unified/shaders/naniteVisResolveTerrain.wgsl`：
    - 复用 `naniteVisResolveCommon.wgsl` 解码地形像素与解析透视重心导数 `ddx/ddy`；
    - 首期采样现有 `ImageryCompositeTargets` / `ImageryTextureArrayPool`（保持 HDR / TAA 运动矢量 / 线框 / 簇 / LOD 调试视图完整可用）；
    - 冻结 `TerrainSurfaceMaterial` 内部着色结构，预留**专门地形 PBR 细节纹理**与**延迟管线 GBuffer**输出切点。
- **T3 验收门禁**：
  - 257+ 等效密度高密山体线框无裂缝、法线连续；
  - 同一场景叠加地形 + 9 段中国尊（`chinazun_v6`）：实测山体遮挡后方建筑与建筑遮挡后方地形簇的双向 HZB 剔除率 > 0 且无错误剔除/闪烁；
  - 所有新增 WGSL 通过 `npm run check:wgsl` + 真实 Chromium 原生模块与管线编译；2560×1440 帧率不低于现有 CPU 路径。

---

### 阶段 T4：实时双层高度场闭环（叠加模型 + 流体/注记消费契约）

**目标**：建成完整的 **Layer A（裸地形）+ Layer B（地形 + 模型复合）** 实时双层高度场服务，并交付全球流体模拟与注记系统的 GPU 消费接口与验收示例。

- **4.1 局部高精度嵌套环 / ROI 调度器（`render`）**
  - 新增 `src/render/features/globe/heightfield/SurfaceHeightfieldManager.ts`：
    - 管理 Layer A（全球固定底图 + 3–5 级局部高精嵌套环/ROI）与 Layer B（与局部高精环对齐的复合表面高度场 `r32float` + `r16uint` `surfaceMeta`）；
    - 支持两种锚定模式：`camera-follow`（面向注记与交互视域）与 `fixed-roi`（面向局部高精度流体模拟）；
    - 实现 Toroidal 环形滚动与包围盒脏区标记，**静止无变更帧 0 重绘**。
- **4.2 增量顶视正交光栅 Pass（叠加 Nanite / glTF 模型）**
  - 新增 `src/render/features/globe/heightfield/SurfaceHeightfieldRasterPass.ts` + WGSL：
    - 对脏区先从 Layer A 拷贝裸地形底面，再用正交顶视相机将相交的 **Nanite 簇（直接复用 `NanitePagePool`）与 glTF 模型**光栅化到 Layer B（Reverse-Z / Max-Height 深度测试写入最高表面高程 + 表面类别/模型 ID）；
    - 联动 `NaniteUnifiedRuntime` 挂载、卸载、样式隐藏、GPU 炸开与点击/炮击破坏事件自动标脏对应区域。
- **4.3 下游消费者契约与验收示例（`render` + `examples`）**
  - **全球流体消费接口**：暴露 `getHeightfieldGpuBindings()`（Layer A/B 纹理视图、全球/嵌套环地理参数 Uniform、版本号），编写最小浅水方程（SWE）测试 Compute 验证同时读取床面高程与建筑障碍顶高。
  - **注记消费接口**：新增公共 WGSL `sampleSurfaceHeightfield.wgsl` 与测试基准，验证万级注记在 GPU 批量求高（区分贴裸地 vs 贴中国尊屋顶/立面）无穿模、零逐帧 CPU 回读。
- **T4 验收门禁**：
  - 静止帧高度场更新耗时 = 0 ms（0 Pass 编码）；
  - 中国尊加载/破坏后，Layer B 仅重绘建筑所在脏区，破坏缺口处高度场实时下降；
  - 全球固定底图在相机大幅移动时状态保持连续不清空；局部高精环在 0.5–2 m/px 精度下与解析地形 + 模型真值一致。

---

## 9. 在线测试数据源方案（2026-12-26 真实 Chrome CORS 实测确认）

按用户要求，**Terrain-RGB 与 Quantized-Mesh 的端到端功能/渲染测试均以真实在线服务为主**，同时保留仓内冻结真实样本供离线 CPU 单测做字节级回归校验。

### 9.1 刚完成的真实 Chrome CORS 实测结果（2026-12-26）

| 数据源 | 类型与公式 | 实测状态（Chrome CORS） | 覆盖与特征 | 定位 |
| --- | --- | --- | --- | --- |
| **MapLibre Terrain-RGB**<br>`https://demotiles.maplibre.org/terrain-tiles/{z}/{x}/{y}.png` | 标准 Mapbox `rgb24`<br>`base=-10000, interval=0.1`（10 cm） | **200 / `cors`**<br>TileJSON 641 B (1452 ms)<br>`z12` 124 KB (1013 ms) | **仅覆盖奥地利因斯布鲁克阿尔卑斯山**（`11°–12°E, 47°–48°N`，z0–12，512² PNG，高差 555–3225 m） | **Terrain-RGB 标准兼容主力测试源**（阿尔卑斯山地） |
| **AWS Open Data 全球 RGB PNG**<br>`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png` | 同构线性 `rgb24`（Terrarium）<br>`base=-32768, interval=1/256`（**3.9 mm 高精度**） | **200 / `cors`**<br>北京 `z10` 27.9 KB<br>阿尔卑斯 `z12` 120 KB (1003 ms) | **免 Key 全球覆盖**（含北京中国尊、珠峰、全球大洋），256² 纯 8-bit PNG，与 Mapbox 共享同一条线性公式 `base + (R*65536+G*256+B)*interval` | **全球高度场 + 3.9 mm 高精度 + 叠北京中国尊主力在线测试源** |
| **日本 PLATEAU Quantized-Mesh**<br>`https://tile.plateauview.mlit.go.jp/terrain/layer.json` | `Quantized-Mesh 1.0`<br>`EPSG:4326` TMS，gzip | **200 / `cors`**<br>`layer.json` 440 B<br>富士山 `z10` 12.5 KB (**605 ms**) | 日本全境（富士山 `138.7274°, 35.3606°`，z0–18），**真椭球高**（708–3818 m），含 `octvertexnormals` + `metadata` | **Quantized-Mesh 1.0 在线主力测试源** |
| **Mapterhorn（备选）**<br>`https://tiles.mapterhorn.com/{z}/{x}/{y}.webp` | 同构线性 `rgb24`（Terrarium）<br>`base=-32768, interval=1/256`（3.9 mm） | **200 / `cors`**<br>北京 `z10` 77 KB (**532 ms**) | 免 Key 全球覆盖 + 局部 LiDAR 细化，512² WebP（需无损 WebP 解码扩展后接入） | 后续 WebP 扩展在线源 |
| **Mars3D Quantized-Mesh（备选）**<br>`https://data.mars3d.cn/terrain/layer.json` | `Quantized-Mesh 1.0`<br>`EPSG:4326` TMS | **本次实测失败**<br>（超时 / Failed to fetch） | 国内节点当前网络不可达；仓内保留 310 KB `marsQuantizedMesh.json` 稀疏树与样本供离线单测 | 离线夹具 / 备选源 |

> **关键发现**：Terrarium 编码 $(R \cdot 256 + G + B/256) - 32768$ 在数学上完全等价于 $-32768 + (R \cdot 65536 + G \cdot 256 + B) \cdot \frac{1}{256}$。因此只需将 `TerrainRgbProvider` 的 `encoding` 泛化为 `{ kind: 'rgb24', base, interval }`，就能用**同一套无损 PNG 解码器**同时支持 MapLibre（0.1 m）、AWS 全球（**3.9 mm 全球免费高精度**）与自定义 1 mm 编码，且 1 mm 极值精度另补轻量 CPU 单元测试即可。

### 9.2 离线 CPU 单测冻结样本（用于 CI / `npm test` 确定性回归）

- **Terrain-RGB**：[tests/fixtures/terrainRgb/maplibreAlps10.png](../tests/fixtures/terrainRgb/maplibreAlps10.png)、[maplibreAlps12.png](../tests/fixtures/terrainRgb/maplibreAlps12.png) + 合成 1 mm 珠峰精度单测样本。
- **Quantized-Mesh**：`artifacts/migration/terrainSources/2026-11-10-url-probe/` 下已冻结的 `plateauFuji10.terrain`、`plateauRoot.terrain`、`marsQuantizedMesh.json`（310 KB 大稀疏树）、`marsRoot.terrain`、`marsQinling10.terrain` + 合成 `>65,535` 顶点 `Uint32` / `watermask` 单测夹具。

---

## 10. 确认后的 `src/` 目录与文件树状结构

- `src/render/features/terrain/` 专管纯地形与裸地形高度场（Layer A），**零依赖 `model/`**；
- `src/render/features/heightfield/`（配合 `src/main/heightfield/` 与 `src/shared/heightfield/`）独立承载场景级复合表面高度场（Layer B，汇聚地形 + Nanite + glTF），统一输出给全球流体模拟与注记系统。

```text
src/
├── main/
│   ├── terrain/
│   │   ├── TerrainRgbProvider.ts                      # [既有] Terrain-RGB 数据源（T1 扩展高精度 encoding）
│   │   └── QuantizedMeshProvider.ts                   # [新增 · T2] Quantized-Mesh 1.0 数据源
│   └── heightfield/
│       └── SurfaceHeightfieldHandle.ts                # [新增 · T4] 高度场 ROI 配置与裸地/复合高程查询句柄
│
├── shared/
│   ├── protocol/GlobeProtocol.ts                      # [既有] Globe/Terrain Worker 协议（T1/T2 扩展）
│   ├── tiling/createTerrainGridIndices.ts             # [既有] 规则网格索引（T1 扩展 Uint32）
│   ├── heightfield/
│   │   └── HeightfieldContract.ts                     # [新增 · T1/T4] Layer A/B 契约、表面类别位与全球/环参数
│   └── terrain/
│       ├── TerrainMeshData.ts                         # [既有] 地形网格契约（T1 扩展 Uint32 / referenceHeight）
│       ├── TerrainRgb.ts                              # [既有] Terrain-RGB 校验与计划（T1 扩展 encoding / 257）
│       ├── TerrainHeightEncoding.ts                   # [新增 · T1] 高精度高程编码（Mapbox/AWS 3.9mm/1mm/RGBA32/Float32）
│       ├── QuantizedMesh.ts                           # [新增 · T2] Quantized-Mesh 1.0 协议与 layer.json 校验
│       ├── QuantizedMeshAvailability.ts               # [新增 · T2] 稀疏 availability 矩形树 O(log N) 查表
│       └── (其余既有 6 个文件: BoundingBox/FillMesh/GridEdges/Intersect/NormalEdges/ConstantGrid)
│
├── resource/
│   └── loaders/terrain/
│       ├── decodeTerrainRgbPng.ts                     # [既有] 无损字节 PNG 解码（T1 接入高精度 encoding）
│       ├── createTerrainRgbMesh.ts                    # [既有] Terrain-RGB 网格构建（T1 兼容 257/Uint32）
│       ├── createTerrainMeshNormals.ts                # [既有] 地形双精度法线
│       ├── TerrainRgbMeshLoader.ts                    # [既有] Terrain-RGB 解码 LRU 缓存
│       ├── extractTerrainHeightGrid.ts                # [新增 · T1/T3] 提取含 1-2px Halo 相对高度块 + min/max
│       ├── decodeQuantizedMesh.ts                     # [新增 · T2] .terrain 二进制解码
│       ├── QuantizedMeshLoader.ts                     # [新增 · T2] layer.json 与 .terrain 加载/缓存/取消
│       └── clusterizeQuantizedMesh.ts                 # [新增 · T3] Quantized-Mesh 莫顿码切簇（≤128 三角/簇）
│
└── render/
    ├── resources/
    │   ├── TerrainRgbSourceLoader.ts                  # [既有] Scene 侧 Terrain-RGB 请求合并与 Blob 缓存
    │   └── TerrainSourceLoader.ts                     # [新增 · T2] Scene 侧双源（RGB + QM）统一加载调度
    └── features/
        ├── globe/                                     # [既有 ×18] 地球四叉树、SSE、瓦片生命周期、高度查询与兜底着色
        ├── terrain/
        │   ├── BareTerrainHeightfield.ts              # [新增 · T1/T2] Layer A 裸地形高度场（全球底图 + 局部裸地底层）
        │   ├── shaders/
        │   │   ├── bareTerrainBlit.wgsl               # [新增 · T1] Terrain-RGB 高度块重采样写入 Layer A
        │   │   └── bareTerrainTinRaster.wgsl          # [新增 · T2] Quantized-Mesh TIN 顶视正交光栅写入 Layer A
        │   └── nanite/
        │       ├── TerrainHeightfieldPool.ts          # [新增 · T3] 托管 r32float 高度块池（含 Halo/LRU）
        │       ├── TerrainHeightfieldClusterBuilder.ts# [新增 · T3] GPU Compute 自适应步长实时构簇
        │       ├── TerrainNaniteRuntime.ts            # [新增 · T3] 地形 Nanite 总控
        │       ├── TerrainVisResolvePass.ts           # [新增 · T3] 专用地形 VisBuffer Resolve（首期接影像）
        │       ├── TerrainSurfaceMaterial.ts          # [新增 · T3] 地形表面着色抽象（预留专门地形纹理/GBuffer）
        │       └── shaders/
        │           ├── terrainBuildClusters.wgsl      # [新增 · T3]
        │           ├── terrainVisResolve.wgsl         # [新增 · T3]
        │           └── terrainSurfaceEval.wgsl        # [新增 · T3]
        └── heightfield/
            ├── CompositeSurfaceHeightfield.ts         # [新增 · T4] Layer B 复合高度场 + 面向流体/注记的统一 A+B 绑定
            ├── HeightfieldClipmapScheduler.ts         # [新增 · T4] camera-follow / fixed-roi、环形滚动与脏区合并
            ├── HeightfieldModelRasterPass.ts          # [新增 · T4] 增量顶视正交光栅（叠 Nanite / glTF 至 Layer B）
            └── shaders/
                ├── heightfieldModelRaster.wgsl        # [新增 · T4]
                └── sampleSurfaceHeightfield.wgsl      # [新增 · T4]
```

