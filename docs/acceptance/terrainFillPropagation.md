# 填充瓦片邻接传播切片

日期：2026-10-28。已通过原邻接传播的 CPU 行为和有界等待/恢复测试；实际 Resource 请求、GPU 上传及普通地球中的填充发布仍待接入。本记录不代替模块 9 整体验收。

## 实际迁移

`src/render/features/globe/TerrainFill.ts` 保存一块填充瓦片的稳定邻边/角点依赖、原 visited/enqueued/changed 标志和 CPU 结果身份。与已迁 `createTerrainFillMesh` 共用明确的 typed 输入，稳定邻边不创建新 mesh record。

`TerrainFillPropagation.ts` 保留原 `TerrainFillMesh.updateFillTiles`：从真实几何种子做广度优先传播，按 W/S/E/N、NW/NE/SW/SE 顺序访问；寻找相邻被选择瓦片时支持父级回退、被踢出的选择、细化边子树与跨日期线。四边在更细源变更时按原重叠区间替换，保留原角点/边来源优先级。离开真实几何连通区域的瓦片不由传播器强制创建填充。

原同步 createFillMesh 位于“第一次向未访问目标传播”时。新实现将该点暴露为明确 `prepareFill` 边界：实际 CPU 结果尚未准备好时 `advance()` 返回 false，队列游标和本次目标保持；结果完成后继续同一顺序。没有 timer 补帧、每帧 RPC 或 Promise 化的纯同步遍历。普通 Scene 接入时必须由真实完成回调继续，而非逐帧轮询资源 Worker；选择改变时 begin/reset，由请求所有者取消旧工作。

准备期间邻边确实可能改变或瓦片被回收，所以仅在 CPU 发布入口核对输入 revision。旧结果不能覆盖新依赖；这不是逐帧配置校验。GPU 生命周期仍归实际 Scene 所有者，邻接类不假装释放尚未接入的 GPU 资源。

## 原测试对应与结果

原始 `TerrainFillMeshSpec.js` 已按冻结 SHA 保存在 `artifacts/migration/terrainFill/reference/`，新测试是 `tests/render/globe/TerrainFillPropagation.test.ts`。先注册到普通 test 入口，保留两个产品 import 缺失的 `propagation-before-implementation.log`，然后实现。

七组原核心行为均有对应：

1. 无 rendered tile 无动作。
2. 四边与四个对角传播，核对 tile 和 mesh 身份。
3. 细分填充之间传播，各外边/外角来源与原双向择一断言保留，避免反向循环。
4. 不触碰断开的内部瓦片。
5. 多个细源按原顺序组成一条目标边。受控源用实际椭球 CPU producer；此原用例断言的是邻接身份，不冒称验收原 upsample。
6. 新东邻到达后，原八顶点网格变九顶点，东边中点高度 26。
7. 南邻从 fill 变真实地形后，下游 fill 的顶点数、具体高度与共享角点关系保持原断言；高度查询也保留原一米 ECEF 位置检查。

源高度网格来自此前独立原版数值夹具；没有在测试中复制传播或插值算法。另有八组检查：等待真实准备、稳定身份、每个准备边界逐次延迟与同步结果一致、退休/旧结果隔离、依赖变更时保留旧完整发布、读取当前 fill 的 dirty 标志、粗细源双向替换、实际树跨日期线传播。

首次实现的 `FillSource.dirty` 错误地读取退休生产者：实际 terrain 替换后旧源仍被当成 dirty。按冻结 `meshIsUsable` 的规则补测试，先得到 802/803 失败，再改为读取 tile 当前 fill。失败保存为 `propagation-current-owner-before-fix.log`，最终 **803/803 Node** 通过，四套 strict TS 检查通过。

普通构建仍三入口/99 个自有输入。逐 SHA 比较这些输入及 12 个 esbuild 输出，与 `geometryCheckpoint/buildMetadata.json` 完全相同，说明此次新增传播所有者尚未进入正式 Scene 图。没有因此重复无变化的浏览器回归；上一轮五项浏览器结果仅为前置证据，不算本轮新增通过。未运行新 fill GPU、主屏性能或 129 层测试。

## 场景接入必须保持的边界

- 原 `GlobeSurfaceTile.processStateMachine` 的 renderable 状态、选择历史、真实 drawable coverage 与最终 DONE 是不同概念，不能直接用 CPU fill 完成替代任一状态。
- 原 `GlobeSurfaceTileProvider.hasDrawableContent` 要求完整 GPU 发布；当前 MapZeta 选择器同样保留祖先，直到所有子覆盖真正可绘制。不得为了测试强行跳过这个条件。
- 原 `addDrawCommandsForTileUnpooled` 会为没有连通种子的已选瓦片准备独立中间高度 fill。这条普通准备入口仍需迁入，不由 BFS 伪装完成。
- 下一步是实际 Resource Worker CPU 请求/返回、tile CPU 数据的有界所有权、独立 fill/terrain 取消与上传发布，随后接实际需要填充的选择状态并做像素/恢复门禁。不得让协调任务自占唯一准备额度重现已修正的单额度死锁。

协议仍 Scene v5 / Resource v7。来源、源码/构建身份、失败记录、差异和回滚说明见 `artifacts/migration/terrainFill/propagationCheckpoint/`。完整迁移保持进行中，旧工程未修改。
