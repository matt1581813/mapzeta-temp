# 普通 Viewer 多图层影像切片验收

日期：2026-10-29，北京时间。模块 10 的普通入口、根瓦片画面和生命周期切片通过；完整模块及首版仍进行中。

## 本次接通的实际链路

`Viewer.scene.imageryLayers` → main 句柄/Scene v12 协议 → 同一 Scene 的 `ImageryLayerCollection` → URL source/现有 ResourceClient → 正式 Resource Worker HTTP/PNG → 预算内纹理上传、mipmap/重投影 → 既有有界数组池 → `ImagerySurfaceDraw` → 同一地表 pass/真实提交和 compositor。

main 只持有身份、配置和小状态；不传图片、不做逐瓦片 RPC。影像不会创建新 device、帧驱动或呈现队列。Resource 协议仍 v9。

### 所有权与性能约束

- 图层 `readyPromise` 只表示来源和静态绘制程序准备好；`inspect().imagery.tilesLoaded` 才报告当前需求/发布收敛。必须完成相同 revision 的实际选择，不能在 source ready 后提前宣布图像完成。
- 层序、显隐和 alpha 通过显式命令变更；alpha 在实际材质上单字更新。稳定帧保留映射、observer、绘制和绑定；只在实际配置、图片完成、几何发布时准备替换内容。
- 静态来源使用创建期精确 descriptor JSON 共享；字段顺序不同不保证共享。带自定义模块工厂的来源独立，以保留 callback 状态。两种投影变体共用原始上传纹理。
- pending variant 使用可 O(1) 取消的链式队列，实际 job 上限来自现有 native/publication capacity；图层数不受同时请求额度限制。
- 已完成且无人使用的 image 缓存同时限制为 256 项、64 MiB；现有数组页预算默认 1 GiB。当前未导出 Viewer 自定义这些预算的接口。活跃内容随地形 LRU/来源与 draw lease 生命周期保留，不能把 idle 界限误称为全部 GPU 内存上限。
- 真正离开当前绘制视图后取消未完成 association；准备中的 snapshot 在配置/几何/活动状态改变后取消。当前就绪 draw 在替代内容完成或退休前持有自己的 image lease。
- 图像失败在 source ready 后仍通过图层 `error` 事件反馈，Scene 继续提交新帧。父 Globe 移除会销毁 layer mirror、清理 collection 身份；此后重复 `destroy()` 返回已知 terminal state。

## 测试先行和范围

实现前冻结正式 ImageryLayerCollection 源码、完整原 spec 及真实 PNG 输入身份，见 `artifacts/migration/imageryLayers/reference/manifest.json`。先执行新普通入口/协议门禁，保留缺 API/import 失败，再迁实现。没有声称完整原 ImageryLayerCollectionSpec 已全部迁完；原 mapping、array evaluation、mipmap 和重投影各有独立原始参考与验收。

| 验证 | 本次结果 |
| --- | --- |
| 全套 Node | **1226/1226**，零失败、零跳过；新增 7 项协议/配置检查 |
| TypeScript | main/render/resource/tests 四环境 strict 通过 |
| 普通构建 | 三入口、136 产品输入，Scene v12 / Resource v9 |
| 浏览器证据 | **40 组**，其中 29 组在本候选代码执行，11 组核对全部现存源码/输出身份后复用；恢复回归时已通过的相同身份结果没有重复执行 |
| 普通 Viewer | Geographic 红底、绿色 source-over、alpha 0.5/0.25、显隐/层序/移除、WebMercator 蓝色重投影、共享 URL、真实慢 HTTP 取消、Globe 显隐通过 |
| 像素 | 红底 `[255,0,0,255]`；半透明绿 `[127,127,0,255]`；alpha 0.25 `[191,64,0,255]`，保持原 UNORM ±2 比较 |
| 稳定资源 | 连续 **78 完成帧**，buffers=14、textures=10、bindGroupCreates=36 均不增长 |
| 20 层功能 | 3 个来源层＋17 个相同红来源层，画面/移除恢复与共享通过；这是 512×384 和小 PNG 功能夹具，**不是** 20 个独立 URL、256 像素瓦片或全分辨率性能验收 |
| 真实图片错误 | HTTP 404 从 ready 后的图层报告；后续 10 帧继续提交；移除错误层恢复 |
| 单额度 | native/publication/logical 均为 1，2 层及真实地球仍收敛，sentRequests=6；pending/remote/local/owned/publication/shared/server 最终归零 |
| replacement 身份 | 实际双投影 job 取消后，同 key 新 image 不会被旧 continuation 删除 |
| 生命周期 | 普通入口父 Globe 移除后 buffers/textures=0，localCount=0，terminal index=-1，重复 destroy 一致；单额度路径退出 **56 帧/56 submit**，GPU/registry=0，零非预期错误 |

普通结果：`artifacts/migration/imageryLayers/browser/2026-10-29T02-27-21-943Z/results.json`。单额度结果：`budgetBrowser/2026-10-29T02-27-25-132Z/results.json`；后者同时核验普通 `buildMetadata.json` 和独立 `testBuildMetadata.json`。

命令：`npm test`、`npm run typecheck`、`npm run build`、`npm run test:imageryLayers`、`npm run test:imageryLayerBudget`。受影响回归、恢复执行与身份记录均在本切片 artifacts 目录。新检查点由 `captureCheckpoint.mjs` 生成，保留完整来源快照、相对上一绘制消费者检查点的 diff、结果 SHA 和未执行的回滚说明。

## 真实发现并修正的问题

- 异步 selection 前错误提前返回 tilesLoaded=true：改为实际 selection revision 收敛。
- 关闭最后一个来源时未及时取消两个投影任务：按已有任务 owner 取消并正确计数，不伪装成图片失败。
- 错把图层数量限制为同时请求额度：移除该约束，保留真实请求/发布预算。
- 两个旧投影任务在取消后，第二个 continuation 无条件删除同 key 的新 image：只允许当前实际 owner 删除自己的 map entry；真实 Worker 失败/修复门禁均保留。
- 父 Globe 移除后 main 仍持有 layer 身份、重复 destroy 向不存在的 owner 请求：由真实终止事件清理身份并返回已知 terminal state。

上述行为位于实际请求/发布/所有权转换，不是逐帧重新校验配置。

## 保留的未归因回归失败

最终回归曾在 frameCadence 的固定 120 ms 静止窗口内没有观察到新 frameSerial，前一 400 ms 也只观察到两帧；无 page/WebGPU 错误。失败结果为 `artifacts/migration/frameCadence/browser/2026-10-29T00-00-47-152Z/results.json`，失败列表/日志保存在本目录 `preservedFailedCadence-*`。

不改产品和断言的单独复核通过：`2026-10-29T02-25-14-085Z/results.json`。复核前整卡 GPU 采样为 1%，但这不能说明原事件负载或根因。当前无该事件 trace，不能宣称它是 GC、GPU 繁忙、已修复或纯抖动；后续性能验收仍须检查长尾。未通过延长产品定时器、停止静止出帧或改限帧器掩盖。

## 继续迁移的缺口

1. 真实移动/缩放的 textured ancestor fallback 和目标 child imagery 提前需求：目前只对实际 rendered tiles 建立影像需求，尚未验收避免细化时短暂裸地表的完整链。
2. 来源 persistent Blob lease/cache 绑定、tileDiscardPolicy、原完整来源类型与预算配置核对。底层缓存通过不等于此来源已使用它。
3. 只有可证明完整遮挡且上层已就绪、无透明通道时，才舍弃下层影像；此项尚未接入。
4. 大气/天体、双 HDR、TAA、其余完整模块与实际主显示器分辨率的 20 层初始化/完全就绪静止/移动加载性能、GC/长尾。

129 层测试继续停止。旧工程只读；未初始化 Git、提交推送、替换旧正式 Worker或删除文件。
