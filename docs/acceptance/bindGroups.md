# BindGroup 缓存与真实资源绑定验收

日期：2026-10-28，北京时间。模块 5 的独立功能切片通过；完整 DrawBindingCompiler、Shader interface/packing 和内容仍待迁入。

## 产品行为

- `src/render/gpu/shaders/BindGroupCache.ts` 使用实际 Backend、原布局缓存和资源登记。未知请求仅在准备入口捕获；调用方不能覆写 key、resourceId、kind 或 viewKey，也不接收子 Worker 准备回调。
- native 身份由设备代次、原布局 key、按 binding 排序的 opaque resource 身份、静态 offset/size 决定。label、调用方顺序和动态命令偏移不改变身份。动态 offset 的命令期对齐/范围仍由 DrawBindingCompiler/实际编码消费者负责，本缓存不声称代替该验收。
- 相同输入共享 hash 和 pending native validation；成功记录获得引用。最后 release 后可在预算内复用，明确 invalidation/资源退休/设备失效会清空 native 字段。缓存没有把已编码 GPU 命令误当作 JS 资源 owner。
- 一个单层有界 key memo 替代旧记忆化树。idle native entry、CPU failure/key memo、实际进行中的 hash/native validation 各受 `maximumEntries` 限制，默认 512。active consumer 引用受到保护；实际执行中的任务不会因 clear 被假装结束。容量满返回 `binding-preparation-capacity`，由资源所有者在旧任务结算后重试，没有追加无限等待队列或定时器。
- 退休索引按实际资源定位关联绑定；一个 buffer 在多个 binding 索引出现也能正确清除。idle 回收使用每 entry 一个可直接删除的堆节点，保留原创建顺序，保护正在引用的记录，没有 stale token 堆积/定期全量压缩。

Backend 同时补齐通用 buffer 创建/退休和 native bind-group validation scope，沿用现有帧事务保护已编码 buffer。资源 registry 通过一个直接退休回调取消本 Scene 的绑定，没有新增 Worker/RPC/帧时序策略。

所有捕获、排序、哈希和 descriptor 创建发生在准备期或实际 cache miss。正常绘制持有准备好的 record/native group；没有新增每帧参数校验、序列化、GPU-idle 等待、旧帧回放或物理 Pass。

## 原 35 项规格的处理

原文件为 `WebGPUBindGroupCacheSpec.js`。逐项来源、测试对应和 SHA 在 [provenance](../../artifacts/migration/bindGroups/provenance.json)。本项是 **35 项 MapZeta 测试**，并非声称原 35 项逐字运行。下列替代均来自新线程/身份结构，不通过删除断言或放宽数值期望制造通过。

| 原序号 | 原约束 | 新路径及验收 |
| --- | --- | --- |
| 1—4 | 子 Worker key/descriptor 回调、排序、异常和本地回退 | Scene 内一次准备，无该 RPC；拒绝 caller preparation/key/dependencies 覆写，实际 native 描述符有序 |
| 5—6 | 冻结/可变布局捕获和 clear | 使用原 layout factory 的 immutable/owned record；mutable copy 拒绝，clear 创建新 binding record |
| 7—8 | 冻结与可变 binding/引用捕获 | 只接收真实 opaque resource；数组/范围在 hash 前捕获，后续调用捕获其自身新值 |
| 9—11 | capture hit 仍检查资源退休/代次/layout | 同一冻结输入和 memo hit 仍检查实际 liveness；empty/non-empty 的外来 layout/代次均拒绝 |
| 12 | 两套 canonical key 算法 byte 等价 | 改为一个 key 算法；原 RFC 字符串 resourceId 不是新私有身份协议，native identity/顺序/动态 offset/label 的等价与区别分别验证 |
| 13—15 | empty 并发 hash、失败重试、clear/loss 不发布 | empty/non-empty hash 共享；hash 失败移出 memo；clear/destroy/generation 越过 await 均拒绝 |
| 16—17 | empty 捕获不受 caller 数组改变，invalidate/clear 安全 | 冻结的 producer 数组，调用方修改无效；旧记录 native 字段撤销，新记录 identity 不变 |
| 18—21 | empty 不绕过代次、owner、销毁和后续非空资源检查 | 原布局品牌和资源 registry 是统一准入；empty/non-empty loss/destroy、新请求、empty 后 stale resource 均验证 |
| 22—24 | 顺序/动态 offset 不改变 identity；memo 不略过资源证明；layout/resource/view/range 改变 key | 顺序/动态偏移等价；冻结 hit 后退休拒绝；替换 native resource、layout、view、sampler、static range 都有区别 |
| 25—28 | native pending 去重、失败缓存、资源/范围/view 有效性 | 真正 pending/native failure、opaque 引用、静态 buffer 范围及 view 身份验证；错误 GPU format 由原生 validation 拒绝 |
| 29—32 | release/invalidate/evict/clear、重复 reuse/token 上界、创建顺序和引用保护 | 原行为保留；1000 次零引用复用 native create=1、idle node=1；200 次 invalidate 后 node/index=0；旧条目仍按创建顺序回收 |
| 33—34 | stale token 压缩阈值和 obsolete order 清理 | 直接索引删除使 stale token 不存在；上述压力与顺序测试验证实际节点始终受 entry 数约束，不复制已不存在的私有压缩实现 |
| 35 | loss/destroy 后拒绝工作 | empty/non-empty 新请求与 pending completion 均拒绝，旧 acquired record 仍可释放 |

## 实际命令与结果

先保存缺实现的 CPU/浏览器失败，再迁实现。补充测试实际复现“clear 后未完成 native 验证不计容量、unique hash 无 in-flight 上限”，见 `capacity-before-fix.log`；修正后通过，未改弱断言。

| 命令 | 结果 |
| --- | --- |
| `npm test` | 344/344，本项新增 35 项 |
| `npm run typecheck` | main/render/resource/tests 四种 strict 环境通过 |
| `npm run build` | 三个隔离入口，48 份可达产品源码 |
| `npm run test:bindGroups` | NVIDIA/lovelace 真实 Worker GPU 通过 |
| 资源身份、uniform 页/值历史、GBuffer、帧事务、pipeline、Shader layouts/modules/compiler、框架 | 10 项受影响门禁通过 |

硬件 [results.json](../../artifacts/migration/bindGroups/browser/2026-10-27T20-23-41-601Z/results.json) 使用实际 Shader/管线和本缓存：两个不同动态偏移/不同顺序/不同 label 请求只创建一个 native group；真实 compute 同 pass 两次 dispatch 得到 `[18,33,62,4,3,5,8,5]`。新 native view 得到不同 key。错误的 integer texture→float binding 两请求只做一次 native 创建/验证。纹理/采样器/通用 buffer 在编码后逻辑退休使 `record.bindGroup` 撤销，但既有命令仍正确提交、读回；最终 ready/failed/index/实际资源均清空，非预期错误为零。

## 范围、余项与回退

这是 8×8 功能页，不作为完整场景性能通过。普通画面仍清屏；DrawBindingCompiler/数值 packing、完整资源流送、模型、地球/影像、大气、双 HDR 和 TAA 待迁入。没有恢复 129 层测试。

保存的旧 Backend/registry 位于 `artifacts/migration/bindGroups/baseline/`。回退这些源码及测试/工具注册后重新构建、跑上一组门禁；新文件移除仍按用户同盘安全回收规则执行。未改旧正式 Worker、初始化 Git 或创建代理。
