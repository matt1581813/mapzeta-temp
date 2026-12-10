# CPU 帧诊断与剩余 Backend 范围验收

2026-11-01。本项功能通过，**产品492个输入、普通三入口及Scene Worker渲染所有权保持不变**。完整14模块和最终性能仍未总验收。

## 1. 两类旧诊断分开处理

原正式 TAA manifest 的1864个输入已逐一读取并校验SHA。`enableGpuFrameSpanDiagnostics`、`gpuFrameSpanStatistics` 和内部开关只出现在 Backend 自身，没有业务启用调用者；Apps/实验HTML、JS、MJS、TS的定向搜索也无调用。证据保存于本项 `reference/formalDiagnosticCallers.json` 和 `experimentCompletionSearch.json`。

原79–83测试的功能是可选的 submit→queue completion 回调跨度，默认关闭，不是GPU执行时间。首版约定的指标不依赖该接口，且不能为它新增逐帧queue completion Promise，因此这5项明确列为**首版外，未计通过**。单次初始化图片预热的完成等待属于独立已验收入口，未移到帧路径。

原84包含 immediate、B1、B2和deferred外部compute批次与后续帧的组合。其B1/B2/deferred调用者是原NPVG及透明排序，沿用此前已冻结的 `batchCallers.json` 与首版静态opaque范围，整项同样后置、不计通过。当前同encoder compute/render、真实提交/取消和O(1) source索引已有独立门禁，不能将其当作四种旧外部模式都通过。

CPU诊断不同：原Overlay有真实stage生产者，frameExecutionProbe显式启用/读取。原90–92的容器复用、提交后发布和阶段来源语义在本项迁入，记为**明确API适配**，没有执行原Jasmine body/hooks。

## 2. 当前实现

`tests/browser/shared/CpuFrameDiagnostics.ts` 仅供独立验收工具使用，普通Worker不导入。它持有两个固定帧记录和一个pending CPU记录，四阶段仍为：

| 阶段 | 当前原生测试中的实际边界 |
| --- | --- |
| sceneCommandPrepare | 原FrameTasksRuntime任务/相机准备 |
| sceneBatchPrepare | 原ModelCollection.prepareFrame，包括合法的空模型结果 |
| commandEncodeBeforeSubmit | 原Backend.draw开始至native queue调用前 |
| queueSubmitCall | 实际native queue.submit调用的CPU wall |

固定记录和嵌套字典反复写入数值，未逐帧创建快照、字符串key或重复检查类型/范围。模式开关只在接收入口检查boolean；内部producer提供已经确定的stage、时长和Scene源号。

只有显式 `snapshot()` 才复制对外记录。pending与当前阶段累计，同源保留源号，冲突或未知保持null，不伪造零时长。失败的准备/提交只清理未发布数据；native queue接受后立即发布，之后的observer错误不撤回已接受记录。

增加独立 `submissionSerial` 来区分真实GPU接受身份与Scene源号。提交接受后发生错误时，Scene逻辑源号可能在下次重试重复，不能把它猜作GPU提交序号。

## 3. CPU结果

6项新测试覆盖：

- 原90：32次提交只使用2个帧记录、2个CPU记录、2份duration字典和2份source字典，全部自有scalar重置，旧快照保持分离。
- 原91：abort/拒绝不替换last，重试不继承脏字段；接受后再abort仍保留实际接受数据。
- 原92：pending1+当前2累计3，同source7；source8/9冲突保持null，后续同源写入也不能补猜。
- 关闭/模式变化、source0与null区别、显式快照修改隔离、准备失败后pending不进入下一帧。

最终 **1760/1760 CPU、四套strict** 重新执行通过。缺实现阶段保存6项规格和真实页面，编译失败，body执行数为0；随后实际实现的6项首次执行通过，没有将缺实现编译错误说成6项断言已执行。

## 4. 真实Viewer、Worker与GPU

普通公开Viewer创建真实Scene/Resource两个Worker、专用资源通道和转移的OffscreenCanvas。该128×72、0影像、HDR/AA Off功能夹具显式暂停后，一次诊断调用在Scene Worker内部用真实rAF驱动原FramePipeline；没有主线程逐帧RPC。

- 32个稳定帧：真实native submit与CPU记录一一对应，四组容器身份数量均2；第1次显式快照在后续复用中不变。
- 下一次真实queue边界拒绝：GPU serial不变，last记录身份和值保持此前接受帧。
- 重试成功：serial推进1。
- 原 `endNativeFrame` 实际接受提交后，测试再抛observer错误：CPU和GPU记录都保留这次接受。
- 再恢复一次正常帧：总计36次尝试、35次接受，queue completion调用0。
- 测试恢复所有原方法，再启用正式FrameScheduler；200ms观测期真实Scene frameSerial继续增长。
- 两个Worker收到实际close事件，资源/request账本0，无非预期页面或WebGPU错误。

原性能观察器停止门禁随后也通过：手动停止、HTTP404中止和正常结束的窗口不被之后的新帧污染，错误后重新测量可用。它是工具边界回归，不是新10分钟性能样本。

## 5. 失败、命令与归档

首次native页面误将 `configureRenderLoop` 当作patch，省略了必需的targetFrameRate，生产入口正确拒绝，最终由原看门狗终止。保留结果及461项来源/编译产物于 `firstBrowserFailure/`。只修页面暂停/恢复的完整配置，没有修改产品、放宽断言或延长看门狗。

```text
npm test
npm run typecheck
node tools/runCpuFrameDiagnosticsAcceptance.mjs tools/projectConfig.json
node tools/runPerformanceObserverAcceptance.mjs tools/performanceObserverStopConfig.json
node tools/recordMigrationCheckpoint.mjs tools/cpuDiagnosticsCheckpointConfig.json
```

实际结果：

- `artifacts/migration/cpuFrameDiagnostics/browser/2026-11-01T09-50-10-265Z/results.json`
- `artifacts/migration/performanceObserverStop/browser/2026-11-01T09-52-11-397Z/results.json`

来源、scope判定、测试脚本、普通产物身份和回滚在本项checkpoint归档。只执行这两组相关native门禁，未冒充当前全局回归。

## 6. 映射完成不等于整个首版完成

原Backend93项现在为 **3等价行为、60明确API适配、30首版外后置非通过、0待范围核对**。这是逐项映射闭合，**不是93项旧Jasmine测试通过**，也不是完整Backend/14模块/最终性能都通过。

下一步核对完整14模块的逐要求账本、当前源码与旧优化版100层的独立匹配对照及最终成套交付。CPU工具尚未默认开启到长期性能入口；不从此功能夹具推断FPS、GC、整卡GPU占用或Dawn注销/ACK长尾改善。

回滚无需改产品：恢复beforePatch中的projectConfig和映射，独立诊断测试/工具可保留为未接入证据；移出文件时遵守同盘安全回收。旧工程与正式Cesium Worker未写入；129层停止、Low128未采用，已结束预算不追加。
