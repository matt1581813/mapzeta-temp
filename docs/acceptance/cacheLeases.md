# 缓存 Blob 租约与单向通知验收

日期：2026-10-28，北京时间。模块 6 的缓存字节消费功能通过，完整内容流送/调度和 Scene 图层绑定仍未完成。

## 实际功能和位置

| 文件 | 职责 |
| --- | --- |
| `src/render/resources/CacheClient.ts` | 已验收控制接口；现在提供 createSourceBinding |
| `src/render/resources/CacheByteClient.ts` | Scene 侧 Blob 订阅、在途共享、租约、current 分批与代际检查、单向接受/释放 |
| `src/resource/cache/CacheService.ts` | 原生缓存的成对 Blob/绑定/controller 所有权、真实 current 事务、接受写入及退休 |
| `src/shared/data/CacheData.ts` | clone-safe 结果、凭据和数据类型；不导入执行端 |
| `src/shared/data/CacheConfiguration.ts` | 新请求捕获；同一执行端内部不重复准备稳定请求 |
| `src/shared/protocol/CacheProtocol.ts` / `ResourceProtocol.ts` | 租约关联、接收入口检查及单向消息；当前协议 v4 |

用法位于 Scene 的现有资源所有者：`await resources.openCache(...)` → `cache.registerSource(...)` → `cache.createSourceBinding(sourceId)`。绑定的 request 返回独立 Blob；current 在真正使用/发布前验证代际；accept 开始 best-effort 持久化；release/reject 终止字节消费。主线程的缓存句柄和 Scene 内容绑定尚未接入，不把这些内部方法写成已经存在的 Viewer API。

Blob 不复制原始大字节来实现共享；native structured clone 和 Blob.slice 返回独立、不可变包装。只有明确相同的 shareKey、sourceId 和传输条件共享未完成请求；完成数据不作为在途缓存复用。原 imageryImageKey 改名 shareKey。身份数组包含 Scene 连接唯一号及 native ticket，冻结后复用；身份不是事务有效性结论。

## 消息与生命周期

- 同时发起的同 receipt current 只合并到下一个 microtask；flush 后的新调用重新发送真实校验。await 后再次确认本地消费者、连接和分区/source revision，不能接受期间失效的旧 true。
- 同一共享 receipt 最多发送一次 ACCEPT，最后消费者发送一次 RELEASE。两者携带原租约的 requestId，不分配新的请求 ID 或响应 Promise，也没有 ACK 等待或主线程中转。
- 一个订阅取消不影响其他订阅；最后订阅取消立即拒绝调用方，但真实网络 credit 仍等待 native RESULT。若取消后收到 tracked 结果，ResourceClient 用原 cache/source/request 身份释放迟到 lease。
- disabled/fallback 的 untracked Blob 不发送 CURRENT/ACCEPT/RELEASE，也不伪造 ticket。普通 release 不取消已经接受的持久化写入。
- clear 不产生逻辑刷新事件，但实际 IDB fence 使旧借用字节失效。真实 BroadcastChannel 失效跨两条资源连接通知 Scene，旧 Blob 随后 current=false。
- 销毁/失败结算所有等待者，移除 abort listener，退休所有已交付 lease，资源端 abort 未完成下载并释放强 Blob 引用。不在 Scene 执行本地 IDB/Fetch 回退。

## 有界所有权

Scene 字节所有者（等待者与待消费 lease 合计）使用 ResourceClient 配置的 maximumRequests，默认 4096。短控制/普通资源请求仍受原有独立 4096 逻辑请求预算和 50 个 native 执行额度限制。分开计数是为了在字节预算用满时仍能发起 current、统计和销毁；**不是把两类所有者声称为一个总计 4096 的池**。

资源端的未完成缓存下载与未释放结果合计最多 4096，下载还受共享 native 执行上界约束。这个限制不等于 64 MiB 的内存测量结果；持久化写队列继续使用真实 cache maxBytes/maxEntries。完成数据只保留到显式消费结束，不无限驻留。

控制验收时协议 v3 不支持 byte/current/notice；本项升到 v4 并拒绝 v3/v2，所有调用方和三处浏览器 runner 同步更新。原 v3 快照保持可恢复。

## 测试先行与结果

原完整 `SceneWorkerResourceCacheSpec.js` 已在上一功能按 SHA 保存。本次按其 lease/共享/取消/代际核心断言迁为实际新所有者对应测试，保留完整原规格以追踪尚未实现的 Provider/Scene reload 断言。没有使用旧 Cesium 的 Scene 或缓存算法执行本工程测试。

缺实现失败见 `artifacts/migration/cacheLeases/unit-before-implementation.log` 和首次浏览器结果，实际错误为 `cache.createSourceBinding is not a function`。新增 13 项 Node 检查、11 项真实 Worker 检查。

| 检查 | 结果 |
| --- | --- |
| Node 单元 | 598/598，零 skip/todo |
| strict TS | 四种环境通过 |
| 普通构建 | 三个隔离入口，61 个可达产品输入 |
| 真实字节链 | 11/11；实际 Resource Worker、HTTP、IDB、Blob 和 Scene WebP decode |
| current | 同一 cohort 合并、后续重查；失效/释放发生在 await 期间时，旧 true 被拒绝 |
| 取消/容量 | 独立取消、最后取消的真实 credit、tracked 迟到释放、字节容量已满仍能检查与释放 |
| 100 轮 | Scene lease/owner/unsettled、native outstandingLeases/pendingLeaseRequests、ResourceClient pending 全零 |
| 回归 | 缓存控制 9/9、HTTP 缓存 24/24、资源直连/Blob共享/图像共享/加载窗口及普通 Viewer 全通过 |

最终 [真实结果](../../artifacts/migration/cacheLeases/browser/2026-10-28T01-00-45-751Z/results.json)；[来源与源码快照](../../artifacts/migration/cacheLeases/provenance.json)。原性能标准仍保留；这次是功能验收，没有把小场景统计解释成全分辨率 FPS、GC、内存或长尾结果。

原独立存储 32 MiB 压力没有再次运行，底层事务算法未更改；相关真实 HTTP 缓存、初始化失败释放和跨连接 fence 已回归。原生 4096 lease 极限未耗尽做压力实测，Scene 边界的低额度饱和/释放和资源端固定上界已检查。

## 仍需完成

Scene/provider 按 source 绑定与匹配图层刷新，随真实内容所有者迁移；不能在测试中手写一个假 adapter 冒充通过。资源 per-server、priority、retry、过期 LOD/无需求舍弃、实际 tile/GPU 准备预算仍待接入。普通画面依然清屏，模型/地球/影像/HDR/TAA 未迁完。

回退使用 sourceSnapshot/manifest.json 恢复同一组 v4 产品、测试和实际三个入口输出，重新构建并跑受影响门禁；要回到上一控制切片则使用其独立 v3 快照，不能混用两端协议。未修改旧工程、初始化 Git、提交/推送或替换旧正式 Worker。
