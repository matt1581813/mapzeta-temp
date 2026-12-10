# Shader storage格式：元数据与实际设备能力分别验收

2026-11-01。原catalog40–62共23项已完成本项验收；产品代码未改。原17项只要求捕获格式、不宣称设备支持，当前6项旧拒绝则明确适配到实际native接收边界。

## 验收内容

- 17种格式均通过真实BindGroupLayoutCache的字段捕获、await前输入分离、冻结及structuredClone断言。这里只double外部native工厂，不据此判断硬件能力。
- 默认真实Backend的device仅开启`core-features-and-limits`；16种基线格式通过真实ShaderCompiler/PipelineCompiler、1×1fragment textureStore、纹理copy及逐字节读回。uint/sint、UNORM/SNORM、FP16/FP32的独立固定小端字节均匹配。
- `bgra8unorm`元数据仍可保存，但当前未请求可选storage特性的device拒绝其storage布局。这符合原“不宣称支持”的断言，不把它改成产品格式白名单或自动启用feature。
- 原不支持输入空字符串、bad、sRGB、depth32float、BC1、r8unorm均在真实native入口拒绝，错误模式分别固定。BC1此次先因未开启BC压缩feature而拒绝，这不单独证明启用该feature后其storage兼容性。
- 16种写入共用一个实际encoder/command buffer/submit；75次scope push/pop平衡，异常后新布局准备成功，最终buffers/textures/registry均0，page/console/native非预期错误0。

17项元数据记为等价行为，6项旧同步Manifest拒绝记为明确API适配。没有新增内部重复检查、GPU feature请求、帧逻辑、RPC或资源缓存。

## 测试与来源

证据根目录：`artifacts/migration/shaderContractAudit/storageFormats/`。

```text
npm test
npm run typecheck
node tools/runShaderStorageFormatAcceptance.mjs artifacts/migration/shaderContractAudit/storageFormats/observeConfig.json
node tools/runShaderStorageFormatAcceptance.mjs artifacts/migration/shaderContractAudit/storageFormats/verifyConfig.json
node tools/runShaderLayoutAcceptance.mjs tools/projectConfig.json
node tools/runShaderCompilerAcceptance.mjs tools/projectConfig.json
```

1659/1659 CPU、四套strict和最终格式验证及两组受影响native门禁通过。观察单独记录为`observed_not_accepted`，未计作验收。首次strict在新测试的联合fixture收窄失败，保留typecheck.log；只修正测试取用完整fixture的类型路径后四套strict通过，产品和期望未变。

权威结果为`verification/results.json`；实际输入/JS/测试/工具通过其testBuildMetadata和sourceStore归档。两组受影响native门禁的完整输入另归档到relatedCompleteSourceManifest，内存重建JS与原实际运行bundle的SHA完全一致，没有为归档追加GPU运行。普通497项源码/产物逐SHA一致，见ordinaryIdentity.json；checkpoint记录验收和映射，无产品回滚动作。

## 当前范围

原100项catalog现44项等价行为、33项明确API适配、23项待验收；旧Jasmine体仍未执行。下一步catalog63–85的visibility、location、semantic、scope、key和getter接收边界。模块5和完整14模块/20与100层性能仍未完成，129层测试停止；用户所选128×128 Low仍为隔离参考。
