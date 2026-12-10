# 默认地球与异步地形启动验收

日期：2026-10-28。默认 globe、显式关闭、初始隐藏、独立 GPU 就绪与地形加载语义通过。本记录是模块 2/9 的一个切片，完整迁移仍在进行。

## 原行为与新接口

原 `CesiumWidget` 在省略 globe 时创建 Globe，传入 false 时不创建；原 Viewer/Widget specs 有对应的关闭行为断言。源码和完整原测试作为引用保存在 `artifacts/migration/globeStartup/reference/`，SHA 在 `manifest.json`。它们属于原 Widget 参考，不冒称来自正式 Scene Worker 依赖图，也没有把整个 Viewer suite 计为已迁入。

MapZeta 现在提供：

```ts
const viewer = await Viewer.create("stage"); // 默认 WGS84 椭球
const empty = await Viewer.create("other", {globe: false});
const hidden = await Viewer.create("third", {globe: {show: false}});
await hidden.scene.globe.configure({show: true});
const loaded = (await viewer.inspect()).globe?.tilesLoaded;
```

`scene.globe` 是 MapZeta 的稳定控制句柄。没有地球时，实际 `SceneSnapshot.globe` / `scene.globe.getSnapshot()` 为 undefined，configure 明确报错；不是完整 Cesium 对象形状兼容。null 不是本接口声明的配置或关闭值，仍在入口拒绝。

`Viewer.create` 等待真实 device、资源直连和地球 GPU 程序准备。根瓦片请求由首个真实视角选择准入，不再阻塞创建。初次可见选择前 `tilesLoaded=false`；隐藏时没有地形需求，瓦片数量为零，显示后正常启动原有选择/加载。

`tilesLoaded` 仍表示最近完成选择的当前需求已经收敛。`getSnapshot()` 读取已有镜像，不隐式查询 Worker；应用可显式 inspect，或使用已订阅的低频 Scene 通知。此切片没有新增逐帧主线程反馈、独立补帧计时器或另一套出帧机制。

Scene 协议升级到 **v5**：初始化确认不再等待地形根瓦片。v4/更早 Worker 被拒绝，避免相同字段下混入旧启动语义。Resource 协议仍是 **v7**。构建命令生成三个入口及声明，不手改产物。

## 测试先行与适配

- `test:globeStartup` 先在省略 globe 时拿不到实际地球的旧实现上失败，然后迁默认创建/false 开关。
- `test:quadtreeLifecycle` 在 native/publication/logical 都为 1 的真实双 Worker/GPU 流程中，延迟已计算并 transfer 的首个地形结果。旧实现因创建仍在等待该结果而失败，新实现已返回可运行表面。
- 原根表面回归先保留 `0 != 2` 的启动时序失败，再改为等待真实地形完成。该专用夹具明确配置 SSE=4，继续保留原两个根的数量/共享深度断言；正常默认 SSE=2 的细化仍由 quadtree 门禁独立验证。
- 清屏、任务队列、cadence、时钟、基础相机、独立 glTF 和页面资源地址夹具显式使用 globe:false，保留各自原数值、像素、频率和释放断言。新默认地球行为由专用门禁负责，未通过删除原断言实现通过。
- 页面资源地址测试的真实 Scene wrapper 随当前产品依赖图读到了 WGSL；补上与正式构建一致的 text loader 后，原 HTTP/缓存/地址断言通过。首次构建失败日志仍保留。

失败证据包括 `browser-before-implementation.log`、`lifecycle-before-implementation.log`、`root-gate-before-async-adaptation.log` 和 `regression-resourceAddress.log`。

## 实际结果

| 项目 | 结果 |
| --- | --- |
| Node | 763/763，通过；本轮主要新增真实浏览器/Worker 用例，未把浏览器断言虚增进 Node 计数 |
| strict TS | main/render/resource/tests 四环境通过 |
| 普通构建 | 三入口、97 个自有产品输入 |
| 默认创建 | 初始镜像有真实 Globe，tiles=0、tilesLoaded=false；随后两根完成并绘制 |
| 实际默认画面 | 512×384 功能页中 37,920 个默认蓝色椭球像素，深色 clear 不计入 |
| 关闭 | globe:false 后无 Globe 状态，buffers/textures/BindGroup createCount/models/draws 都为 0 |
| 初始隐藏 | 瓦片、加载、排队均为 0；show=true 后正常加载、收敛和绘制 |
| 创建不等地形 | 首个真实结果仍被持有、loading=1、queued=2、tilesLoaded=false 时，创建已完成且已提交 12 个实际帧 |
| 迟到/取消/重建 | 原单额度取消、native credit 保留、迟到结果隔离、销毁与同设备重建仍通过 |
| 释放 | 最终 buffers/textures 和各请求账本归零；100 个完成帧对应 100 次真实提交 |
| 错误 | 零页面、帧及非预期 WebGPU 错误 |

11 项门禁：globeStartup、quadtreeLifecycle、quadtree、ellipsoidTerrain、minimalModel、browser、frameTasks、frameCadence、clock、camera、resourceAddress 均通过。

主要结果：

- `artifacts/migration/globeStartup/browser/2026-10-28T10-32-01-142Z/results.json`
- `artifacts/migration/quadtree/browser/lifecycle-2026-10-28T10-32-03-275Z/results.json`

命令、全部结果和 SHA 在本切片 `provenance.json`；源码快照和相对于前一四叉树检查点的回滚差异一并保存。

## 范围与下一步

本轮是功能验收，未采集整体 FPS/p95/p99/CPU/GPU/GC、主屏 20 层加载或移动性能，未运行 129 层。默认地球当前仍是无影像椭球；默认影像来源、原填充瓦片/插值/邻接、完整交互与高度消费者，以及后续影像数组、大气、HDR、TAA 均继续迁移。

填充瓦片参考已经按 frozen sourceStore 身份保存到 `artifacts/migration/terrainFill/reference/`，包含原生成、邻接传播和完整参考 specs；尚未把保存引用当成填充功能实现或通过。旧工程未修改，没有初始化 Git、提交、推送、替换旧正式 Worker 或删除文件。
