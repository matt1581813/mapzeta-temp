# 影像数组按实际颜色读者驻留

2026-11-01，本项功能通过1703项CPU、四套strict、普通三入口和27组全新原生门禁；完整性能继续验证。前置[材质事务准入](imageryMaterialAdmission.md)有确定性功能证据，但其完整候选仍在235.858秒移动提交前缀后失败；本项不把该失败改写为通过。

## 已确认机制与修改

旧`ImagerySurfaceDraw.stage`无条件创建并固定原色batch；`_prepare`先准备原色，再准备UE/物理光照需要的线性batch。线性模式实际采样后，原色batch仍保留槽位。关闭效果通过同步`restore`直接选择这套备用原色，因而不能只删其retain。

本项保留三处产品改动：

1. `ImagerySurfaceDraw`仅在原色当前选中或存在真实待切换的原色token时准备原色材质。线性独占时，新瓦片不申请原色数组；切换后释放无读者的原色材质。既有压力回收负责重用其空闲槽，不新增逐帧扫描。独立原色/线性源纹理、mip、重投影像素与加载lease不变，不能把两种像素相互别名。
2. `NaturalEnvironment`关闭效果时，先通过既有`SurfaceColorState.prepare('presentation')`完成原色读者，再同步采用并退休旧效果。准备期间仍绘制完整旧场景；不创建直出用的颜色target、后处理executor或空pass。
3. `SurfaceColorState`移除未经准备的内部同步`restore`；场景销毁停止出帧后直接释放所有者，不为了销毁重新准备或采用原色。

原色准备完成后的采用发生在同一Worker的异步任务续段中，没有跨越另一个await，也不插入正在同步编码的帧。公开HDR状态仍由后续实际成功submit确认。模型/地球/影像颜色同时采用，旧效果在此之前持续有效。

没有改帧率、LOD、页尺寸、1GiB预算、颜色公式、源像素质量、Worker消息、提交或GPU等待机制。必要的新判断描述当前/待切换读者及真实取消，不是参数防御；它们只在资源准备、颜色切换/退休处执行。

## 真实测试与已保留失败

- 先加入三项真实组件测试，旧实现31通过/3失败：两张图在线性独占时需要2槽却实际占4槽。
- 当前34项针对性与1703项全量CPU、四套strict通过。
- 用相同最终34项测试，只在隔离构建覆盖冻结旧`ImagerySurfaceDraw`：31通过/3预期失败；当前产品未替换。实际TS/JS及依赖SHA见`artifacts/migration/imageryProfileResidency/baselineVerification/manifest.json`。
- 原六槽事务、派生压力和并发恢复测试保留原断言，显式持有真实待切换原色token，使两种profile都确有读者；不再靠无用备用材料触发压力。第一次遗漏一处显式token的夹具失败保存在`unitCandidateFirst.log`，随后仅补该token。
- 首次UE真实GPU验收通过：20层两块已发布瓦片各为原色读者0、线性读者20；原色准备被扣留时仍有96次新提交、旧UE完整PNG不变；取消/实际native绑定失败不替换旧画面，重试完整恢复原PNG；后处理计划数6→6，最终纹理/缓冲/注册资源均0。
- 第一轮相关回归在`globeLighting`失败：原色虽已准备，但等下一帧才采用，移除地球的回执后残留2纹理/3缓冲/5注册项。保留失败和当时源码，只修产品采用时点，原资源0断言未改。修正后该原生门禁通过，三种投影均完整恢复且最终资源0。

最终相关回归的25组均全新执行通过：影像/预算/数组、LOD/需求、持久缓存/真实GPU等待、严格遮挡/discard、quadtree/fill、地球光照、两HDR、真实时序表面与20层环境、模型地球组合、SurfaceColorProfiles、大气合成、TAA-HDR/owner/facade/原Cesium画质、SceneFrameGraph。另补真实GPU故障和原UE-TAA画质，不放宽原数值/像素/资源断言。

上述25组与补充2组全部通过，未复用历史通过数。源绑定入口为`artifacts/migration/imageryProfileResidency/checkpoint/provenance.json`，其检查实际测试/普通产物SHA、3个产品改动及不变的计算包；8340个归档文件、21836次身份核对。该检查点保持冻结，后续性能证据单独保存。

## 完整20层流程：容量和恢复通过，性能门槛未通过

唯一新候选运行是`artifacts/migration/imageryProfileResidency/performance/runs/2026-10-31T23-33-11-170Z/`。PID57400/session44159均已结束，exit0；不追加或自动重跑。本轮实际主屏2560×1440@240Hz、20层Esri、源最大18级、standard大气/UE HDR/TAA、原种子20261024。初始化70.164秒，移动完整600秒、139355个实际提交记录，加载恢复后正常销毁。

| 指标 | 完全就绪静止60秒 | 原随机移动600秒 |
| --- | --- | --- |
| 实际成功submit FPS | 237.980 | 232.257 |
| p95/p99间隔 | 4.9/5.7ms | 5.2/8.1ms |
| 最大间隔 | 21.5ms | 86.4ms |
| ≥25/50ms次数 | 0/0 | 30/11 |
| 帧CPU wall均值/p95/p99 | 1.875/3.0/3.4ms | 2.111/3.6/4.2ms |
| submit调用wall均值/最大 | 0.019/0.3ms | 0.027/5.5ms |
| 本浏览器所有进程CPU，核当量/全机32线程归一化 | 131.33%/4.10% | 174.73%/5.46% |
| 整卡GPU均值/最大 | 68.39%/72% | 71.56%/94% |
| 整卡显存均值/最大 | 5871/5902MiB | 6964/7747MiB |

初始静态采样来源1398，对照旧轮1400；初始数组驻留2816→1407、原色备用1400→0、物理数组页960→512MiB，raw batch368→0。新轮恢复后2377个被采样来源、2652驻留槽、15页约960MiB，始终没有数组容量准入失败或重复层，原色备用仍0。页按历史需求高水位保留在原1GiB边界内，不把初始512MiB称作全程峰值。

最终textures/buffers/registry/requests均0，应用/WebGPU非预期错误0；网络382次`net::ERR_ABORTED`是被取消的请求，已完整保留，不能说浏览器没有任何requestfailed事件。没有其它网络失败类别。59.36MB trace完整无丢失，结束后重新核对489个产品/计算包输入与冻结检查点全部相符。

静止每帧：Texture/BindGroup/Buffer创建均0，呈现TextureView1、CommandEncoder1、RenderPassEncoder4、ComputePassEncoder1、CommandBuffer1、Scene submit1。它们是实际原生创建统计，不是Dawn注销计数。相同前235秒的原种子前缀，BindGroup均值2.371→1.476/帧、Buffer0.513→0.256/帧、Texture0.249→0.160/帧；同时帧CPU wall1.736→2.014ms、writeBuffer43.0→55.9次/帧反增。实际draw数未归一化，只有一对在线样本，不宣称普遍CPU或GC收益。

### GC与剩余长尾

- Scene V8收集：初始化1.185次/秒（minor56/major27），静止1.683次/秒（80/21），移动1.290次/秒（631/143）。移动阶段并集暂停2518.777ms；这不是具体对象回收量。
- 移动结束Scene堆used31.70MiB、allocated93.01MiB、backing41.43MiB；观测器固定数值存储37.08MiB包含在该backing读数中，不把全部测试存储算作产品增长，也不把边界读数称作峰值。
- 30个≥25ms移动间隔中9个没有同线程GC/清扫重叠；11个≥50ms中3个重叠为0（86.4/73.0/55.2ms）。最大间隔对应帧的渲染函数CPU wall3.1ms、submit调用0ms，不能由这两段直接解释86.4ms。
- 9个无重叠长间隔中8个，之前2–3个记录帧存在GC重叠长间隔。这个稳定后继形态值得针对原生服务/帧外任务追踪，但不能把时序关系当成Dawn注销或Present/ACK因果。
- 本轮GC-only trace缺少同次GPU服务栈、wire对象注销类型/数量和swap/ACK身份，不能区分帧外CPU任务与原生等待；旧项目18ms注销热点不自动成为新MapZeta的已证实原因。

因此本项具体生命周期修正与该600秒容量/恢复流程通过；初始化仍超过25秒参照，移动最大间隔仍超过60ms，综合性能未通过。整卡GPU平均超过60%，不按低GPU条件下235FPS规则给这轮背书。不宣称100层、所有罕见容量/GC/非GC长尾或全部14模块完成。Low128未采用，129层停止。

可复算入口：`performance/config.json`、`summaryConfig.json`、`summarizeRun.mjs`、`summary.json`。离线脚本首次相对导入路径和`stopped`字段类型误读的失败日志均已保留；按真实导出契约改为结束时间戳验证后通过，不是修改产品或放宽引擎断言。

## 原100层场景的当前源码验证

独立的新源码运行`hundredPerformance/runs/2026-10-31T23-55-05-858Z/`已完整结束，PID77440/session46250均终止、exit0。原10服务×10副本、首层alpha1/其余0.08、原相机和种子、LOD8、兼容直出、AAoff、无大气/无光照保持不变，仍是主屏2560×1440@240Hz。它不是100层18级或UE/TAA，也不能直接与20层组合比较图层数量影响。旧5ms重放未使用；此前HTTP连接关闭失败保持原样，不声明网络问题已修复。

| 指标 | 完全就绪静止60秒 | 原随机移动600秒 |
| --- | --- | --- |
| 实际成功submit FPS | 237.495 | 167.694 |
| p95/p99间隔 | 4.8/6.1ms | 11.8/13.6ms |
| 最大间隔 | 26.2ms | 75.4ms |
| ≥25/50ms次数 | 1/0 | 20/5 |
| 帧CPU wall均值/p95/p99 | 1.506/2.3/2.6ms | 2.463/4.2/5.0ms |
| 整卡GPU均值/最大 | 49.45%/52% | 95.51%/100% |
| 整卡显存均值/最大 | 3564/3568MiB | 4618/4828MiB |

初始化16.694秒，移动完整600秒/100618个实际提交记录；加载恢复和最终textures/buffers/registry/requests全0、非预期应用/WebGPU错误0。数组容量失败0，初始509槽/3页，恢复后1532槽/10页；没有重复层。浏览器345次requestfailed全为`net::ERR_ABORTED`，没有其它类别，取消记录均保留。

静止每帧Texture/BindGroup/Buffer创建及writeBuffer均0，呈现view1、CommandEncoder1、RenderPassEncoder1、ComputePassEncoder0、CommandBuffer1、submit1。Scene V8 GC初始化2.541次/秒（minor34/major8），静止1.283次/秒（72/5），移动0.793次/秒（424/52），移动暂停并集922.771ms。移动结束Scene堆used49.77MiB、allocated90.02MiB、backing42.75MiB，仍含37.08MiB固定观测器数值存储，不是产品堆峰值。

28.05MB GC-only trace完整无丢失，489个产品/计算输入再次匹配冻结来源。移动20个≥25ms中7个无GC重叠；75.4/73.4ms两个大间隔重叠0，对应渲染函数CPU wall4.1/3.7ms，原生原因仍未证明。GPU饱和是本轮负载事实，不等于已经确定哪个pass或采样是瓶颈。流程/资源验证通过，移动长尾和整体性能仍未通过。

100层完整指标与trace关联见`hundredPerformance/summary.json`；共用离线汇总脚本在未声明旧对照时不会生成不成立的20/100前缀比较。

## 补充：模式重叠预算的真实边界

长测结束后新增真实组件测试：8槽预算中当前线性5槽能正常绘制；冷原色5槽与旧5槽不能同时装入，实际抛出`ImageryArrayCapacityError`，旧命令/绑定/像素读者保持有效，候选半成品释放。没有扩大预算、释放仍在使用的旧图或近似原色mip。大工作集切换可能受此瞬时重叠约束，不能宣称任何预算下的切换都成功。

测试35/35、完整1704/1704及四套strict通过，生产源码与已跑的27个native/两次长测完全不变。对同一最终35项测试隔离覆盖旧Surface后31通过/4预期失败，实测TS/JS/SHA保存于`baselineVerificationWithOverlap/`；前述31/3是新增这项测试前的冻结记录，未改写。

## 回滚

修改前六个相关文件与SHA保存于`artifacts/migration/imageryProfileResidency/baseline/`和`baselineManifest.json`。回滚前先核对本项最终候选SHA与后续编辑，三个产品文件作为同一生命周期改动一起恢复；先前Collection事务准入继续保留。新证据不删除，新增文件按同盘安全回收规则处理。本轮未执行回滚、Git操作或旧工程正式Worker替换。
