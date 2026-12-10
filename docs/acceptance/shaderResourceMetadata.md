# 六类Shader资源元数据与uniform/storage引用分离

2026-11-01。模块5的catalog索引1..6、9完成本项验收；没有发现需要修改的产品缺口。保留现有实现，不增加另一套Manifest、逐帧校验或GPU资源管理。普通三入口497项运行输入/产物SHA与前一uniformMinimum产品检查点一致。

## 原输入与当前承接者

原件：`artifacts/migration/shaderContractAudit/reference/WebGPUShaderInterfaceManifestSpec.js:232` 与 `:278`。原测试体未运行；以下是当前实现的适配断言，细节见 `assertionMapping.json`。

| 类别 | 原生布局字段 | 实际验证 |
| --- | --- | --- |
| uniform buffer | uniform / 非动态 / 80字节 | 同步捕获、冻结、clone；真实GPU创建；另验证具体Packer/摘要与完整80字节上传 |
| 只读storage buffer | read-only-storage / 非动态 / 16字节 | 同步捕获、冻结、clone、真实GPU创建 |
| 可写storage buffer | storage / 动态 / 16字节 | 同步捕获、冻结、clone、真实GPU创建 |
| sampled texture | float / 2d / 非多采样 | 同步捕获、冻结、clone、真实GPU创建 |
| storage texture | write-only / rgba8unorm / 2d | 同步捕获、冻结、clone、真实GPU创建 |
| sampler | filtering | 同步捕获、冻结、clone、真实GPU创建 |

共享的原输入fixture位于 `tests/fixtures/shaderContract/resourceLayouts.ts`，只供CPU和native测试。实际捕获调用生产BindGroupLayoutCache；CPU只替身opaque native factory。每个用例在digest等待前修改原binding/visibility及嵌套字段，已准备metadata仍保持原值；没有冻结调用方原对象来掩盖别名问题。输出metadata可structuredClone，实际GPU句柄仍由Backend保留。

真实ShaderLayout Worker另将六种输入交给Backend检查过的原生工厂。运行器用独立字面量核对全部字段、绑定、冻结结果；原三帧compute读回、旧无效layout/pipeline、失败缓存、设备失效与最终资源检查完整保留。没有用替身证明GPU合法性。

## uniform/storage引用的API变化

旧Manifest将uniformLayoutReference放在layout内部，缺少它必须拒绝。当前native descriptor只存GPU字段，CPU引用在DrawBindingCompiler的语义绑定入口关联：

- 允许从**具体的本地UniformPacker**生成引用，也接受与它完整匹配的显式摘要。
- 两条路径实际准备两个独立80字节slot，动态地址0/256，共享适当的native group，页事务上传的两个完整块分别与真实Packer输出相同。
- 只给摘要、没有具体Packer仍会在准备入口拒绝，native绑定工厂调用0次；没有以默认布局伪装完整Schema。
- storage语义拒绝uniform摘要或Packer；拒绝时不读取嵌套blockSize getter，调用0次、native绑定创建0次。

因此索引1和9明确标记API adaptation，不宣称旧“缺摘要必拒绝”的原格式语义逐字保留；其余五种资源的已测元数据行为等价。uniform摘要的字段/version/hash/别名检查仍由已有真实参考入口负责，不增加帧内重复验证。

## 实际验证和身份

证据根：`artifacts/migration/shaderContractAudit/resourceMetadata/`。

- 75/75相关CPU通过；完整1640/1640 CPU、四套strict通过。
- ShaderLayout和DrawBinding两组native门禁新执行通过，真实适配器、预期native错误scope及读回检查保持，unexpected错误0。
- 497项普通构建输入/产物SHA与原产品检查点一致，没有把测试fixture引入正式Worker。当前产品源码未改。
- 本轮实际native JS、全部构建输入、测试/fixture/运行器、结果和日志共471项来源记录保存到sourceManifest/sourceStore；不只引用可变.tmp文件。前一30项映射原件与SHA保存于本轮baseline目录。
- 原100项目前27项等价、10项明确接口调整取得新实现证据，**63项仍待逐项验收**；不是37个旧Jasmine bodies通过，更不是module5/整项目通过。

运行过的主要命令：

```text
npm test
npm run typecheck
node tools/runShaderLayoutAcceptance.mjs tools/projectConfig.json
node tools/runDrawBindingAcceptance.mjs tools/projectConfig.json
```

本轮不改产品，测试差异原件在baseline目录；无需回滚正式Worker。旧Cesium工程只读，未初始化Git/提交/推送/执行代理清理。

下一项从catalog23..39的非法/矛盾布局开始核对真实接收边界，再检查格式、位置、可见性及semantic。先保留原断言，不把Native API存在或任一错误观察自动当通过。完整14模块、20/100性能、原207.1ms非GC等待和100层600秒网络失败继续未完成，129层保持停止，128×128 Low参考未采用为默认。
