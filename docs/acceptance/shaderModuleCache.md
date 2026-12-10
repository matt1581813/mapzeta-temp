# Shader 模块句柄与缓存生命周期验收

日期：2026-10-28，北京时间。模块 5 的模块缓存功能通过，完整 Shader Compiler/Artifact/管线准入仍待迁入。

## 已实现

`ShaderModuleHandle.ts` 保留 queued/compiling/ready/failed/stale/destroyed 状态和引用计数。ready Promise 只解析为句柄，最终引用释放时清空句柄内的真实 GPUShaderModule；没有调用不存在的模块 destroy，也没有让已完成 Promise 直接永久保留模块。

`ShaderModuleCache.ts` 保留 pending 去重、ready 复用、失败诊断缓存、显式重试、同 key 新旧操作隔离、提前 release、设备失效及销毁后 release。实际 Backend 构造一个共享实例，并在真正的 Backend 失效入口标记 stale；正常销毁将其逻辑句柄 destroy。默认最多 256 条 CPU 失败报告，ready 模块则由真实消费者引用计数控制，最终引用释放即移出缓存。

先迁原 `WebGPUShaderRuntimeSpec` 中 3 项 handle + 10 项 module-cache 规格，再迁实现。另加 4 项：已准入报告的引用身份、ready 观察者退休、失败报告上界、warning 在前时选择真正的 error 原因。原 CompilerRuntime 那一组测试仍未计通过。来源/目标身份与失败记录见 [provenance](../../artifacts/migration/shaderModuleCache/provenance.json)。

成功/失败报告必须先由原生编译/诊断边界产生；缓存不再次克隆或归一化已准入报告。失败对象改为明确的 `ShaderCompilationError` 携带冻结 CPU 报告，取代动态读取任意异常对象上的 report/getter；缓存不保存源码或把 native 模块塞进报告。compile callback 是这项缓存的外部生产者接口，不是每帧执行器。

## 复现并修正

`handle.ready` 回调先销毁场景，再恢复 `acquireModule` 的 await 时，迁移初版的两个请求都曾返回终态句柄。确定性测试未用 timer 或替身状态算法；不利样本保存在 `readiness-retirement-before-fix.log`。现在初始请求和 joined 请求在 await 恢复处确认实际 stale/destroyed 状态，释放失败引用后拒绝。此判断只在异步准备完成边界，未加入帧循环。

## 验收

| 项目 | 实际结果 |
| --- | --- |
| 单元/类型 | 253/253；本项 13 项原行为 + 4 项补充；四环境 strict 通过 |
| 构建 | 三个隔离入口、37 个可达产品源码输入 |
| 真实 GPU | NVIDIA/lovelace，native module 通过缓存共享并用于真实 compute/Backend submit，读回 `[17,31,59,127]` |
| 引用 | 两请求共享一个模块；release 后计数 2→1→0，最后 module 与 ready Promise 间接路径均清空，cache.size=0 |
| 失败 | 真实错误 WGSL 编译两次请求仅创建一次模块，第二次命中负缓存 |
| 迟到/失效 | 同 key 取消后新编译保留，旧结果拒绝；Backend 逻辑失效入口清空 native 引用与负缓存，旧句柄可 release |
| 错误/回归 | 非预期 WebGPU/页面错误为空；框架、layout 缓存和帧事务回归通过 |

最终硬件结果：[results.json](../../artifacts/migration/shaderModuleCache/browser/2026-10-27T19-08-37-753Z/results.json)，同目录保存实际源码/bundle SHA。命令：`npm test`、`npm run typecheck`、`npm run build`、`npm run test:shaderModules`，以及上述三项回归。

硬件页的 compile callback 直接使用真实 WebGPU，报告/mapper/cache/handle 均来自产品实现，用于独立验证这项生命周期接口；不把它算成完整产品 Compiler/Artifact 验收。失效测试调用真实 Backend 失效入口，没有宣称执行了物理驱动重置。

## 尚未完成

正式 Shader 源码捕获/能力与 entryPoint 准入、模块编译运行时、render/compute pipeline 缓存、draw binding 和真实内容仍待迁入。未测完整场景/整屏性能、GC 或 Dawn 注销长尾；129 层保持停止。

回退先停用新增模块缓存消费者，恢复本项证据的 `WebGPUBackend.before.ts`；新增测试、文档和失败记录保留。未替换旧正式 Worker。
