# Shader 编译诊断数据基础验收

日期：2026-10-28，北京时间。模块 5 的 CPU 诊断数据功能通过，原生 Shader 编译消费者仍待接入。

先迁原 `WebGPUShaderDiagnosticSpec` 8 项及 `WebGPUShaderDiagnosticsSpec` 5 项，再迁 `ShaderDiagnostic.ts`、`CompilationReport.ts`、`mapCompilationMessages.ts`。共 13 项原断言，累计 **236/236** 单元通过，四种 TS 环境及正常三入口构建通过。原用例是 CPU-only，无原硬件页；本项没有用模拟 GPU 宣称真实编译通过。

保留原 V1 诊断字段、core `DeveloperError` 继承关系、独立冻结快照、原型外观键的数据语义、未知位置省略、原始/生成行区分、include 链和确定的报告顺序/计数。未知诊断在 `createShaderDiagnostic` 捕获入口验证，禁止 accessor、循环/非 JSON 数据及原生对象进入长期报告。

报告构造改为接收已准入的 `ShaderDiagnostic` 行，只复制并冻结数组容器及检查成功/失败状态一致性；不再次遍历 Schema 或深拷贝每条已冻结诊断。若后续从协议接收未知报告，必须在协议/报告接收边界先捕获，不能把静态类型当运行时验证。mapper 读取不可信 source-map 行时，不能依据一个 sourceId 就编造源码位置，也不把 native generatedColumn 当作原始 sourceColumn。

命令：`npm test`、`npm run typecheck`、`npm run build`。原始失败、最终日志、来源与目标 SHA 见 [provenance](../../artifacts/migration/shaderDiagnostics/provenance.json)。strict 初次发现 core Error.name 为 readonly；保留失败记录后改为合法的 readonly 字段覆写，没有修改依赖或关闭严格检查。

本功能不进入帧循环，当前正常 Worker 依赖图仍为 33 份产品源码；等待真实编译入口消费。未测 GPU 编译、场景画质、整屏性能/GC/长尾，未改变普通绘制路径。模块 5 与整体迁移保持未完成。
