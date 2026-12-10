# 原生提交与资源帧事务验收

日期：2026-10-28，北京时间。模块 7 的原生帧事务基础通过；后处理、影像和 TAA 自己的结算尚待真实所有者迁入。

## 实现与原断言

`src/render/pipeline/FrameTransaction.ts` 对接同一 `WebGPUBackend` 的 native encoder、uniform 页和纹理退休。先记录提交 serial，开启现有资源事务；结束时先上传再进行唯一 submit，依据 serial 的实际推进结算。提交前失败先丢弃 encoder，提交后的诊断失败仍将资源版本按已接受提交结算。丢弃失败时保留账本，不假装可以回收。

正常 Worker/rAF 的 `WebGPUBackend.draw()` 已接入同一个事务。事务不拥有第二个 encoder/queue，不加入 RPC、timer、idle wait、无界队列或空的后处理/影像执行器。稳定描述符、命令数组和事务对象复用；每帧真实 encoder/pass/command buffer 保留一次性生命周期。

先迁原 `SceneWebGPUFrameTransactionSpec` 第 7—15 项的九个核心行为，再增加一项重叠/无活动事务检查。原“另一个 owner 必须继续结算”的位置使用目前真实存在的 texture owner；影像回调不能以空实现冒充。原前六项依赖 AA/后处理/MRT stage，仍未计通过。

真实 GPU 页保留原 hardware 规格的 `[17,31,59,127]` 精确读回、接受提交后释放页、活动帧创建并取消页的核心断言，并新增上传失败重试、GBuffer 退休和提交后异常。原始来源与 SHA、测试先行失败及运行身份见 [provenance](../../artifacts/migration/frameTransaction/provenance.json)。

## 实际验收

| 项目 | 结果 |
| --- | --- |
| 单元 | 207/207；本项 9 个原核心行为 + 1 个新生命周期用例 |
| TypeScript/构建 | 四种环境通过，三入口/30 个可达产品源码输入；事务已进入正常 Worker 图 |
| GPU | NVIDIA/lovelace，真实 native Backend 统一提交；readback 数组第一组与原规格完全一致 |
| 初始提交/取消 | serial=1；初始页 buffer/owner 从 1/1 降到 0/0。随后活动帧新建页并 abort，serial 保持 1，资源归零 |
| 上传失败 | 在真实 queue.writeBuffer 边界注入同步错误；无新 submit，ledger 关闭，待退休六纹理在 discard 后归零 |
| 重试/提交后异常 | 重试读回 22、serial=2；真实提交接受后注入异常，读回 33、serial=3，下一帧仍为 33 且零上传、serial=4 |
| 最终资源/错误 | uniform buffer/page owner/texture 均为 0；非预期 WebGPU/页面错误为空 |
| 正常 Worker 回归 | 框架 7 组、三档任务 6 组、限帧 4 组、Clock 5 组、Camera 4 组，以及 uniform 页/值历史/GBuffer 硬件全部通过 |

硬件结果：[results.json](../../artifacts/migration/frameTransaction/browser/2026-10-27T18-17-27-251Z/results.json)。正常 Worker 回归使用重新构建后的实际产物，各结果路径列在 provenance，未把单独 compute 的执行当作 compositor 扫描验证。

命令：`npm test`、`npm run typecheck`、`npm run build`、`npm run test:frameTransaction`，以及 `test:browser/frameTasks/frameCadence/clock/camera/uniformPages/uniformValueHistory/gBuffer` 各项。完整日志在本项证据目录。

## 剩余与回退

尚未迁入完整 Shader/FrameGraph、后处理/影像发布、MRT stage、TAA history 和 AA receipt 的结算；它们就绪后接入既有提交边界，不另开 submit。完整场景及整屏性能/GC/长尾仍未验收，129 层不测试。

回退时先移除新增原生事务消费者，恢复 `artifacts/migration/frameTransaction/WebGPUBackend.before.ts`；原 uniform/GBuffer 独立接口仍在该基线中。新增测试和失败日志保留。未修改旧工程、旧正式 Worker 或 Git 状态。
