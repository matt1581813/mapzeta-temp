# Shader接口原断言迁移审计：uniform下限与三类descriptor

2026-11-01。模块5仍为partial；已完成uniform显式下限修正、三类descriptor的14项适配、[六类资源/引用分离验收](shaderResourceMetadata.md)、[17项非法资源布局边界验收](shaderResourceBoundaries.md)、[23项storage格式验收](shaderStorageFormats.md)和[剩余23项接口边界验收](shaderInterfaceBoundaries.md)。最新1671/1671 CPU、四套strict通过，普通三入口457输入保持当前构建身份。没有新性能长测、帧循环参数检查或129层测试。

## 已修正：uniform显式下限未覆盖完整Schema

原规格：`WebGPUShaderInterfaceManifestSpec.js:263`，完整80字节Packer，minBindingSize=0保留延迟验证，80/96可作为声明元数据，79必须拒绝。

MapZeta的DrawBindingCompiler.create负责关联已认证native布局与具体UniformPacker。原实现仅拒绝minimum>blockSize，因此明确79-byte minimum会通过80-byte Packer关联。真实回归测试先运行出 `Missing expected rejection`（48项中47通过/1失败），保存于 `artifacts/migration/shaderContractAudit/uniformMinimum/redTests.log`。

产品只修改 `src/render/gpu/shaders/DrawBindingCompiler.ts` 的已有准备入口判断：非零minimum必须等于当前固定slot所绑定的完整Packer blockSize。零继续延迟验证；80能真实准备、打包并通过页事务上传80字节，两个native布局key不同。没有向每帧/每draw路径添加判断。

96-byte元数据仍能通过BindGroupLayoutCache捕获；当前80-byte固定slot没有旧source.staticSize扩展，仍在关联入口拒绝96，不撤掉原有大于blockSize的保护，也不声称新增了扩大绑定跨度。这是声明元数据与当前消费者能力的区别。补回原UniformReference中5项直接数值输入（alignment最大安全整数溢出/小数、blockSize零/负数/最大安全整数溢出），原getter测试同时覆盖blockSize和原schemaHash字段。

修正后48/48相关CPU通过，完整1625CPU/strict4/三入口、7组原生门禁通过：ShaderLayout、DrawBinding、UniformPacking、ImagerySurfaceDraw、TemporalSurface、OrdinaryCesiumHdr、OrdinaryUnrealHdr。原样来源、日志、checkpoint和回滚原件见 `uniformMinimum/`。这是原准入合同的修复，没有将它解释成已发生GPU越界或已修复GC。

## 已适配：三类descriptor的14项原断言

| 原接口 | 数量 | 当前真实承接者 | 关键验证 |
| --- | ---: | --- | --- |
| BindGroupLayoutDescriptor | 4 | BindGroupLayoutCache / Backend native factory | 三资源所有字段、绑定1/2/3排序、完整key、deep freeze、显式空descriptor；真正无效描述符的原生scope失败/negative cache |
| PipelineLayoutDescriptor | 3 | PipelineLayoutCache / owned BGL records | 四个真实句柄顺序、label/freeze、顺序影响key、缺组及伪造key/owner拒绝 |
| ShaderModuleDescriptor | 7 | ShaderSource / ShaderCompiler / owned module cache | CPU元数据freeze/clone、native readable label、真实owner7/8代际key、选中entry set排序、ABI/hash/stage覆盖拒绝、缺失entry、getter/循环/重复entry |

本轮在真实WebGPU ShaderLayout worker上增加三资源/默认texture/排序/空组断言，没有使用替身证明GPU合法性；原三次compute读回、无效BGL/超限pipeline、negative cache、失效与退休原断言全部保留。ShaderCompiler原生门禁另验证真实compute输出、错误行映射、原生失败缓存、limit/feature阻断，未删除原断言。

### 明确的接口变化

- 旧私有格式将texture:{}视作缺少显式字段；当前内部typed native描述符按WebGPU默认值展开。实际Native创建成功并与显式默认值复用同一record；无效GPU描述符仍失败并不发布。
- Pipeline只接受当前Backend生成的四个布局记录。伪造SHA在owner/factory边界被拒绝，不能把格式正确的caller摘要当作真实原生布局。
- ModuleKey使用真实source与设备代际生成的SHA。可读标识source.id是实际native label及diagnostic来源，未复刻旧key前缀。CPU Source/report可clone，opaque ready GPU handle保留在原Worker；clone Source丢失receiver的factory proof。
- module stage由Source固定，caller不能将vertex改成compute；独立合法compute Source可执行，这是已供大气使用的实际扩展，不能把旧V1 Artifact“所有compute不可用”照搬为当前能力限制。
- caller不能覆盖ABI/hash/device/stage/compilationOptions。新Source key由真实源码计算，不接受旧Artifact手工摘要；循环/getter测试在当前实际接收元数据字段执行，不创建测试专用的Manifest生产实现。

这些变化逐项记录为API adaptation，未称作旧私有格式原样通过。

## 100项的实际覆盖状态

`artifacts/migration/shaderContractAudit/assertionMapping.json` 绑定原catalog SHA、原文件/行号/用例名、实际新测试名、结果和差异理由。当前：

- 50项等价行为已有实际新实现断言。
- 50项明确API调整已有实际验证，包含旧私有attribute元数据/整体语义key接口不再提供、native字典及getter策略的明确变化。
- **本catalog未映射项0**。这不是整个模块5的原要求已经全部验收；继续其余完整原核心断言和14模块审计。

原100个Jasmine test bodies并未执行；catalog保持原“仅登记”状态，不将100项映射称为100个旧格式测试通过。资源声明、引用分离、非法资源、storage格式及location/visibility等分别验收；API差异没有藏成等价行为，详见最后一批独立记录。其余原要求发现实际缺口时继续先红后绿。

## 最终验证与身份

- 最新23项接口边界1671CPU/strict4/最终15项native及两组相关原生门禁通过；真实RGBA51/255/64/255、scope27/27、资源0。新夹具半码量化失败及getter返回类型错误保留；普通497项身份不变，完整来源和类型修正JS等价证据已归档。

- 最新storage格式1659CPU/strict4/最终格式及两组相关native通过；16种实际写入固定字节匹配、scope75/75、资源0。17种元数据不宣称支持；BGRA及六种拒绝的实际边界明确记录。普通497项身份不变，完整实际来源/JS已归档。

- 最新17项非法布局切片1642/1642 CPU、strict4及最终硬件native验证通过；实际1次submit/16字节读回、scope31/31平衡、资源0。保留首次类型失败、观察不算通过及console观察补齐记录，见invalidLayouts检查点和独立验收文档。

- 最新六类资源切片75/75相关CPU、1640/1640全CPU、strict4及ShaderLayout/DrawBinding两组native通过；产品和497项普通构建输入/产物身份不变。原件/本轮471项来源快照见resourceMetadata检查点。

- 本轮描述符补充后90/90相关CPU、1631/1631全CPU、四套strict通过。
- ShaderLayout/ShaderCompiler两组原生门禁新执行通过，原生预期失败均有scope处理，unexpected错误0；先前uniform修正7组仍有各自记录，未冒充104组全局重跑。
- 最终497项普通构建输入/产物SHA与uniformMinimum检查点一致；描述符适配阶段没有再改产品代码。两次真实GPU运行的实际JS、所有构建输入、测试源、结果和工具已保存465项来源记录，见 `descriptorAdaptations/sourceManifest.json`，不只保留可变的.tmp路径。
- 旧Cesium工程只读；无Git初始化/提交/推送/删除。此前两处分配优化仍在，旧采样结果继续绑定其原source/maps，不借用到本次未做的性能验收。

核心命令：

```text
npm test
npm run typecheck
npm run build
node tools/runShaderLayoutAcceptance.mjs tools/projectConfig.json
node tools/runShaderCompilerAcceptance.mjs tools/projectConfig.json
node tools/runDrawBindingAcceptance.mjs tools/projectConfig.json
node tools/runUniformPackingAcceptance.mjs tools/projectConfig.json
node tools/runImagerySurfaceDrawAcceptance.mjs tools/projectConfig.json
node tools/runTemporalSurfaceAcceptance.mjs tools/projectConfig.json
node tools/runOrdinaryCesiumHdrAcceptance.mjs tools/projectConfig.json
node tools/runOrdinaryUnrealHdrAcceptance.mjs tools/projectConfig.json
```

## 回滚与未完成

`uniformMinimum/checkpoint.json` 和 `descriptorAdaptations/checkpoint.json` 分别记录两个交付切片。回滚本次产品修正仅恢复 `uniformMinimum/baseline/src/render/gpu/shaders/DrawBindingCompiler.ts`，该原件已包含上一轮索引遍历优化；先核对当前仍等于检查点SHA，有后续修改则选择性撤回minimum判断。按原构建流程重新生成三入口，不手补生成Worker。

本100项catalog已逐项映射，但模块5其余原核心断言、14模块完整审计、20/100层完整性能、原207.1ms非GC等待和100层600秒网络失败均未完成；128×128 Low参考未设为默认，129层测试保持停止。
