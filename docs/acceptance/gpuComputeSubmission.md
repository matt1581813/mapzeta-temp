# 同帧计算、提交丢弃与重试验收

2026-11-01。本切片通过；产品实现未改，完整模块5/14模块及综合性能仍未验收完成。

## 实际生产路径

直接验证真实AtmosphereMedium、AtmosphereViewRenderer和WebGPUBackend/FrameTransaction。新增探针只观察有限功能测试中的实际GPU方法；未进入正式Worker或性能测试，也没有引入新的帧驱动、RPC、GPU-idle等待或提交队列。

实际调用关系：Backend打开原帧事务，生产者向该帧GPUCommandEncoder编码；FrameTransaction刷新uniform后调用原生finish/queue.submit，仅原生调用成功才推进serial；计算生产者读取实际serial，提交新游标/输出证明或丢弃候选。

本次探针同时观察真实surface render pass、compute pass、command buffer和submit身份。两个生产者的独立验收入口顺序是surface结束、compute结束、finish、submit；这些入口的调用顺序不能替代普通场景FrameGraph的整体Pass顺序定义。

### 介质分段计算

- 一个真实计算pass内执行两个T行块，实际workgroups各为`[32,1,1]`，只选择一次管线。
- 渲染和计算共用一个encoder；只有一个command buffer、一次finish和一次提交尝试，身份全部关联到原encoder。
- 注入一次提交前错误后，serial保持0、T游标保持0、active generation仍未发布，丢弃2块。
- 原Camera/配置/候选下重新编码，实际成功提交后serial为1、T游标16、接受2块；再执行7个真实Worker rAF帧完成标准T/MS生成。
- 完成后的稳定帧没有compute pass/dispatch，但仍有真实surface pass、finish和新submit，serial从8到9。

### 高档Sky/AP/horizon

- 同一计算pass内按实际依赖顺序选择三次管线并dispatch：SkyView`[24,12,1]`、物理光柱/AP`[24,16,1]`、horizon`[24,19,1]`。
- 一个encoder、一张command buffer、一次finish/submit，没有额外计算提交。
- 真实Camera改变后的提交失败保持serial15及旧front不变，discardedFrames增加1。
- 在相同待处理Camera状态下重试，三个步骤重新编码；submit成功后serial16，新的完整front才发布。
- 稳定帧不执行计算，front不变，仍提交真实新帧至serial17。

两组新增场景退出后buffer/texture/registry账本均0，无非预期WebGPU、页面或console错误。账本0不是浏览器原生对象总数0的独立测量。

## 原Backend计算批次的范围

冻结的原正式sourceStore已复制六份只读源码，SHA及来源见本切片`reference/sourceIdentity.json`、`reference/batchCallers.json`。

- 原AtmosphereRenderer实际调用dispatchComputeSequence编码LUT；本次原catalog32按当前特征生产者接口完成API适配。没有恢复任意命令数组/统计返回的旧helper，也没有执行原Jasmine测试体。
- 原B1/B2/C提交批次的正式调用者为NpvgGpuHierarchySelector、NpvgHierarchyRuntime和NpvgMainComputeSubmissionController；控制器明确映射command-buffers、single-command-buffer、deferred-frame三种模式。
- catalog33、34、35、37、38、39涉及上述NPVG外部批次、overlay诊断、expectedPassCount和销毁批次。按firstRelease第3节列为首版外后置，**不计通过**。首版实际特征编码/失败清理仍由真实帧事务承担。
- 透明三角形排序也是原dispatchComputeSequence调用者；完整透明模型仍属于既定后续范围。

原Backend93项累计：3等价行为、22明确API适配、24首版外后置非通过、44待核对。原93项body/hooks仍未执行；本次不宣称所有通用Backend接口已迁完。

## 测试、来源与回滚

1696/1696 CPU通过、四套strict通过；本次新执行三组硬件门禁：

```text
npm test
npm run typecheck
node tools/runAtmosphereMediumAcceptance.mjs tools/projectConfig.json
node tools/runAtmosphereViewAcceptance.mjs tools/projectConfig.json
node tools/runFrameTransactionAcceptance.mjs tools/projectConfig.json
```

原T/MS、Sky/AP/horizon数值/质量、稳定复用、替换/取消、失败/恢复、资源退出断言均保留。新增七个单帧观测在原场景结束后使用独立新Worker执行，没有改原数值夹具、门限或初始化流程。首次三组功能执行均通过；随后给每个新增观测补齐实际adapter身份并复核两组，七帧均确认为NVIDIA/Lovelace。前一轮成功结果、源码和JS保留于provisionalSourceManifest，但最终硬件证据采用带adapter断言的新记录。本切片没有失败重跑。

证据目录：`artifacts/migration/backendContractAudit/computeSubmission/`。实际测试JS与内存重建结果逐SHA一致；产品297个src文件和普通三入口的497项来源/产物与前一drawExecution检查点相同。完整来源、原生结果、基线差异和回滚见`checkpoint/provenance.json`。

本次只新增两个测试观察/断言模块，扩展两个测试Worker及其运行器，并更新记录。回滚可恢复前一检查点中的两Worker/运行器，保留新增探针隔离；产品无需回滚。没有修改旧Cesium工程、创建Git仓库、提交推送或替换旧正式Worker。

剩余44项Backend契约、其余14模块要求和20/100层综合性能继续验收。没有在本切片测量FPS、p95/p99、GC、整卡GPU或显存；不据本次功能结果推断长尾改善。128×128 Low仍为用户偏好的隔离参考，129层测试保持停止。
