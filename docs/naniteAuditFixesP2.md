# Nanite 虚拟几何 P2 审计修复详单（修改位置、问题根因与前后代码对照）

2026-12-21。本文档针对 P0/P1 收口后继续完成的 **P2-1、P2-2、P2-3** 三项优化与边界修复，逐项列出**具体修改位置（文件、函数、精确行号）**、**问题根因与触发路径**、**修改前后代码对照**以及**新增回归单测位置**（总览归档同步见 `docs/naniteAuditFixes.md`）。

## 修改位置速览表

| 问题编号 | 修改文件 | 具体函数 / 结构与行号 | 修改性质 |
| :--- | :--- | :--- | :--- |
| **P2-1** | `src/render/features/virtualGeometry/unified/shaders/naniteHzbSample.wgsl` | `testBoxClipAndHzb`（L68–69、L100–104）、`testExplodedBoxClipAndHzbTight`（L525–526、L557–561） | 消除投影 UV 初值向内钳制与 Post-Pass 屏外边缘纹素误遮挡 |
| **P2-1 单测** | `tests/render/unifiedNanite/NaniteVisibilityAndHzb.test.ts` | 顶部导入（L16）、新增回归测试（L738–785） | 校验两处 HZB 函数源码契约与三套裁剪 Shader 拼装编译 |
| **P2-2** | `src/render/features/virtualGeometry/unified/NaniteSceneBuffers.ts` | `GrowableWordBuffer` 字段（L233）、`ensureWords`（L268–275）、`takePendingRelease / restorePendingRelease / destroy`（L412–432） | 延迟释放已提交旧缓冲，即时折叠连续扩容的未提交中间缓冲 |
| **P2-2** | `src/render/features/virtualGeometry/unified/NaniteSceneTable.ts` | 字段声明（L228–229）、`flush` 收集在途句柄（L1309–1332）、`settle` 提交/回滚（L1400–1441）、`destroy` 兜底释放（L1469–1477） | 将 4 个 `GrowableWordBuffer` 纳入帧事务生命周期与未结算销毁兜底 |
| **P2-2 单测** | `tests/render/unifiedNanite/NaniteSceneTableAndFeedback.test.ts` | 顶部导入（L5）、新增回归测试（L1084–1163） | 校验多步扩容折叠、`settle(false)` 保活、`settle(true)` 释放与未结算 `destroy()` 零泄漏 |
| **P2-3** | `src/render/features/virtualGeometry/unified/NanitePagePool.ts` | `ChunkBankRecord`（L129）、`touchPage`（L772–778）、`reclaimIdleTailBanks`（L816–888）、块分配/释放复位（L992、L1001、L1026、L1042、L1066） | 在满足 `coldEpochAge` 与 `idleReclaimMs` 双重冷却后排空尾部纯冷页 Bank 并回收显存 |
| **P2-3 单测** | `tests/render/unifiedNanite/NanitePagePool.test.ts` | 新增回归测试（L644–732） | 校验尾部冷页冷却排空、热页阻断保护及冷却期内 `touchPage` 复位 |

## 一、P2-1：`naniteHzbSample.wgsl` 投影 UV 初值钳制与屏外边缘误遮挡

### 1. 改的地方

- `src/render/features/virtualGeometry/unified/shaders/naniteHzbSample.wgsl`
  - 常规包围盒裁剪与 HZB 遮挡测试：`fn testBoxClipAndHzb(...)`（**第 68–69 行**、**第 100–104 行**）
  - 爆炸动画包围盒裁剪与 HZB 遮挡测试：`fn testExplodedBoxClipAndHzbTight(...)`（**第 525–526 行**、**第 557–561 行**）
- 对应回归单测：`tests/render/unifiedNanite/NaniteVisibilityAndHzb.test.ts`（**第 16 行**、**第 738–785 行**）

### 2. 是什么问题

该问题由两个叠加的边界缺陷组成：

1. **`uvMin / uvMax` 初值把屏外坐标强行拉回视口边缘**：
   原代码将 `uvMin` 初始化为 `vec2f(1.0)`、`uvMax` 初始化为 `vec2f(0.0)`。当某个 AABB 的全部 8 个前向角点（`clip.w > 0.0 && clip.z < clip.w`）投影后均落在右/下侧视口外（例如 `uv.x` 全部在 `[1.05, 1.25]`）时，`min(vec2f(1.0), uv)` 会把 `uvMin.x` 钳制在 `1.0`；同理，全部落在左/上侧视口外（`uv < 0.0`）时，`max(vec2f(0.0), uv)` 会把 `uvMax` 钳制在 `0.0`。随后减去半纹素 `guard`（`rect = vec4f(uvMin - guard, uvMax + guard)`）后，`rect.x = 1.0 - guard < 1.0`，导致原本用于拦截屏外包围盒的 `rect.x > 1.0` 或 `rect.z < 0.0` 永远无法命中。
2. **Post-Pass（`checkViewport == false`）对屏外子盒漏做早退，误采样屏幕边缘 1 像素纹素**：
   在 Two-Pass HZB 的复测阶段（`naniteInstanceCull.wgsl:457/494`、`naniteNodeCull.wgsl:434/563`、`naniteClusterCull.wgsl:707/760`），上游先用较宽松的包围球通过视锥面测试，再以 `checkViewport = false` 调用 `testBoxClipAndHzb` 测试更紧致的节点/簇 AABB。当包围球擦过视锥边缘而紧致子 AABB 实际完全落在 `[0, 1]^2` 视口外时，原代码 `if (checkViewport && (rect.z < 0.0 || ...))` 因 `checkViewport == false` 跳过了屏外早退，直接进入 `footprintOccludedFast`；`hzbTexelRect` 将屏外坐标 `clamp` 到屏幕边缘 `0` 或 `size - 1` 的 1 像素列/行上。只要屏幕最边缘恰好有近处墙体或地形遮挡，屏外/擦边几何体就会被误判为 `occludedByHzb = 1u`（在主阶段与动态包围盒下造成错误遮挡状态）。

### 3. 怎么改的

1. 将两处函数的 `uvMin / uvMax` 初值统一改为无偏哨兵 `vec2f(1e30)` 与 `vec2f(-1e30)`。由于任一角点满足 `clip.w <= 0.0 || clip.z >= clip.w` 都会置 `crossesNear = true` 并在第 97 / 554 行提前返回 `(0u, 0u)`，凡执行到 `rect` 计算时必定 8 个角点全部写入了真实投影 UV，不会残留 `1e30` 哨兵值。
2. 去掉屏外 `rect` 早退条件上的 `checkViewport &&` 前置门控，改为无论 `checkViewport` 真假，只要 `rect` 与 `[0, 1]^2` 无交集（`rect.z < 0.0 || rect.x > 1.0 || rect.w < 0.0 || rect.y > 1.0`）就立即早退，并用 `select(0u, 1u, checkViewport)` 保持两阶段返回语义一致：
   - `checkViewport == true`（Main Pass 历史 HZB 测试）：返回 `vec2u(1u, 0u)`，标记不在历史视口内，按 UE 双阶段流转进入 Post-Pass 补测；
   - `checkViewport == false`（Post-Pass 当帧 HZB 测试）：返回 `vec2u(0u, 0u)`，不进入 `footprintOccludedFast` 采样屏幕边缘纹素，杜绝误遮挡。

#### 代码对照（`naniteHzbSample.wgsl`）

```wgsl
// 修改前（testBoxClipAndHzb L68-69 & L100-104，testExplodedBoxClipAndHzbTight 同构）：
  var uvMin = vec2f(1.0);
  var uvMax = vec2f(0.0);
  // ...
  let guard = vec2f(0.5) / vec2f(textureDimensions(pyramid, 0));
  let rect = vec4f(uvMin - guard, uvMax + guard);
  if (checkViewport && (rect.z < 0.0 || rect.x > 1.0 || rect.w < 0.0 || rect.y > 1.0)) {
    return vec2u(1u, 0u);
  }

// 修改后：
  var uvMin = vec2f(1e30);
  var uvMax = vec2f(-1e30);
  // ...
  let guard = vec2f(0.5) / vec2f(textureDimensions(pyramid, 0));
  let rect = vec4f(uvMin - guard, uvMax + guard);
  if (rect.z < 0.0 || rect.x > 1.0 || rect.w < 0.0 || rect.y > 1.0) {
    return vec2u(select(0u, 1u, checkViewport), 0u);
  }
```

## 二、P2-2：`GrowableWordBuffer` 扩容旧缓冲延迟释放与帧事务对齐

### 1. 改的地方

- `src/render/features/virtualGeometry/unified/NaniteSceneBuffers.ts`
  - `GrowableWordBuffer` 新增 `_pendingRelease` 字段（**第 233 行**）
  - `GrowableWordBuffer.ensureWords`（**第 268–275 行**）
  - `GrowableWordBuffer.takePendingRelease / restorePendingRelease / destroy`（**第 412–432 行**）
- `src/render/features/virtualGeometry/unified/NaniteSceneTable.ts`
  - 新增 `_pendingWordBufReleases` 与 `_inFlightWordBufReleases`（**第 228–229 行**）
  - `flush(encoder)` 收集 4 个动态字缓冲待释放旧句柄（**第 1309–1332 行**）
  - `flush(encoder)` 返回事务的 `settle(submitted)` 分支与 `destroy()` 清理（**第 1400–1441 行**、**第 1469–1477 行**）
- 对应回归单测：`tests/render/unifiedNanite/NaniteSceneTableAndFeedback.test.ts`（**第 5 行**、**第 1084–1163 行**）

### 2. 是什么问题

`NaniteSceneTable` 维护了 7 块常驻 GPU 缓冲，其中 `StaticSceneBuffer`（资源与层级表）和 `_dynNodeBoundsBacking`（动态节点包围盒）都已经实现了事务化延迟释放：CPU 扩容创建新 `GPUBuffer` 时先暂存旧 `ManagedBufferBacking`，待当帧 `scene.flush(encoder).settle(true)` 确认命令已提交后再调用 `releaseBacking`。

但承载以下 4 张核心表的 `GrowableWordBuffer`（`_residencyBuf`、`_instanceCullsBuf`、`_instancesBuf`、`_transformsBuf`）原先在 `ensureWords` 扩容时直接执行了 `this._manager.releaseBacking(this.backing)`：

1. 若某帧在 `addInstance` / `registerResource` / `commitHzbView` 期间触发上述缓冲扩容，旧 `GPUBuffer` 在 CPU 端被立即销毁；一旦当帧在完成下游 BindGroup 重绑或提交前中止并走 `settle(false)`，仍引用旧 `GPUBuffer` 的缓存绑定组将指向已销毁资源。
2. 同时，`NaniteSceneTable.updatePreviousViewTransformAndUpload` 也会单独调用 `this._transformsBuf.flush(queue)`，且既有调用侧（如部分单测）存在调用 `scene.flush(encoder)` 后未显式调用 `.settle(...)` 即直接 `scene.destroy()` 的路径；若直接在 `flush(queue)` 返回值中交接旧句柄，容易产生未消费句柄泄漏。

### 3. 怎么改的

1. **`GrowableWordBuffer` 保持 `flush(queue): boolean` 签名不变，独立出待释放句柄槽 `_pendingRelease`**：
   - 同一结算周期内**首次**扩容：将旧已提交缓冲存入 `this._pendingRelease`；
   - 同一结算周期内**连续多次** 2 倍扩容（例如批量插入几百个实例从 `256 -> 512 -> 1024`）：此时 `this._pendingRelease !== undefined`，说明当前 `this.backing`（容量 `512`）是从未提交给 GPU 的过渡中间缓冲，直接调用 `this._manager.releaseBacking(this.backing)` 立即回收，避免多步扩容瞬时吃满 `GpuBufferManager` 的 `maximumBackings` 配额。
2. **`NaniteSceneTable.flush(encoder)` 统一纳入事务结算与在途追踪**：
   - `flush(encoder)` 调用 `takePendingRelease()` 取出 4 个 `GrowableWordBuffer` 的旧缓冲，连同上次 `settle(false)` 留存的 `_pendingWordBufReleases` 一并登记进 `_inFlightWordBufReleases`；
   - `settle(true)`：从 `_inFlightWordBufReleases` 移除并正式调用 `_manager.releaseBacking(b)`；
   - `settle(false)`：从 `_inFlightWordBufReleases` 移除并退回 `_pendingWordBufReleases`，保留旧缓冲至下一次成功提交；
   - 未调用 `settle` 直接 `scene.destroy()`：`destroy()` 遍历清空 `_pendingWordBufReleases` 与 `_inFlightWordBufReleases`（且后续迟到的 `settle` 检测到 `this._destroyed` 自动空转，杜绝双释放与泄漏）。

#### 代码对照（`NaniteSceneBuffers.ts` & `NaniteSceneTable.ts`）

```ts
// 修改前（NaniteSceneBuffers.ts GrowableWordBuffer.ensureWords L267-270）：
    const nextBacking = this._createBacking(nextCap * 4);
    this._manager.releaseBacking(this.backing);
    this.backing = nextBacking;
    this.buffer = nextBacking.resource.resource!;

// 修改后（NaniteSceneBuffers.ts L268-276）：
    const nextBacking = this._createBacking(nextCap * 4);
    if (this._pendingRelease !== undefined) {
      // Intermediate unsubmitted buffer has never been seen by committed GPU commands; safe to release immediately.
      this._manager.releaseBacking(this.backing);
    } else {
      this._pendingRelease = this.backing;
    }
    this.backing = nextBacking;
    this.buffer = nextBacking.resource.resource!;
```

```ts
// 修改后（NaniteSceneTable.ts flush & settle 核心片段 L1313-1332, L1401-1437）：
    const wordReleases = this._pendingWordBufReleases.splice(0);
    const resOld = this._residencyBuf.takePendingRelease();
    if (resOld !== undefined) wordReleases.push(resOld);
    const cullOld = this._instanceCullsBuf.takePendingRelease();
    if (cullOld !== undefined) wordReleases.push(cullOld);
    const instOld = this._instancesBuf.takePendingRelease();
    if (instOld !== undefined) wordReleases.push(instOld);
    const xformOld = this._transformsBuf.takePendingRelease();
    if (xformOld !== undefined) wordReleases.push(xformOld);
    for (const b of wordReleases) {
      this._inFlightWordBufReleases.add(b);
    }
    // ... settle(submitted):
    for (const b of wordReleases) {
      this._inFlightWordBufReleases.delete(b);
    }
    if (!submitted) {
      for (const b of wordReleases) {
        this._pendingWordBufReleases.push(b);
      }
      // ...
    } else {
      for (const b of wordReleases) {
        this._manager.releaseBacking(b);
      }
    }
```

## 三、P2-3：`NanitePagePool` 尾部纯冷页 `ChunkBank` 排空与显存回收

### 1. 改的地方

- `src/render/features/virtualGeometry/unified/NanitePagePool.ts`
  - `ChunkBankRecord` 新增 `coldSinceMs: number`（**第 129 行**）
  - `touchPage(handle)` 刷新命中 Bank 的 `coldSinceMs = -1`（**第 772–778 行**）
  - `reclaimIdleTailBanks(nowMs)` 支持尾部纯冷页冷却判定与按快照驱逐排空（**第 816–888 行**）
  - `_allocateChunkLowestFirst`、`_freeChunkId`、`_materializeNextBank` 维护 `coldSinceMs = -1`（**第 992、1001、1026、1042、1066 行**）
- 对应回归单测：`tests/render/unifiedNanite/NanitePagePool.test.ts`（**第 644–732 行**）

### 2. 是什么问题

`NanitePagePool` 采用低编号 Bank 优先（lowest-bank-first）策略分配 16 KiB 几何块，并在每帧通过 `reclaimIdleTailBanks(nowMs)` 回收超出 `initialBanks` 且空置满 `idleReclaimMs` 的连续尾部扩展 Bank。

原实现仅当尾部 Bank 完全空置（`tail.chunks.usedCount === 0`）时才启动 `idleSinceMs` 倒计时并释放显存。在实际流送中：

1. 镜头俯冲特写时突发流送会向上开辟出高编号扩展 Bank（如 Bank 2、Bank 3）；
2. 镜头拉远回到中远景后，低编号 Bank（如 Bank 0）已有大量页面退订释放出空闲块，后续稳态小流量分配全部由 Bank 0 满足，因此 `_allocateChunkLowestFirst()` **永远不会走到池满触发的 LRU 驱逐分支**；
3. 只要高编号尾部 Bank 中还残留**哪怕 1 个**早已不在视野内的未钉住冷页（`pinCount === 0` 且 `lastTouchedEpoch <= _currentEpoch - _coldEpochAge`），`tail.chunks.usedCount` 就大于 0，整块 128 MiB 乃至更大的尾部 `ChunkBank` 显存便被永久钉死无法归还 `GpuBufferManager`。

### 3. 怎么改的

1. **精确恒等式判定尾部 Bank 是否“100% 仅含可安全驱逐冷页”**：
   当 `tail.chunks.usedCount > 0` 且流送反馈纪元已启动（`this._currentEpoch > 0`）时，遍历 LRU 链表中所有满足 `entry.lastTouchedEpoch <= this._currentEpoch - this._coldEpochAge` 的未钉住冷页，统计其 `chunkIds` 落在尾部 Bank 区间 `[tailChunkBase, tailChunkEnd)` 内的块总数 `coldChunksInTail`：
   - 由于尾部 Bank 中任一在用块要么属于**未提交的 `ReservedPage`**、要么属于**钉住页（`pinCount > 0`）**、要么属于**近期活跃热页（`lastTouchedEpoch > coldLimit`）**、要么属于**未钉住冷页**，只有当 `coldChunksInTail === tail.chunks.usedCount` 时，才证明该尾部 Bank **没有任何热页、钉住页或未提交预约占用**。
   - 一旦不等（含任何热页/钉住页/预约），立即置 `tail.coldSinceMs = -1` 并终止收缩，绝不误驱逐活跃几何或父级依赖页。
2. **双重冷却门控（`coldEpochAge` 纪元冷却 + `idleReclaimMs` 时间冷却）**：
   - 首次满足 `coldChunksInTail === tail.chunks.usedCount` 时仅记录 `tail.coldSinceMs = nowMs`，不立即驱逐；
   - 若在 `idleReclaimMs` 窗口内任何页面被 `touchPage` 重新激活或该 Bank 发生新块分配，`coldSinceMs` 立即复位为 `-1`，防止边界抖动导致 Bank 反复销毁重建；
   - 只有持续冷置满 `idleReclaimMs` 后，才按预先收集的 `tailVictims` 快照数组（避免 `onPageEvicted` 回调内部 `touchPage / unpinPage` 修改 LRU 指针干扰遍历）依次调用 `releasePage` 与 `onPageEvicted`，确认 `tail.chunks.usedCount === 0` 后当场弹出并释放该尾部 Bank，继续向内检查下一个尾部扩展 Bank。

#### 代码对照（`NanitePagePool.ts`）

```ts
// 修改前（NanitePagePool.ts reclaimIdleTailBanks L814-827）：
    while (this._banks.length > this.geometry.initialBanks) {
      const tail = this._banks[this._banks.length - 1]!;
      if (tail.chunks.usedCount !== 0 || tail.idleSinceMs < 0) {
        break;
      }
      if (nowMs - tail.idleSinceMs < this.geometry.idleReclaimMs) {
        break;
      }
      this._banks.pop();
      manager.releaseBacking(tail.backing);
      reclaimed++;
      this._reclaimedBanks++;
      this.bankRevision++;
    }

// 修改后（NanitePagePool.ts L824-886）：
    while (this._banks.length > this.geometry.initialBanks) {
      const tailIndex = this._banks.length - 1;
      const tail = this._banks[tailIndex]!;
      if (tail.chunks.usedCount > 0) {
        if (this._currentEpoch <= 0) {
          break;
        }
        const tailChunkBase = tailIndex * chunksPerBank;
        const tailChunkEnd = tailChunkBase + chunksPerBank;
        let coldChunksInTail = 0;
        const tailVictims: ResidentPageHandle[] = [];
        let cursor = this._lruHead;
        while (cursor !== -1) {
          const entry = this._pages[cursor]!;
          cursor = entry.lruNext;
          if (entry.lastTouchedEpoch > coldLimit) {
            continue;
          }
          const chunkIds = entry.handle.chunkIds;
          let pageTailChunks = 0;
          for (let i = 0; i < chunkIds.length; i++) {
            const cid = chunkIds[i]!;
            if (cid >= tailChunkBase && cid < tailChunkEnd) {
              pageTailChunks++;
            }
          }
          if (pageTailChunks > 0) {
            coldChunksInTail += pageTailChunks;
            tailVictims.push(entry.handle);
          }
        }
        if (coldChunksInTail !== tail.chunks.usedCount) {
          tail.coldSinceMs = -1;
          break;
        }
        if (tail.coldSinceMs < 0) {
          tail.coldSinceMs = nowMs;
        }
        if (nowMs - tail.coldSinceMs < this.geometry.idleReclaimMs) {
          break;
        }
        for (let i = 0; i < tailVictims.length; i++) {
          const victim = tailVictims[i]!;
          if (this.isPageAlive(victim) && victim.pinCount === 0) {
            this.releasePage(victim);
            victim.owner.onPageEvicted(victim.pageKey);
            this._evictions++;
          }
        }
        if (tail.chunks.usedCount !== 0) {
          break;
        }
      } else {
        if (tail.idleSinceMs < 0 || nowMs - tail.idleSinceMs < this.geometry.idleReclaimMs) {
          break;
        }
      }
      this._banks.pop();
      manager.releaseBacking(tail.backing);
      reclaimed++;
      this._reclaimedBanks++;
      this.bankRevision++;
    }
```

## 四、本地回归验证命令

```powershell
npm run check:wgsl
npm run typecheck
npm run test:nanite
codegraph sync
```
