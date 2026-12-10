# 中国尊九段 Nanite 热加载交接（正式固化版）

更新于 2026-12-03。目标是在 **本地持久化缓存已命中、九段远景已就绪** 的条件下，将首次拉近至近景的 395 页细节收敛时间压近 UE 5.9 参考区间（376–404 ms），同时严守 240 FPS 帧平滑、零网络请求、逐像素一致与 Worker 边界隔离。

截至 2026-12-03，经完整对照与三轮迭代验证的有效优化已**全部正式固化进 `src/` 与三入口构建产物 `dist/`**。新正式 `dist/` 在 `2560×1440 @ 240 Hz`（NVIDIA Lovelace）连续三次独立浏览器进程热复测中 **3/3 全部通过硬门槛**：末页收敛 **`488.6 / 424.2 / 535.4 ms`**（中位 **`488.6 ms`**，最快 **`424.2 ms`**，较 12 月 1 日基线 `1,525 ms` 缩短 **68%**、较固化前正式 `dist/` `1,092.5 ms` 缩短 **55%**），帧间隔 `P99 = 15.7–21.0 ms`、`max = 28.5–29.9 ms`、`>=50 ms = 0`，根/缩放 HTTP **0/0**，根期与缩放期 `bodies` IDB 只读事务 **0/0**，远近景 **0/0 像素差异**。

按用户要求在三轮止损评估后停止继续冲击 UE 404 ms 线，保留当前已固化且全硬门槛通过的正式实现作为交付基线。

---

## 一、演进对照与当前实机数据

时间单位均为 ms，均在 `2560×1440 @ 240 Hz`、NVIDIA Lovelace、SDR、TAA 关闭下实测；冷/热计时来自仅挂载只读遥测的正式 `dist/`，`rawClose` 为 100% 零修改原样 `dist/`。UE 5.9 的 376–404 ms 为外部参考区间，缺少同机、同结束事件与帧间隔配对轨迹。

| 阶段 / 记录 | 首细节 `first` | 末组根 `lastRoot` | 末页 `last` | P99 | Max | >=50 ms | 稳态 FPS | HTTP（根/缩放） | `bodies` IDB 读事务（根/缩放） | 硬门槛结果 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | --- |
| 2026-12-01 按需对照 | 97.8 | — | 1525.0 | 22.6 | — | — | 220.2 | 0/0 | 全 IDB | 历史起点 |
| 固化前正式 `dist/` (`arm0_close`) | 69.9 | 1033.2 | 1092.5 | 34.7 | 65.1 | 1 | — | 0/0 | — / 675 | 未过 `p99, max35, ge50` |
| 第一阶段固化 `burstFinal`（3× 正式 `dist/` 中位） | 42.2 | 368.7 | 533.0 | 16.4 | 26.6 | 0 | 240.0 | 0/0 | 9 / 0 | **3/3 通过**（`476.6 / 533.0 / 536.7`） |
| **当前正式 `dist/` · `cold`（新分区冷建库）** | 134.6 | 971.5 | 1775.0 | 15.7 | 30.7 | 0 | 240.0 | 13/675 | **0 / 0** | **通过**（688/688，0 丢写，0 字节失配） |
| **当前正式 `dist/` · `warm1`（独立进程 #1）** | 47.0 | 443.3 | **488.6** | 21.0 | 29.9 | 0 | 240.0 | **0/0** | **0 / 0** | **通过** |
| **当前正式 `dist/` · `warm2`（独立进程 #2）** | 43.7 | 392.0 | **424.2** | 15.7 | 28.6 | 0 | 240.0 | **0/0** | **0 / 0** | **通过**（距 UE 404 ms 仅 +20.2 ms） |
| **当前正式 `dist/` · `warm3`（独立进程 #3）** | 74.8 | 426.1 | **535.4** | 19.3 | 28.5 | 0 | 240.1 | **0/0** | **0 / 0** | **通过** |
| **当前正式 `dist/` · `rawClose`（零修改原样）** | — | — | — | — | — | — | — | **0/0** | — | **通过**（52→11,881 簇，273 组件，0 错） |
| UE 5.9（外部参考） | 58.85 | — | 376–404 | 22.26 | — | — | 196.1 | — | — | 外部区间（非同机配对） |

- **硬门槛口径**：`first <= 75 ms`、`P99 <= 22 ms`、`max < 35 ms`、`>=50 ms == 0`、395 个精确唯一细节页、远/近景 52 / 11,881 簇、273 近景组件、0 `fineErrors`、0 GPU 解码、0 同帧重复安装、`2560×1440` 远近景 `0/0` RGBA 像素差异、688/688 磁盘与 `revision.bin` 一致、老化后 688/688 延迟 touch 更新且 0 过期时间漂移、销毁后模型/画布/OPFS 句柄全部清零。
- **OPFS 热读开销**：三轮热测中 675 次 OPFS 读取总耗时仅 `36.4–43.4 ms`（均值 `0.05–0.06 ms`，最大 `0.4 ms`），热缩放 `current` 事务 `0` 次、延迟 touch 合并为 `1` 次事务更新全部 688 键。
- **验收证据目录**：[当前正式 dist 验收](D:/aitmp/mapzeta-nanite/iter3-formal-verify-20261203) · [第一阶段 burstFinal 正式验收](D:/aitmp/mapzeta-nanite/burstFinal-formal-verify-20261203) · [历史实验归档](D:/aitmp/mapzeta-nanite/nine-hot-path-verify-20261201/ue-push-2026-12-02T04-15-13-013Z/controlled-20261202-1231) · [Astra 3 轮探索报告](D:/aitmp/mapzeta-nanite/astra-ue-push-20261203/report.md)。

---

## 二、已固化源码与边界清单

严格保持三入口隔离（`main` 仅负责公共 API/DOM/生命周期，本次零改动；`Scene Worker` 独占 Scene/Camera/LOD/GPU/rAF/`queue.submit`；`Resource Worker` 独占缓存/解码/IO 并经专用 MessagePort 直连 Scene；`shared` 不反向依赖执行端；`widgets` 未被任何 Worker 导入）。

### 1. `shared` 边界

| 文件 | 固化内容 |
| --- | --- |
| [NativeProfileLimits.ts](../../src/shared/nanite/NativeProfileLimits.ts) | `NATIVE_DETAIL_READ_LANES` 由 `8` 提至 `12`。 |
| [MzttTile.ts](../../src/shared/nanite/MzttTile.ts) | `maximumMzttOpenGroup` 由 `8` 提至 `16`。 |
| [NativeLodDirectory.ts](../../src/shared/nanite/NativeLodDirectory.ts) | 单页组跳过 `new Set(needed)`；父簇校验复用 `Uint32Array(256)` 访问表替代逐父 `Set`。 |

### 2. `resource` 边界

| 文件 | 固化内容 |
| --- | --- |
| [workerCpuBudget.ts](../../src/resource/scheduler/workerCpuBudget.ts) | 新增 3.5 ms 宏任务配额与公平车道调度（`[0, 1, 2, 2, 0, 2]`：细节解码、根准备、索引校验），`MessageChannel` 懒创建并在 Node 环境做 `unref` 生命周期卫生。 |
| [boundedGunzip.ts](../../src/resource/codecs/meshopt/boundedGunzip.ts)、[loadMeshoptBlock.ts](../../src/resource/codecs/meshopt/loadMeshoptBlock.ts) | 新增 RFC 1952/1951 单成员有界 gzip 解压（运行于车道 0），非法输入仅在异常路径回放原生 `DecompressionStream('gzip')` 以保持平台错误文本一致，同时保留取消 `signal.reason` 与溢出 `RangeError`。 |
| [residentLodDirectory.ts](../../src/resource/loaders/nanite/mztt/residentLodDirectory.ts) | 引入复用定长工作区数组的扁平驻留目录校验器 `createFlatResidentReader`，保留全部语义校验与错误优先级，返回借用原始 `ArrayBuffer` 视图的 `{ resource, pages, vertexCount, indexCount }`。 |
| [loadMeshoptGpuBlock.ts](../../src/resource/loaders/loadMeshoptGpuBlock.ts)、[NativePageStore.ts](../../src/resource/loaders/nanite/NativePageStore.ts) | 新增 `borrowForDecode` 零拷贝借用细节页编码区；导出 `prepareAdmittedRoot` 复用已接纳 MZTT 根并重算 `firstIndex`/三角形数、产出独立 transfer buffer；MZTT 路径保留原始目录缓冲；细节解码入车道 0、根准备入车道 1。 |
| [TileCache.ts](../../src/resource/loaders/nanite/mztt/TileCache.ts)、[ResourceBlobCache.ts](../../src/resource/cache/ResourceBlobCache.ts)、[ResourceWorkerRuntime.ts](../../src/resource/ResourceWorkerRuntime.ts) | 新增 `requestBoundedBytes`（OPFS 命中直返 `ArrayBuffer` 零拷贝，保留 `requestBounded` 返回 `Blob` 兼容旧接口）与 `acceptModel` 冷写回压；模型块跳过冗余二次 `store.current`；`flushPendingTouches` 先等待 `this._writes`；`destroy` 动作先执行缓存刷新并关闭 OPFS 句柄。 |
| [IndexedBlobStore.ts](../../src/resource/cache/IndexedBlobStore.ts) | 升级 schema v6：OPFS 分区打包文件 `partition.pack`（64 B 对齐分配、删除后重建空闲表并截断）、`revision.bin` 两段持久化版本栅栏（`0` 写意图 → `durability: "strict"` IDB 提交 → 权威版本号）、Web Locks 共享读/独占写、有界地址快照（16 模型 × 512 行）、`metadataFirst` 读事务（打包命中不锁 `bodies`，遗留行在同一租约内回退全事务）、`getAllRecords` 范围读回退、`mz:` 微任务批合并、合成时钟安全过期校验、`revision.bin = 0` 崩溃恢复，以及通过 `control` 内显式 `mztt-idb-only-mode` 标记实现的 v7 无 OPFS 降级回退。 |

### 3. `render` 边界

| 文件 | 固化内容 |
| --- | --- |
| [ResourceClient.ts](../../src/render/resources/ResourceClient.ts) | `mzttFine` 与 `preparePages` 一致直发结算（不进 `PublicationQueue`），仍在收到 Resource 回复时同步触发 `onReceive`。 |
| [NaniteLoaderGroup.ts](../../src/render/resources/NaniteLoaderGroup.ts) | `maximumFineReadSlots = 8`；新增每帧 `16` 行接纳配额与 `6 ms` 行接纳时间预算（`takeRow`/`waitRow`，仅在真实 `notifyFrameSubmitted` 后重置），并维护 GPU 交接节流状态。 |
| [NativeDetailBatch.ts](../../src/render/features/virtualGeometry/NativeDetailBatch.ts) | `_slots = min(8, ...)`；保留切面历史时每帧最多安装 `18` 页且受 `6 ms` 安装时间预算约束；`consumeReadyPackets`（`Promise.race` + `_readyPackets` 就绪包合并，槽位保持至安装波结束）；`_awaitingCut` 期间继续回填闲置读槽但安装仍等待真实帧提交。 |
| [NativeGeometryBank.ts](../../src/render/features/virtualGeometry/NativeGeometryBank.ts) | 新增 `_stageInstallBatch` 将同批（及单页）解码源字节与重定位参数合并至单一提交期 `mappedAtCreation` `GPUBuffer`，原地重定位后一次 `unmap`，减半临时 buffer 分配与二次参数拷贝。 |
| [NativeLodState.ts](../../src/render/features/virtualGeometry/NativeLodState.ts) | 构造期单次提升 12 项 `Float64` 仿射矩阵系数（精确保持 Cesium 乘加顺序）+ 65536 项半精度查表 `installHalfTable`；`setPageReady` 通过 `WeakMap` 缓存页到组映射与 `_missingCounts` 实现按页增量更新。 |
| [NativeGeometrySet.ts](../../src/render/features/virtualGeometry/NativeGeometrySet.ts) | `_admitGroup` 改为按并集需求准入并在缓冲池吃紧时回退单组。 |
| [prepareNativeGpuLodBatch.ts](../../src/render/features/virtualGeometry/prepareNativeGpuLodBatch.ts)、[NativeGpuLodBatch.ts](../../src/render/features/virtualGeometry/NativeGpuLodBatch.ts)、[MzttGpuDetailRaster.ts](../../src/render/features/virtualGeometry/mztt/MzttGpuDetailRaster.ts)、[MzttViewDetail.ts](../../src/render/features/virtualGeometry/mztt/MzttViewDetail.ts) | 新增异步 `prepareHandoffTopology`（每 `>= 1.5 ms` 通过 background task/yield 让出事件循环）；缓存 `borrowClusterPlacement()`；最多 2 组重叠打开、首组 `2`（1000 ms 突发恢复窗口 → `16`）、行采用接入行配额并立即 `prepareStartupDemand`、GPU 交接节流与销毁期完整中止回收。 |

### 4. 新增与更新测试

- 新增（均已注册进 [projectConfig.json](../../tools/projectConfig.json)）：
  [NativeLodBinaryDirectory.test.ts](../../tests/shared/NativeLodBinaryDirectory.test.ts)、[WorkerCpuBudget.test.ts](../../tests/resource/WorkerCpuBudget.test.ts)、[BoundedGunzip.test.ts](../../tests/resource/BoundedGunzip.test.ts)、[PrepareAdmittedRoot.test.ts](../../tests/resource/PrepareAdmittedRoot.test.ts)。
- 更新：
  [MzttTile.test.ts](../../tests/shared/MzttTile.test.ts)、[NativeDetailBatch.test.ts](../../tests/render/NativeDetailBatch.test.ts)、[NativeLodState.test.ts](../../tests/render/NativeLodState.test.ts)、[ResourceClient.test.ts](../../tests/render/resources/ResourceClient.test.ts)、[nativeGeometryBackingFixture.ts](../../tests/render/nativeGeometryBackingFixture.ts)（修正 mock `createBindGroup` 读取 `binding 1` 时按 `GPUBufferBinding.offset`/`size` 切片）。

---

## 三、不可破坏的关键兼容性契约

后续修改缓存或流送路径时，必须保持以下已在真实浏览器和单测中验证的边界：

1. **IDB 事务与 mock 兼容**：`IndexedBlobStore._transaction` 仅对含 `control`/`metadata` 等写路径获取版本栅栏；非 `readwrite` 或单 `metadata` 事务直接走 `_rawTransaction`，确保 [IndexedBlobStoreDeferredTouch.test.ts](../../tests/resource/IndexedBlobStoreDeferredTouch.test.ts) 与 `IndexedDbCacheStoreTransactionsSpec.js` 同步行为不被破坏。
2. **未来 schema 版本拒绝**：v7 仅在 `control` 存在 `mztt-idb-only-mode === true`（由 `_useIdbOnly()` 显式写入）时才允许降级接管；未知高版本仍必须抛出 `VersionError` 以满足 `IndexedDbCacheReliabilitySpec.js`。
3. **混合/遗留模型兼容性**：`schemaCompatibilitySpec.js` 使用 1970 合成时间戳（`validatedAt: 1000, expiresAt: 2000, now: 1001`），且会 spy `_transaction` 调用次数与 `IDBObjectStore.prototype.getAll`（删除非打包键时不得扫描全表）；`legacyPaths: true` 继续走原有单事务路径。
4. **`requestBounded` 返回值契约**：`ResourceBlobCache.requestBounded` 仍返回 `Blob`（满足 `httpSpec.js`），零拷贝 `ArrayBuffer` 走专用的 `requestBoundedBytes`。
5. **目录对象字段契约**：`ResidentLodDirectory` 保留 `resource` 字段（满足 `NativeLodState.test.ts`）。

---

## 四、已验证的离线与浏览器验收状态

- **静态检查与构建**：`npm run check:wgsl`（144 文件）、`npm run typecheck`（4 严格 tsconfig 全部 0 错）、改动文件 `prettier --check` 与 `eslint`（0 错）、`npm run build`（3 入口严格隔离，656 源码输入）、`codegraph sync` 全部通过。
- **受影响单测（13 文件，106 用例）**：**106 / 106 全部通过**。
- **真实资产逐字节等价证明**：基于当前正式 `src/` 验证 273 个真实中国尊目录、277 合法用例、657 畸形错误用例（构造器/名称/消息与借用缓冲偏移全一致）、919,186 簇与 30,945 次驻留切换，**100% 等价**；此前在 Chromium 验证 395/395 真实 gzip 块与 1,980 根页（59.4 MB）零差异。
- **Chrome Worker 浏览器缓存验收**：`npm run test:indexedBlobStore`、`npm run test:resourceBlobCache`、`npm run test:cacheLeases` **3/3 PASSED**；九段验证脚本内置的 `policy1` 跨标签写可见、过时票据拦截、广播失效、`prune` 截断归零、`revision.bin = 0` 崩溃恢复（`crashRev = 25`）及无 OPFS 降级 v7 回退 **全部通过**。
- **仓库既有无关项说明**：全仓 `npm test` 存在 7 条与本次无关的旧测试（未同步的协议版本号 v28/v12、旧 `ShaderLayoutCaches` 摘要等）；`runNativeResidencyUnit.mjs` 存在 20 条缺失历史外部夹具或旧根字节上限用例；`test:cacheControl` 存在 1 条旧 64 MiB 默认配额断言（其余 8/9 通过）；此外 2026-12-03 上午仓库中天气/云模块有其他会话的同期改动，已原样保留、互不冲突。

---

## 五、已排查的死路与止损结论

以下方向已实测验证为负收益或触及硬门槛上限，后续不要重复投入：

1. **全量索引常驻 CPU**：1,130 行预解码耗时 3.743 s、常驻 120.32 MiB，同轮末页反而由 2.332 s 退化至 2.597 s。
2. **仅提前到渲染对象创建前登记（仍等目录发布）**：400 ms 安装页数反降、最大帧间隔恶化至 57.3 ms。
3. **盲目扩大每帧行额度（16 → 24）**：破坏 `P99 <= 22 ms`（25.8 ms）和 `max < 35 ms`（37.8–38.3 ms）。
4. **盲目扩大读取包上限（`packet16`）**：拖慢首页至 `102.5 ms`（破 `first <= 75 ms`）。
5. **仅做 Scene 预计算依赖闭包 + 移交（`packedSceneGroupsTransfer`）**：中位仅比 `burstFinal` 缩 10.6 ms（477.5 vs 488.1 ms），带切片时 P99 超限。
6. **在现有按组件打开架构下继续局部微调冲 UE 404 ms**：Astra 3 轮探索证明，即便把目录校验压至 31 ms、需求到发送中位压至 6.7 ms、末页 `demand->send` 压至 4.0 ms，**上游 273 组件行接纳与根安装的串行前置本身仍需 ~392–500 ms**。因此按约定止损，固化全栈有效优化并保留全硬门槛通过的正式版本。

---

## 六、遗留未验收项与后续可选方向

当前固化验收覆盖的是“固定九段远→近拉近 + 末段静止、SDR、TAA 关闭、桌面 NVIDIA 240 Hz”。以下场景仍需后续独立补测：

1. **连续运动与反向取消**：快速连续推拉、组件读取途中移出视锥与瞬时折返场景下的帧间隔与重复读取率（历史静态包运动窗口记录见 [naniteNineStaticZstd256.md](naniteNineStaticZstd256.md)）。
2. **HDR / TAA 开启组合**：当前九段热加载计时在 `hdrConfiguration.enabled = false`、`antiAliasingConfiguration.mode = 'off'` 下取得，需在完整首版渲染管线下复核帧预算。
3. **移动设备 60 FPS 实机验证**：按仓库约定须在真实移动设备上核对 `partition.pack`、Web Locks 与每帧 6 ms 预算的表现。
4. **若未来仍需突破 404 ms**：需走架构级变更而非局部调参——核心方向是利用静态首包的 MZF1 首页提示在组件目录打开前直发页读取并与正式加载器合并复用（离线寻址与字节复核已完成，见 [首包寻址验证](D:/aitmp/mapzeta-nanite/nine-bootstrap-page-replay-20261201/report.md)），或将批量目录/LOD/根准备迁入明确数值布局的 WASM 模块。

---

## 七、复验命令与回滚备份

### 1. 复验命令

```powershell
# 1) 静态检查、全量严格类型检查与正式三入口构建
npm run check:wgsl
npm run typecheck
npm run build
codegraph sync

# 2) Chrome Worker 真实缓存回归
npm run test:indexedBlobStore
npm run test:resourceBlobCache
npm run test:cacheLeases

# 3) 正式 dist/ 九段中国尊全套实机验收（策略/崩溃恢复 + 冷建库 + 3x 独立进程热测 + 零修改 rawClose + 逐像素比对）
node D:/aitmp/mapzeta-nanite/iter3-formal-verify-20261203/verifyFormalDist.mjs policy_recheck:policy:p2
node D:/aitmp/mapzeta-nanite/iter3-formal-verify-20261203/verifyFormalDist.mjs cold2:cold:v2 warm1_2:warm:v2 warm2_2:warm:v2 warm3_2:warm:v2 rawClose2:raw:v2
```

### 2. 回滚备份位置（本仓库非 Git 仓）

- 第一阶段 `burstFinal` 固化前原始文件与旧 `dist/` 完整备份：`D:/aitmp/mapzeta-nanite/burstFinal-consolidation-backup-20261202/`
- 第二阶段 `iter3` 固化前文件与 `burstFinal` 版 `dist/` 完整备份：`D:/aitmp/mapzeta-nanite/iter3-consolidation-backup-20261203/`
