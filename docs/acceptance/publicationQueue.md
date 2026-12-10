# 资源结果发布队列验收

日期：2026-10-28，北京时间。模块 6 的独立队列组件通过；资源请求、共享、网络/解码/缓存、Bridge 接入与其余流送验收仍未完成。

## 产品行为与位置

`src/render/resources/PublicationQueue.ts` 属于 Scene Worker：它只安排已经完成资源的短同步发布，既不执行网络/解码，也不执行 GPU 准备或生成渲染帧。GPU、请求和图像资源仍各归其所有者。

保留原默认值：最多 256 个待发布结果，每事件循环回合默认 1 个；保留下一帧至少 0.75ms，默认结果估计 0.15ms。默认防饥饿保证是 4 次正常完成的自主帧、结果估计不超过 0.75ms、5% 时间份额、1.5ms 桶。超时估计不当成已完成一帧；已开始的同步 commit 不抢占，FIFO 大头不被绕过。保证按实际同步时间扣款，20ms 异常样本的债务与归还断言原样保留。

新增任务和构造配置在入口检查/捕获一次。`beginFrame/endFrame/setFramePending/setFrameDeadline` 是引擎内部真实调度钩子，不重复做帧参数的类型/范围检查、归一化、克隆或序列化；设备/任务销毁和 pending/active 状态仍明确保留。原 `setFrameDeadline` 的逐帧参数检查没有带入新实现。它不暴露在主线程用户协议里，后续由已准入的 scheduler 时间与状态直接调用。

队列改为每结果一个链节点和键 Map，头部查看/取出为常数工作，不反复 shift/unshift 或扫描取消节点。native timer 使用队列自身固定回调；没有每次调度再创建 wrapper。`drain()` 等待真实完成/销毁通知，替代原定时轮询，不越过 deadline 强行发布。cancel 异常保留在显式诊断中并继续清理其他所有者，没有静默吞掉该失败。

## 测试与来源

[provenance](../../artifacts/migration/publicationQueue/provenance.json) 记录正式 sourceStore、原规格 SHA 和目标身份。原规格有 26 项，其中 **24 项纯队列行为已迁移执行，2 项真实 Bridge 集成仍待其前置代码**；没有创建假 Bridge 让它们通过。

- 24 项保持原 deadline/FIFO/重复归属/容量/销毁/失败、每回合上限及 completed-frame 防饥饿的数值和错误断言。
- 新增 3 项：drain 不添加轮询 timer；cancel 失败继续释放并记录；帧钩子中 Number 检查与 JSON 序列化被设为抛错后仍能正常执行。
- 先迁测试、页面、夹具并保存缺实现失败，再迁产品。Jasmine 改 Node assert，原 `RuntimeError` 夹具改普通 Error，保留消息/对象身份。
- `npm test`：484/484；四种 strict TS 环境通过；普通构建通过，仍为 48 个可达产品输入，当前资源队列尚未接入普通 Scene。
- `npm run test:publicationQueue`：[真实结果](../../artifacts/migration/publicationQueue/browser/2026-10-27T21-38-56-067Z/results.json)。转移真实 canvas，Worker rAF 驱动实际 Backend submit；两个 FIFO 发布发生于第 4、8 个成功提交后。默认 native timer 发布一次；真实 PNG 解码出的 ImageBitmap 取消后关闭一次，宽高归零。最终 pending=0、failed=0，非预期 WebGPU 错误零。
- 原 frameTransaction、frameCadence 和普通框架浏览器回归通过。

这是 16×16 的功能页，不是资源网络加载、Bridge 完整协议、globe 加载收敛或全分辨率性能验收。没有将测试中的原生帧边界接入示例算成普通产品 Scene 已支持流送。

## 剩余与回退

下一项是实际资源 Worker 请求/取消及 Scene 直连客户端，接入已验收发布队列，再验证 Bridge 的图像等待/完成帧转发和发送前背压。之后继续共享/缓存、需求舍弃和 GPU 准备。

本项新增独立组件与测试/工具注册，未更改普通限帧器、旧正式 Worker、旧工程或 Git。回退对应新增文件和注册后重新构建/跑原受影响门禁；如移除文件仍按同盘安全回收规则。原与失败证据保留。

## 后续接入记录

2026-10-28：上述历史验收的 2 项 Bridge 缺口已在实际 ResourceClient/FramePipeline 中完成，见 [资源客户端验收](resourceClient.md) 与其 provenance。原 484 项结果、目标 SHA 及当时的未覆盖状态保留。普通 Scene 现已接 begin/end 发布边界；完整 deadline/pending/暂停接入仍未验收。
