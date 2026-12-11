# Nanite 统一 GPU 内核设计（MZTT 长期引擎底座）

日期：2026-12-10 · 状态：M1 实施冻结。本文档记录基于 M0 实测数据与既定约束冻结的新一代 Scene Worker Nanite GPU 内核架构。

---

## 1. 架构边界与复用范围

严格维持三入口隔离（`main` / `Scene Worker` / `Resource Worker` + 专用 `MessagePort`）以及默认 `adapter.requestDevice()` 实测硬件限额（零额外必填 feature）：

| 硬件限额 | 默认基线值 | 设计约束 |
|---|---|---|
| `maxBufferSize` | `256 MiB` | 单缓冲不超过 `128 MiB` |
| `maxStorageBufferBindingSize` | `128 MiB` | 单 `ChunkBank` 上限 `128 MiB` |
| `maxStorageBuffersPerShaderStage` | `8` | 每个 WGSL 阶段 storage 绑定严格 `<= 7` |
| `maxStorageTexturesPerShaderStage` | `4` | HZB 降采样每 dispatch 最多写 4 级 mip |
| `minStorageBufferOffsetAlignment` | `256 B` | 动态/切片偏移按 256 B 对齐 |
| `maxComputeWorkgroupStorageSize` | `>= 16 KiB` | 转码共享内存控制在 `~8.4 KiB` |

- **直接复用（不重写）**：离线 MZTT/MZFT、`src/resource/loaders/nanite/*`、`src/resource/cache/*`、`src/shared/nanite/*`、`ResourceClient`、`NaniteLoaderGroup`、`MeshoptGpuDecoder`、`GpuBufferManager`、`ShaderSystem`、HDR/TAA、`NativeGlassOit`，以及纯算法 WGSL 片段（`nativePageDecode.wgsl`、`translateHighLowRelativeToEye.wgsl`、`edgeScales()`、`nativeOcclusionBox.wgsl`、`fullyOccluded.wgsl`）。
- **M4 退役范围**：`unified` 在 M1–M3 通过内部开关隔离并排验证；M4 切换 `unified` 为默认后，安全删除旧 MZTT 胶水（`MzttGpuRootRaster`、`MzttGpuDetailRaster`、`MzttViewDetail` 等）、无引用原型 `NativeGpuLodSelector` 与旧 manifest 链路（`NativeModelCollection`、`NativeGpuDrawCompactor`），并清理 `OcclusionPass` 中反向 import 的 Nanite WGSL。

---

## 2. M0 基线与选型依据

M0 全量九段中国尊实测（`25,355` 页、`2,401,208` 簇，顶点数 `43..256`，三角数 `51..128`，守恒 `363,408,157` 顶点 / `294,704,124` 三角形）：

- **M0-A 编码与粒度**：
  - 现行展开 3:1（36 B/vtx）全量净荷 `12,476.63 MiB`；改用 `compact_bitpos_bitnorm_strip`（32 B 簇头 + 逐簇紧位宽 bit-packed 位置 + 逐簇 `2 × normBits` bit-packed 八面体法线 + UE5.9 原生 compressed strip 索引流）后，全量 9 段 `26,421` 页（`2,406,254` 簇，含 `1,066` 个纯根页）有效净荷从初版 `p21_oct4` 的 `5,088.10 MiB` 进一步降至 **`2,202.74 MiB`**（`-56.7%`，低于 UE5.9 原生 GPU `128 B` 簇头的 `2,423.44 MiB` 与固定槽 `3,036.56 MiB`），搭配 `16 KiB` Sub-page Chunk（`03-1` 实测内部浪费 **`10.43%`**，0 外部碎片）。
  - 整页固定槽（64K/128K）溢出 ~88.5% 的页，双档定长簇槽浪费 29.1%–38.7%，均已淘汰。
- **M0-B 真机剖析（`2561 × 1440`，RTX 4080 Laptop，`timestamp-query`）**：
  - `near_raf` 掉帧至 `135.41 FPS`（GPU `99.5%`，总 GPU `5.175 ms`），其中 **Compute 占 `3.691 ms`（71.3%）**，两遍不透明光栅仅 `0.431 ms`；每帧发射 `40.5` 个 compute pass（选簇 `14.88` + cluster list `19.85` + HZB `2.0` + 预测 `1.0`）。
  - `backingCount` 逼近 `505～511 / 512`，迫使 `146～170 / 442` 组件落回 CPU 索引兜底；`near_20hz` 触发 `4` 次 `TileGpuResidency` 整段卸载重装；`still` 静止帧仍每帧建 `1` 次全屏 HZB（`0.131 ms`）。

---

## 3. 核心设计决策与二进制布局

### 3.1 `NanitePagePool`（iPhone 兼容紧凑几何池）
- **多尺寸兼容池策略**：
  - 默认上限保持 **`512 MiB`** 兼容移动设备内存约束：`maxBytes <= 512 MiB` 时默认 `bankBytes = 32 MiB`（最多 16 个单 buffer bank）；当显式配置 `maxBytes > 512 MiB` 时，`bankBytes` 自动放大至 `Math.min(128 MiB, deviceStorageLimit)` 向下对齐 `16 KiB`。
  - 初始仅创建 **`1` 个 bank**（默认 `32 MiB`）；采用 **lowest-bank-first** 位图 freelist（`SlotFreelist`）将长寿页聚集到低号 bank；尾部整块 `ChunkBank` 活跃 chunk 归零并维持超过冷却窗口（默认 `10,000 ms`）后，自动 `releaseBacking` 归还给 `GpuBufferManager` / OS。
  - 辅助元数据表（`clusterDirectory` 等）均从 **小容量起步 + 2× 按需扩容**（`NANITE_INITIAL_CLUSTER_CAPACITY = 32,768` = `1.5 MiB`）。
- **单簇二进制布局（位于 `ChunkBank` 内，16 KiB chunk / 4,096 u32 words）**：
  - `Word 0`：`vertexCount[0..8] (9b, 1..256) | triCount[9..16] (8b, 0..128) | flags[17..19] (3b, bit0=forceF32) | normBits[20..24] (5b)`
  - `Word 1..3`：`originX/Y/Z`（`i32` UE 量化原点）
  - `Word 4`：`scaleBits`（`f32`：`exp2(-precisionExp) * 0.01`）
  - `Word 5`：`posBitsPacked`（`bx[0..4] | by[5..9] | bz[10..14] | sumPosBits[15..20]`，`forceF32` 时为 `0`）
  - `Word 6`：`normalWordOffset`（相对本簇 `Word 0` 的 u32 偏移）
  - `Word 7`：`stripWordOffset`（相对本簇 `Word 0` 的 u32 偏移，`triCount == 0` 时为 `0`）
  - 位置区（`flags bit0 == 0`）：`ceil(vertexCount * sumPosBits / 32)` 个 `u32`，顶点 `v` 按 `v * sumPosBits` 紧密 bit-pack 存放 `(qx, qy, qz)`；若 `bits > 21` 或强制回退则 `flags bit0 = 1`，存 `vertexCount × 3 f32` 局部坐标。
  - 法线区：`ceil(vertexCount * normBits * 2 / 32)` 个 `u32`，按 `v * normBits * 2` 紧密 bit-pack 存放 `(nx, ny)`（无损保留 UE 八面体整数）。
  - Strip 索引区（仅 `triCount > 0`）：`stripRefPrefixes (1 u32) + stripNewPrefixes (1 u32) + stripBitmasks (ceil(triCount/32) * 3 u32) + 4B对齐 5-bit IndexData (floor(stripRefCount*5/32)+1 u32) + 尾随保护零字 (1 u32)`。
- **全局 `ClusterRecord`（48 B = 12 u32）**：`aabbMin(vec3f)`, `chunkWordOffset(u32)`, `aabbMax(vec3f)`, `packedBankCounts(u32: bankId[0..7] | triCount[8..15] | cullMode[16..17] | blend[18] | triBand[19..20])`, `ownerPageSlot(u32)`, `pageLocalCluster(u32)`, `reserved0(u32)`, `reserved1(u32, 预留 materialId)`。

### 3.2 Shader 绑定预算（全部阶段 `<= 7` storage buffers）
- `naniteTranscode.wgsl`（3 storage）：`source(r)`, `parameters(r)`, `dstBank(rw)`。
- `naniteResolveRefsSame.wgsl`（3 storage）：`tasks(r)`, `bank(rw)`, `overflowCounter(rw)`。
- `naniteResolveRefsCross.wgsl`（4 storage）：`tasks(r)`, `srcBank(r)`, `dstBank(rw)`, `overflowCounter(rw)`。
- `naniteClusterRaster.wgsl`（`@group(0)` 6 storage）：`chunkBank(r)`, `clusterDirectory(r)`, `binnedRefs(r)`, `binWords(r)`, `instances(r)`, `transforms(r)`；`@group(1)` `ModelViewUniforms`（96 B）；`@group(2)` `RasterFrame`（128 B）。
- （M2/M3）`naniteLodSelect.wgsl`（7 storage）、`naniteHzbClassify.wgsl`（7 storage + HZB 纹理）、`naniteBinScatter.wgsl`（5 storage）。

### 3.3 M2–M4 全局调度与清理（后续阶段实现）
- **M2**：`NaniteSceneTable`（全局 freelist 实例/层级/页表 + 统一前 flush 上传）+ 单 pass `naniteLodSelect.wgsl`（workgroup 1-bit `reached` 支持 `<= 4,096` 节点，单遍 1-bit 滞后，位图请求）+ 全场景单路 `<=60 Hz` `NaniteFeedback`。
- **M3**：`NaniteHzbPyramid`（3-dispatch 共享内存降采样，静止 0 次、玻璃复用 `hzbMain`、`postPassedCount > 0` 才建下帧历史）+ 扁平 `dispatchWorkgroupsIndirect` 遮挡分桶（`32/64/128` 三档）+ `NaniteVisibilityState`（从 `WebGPUBackend` 抽离 TAA 相位 0/1 锁存）+ `TileGpuResidency` 3,000 ms 退场滞后 + `NativeGlassOit` 与 `PickPass` 接入。
- **M4**：默认切至 `unified` 并安全清理旧 MZTT/manifest 路径与反向依赖。
- **M5（后续）**：将 `NaniteRasterPass` 输出替换为 `rg32uint` / `r32uint` Visibility Buffer + 全屏 PBR Material Resolve Pass，并由 `PickPass` 直接读回单像素 ID。

---

## 4. 分阶段里程碑与硬验收门禁

1. **M1（存储池、GPU 转码/引用解析与光栅通路）**：`FreeSpanAllocator`、`NaniteLimits`、`NanitePagePool`、`NaniteRasterPass` 与 WGSL；CPU 单测 + 原生 NVIDIA Chrome 逐顶点/法线/索引/光栅像素等价性校验（`p21OverflowCount === 0`、销毁后 backing 归零）。
2. **M2（全场景扁平表与统一选簇）**：九段 8 机位 0 缺页、松手细化到齐稳定、`backingCount <= 40`、CPU 兜底 `= 0`、选簇 compute pass `= 1`。
3. **M3（遮挡、滞后、玻璃与点选）**：8 相位 TAA 下部侧面 3 次回访实绘簇 ID 差异 `= 0`、18/18 点选一致、M0-B 6 场景复测（`still` HZB `= 0`、rAF `computePass/帧 <= 6`、`tileRetire = 0`、销毁归零）。
4. **M4（切正与退役）**：三入口隔离、build/typecheck/wgsl/lint 与全量单测检查，移除旧代码并同步文档。
