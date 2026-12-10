# Shader资源布局：17项原非法输入的接收边界验收

2026-11-01。本切片只补测试，没有修改产品实现。原catalog 23–39现逐项有当前接收边界的证据，均明确记为API适配；不是旧Manifest同步TypeError原样通过。模块5及完整14模块仍未总验收。

## 实际结果

| 原catalog | 当前结果与接收边界 |
| --- | --- |
| 23 | 缺省buffer.type按WebGPU默认为uniform，具体Packer关联成功 |
| 24、25 | uniform Packer混入storage，或uniform缺少具体Packer，在Schema关联入口拒绝 |
| 26、28、30–33、36–38 | 9项在真实native布局创建时拒绝，保留实际enum/range/兼容性错误 |
| 27 | 数值hasDynamicOffset=1按WebIDL转成true；真实1×1绘制和动态地址读回11/23/47/89 |
| 29 | 小数minimum经native转换可创建，但在真实Schema关联入口拒绝 |
| 34、35 | depth的1d/3d布局可创建；真实PipelineCompiler消费合法depth2d WGSL时拒绝维度不匹配 |
| 39 | 额外sampler字段由native字典捕获忽略，与正常输入复用同一缓存记录 |

合计9项native布局拒绝、3项Schema拒绝、2项实际管线消费拒绝、3项明确的接受差异。不能为仿旧私有JSON合同，给内部typed native字典重复加一层旧Manifest检查。

## 验证与失败留存

- 两项新增CPU测试调用真实DrawBindingCompiler，覆盖旧kind/layout/extra字段以及负数、小数和unsafe minimum；完整1642/1642 CPU通过。
- 最终真实硬件GPU验证通过：NVIDIA/Lovelace，1次真实submit、上述16字节storage读回、31次scope push和31次pop，scope余额0。
- 异常后创建新的真实布局成功；最终buffers/textures/registry均0，非预期page/console/native错误0。
- 首次有界观察仅记为`observed_not_accepted`，没有拿观察结果冒充验收。第一次正式验证后发现运行器少了其他门禁已有的console-error采集，归档后补齐，再执行计划中唯一一次最终验证。
- 首次strict失败来自新测试pushErrorScope包装器的void返回注解与合并声明冲突，保留`typecheck.log`。只把注解改为undefined，四套strict通过；内存构建证明输出JS与已通过native验证的实际bundle逐字节一致，见`typeOnlyCorrection.json`，没有因此追加GPU运行。

证据根目录：`artifacts/migration/shaderContractAudit/invalidLayouts/`。权威结果为`verificationWithConsole/results.json`；checkpoint、原始观察、两次正式验证、源码/实际JS及修正类型前后的来源都已归档。初始241项、最终245项来源记录；重建早期观察bundle时先匹配其原metadata的SHA，没有回退实际源码。

```text
npm test
npm run typecheck
node tools/runShaderResourceBoundaryAcceptance.mjs artifacts/migration/shaderContractAudit/invalidLayouts/verifyWithConsoleConfig.json
```

结果目录使用独占创建；复现需提供新的输出目录，不覆盖已有证据。497项普通源码/产物SHA仍与父检查点一致，原uniform minimum和两处分配修正保留。本切片无产品补丁，无需回滚正式Worker。

## 覆盖与剩余

原100项catalog现27项等价行为、27项明确API适配、46项待验收。原Jasmine测试体仍未执行，不能把54项映射称为54个旧格式测试通过。下一步为catalog40–62的storage格式和63–85的visibility/location/semantic/key边界。

20/100层完整性能、207.1ms非GC尾部和原100层网络失败仍未解决；128×128 Low仍为用户所选隔离参考，129层测试保持停止。
