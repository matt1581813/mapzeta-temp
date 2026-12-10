# 资源侧 HTTP Blob 缓存与事务凭据验收

日期：2026-10-28，北京时间。模块 6 的独立 HTTP 缓存功能通过；CacheClient 直连控制/lease 协议和 Scene 绑定仍未完成。

## 功能

`src/resource/cache/ResourceBlobCache.ts` 在资源侧组合真实 Fetch 传输和 IndexedBlobStore，处理 HTTP freshness、no-store/no-cache/Vary、ETag/Last-Modified 条件重验证、304 字节匹配、接受后写入、拒绝/释放、current(ticket)、source/revision/permission、失败失效后的本地阻断、quota 一次 prune/retry，以及代际隔离的在途共享。

缓存 source binding 只返回 Blob/凭据，不拥有 provider、Scene 或 GPU。新数据库名使用 MapZeta 前缀；精确 source/URL/headers/credentials 只在新请求时计算 SHA-256。raw URL/authorization 不写进存储。相等的 shareKey 也必须具备相等的真实 store ticket，不能把旧下载挂到新一代凭据。共享比较是固定字段比较；ticketIdentity 每 receipt 准备一次并冻结复用，它不代替 current 的真实事务校验。

新 `FetchTransport.requestPrepared` 直接消费此入口已准备的请求，不在内部重复捕获/检查稳定字段。普通 public Fetch 入口行为保持原样。

## 复现并修正的两个问题

1. **最后订阅者取消早于 native 下载结束。** 受控实际传输依赖仍未结束时，原执行 Promise 已拒绝，会让将来的资源通道过早归还额度。现在先移除不可再加入的共享记录并 abort，执行所有者等待原生传输真正结束再结算；新的同 ticket 请求使用独立 controller，旧结果不能删除替代项。前端立即取消的逻辑边界继续由 ResourceClient 所有。
2. **已接受写入可形成无界 Promise 尾部。** 原磁盘限额没有约束排队 Blob。现在在同步 accept 入口使用已提交策略的 bytes/entries 作为本 owner 待写准入上界；超额只放弃 best-effort 持久化并记录 writeAdmissionDropped，成功图像 bytes 保留。已准入操作直到真正结束才归还 bytes；策略缩小后停止新超额准入，不假装已有工作结束。

失败保留于 [admission-before-fix.log](../../artifacts/migration/resourceBlobCache/admission-before-fix.log)。字节压力（10 bytes/20 entries）和条目压力（1000 bytes/2 entries）独立验证：三个各 5-byte Blob 只准入两个，第三个计数舍弃，完成后 pending bytes=0；三个图像内容均保留。

## 验收

[来源/目标/完整结果](../../artifacts/migration/resourceBlobCache/provenance.json) 与 [原规格身份](../../artifacts/migration/resourceBlobCache/originalTests.json)。原 8 项策略 + 10 项 transactional in-flight 断言保留；仅调整产品 import、测试传输依赖入口和 shareKey 输入拼写。核心测试替换的是已解码 HTTP 依赖，真实缓存和 IndexedDB 执行产品代码。另有四项原生 HTTP 补充使用真实 Fetch/Headers/服务器/IDB，不经过该替换。

最终 [24/24 原生结果](../../artifacts/migration/resourceBlobCache/browser/2026-10-27T23-57-45-020Z/results.json)：

- 等 ticket 只下载一次，每人独立 Blob；global/source/policy/key/hash 变化互相隔离。
- 无 ticket 不宣称同代复用，旧响应不会获得新 receipt，独立取消/替代正确。
- 真正接受后才写磁盘；no-store 不存；no-cache 使用条件请求，真实 HTTP 304 复用匹配 bytes；headers 身份分离，HTTP 404 错误保留。
- 底层存储失败按既有 best-effort 语义保留网络 bytes/错误计数；失效失败仍拒绝，并阻止未经确认的缓存复用。
- 最后取消实际退休、待写 bytes/entries 上界和稳定 immutable ticket identity 通过。

Node 单元仍为 **573/573**，四环境 strict 类型通过，正常构建仍 54 个可达输入；Fetch 真实 HTTP 与正常 Viewer/双 Worker 回归通过。当前共有 8 份独立 helper 尚未接入普通内容/缓存服务链，不据此宣称完整缓存模块通过。

## 剩余与恢复

下一项是实际 direct-channel CacheClient、控制/结果 lease 注册表、one-way ACCEPT/RELEASE，以及 Scene/provider 失效绑定。完整 source BroadcastChannel 场景、调度/舍弃、场景内容/性能也未验收。本项没有帧限流器改造、补帧 timer、GPU-idle 等待或旧 Worker 替换。

[可恢复当前源码/实际测试输出](../../artifacts/migration/resourceBlobCache/sourceSnapshot/manifest.json) 保留真实字节。回退先对比当前修改并恢复明确文件，重新构建/验收；文件移除按安全回收规则。
