# 填充网格真实资源通道验收

日期：2026-10-28。范围：正式 Resource Worker 计算填充、真实数值转移、Scene 发布预算与 GPU 上传生命周期。普通地球的填充需求选择、邻接调度与实际绘制仍待接入；模块 9 未整项完成。

## 已实现

- `src/shared/data/TerrainFillRequest.ts`：把已准备的地理位置、椭球、邻边/角点及来源身份捕获成 clone-safe 数据。同一 source 只发送一次，发送端不深拷贝已有数值存储；不发送填充算法不用的邻瓦片 triangle indices、surface counts 和高度范围。原 source arrays 保留在 Scene。
- `TerrainMeshSource` 明确填充源需要的 XYZ/UV、高度、Mercator T 和边索引；完整 `TerrainMeshData` 另有结果三角形及表面元数据。该类型拆分不改变原几何算法。
- `ResourceClient.requestTerrainFill` 与 model/ellipsoid/GPU preparation 共用原 native/logical/publication 准入、优先级、取消及发布队列。
- 正式 `ResourceWorkerRuntime` 在消息入口准入地址/布局/索引/元数据，执行真实 `createTerrainFillMesh`，把八个独立结果通道通过 transfer 交给 Scene。收到的 CPU 输入不导入 Scene 树或 GPU 所有者。
- Scene 接收结果时校验布局及索引一次，保留转移来的数组；实际 GPU 上传仍通过现有 `schedulePreparation`，没有增加自占额度的协调任务、逐帧参数校验或逐帧 RPC。

资源协议升级到 **v8**；Scene 仍 **v5**。旧 v7 与更早 Resource 端点被明确拒绝。三个普通入口一起构建，声明由既有 build 流程生成，未手改产物。

## 测试先行与适配

先注册 `TerrainFillRequest.test.ts` 并保留产品 import 缺失的 `resource-before-implementation.log`。22 组原始数值参照逐一经过实际 structured clone/接收重建后执行产品 producer，另有来源去重/无深拷贝、畸形新请求、结果布局/版本三组检查。

首次实现时三个历史测试仍把当前协议写作 v7。保留 `resource-first-implementation.log` 后，仅将当前版本断言改为 v8，并增加/保留拒绝旧 v7 及更早版本的断言。三个旧浏览器启动器也仍发送 v7；首次真实失败在 `resource-regression-resourceClient.log`，启动配置升级后完整回归通过，未允许旧协议伪装成功。

原 ResourceClient 的跨线程错误恢复契约为本地 Error 加原 name/message，并不保留原型。浏览器夹具最初用 instanceof TypeError 和假定 destroy 等于 AbortError，分别在 `resource-browser-first.log` / `resource-browser-error-contract.log` 失败。夹具改为核对现有 name/message；产品错误语义未因此改变。

真实门禁还复现了既有关闭账本错误：连接关闭清空 remote owner map，却保留 remoteInFlight=1。先补单元测试得到 828/829，证据 `resource-close-counter-before-fix.log`；随后在 `_close` 清空该表时同步清零计数。活连接普通 cancel 仍等待真实 RESULT 才释放 native/publication credit。关闭通道的计数归零不声称尚未结束的远端物理工作已完成；本门禁的迟到结果已实际计算并 transfer，延迟的是交付。

## 真实 Worker/GPU 结果

命令：`npm run test:terrainFillResource`。

主结果：`artifacts/migration/terrainFill/resourceBrowser/2026-10-28T12-54-26-528Z/results.json`。页面提供真实 OffscreenCanvas；测试 Scene Worker 使用产品 FrameScheduler/FramePipeline/ResourceClient/Backend，子 Worker 经测试 probe 导入正式 `dist/workers/resourceWorker.js`。probe 只观察真实 port 发送后的 detach，消息延迟 seam 只持有已经完成并转移的结果；没有制造几何或 GPU 替身。

| 检查 | 实际结果 |
| --- | --- |
| 数值 | 22 组原 XYZ/UV、height、Mercator、triangle 拓扑通过真实子 Worker |
| 最小额度 | native=1、publication=1、logical=1；第二逻辑请求按原容量合同拒绝 |
| 实际 transfer | 共 26 次成功发送，每次八个结果 buffer，发送端 byteLength 全部变 0 |
| 未发送结果 | 一次畸形 error 输入返回操作失败；连接恢复，后续有效请求成功 |
| 持有/取消 | 已计算结果持有期间继续至少五个真实新帧；取消立即拒绝本 owner，真实交付前 native credit 仍为 1 |
| GPU 上传 | 真实结果经过已有预算创建 vertex/index 两个 native buffer，独立释放后归零 |
| 销毁 | 迟到结果不能恢复关闭 owner，pending/remote/local/logical/publication 账本均归零 |
| 出帧 | 本次功能门禁 67 个完成帧对应 67 次真实 submit；不据此计算或验收 FPS |
| 错误 | 零非预期 WebGPU、页面、Worker 错误；有意输入错误和主动销毁原因保留 |

## 构建与回归

- `npm test`：**829/829**，无 skip；相对邻接检查点新增 25 项请求/结果测试和 1 项关闭账本回归。
- `npm run typecheck`：main/render/resource/tests 四环境 strict 通过。
- `npm run build`：三入口，101 个自有产品输入。
- 18 项真实门禁：resourceClient、resourceSharing、imageSharing、cacheControl、cacheLeases、resourceAddress、serverAdmission、requestPriority、requestQueueCapacity、requestRetry、modelSource、minimalModel、ellipsoidTerrain、quadtreeLifecycle、quadtree、globeStartup、frameCadence、browser，全部通过。

这些为功能及生命周期验证，未运行主屏 20 层加载/静止/移动性能、GC 长尾或 129 层测试。新通道已进入正式 Resource 运行图，普通 GlobeSurface 尚未请求/绘制 fill，不能把本次独立 GPU 上传当作普通地球填充通过。

本阶段 provenance、SHA 源码快照、构建身份、差异及回滚记录保存在 `artifacts/migration/terrainFill/resourceCheckpoint/`。下一步建立普通 tile CPU 数据所有权、独立 fill/terrain 请求与发布，保留选择器真实 drawable coverage/祖先回退，再运行实际地球像素与恢复门禁。旧工程未修改、未替换旧正式 Worker。
