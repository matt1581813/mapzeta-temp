# MapZeta 不透明 Nanite 对齐 UE 5.9.0 实施设计（`Opaque-1 → Opaque-3`）

> 状态记录（2026-12-11）：
> - **`Opaque-1`（已完成，tag `v0.6.0-nanite-opaque1`）**：UE 5.9 自适应 1–3 层 `NodeCull` + Two-Pass Reverse-Z HZB + 无条件步进水位线，全景 `orbit_raf` 不透明耗时 `0.5221 ms`。
> - **`Opaque-2`（已完成，tag `v0.6.0-nanite-opaque2`）**：经实测调整为硬件 `RenderBundle` 直写 `r32uint` Visibility Buffer + `O(1)` 位移 `8×8` tile 分类 + 3-bank 延迟解析与 `1px` Pick（`orbit_raf` `0.5897 ms`、`near_raf` `0.8885 ms`、`GPU 61%`、峰值缓冲记账 `297.67 MB`）。
> - **当前阶段（已完成 `Opaque-3`，tag `v0.6.0-nanite-opaque3`）**：`4 MiB` 合并 staging、每帧上传字节硬预算、4096-slot GPU 优先级反馈哈希表与池水位 `< 85%` `15,000 ms` 滞回 / 页级 LRU。
> - **下一步 / 现阶段进行中（`Glass-1`）**：半透明 `NativeGlassOit` 专题优化（Early-Z 硬件剔除、`16×16` 稀疏 Tile 驱动、自清理零全屏清空、`144 B` 紧致排序与 Fast-path），及随后的 `M4` 默认切换（`naniteUnified = true`）与旧管线清理。
> - **隔离约定**：在 `Opaque-1 → Opaque-3` 全部完成真机验收前，[ModelCollection.ts](../src/render/features/model/ModelCollection.ts) 中 `naniteUnified` 保持默认 `false`；不修改 MZTT/MZFT 资产格式、Resource Worker、缓存及跨 Worker `MessagePort` 协议；Scene Worker 独占渲染。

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
