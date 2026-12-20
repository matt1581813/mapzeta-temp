# MapZeta 持久化缓存后续待办（Cache Backlog）

## 已固化基线（Commit `11a7ad2`）

- [IndexedBlobStore.ts](../src/resource/cache/IndexedBlobStore.ts) 已确立 **OPFS 默认优先 + IndexedDB 轻量 ACID 元数据与受限/信创环境磁盘降级** 的双层策略：
  - `mz:`（Nanite / 模型块）默认优先直读写 OPFS `partition.pack`（Chrome/Edge/奇安信/360 ≥ 121 走长持 `shared-unsafe`，Safari 15.2+ / Firefox 111+ / Chromium 108~120 自动切锁域内 `exclusive-scoped` 同步句柄 + 独立探针锁 `mode-probe.bin` 防死锁）；
  - 并发 `mz:` 写入按最多 32 块 / 8 MiB 自动合批落盘（1 次独占锁 + 1 次 `flush()` + 1 次 IDB 元数据事务），单模型内存快照上限扩至 8,192 行并支持 Write-Through 增量更新；
  - 受限/无痕/政企安全策略封禁 OPFS 时自动降级回 IndexedDB `bodies` 表兜底。

---

## 待办事项：将 `imagery` / `terrain` 等非 `mz:` 分类大块二进制迁入默认 OPFS

> **核心前置约束（必须先设计好再迁移）**：
> 与带内容哈希/版本标识的 `mz:` 模型块不同，GIS 影像（`imagery`，如 `/tile/{z}/{x}/{y}.png`）与地形（`terrain`，如 `/layer/{z}/{x}/{y}.terrain`）**经常出现 URL Key 完全未变但服务端内容已静默更新（底图季更、局部修测、灾后补拍）**的情况。若直接切入 OPFS 而不补齐缓存破坏机制，极易长期展示陈旧数据或产生并发覆写撕裂。

后续实施时需统筹解决以下 4 项设计：

### 1. 同 Key 内容变更的重验与缓存破坏策略（Cache Busting & Revalidation）
- **HTTP 条件重验（`ETag` / `Last-Modified`）**：对超过软 TTL 的瓦片发起 `If-None-Match` / `If-Modified-Since` 校验；`304 Not Modified` 仅刷新 `validatedAt/expiresAt`（0 二进制重下、0 OPFS 写盘），`200 OK` 则替换新载荷。
- **Stale-While-Revalidate（SWR）**：对允许短暂容忍旧底图的影像层，先从 OPFS 0ms 秒出旧瓦片保证首屏丝滑，后台异步发条件重验；若服务端返回新内容再静默替换并通知对应图层局部刷新。
- **精细化主动失效**：
  - 源级版本推进：沿用并打通现有 `resourceCache.checkForUpdates(policy, newRevision)`（基于 `sourceEpoch` CAS，一键破坏整源旧瓦片）；
  - 区域/层级定点破坏（待扩展）：支持按 `tilePrefix` 或 `(bbox, zMin..zMax)` 定点失效局部修测区，避免更新单个城区导致全国底图缓存全军覆没。
- **无强验证头源的策略兜底**：对于既不返回 `ETag` 也不返回 `Last-Modified` 且 URL 无版本号的第三方瓦片服务，需通过 `CacheSourcePolicy.ttlMs` + 可选内容指纹采样策略控制最大陈旧窗口。

### 2. OPFS 同 Key 覆写的并发安全（严格 Copy-on-Write）
- `imagery` / `terrain` 存在同 Key 高频覆盖更新，**严禁在 OPFS 中对旧 `packOffset` 原地覆写**（会造成同源并发读者读到半旧半新的损坏图像/高程字节）。
- 必须坚持 **Write-New → Atomic Metadata Flip → Deferred Reclaim**：
  1. 新内容写入 OPFS 新的对齐偏移（或空闲缝隙）并 `flush()`；
  2. 在同一 IDB 事务内原子更新 `metadata` 的 `packOffset`/`size`/`etag`/`validatedAt` 并递增 `revision.bin`；
  3. 原偏移在无活跃读锁后再纳入空闲区间回收/截断。

### 3. 按分类隔离 Pack 文件或定长环状 Slab（防空洞碎片）
- `mz:` 模型块生命周期长、覆写频率低；`imagery` / `terrain` 漫游周转快、同 Key 更新与 LRU 淘汰频繁。
- 迁入 OPFS 时建议将大块二进制按 `CacheCategory` 分文件（如 `model.pack`、`imagery.pack`、`terrain.pack`），或为高频周转的影像/地形采用定长环状 Slab，避免高周转空洞碎片拖累模型块顺序读盘与空间整理耗时。

### 4. 面向后续纹理系统（Phase N1+）的复用衔接
- 当后续启动 Nanite 纹理系统（含 `MZVT` 虚拟纹理 Tile）时，其纹理块天然携带 `assetVersionHash + codecId + mip + tx + ty` 内容寻址 Key，可直接走 OPFS 默认通道，并与本 backlog 中新增的“分类隔离 Pack / 定长环状 Slab”共用同一套底层存储封装。
