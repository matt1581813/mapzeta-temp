# 正式资源通道模型加载验收

日期：2026-10-28，北京时间。模块 8 的模型来源/依赖加载和正式 Resource Worker 准备切片通过；普通场景模型绘制尚未完成。

## 功能与代码位置

- `src/render/resources/ModelSourceLoader.ts`：每 Scene 的模型内容加载所有者，负责根 URL、已有 HTTP 准入、依赖地址、共享、优先级更新、取消和最终结果。
- `src/resource/ResourceWorkerRuntime.ts`：在实际 Resource Worker 中调用 GltfAsset；遇到实际缺失的外部缓冲时返回依赖，释放本次 native job，再由 Scene 调度下载。
- `src/shared/data/ModelPreparation.ts`：不可变 Blob 输入与 dependencies/asset 输出合同，实际端点检查新输入/结果。
- `ResourceProtocol` 升到 **v5**，新增 model 操作；v4 不认识该操作，初始化明确拒绝。原 cache 控制/lease 合同保留，三个旧运行器和两处固定版本断言已同步。

Worker 内部调用示例：

```ts
const models = new ModelSourceLoader(resources);
const loading = models.load({url: "./models/Box.gltf"}, 10);
loading.setPriority(1);
const asset = await loading.promise;
// 由后续实际 render consumer 分配几何、绑定和绘制；这是 CPU asset。
```

模型 URL 仍按连接所属页面基址解析；外部 `.bin` 按**模型文档 URL**解析，并继承已捕获的请求设置。新模型源入口固定为无 body 的 GET Blob，不重复接收 responseType/metadata。重试回调只在 Scene 存在，内部准备值直接传递，不重复捕获/校验稳定请求配置。

## 所有权和调度

1. 根文件和外部缓冲均通过已有 ResourceClient；准备 Worker 不自行发 HTTP，不绕过全局/服务器限额或优先级。
2. 内嵌/GLB 数据一次准备返回 asset；需要外部数据时先返回依赖，再由 Scene 下载后准备。外部模式重新解析不可变源一次，避免在 native 侧停放不受控的解析状态/租约；这是每资产工作，不是每帧工作。
3. 同一模型重复外部 URL 只下载一次，复用不可变 Blob。显式 shareKey/等价策略可共享根下载，最终数值几何各自拥有，取消一个来源不误伤另一个。
4. 来源等待 owner 上界使用 ResourceClient.maximumRequests，默认 4096；ResourceClient 逻辑请求、已有缓存 byte/lease、native 全局 50、等待业务 20 和 publication 默认 256 仍分别约束，**不把总数宣称为 4096 或 20**。
5. model 准备和 metadata 结果均经过现有 publication 准入/完成帧窗口。取消立即结算来源 Promise，但实际 native/publication 额度等真实完成；没有主线程资源 RPC、补帧 timer、逐帧配置检查或 GPU-idle 等待。
6. 共享 accessor 的 position/index 数值分配只 transfer 一次；实际发送端 ArrayBuffer 已分离。没有跨线程 GPU 对象。

## 本轮复现并修正的问题

初版依赖发现遍历全部 buffer URI，导致**未被活动几何引用**的外部文件也被下载。真实测试中该文件返回 404，整个本可绘制的模型加载失败；失败日志和结果保留。

修正后 `GltfAsset.requiredBuffers` 只包含当前场景活动节点的 POSITION/index 引用，外部发现和 Blob 解码都消费该集合。相同真实输入通过，服务端未收到 `unused.bin`。这证明资产依赖收敛，**不是**完整视锥/LOD/影像遮挡舍弃验收。

另外用 `1e200 × 1e200` 的合法有限输入复现层级矩阵乘法溢出，在资产输出边界拒绝非有限累计矩阵。检查仅发生在准备输出，不放进帧循环。

## 测试先行及结果

先新增 ModelSourceLoader 规格、真实页面/Worker/夹具和运行器，保留缺产品 import 的 Node/浏览器失败。之后增加未使用外部缓冲的实际 404 红灯并修复。类型错误、旧 v4 固定断言失配及后续成功记录保留，没有删掉原核心断言。

| 检查 | 结果 |
| --- | --- |
| Node 单元 | 681/681；来源加载 12 项、资产依赖/数值溢出 2 项、原生生命周期 2 项，共新增 16 项 |
| strict TS | main/render/resource/tests 四环境通过 |
| 普通构建 | 三入口、67 个产品输入；GltfAsset 已进入正式 Resource Worker 图 |
| 实际模型 | inline glTF、外部 buffer、GLB、原 Box 数值/矩阵/颜色、透明拒绝 |
| 调度/所有权 | 重复依赖一次下载、现有 priority/服务器约束、来源上界、publication 上界、取消/销毁/共享隔离 |
| 原生传输 | 真实 MessageChannel、metadata 后 native 账本零、共享 accessor 不重复 transfer；四个发送端分配均 byteLength=0 |
| 原生取消 | 真实 Blob 字节读取未结束时 native credit 仍为 1；有序 port 响应证明取消先被处理，字节结束后得到 AbortError 而非迟到 JSON 解析 |
| 真实双 Worker/HTTP/GPU | 正式资源 Worker 实际准备；根文件/依赖/重试/共享服务端次数正确；慢请求开始后取消并恢复加载，最终所有 ledger 零 |
| 原生帧 | 同时运行真实 OffscreenCanvas、Worker rAF、原 FrameScheduler/FramePipeline 和 WebGPU submit；16 次提交，加载阶段从第 4 到第 16 帧，零 GPU/页面错误 |
| 受影响回归 | gltfAsset、requestRetry、requestQueueCapacity、requestPriority、serverAdmission、cacheLeases、cacheControl、resourceClient、resourceSharing、imageSharing、resourceAddress、loadBudget、普通 Viewer 十三项通过 |

实际结果：[results.json](../../artifacts/migration/modelSource/browser/2026-10-28T03-58-51-517Z/results.json)。命令、原始失败、源码/输入/输出 SHA 与回退清单见 [provenance.json](../../artifacts/migration/modelSource/provenance.json)。这是小尺寸功能门禁，不是完整模型画面、分辨率性能或 GC/长尾验收。

## 剩余工作与回退

SourceLoader 已在真实 Scene/Resource 通道执行，但尚未挂普通 Scene 的模型集合；主线程模型句柄/地理矩阵、GPU geometry/material/上传预算消费者、模型显示/变换/释放、原像素/椭球遮挡/HDR/TAA 门禁仍待迁入。持久缓存来源绑定与完整 LOD/无需求舍弃也未完成。普通 Viewer 仍清屏，14 个完整模块仍未整项通过。

回退不是只覆盖旧文件：按 rollback.json 恢复基线已有文件及补存的文档，将本候选新增源码/测试/工具按安全回收规则移出其目录，再重建并验收。当前只准备回退记录，未执行删除/回收或替换旧工程的正式 Worker。
