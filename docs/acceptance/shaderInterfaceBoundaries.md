# Shader接口：剩余23项接收边界及明确API差异

2026-11-01。catalog63–85完成本切片验收，产品代码未改。现有100项全部逐项映射：50项等价行为、50项明确API适配；**原Jasmine测试体没有执行，不称100个旧格式测试通过，也不代表模块5或首版总验收。**

## 实际验证

| 原catalog | 真实承接与证据 |
| --- | --- |
| 63、64 | 原生布局拒绝vertex可写storage buffer和write-only storage texture，分别核对具体错误 |
| 65 | 真实vertex只读storage＋多重采样depth/color纹理；清除、采样、1次submit与RGBA读回51/255/64/255 |
| 66、68 | 真实缓存捕获四种buffer key和五种storage texture key；只double外部native工厂，不宣称格式设备支持 |
| 67、83 | 实际未知语义/Source入口拒绝getter且不执行；另明确验证typed native布局准备会按普通JS读取getter一次 |
| 69、70 | 固定四有序组、数字binding排序和捕获分离；native布局重排复用，WGSL源码重排则保持内容身份不同 |
| 71–77 | 真实WGSL模块拒绝attribute/varying/output重叠location以及null、负数、小数、2^32，逐项核对native诊断 |
| 78、79 | 真实DrawBindingCompiler拒绝重复binding和semantic；native重复binding另独立拒绝 |
| 80、81 | 四个组位置不可遗漏，旧scope覆盖字段不接受，实际顺序/冻结保留 |
| 82 | 零visibility布局可创建，但真实使用vertex资源的PipelineCompiler拒绝；2^32 binding在native数字接收入口拒绝 |
| 84 | 数字binding排序及冻结的visibility位掩码；不伪称实现了旧stage字符串数组API |
| 85 | 原聚合错误分别落在实际Source、DrawBinding和native入口；含schema/language/attributes旧字段、kind/visibility旧字段、缺组/重组和WGSL字段重名 |

正式native验证15项：14项明确拒绝、1项真实绘制读回；27次scope push/pop平衡，异常后新布局可准备，最终buffers/textures/registry均0，非预期page/console/native错误0。补充测试中多重采样纹理不等于新增普通Scene的公开MSAA模式。

## 不相同的接口，不能隐藏

当前属性、varying和输出直接写在WGSL中；没有第二份返回排序attribute元数据的私有Manifest。旧字段会在Source入口被拒绝，而不是返回一个假Manifest。原整体Manifest的“声明重排仍同key”未原样复制：native布局条目会排序，改变WGSL源码文本则改变Source内容key。

未知语义/配置数据的无getter执行承诺保留在实际接收入口；内部typed native描述符不承诺旧Manifest的全字段无getter策略，测试明确验证了这点。visibility现在是native位掩码，scope是四个组的位置。以上均逐项记API适配，不能拿局部native拒绝代替这些接口差异的说明。

## 测试、失败与来源

证据根目录为`artifacts/migration/shaderContractAudit/interfaceBoundaries/`。

```text
npm test
npm run typecheck
node tools/runShaderInterfaceBoundaryAcceptance.mjs artifacts/migration/shaderContractAudit/interfaceBoundaries/observeConfig.json
node tools/runShaderInterfaceBoundaryAcceptance.mjs artifacts/migration/shaderContractAudit/interfaceBoundaries/verifyConfig.json
node tools/runDrawBindingAcceptance.mjs tools/projectConfig.json
node tools/runPipelineAcceptance.mjs tools/projectConfig.json
```

- 最终1671/1671 CPU、strict4、正式15项native及两组相关DrawBinding/Pipeline原生门禁通过。
- 第一次观察在新增正例夹具失败：0.5 UNORM clear预期128、实际127。完整结果、源码和JS保留，状态仍failed；没有记为观察或验收通过。该补充检查改用1.0确定端点，独立固定预期255，不改产品、原核心期望或容差；未重复观察，只执行一次正式验证。
- 新CPU getter测试只需显式GPUBufferBindingType返回类型；缺注解的strict失败保留于typecheckCompleted.log，修正后strict4通过。typeOnlyCorrection.json证明内存构建JS与实际1671通过的CPU bundle完全一致，无额外GPU/CPU运行。
- 实际native验证的完整来源在verification/testBuildMetadata.json/sourceStore；后补CPU getter及其实际JS和两组相关native完整源码另存sourceManifest，474条记录。相关bundle内存重建与实际运行SHA完全相同。
- 普通497项源码/产物逐SHA不变，没有新增帧检查、native feature请求、pass、RPC或产品资源策略。无产品补丁，不需要回滚Worker。

## 未完成

这关闭的是原100项接口catalog的逐项证据映射。模块5全部原核心断言、其他模块最终要求及20/100层完整性能仍须按migrationPlan继续审计。原207.1ms非GC长尾、100层网络失败保持未解决；用户选的128×128 Low仍是隔离参考，129层测试停止。
