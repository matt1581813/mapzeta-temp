# 等待请求优先级与更新验收

日期：2026-10-28，北京时间。模块 6 的排序/更新功能通过；原队列容量 20 的淘汰策略、重试和需求舍弃仍未完成。

## 功能与接口

原优先级规则保留：**有限数值越小越先执行，默认 0**。`ResourceClient.fetch(options, priority?)`、`image(options, priority?)` 返回的操作新增 `setPriority(value)`；更新只影响尚未发送的 native 工作，活动任务不会重发或被强行抢占。图像结果 publication 仍保持原有 FIFO/deadline 语义。

缓存绑定原 `request(options, priority?) → Promise<Blob>` 保留；新增 `requestOperation(options, priority?) → {id, promise, cancel, setPriority}`，供需要更新待加载需求的内容所有者使用。只有请求该命令形式时才创建额外命令包装；普通 Promise 调用不因此创建包装。id 表示当前 API 所有者内的逻辑订阅，原生租约身份由内部原 RPC id 维护。

```ts
const operation = resources.fetch({url}, 10);
operation.setPriority(1);
const result = await operation.promise;

const bytes = binding.requestOperation({url, shareKey: contentKey}, 10);
bytes.setPriority(1);
const blob = await bytes.promise;
// 由实际消费所有者调用 current、accept、release。
```

Blob、image 与缓存字节的共享 canonical 取仍在等待的订阅者的最小优先级；高优先级订阅离开或提高数值后，canonical 回到剩余需求的真实优先级。其他订阅的取消/Promise/图像与字节所有权保持独立。

## 执行与分配边界

- `ServerRequestAdmission` 使用每服务器等待 heap 与 ready-server heap。索引存入原请求/服务器记录，改变一个值只修复两条 heap 路径，取消不扫描所有等待者；饱和服务器不进入 ready heap。
- 同优先级在同服务器内按原 id FIFO；同优先级的 ready 服务器继续轮转。缓存控制属于单独的系统类别，排在业务数值前面，业务使用负数也不会饿住 current/统计/销毁。
- 优先级由 Scene 中的实际所有者显式更新，不逐帧调用 priorityFunction、不轮询子 Worker、不发送优先级消息或完整请求快照。外部新数值在接口入口检查一次，内部消费已准备标量。
- 正常帧不触碰这些 heaps。记录/回调在真实新请求处创建；已有队列用数组内索引原地修复，没有每次更新创建 heap wrapper 或字符串 key。
- 可选缓存命令结束等待后清除对 canonical Entry 的引用，保留自己的 Promise/消费 lease；不会因持有优先级方法而额外保活 canonical 结果。

## 原断言对应与测试先行

完整原 RequestSchedulerSpec 已按 SHA 保存。原升序与优先级反转两组有新所有者对应：20 项先按原值执行，再用显式数值更新成反向。原每帧 priorityFunction 轮询改为接口命令，是自有 API 的明确差异；没有把完整旧 RequestScheduler 当作已迁。

缺实现记录 `unit-before-implementation.log` 包含实际排序失败和缺 setPriority/requestOperation；浏览器失败为真实操作缺 setPriority。没有删除原断言、以旧引擎执行新页面或放宽数值顺序。

| 检查 | 结果 |
| --- | --- |
| Node 单元 | 628/628，新增 14 项，零 skip/todo |
| strict TS | 四环境通过 |
| 普通构建 | 三个隔离入口，64 个产品输入 |
| 原数值对应 | 20 项升序与反向；相同优先级 FIFO、服务器公平轮转 |
| heap 生命周期 | 任意节点取消、升/降优先级、多 ready host 更新、饱和主机隔离、invalid 值不改变队列 |
| 共享所有权 | Blob/image/cache canonical 的加入、取消与数值更新；缓存交付后取消只退休一次 |
| 真实 native | 四阶段 HTTP 接收顺序正确：普通排序、等待更新、缓存订阅取消、实际 PNG 解码/克隆；共享下载各一次 |
| 结束状态 | pending/remoteInFlight/server queued/groups、cache owners/leases 均归零 |
| 回归 | serverAdmission、cacheLeases、cacheControl、resourceClient、resourceSharing、imageSharing、resourceAddress、loadBudget、普通 Viewer 九项通过 |

真实结果：[results.json](../../artifacts/migration/requestPriority/browser/2026-10-28T02-18-48-990Z/results.json)；来源与可恢复源码：[provenance.json](../../artifacts/migration/requestPriority/provenance.json)。

本项不测完整场景加载时间、GPU 占用、分辨率帧率或 GC/长尾，不能用这次排序通过宣称相关性能达标。

## 未完成与回退

当前仍使用已有有界逻辑请求额度，**未把原 priorityHeapLength=20 及低优先级拒绝/高优先级替换算通过**。下一功能迁移该容量/淘汰合同，之后继续显式重试、过期 LOD/无需求舍弃和真实内容预算。模型、地球、影像、HDR、TAA 等仍未迁完，129 层测试保持停止。

sourceSnapshot 包含当前 src/tests/tools 和实际普通/本项测试输出，依赖由 lock 与输入 SHA 约束。回退使用同一 manifest 恢复后重新构建并跑门禁；旧工程未改，未初始化 Git、提交/推送或替换旧正式 Worker。

## 后续容量接入

2026-10-28：[等待容量](requestQueueCapacity.md) 已迁默认 20、优先级淘汰与原显式缩容。此前快照保留，本页排序/更新行为已在新默认下回归通过；retry/需求舍弃继续待迁。
