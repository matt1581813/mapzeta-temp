# MZN v1 统一虚拟几何格式规范

`MZN v1`（MapZeta Nanite Format v1）是 MapZeta 虚拟几何子系统的统一资产格式，设计目标为彻底替代历史双轨格式 `MZTT v1` 与 `MZNP v1 / MZCP v1`：

- **单一几何形态**：不透明、镂空（`MASK`）与半透明玻璃（`BLEND`）统一打包为 Nanite 簇与多级 LOD DAG，不保留非 Nanite 网格旁路。
- **0–4 套 UV 完整支持**：原生支持 `UV0..UV3`（与 UE 5.9 `NANITE_MAX_UVS = 4` 对齐），采用 Mesh 级全局整数位置网格 + 2 的幂次固定步长 UV 整数网格，保证跨簇/跨页零裂缝且满足 8K 高倍率平铺精度。
- **确定性有序压缩**：支持 `raw`、`meshopt`、`meshopt-zstd` 三档编解码（不采用会重排拓扑的 Draco），100% 保留离线簇内顶点与三角形顺序，天然兼容 `MZFT v3` 要素拾取、样式、破坏与实时破碎。
- **页粒度与物理分包解耦**：支持离线配置 `128 KiB` / `256 KiB` 压缩页预算（并施加单页 `<= 64` GPU Chunk 的显存上限），支持 HTTP Range 分片容器（`4–8 MiB`）与无 Range 纯离散页包（1 页 = 1 `.bin`）两种部署模式。
- **零历史约束**：所有目录坐标与误差统一采用 **SI 米制 + `f32`**（根 `maxParentLodError = +Inf`），移除旧 `64` 页 / `8192` 簇 / `512` 节点硬上限，移除跨页顶点转码依赖（每页 `MZPG` 100% 自包含）。

---

## 1. 文件集合与职责边界

| 文件 | 目标体量 | 职责 |
|---|---|---|
| `<name>.mzn.json` | 2–15 KiB | 人类可读清单：格式版本、坐标系与包围盒摘要、流式配置（`pageBudgetBytes` / `packMode` / `codec`）、材质与纹理/SVT/NTC 引用、`root` 地址、`packs[]` 列表、可选 `featureSidecar`（`MZFT v3`）。**禁止存放大型数值数组。** |
| `<name>.root.bin` | 64–512 KiB（软上限 2 MiB，硬上限 16 MiB） | 一次请求完成首屏挂载：16 字节对齐的二进制 `MZRT` 头、`SCENE_TABLE`（Mesh 与 Instance 定长表）、全量 `MZDR` LOD 目录、`PAGE_DIRECTORY` 页定位表、全部 Mesh 常驻 `Page 0` 粗根页（含法线与 `UV0..UV3`）、可选 `SPATIAL_TEXEL_TABLE`。 |
| `pack_XXXX.bin`（Range 模式）<br>或 `p_XXXXXX.bin`（离散模式） | Range 模式：4–8 MiB（上限 16 MiB）<br>离散模式：128 KiB / 256 KiB | 存放细节页 `Pages 1..P-1` 的自包含 `MZPG v1` 载荷。Range 模式下按 `(lodLevel, mortonKey24)` 排布，运行时按逻辑页查缓存后仅对 Cache Miss 做 `HTTP 206` 相邻合并拉取。 |
| `<name>.mzft`（可选，BIM 资产） | 按需 Range | 复用 `MZFT v3`（含 `MZFB` 预计算包围盒与动态节点 Refit 块），按 `(meshIndex, localPageIndex, pageLocalCluster, triIdx / lv0)` 映射要素 ID。 |

**明确排除在 `root.bin` 之外的内容**：细节页 `Pages 1..P-1`、任何纹理像素 / SVT 瓦片 / NTC 潜空间块、精细要素表与业务属性表。

---

## 2. `<name>.mzn.json` 清单结构

```json
{
  "format": "mzn-v1",
  "version": 1,
  "coordinateSystem": {
    "upAxis": "Z",
    "units": "meters",
    "boundsMin": [-10.0, -10.0, 0.0],
    "boundsMax": [10.0, 10.0, 12.0]
  },
  "streaming": {
    "pageBudgetBytes": 262144,
    "maxGpuChunksPerPage": 64,
    "packMode": "range",
    "codec": "meshopt-zstd"
  },
  "root": {
    "uri": "fort8k.root.bin",
    "byteLength": 148224,
    "crc32": 305419896
  },
  "packs": [
    {
      "uri": "fort8k.pack_0000.bin",
      "byteLength": 2941312,
      "pageCount": 14
    }
  ],
  "materials": [
    {
      "name": "wall_1",
      "baseColorFactor": [1, 1, 1, 1],
      "roughnessFactor": 1.0,
      "metallicFactor": 0.0,
      "alphaMode": "OPAQUE",
      "alphaCutoff": 0.5,
      "doubleSided": false,
      "texCoord": 0,
      "albedoTexCoord": 0,
      "armTexCoord": 0,
      "normalTexCoord": 0
    }
  ],
  "featureSidecar": null,
  "summary": {
    "meshCount": 3,
    "instanceCount": 3,
    "totalPages": 17,
    "totalClusters": 2110,
    "sourceTriangles": 247320,
    "rootTriangles": 999,
    "maxUvSets": 1
  }
}
```

### 材质与多 UV 规则

- **SVT / NTC 材质**：单材质槽共享唯一虚拟页表或潜空间数组，架构上固定为每材质单一 `texCoord (0..3)`。
- **标准 PBR 材质**：`albedoTexCoord`、`armTexCoord`、`normalTexCoord` 各自独立支持 `0..3`；若三者相同走单次插值快路径，否则按引用通道分别求解析偏导 `(ddx, ddy)`，且法线切线基严格使用 `normalTexCoord` 的偏导。
- **透明语义**：`OPAQUE` 与 `MASK`（alpha-test）走不透明 VisBuffer；`BLEND` 走 Clustered Glass（`NaniteRasterPass.encodeGlass` + `NativeGlassOit`）。

---

## 3. `<name>.root.bin` 二进制布局（小端，16 字节对齐）

所有段偏移与长度均为 16 字节倍数（末尾零填充），可直接在 Resource Worker 中零拷贝构造 TypedArray 视图。文件长度上限为 `16 MiB`。

### 3.1 `MZRT` 文件头（64 字节 = 16 `u32`）

| 字节偏移 | 字段 | 类型 | 说明 |
|---:|---|---|---|
| `0` | `magic` | `u32` | `0x54525a4d` (`"MZRT"`) |
| `4` | `version` | `u32` | `0x00010000` (`major=1, minor=0`) |
| `8` | `totalBytes` | `u32` | 文件精确字节数（16 字节对齐） |
| `12` | `flags` | `u32` | bit0=`hasSpatialTexelTable`，bit1=`usesMeshopt`，bit2=`usesZstd`，bit3=`hasFeatures` |
| `16..23` | `sceneTableOffset`, `sceneTableBytes` | `u32 × 2` | Section 1 偏移与字节长 |
| `24..31` | `mzdrOffset`, `mzdrBytes` | `u32 × 2` | Section 2 偏移与字节长 |
| `32..39` | `pageDirOffset`, `pageDirBytes` | `u32 × 2` | Section 3 偏移与字节长 |
| `40..47` | `rootPagesOffset`, `rootPagesBytes` | `u32 × 2` | Section 4 偏移与字节长 |
| `48..55` | `texelTableOffset`, `texelTableBytes` | `u32 × 2` | Section 5 偏移与字节长（无则均为 0） |
| `56` | `totalGlobalPages` | `u32` | `PAGE_DIRECTORY` 条目总数 |
| `60` | `bodyCrc32` | `u32` | 字节 `[64..totalBytes)` 的 IEEE CRC-32（`0` 表示跳过校验） |

### 3.2 Section 1：`SCENE_TABLE`

子头（16 字节）：`meshCount (u32)`, `instanceCount (u32)`, `reserved0 (u32)`, `reserved1 (u32)`。

#### `MeshRecord`（96 字节 / 条，共 `meshCount` 条）

| 字节偏移 | 字段 | 类型 | 说明 |
|---:|---|---|---|
| `0..23` | `origin[3]` | `f64 × 3` | Mesh 局部坐标原点（瓦片/世界局部空间高精度基准） |
| `24..35` | `aabbMin[3]` | `f32 × 3` | Mesh 局部紧包围盒最小值（SI 米） |
| `36..47` | `aabbMax[3]` | `f32 × 3` | Mesh 局部紧包围盒最大值（SI 米） |
| `48` | `posStepMeters` | `f32` | 全局整数位置网格步长（建议 2 的幂次米，保证跨簇/跨页零缝） |
| `52` | `uvStep` | `f32` | 全局整数 UV 网格步长（默认 `2^-16 = 1/65536`） |
| `56` | `materialIndex` | `u32` | 对应 `.mzn.json` `materials[]` 下标 |
| `60` | `flagsAndUv` | `u32` | bits `0..2`: `uvSetCount (0..4)`；bit3=`blend`；bit4=`doubleSided`；bit5=`alphaMask`；bits `8..15`: `normBits (10..16)` |
| `64` | `globalPageStart` | `u32` | 在 `PAGE_DIRECTORY` 中的起始全局页下标 |
| `68` | `localPageCount` | `u32` | 本 Mesh 的局部页数（`1..65535`，`localPage 0` 恒在 `ROOT_PAGES`） |
| `72` | `totalClusters` | `u32` | 本 Mesh 总簇数 |
| `76` | `nodeCount` | `u32` | 本 Mesh 4 叉 BVH 节点数 |
| `80` | `groupCount` | `u32` | 本 Mesh DAG 组数 |
| `84` | `partCount` | `u32` | 本 Mesh DAG 分部数 |
| `88` | `mzdrByteOffset` | `u32` | 相对于 `MZDR` 段起点的字节偏移（16 字节对齐） |
| `92` | `mzdrByteLength` | `u32` | 本 Mesh `MZDR` 块字节长 |

#### `InstanceRecord`（80 字节 / 条，共 `instanceCount` 条）

| 字节偏移 | 字段 | 类型 | 说明 |
|---:|---|---|---|
| `0..23` | `translation[3]` | `f64 × 3` | 全双精度实例平移（与模型 `baseMatrix` 双精度合成后拆 `high/low`） |
| `24..59` | `linearColMajor[9]` | `f32 × 9` | 列主序 3×3 旋转/缩放/切变矩阵 |
| `60` | `meshIndex` | `u32` | 关联的 `MeshRecord` 下标 |
| `64` | `materialOverride` | `u32` | 覆盖材质下标（`0xffffffff` 表示沿用 Mesh 默认材质） |
| `68` | `componentId` | `u32` | 逻辑构件/实例编号（用于拾取与 BIM 样式） |
| `72` | `flags` | `u32` | bit0=`visible`，bit1=`doubleSidedOverride`，bit2=`blendOverride` |
| `76` | `reserved` | `u32` | 填 `0` |

### 3.3 Section 2：`MZDR`（每 Mesh 独立的 SI 米制 `f32` LOD 目录）

每个 Mesh 的 `MZDR` 块按 16 字节对齐依次存放，内部严格使用 **Mesh 局部页号 `localPageIndex (0..localPageCount-1)`** 与 **SI 米制 `f32`**。

#### 块头（48 字节 = 12 `u32`）

| word | 字段 | 说明 |
|---:|---|---|
| `0` | `magic` | `0x52445a4d` (`"MZDR"`) |
| `1` | `version` | `1` |
| `2` | `nodeCount` | 4 叉 BVH 节点数（`>= 1`） |
| `3` | `rootCount` | 根节点数（`>= 1`） |
| `4` | `clusterCount` | 总簇数（`>= 1`） |
| `5` | `groupCount` | DAG 组数（`>= 1`） |
| `6` | `partCount` | DAG 分部数（`>= 1`） |
| `7` | `parentCount` | 父替换关系数 |
| `8` | `groupPageLinkCount` | `groupPageList` 长度 |
| `9` | `locationCount` | `partLocations` 长度 |
| `10` | `parentClusterCount` | `parentClusters` 长度 |
| `11` | `levelCount` | 最大 LOD 层级数 |

#### 紧随块头的 10 个定长数组（4 字节对齐顺序排列）

1. **`nodes`**：`nodeCount * 4` 个子槽，每子槽 **16 `u32`（64 B）**（与 GPU `NANITE_NODE_CHILD_WORDS = 16` 同构）：
   - `w[0..3]`：`f32 lodSphere[4]`（`cx, cy, cz, radius`，SI 米）
   - `w[4..6]`：`f32 boxCenter[3]`（SI 米）
   - `w[7]`：`f32 minLodError`（SI 米，非负有限值）
   - `w[8..10]`：`f32 boxExtent[3]`（SI 米；无效槽写 `-1.0`）
   - `w[11]`：`f32 maxParentLodError`（SI 米；**根节点必须写 `f32 +Infinity`**，防止远景整模剔除）
   - `w[12]`：`u32 flags`（bit0=`isLeaf`，bit16=`stopDescent`；空槽写 `0`）
   - `w[13]`：`u32 childStart`（内部节点：子 `nodeIndex`；叶槽：局部起始簇号；空槽：`0xffffffff`）
   - `w[14]`：`u32 childCount`（内部节点：`1..4`；叶槽：`numClusters (1..511)`）
   - `w[15]`：`u32 groupIndex`（叶槽：所属 `group` 下标；内部/空槽：`0xffffffff`）
2. **`roots`**：`u32[rootCount]`（根节点下标）。
3. **`clusterLod`**：`clusterCount * 6` `u32`（每簇 24 B）：
   - `w[0..3]`：`f32 lodSphere[4]`（SI 米）
   - `w[4]`：`f32 lodError`（SI 米）
   - `w[5]`：`u32 packedMeta`（bits `0..15`=`localPageIndex (u16)`，bits `16..23`=`lodLevel (u8)`，bit24=`FULL_LEAF`）
4. **`pageClusterOffsets`**：`u32[localPageCount + 1]`（每局部页簇数前缀和，`pageClusterOffsets[localPageCount] == clusterCount`）。
5. **`groups`**：`groupCount * 6` `u32`：`(pageListOffset, pageListCount, partOffset, partCount, parentOffset, parentCount)`。
6. **`groupPageList`**：`u32[groupPageLinkCount]`（局部页号列表）。
7. **`parts`**：`partCount * 6` `u32`：`(localPage, firstClusterInPage, numClusters, leafCounter_i32, locationOffset, locationCount)`。
8. **`partLocations`**：`u32[locationCount]`（打包的 `node * 4 + child` 槽位号）。
9. **`parents`**：`parentCount * 4` `u32`：`(parentGroup, parentPart, clusterOffset, clusterCount)`。
10. **`parentClusters`**：`u32[parentClusterCount]`（被替换的父分部内簇偏移）。

### 3.4 Section 3：`PAGE_DIRECTORY`（32 字节 / 条，共 `totalGlobalPages` 条）

明确区分 `globalPageId`（本表行号 `0..totalGlobalPages-1`）与 `localPageIndex`（Mesh 内页号 `0..mesh.localPageCount-1`，`0` 为常驻根页）：

| 字节偏移 | 字段 | 类型 | 说明 |
|---:|---|---|---|
| `0` | `meshIndex` | `u32` | 所属 `MeshRecord` 下标 |
| `4` | `localPageIndex` | `u16` | Mesh 内页号（`0` = 常驻根页，`1..65535` = 细节页） |
| `6` | `packIndex` | `u16` | 所属 `.mzn.json` `packs[]` 下标；`0xffff` 表示内联在 `root.bin` `ROOT_PAGES` 段 |
| `8..15` | `byteOffset` | `u64` | 在对应 `pack`（或 `ROOT_PAGES` 段起点）内的精确字节偏移 |
| `16` | `compressedBytes` | `u32` | `MZPG` 完整页字节长（含 48 B 页头） |
| `20` | `uncompressedBytes` | `u32` | 解压后逻辑体字节长（不含 48 B 页头） |
| `24` | `clusterCount` | `u16` | 本页簇数（`1..512`） |
| `26` | `codecId` | `u8` | `0 = raw`，`1 = meshopt`，`2 = meshopt-zstd` |
| `27` | `gpuChunkCount` | `u8` | 解包为 GPU 16 KiB `ChunkBank` 所需的精确 Chunk 数（约束 `<= 64`，即单页 GPU 显存 `<= 1 MiB`） |
| `28` | `meta` | `u32` | bits `0..7`=`lodLevel (u8)`，bits `8..31`=`mortonKey24` |

### 3.5 Section 4：`ROOT_PAGES`

按 `meshIndex` 顺序拼接所有 `localPageIndex == 0` 的 `MZPG v1` 载荷（每页 16 字节对齐）。

### 3.6 Section 5：`SPATIAL_TEXEL_TABLE`（可选，32 字节 / 条）

子头（16 字节）：`cellCount (u32), 0, 0, 0`。每条 32 字节：`f32 aabbMin[3]`, `f32 aabbMax[3]`, `f32 texelFactor`, `u32 materialIndex`。

---

## 4. 自包含几何页 `MZPG v1` 格式

每一页（包括 `Page 0` 与细节页 `1..P-1`）100% 自包含，无跨页顶点引用依赖。

### 4.1 页头（48 字节 = 12 `u32`，始终未压缩）

| word | 字段 | 说明 |
|---:|---|---|
| `0` | `magic` | `0x47505a4d` (`"MZPG"`) |
| `1` | `version` | `1` |
| `2` | `codecId` | `0 = raw`，`1 = meshopt`，`2 = meshopt-zstd` |
| `3` | `flags` | bits `0..2`=`uvSetCount (0..4)`，bit3=`widePosDelta`（1=12B `u32[3]`，0=8B `u16[4]`），bits `8..15`=`normBits (10..16)` |
| `4` | `clusterCount` | 本页簇数（`1..512`） |
| `5` | `totalVertices` | 本页所有簇顶点数总和 |
| `6` | `totalTriangles` | 本页所有簇三角形数总和 |
| `7` | `posStepMetersBits` | `f32` 位模式，须与 `MeshRecord.posStepMeters` 一致 |
| `8` | `uvStepBits` | `f32` 位模式，须与 `MeshRecord.uvStep` 一致 |
| `9` | `tocBytes` | 未压缩的 `ClusterToc + ClusterUvOrigin` 总字节数 |
| `10` | `payloadBytes` | 解压后（Zstd 之后、Meshopt 解码之前）载荷段精确字节数 |
| `11` | `bodyCrc32` | 页头之后压缩体字节的 IEEE CRC-32（`0` 表示跳过） |

### 4.2 载荷结构与编解码链

- 当 `codecId == 2`（`meshopt-zstd`）：页头之后的全部字节为**单一标准 Zstd 帧**，解压后精确等于 `tocBytes + payloadBytes`，内部为与 `codecId == 1` 完全相同的 Meshopt 结构流。
- 解开外层 Zstd（若有）后，按顺序包含：
  1. **`ClusterToc[clusterCount]`**（每条 **24 字节**）：
     - `u16 vertexCount (1..256)`, `u16 triangleCount (1..128)`
     - `i32 posOriginQ[3]`（Mesh 全局整数网格上的簇原点）
     - `u8 bx`, `u8 by`, `u8 bz`, `u8 lodLevel`（位置 delta 位宽 `0..21` 与精确 LOD 层级）
     - `u32 clusterFlags`（bit0=`hasUv`，bit1=`rawTris`，bit2=`fullLeaf`）
  2. **`ClusterUvOrigin[clusterCount * uvSetCount]`**（每条 **12 字节**，按簇主序、UV 集次序排列）：
     - `i32 uvOriginQ[2]`（Mesh 全局 `uvStep` 整数网格上的簇原点）
     - `u16 uvShiftU`, `u16 uvShiftV`（移位幂 `0..15`，`scale = (1 << shift) * uvStep`）
  3. **流长度头**（`(3 + uvSetCount) * 4` 字节）：依次记录以下各流在当前编码下的字节长度：
     - `posStreamBytes`
     - `normStreamBytes`
     - `triStreamBytes`
     - `uvStreamBytes[0..uvSetCount-1]`
  4. **顶点与索引流**（`codecId == 0` 为原始字节；`codecId == 1 | 2` 对每条流分别应用 `meshopt_encodeVertexBuffer` 确定性保序压缩，解码端调用 `MeshoptDecoder.decodeVertexBuffer`）：
     - **Position Delta 流**：`widePosDelta == 0` 时每顶点 `u16[4] = (dx, dy, dz, 0)`（stride = 8 B）；`widePosDelta == 1` 时每顶点 `u32[3] = (dx, dy, dz)`（stride = 12 B）。重建位置：`vec3f(posOriginQ + deltaQ) * posStepMeters`。
     - **Octahedral Normal 流**：每顶点 `u16[2] = (qx, qy)`（stride = 4 B），`normBits` 精度。
     - **Triangle Tuple 流**：每三角形 `u32 = i0 | (i1 << 8) | (i2 << 16)`（stride = 4 B），100% 保持原始 `(i0, i1, i2)` 顺序（不旋转 `lv0`）。
     - **UV Delta 流 `s = 0..uvSetCount-1`**：每顶点 `u32 = du | (dv << 16)`（stride = 4 B），解码后与 GPU ChunkBank 的 `packedUv` 字面布局一致，可直接整块 `Uint32Array.set` 拷贝。

### 4.3 离线封页双阈值与物理分包

- **可配逻辑页预算**：`--page-kb 128 | 256`（默认 `256 KiB`），封页同时受以下上限约束：
  - `compressedBytes <= pageBudgetBytes`（`131072` 或 `262144`）
  - `clusterCount <= (pageBudgetBytes <= 131072 ? 128 : 256)`
  - `gpuChunkCount <= 64`（确保任何 1–4 UV 页解压到 GPU 16 KiB `ChunkBank` 均 `<= 1 MiB`）
- **物理分包模式**：
  - `--pack-mode range`（默认，`--pack-mb 4`，上限 `16 MiB`）：将细节页按 `(lodLevel 升序, mortonKey24 升序)` 顺序打包到 `pack_XXXX.bin`。
  - `--pack-mode discrete`：每页单独写为 `p_XXXXXX.bin`（单包约 `128 KiB` 或 `256 KiB`），不依赖 HTTP Range。

---

## 5. MapZeta 运行时 GPU ABI 与 Worker 管线约定

### 5.1 GPU 16 KiB `ChunkBank` 4-UV 布局

- `ClusterHeader.word[0]`：
  - bits `0..8`：`vertexCount (1..256)`
  - bits `9..16`：`triangleCount (1..128)`
  - bits `17..19`：`flags`（bit0=`F32_POS`，bit1=`HAS_UV`，bit2=`RAW_TRIS`；`MZN v1` 固定使用量化整数位置 `!F32_POS` + `RAW_TRIS`）
  - bits `20..24`：`normBits (0..16)`
  - bits `25..27`：**`uvSetCount (0..4)`**（兼容保护：若为 `0` 且 `HAS_UV` 置位则视为 `1`）
- `ClusterHeader.word[1..3]`：`posOriginQ.xyz`（`i32`）；`word[4]`：`posStepMeters`（`f32`）。
- `ClusterHeader.word[5]`：bits `0..20` 存 `bx | (by << 5) | (bz << 10) | (sumPosBits << 15)`；bits `21..31` 存簇内相对偏移 `uvWordOffset (0..2047)`。
- 连续 UV 表（从 `chunkWord + uvWordOffset` 起）：每套 UV 步长 `uvSetStride = 4 + vertexCount` words：
  - `uvBase + 0..3`：`minU, minV, scaleU, scaleV`（`f32`，由 `uvOriginQ * uvStep` 与 `(1 << shift) * uvStep` 导出）
  - `uvBase + 4 .. + 4 + vertexCount - 1`：`du | (dv << 16)`
- 采用量化位置后，即便满载 256 顶 / 128 面 / 4 套 UV 的极限簇也仅占 `<= 1840 words (7.19 KiB) < 8 KiB`，单个 16 KiB Chunk 稳定容纳 **2 个满载 4-UV 簇**（1-UV 簇可容纳 **4 个/Chunk**），避免内部碎片。

### 5.2 材质表 `texCoord` 位分配（零 Uniform 膨胀）

- `NanitePbrMaterialRecord.layersAndFlags.w`：bits `8..9`=`albedoTexCoord`，bits `10..11`=`armTexCoord`，bits `12..13`=`normalTexCoord`，bit `14`=`alphaMask`，bits `16..23`=`alphaCutoffU8`。
- `NaniteSvtMaterialRecord.svtMeta.z`：bits `8..9`=`texCoord`（保留 `svtMeta.w = matVirtualDim` 不变；同步更新 `naniteVisResolveSvt.wgsl` 与 `naniteSvtFeedback.wgsl`）。
- `NaniteNtcMaterialRecord.ntcMeta.w`：bits `8..9`=`texCoord`（保留 bits `16..31 = weightRow` 不变）。

### 5.3 GPU 反馈与剔除底座升级

- `NaniteHierarchyPacker`：`locationGroup` / `locationPart` 升级为 `Int32Array`；支持直接装载 SI 米制 `f32` `MZDR`（不乘 `0.01`，不经 `binary16`）。
- `priorityHash` 与 `request` 位图：
  - `priorityHash` 键改为按资源编码：`0x80000000u | ((resourceSlot & 0x7fffu) << 16u) | (localPage & 0xffffu)`（支持 `32,768` 独立资源 × `65,536` 局部页）。
  - `NaniteFeedback` 按 `u32` word 先判 `w === 0` 快速跳过；`packedBankCounts` 7-bit 调试页号采用非零折叠 `pageIndex === 0 ? 0 : ((pageIndex - 1) % 127) + 1`。

### 5.4 Resource Worker 缓存与 Range 合并管线

严格遵守三线程隔离（网络、缓存、解码、ChunkBank 预打包全部在 Resource Worker 执行，通过专用 `MessagePort` 零拷贝 Transfer 给 Scene Worker）：

1. **按逻辑页先查缓存**：使用规范化键 `(modelCacheId, "p:" + globalPageId)` 走 OPFS 打包快路径查询单页压缩态 `MZPG`。
2. **仅对 Cache Miss 做 Range 合并**：将未命中页按 `(packIndex, byteOffset)` 排序，在同分片内对 `gap <= 16 KiB` 且合并后总长 `<= coalesceTargetBytes`（可配 `128 KiB | 256 KiB`，硬上限 `384 KiB`）的区间发单次 `HTTP 206` 请求。
3. **严格 `206` 保护**：校验响应状态码为 `206` 与 `Content-Range`；若服务端忽略 Range 返回 `200` 且文件大于 `512 KiB`，取消多余并发请求，防止多路并发整包洪峰。
4. **拆分入库 + 预打包 Transfer**：按 `PAGE_DIRECTORY` 拆回单页写入 OPFS 批量缓存，解码后直接在 Resource Worker 按 16 KiB 装箱产出连续 `chunkBytes` 与 `clusterMeta`，Transfer 给 Scene Worker；Scene Worker 按每帧上传预算批量 `queue.writeBuffer` 安装，禁止逐簇微粒度 `writeBuffer` 与帧外 `queue.submit`。
