# MapZeta 不透明 Nanite 对齐 UE 5.9.0 实施设计（`Opaque-1 → Opaque-3`）

> 状态记录（2026-12-11）：
> - **当前阶段**：`Opaque-1` 实施与真机验收中。
> - **后续规划阶段**：`Opaque-2`（`naniteTriCull` + `r32uint` Visibility Buffer + `8×8` tile 延迟解析）、`Opaque-3`（`4 MiB` 合并 staging、每帧字节硬预算与页级 LRU）、半透明 `NativeGlassOit` 专题优化及 `M4` 默认切换（`naniteUnified = true`）与旧管线清理——以上均为后续待实施规划，尚未落地。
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

### 3.2 `Opaque-2` · `naniteTriCull` + `r32uint` Visibility Buffer + `8×8` Tile 延迟解析（规划）

- 每 `32 MiB` pool bank 末尾预留 `16 B` 零保护尾消除跨字边界分支。
- 新增 `naniteTriCull.wgsl`（`@workgroup_size(128)`）：每簇预缓存 `48 B` `resolvedClusterHeaders`；唯一顶点 1× 解包变换进 `4 KiB` LDS `smClip`；每三角 1× 调用 `decodeStripTriangle()`；依次做齐次 `det3` 背面/零面积剔除（跨近裁剪面准确，光栅统一 `cullMode: 'none'`、每 bank 1 次 `drawIndirect`）、视锥、亚像素像素中心覆盖（TAA 时放宽至 1px 保护以允许静止帧复用 `survivingTris`）及可选单三角 Hi-Z；4-word `atomicOr` ballot 压实输出 `8 B/三角` `survivingTris`。
- `naniteVisRaster.wgsl` 仅输出 `r32uint` `visBuffer`（`14.1 MiB`）+ Reverse-Z `depth32float`；VS 零 strip 解码。
- `naniteVisClassify.wgsl`（`@workgroup_size(8, 8)`）+ `naniteVisResolve.wgsl`（嵌入现有 `Forward opaque surface and motion` pass 首部）：空瓦片跳过，按 tile quad 做解析齐次重心坐标解算与 TAA motion/surface 输出（并预留 16-bit `shadingBin` 后续直接接入已驻留法线与 PBR）；`PickPass` 新增 `naniteVisPick` 1 像素直读，零几何重画。
- **验收门槛**：`triCull` 剔除率 `≥ 55%`；静止 TAA `TriCull = 0 ms`；不透明合计耗时全景逼近 **`≤ 0.45 ms`**（对标 UE 5.9 `~0.456 ms`）；关 TAA Pick `18/18` 全匹配。

### 3.3 `Opaque-3` · 流式合并上传节流与优先级页级 LRU（规划）

- `NanitePagePool` 增加持久化 3-slot 复用 staging（每 slot 起步 `1 MiB`、上限 `4 MiB`），单帧多页按目标 bank 合并为 `1` 次 `pageTranscode` + `1` 次 `pageResolveRefs`；跨簇引用查询由 `O(C)` 线性改为 `O(log C)` 二分查找。
- `NaniteUnifiedRuntime` 增加每帧安装字节硬预算（稳态 `768 KiB/帧`，首秒恢复窗口 `2 MiB/帧`，`≤ 8 页/帧`，`≤ 3 ms`）。
- 反馈端由全表线性扫描升级为 `4,096`-slot GPU 开放寻址误差优先级哈希表 + `3-slot` 环形 `MAP_READ` + Hi-Z warmup 门控 + `Float64Array` 52-bit 键排序。
- 池水位 `< 85%` 时将离屏 tile 退休滞回放宽至 **`15,000 ms`**，高水位由池内页级 LRU 精准替换非 pin 叶子页。
- **验收门槛**：`near_*` `pageTranscode` dispatch 收敛至每安装帧 `~1×/bank`、`≥ 50 ms` 尖峰归 `0`、`retires = 0`（池未满 `< 85%`）、`destroy()` 全归零。
