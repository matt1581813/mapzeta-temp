# Pass词汇与帧图准备验收

2026-10-29。状态：CPU准备组件已验收，尚未接管普通Scene的Pass执行；完整首版迁移继续。

## 具体功能

- `src/render/pipeline/scenePassDefinitions.ts`：保留原31个语义ID、label、kind、reads/writes、日月透射physicalGroup和两个粗后处理构造合同。`referenceStatus`是旧正式版覆盖；`status`是MapZeta当前覆盖。未迁的大气、HDR、TAA等保持planned。没有encode占位方法、GPU分配或调度器。
- `src/render/pipeline/frameGraph/FrameGraphTypes.ts`：逻辑资源/访问/附件/Pass/依赖/生存区间的严格类型。具体GPU对象由真实拥有者持有，逻辑元数据不搬运这些对象；该组件不从外部协议接收未验证数据，也未公开成主线程API。
- `FrameGraph.ts`：创建时捕获/冻结声明及附件派生访问。只有真实结构修改才失效旧计划；不变时返回同一编译身份。
- `FrameGraphPlan.ts`：原声明顺序下建立RAW/WAR/WAW危险和显式依赖，以原稳定拓扑顺序计算每份资源的first/last use及按Pass去重usageCount。附件load是读，store/resolve是写；深度/模板的只读状态独立。未知资源、先读未写的transient、非纹理附件、外图依赖、环和歧义在准备边界报告。

这些一致性检查属于图准备算法，不在帧循环重新做参数校验。新计划不编码、不提交、不创建提交token队列；FrameTransaction仍是正式Scene唯一事务拥有者。原FrameGraph的NPVG、回放快照和旧执行后端没有迁入。

## 原断言与适配

来源见 `artifacts/migration/frameGraphPlan/reference/manifest.json`，正式sourceStore五份源和两份完整原spec均冻结；独立执行无依赖的原Pass定义得到`originalVocabulary.json`，不是从新实现生成期望。

1. 原ExecutionPlan五组全部通过：资源依赖/生存区间、显式依赖的稳定顺序、颜色附件load/store/resolve、未注册/先读后写、环/歧义。类型化接口将原graphDescriptor嵌套拍平，保留原期望值和对象身份。
2. 补充7组：全部读写危险、深度/模板独立只读、index/object/foreign依赖、结构不变240次仍同计划、捕获/冻结且无执行器、未使用资源/重复ID、非纹理附件/自依赖。
3. 原PassDefinitions首组唯一/冻结/无encode断言移植。原temporal partial保存在referenceStatus；当前status改为planned，因为MapZeta尚无TAA生产实现。这是如实记录迁移状态，不是放宽可执行能力。
4. 另有31组逐项独立原词汇对照、1组当前可用性、1组原粗postprocess合同，共34项词汇测试。
5. 原PassDefinitions中“真实HDR/display连续32帧保留计划”和“display域入口验证”两组依赖真实后处理所有者，**尚未执行**。本组件也不冒充完整原FrameGraphSpec及硬件执行门禁。

## 实际验证和身份

| 项目 | 结果 |
| --- | --- |
| 测试先行 | 缺实现时构建确实因两个新产品模块不存在而失败，日志保留 |
| Node全套 | **1322/1322**，零fail/cancelled/skipped；本项新增46项 |
| strict | main/render/resource/tests四环境通过 |
| 普通构建 | 三入口、143输入，Scene v14/Resource v9；本组件尚未进入普通入口依赖图 |
| 普通产物对照 | 与imageryDiscard检查点的全部source/output路径及SHA完全相同 |
| 既有浏览器 | 50组全部复核每份现存ordinary/functional源码与输出身份；本CPU切片未重跑GPU，不把旧运行称作本轮执行 |

命令：`npm test`、`npm run typecheck`、`npm run build`、`node artifacts/migration/frameGraphPlan/captureCheckpoint.mjs artifacts/migration/frameGraphPlan/captureConfig.json`。

日志是本阶段`unit-before-implementation.log`、`unit-final.log`、`typecheck-final.log`和`build.log`。最终检查点包含sourceSnapshot、workspaceDelta、buildMetadata、50组browserEvidence、provenance及未执行rollback，入口为`artifacts/migration/frameGraphPlan/currentState.json`。

重新构建后，首次证据核验因`artifacts/framework/buildMetadata.json`的builtAt时间戳变化而拒绝一份旧functional输入身份，失败日志保留。逐字段核对确认：除builtAt外，整个metadata内容及每份实际source/output字节都完全相同。新的带时间戳构建记录独立保存为本阶段`rebuildMetadata.json`，等价核对保存为`metadataEquivalence.json`；全局继续保留前一已接受的canonical产物身份。未改任何浏览器历史结果、metadata断言或产品源码/输出，50组仍按实际全部SHA核验，而非忽略不匹配项。

## 后续与限制

接入真实Scene附件和实际Pass编码时，必须运行对应的普通Worker/GPU门禁；不能用这次CPU/不变产物验证代替。继续大气/天体、后处理/双HDR、TAA及其组合，并补完整模块和实际主屏分辨率20层初始化/完全就绪静止/移动加载性能。129层继续停止；本项没有FPS、CPU/GPU、GC或长尾新结论。没有提交、初始化Git、替换旧正式Worker或执行回滚。
