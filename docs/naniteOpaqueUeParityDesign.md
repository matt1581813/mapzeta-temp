# MapZeta 不透明 Nanite 对齐 UE 5.9.0 实施设计（`Opaque-1 → Glass-1 → M4`）

> 状态记录（2026-12-11）：
> - **`Opaque-1`（已完成，tag `v0.6.0-nanite-opaque1`）**：UE 5.9 自适应 1–3 层 `NodeCull` + Two-Pass Reverse-Z HZB + 无条件步进水位线，全景 `orbit_raf` 不透明耗时 `0.5221 ms`。
> - **`Opaque-2`（已完成，tag `v0.6.0-nanite-opaque2`）**：硬件 `RenderBundle` 直写 `r32uint` Visibility Buffer + `O(1)` 位移 `8×8` tile 分类 + 3-bank 延迟解析与 `1px` Pick（`orbit_raf` `0.5897 ms`、`near_raf` `0.8885 ms`、`GPU 61%`、峰值缓冲记账 `297.67 MB`）。
> - **`Opaque-3`（已完成，tag `v0.6.0-nanite-opaque3`）**：`4 MiB` 合并 staging、每帧上传字节硬预算、4096-slot GPU 优先级反馈哈希表、3 槽反馈环与池水位 `< 85%` `15,000 ms` 滞回 / 页级 LRU。
> - **`Glass-1`（已完成，commit `2c554fb`，tag `v0.6.0-nanite-glass1`）**：半透明 `NativeGlassOit` 改用 `16×16` 稀疏瓦片 `drawIndirect`、显式 `textureLoad(opaqueDepth)` 提前剔除、稳态自清理 `heads`/`tileSeen`（零全屏清零）、1–2 层快路径与 `144 B` 紧致 12 层排序；`orbit_raf` 半透明耗时 `0.1638 ms`、`near_raf` `0.3241 ms`（降幅约 **70%**）。
> - **`M4`（默认切换 + 旧代码彻底退役 + RTX 4080 单因子消融已完成）**：[ModelCollection.ts](../src/render/features/model/ModelCollection.ts) 与 `Scene` / `WebGPUBackend` 移除旧 Nanite/MZTT 路径，默认无条件启用 `NaniteUnifiedRuntime`；已通过 `C:/AI/tools/safe-delete.ps1` 安全回收 **76 个旧条目 / 96 个文件（1,004,350 字节）**；原生默认构建通过拾取 `18/18`、TAA 3 次回访 `0` 差异、销毁零泄漏与 7 轨迹 `239–240 FPS` 验收，并完成四组单因子消融对照（详见第 5 节）。
> - **隔离约定**：严格保持三入口隔离（`main` / `render` / `resource`）、Scene Worker 独占渲染、不修改 MZTT/MZFT 资产格式、Resource Worker 及跨 Worker `MessagePort` 协议。

---

## 1. 参考基线与复用来源

1. **UE 5.9 参考源码（严格只读）**：
   - 资产/页 ABI 基线：`D:/ue_code/UE_5.9-preview-source`（commit `726c6b8ecaf688541ecab4dac2c4829a86afec84`）。
   - GA 正式版对比：`D:/ue_code/UE_5.9.0-nanite-ref`（tag `5.9.0-release`，commit `3eff67728f3af055923319b71972e86b39cc77bd`）。已核实两版间 `NaniteDefinitions.h`、strip 编码、转码与集群剔除 ABI 零破坏性变化（仅 `NaniteDataDecode.ush` 将 `ShadingBin` 由 14 bit 扩至 16 bit）。
   - 核心算法来源：UE 5.9 `NaniteHierarchyTraversal.ush` / `NaniteHierarchyTraversalCommon.ush` 的 `GetNodeCullGroupCount` / `GetNodeCullSplit` 自适应 1–3 层间接步进（`Copyright Epic Games, Inc. All Rights Reserved.`，授权源码，不可当作 MIT/Apache 开源依赖）。
2. **`ericflo/webgpu-virtual-mesh`（`Apache-2.0`）**：
   - `Opaque-1` 借鉴其 `mip-0` 快路径、1-tap 早退与 3 角并行 HZB 采样模式（移植并适配 MapZeta 的 Reverse-Z `min` 金字塔）。
   - `Opaque-2`/`Opaque-3` 规划借鉴其 `vis_tri_cull` 簇内顶点 LDS 复用与 4-word bitmask ballot 压实、`r32uint` 硬件 Visibility Buffer + `8×8` tile 分类解析，以及 4 MiB 合并 staging 节流（均改写为符合 MapZeta `High/Low RTE + Reverse-Z + 多 bank 32 MiB 池` 的实现并保留来源声明）。

---

## 2. M3 真机基线（9 段中国尊，RTX 4080 Laptop，`2561×1440`）

来自 M3 验收数据（不含后台 `+700 MiB` 外部 VRAM 突发干扰轮）：
- `still`：`239.00 FPS`，不透明子 pass（`Forward opaque`）均值 **`0.206 ms`**。
- `orbit_raf`：`239.65 FPS`，`nanite.lodSelect (0.201) + hzbMain (0.075) + hzbPostAndGlass (0.130) + hzbHistory (0.036) + Forward opaque (0.198) + Opaque post (0.008)` 合计 **`~0.648 ms`**（其中剔除 + HZB 含玻璃分类占 **`0.442 ms`**）。
- `near_raf`：`232.34 FPS`，上述不透明及剔除/HZB 合计 **`~1.028 ms`**（其中剔除 + HZB 占 **`0.628 ms`**），`writeBuffer` 达 `801–954 KB/帧`，出现 `55 ms` 偶发单帧长尾，3 秒硬退休触发 `2` 次回收及 `250–306` 次 HTTP 206 重拉；跨轮 TAA `lower_side` `visit1` 在 `1:32` 临界处因 `±hyst` 发生 64-cluster 切换。

---

## 3. 分阶段实施设计

### 3.1 `Opaque-1` · UE 5.9 自适应多层 `NodeCull` + 三级 Two-Pass HZB

- **WebGPU 1.0 Core 约束**：全管线禁止 Persistent Threads、禁止 64-bit 原子、禁止 Subgroup、单阶段 storage buffer `≤ 7`（不超过 Core 下限 8），且同一次 dispatch 内绝不让同一 buffer 同时绑定为 `INDIRECT` 与 `read_write STORAGE`。
- **坐标与深度不变量**：所有实例原点与变换均在 GPU 内通过 `translateHighLowRelativeToEye`（CPU High/Low + 相对相机坐标）投影，统一 Reverse-Z（`1` 近 `0` 远，`min` HZB 规约）。
- **场景表（`NaniteSceneTable.ts`）**：
  - 移除单资源 `4096 / 8192 / 64` 人为上限；`groupPages` 改为可变长 `(offset, count)` 表。
  - `resources` 与 `hierarchy` 合并为单一动态扩容 `staticSceneBuffer`，释放 1 个 compute binding 槽位。
  - `HierarchyChild` 扩至 `16 × u32`（`64 B`），补读 `FPackedHierarchyNode` 原有紧致子节点 AABB（`Misc0.xyz` / `Misc1.xyz`），`buildBootstrapRootDirectory` 同步填充。
  - `registerResource` 验证树节点无多父合并并检查父子误差/包围球单调性，违例子节点打 `NANITE_CHILD_FLAG_STOP_DESCENT`（回退 1 层步进）。
  - `selectionState` 移除旧 bin 计数器段，改为 `request` + 双 bank ping-pong `historyBank0 / historyBank1`（提交后翻转校验 parity）。
- **GPU Compute 阶段（替换原 `naniteLodSelect + naniteBinScatter + naniteHzbClassify + naniteVisibleDispatch`）**：
  1. `naniteInstanceCull.wgsl`：视锥（当前帧）+ Reverse-Z HZB（Main 用历史帧，遮挡或超出历史视口则入 `occludedInstances` 由 Post 救援）+ 预计算并缓存 `208 B` `visibleInstances`（含当前/历史 RTE `clipOrigin` 与 `linearCols`），展开存活根到 `nodeQueueA`。
  2. `naniteNodeCull.wgsl`：`nodeQueueA ↔ nodeQueueB` Ping-Pong Indirect 循环，移植 UE 5.9 `GetNodeCullGroupCount` / `GetNodeCullSplit`（`budget = 512`，单步 1–3 层）。在 leaf 评估精确单调 LOD 误差 + AABB 视锥 + Reverse-Z HZB；去除 3× 整树滞回重扫；Main 遮挡兄弟子节点聚合 4-bit 掩码入 `occNodes`；缺失页按现有 2-bit 位图回填 `selectionState`。
  3. `naniteClusterCull.wgsl`：簇级误差 + AABB 视锥 + HZB 剔除；玻璃分流 `glassCandidates`；Main 遮挡簇入 `postCand`；存活不透明簇写入 `workArena` `accepted` 区并统计 bin，由既有 `naniteHzbBin.wgsl` 分配并散射至 `binnedRefs`，保留 `NaniteRasterPass` 兼容以独立量化 `Opaque-1` 收益。
  4. `NaniteHzbPyramid`：`mip0` 默认升级为 `prevPow2(depthWidth) × prevPow2(depthHeight)`（`2561×1440 → 2048×1024`），保留 `halfResolution` 配置项供 Chrome 单因子对比；`naniteHzbSample.wgsl` 实现 `mip-0` 快路径 + 1-tap 早退 + 3 角并行读取。
- **验收门槛**：9 段中国尊 0 报错/0 泄漏；TAA 3 轮重访 `visit0 == visit1 == visit2`（`diff = 0`）；`mainCull + postCullAndGlass + hzbHistory` 较 M3（全景 `0.442 ms` / 近景 `0.628 ms`）显著下降且视觉一致。

### 3.2 `Opaque-2` · 硬件直写 `r32uint` Visibility Buffer + `8×8` Tile 延迟解析（已完成）

- 每 `32 MiB` pool bank 末尾预留 `16 B` 零保护尾消除跨字边界分支（`NanitePagePool.ts` `BANK_GUARD_TAIL_BYTES = 16`）。
- **结构核查与收敛**：初版落地软件 `naniteTriCull` 实测后查明九段中国尊 `MZTT` 资产中 **3,176 / 3,176 个不透明实例全标记 `doubleSided`**（无法背面剔除），且 TAA `0.55 px` 静止保护窗使亚像素剔除几乎无效（仅剔除 `2.33%–4.27%`，却额外耗费 `0.3006 ms` 并增加 `~69.3 MB` `visClusters`/`survivingTris` 缓冲）。遂安全回收无用软件 `triCull` 着色器，改为复用 `binnedRefs` + 硬件 `SURFACE_MODES`（`ccw`/`cw`/`none`）预录制 `RenderBundle` 直写 `r32uint` VisBuffer（`14.1 MiB`）+ Reverse-Z 深度，`visId = valid(1) | batchGroup(3) | refIdx(21) | triIdx(7)`。
- `naniteVisClassify.wgsl`（`@workgroup_size(8, 8)`）通过 `O(1)` 右移 `(visId >> 28u) & 7u` 统计非空瓦片；`naniteVisResolve.wgsl` 按每批 `3` bank 分批（片段阶段严格 `3 + 4 = 7` storage buffer），嵌入 `Forward opaque surface and motion` 首部做解析重心坐标着色与 TAA motion/surface 输出（并预留双阶段扩展接入法线/PBR）；`naniteVisPick.wgsl` 实现 1 像素直读 `visBuffer + binnedRefs + clusterDirectory` 解码 `tri.x`。
- **实测结果（RTX 4080，`2561×1440`）**：`0` 报错/`0` 泄漏；关 TAA Pick `18/18`；TAA 3 次重访 `0` 差异；`orbit_raf` 不透明 **`0.5897 ms`**（`240.01 FPS`、`GPU 61%`）；`near_raf` 不透明 **`0.8885 ms`**（其中光栅+分类+解析 `0.3962 ms`，快于 Stage 1 前向光栅 `0.4548 ms`），峰值缓冲记账 `297.67 MB`。

### 3.3 `Opaque-3` · 流式合并上传节流与优先级页级 LRU（已完成）

- `NanitePagePool` 增加持久化 3-slot 复用 staging（每 slot 起步 `1 MiB`、上限 `4 MiB`），单帧多页按 `(sourceBuffer, bank)` 合并为 `1` 次 `nanite.pageTranscode` + `1` 次 `nanite.pageResolveRefs`；页内依赖引用查表升级为单调 `O(log C)` 二分查找。
- `NaniteUnifiedRuntime` 增加每帧安装字节硬预算（稳态 `768 KiB/帧`，挂载/相机跃迁恢复窗口 `1000 ms` 内 `2 MiB/帧`，`≤ 8 页/帧`，`≤ 3 ms`，单页超限保底放行），以及 Hi-Z 预热反馈门控与 `3-slot` 持久化源字节 `writeBuffer` 环。
- 反馈端由全表线性扫描升级为 `4,096`-slot GPU 开放寻址误差优先级哈希表 + `3-slot` 环形 `MAP_READ` + `Float64Array` 52-bit 键排序。
- 池水位 `< 85%` 时将离屏 tile 与外围 entry 滞回放宽至 **`15,000 ms`**，高水位由池内页级 LRU 精准替换非 pin 叶子页。
- **实测结果（RTX 4080，`2561×1440`）**：`0` 报错 / `0` 泄漏；`ge50ms = 0`；关 TAA Pick `18/18`；TAA 3 次重访 `0` 差异；`postDestroyBuffers` 全归 `0`。
  - `near_20hz`：`pageTranscode` dispatch `1154 → 177`（`-84.7%`），`maxMs` `42.1 → 21.9 ms`，`tileRetires` `2 → 0`，`writeBuffer` `1276.1 → 347.17 KB/帧`，`238.32 FPS`。
  - `near_raf`：`pageTranscode` dispatch `927 → 15`（`-98.4%`，严格 `1×/帧`），`maxMs` `21.3 → 6.7 ms`，`tileRetires` `2 → 0`，`writeBuffer` `848.1 → 69.93 KB/帧`，`239.97 FPS`。
  - `rotate_raf`：HTTP 206 重拉 `39 → 2`（`-94.9%`），`239.41 FPS`。

### 3.4 `Glass-1` · 半透明稀疏瓦片精确链表 OIT（已验收，待打标）

- **D3D12 / WebGPU UAV Late-Z 关键机制与显式剔除**（[nativeGlassCollect.wgsl](../src/render/features/virtualGeometry/shaders/nativeGlassCollect.wgsl)、[NativeGlassOit.ts](../src/render/features/virtualGeometry/NativeGlassOit.ts)、[NaniteRasterPass.ts](../src/render/features/virtualGeometry/unified/NaniteRasterPass.ts)）：
  - 实测确认在 Windows D3D12 / Dawn 下，含 `var<storage, read_write>`（UAV）原子写与 `discard` 的片元着色器无法启用 `[earlydepthstencil]`：若撤销 `textureLoad(opaqueDepth)` 改用只读硬件 `depthStencilAttachment`（`depthReadOnly: true`），深度测试会退化为 **Late-Z**，导致被不透明墙体遮挡的背面玻璃在丢弃前已完成 `atomicAdd`/`atomicExchange` 写入（实测 `collect` 耗时翻 3 倍 `0.1077 → 0.3579 ms`、节点膨涨至 `3.18M`、混凝土出现 `40/55` 蓝边穿透）。
  - 因此 `collectFragment` 必须无 `depthStencil`，先执行 `xy >= dims || color.a <= 0.0 || pixel.z < textureLoad(opaqueDepth, vec2i(xy), 0)` 提前 `discard`，再执行链表原子写入。
- **`16×16` 稀疏瓦片调度与稳态零清空**：
  - 首写像素（`old == 0u`）原子登记 `tileSeen[tileId]`，将非空瓦片追加至 `activeTiles` 并递增 `counters[2]`；顶点着色器 `tileQuad` 配合 `drawIndirect(screen.counters, 4)` 仅光栅化有玻璃的 `16×16` 瓦片。
  - `resolveGlass` 入口在 `link == 0u` 判退前于 `(xy.x & 15u) == 0u && (xy.y & 15u) == 0u` 原位清零 `tileSeen[tileId]`，并对活跃像素自清理 `heads[pIdx] = 0u`；稳态帧跳过对 `heads` / `tileSeen` 的全缓冲 `clearBuffer`，每帧仅 `copyBufferToBuffer` 重置 `20 B` 计数器（若跳过 `resolve()` 则下帧自动回退全清）。
- **快路径、紧致排序与显存收敛**：
  - 1–2 层像素走零数组快路径；3 层以上改为仅存 `depths[12] + packedRg[12] + packedBa[12]`（`144 B`，可扩至 16 层 `192 B`；原 32 层为 `640 B`），第 12 层之后折叠进 `tailColor` 尾部吸收，并保留 `nearestDepth` 供 `TemporalSurfaceShaders.translucentFragment` 写入运动向量；`MAX_OIT_NODES` 从 `8M` 收紧至 `4M`（约节省 `61 MiB` 显存）。
- **实测结果（RTX 4080，`2561×1440`）**：`0` 报错 / `0` 泄漏；`ge50ms = 0`；关 TAA Pick `18/18`；TAA 3 次重访 `0` 差异；`postDestroyBuffers` 全归 `0`。
  - 半透明总耗时（`MZTT transparent clusters + MZTT transparent color and temporal coverage`）：
    - `still`：`0.5856 → 0.1707 ms`（`-70.9%`，Resolve `0.5098 → 0.0188 ms`）；
    - `orbit_raf`：`0.5514 → 0.1638 ms`（`-70.3%`，已快于 UE 5.9 默认 `RenderTranslucency` `0.1795 ms`）；
    - `near_raf`：`1.0876 → 0.3241 ms`（`-70.2%`，`near_raf` `fps-gpu` 由 `229.65 FPS` 恢复至 `240.01 FPS`）。
  - 稀疏瓦片与节点实采：`whole_tower` 活跃瓦片 `1,552 / 14,490`（`10.71%`）、节点 `509,623`；`lower_side` 活跃瓦片 `5,739 / 14,490`（`39.61%`）、节点 `1,840,769`（低于 `4,000,000` 上限，无溢出）。
  - 视觉对比 `Opaque-3` 非 HUD 像素：`whole_tower` `>5/255` 差异仅 `0.002%`、`mean = 0.6365`；`lower_side` `>5/255` 差异仅 `0.056%`、`mean = 0.759`。

---

## 4. 半透明渲染选型、UE 5.9 `AVBOIT` 对比与大量叶片（Foliage）高过绘架构约定

### 4.1 MapZeta `Glass-1` vs UE 5.9 正式版半透明管线

依据 UE 5.9.0 正式版源码（`Engine/Source/Runtime/Renderer/Private/OIT/AVBOIT.md`、`Nanite/NaniteTranslucency.cpp`、`Shaders/Private/OITCommon.ush`）及项目[透明对照计划](naniteTransparencyComparisonPlan.md)：
- UE 5.9 通过 `r.OIT.Method` 支持三档：`0`（传统物体级排序，即[九段基线](naniteNineDefaultResults.md)中的 `0.1795 ms`，`AVBOIT = 0`）、`2`（MLAB，强依赖硬件 **ROV**，WebGPU 1.0 Core 不支持）、`1`（默认 **AVBOIT**，SIGGRAPH 2025 自适应体素 OIT，共 6 步：GPU depth-warp LUT → `1/8` 分辨率消光 splat → Async Compute 3D 积分 → `16×16` 零透射早退深度 → 全分辨率 3×`R11G11B10` MRT → Dual-Source Blending 合成）。
- **结论**：对于 MapZeta 的建筑幕墙、水体、BIM/CAD 玻璃外壳等中低层数（`1–16` 层）硬表面半透明场景，**`Glass-1` 的稀疏瓦片逐像素精确链表 OIT 更优**：
  1. **画质与边缘锐度**：全分辨率逐像素精确排序，无 `AVBOIT` 的体素近似问题（同深度切片退化混合、`8×8` Froxel 边界渗色、相机进入大包围盒内自适曲线失效，以及实测多层颜色夹具差 `1/48/48`）；
  2. **TAA 兼容**：Resolve 直接提供精确 `nearestDepth` 供 `temporalStaticGlassOutput` 使用；
  3. **WebGPU 1.0 Core 契合度**：仅需 `Collect + 稀疏 drawIndirect Resolve` 2 个 Pass，不依赖 Async Compute 重叠隐藏开销、SM6 WaveMerge 原子归并及 Dual-Source Blending，且在整栋场景下已取得 `0.1638 ms` 优于 UE 无 OIT 基线（`0.1795 ms`）。

### 4.2 高过绘边界约束（为何仅限制 Resolve 为 16 层不够）

- **约束本质**：即使将 `resolveGlass` 排序上限设为 16 层（寄存器从 12 层 `144 B` 微增至 `192 B` 仍很轻量），若极端场景出现每像素 `50–200` 层叠加过绘（如密集半透明叶片、烟雾、粒子）：
  1. `collectFragment` 仍会在链表尾插入前对所有 `200` 个片元执行 `atomicAdd`，迅速耗尽固定容量的 `nodes` 池并在溢出后 `discard` 丢失前景表面；
  2. `resolveGlass` 仍必须沿 `node.next` 指针追完全部 `200` 个节点，导致长链表指针跳转与带宽雪崩。

### 4.3 后续海量叶片（Foliage）与高过绘场景的架构落地约定

为支撑后续大规模植被叶片资产接入，统一遵守以下分桶与防溢出准则，严禁让百层叶片拥塞进玻璃 OIT 链表：

1. **实模叶片与 Alpha-Test 叶片优先走不透明 / Masked Nanite 主链路（核心准则）**：
   - 带枝干、三维实模叶片或 `alphaMode = MASK`（二值裁剪 / Alpha-to-Coverage + TAA 抗锯齿）的树叶**必须**归入不透明 Nanite VisBuffer 与深度流程。
   - 收益：免费继承 Two-Pass Reverse-Z HZB 遮挡剔除、Cluster 级 LOD、`r32uint` 高效硬件光栅与正常运动向量 TAA，**零 OIT 节点分配、无过绘排序负担**。
2. **真·高过绘柔边半透明（Soft Foliage / 花瓣 / 烟雾 / 粒子）独立分桶**：
   - 若少量植物资产必须使用多层软边缘半透明贴图混合（且存在大量叠层），**不写入 `NativeGlassOit` 链表**，应单独建立低成本的 **WBOIT（Weighted Blended OIT，单 Pass 硬件加性混合 `accum` + `reveal`，零原子操作、零节点池、内存与耗时对叠层数 $O(1)$ 恒定）** 渲染桶；待未来需要彩色穿透染色时再扩展轻量 Froxel VBOIT（同样复用不透明深度，禁用 `SceneColor` 折射采样）。
3. **硬表面精确链表 OIT 自身抗溢出加固路线**：
   - **排序层数与动态池容量**：硬表面 OIT 可按需由 `12` 层微调至 **`16` 层**（`192 B`）；将 `nodes` 池由固定上限改为 **按需 `2×` 弹性扩容**（如起步 `1M` 节点 = `16 MiB`，发生溢出时下一帧自动扩至 `8M`），既减少闲置显存又避免突发溢出；
   - **链表 + WBOIT 混合兜底 / 远端截断（可选扩展）**：若将来仍出现几十层玻璃叠加走廊，可对 `NativeGlassOit` 增加每像素节点计数上限（如 `≤ 16`）：超出 `16` 节点或池满后不再 `discard`，改落入硬件加性 WBOIT 兜底附件合成背景尾层；或配合粗略由近及远提交及 per-pixel `atomicMin` 记录最远保留深度实现超出层提前早退。

---

## 5. M4 旧代码彻底退役与 RTX 4080 单因子消融试验

### 5.1 M4 代码退役与解耦清单

1. **架构切换与保留模块解耦**：
   - [ModelCollection.ts](../src/render/features/model/ModelCollection.ts)：移除 `naniteUnified` 开关及所有旧 `NativeModelCollection` / `installTile` / `MzttViewDetail` / `NaniteStreamingManager` / `NaniteDrawStatistics` 路径，MZTT 无条件走 `NaniteUnifiedRuntime`；拒绝已退役的旧 `'nanite'` manifest 类型。
   - 保留通用基础设施解耦重用：[OcclusionPass.ts](../src/render/features/occlusion/OcclusionPass.ts) 仅保留普通 glTF 遮挡与深度金字塔；[PickPass.ts](../src/render/features/picking/PickPass.ts) 移除 `'cluster'` 管线并保留 `tokenLayout` / `clusterToken` 供统一管线拾取；[NativeGlassOit.ts](../src/render/features/virtualGeometry/NativeGlassOit.ts) 精简旧 cluster bundle（collect 管线由 12 降至 6，保留 indexed 玻璃与核心 `collectLayout`/`resolve` 阶段，`nativeGlassCollect.wgsl` 保留 `collectIndexed` 与统一 `NaniteRasterPass` 使用的 `collectCluster`）；`TileComponent` 与 `MzttDetailCandidate` 迁入 [readTilePlacement.ts](../src/render/features/virtualGeometry/mztt/readTilePlacement.ts)；[NativeRootPrimitive.ts](../src/render/features/virtualGeometry/NativeRootPrimitive.ts)、[MzttPick.ts](../src/render/features/virtualGeometry/mztt/MzttPick.ts)、[TileGpuResidency.ts](../src/render/features/virtualGeometry/mztt/TileGpuResidency.ts)、[NaniteLoaderGroup.ts](../src/render/resources/NaniteLoaderGroup.ts)、[SceneGeometryWork.ts](../src/render/pipeline/contracts/SceneGeometryWork.ts) 及 [WebGPUBackend.ts](../src/render/gpu/WebGPUBackend.ts) 清理遗留绑定与 `legacyFilter` 分支。
2. **安全回收统计（`C:/AI/tools/safe-delete.ps1` → 同盘回收区 `C:\AI\recovery\trash`）**：
   - 共退役 **76 个条目（96 个文件，合计 `1,004,350` 字节 / `~980.8 KiB`，100% 核验通过）**：
     - 渲染源码 TS **27** 个：`virtualGeometry/mztt/{installTile,MzttGpuDetailRaster,MzttGpuRootRaster,MzttViewDetail}.ts`（4 个）+ `virtualGeometry/` 下旧 LOD/Bank/Pool/ClusterRaster/Compactor/StreamingManager/Manifest 等（23 个）；
     - 遗留 WGSL **23** 个：`virtualGeometry/shaders/*.wgsl`（22 个）+ `picking/shaders/clusterPick.wgsl`（1 个）；现保留全项目 `216` 个 `.wgsl`；
     - 遗留测试 **13** 个单元测试 + **12** 个浏览器验收目录（`tests/browser/{mzttCache,native*}`）+ **1** 个 `tests/browser/occlusion/nativeClusters.ts`（`NativeRootPrimitive.test.ts` 与 `TileGpuResidency.test.ts` 解耦保留，`tools/projectConfig.json` 已并入 `NativeGlassOit.test.ts`）。
   - M4 正式构建产物：3 个严格隔离入口、`738` 个源文件输入；`dist/mapzeta.js` `149 inputs / 151,546 B`、`dist/workers/sceneWorker.js` `562 inputs / 3,563,777 B`、`dist/workers/resourceWorker.js` `138 inputs / 337,531 B`。

### 5.2 M4 原生默认构建实机验收（RTX 4080 Laptop，`2561×1440`）

直接加载未改动的 `dist/workers/sceneWorker.js`（零调试参数注入）：
- **正确性与稳定性**：无 TAA Pick **`18/18`**；TAA 3 次往返重访 `within = [0, 0, 0]`、`crossDiffs = 0`；`destroy()` 后 `postDestroyBuffers` 全部归 `0`（`peakBudgetChargedBytes = 351,583,296 B ≈ 335.3 MiB`）；全过程 `0` console/page/WebGPU 报错、`0` 次 `≥50 ms` 长帧。

| 场景 | Submit FPS | 最大帧间隔 ms | 整卡 GPU 均值 / 峰值 | `mainGpuMs` | 不透明耗时 ms（Cull+HZB / Vis） | 半透明耗时 ms（Collect / Resolve） |
| --- | ---: | ---: | --- | ---: | --- | --- |
| `still` | `240.01` | `5.6` | `43.25% / 44%` | `0.866` | `0.2574` (`0 / 0.2574`) | `0.1637` (`0.1440 / 0.0197`) |
| `orbit_20hz` | `239.97` | `5.7` | `47.00% / 48%` | `0.918` | `0.5791` (`0.3143 / 0.2648`) | `0.1613` (`0.1418 / 0.0195`) |
| `orbit_raf` | `238.84` | `23.3` | `53.67% / 54%` | `1.180` | `0.5836` (`0.3196 / 0.2640`) | `0.1576` (`0.1378 / 0.0198`) |
| `rotate_raf` | `239.40` | `24.2` | `53.27% / 55%` | `1.172` | `0.5839` (`0.3216 / 0.2623`) | `0.1507` (`0.1328 / 0.0179`) |
| `zoom_20hz` | `239.67` | `12.3` | `47.17% / 49%` | `0.943` | `0.6235` (`0.3555 / 0.2680`) | `0.1643` (`0.1435 / 0.0208`) |
| `near_20hz` | `239.00` | `16.9` | `55.00% / 63%` | `1.252` | `0.8607` (`0.4615 / 0.3992`) | `0.2903` (`0.2398 / 0.0505`) |
| `near_raf` | `240.00` | `5.7` | `59.50% / 71%` | `1.531` | `0.7690` (`0.3726 / 0.3964`) | `0.3079` (`0.2464 / 0.0615`) |

### 5.3 中国尊 9 区段玻璃双面（`doubleSided`）资产审计

扫描 9 个 `.mztt` 材质与 placement 目录（`flags & 4`）：**全楼 3,839 个构件全部开启 `doubleSided = true`**（0 个单面构件，0 个 indexed glass）：
- `bottom`：122（不透明 120 + 玻璃 2）｜ `01`：371（323 + 48）｜ `02`：286（246 + 40）｜ `03`：261（229 + 32）｜ `04`：225（193 + 32）｜ `05`：253（213 + 40）｜ `06`：238（198 + 40）｜ `07`：228（180 + 48）｜ `top`：1,855（1,474 + 381）
- 合计：**不透明 3,176 个**（全双面）、**玻璃 663 个**（全 `native` 聚类、全双面）。

### 5.4 RTX 4080 单因子消融试验结果（`2561×1440`，`P0 / 2475 MHz` 同构编译对比）

以未补丁同构包 `A0_single` 为对照基准，每次仅修改单一项编译 `sceneWorker` 验证对应机制净收益与代价（像素差异在**关 TAA + 排除左上角 HUD** 下精确统计；首次全量连跑期间 `A2_hzbFull near_raf` 与 `A3` 曾受短暂驱动降频至 100% 占用干扰，下表性能取锁定 `P0 / 2475 MHz` 复核实测，实绘簇/三角与 OIT 节点取 `whole_tower` / `lower_side`）：

| 消融组（单一改动） | 全景/近景实绘不透明三角 | 全景/近景 OIT 节点数 | `orbit_raf` 耗时 (cullHzb / vis / glass) | `near_raf` 耗时 (cullHzb / vis / glass) | 关键净影响与画质差异（关 TAA 去 HUD） |
| --- | --- | --- | --- | --- | --- |
| **`A0_single`（M4 完整基线）** | `770,800` / `895,367` | `513,032` / `1,841,742` | `0.3246` / `0.2607` / `0.1641` ms | `0.3935` / `0.3973` / `0.3245` ms | `240 / 234–237 FPS`，`GPU 50%–62%`，`mainGpu 0.87–1.57 ms` |
| **`A1_noHzb`**（保留视锥/LOD，仅关 HZB 剔除） | `1,077,886` **`(+39.8%)`** / `1,449,764` **`(+61.9%)`** | `509,623` / `1,840,890` | `0.3029` / `0.3177` **`(+21.9%)`** / `0.1714` ms | `0.3992` / `0.4761` **`(+19.8%)`** / `0.3157` ms | HZB 拦截 `39%–63%` 背面三角并净降 Vis 光栅 **`19%–24%`**；画质 **`>2/255` 差异 `0.000%`**（`maxD=1`） |
| **`A2_hzbFull`**（`2048×1024` 全分辨率 HZB vs `1024×512`） | `766,607` `(-0.54%)` / `893,096` `(-0.25%)` | `512,517` / `1,841,743` | `0.3967` **`(+22.2%)`** / `0.2590` / `0.1755` ms | `0.5271` **`(+34.0%)`** / `0.3964` / `0.3243` ms | 全分辨率让 HZB 多耗时 `+0.072~+0.134 ms`，而 Vis 仅省 `~0.001 ms`，证实 **`halfResolution=true` 最优** |
| **`A3_glassSingleSided`**（强制玻璃 `cullMode: back`） | `770,800` / `895,367` | **`249,857 (-51.3%)`** / **`904,840 (-50.9%)`** | `0.3217` / `0.2593` / **`0.1240 (-24.4%)`** ms | `0.4125` / `0.3970` / **`0.2272 (-30.0%)`** ms | 节点减半、半透明快 `24%–30%`；但改变双面材质致 **`>16/255` 差异全楼 `6.86%`、近景 `25.31%`**（须保持双面或从资产改单壁） |
| **`A4_oit16`**（Resolve 排序由 12 层扩至 16 层） | `770,800` / `895,367` | `511,274` / `1,840,890` | `0.3165` / `0.2621` / `0.1616` ms | `0.3840` / `0.3982` / `0.3054` ms | 12 层+尾部吸收与 16 层**画质 `>2/255` 差异 `0.000%`**（`maxD=1`），省下 `25%` 寄存器栈（`144 B vs 192 B`） |

### 5.5 跨阶段演进消融总表（MapZeta `M3 → M4` vs `UE 5.9 Preview`）

| 阶段里程碑 | 核心模块演进 | 全景 `orbit_raf` 不透明 / 半透明 GPU ms | 近景 `near_raf` 不透明 / 半透明 GPU ms | 峰值帧间 / 关键流送与显存收益 |
| --- | --- | --- | --- | --- |
| **UE 5.9 Preview（Unlit, 无 HDR/AA）** | C++ Nanite + `r.OIT.Method=0` | `Nanite::DrawGeometry 0.4563` / `Translucency 0.1795` | — | `326.1 / 310.95 FPS`，WDDM 专用显存 `~1,595 MiB`（池 `576 MiB`） |
| **M3 基线（WebGPU 原旧路径前序）** | 旧多步 CPU/GPU 细化与 Forward | `~0.648`（cullHzb `0.442`）/ 独立排序 | `~1.028`（cullHzb `0.628`）/ 独立排序 | 近景 `writeBuffer 801–954 KB/f`，存在 `55 ms` 偶发长尾与 `250–306` 次 HTTP 206 重拉 |
| **`Opaque-1`（`v0.6.0-nanite-opaque1`）** | 自适应 1–3 层 NodeCull + 统一场景表 + 三级 HZB | `0.5221` (`0.3251` cullHzb) / `—` | `0.8881` (`0.4333` cullHzb) / `—` | 去除 3× 滞回重扫与人为数量上限；TAA 跨轮重访实现 `0` 差异 |
| **`Opaque-2`（`v0.6.0-nanite-opaque2`）** | 硬件 `RenderBundle` 直写 `r32uint` VisBuffer + `8×8` 分批解析 | `0.5897` / 全屏 32 层 OIT `~0.551`（仅 resolve `0.4682`） | `0.8885`（光栅+解析 `0.3962`）/ `~1.088`（仅 resolve `0.9625`） | 峰缓冲记账 `297.67 MB`；`1px` VisBuffer Pick `18/18` |
| **`Opaque-3`（`v0.6.0-nanite-opaque3`）** | `4 MiB` 合并 staging + 帧上传预算 + `4096`-slot hash + LRU | `0.6286` / `0.5514` (`resolve 0.4793`) | `0.9314` / `1.0876` (`resolve 0.9799`) | `near_raf maxMs 21.3→6.7 ms`、`transcode 927→15`、`wb 848→69.9 KB/f`、`rotate_raf 206: 39→2` |
| **`Glass-1 + M4`（默认唯一路径，当前工作区）** | `16×16` 稀疏 `drawIndirect` OIT + 稳态自清理 + 旧代码彻底退役 | **`0.5836`** / **`0.1576`**（`238.8 FPS`, `mainGpu 1.18 ms`, `GPU 53.7%`） | **`0.7690`** / **`0.3079`**（`240.0 FPS`, `mainGpu 1.53 ms`, `GPU 59.5%`） | 玻璃 `-70%`（全景低于 UE 无 OIT `0.1795 ms`），OIT 显存 `-61 MiB`，退役 `96` 个旧文件（`~981 KiB`） |
   - **玻璃双面审计待办**：后续择机对 9 段中国尊玻璃组件做一次 `doubleSided` 几何属性审计与背面剔除 A/B 实验（核实是闭合双壁薄盒还是单面薄片，以决定是否还能进一步裁剪玻璃 collect 开销）。
