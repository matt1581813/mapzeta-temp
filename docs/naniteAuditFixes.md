# Nanite 虚拟几何审计问题修复记录（P0 / P1 / P2）

2026-12-21。针对 `src/render/features/virtualGeometry/unified/` 与 `src/shared/nanite/` 深度代码审计识别出的 **2 项 P0 级渲染与帧事务缺陷**、**2 项 P1 级缓冲竞态与容量编码缺陷**及 **3 项 P2 级裁剪边界与显存生命周期优化项**，按最小无损原则完成原地修复与回归单元测试增补。

全部修复均严守 MapZeta 核心工程约束：`main / render / resource / shared` 四端隔离与 Scene Worker WebGPU 独占、CPU 双精度与 GPU High/Low 相对相机坐标精度契约、统一 Reverse-Z 深度、WebGPU 1.0 基线绑定限额（单阶段 Storage Buffer `<= 8`、Bind Groups `<= 4`、Uniform Binding `<= 65,536 B`）、W3C 2026-11-06 WGSL 146 个保留字规范以及 `typescriptCodingStandards.md` 严格类型要求。

## 修复总览

| 编号 | 级别 | 问题摘要 | 核心修复机制 | 涉及模块 |
| :--- | :--- | :--- | :--- | :--- |
| **P0-1** | P0 | 混合材质（PBR / SVT / NTC）互斥黑屏与共享材质槽 `slot >= 64` 越界 | 拆分三套后端独立归属标志位，`vf.viewport.w` 注入激活管线掩码，多管线正交叠加 + 异构槽像素级 `discard`；SVT/NTC Uniform 扩至 256 槽，NTC 权重贴图以高 16 位 `weightRow` 紧凑映射维持 `592×64` 零显存膨胀 | `NanitePbrMaterial`、`NaniteTextureBank`、`NaniteSvtBank`、`NaniteNtcBank`、`NaniteVisibilityPass`、`naniteVisResolve{Pbr,Svt,Ntc}.wgsl` |
| **P0-2** | P0 | `NaniteSvtBank` 帧事务隔离缺失与 SVT Feedback 漏乘 `FeatureTransform` | 编码期暂存页表更新与 NTC 瓦片解码游标，延迟至 `settle(true)` 提交页表并启动 `mapAsync(1)`，`settle(false)` 完整回滚；`naniteSvtFeedback.wgsl` 改为单 Bank `@group(1)` + `@group(3)` `featureStyleArena`（Compute Storage `7/8`），投影前乘算 `currFeatMat` | `NaniteSvtBank`、`NaniteTextureBank`、`NaniteVisibilityPass`、`NaniteUnifiedRuntime`、`naniteSvtFeedback.wgsl` |
| **P1-1** | P1 | `NanitePagePool` 簇目录扩容延迟拷贝覆盖竞态与回滚空缓冲暴露 | 拆分 `_committedDirectoryBacking` / `_stagedDirectoryBacking` / `_exposedDirectoryBuffer` 三态句柄；暂存期将 `< committedBytes` 的 MZFT 绑定定向写入 `committed` 缓冲，确保 `copyBufferToBuffer(committed -> staged)` 不冲掉新值；异常或 `settle(false)` 原子回退暴露缓冲 | `NanitePagePool` |
| **P1-2** | P1 | 遮挡/可见实例容量锁死、`workArena.header[18]` 别名冲突与 24-Bank 越界 | 根/子节点队列溢出统一记入 `header[18u]`，`visibleInstances` 溢出迁至独立 `header[22u]`；`_occInstCapacity` 与 `_visInstCapacity` 分别消费 `w[16]` / `w[22]` 独立 2 倍扩容；`computeBankGeometry` 导出并强制 `NANITE_MAX_BANKS = 24` | `NaniteLimits`、`NaniteCullPipeline`、`naniteInstanceCull.wgsl`、`naniteNodeCull.wgsl` |
| **P2-1** | P2 | `naniteHzbSample.wgsl` 投影 UV 初值钳制与屏外 Post-Pass 边缘误遮挡 | 将常规与爆炸包围盒 HZB 测试的 `uvMin / uvMax` 初值改为 `vec2f(1e30) / vec2f(-1e30)`；当 `rect` 与 `[0, 1]^2` 不相交时统一按 `select(0u, 1u, checkViewport)` 提前返回，消除屏外足迹夹到边缘 1 像素纹素引发的误遮挡 | `naniteHzbSample.wgsl` |
| **P2-2** | P2 | `GrowableWordBuffer` 扩容立即销毁旧 `GPUBuffer` 与事务生命周期未对齐 | 为 `GrowableWordBuffer` 引入 `_pendingRelease`、`takePendingRelease()` 与 `restorePendingRelease()`（连续扩容即时合并释放中间未提交缓冲），接入 `NaniteSceneTable.flush` 的 `settle(submitted)` 与未结算 `destroy()` 安全回收 | `NaniteSceneBuffers`、`NaniteSceneTable` |
| **P2-3** | P2 | 尾部高编号 `ChunkBank` 残留稀疏冷页长期阻断 `reclaimIdleTailBanks` 显存回收 | 为 `ChunkBankRecord` 增加 `coldSinceMs` 冷却计时；当尾部 Bank 全部在用块均归属已过 `coldEpochAge` 的未钉住冷页且持续满 `idleReclaimMs` 时，按需驱逐尾部冷页以排空并释放尾部 Bank | `NanitePagePool` |

## 详细根因分析与修复实现

### 1. P0-1：混合材质（PBR / SVT / NTC）Resolve 黑屏与共享材质槽越界

#### 问题根因

1. **全屏 Resolve 单选互斥导致异构材质黑屏**：`NaniteVisibilityPass.encodeResolve` 原先按 `NTC > SVT > PBR` 优先级三选一执行单条全屏着色管线。当同一视口内同时存在标准 PBR 材质、SVT 虚拟纹理材质与 NTC 神经压缩材质时，未被选中管线所属的材质槽在当前运行管线的 Uniform/Texture 表中未激活，导致对应像素采样未绑定槽位或直接输出 `alpha = 0` 黑块。
2. **256 全局材质槽与 SVT/NTC 64 槽位宽失配**：`NaniteTextureBank` 在 `0..255`（`NANITE_PBR_MAX_MATERIALS = 256`）全局范围分配共享 `materialSlot`，但 `NaniteSvtBank` 与 `NaniteNtcBank` 原先仅分配 64 个 Uniform 槽位。一旦场景加载材质总数超过 64 且新材质走 SVT 或 NTC 路径，CPU 写入和 WGSL 材质表索引即发生越界或截断。

#### 修复方案

1. **三后端材质归属标志位正交化**：
   - 在 `src/shared/nanite/NanitePbrMaterial.ts` 中新增 `NANITE_PBR_MATERIAL_FLAG_ACTIVE = 32`；`NaniteTextureBank._writeMaterialUniform` 仅在 `!entry.svtEnabled && entry.ntcMode !== 'sample'`（含标准 PBR 与 `ntc-decode` 烘焙至常规 PBR 贴图模式）时置位该标志，并导出 `hasStandardPbrMaterials` 供 Pass 调度判定。
   - 三套后端各自持有独立激活位：标准 PBR 使用 `NANITE_PBR_FLAG_ACTIVE (32u)`，SVT 使用 `NANITE_SVT_FLAG_HAS_SVT (1u)`，实时采样 NTC 使用 `NANITE_NTC_FLAG_ACTIVE (2u)`。

2. **激活管线位掩码与像素级正交 `discard`**：
   - `NaniteVisibilityPass._writeResolveUniform` 在同一帧内统一计算 `runPbr / runSvt / runNtc`，将激活管线掩码 `(runPbr ? 2 : 0) | (runSvt ? 4 : 0) | (runNtc ? 8 : 0)` 打包至 `VisResolveFrame.viewport.w`（`rw[55]` bits `1..3`，bit `0` 保留 `cameraStationary`）。
   - `NaniteVisibilityPass.encodeResolve` 依次编码所有当帧激活的 Resolve 管线（单一后端场景仍仅执行 1 次全屏 Pass，不引入额外开销）。
   - `naniteVisResolvePbr.wgsl`、`naniteVisResolveSvt.wgsl`、`naniteVisResolveNtc.wgsl` 分别通过 `shouldResolve{Pbr,Svt,Ntc}Pixel(instInfoZ, resolveFlags)` 实现像素级分流：
     - **无贴图白模像素去重**：仅由当帧首条运行的激活管线渲染无材质槽像素（architectural shading）；后序管线检测到前序管线已激活（SVT 检测 `(resolveFlags & 2u) != 0u`，NTC 检测 `(resolveFlags & 6u) != 0u`）时直接 `discard` 无贴图像素。
     - **异构材质槽保留与安全兜底**：当前管线遇到未标记自身激活位且存在其他已激活后端管线（PBR 检测 `(resolveFlags & 12u) != 0u`，SVT 检测 `(resolveFlags & 10u) != 0u`，NTC 检测 `(resolveFlags & 6u) != 0u`）的材质槽时执行 `discard`，避免覆盖其他管线产物；若意外遇到无任何后端认领的材质槽，则回退至建筑白模着色而非输出透明黑块。

3. **256 槽全局寻址与 NTC 权重贴图紧凑行映射（零 VRAM 膨胀）**：
   - **`NaniteSvtBank`**：将 `NANITE_SVT_UNIFORM_SLOTS` 扩展为 `256`（`SVT_UNIFORM_BYTES = (8 + 256 * 16) * 4 = 16,416 B`），对 `0..255` 范围外的 `slot` 抛出 `RangeError`；`naniteVisResolveSvt.wgsl` 与 `naniteSvtFeedback.wgsl` 材质数组扩至 `256` 并加 `min(matSlot, 255u)` 边界保护。
   - **`NaniteNtcBank`**：若直接将 `_weightsTex` 从 64 行扩至 256 行不仅浪费显存，且 Uniform 表必须严格控制在 WebGPU `maxUniformBufferBindingSize = 65,536 B` 上限内。修复将 Uniform 查找表设为 `NANITE_NTC_UNIFORM_SLOTS = 256`（`256 * 256 B = 65,536 B`，恰好占满 64 KiB 限额），同时维持物理并发 NTC 材质数 `NANITE_NTC_MAX_MATERIALS = 64` 与 `_weightsTex` 尺寸 `592 × 64` `rgba32uint`（`606,208 B`）不变。CPU 侧通过 `_usedWeightRows` 为任意 `slot (0..255)` 分配紧凑物理行 `weightRow (0..63)`，按 `NANITE_NTC_FLAG_ACTIVE | (weightRow << 16)` 写入 `ntcMeta.w`（`u[w + 15]`）；`naniteVisResolveNtc.wgsl` 解包 `weightRow = i32((flags >> 16u) & 0xffffu)` 后传入 `ntcEvaluatePbrFromWeightTexture`。

### 2. P0-2：`NaniteSvtBank` 帧事务隔离与 SVT Feedback `FeatureTransform` 对齐

#### 问题根因

1. **编码期直接提交副作用与提前 `mapAsync`**：
   - `NaniteSvtBank.encodeNtcTileDecodes` 与 `NaniteTextureBank.encodeNtcDecodes` 原先在录制 CommandEncoder 阶段立即改写 CPU 侧 `residentTiles`、上传 `_pageTableTex` 并推进解码游标；`NaniteSvtBank.encodeFeedbackPass` 更在 `queue.submit()` 尚未执行前直接调用回读缓冲的 `mapAsync(GPUMapMode.READ)`。
   - 一旦当前帧在提交前中止并进入 `NaniteUnifiedRuntime.settle(false)`，GPU 端实际未执行任何瓦片解码或 Feedback 拷贝，但 CPU 侧已把未解码瓦片标为驻留、丢失了待解码队列项，且未提交拷贝的 `mapAsync` 会造成映射状态竞争。同时，裸访问 `GPUMapMode.READ` 在未注入该全局常量的 Node 单测环境中会抛出引用错误。
2. **SVT Feedback 漏乘簇级要素变换矩阵 `currFeatMat`**：
   - `naniteSvtFeedback.wgsl` 在反求像素覆盖三角形的重心坐标与 UV 偏导数时，仅对局部顶点执行了实例变换，漏乘了存储在 `featureStyleArena` 中的 MZFT 簇级要素变换 `currFeatMat`。当要素发生部件动画、爆炸展开或构件偏移时，Feedback 计算的屏幕投影与真实光栅化画面错位，导致所需 SVT 瓦片无法正确触发流送。

#### 修复方案

1. **引入两阶段事务（Encode 暂存 -> `settle(submitted)` 提交或回滚）**：
   - `NaniteSvtBank.encodeNtcTileDecodes` 将当帧调度的解码项暂存至 `_stagedNtcDecodes` 与 `_stagedNtcSlotIndices`，编码期不修改 `residentTiles` 与 `_pageTableTex`。
   - `NaniteTextureBank.encodeNtcDecodes` 将当帧队列推进计数暂存至 `_stagedNtcAdvances`。
   - `NaniteSvtBank.encodeFeedbackPass` 仅登记已编码拷贝的回读槽位，不在编码期调用 `mapAsync`。
   - 新增 `NaniteSvtBank.settle(submitted: boolean)` 与 `NaniteTextureBank.settle(submitted: boolean)`，由 `NaniteUnifiedRuntime.settle(submitted)` 统一驱动：
     - `submitted === true`：提交 `residentTiles` 与 `_pageTableTex` 更新，推进 `_ntcDecodeQueue`，并使用数值常量 `1 /* GPUMapMode.READ */` 启动回读缓冲的 `mapAsync`。
     - `submitted === false`：将 `_stagedNtcDecodes` 归还至 `_pendingNtcDecodes` 队首，清空 `_stagedNtcAdvances`，回退 `_frameCounter` 并重置待映射槽位。

2. **单 Bank 分发 + `@group(3)` 接入 `featureStyleArena`（Compute Storage `7/8`）**：
   - 重排 `naniteSvtFeedback.wgsl` 绑定组：`@group(1)` 改为单 Bank 绑定（`@binding(0) var<uniform> fbBankInfo: vec4u` + `@binding(1) var<storage, read> chunkBank: array<u32>`，复用 `common/naniteClusterDecode.wgsl` 与 `svtReadLocalUv`），腾出 Storage Buffer 配额后新增 `@group(3) @binding(0) var<storage, read> featureStyleArena: array<u32>`。
   - Compute 阶段 Storage Buffer 总数控制在 **`7/8`**（`@group(0)` 4 + `@group(1)` 1 + `@group(2)` 1 + `@group(3)` 1 = 7），Bind Groups `4/4`。
   - `NaniteVisibilityPass` 将 `_cachedStyleBuffer` 传入 `svtBank.encodeFeedbackPass`，`_ensureFeedbackBindGroups` 对比真实 `GPUBuffer` 引用身份维护缓存；Shader 内通过 `decodeClusterFeatureId` + `loadNaniteFeatureMatrix` + `mulNaniteFeatureMatrix` 先对 `(p0, p1, p2)` 施加 `currFeatMat`，再执行投影与重心求导，确保与光栅化顶点路径严格一致。

### 3. P1-1：`NanitePagePool` 簇目录扩容延迟拷贝竞态与空缓冲暴露

#### 问题根因

1. **延迟整段拷贝覆盖新写入的 MZFT 绑定**：`NanitePagePool._growClusterDirectory()` 分配新目录缓冲后，旧目录数据依赖下一次 `encodeInstallBatch` 编码 `copyBufferToBuffer(old -> new, 0, 0, oldBytes)` 完成迁移。若在扩容后、`encodeInstallBatch` 提交前调用了 `writeClusterFeatureBindings`（通过 `queue.writeBuffer` 立即写入新缓冲），随后提交的 CommandBuffer 中的 `copyBufferToBuffer` 会在 GPU 队列执行时用旧缓冲区的陈旧字节覆盖刚写入的 MZFT 要素绑定。
2. **未拷贝先暴露导致回滚后绑定全零缓冲**：原实现在 `_growClusterDirectory()` 时立即切换对外暴露缓冲并递增 `directoryBackingRevision`。若当帧流送批次抛错或触发 `settle(false)`，`copyBufferToBuffer` 未被提交执行，外部剔除与着色管线却已绑定到一块全零未初始化的新缓冲。

#### 修复方案

1. **三态目录缓冲状态机**：
   - 将原 `_clusterDirectoryBacking` + `_pendingOldDirectoryBackings` 重构为三组明确语义的引用：`_committedDirectoryBacking`（GPU 已确认生效的基准缓冲）、`_stagedDirectoryBacking`（扩容分配但尚未完成拷贝提交的暂存缓冲）与 `_exposedDirectoryBuffer`（`clusterDirectoryBuffer` 对外暴露视图）。
   - 通过 `_setExposedDirectoryBuffer` 集中切换对外句柄，仅在实际暴露的 `GPUBuffer` 发生变化时递增 `directoryBackingRevision`。
2. **暂存期按偏移分流写入**：
   - `_growClusterDirectory()` 仅分配 `_stagedDirectoryBacking`（若提交前连续扩容则立即销毁上一个未提交的 `_stagedDirectoryBacking`），暂不改变 `_exposedDirectoryBuffer`。
   - `writeClusterFeatureBindings` 在 `_stagedDirectoryBacking` 存在期间检查目标字节偏移：凡落在 `< committedBytes` 范围内的既有簇槽位直接写入 `_committedDirectoryBacking`，使随后 `encodeInstallBatch` 中的 `copyBufferToBuffer(committed -> staged, 0, 0, committedBytes)` 自动将最新 MZFT 绑定携带至 `staged`；超出 `committedBytes` 的新增高位槽位则直接写入 `_stagedDirectoryBacking`。
3. **提交晋升与异常/`settle(false)` 回退**：
   - `encodeInstallBatch` 在成功编码 `copyBufferToBuffer(committed -> staged)` 后将 `_exposedDirectoryBuffer` 切换为 `_stagedDirectoryBacking`；若编码过程抛出异常或帧末尾收到 `settle(false)`，立即将 `_exposedDirectoryBuffer` 回退至 `_committedDirectoryBacking`。
   - 收到 `settle(true)` 后销毁旧 `_committedDirectoryBacking`，将 `_stagedDirectoryBacking` 晋升为新的 `_committedDirectoryBacking`，无任何悬空缓冲泄漏。

### 4. P1-2：实例缓冲动态扩容、`workArena.header` 溢出解耦与 24-Bank 几何上限

#### 问题根因

1. **`workArena.header[18u]` 溢出计数别名冲突与实例容量静态锁死**：
   - `naniteInstanceCull.wgsl` 原先将 `visibleInstances` 溢出写入 `workArena.header[18u]`，而 CPU 侧 `NaniteCullPipeline.settleDepthReadback` 将 `w[18]` 解析为 `nodeQueueOverflow`；与此同时，`commitRoots` 与 `naniteNodeCull.wgsl` 的节点队列溢出却未汇总至 `workArena.header[18u]`。这导致 `visibleInstances` 溢出时误将 `nodeQueueCapacity` 翻倍，而 `visibleInstances` 与遮挡复测队列 `_occInstCapacity` 本身永远不扩容，在大规模实例同屏时出现持续丢实例裁剪闪烁。
2. **大显存池配置突破 VisBuffer 5-bit `bankIdx` 上限**：
   - VisBuffer 中 `bankIdx` 占 5 bits，有效几何 Bank 索引为 `0..23`（上限 **24 个 Bank**，`31` 为无效/背景 sentinel）。`NaniteLimits.computeBankGeometry` 原先未校验 `maxBanks <= 24`，例如 4 GiB 池配默认 128 MiB 单 Bank 会产生 32 个 Bank，导致 `bankIdx >= 24` 的页面在 VisBuffer 打包与解码时发生位污染。

#### 修复方案

1. **`workArena.header[0..23]` 溢出槽位归位与解耦**：
   - 在 `naniteInstanceCull.wgsl`（`commitRoots`）与 `naniteNodeCull.wgsl` 中，将根/子节点队列溢出统一写入 `workArena.header[18u]`，对齐 CPU 侧 `nodeQueueOverflow = w[18]!`。
   - 将 `naniteInstanceCull.wgsl`（`cullInstancesMain` 与 `seedPostTraversal`）中的 `visibleInstances` 溢出迁移至空闲槽位 `workArena.header[22u]`（处于 `WORK_ARENA_READBACK_WORDS = 24` 每帧清零与回读窗口内）。
2. **`_occInstCapacity` 与 `_visInstCapacity` 独立 2 倍动态扩容**：
   - `NaniteCullPipeline` 将 `_occInstCapacity` 改为动态可变状态，在 `ensureVisibleCapacity` 增加第 4 参数 `requiredOccInstances`，公开 `occludedInstanceCapacity` 与 `visibleInstanceCapacity` 访问器。
   - 在 `DepthReadSlot` 中快照编码帧容量 `encodedOccInstCapacity` 与 `encodedVisInstCapacity`；`settleDepthReadback` 分别读取 `occInstOverflow = w[16]!` 与 `visInstOverflow = w[22]!`，按需触发各自独立的 2 倍几何扩容。
3. **导出并强制 `NANITE_MAX_BANKS = 24`**：
   - `NaniteLimits.ts` 导出 `NANITE_MAX_BANKS = 24`。当调用 `computeBankGeometry` 未显式固定 `options.bankBytes` 且 `maxBytes / bankBytes > 24` 时，在 `deviceMax` 范围内自动放大 `bankBytes` 使总 Bank 数收敛至 `<= 24`；若显式配置仍使 `maxBanks > 24`（以及 `NaniteCullPipeline` 构造检查），立即抛出 `RangeError`。

### 5. P2-1：`naniteHzbSample.wgsl` 投影 UV 初值钳制与屏外边缘误遮挡

#### 问题根因

1. **`uvMin / uvMax` 初值向视口内侧钳制**：`testBoxClipAndHzb` 与 `testExplodedBoxClipAndHzbTight` 原先将 `uvMin` 初始化为 `vec2f(1.0)`、`uvMax` 初始化为 `vec2f(0.0)`。当全部 8 个前向角点投影至 `uv > 1.0`（或 `uv < 0.0`）外侧时，`min(vec2f(1.0), uv)` 会把 `uvMin` 强行钳制回 `1.0`（或将 `uvMax` 钳制回 `0.0`），导致 `rect = vec4f(uvMin - guard, uvMax + guard)` 错误侵入 `[0, 1]^2` 边界，使 `rect.x > 1.0` / `rect.z < 0.0` 的视口外判定失效。
2. **Post-Pass（`checkViewport == false`）缺失屏外早退引发边缘纹素误遮挡**：在复测阶段（Post-Pass），上游通常先通过包围球完成视锥裁剪，随后以 `checkViewport = false` 调用 `testBoxClipAndHzb`。对于包围球擦边进入视锥但紧致子 AABB 实际完全投影在 `[0, 1]^2` 之外的节点或簇，原 `if (checkViewport && ...)` 跳过了屏外拦截，导致 `hzbTexelRect` 将采样框夹到屏幕最边缘 1 像素纹素上；若屏幕边缘恰好有前景遮挡物，屏外/擦边几何体会被错误判定为被遮挡。

#### 修复方案

- 在 `naniteHzbSample.wgsl` 的 `testBoxClipAndHzb` 与 `testExplodedBoxClipAndHzbTight` 两处统一将初值修正为无钳制的 `var uvMin = vec2f(1e30);` 与 `var uvMax = vec2f(-1e30);`（仅在全部 8 个角点均满足 `clip.w > 0.0 && clip.z < clip.w` 即 `!crossesNear` 时才会进入后续 `rect` 计算）。
- 将屏外判断统一改为：
  `if (rect.z < 0.0 || rect.x > 1.0 || rect.w < 0.0 || rect.y > 1.0) { return vec2u(select(0u, 1u, checkViewport), 0u); }`
  在 `checkViewport == true`（历史 HZB 测试）下返回 `(1u, 0u)` 转入 Post-Pass 复测；在 `checkViewport == false`（当帧 Post-Pass 测试）下直接返回未遮挡 `(0u, 0u)`，避免采样边缘纹素造成误剔除。

### 6. P2-2：`GrowableWordBuffer` 扩容旧缓冲延迟释放与事务结算对齐

#### 问题根因

- `StaticSceneBuffer` 与 `_dynNodeBoundsBacking` 已通过延迟释放队列将扩容替换下来的旧 `GPUBuffer` 保留至 `NaniteSceneTable.flush(encoder).settle(true)` 后才销毁；但承载驻留表、实例裁剪表、实例记录表和 3-slice 变换矩阵表的 4 个 `GrowableWordBuffer` 在 `ensureWords` 扩容时直接调用了 `this._manager.releaseBacking(this.backing)`。若同帧在完成重绑与提交前中止（`settle(false)`），原先已绑定在缓存 BindGroup 上的旧 `GPUBuffer` 已被提前销毁。

#### 修复方案

- 在 `NaniteSceneBuffers.ts` 的 `GrowableWordBuffer` 中引入 `_pendingRelease` 状态及 `takePendingRelease()` / `restorePendingRelease()` 方法：首次扩容将旧已提交缓冲暂存至 `_pendingRelease`；同一结算周期内若发生连续多次 2 倍扩容，中间从未暴露给已提交 GPU 命令的过渡缓冲仍立即释放，不额外占用 `maximumBackings` 配额。
- 在 `NaniteSceneTable.ts` 中新增 `_pendingWordBufReleases` 与 `_inFlightWordBufReleases` 集合：`flush(encoder)` 收集 4 个 `GrowableWordBuffer` 的待释放旧缓冲并登记为在途；`settle(false)` 将其退回 `_pendingWordBufReleases` 顺延至下一次成功提交；`settle(true)` 正式释放；即便调用方在 `flush(encoder)` 后未调用 `settle` 即直接执行 `scene.destroy()`，`_inFlightWordBufReleases` 也会确保全部旧缓冲零泄漏回收。

### 7. P2-3：`NanitePagePool` 尾部纯冷页 Bank 排空与显存回收

#### 问题根因

- `NanitePagePool.reclaimIdleTailBanks(nowMs)` 原先仅在尾部 `ChunkBank` 满足 `tail.chunks.usedCount === 0` 时才触发回收。当视角突发拉近分配出多个高位扩展 Bank、随后视角拉远进入稳态时，低位 Bank（如 Bank 0）已有充足空闲块承接后续小规模分配，导致 `_allocateChunkLowestFirst()` 不再触发容量耗尽型 LRU 驱逐；此时只要高位尾部 Bank 中滞留哪怕 1 个早已过期的未钉住冷页，整块 128 MiB+ 尾部 Bank 显存就会被永久钉死。

#### 修复方案

- 在 `ChunkBankRecord` 中新增 `coldSinceMs` 时间戳（在分配块、空置归零及 `touchPage` 命中该 Bank 页面时立即复位为 `-1`）。
- 增强 `reclaimIdleTailBanks(nowMs)`：当 `this._banks.length > this.geometry.initialBanks` 且尾部 Bank `tail.chunks.usedCount > 0` 时，若流送纪元已启动（`_currentEpoch > 0`），扫描 LRU 链表中满足 `lastTouchedEpoch <= _currentEpoch - _coldEpochAge` 的未钉住冷页，统计其落在尾部 Bank 区间 `[tailChunkBase, tailChunkEnd)` 的块数 `coldChunksInTail`：
  - 若 `coldChunksInTail !== tail.chunks.usedCount`（说明尾部 Bank 仍含有钉住页、活跃热页或未提交预约页），立即将 `tail.coldSinceMs` 复位为 `-1` 并停止收缩；
  - 若 `coldChunksInTail === tail.chunks.usedCount`（尾部 Bank 100% 仅由过期冷页占据），首次观测时记录 `tail.coldSinceMs = nowMs`，待持续满 `this.geometry.idleReclaimMs` 冷却窗口后按快照顺序安全驱逐这些尾部冷页（触发 `onPageEvicted` 清理场景驻留位）并立即弹出释放该尾部 Bank。

## 关键 ABI 与 WebGPU 资源预算核对

### 1. Shader 阶段绑定预算

| 管线 / Shader | Stage | `@group(0)` | `@group(1)` | `@group(2)` | `@group(3)` | Storage 合计 | Uniform 最大绑定尺寸 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `naniteVisResolve{,Pbr,Svt,Ntc}.wgsl` | Fragment | 4 Storage | 3 Storage | 1 Storage | 0 Storage（Textures/Samplers/Uniform） | **`8 / 8`** | `65,536 B`（NTC 256 槽，`<= 64 KiB`） |
| `naniteSvtFeedback.wgsl` | Compute | 4 Storage | 1 Storage（`chunkBank`） | 1 Storage（`svtFeedback`） | 1 Storage（`featureStyleArena`） | **`7 / 8`** | `16,416 B`（SVT 256 槽，`<= 64 KiB`） |

### 2. `VisResolveFrame.viewport.w`（`rw[55]`）位域契约

| 位域 | 掩码值 | 字段语义 |
| :--- | :--- | :--- |
| Bit 0 | `1u` | `cameraStationary`（相机静止帧标志） |
| Bit 1 | `2u` | `runPbr`（当帧标准 PBR Resolve 管线激活） |
| Bit 2 | `4u` | `runSvt`（当帧 SVT Resolve 管线激活） |
| Bit 3 | `8u` | `runNtc`（当帧 NTC Sample Resolve 管线激活） |

### 3. `workArena.header[0..23]` 回读字布局

| 字索引 | 字段名 | GPU 写入源 | CPU 消费端（`NaniteCullPipeline.settleDepthReadback`） |
| :--- | :--- | :--- | :--- |
| `w[3]` | `mainCandCount` | Main Node/Cluster Cull | 候选簇高水位统计 |
| `w[7]` | `postCandCount` | Post Node/Cluster Cull | 候选簇高水位统计 |
| `w[11]` | `occInstCount` | Main Instance Cull | 遮挡复测实例高水位统计 |
| `w[15]` | `occNodeCount` | Main Node Cull | 遮挡复测节点高水位统计 |
| `w[16]` | `occInstOverflow` | Main Instance Cull | 触发 `_occInstCapacity` 2 倍扩容 |
| `w[17]` | `candOverflow` | Cluster Cull | 触发 `candidateCapacity` 2 倍扩容 |
| `w[18]` | `nodeQueueOverflow` | `commitRoots` / `naniteNodeCull` | 触发 `nodeQueueCapacity` 2 倍扩容 |
| `w[19]` | `occNodeOverflow` | Main Node Cull | 触发 `occludedNodeCapacity` 2 倍扩容 |
| `w[20]` | `mainOut` | Main Cluster Cull | 主阶段可见簇输出计数 |
| `w[21]` | `postOut` | Post Cluster Cull | 复测阶段可见簇输出计数 |
| `w[22]` | `visInstOverflow` | `cullInstancesMain` / `seedPostTraversal` | 触发 `_visInstCapacity` 2 倍扩容 |

## 变更文件清单（共 23 个代码/着色器/单测文件）

### 运行时与共享源码（11 个）

1. `src/shared/nanite/NanitePbrMaterial.ts`：新增 `NANITE_PBR_MATERIAL_FLAG_ACTIVE = 32`。
2. `src/render/features/virtualGeometry/unified/NaniteLimits.ts`：导出 `NANITE_MAX_BANKS = 24`，`computeBankGeometry` 支持自动放大 `bankBytes` 及超 24 Banks `RangeError` 保护。
3. `src/render/features/virtualGeometry/unified/NanitePagePool.ts`：实现三态簇目录扩容、MZFT 定向写入与 `settle` 回退（P1-1）；增强 `reclaimIdleTailBanks` 支持满冷却期尾部纯冷页排空回收（P2-3）。
4. `src/render/features/virtualGeometry/unified/NaniteSceneBuffers.ts`：为 `GrowableWordBuffer` 增加 `_pendingRelease` 延迟释放与连续扩容中间缓冲即时合并回收（P2-2）。
5. `src/render/features/virtualGeometry/unified/NaniteSceneTable.ts`：将 4 个 `GrowableWordBuffer` 的旧缓冲释放纳入 `flush` 事务 `settle(submitted)` 与未结算 `destroy()` 生命周期（P2-2）。
6. `src/render/features/virtualGeometry/unified/NaniteCullPipeline.ts`：强制 `maxBanks <= 24`，实现 `_occInstCapacity` 动态扩容及 `w[16]` / `w[22]` 溢出处理。
7. `src/render/features/virtualGeometry/unified/NaniteVisibilityPass.ts`：向 `svtBank.encodeFeedbackPass` 传递 `featureStyleBuffer`；在 `rw[55]` 编码激活管线掩码并正交执行多后端 Resolve 管线。
8. `src/render/features/virtualGeometry/unified/NaniteUnifiedRuntime.ts`：在 `settle(submitted)` 中调用 `this._textureBank.settle(submitted)`。
9. `src/render/features/virtualGeometry/unified/textures/NaniteTextureBank.ts`：按材质模式置位 `NANITE_PBR_MATERIAL_FLAG_ACTIVE`，新增 `hasStandardPbrMaterials`，暂存 NTC 解码游标并实现 `settle(submitted)`。
10. `src/render/features/virtualGeometry/unified/textures/svt/NaniteSvtBank.ts`：Uniform 扩至 256 槽，单 Bank + `@group(3)` `featureStyleBuffer` Feedback 绑定，暂存 NTC 页表提交并延迟 `mapAsync(1)` 至 `settle(true)`。
11. `src/render/features/virtualGeometry/unified/textures/ntc/NaniteNtcBank.ts`：Uniform 扩至 256 槽（64 KiB），通过 `_usedWeightRows` 紧凑分配 `0..63` 权重纹理行并打包至 `ntcMeta.w` 高 16 位。

### WGSL 着色器（7 个）

12. `src/render/features/virtualGeometry/unified/shaders/naniteVisResolvePbr.wgsl`：新增 `NANITE_PBR_FLAG_ACTIVE` 与 `shouldResolvePbrPixel` 正交过滤。
13. `src/render/features/virtualGeometry/unified/textures/svt/shaders/naniteVisResolveSvt.wgsl`：材质表扩至 256 槽，新增 `shouldResolveSvtPixel` 正交过滤。
14. `src/render/features/virtualGeometry/unified/textures/ntc/shaders/naniteVisResolveNtc.wgsl`：材质表扩至 256 槽，解包高 16 位 `weightRow`，新增 `shouldResolveNtcPixel` 正交过滤与安全白模兜底。
15. `src/render/features/virtualGeometry/unified/textures/svt/shaders/naniteSvtFeedback.wgsl`：材质表扩至 256 槽，`@group(1)` 改为单 Bank、`@group(3)` 引入 `featureStyleArena`，投影前乘算 `currFeatMat`。
16. `src/render/features/virtualGeometry/unified/shaders/naniteInstanceCull.wgsl`：`commitRoots` 节点溢出记入 `header[18u]`，`visibleInstances` 溢出迁至 `header[22u]`。
17. `src/render/features/virtualGeometry/unified/shaders/naniteNodeCull.wgsl`：子节点队列溢出同步记入 `workArena.header[18u]`。
18. `src/render/features/virtualGeometry/unified/shaders/naniteHzbSample.wgsl`：修正 `testBoxClipAndHzb` 与 `testExplodedBoxClipAndHzbTight` 的 `uvMin / uvMax` 初值钳制及屏外 Post-Pass 边缘误遮挡（P2-1）。

### 回归单元测试（5 个）

19. `tests/render/unifiedNanite/NaniteLimitsAndPacking.test.ts`：验证 `NANITE_MAX_BANKS === 24`、4 GiB 池自动放大 `bankBytes` 收敛至 `<= 24` Banks，以及显式 32-Bank 配置抛 `RangeError`。
20. `tests/render/unifiedNanite/NanitePagePool.test.ts`：验证簇目录扩容暂存期 MZFT 写入一致性与 `settle(false)` 回退（P1-1），以及 `reclaimIdleTailBanks` 对尾部纯冷页 Bank 的冷却排空与热页保留保护（P2-3）。
21. `tests/render/unifiedNanite/NanitePbrTextures.test.ts`：验证 `slot >= 64`（`200`、`220`）在 SVT/NTC 下的写入与 `256` 越界保护、`NaniteSvtBank` 在 `settle(false)` / `settle(true)` 下的 `mapAsync` 事务隔离、以及 `NaniteVisibilityPass` 三后端（PBR + SVT + NTC，掩码 `14`）正交执行。
22. `tests/render/unifiedNanite/NaniteSceneTableAndFeedback.test.ts`：验证 `w[16]` / `w[22]` 实例动态扩容（P1-2），以及 `GrowableWordBuffer` 连续扩容折叠、旧缓冲跨 `settle(false)` 保活、`settle(true)` 回收与未结算 `destroy()` 零泄漏（P2-2）。
23. `tests/render/unifiedNanite/NaniteVisibilityAndHzb.test.ts`：验证 `naniteHzbSample.wgsl` 常规与爆炸包围盒无钳制 `uvMin / uvMax` 初值、屏外早退语义以及三套裁剪着色器模块拼装编译一致性（P2-1）。

## 本地验证与同步命令

全部 7 个修改的 WGSL 文件均已完成针对 `tools/shaders/wgslReservedWords.json`（146 个保留字）的词法静态核查。在项目根目录依次运行以下命令即可完成静态校验、类型检查、Nanite 单元测试与代码图谱同步：

```powershell
npm run check:wgsl
npm run typecheck
npm run test:nanite
codegraph sync
```
