# 影像材质事务的有界准入

2026-11-01。功能修正通过 1700 CPU、四套 strict、普通三入口和 19 组受影响原生门禁。随后一次新候选长测仍失败：修正了临时事务预占环，但未解决原色与线性数组同时常驻的总量压力，不能记作完整性能通过。

## 原失败与证据

基线为 `firstReleaseAudit/currentRequirements-20261101/checkpoint/`，109 组功能门禁已通过。其后 20 层主屏实测仍失败：

- 主屏 2560×1440@240Hz；UE HDR/TAA、standard 大气、真实 Esri 20 层、LOD 上限18、原随机种子。
- 初始化69.284秒；完全就绪静止60秒218.807 FPS、最大37.7ms、≥25/50ms为1/0，整卡GPU均值72.78%。
- 移动成功提交前缀约179.472秒、225.322 FPS、最大75.0ms、≥25/50ms为17/4，随后抛出 `ImageryArrayCapacityError`。不是完整十分钟通过。
- 首发3072槽全部占满，实际采样1179，备用原色独占796，准备中原色1063；非活动缓存独占仅1。角色之间有共享，不能直接把所有角色计数相加当作独占总数。
- `ImagerySurfaceDraw.stage → ImageryLayerCollection._publish → PublicationQueue` 为实际故障链。此处是应用数组预算失败，没有证据表明是设备显存不足或网络错误。

完整旧失败保存在 `artifacts/migration/performance/currentRequirementsTwentyLayer/runs/2026-10-31T21-55-27-414Z/`，包括26.9MB无丢失GC trace、失败样本、首发逐页/读者角色和源码。正确提交口径汇总为 `artifacts/migration/imageryMaterialAdmission/failedRunSummaryCorrected.json`；早期 `failedRunSummary.json` 使用了rAF列，保留但不作为提交间隔证据。失败轮次终止，未自动重跑。

## 确定性复现

新增测试使用真实 Collection、ResourceClient、TextureLoader、数组池和 SurfaceDraw，只替换外部原生GPU/图像端口。

两块瓦片各有一对已发布 raw/linear 来源，共4槽；预算6槽。两笔新替换若先各占1个raw槽，就会用尽剩余2槽，第一笔无法申请自己的linear槽、无法发布和释放旧读者。测试实际复现同名容量错误并把图层标为失败，29通过/1失败，日志 `unitDispatched.log`。

候选下第一笔原生验证被扣留时只占5槽，第二块保持dirty和旧画面；第一笔完成并退休旧读者后，第二笔复用已有压力回收正常完成。另验证取消第一块后仍须等真实原生验证结算，不能提前放行新事务。原真正超容量/一次恢复上限/原生失败传播测试全部保留。

最初夹具错误包括读取错误的配置返回字段和遗漏真实dispatch；后者留下两次等待超时，日志均保留，不计产品根因。修正夹具后先得到上述真实容量红灯，再修改产品。

随后用完全相同的最终31项测试，在隔离构建中只覆盖为冻结的旧Collection源码：29通过/2预期失败；当前候选31通过/0失败。对照的每个实际输入和测试JS按SHA归档于 `baselineVerification/manifest.json`，没有替换当前产品。早期红灯日志不冒充已独立归档的最终测试JS。

## 最小产品改动

仅 `src/render/features/imagery/ImageryLayerCollection.ts`：

1. 在已有dirty材质准备入口增加一个真实事务准入标志。
2. 标志在 `_publish` 进入时占用，覆盖stage、异步raw/linear准备、发布或取消清理；真实结算后释放。
3. 其他瓦片保留原dirty状态和旧绘制，下一次正常选择继续准备；不创建等待快照、额外Promise链或新队列。

这是针对已复现的资源预占环的业务准入，不是参数防御。稳定帧不进入dirty更新；额外检查是dirty入口的一次布尔读取，无遍历、克隆、序列化或跨线程消息。原8项准备额度、加载比例、GPU字节预算、页尺寸、LOD、画质、颜色、原色备份与恢复语义、Worker rAF和提交链均保留。

单集合只有一笔未结算材质事务会改变准备并发，因此必须实测吞吐，不能只凭小预算通过宣布整体性能修复。

## 独立的离线统计修正

复核 trace 时发现 `tools/performance/summarizePerformance.mjs` 错把数值记录的第0列rAF时间用于“实际提交”汇总，忽略已有 `submitTimestampColumn`。独立固定时序红测实际出现44ms而正确为93ms；修正后使用声明的成功submit列，保留旧格式rAF回退并在结果标明时钟。

此修改只处理已经停止的样本，不进入Scene/Worker帧代码，不改变采集或渲染。原始旧文件不修改；按同一修正算法重算后，初始化、静止、失败移动前缀的≥25/50次数和最大值均与独立trace分析完全一致。

GC-only trace的同线程V8收集频率：初始化1.692次/秒、静止2.833次/秒、失败移动前缀1.794次/秒。75.0ms提交间隔与同线程GC/清扫重叠67.342ms，另62.0ms间隔重叠为0；重叠不等于独立因果证明，也不标为全部长尾同因。没有从这些数值推断具体回收对象类型或Dawn注销次数。对失败前缀的映射/时钟校验见 `failureAnalysis/inputManifest.json` 和 `native-analysis.json`。

## 验证与当前范围

```powershell
node tools/runUnitTests.mjs artifacts/migration/imageryMaterialAdmission/unitConfig.json
npm test
npm run typecheck
npm run build
node tools/runMigrationRegression.mjs artifacts/migration/imageryMaterialAdmission/regressionPlan.json
```

- 针对性31/31；独立统计9/9（含2项新时钟断言）；完整1700/1700，fail/cancel/skip均0。
- core与四环境strict通过；普通3入口457源码输入。
- 19组全部新执行：影像图层/准备预算/数组池、LOD与提前需求、持久缓存与真实GPU等待、严格遮挡/discard、quadtree与fill生命周期、地球光照、两HDR、真实时序表面/20层环境组合、模型地球组合及真实GPU故障。
- 原先接受的接口、数值、画质和资源门限没有放宽。没有新增公开配置或协议版本；Scene23/Resource9、core0.1.0-mapzeta.3不变。

完整来源、19组实际结果和单文件产品diff以本阶段 `checkpoint/provenance.json` 为入口。109组前一源码不能当作候选本轮全部重跑；本轮是19组相关新执行。

## 后续候选失败，原轮次已经终止

`artifacts/migration/imageryMaterialAdmission/performanceCandidate/runs/2026-10-31T22-40-24-788Z/` 使用本项检查点与同一20层/原种子/UE HDR-TAA/主屏流程。正确submit口径见其上级 `failedSummary.json`：

- 初始化69.080秒；静止60秒237.352 FPS，p95/p99为4.9/6.5ms，最大26.7ms，≥25/50ms为1/0，整卡GPU均值70.07%。
- 移动成功提交前缀235.858秒，231.801 FPS，p95/p99为5.2/8.2ms，最大68.8ms，≥25/50ms为15/3；不是600秒完成。主机观察到错误的约243秒不等同于已记录的提交跨度。
- 错误发生于线性材质准入；失败事务清理后的3072驻留槽中，实际采样1509、仅原色备用1509、无读者54，非活动缓存独占0。准备中原色0是清理后的值，不能倒推失败时没有本事务的准备读者。
- trace完整且无丢失；三个≥50ms移动间隔均与同线程GC/清扫重叠，但这不证明所有长尾同因，也没有得到Dawn注销类型计数。
- 没有正常恢复与最终资源0验收；已保留失败，不自动重跑。

下一步按实际profile读者准备数组，不再无条件持有原色备用材质；保留独立源像素/mip与关闭HDR后的完整恢复。见[profile驻留工作](imageryProfileResidency.md)。仍不宣称加载<25秒、235 FPS、所有GC/非GC长尾或100层通过。用户选中的Low128没有采用，129层保持停止。
