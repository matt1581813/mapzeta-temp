# 在途 Blob 下载共享验收

日期：2026-10-28，北京时间。模块 6 的 Blob 共享功能切片通过；图像共享与缓存不在本项已完成范围内。

## 产品行为

Scene Worker 内 `ResourceClient.fetch({url, responseType: "blob", shareKey, ...})` 可以共享一次实际在途下载。`shareKey` 由内容所有者给出，必须包含足以区分来源与内容版本的身份；它只在 Scene 本地使用，不进入子 Worker 请求。相同 key 仍须 URL、headers、credentials、cache、MIME 与 metadata 表示相同才合并。入口仅允许无 body 的 GET Blob 请求参与共享，普通未指定 key 的请求保留独立行为。

每个订阅者有自己的 id、Promise、AbortSignal/取消方法和 Blob wrapper。metadata 的 envelope、headers 和 Blob wrapper 也分别拥有。Blob wrapper 使用原生 slice，既不为相等比较读回图像 bytes，也不逐帧生成 JSON/string key。

一人取消只移除自己的订阅；最后一人取消才取消 canonical native 请求。真实在途额度仍由原客户端等待 RESULT 后归还。最后订阅者退出后，同 key 的新请求创建新一代工作，不重新加入已取消的工作；旧完成结果不能移除新一代记录。成功或失败结束当前共享，不把结果隐式保留为缓存。

当前 `maximumRequests` 约束逻辑调用方；隐藏 canonical 不重复计为一个调用方。共享取消留下的 native 尾部继续占用实际网络/发布额度，因此有界。原首轮按 raw record 再计一次配额的实现，已在后续 [图像共享验收](imageSharing.md) 复现并修正，否则会错误拒绝安全 join 或已准入 clone。请求才创建这些记录，稳定帧不执行匹配或创建共享对象。

## 来源、测试与实际结果

原 Bridge 来源、原规格身份、适配对应和目标 SHA 见 [provenance](../../artifacts/migration/resourceSharing/provenance.json)。原 Dedupe 规格是记录过 SHA 的当前参考，尚无与旧验收快照逐字一致的证明，不能称其为旧正式测试全套通过。

- 原 2 项 Blob 断言已迁移：相同 key 合并且返回不同 Blob wrapper；一个订阅者取消不取消另一个。原第 4 项中的 Blob key 部分由分离检查覆盖，但涉及 image/flags 的完整项仍未计通过。
- 10 项补充：全部取消与 native credit、新代重试、URL/header/metadata 分离、metadata 可变别名、已取消信号、逻辑预算、销毁、入口拒绝、普通独立请求和无 JSON/空 body。
- 先保存缺实现的单元/真实浏览器失败，再修改产品。保留 native postMessage 测试探针的 TypeScript overload 适配失败；探针仍使用真正的 native port 和调用，不实现替身服务。
- `npm test`：541/541，零 skip/todo；四种 strict TS 环境通过；正常三入口构建 53 个可达产品输入。
- `npm run test:resourceSharing`：[真实结果](../../artifacts/migration/resourceSharing/browser/2026-10-27T22-56-01-330Z/results.json)；[身份](../../artifacts/migration/resourceSharing/browser/2026-10-27T22-56-01-330Z/testBuildMetadata.json)。真实 Resource Worker、MessageChannel、HTTP 与 Scene GPU 帧：每组共享只发一次 HTTP；单人取消时 native CANCEL=0；全部取消时 CANCEL=1，实际 remoteInFlight 仍为 1，收到旧 RESULT 才发新请求；最终所有共享和请求计数归零，提交数与帧数一致，非预期错误为零。
- 资源客户端、Fetch 传输、正常 Viewer/Worker 框架三项浏览器回归通过。

## 剩余与回退

图像 canonical/每订阅者独立 clone、解码 flags/操作隔离和事务缓存/tickets/lease/one-way notices 继续后续逐项验收。metadata 下载共享不等于原 PersistentResourceCache 网络共享那一项通过。完整加载调度、deadline 接入和场景内容仍未完成。

16×16 画布仅用于功能和持续提交证明，不作 FPS/GC/全分辨率性能结论。本项没有更改限帧器或旧工程。回退可使用前一资源客户端 provenance 的目标身份恢复两个产品文件，撤回测试/工具注册后重建并跑相关门禁；文件移除按安全回收规则执行。
