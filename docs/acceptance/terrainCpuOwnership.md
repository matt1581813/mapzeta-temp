# 普通地形 CPU 来源所有权与跨帧传播

日期：2026-10-28。已验收普通地形 CPU 来源的保留/回收，以及填充传播等待期间的选择代际。普通地球中的填充请求、上传和实际绘制仍待接入，完整模块 9 未完成。

## 普通地形来源

原先 `GlobeSurface._loadTile` 仅将 XYZ/UV 上传 GPU，局部结果随后释放，邻接填充无法再读取原边缘位置。现在 Resource producer 在同一轮原网格计算中写出高度与 Mercator T，三个最终数组真实 transfer 到 Scene。临时 double-position scratch 仍复用，不跨线程传送。

普通 tile 在完整 GPU 发布时保留一个 `terrainSource`。XYZ/UV、高度、Mercator T、中心和原边序与已经上传的几何属于同一份结果身份；LRU/取消后的部分回收/整个地球销毁通过原所有者同步释放。索引与四条边在一个 GlobeSurface 内共享，不为每个瓦片重复生成。

- `src/resource/loaders/createEllipsoidTerrainMesh.ts`：原 writer 同步准备额外两个源通道。
- `src/shared/data/EllipsoidTile.ts`：接收消息时一次性准入三个数组的布局。
- `src/shared/terrain/createTerrainGridEdges.ts`：原 16×16/9×9 边序的真正共用实现，曲率 fill 与普通地形共同使用。
- `EllipsoidSurfaceTile.terrainSource`：实际 CPU 数据所有权，不以 bounds 或 terrainReady 标志代替几何。
- `GlobeSurface._setTerrainSource`：每次真实发布/退休更新所有权；`retainedTerrainArrayBytes` 是显式查询的精确 typed-array 字节数，不逐帧遍历瓦片或构建统计快照。

每块驻留瓦片的三个数组为 8,960 字节，共用索引/边为 3,548 字节。100 块是 899,548 字节（约 0.86 MiB），但原 tileCacheSize 是软目标，真实可见/加载需求可能高于 100。这不是 JS 总堆或 GPU 显存数值，也没有据此宣称 GC 性能收益。

资源协议升级为 **v9**，明确要求这些实际通道；旧 v8/更早端点拒绝连接，Scene 仍 **v5**。三个入口一起构建，原三处独立浏览器启动器与版本断言同步升级。

## 独立参照与测试先行

`reference/generateEllipsoidSourceOracle.mjs` 使用已经 SHA 绑定的原 `nativeReference.mjs`，执行原 HeightmapTerrainData._createMeshSync 的 16×16 零高度输入；没有导入 MapZeta producer。原四个已接受地址（0/0/0、0/1/0、3/5/2、10/1674/390）的解码高度/T 保存为 `tests/fixtures/ellipsoidTerrain/nativeSourceChannels.json`。

先添加四组数值测试和真实 Scene CPU 所有权断言。旧实现的缺字段与缺保留状态分别保留在 `cpu-source-before-implementation.log`、`cpu-owner-before-implementation.log`。原 XYZ/UV、中心、裙边、索引、horizon 和共享边断言继续执行。

原资源-runtime 测试只期望一个发送 buffer，新合同实际转移三个，首次失败保留在 `cpu-source-first.log`。适配后同时核对三个接收数组及三个发送端 byteLength=0，没有删除原顶点断言。

## 等待 CPU 时继续出帧

填充传播器原来用正常 Scene frame ordinal 识别被选邻瓦片。等待 CPU 期间后续帧会更新这些 ordinal，导致后续传播缺失部分边。仅比较平坦椭球的高度/位置恰好仍通过；补比较邻边身份后复现失败，保留 `propagation-frame-advance-identity-before-fix.log`。

现在 `TerrainFillPropagation.begin` 捕获该次完整选树的分类，使用独立 traversal epoch；每个 QuadtreeTile 只增加两个标量，不创建逐帧快照、字符串 key 或每节点 WeakMap。捕获递归只沿实际 refined 树前进，未访问/被裁剪/已绘制覆盖处停止。`visitedEpoch` / `enqueuedEpoch` 与 Scene frame number 明确区分。正常选树在 CPU 等待期间继续更新，传播恢复后仍得到与同步原顺序相同的几何和邻边身份。

后续 Scene 所有者必须在实际选集或几何需求变更时重启该代际，并在真实结果完成后继续；不能每帧重启一个仍在等待的传播任务。

## 实际结果

| 检查 | 结果 |
| --- | --- |
| Node | **834/834**，无 skip；原数值/拓扑/资源断言保留 |
| strict TS | main/render/resource/tests 四环境通过 |
| 普通构建 | 三入口、102 个自有产品输入 |
| 正式 Resource transfer | 椭球三个源 buffer、fill 八个结果 buffer，实际发送端全 detach；22 组 fill 原数值仍通过 |
| 普通远景保留 | 10 块驻留瓦片，93,148 字节；连续稳定帧不增长 |
| 实际 LRU | 零 soft cache、移动期间确实退休 22 块旧瓦片；当时 12 块驻留仍为 111,068 字节，逐块释放正确 |
| 销毁/重建 | CPU arrays、GPU buffers/textures 和资源请求账本均归零；同设备重建独立释放 |
| 持续出帧 | 生命周期门禁 151 完成帧=151 次真实 submit；不算 FPS 验收 |
| 错误 | 零非预期 WebGPU/页面/Worker 错误 |

主结果：

- `artifacts/migration/quadtree/browser/lifecycle-2026-10-28T13-32-11-767Z/results.json`
- `artifacts/migration/terrainFill/resourceBrowser/2026-10-28T13-34-30-547Z/results.json`

包括这两项在内，19 组相关浏览器门禁通过：terrainFillResource、resourceClient、resourceSharing、imageSharing、cacheControl、cacheLeases、resourceAddress、serverAdmission、requestPriority、requestQueueCapacity、requestRetry、modelSource、minimalModel、ellipsoidTerrain、quadtreeLifecycle、quadtree、globeStartup、frameCadence、browser。末次内部命名调整后重建，102 个产品输入与 12 个构建输出仍与浏览器验收时逐 SHA 相同。

未运行主屏 20 层加载/静止/移动性能、GC 长尾或 129 层测试。当前已完成普通地形的数据来源；仍需将真实填充需求、独立 fill/terrain 任务和原祖先覆盖/发布条件接入普通 Scene，再做实际填充像素和恢复门禁。

本阶段来源、命令/结果、源码快照、差异和回滚记录：`artifacts/migration/terrainFill/cpuOwnershipCheckpoint/`。旧工程未修改，未替换旧正式 Worker。
