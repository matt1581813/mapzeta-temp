# Scene Worker 资源失败重试验收

日期：2026-10-28，北京时间。模块 6 的 Fetch/远程图片重试切片通过；缓存绑定、完整 Resource 兼容接口和内容需求所有者仍未完成。

## 功能与接口

Scene Worker 中的 `ResourceClient.fetch` / `image` 接受两个本地配置：

```ts
const operation = resources.fetch({
  url,
  retryAttempts: 2,
  retryCallback(context, error) {
    return error instanceof ResourceRequestError && error.statusCode === 503;
  },
});
const bytes = await operation.promise;
```

`retryAttempts` 默认 0，必须是非负安全整数。没有回调时不自动重试。回调可同步或异步返回 boolean，收到不可变 `{url, retryCount, retryAttempts}` 快照及实际错误；retryCount 为本次回调之前已完成的决策数，从 0 开始。函数留在 Scene，不经过主线程或 Resource Worker 协议。回调抛错/拒绝保持其实际错误，非法非 boolean 输出在这一新输出边界明确失败。

只有实际执行失败才进入回调；本地容量拒绝、取消和连接销毁不触发自动重试。每次批准重新经过当前服务器限额、等待容量及优先级准入，没有立即重发的旁路。新的 `ResourceAdmissionError.retryable` 表示需求所有者可以决定稍后重发，不表示底层会无限重发。

重试持有同一个逻辑请求和图像 publication 准入槽。原 native 工作真实结束后归还其 native/server credit；等待异步决策不会占着已结束的 native 槽，也不能通过释放逻辑 owner 绕过 4096 上界。操作 id/Promise/取消句柄稳定，每个真实 native 尝试使用不同 wire id；取消发送给当前尝试。旧尝试结果无法结算新尝试，取消后的迟到批准也无法重启工作。

## 原测试与适配边界

来源为正式 manifest 中的 Resource.js；原 ResourceSpec 完整复制并按 SHA 保存。对应的原核心行为有新所有者测试：

- `retryOnError` 的有限回调预算及回调决策语义。
- 原 Fetch 的超次数失败、返回 false 失败、批准后恢复三组。
- 原图片的超次数失败、返回 false 失败、批准后恢复三组；用真实 native PNG 解码验证。
- 已接受的取消后异步批准不能重启请求规则。

接口差异明确保留：MapZeta 使用**每次操作的有限重试状态和不可变事实快照**，不暴露可变 Cesium Resource 对象；新操作重新计数，回调不能修改已经捕获的 URL/headers/body。完整 Resource 复用、派生/clone、修改 URL 后重试及主线程兼容回调没有迁完，不把本项算原 ResourceSpec 全套通过。Fetch/image 共享只有在显式 key、传输、解码配置和重试次数/回调函数身份等价时才能加入；不同策略各自执行，等价策略对 canonical 决策一次，各订阅取消仍独立。

本项先迁测试和页面，缺实现时实际失败为 `retryAttempts must be a supported data property`，保留 Node/浏览器红灯。没有靠移除字段或删除错误/取消断言制造通过。

## 验收与实际结果

| 检查 | 结果 |
| --- | --- |
| Node 单元 | 650/650，新增 14 项，零 skip/todo |
| strict TS | main/render/resource/tests 四环境通过 |
| 普通构建 | 三个隔离入口，65 个产品输入 |
| 次数与决策 | 默认关闭、无 callback、3 次预算、false、同步/异步、回调失败、非法输出 |
| 生命周期 | 等待决策仍占逻辑上界；取消/销毁后不重启；优先级/服务器更新后重新准入；旧结果不能结算新尝试 |
| 重试取消 | AbortSignal 取消实际新 wire id；native credit 等真实结果；下一等待者正常接续 |
| 真实 HTTP | eventual=2 次、exhausted=3、denied=1、cancelled=1、shared=2；服务端独立计数 |
| 真实图片 | 实际无效 PNG 后恢复 2 次；永久无效 3 次；回调拒绝 1 次；native InvalidStateError 保留，publication 正常结束 |
| 共享 | 等价 canonical 只调用策略一次，交付独立 Blob；不同 callback 隔离 |
| 最终账本 | pending/remote/owner/publication/shared/server queued/groups 全零，零页面错误 |
| 受影响回归 | requestQueueCapacity、requestPriority、serverAdmission、cacheLeases、cacheControl、resourceClient、resourceSharing、imageSharing、resourceAddress、loadBudget、普通 Viewer 十一项通过 |

运行入口为 `npm run test:requestRetry`。实际路径、来源/输出 SHA、红灯、命令和回滚快照见 [provenance.json](../../artifacts/migration/requestRetry/provenance.json)。此前容量基线保持在 requestQueueCapacity/sourceSnapshot。正常请求/正常帧不创建重试状态、回调上下文或定时器；Pending 只增加固定标量/可选字段，native 身份账本最多持有实际在途上限的条目。没有新主线程 RPC、逐帧检查或额外重试定时器。

## 仍未完成

缓存 binding 的重试、完整 Resource 兼容语义、Scene/provider 绑定、过时 LOD/无需求舍弃、实际内容预算仍待迁入。独立本地 decode/clone 不增加无依据的重试。模型/地球/影像/HDR/TAA 尚未接回普通绘制；本项不测整体 FPS/CPU/GPU/内存/GC，不算完整场景性能通过，129 层保持停止。

回退使用本项或容量基线的 sourceSnapshot manifest 恢复并重新构建/验收。旧工程保持只读，未初始化 Git、提交/推送或替换旧正式 Worker。
