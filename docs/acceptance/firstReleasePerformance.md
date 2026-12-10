# 首版五组合性能实测：长尾未通过

**2026-11-01当前源码的新结果：** [profile驻留修正](imageryProfileResidency.md)之后，主屏20层UE/TAA及原100层兼容LOD8分别完成一次600秒移动、恢复与最终资源0，无容量失败。20层70.164秒初始化/移动232.257FPS/最大86.4ms/≥50ms11次；100层16.694秒初始化/移动167.694FPS/GPU均值95.51%/最大75.4ms/≥50ms5次。两配置不同，不直接比较图层数量影响；完整性能仍未通过。这些新结果使用真实submit列，不追改下面旧表格。

**2026-11-01统计口径更正：** 后续[提交时间复核](imageryMaterialAdmission.md)发现通用汇总函数在记录已包含真实submit列时仍读取rAF列。本页既有表格保留为历史初报，未经原始样本同口径重算的间隔不能作为真实submit验收值；原始trace和所有不利样本保留，长尾未通过结论不因此撤销。当前修正工具明确标记时钟，新的基线/候选必须使用相同真实提交列。

本页保留此前 maximumLevel2 功能检查点的历史实测。后续[大气/质量修正](atmosphereOrbitalRipple.md)、[18级LOD修正](lod18Scheduling.md)及[源就绪/数组驻留修正](imageryResidencyPressure.md)已进入当前产品，并完成104组当前功能回归。不能把本页旧源码性能当作当前18级配置结果；约70秒的新加载和本页长尾均未据此算作通过，600秒原种子轨迹仍需实际执行。

2026-10-31。产品源仍为 [功能检查点](../../artifacts/migration/firstReleaseAudit/checkpoint/provenance.json)：Scene23 / Resource9，core `0.1.0-mapzeta.3`；102组当前功能门禁的全部来源/输出已核验。本轮没有产品补丁、旧Worker替换、提交或发布。

完整输入和停止条件见[冻结计划](../../artifacts/migration/performance/formalPlan.md)。实测主屏2560×1440@240Hz，系统DPR1.5、实际全屏canvas2560×1440。20个独立Esri来源、alpha0.5、maximumLevel2、standard大气、受光地球、太阳/Bloom、冻结Clock、SSE2、loadTimeRatio0.5。每组合完全就绪静止60秒、移动加载60秒；静止开始前真实Resource和fill准备归零。全部窗口都有新submit；移动均有新影像请求。

## 实际结果

下表间隔来自**成功的GPUQueue.submit调用入口**，不将rAF参数的间隔代替真实提交间隔。25/50分别表示≥25ms、≥50ms次数；每项均为独立60秒窗口。

| 组合 | 初始化秒 | 静止FPS | 静止max ms | 静止25/50 | 移动FPS | 移动max ms | 移动25/50 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 兼容显示/Off | 5.395 | 239.38 | 40.0 | 1/0 | 239.23 | 74.8 | 2/1 |
| Cesium HDR/Off | 6.159 | 239.07 | 90.8 | 2/1 | 239.60 | 32.5 | 1/0 |
| Cesium HDR/TAA | 5.547 | 238.22 | 83.1 | 4/2 | 239.27 | 16.2 | 0/0 |
| 内部UE SDR/Off | 6.054 | 238.95 | 81.1 | 1/1 | 238.75 | 21.3 | 0/0 |
| 内部UE SDR/TAA | 6.337 | 238.01 | 34.3 | 1/0 | 236.82 | 85.9 | 2/1 |

五个独立场景累计十个60秒窗口，**不是一次连续十分钟随机长测**。按原“静止无≥50ms、移动max<60ms、加载<25秒、约235FPS及以上”参照，五组合均有长尾不达标。测量脚本完成不等于性能通过。

整卡GPU窗口均值约38.8%—49.7%；浏览器实例CPU约占32逻辑处理器的2.0%—3.4%，不是整机全部CPU占用。实际提交p99约4.6—6.6ms。全指标、三个realm的heap/GC、显存、逐帧对象和错误/恢复见[汇总JSON](../../artifacts/migration/performance/formal/summary.json)及各场景的原始samples/trace。

## 当前可证明的热点

- Cesium/Off静止的90.8ms间隔内，完全包含的Scene Worker CppGC清扫根scope累计约**86.777ms线程CPU**。
- 兼容显示移动74.8ms间隔内，相同线程清扫根scope累计约**70.692ms线程CPU**。
- UE/Off静止81.1ms间隔内约79.486ms清扫CPU；Cesium/TAA静止83.1ms间隔内约78.934ms清扫CPU。
- 这些是实际线程CPU，不是只根据墙钟重叠推断。多个`CppGC.SweepInLowPriorityTask`的名义预算5ms，观测单段可达约5—12ms并连续运行。嵌套phase没有叠加为GC次数或CPU总量。

这证明上述目标事件中存在重的原生清扫工作，**尚未证明具体回收类型、每类型成本及可由应用修复的根因**。不能据此将旧工程全部非GC呈现等待重新归因为GC，也不能先改限帧器。

稳定静止阶段五组合均无持续创建Texture、BindGroup或Buffer。Off常规帧为1个canvas纹理借用、1个view、1个command encoder、3个render pass encoder、1个command buffer和1次submit；TAA为4个render pass加1个compute pass，并有真实uniform上传。Canvas借用不是`createTexture()`计数；JS native创建/显式destroy不是Dawn注销账本。一次性encoder/command buffer不能池化重用。

## 观察成本和边界

[校正源码后的六次控制](../../artifacts/migration/performance/observerOverheadSourceRestored/progress.json)中，普通边界观测/普通GC trace/逐帧计量+GC trace采用镜像顺序；同一Scene计数口径下约238—240FPS、GPU约39%—40%。它只约束短测平均开销，**不证明长尾不受探针影响**。正式探针固定数值数组为36,480,312字节，已从生产backing指标中单列；三个realm的used/reserved/embedder/backing不能混加。

先前六次控制使用了意外生成的JS旁产物，已保留并[标记不合格](../../artifacts/migration/performance/observerOverhead/qualification.json)。未删除失败或不利样本。

原试跑“迟到3个Buffer”时资源操作仍有12—21项未结束；那不是充分静止的证据。本次五组合充分静止未出现新的Buffer/Texture/BindGroup，但这不是原3个Buffer逐个来源的追溯证明。

全部正式trace均`dataLossOccurred=false`，全部起止标记存在，Scene/Resource/main按精确线程分别统计。所有场景正常恢复，退出textures/buffers/registry/requests均0、无非预期WebGPU错误。

## 下一步及未完成项

1. 对已定位CppGC清扫采集原生CPU栈、CSwitch/ReadyThread；按具体类型/调用链选择最小修改，当前不提交猜测性产品补丁。
2. 补充普通Worker的较长尾部观察，避免将固定缓冲或GC trace的影响误称为产品本身。
3. 原种子随机计划已冻结并有独立数值测试；十分钟真实长测及新长测Worker的硬件校准仍未执行，不能记作通过。其执行应排在当前失败机制确认之后。
4. 五组合候选复测、完整14模块逐条审计、最终交付/回滚检查仍未完成。129层保持停止，移动设备60FPS未实机验证。

管理员原生采集配置在`artifacts/migration/performance/nativeSweep/capture01/`，自有WPR实例、最多210秒、32MiB缓冲，保留CPU采样/CSwitch/ReadyThread栈；不停止其他会话的记录，不修改渲染驱动和画质。该诊断的帧率不作为正式验收数据。

## 原生栈和普通 Worker 对照的后续进展

见[具体原生热点与对照边界](nativeSweep.md)。已完成并停止管理员采集，ETW丢失事件/缓冲为0。匹配实际Chrome156映像的原生栈在清扫中多次进入`GPUTexture`析构、`WebGPUMailboxTexture`释放和`DawnControlClientHolder::UntrackMailboxTexture`；对应Chromium版本的注销实现确实逐项查找并移除列表元素。样本命中次数不是释放对象数，当前也没有列表长度，不能推导准确总成本或认定全部停顿同因。

另一次未修改正式dist Worker的60秒静止+60秒移动对照，无逐帧GPU/rAF包装和固定数值数组：Scene计数FPS239.55/239.28，GPU均值38.65%/39.36%，原生Worker `FireAnimationFrame`最大间隔18.592/18.192ms，两段≥25ms及≥50ms次数均0。这是帧回调间隔，不是上述成功submit入口间隔；该控制使用公开就绪+2秒等待，也没有声称私有Resource/fill全部归零。一次未复现不能宣布修复，更不能证明长尾仅由探针导致。

当前只修改诊断工具。与功能检查点逐字节复核的553个产品/core文件无变化，普通构建494项来源/输出身份一致。下一步需继续区分探针、GC触发/批次和原生呈现纹理生命周期的影响；尚无已验证的应用侧产品补丁。

后续[GPU工厂包装消融](gpuFactoryAblation.md)已完成固定三轮，但V的名义静止段相机实际移动、移动段新影像请求0，对照条件失效，不能宣称关闭包装修复清扫。另已在同相机、主屏分辨率确认[大气规则波纹](atmosphereOrbitalRipple.md)；这是原小尺寸功能门禁没有覆盖的画质缺口。当前先定位该缺陷，完整功能/画质与性能均不可宣布最终验收通过。
