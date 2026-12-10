# Shader 布局缓存基础验收

日期：2026-10-28，北京时间。模块 5 的准备期 native 布局缓存通过；完整 Shader 编译、接口、uniform packing、draw binding 缓存仍待迁入。

## 实现与边界

- `render/gpu/shaders/BindGroupLayoutCache.ts`：捕获 native 描述符、展开 native 默认值、按 binding 排序，准备期生成 digest、并发去重和复用 native layout。
- `PipelineLayoutCache.ts`：保留 frame/pass/material/draw 四组顺序；要求同一真实 Backend 和当前代次的已准入 group record，标签不影响身份。
- `PreparedLayoutCache.ts`：两类缓存共用 pending/negative/FIFO 规则。默认各保留最多 256 条 ready 和 256 条失败诊断；clear 后未完成操作不能重新发布，destroy/设备失效撤销缓存。
- `WebGPUBackend`：同一设备的布局创建入口，等待实际 native validation，再返回可缓存对象。push/create/pop 同步成对发生，pop 在 await 让出前调用，防止并发准备交错 error scope 栈。

旧来源是正式 sourceStore 中的两份 layout cache；原 4+4 项缓存断言先迁，再增加描述符捕获、clear、设备失效、所有者、负缓存上界等 8 项检查。路径和 SHA、测试先行失败记录见 [provenance](../../artifacts/migration/shaderLayouts/provenance.json)。

native 描述符入口用于当前引擎内部已准备的 metadata；旧 Cesium interface manifest 到 native descriptor 的完整转换/Schema 尚未迁入，不把本项当作那套准入通过。MapZeta 使用 native 默认值，替代旧要求所有默认字段都显式展开的接口；实际 native 约束和设备限额由创建入口的 GPU validation 检查，不在每帧/每 draw 校验。

布局没有 native destroy API，淘汰只解除缓存持有，不会伪造销毁或回收消费者仍使用的对象。帧内直接消费准备记录，不调用 getOrCreate、JSON 或 digest。

## 补查修复

迁移并发失效检查时，确定性用例复现了一个遗漏：设备代次变更后，首个准备请求拒绝，但 joined pending 请求直接返回 native 结果，没有完成后的 lifetime 检查。保留失败日志 `pending-invalidation-before-fix.log`；修正后每个 await 等待者均确认真实设备生命周期，两个请求都拒绝旧句柄。判断仅在异步准备完成边界执行，没有加进帧循环。

## 实际结果

| 检查 | 结果 |
| --- | --- |
| 单元 | 223/223；8 项原缓存行为 + 8 项当前生命周期/接口检查 |
| 类型/构建 | 四种 TS 环境通过，正常三入口/33 个可达产品源码 |
| native 复用 | NVIDIA/lovelace，3 个 group layout（含复用空组）和 1 个 pipeline layout，三次 Backend 统一提交前后创建量不变 |
| GPU 读回 | 三轮均精确为 `[17,31,59,127]` |
| 真实失败 | 重复 binding 的 group descriptor、12 个动态 uniform 超出实际 8 个 pipeline 限额，分别捕获 native validation；重复请求各仅 native create 一次 |
| 失效/释放 | Backend invalidation 后拒绝缓存复用，ready 引用归零；buffer/页 owner 归零；非预期 GPU/页面错误为空 |
| 受影响回归 | 框架、帧事务、uniform 页、值历史、GBuffer 硬件全部通过 |

硬件：[results.json](../../artifacts/migration/shaderLayouts/browser/2026-10-27T18-34-14-965Z/results.json) 和同目录源码/bundle 身份。命令：`npm test`、`npm run typecheck`、`npm run build`、`npm run test:shaderLayouts` 及上述五项回归。

未运行整屏场景性能/GC/长尾；当前普通 Scene 仍只清屏。没有把固定 compute 读回当作完整 Shader 或普通模型通过。129 层测试保持停止。

回退先停用新增缓存消费者，再恢复本项证据目录的 `WebGPUBackend.before.ts`；测试和失败证据保留。旧正式 Worker 未替换。
