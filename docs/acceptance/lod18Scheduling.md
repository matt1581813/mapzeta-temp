# 18 级影像与近地 LOD 调度修正

2026-10-31。按用户要求以一个真实 Esri 影像图层定位；原来的 20 图层结果保留。原工程只读，没有修改 Worker 出帧器、限帧参数或 Reverse-Z。

## 配置与完成条件

- `maximumLevel=18` 是影像源支持的最大瓦片缩放级别，不是影像叠加层数。与 Cesium `UrlTemplateImageryProvider.maximumLevel` 含义一致；源未指定上限时的原有接口语义保持不变。
- 当前在线可视诊断、随机轨迹配置及测试页缺省使用 18。历史 2 级配置及其证据保留，不能与新场景直接作加载速度比较。
- 定位场景：一个独立 Esri 源，`alpha=0.5`，经度 105°、纬度 25°、椭球高度 50 m，固定相机，实际 drawingBuffer 2560×1440，Cesium HDR、standard 大气、TAA Off。两个版本使用同一个配置。
- 验收同时检查真实 HTTP 瓦片级别、影像完成状态、地形实际绘制级别；单独 `tilesLoaded=true` 不足以证明本缺陷已修复。
- 近地诊断要求实际地形绘制层级至少 18。地形根据 SSE 独立细化到 21 合法，影像请求仍受 18 级上限约束。

## 根因与最小补丁

`GlobeSurface._loadTile()` 在 Resource Worker 返回 CPU 网格后先设 `terrainReady=true`，随后仍需完成有界 GPU 上传、绑定准备和原子发布，最后才设 `tile.state=DONE`。

旧 `GlobeSurface.canRefine()` 只看 `terrainReady`，在上传/绑定等待期就继续进入子树。深层等待触发 descendant-limit 的祖先回退，尚未发布的工作被判成过时 LOD 并取消。静止视角也会反复创建、取消同一需求；下载完成不等于高层级地形实际显示。

原生限量日志捕获到 `obsolete-lod` 取消：瓦片仍 `LOADING`、CPU 已 ready、没有 draw，且位于视锥内、未被地平线遮挡。临时日志仅记录前 32 次，采集后按 SHA 恢复，未保留在产品帧链。

补丁只将细化资格改为 `tile.state === TileLoadState.DONE`，保留原地址上限和真实过时/视锥外取消机制。它消费原有生命周期状态，没有新增遍历、参数校验、GPU 等待、RPC 或对象容器。

## 单图层对照

| 指标 | 原 CPU-ready 判定 | 等待真实 DONE 发布 |
| --- | ---: | ---: |
| 真实影像图层数 | 1 | 1 |
| 最高成功影像 HTTP 级别 | 18 | 18 |
| 地形实际绘制最高级别 | 0 | 21 |
| 绘制地形瓦片数 | 1 | 28 |
| 地形加载取消累计 | 4559 | 19 |
| 观察到加载状态收敛时刻 | 5.635 s，但绘制门禁失败 | 2.755 s，绘制门禁通过 |
| 最后成功 HTTP 到状态收敛 | 4.363 s，仍绘制根瓦片 | 0.230 s |
| 非预期页面/WebGPU 错误 | 0 | 0 |

旧版没有完成同等绘制工作，因此不计算“完成加载加速倍数”。HTTP 中 `ERR_ABORTED` 分别 12/13 次，均保留；它们与地形任务取消计数是不同指标。

之前的 20 图层诊断：旧版 9593 次地形取消、仍绘制 0 级；同场景候选 16 次、绘制到 21 级。它提供原始线索，本次结论以用户要求的单图层对照为主。

## 验证与证据

- 新增 `GlobeSurfaceRefinement.test.ts` 调用实际生产 predicate 和真实瓦片元数据；CPU 已返回但 native 仍 LOADING、已有 fill、DONE、FAILED 和地址上限分别覆盖。修正前红、修正后绿。
- `npm test`：1586/1586；四套 strict 类型检查通过；普通三个入口构建通过，456 个产品输入。
- TAA/大气/双 HDR 组合已在候选上通过。首轮 UE 图像恢复失败时，相机 revision 从 67 变成 112，固定视角前提失效；保留失败，随后禁用该功能夹具的 DOM 相机输入并恢复初始位姿。原 32 帧真实相机移动、动态 Clock 和完整 PNG 相等断言保留。
- 五组受影响原浏览器门禁已在当前候选上重新执行，全部 `passed`，各自 `errors=[]`：

| 命令 | 本轮结果目录（`artifacts/migration/` 下） |
| --- | --- |
| `npm run test:quadtree` | `quadtree/browser/2026-10-31T03-43-08-049Z/` |
| `npm run test:quadtreeLifecycle` | `quadtree/browser/lifecycle-2026-10-31T03-43-12-575Z/` |
| `npm run test:terrainFillGlobe` | `terrainFill/globeBrowser/2026-10-31T03-43-15-359Z/` |
| `npm run test:imageryLod` | `imageryLod/browser/2026-10-31T03-43-18-789Z/` |
| `npm run test:imageryLodDemand` | `imageryLod/demandBrowser/2026-10-31T03-43-23-436Z/` |

以上覆盖真实祖先绘制/子瓦片替换、异步取消与销毁恢复、fill/native 替换、经纬度及墨卡托影像、扣留真实 GPU 绑定时的内容需求；不将历史全局门禁算成本次重新执行。

核心证据：

- `artifacts/migration/lod18SingleComparison/manifest.json`：精确新旧源码 SHA。
- `artifacts/migration/lod18SingleComparison/comparison.json`：单图层原始对照摘要。
- `artifacts/migration/imageryLoading18Single/2026-10-31T03-39-29-537Z/`：原版，绘制门禁失败。
- `artifacts/migration/imageryLoading18Single/2026-10-31T03-40-39-727Z/`：候选，18 级成功 HTTP、真实 21 级地形及完整源码/构建闭包。
- `artifacts/migration/lod18CancellationTrace/2026-10-31T03-24-18-906Z/`：32 条实际取消与冻结完整构建。
- `artifacts/migration/lod18Configuration/`：配置原件、单测红绿日志及临时诊断前原件。

复现：`node tools/runGlobeRippleDiagnostic.mjs tools/globeSingleLayer18Config.json`。

最终复核当前 `GlobeSurface.ts` SHA256 为 `7258dfcd04b6ab69df99604c7071c0b936591b567990c6b641a2374a5d4143d1`，与候选 manifest 一致，取消诊断代码未留在产品内。

回滚时参照 `lod18SingleComparison/baselineGlobeSurface.ts` 恢复对应的 predicate 及说明，核对 manifest SHA 后运行项目原有构建流程重建三个入口；不要覆盖其他模块或后续无关编辑。完整候选保存在同目录 `candidateGlobeSurface.ts`。当前没有 Git 仓库，不涉及提交/推送。

本轮没有重新做十分钟性能、GC 或内存长测。原性能长尾及 14 模块总审计仍未完成，129 层测试保持停止。
