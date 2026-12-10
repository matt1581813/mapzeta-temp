# 模型映射上传与直接绘制执行验收

2026-11-01。本切片通过；产品实现未改，模块5和完整14模块迁移仍未总验收。

## 实际验证的功能

新增两个CPU规格，使用真实Backend、DrawBindingCompiler、资源注册、SceneColorTarget和帧事务；仅原生GPU端口采用测试替身：

- 两条准备好的命令按传入顺序执行，保留顶点/UV流、uint16/uint32索引格式与3/6索引数。下一帧反转顺序并替换管线后，原生调用立即采用新顺序和身份，绑定组仍只创建一次。
- 实际SceneColorTarget把surface切到rgba16float，清除/保存和Reverse-Z深度保持正确；退出effect并释放深度后，下一帧恢复单个presentation附件、原背景色且无残留depth。稳定pass描述符仍复用。

新增硬件规格直接使用真实Resource Worker、ResourceClient、ModelSourceLoader、ModelCollection、FramePipeline、FrameScheduler和Worker rAF：

1. 固定glTF的顶点bufferView前有float99，索引accessor前有uint16的99；实际产品解析、传递和上传后的几何不含这两个前缀。
2. 真实映射上传36字节顶点，以及6字节uint16索引对应的8字节原生分配。索引字节为`0,0,1,0,2,0,0,0`；两块buffer各只unmap一次，几何不走queue.writeBuffer。
3. 三个实际StaticModelProgram原生管线均为depth32float、depthWriteEnabled=true、depthCompare=greater，连同既有stencil默认值完整核对。
4. 精确32次实际新提交，32次drawIndexed(3)、32次depth clear=0。期间buffer、mapped buffer、pipeline、BindGroup和RenderBundle新增均0，仍使用同一个准备命令。
5. 模型销毁后buffer/texture/registry/request账本均0。另用真实GPU拷贝和map验证带源子数组偏移的两个Float32值在目的字节16处为1和2。

这些是功能和资源复用证据，不是性能测量，也不是浏览器原生对象总数为0的独立证明。普通Viewer模型门禁另验证真实DOM canvas像素和双Worker入口。

## 明确的接口差异

原Backend catalog本次映射6、9、10、21、24、25、42，共7项，均记API适配而非旧格式等价通过：

| 原编号 | 新实现及保留边界 |
| --- | --- |
| 6、21 | 统一Reverse-Z。旧通用命令中的normal/reverse混用及后续pass改normal接口不保留；没有增加逐draw深度参数检查。实际特征管线在准备期确定greater，附件clear=0。不是执行了旧混用拒绝测试。 |
| 9 | 旧Backend.createBuffer(data)上传责任移到实际ModelCollection。原生Backend只负责创建/注册，模型生产者负责映射、有效范围复制、索引分配补齐和unmap。 |
| 10 | 旧任意beginPass的单附件入口由SceneColorTarget/SceneFrameEffect所有权替代；CPU切换断言和真实HDR合成验证各自承担描述符与像素证据。 |
| 24、25 | 多条准备命令保序直绘，真实索引格式/数量继续保留；不保留旧私有renderBundleCommands/cacheKey入口或其原生bundle缓存计数。 |
| 42 | 没有恢复通用自动补齐writeBuffer helper。原生queue边界拒绝3字节输入，本机实测OperationError；合法4字节输入及源子数组按明确字节偏移写入。模型6→8字节补齐由其映射上传生产者负责。不能称旧自动补齐接口等价通过。 |

RenderBundle缓存、兼容性变化和删除入口的16、18、19、20、23仍保留待审计，不能用本次32帧资源计数声称已证明新旧整体性能等价。任意viewport/scissor/blend/stencil接口和五MRT到单目标的完整旧断言仍待逐项核对。

Backend原93项现为3项等价行为、21项明确API适配、18项首版外后置（不计通过）、51项待核对。原Jasmine测试体及hooks均未执行。

## 测试与不利证据

完整CPU **1696/1696**，四个strict项目通过。Backend文件现23项测试；本次新执行4组原生/Viewer门禁：

```text
npm test
npm run typecheck
npm run build
node tools/runSceneFrameGraphAcceptance.mjs tools/projectConfig.json
node tools/runMinimalModelAcceptance.mjs tools/projectConfig.json
node tools/runHdrCompositionAcceptance.mjs tools/projectConfig.json
node tools/runGBufferAcceptance.mjs tools/projectConfig.json
```

保留原模型像素/摆放/显隐/索引/镜像/恢复、HDR合成、GBuffer数值与资源断言。没有重跑所有浏览器门禁。

新增硬件测试的三次失败全部留存，未计通过：

- `19-45-38-323Z`：探针重复getMappedRange，与产品已取得范围重叠。改为观察产品原返回的ArrayBuffer，读取后仍由真实unmap完成。
- `19-46-54-719Z`：探针通过60Hz基准的主线程通知等待，导致35次提交才收到“至少32帧”信号。改为观察真实endNativeFrame成功后的serial；精确32次期望保留，没有降低门限或修改限帧器。
- `19-49-49-558Z`：新增测试错误地把原生管线与省略默认项的字典作全量比较。按现有PipelineDescriptor的明确默认值补全期望，保留整个depth/stencil字典的精确比较。

最终硬件记录为`artifacts/migration/sceneFrameGraph/browser/2026-10-31T19-50-41-629Z/results.json`。NVIDIA/Lovelace，所有新增数值与原断言通过，非预期WebGPU/页面/console错误0。三份失败源码、实际测试JS、日志和结果均按SHA留存。

## 源码身份、回滚与剩余事项

证据根目录：`artifacts/migration/backendContractAudit/drawExecution/`；完整来源/门禁/回滚见其`checkpoint/provenance.json`。正式三入口457个源码、40个产物共497项与前一textureWork检查点SHA相同；产品297个src文件另与本轮基线及既有归档逐项核对。

新增诊断只在测试Worker中。回滚本切片只涉及测试、工具和记录，可按baseline恢复旧测试和运行器；产品pass-label版本保持原状。旧Cesium工程只读，没有Git初始化、提交、推送、删除或替换旧正式Worker。

完整模块5/14模块、20和100层性能、既有207.1ms非GC长尾、100层网络失败仍未完成。没有采集本轮FPS、p95/p99、GC、整卡GPU或显存；本轮结果不对这些指标作结论。用户所选128×128 Low仍为隔离参考，129层测试继续停止。
