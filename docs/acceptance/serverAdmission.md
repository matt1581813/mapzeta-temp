# 每服务器请求准入验收

日期：2026-10-28，北京时间。模块 6 的每服务器限额功能通过；priority、retry 和需求舍弃未完成。

## 实现

`src/render/resources/ServerRequestAdmission.ts` 在 Scene 的现有请求所有者内管理每个 host:port 的待发队列、实际 native 数量和可执行服务器列表。原默认每服务器 **18** 保留，支持 `requestsByServer` 的规范 host:port 覆盖（包含原 23 个请求场景）。总在途仍服从真实 Resource Worker 握手上界，默认 50。

ResourceClient.connect 的 options.scheduling 与 configureScheduling 接收 maximumRequestsPerServer / requestsByServer；配置捕获、校验和 live group 派生只在初始化/变更入口发生。零额度表示该服务器暂停新请求，允许控制/取消继续。serverHasOpenSlots 的内部使用按已经准备的 key/count 查询，帧内不重新校验配置。

每服务器等待队列复用请求已有的 previous/next，服务器只有在有等待者且有额度时才进入 ready list；出队后轮转 ready 服务器。一个饱和服务器不会阻塞另一个，也不需要在每次准入时扫描全部被阻塞请求。相同服务器保持 FIFO；跨服务器按可用性轮转，不承诺网络全局完成顺序。

原生执行 slot 在真实 RESULT 时释放。调用方取消只结束逻辑等待，不能提前释放服务器或全局 native credit；未发请求取消则常数成本移除、不发 native CANCEL。服务器记录由所有活跃/等待/待发布请求引用，最后引用结束就删除，没有无限增长的 origin cache。

Fetch、远端 image 和缓存 Blob 的实际下载/读取操作共用门禁；缓存控制和 data/blob 本地 URI 不编造 HTTP 服务器，但仍受总 native 上界限制。缓存字节预算满、服务器额度为零时，控制/释放仍可运行。Resource Worker 不新增 RPC 或补帧定时器。

## 与原规格的对应

原 RequestSchedulerSpec 的 per-server 上界、custom 23、单个/批量 slots 查询和变更后可用额度有新所有者对应。原完整规格及 sourceStore SHA 已保存。

**没有把原全部 RequestScheduler 规格算通过。** 原 Request API 在忙时返回 undefined 由内容调用方重试；现有 ResourceClient 已拥有有界可取消操作，因此忙时保留为等待操作。并发上界仍严格验证，返回 API 差异明确记录。原取消时提前递减 active 的路径没有移植，沿用本工程已验收的真实 native 完成边界。原无限绕过总 native 限额的行为也不能替代实际资源 Worker 上界。

priority/heap、priorityFunction、旧调试统计、原无界 unthrottled 表现，以及完整 cancelAll 对应仍未在本切片宣布通过。

## 测试与结果

实现前保存 Node 与真实浏览器的缺 scheduling 入口失败。新增 9 项实际 ResourceClient 单元检查，不在测试内复制调度算法。

| 检查 | 结果 |
| --- | --- |
| Node 单元 | 614/614，零 skip/todo |
| strict TS | 四环境通过 |
| 普通构建 | 三个独立入口，63 份产品输入 |
| 真实双 HTTP 服务器 | 每源限额 1、总 native 2：同时发送 A1/B1，A2 等待；两台服务观测各自 maximum=1，A 实收 2 次、B 实收 1 次 |
| 最终账本 | pending、remoteInFlight、ownedRequests、server queued/groups 全零 |
| 取消与更新 | 取消后的 server/global credit 等真实结果；零额度取消、override 输入别名、无效变更、配置提高额度通过 |
| 缓存字节/控制 | 字节工作受服务器 gate，暂停服务器时统计等控制仍可执行 |
| 受影响回归 | resourceAddress、cacheLeases、cacheControl、resourceClient、resourceSharing、imageSharing、loadBudget、普通 Viewer 八项通过 |

真实结果：[results.json](../../artifacts/migration/serverAdmission/browser/2026-10-28T01-50-19-540Z/results.json)。来源、原断言对应、命令、失败及恢复源码见 [provenance.json](../../artifacts/migration/serverAdmission/provenance.json)。

此项是功能/所有权验收，未宣称初始化加载速度、GPU 占用、全分辨率帧率或长尾已达最终产品线。普通画面仍清屏，完整模型/地球/影像等迁移未完成。129 层测试继续停止。

恢复本项 sourceSnapshot 的同组产品/测试/输出后重新构建，再运行本项及受影响门禁；要回到页面基址功能，则恢复其独立快照。旧工程未更改，未初始化 Git、提交/推送或替换旧正式 Worker。

## 后续优先级接入

2026-10-28：[等待请求优先级](requestPriority.md) 已把当时的链式 host 等待队列改成索引 heap，保持 native/服务器额度和相同优先级 host 轮转。更新/取消修复局部 heap 路径，不扫描全部阻塞请求；本页历史源码/结果保留，新默认行为已回归通过。
