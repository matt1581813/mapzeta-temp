# 可取消 Viewer 初始化验收

2026-11-01。本项功能通过，完整14模块和最终性能仍未完成。

## 公开接口与执行边界

```ts
const startup = new AbortController();
const creating = Viewer.create("map", { signal: startup.signal });
startup.abort();
await creating; // 拒绝，原因与 startup.signal.reason 为同一主线程对象
```

`signal`是本地AbortSignal，只在异步创建期间有效。配置入口验证一次；读取配置后、创建DOM/Worker前观察取消。初始化控制回执已到但工厂尚未发布句柄时，再检查该真实状态；这不是帧参数重复检查。

创建期间取消通过已有SceneWorkerClient.dispose终止Scene和Resource两个Worker，取消原因原样交给待处理Promise。没有把signal、回调或reason克隆到Worker，没有额外取消RPC，没有等待GPU完成。工厂成功或失败都解除监听；创建完成后signal再abort不会销毁Viewer，活动Viewer仍由destroy管理。

产品仅改3个main文件：Viewer、ViewerOptions类型及SceneWorkerClient。终止函数的既有disposed状态现在保证实际取消回调和catch只执行一次终止，避免同一真实路径重复terminate。该判断只在终止事件发生，无逐帧成本。

**两条实际Worker执行产物图及其共享导入共7项，与父图片预热检查点逐字节一致。** render/resource/core、协议23/9、GPU/Shader/LOD、Worker rAF和提交都未改。main仍只负责DOM/API/输入/配置/生命周期。

## 原断言与API适配

原Backend catalog62允许调用者在initialize尚未结束时销毁已经暴露的Backend实例。当前工厂不提前暴露Viewer/Backend，故按异步工厂接口适配为`Viewer.create({signal})`取消：不发布句柄、主线程Promise拒绝、两个实际Worker终止、所属Canvas移除。

原Jasmine body/hooks没有执行；原ready/_device私有字段、JS device.destroy调用次数不恢复为新公开API，也不把Worker关闭冒充JS finally已执行或浏览器所有GPU native对象总数0。

## CPU测试先行

7项生产Viewer/Client规格先红后绿，覆盖：

1. 已取消signal不创建Canvas/Worker。
2. 非本地AbortSignal入口拒绝。
3. 初始化等待时取消，保留任意native reason、两个Worker各终止一次、不发送signal/取消RPC。
4. 配置getter期间发生取消，也不创建native所有者。
5. Client终止幂等并结算实际等待请求。
6. 初始化控制回执已处理、工厂尚未发布时取消。
7. 实际startup传输失败后清理signal监听。

只有DOM/Worker等native端口替身，协议和工厂均为生产实现。ACK消息夹具来自此前真实普通Viewer状态，不复制Scene算法。首次红测的第6项先遇到夹具缺少ownerDocument；补完整native DOM端口后，产品仍为基线，7项全部因缺失取消行为失败，见`cpuRedComplete/`。随后7项通过；全CPU **1746项**、四套strict、普通3入口/460源码输入通过。492个产品/core输入中只有3个main路径变化，Backend自身44项保持通过。

## 真实浏览器/GPU验收

本项使用真实OffscreenCanvas、Scene/Resource Worker、WebGPU复制/完成以及正式运行链：

- 已取消：0 Canvas、0 Worker。
- 预热等待：真实复制和原生完成均发生一次，Scene应用提交为0。测试随后只保留该外部完成Promise；main取消后，两个浏览器Worker目标实际关闭，Canvas删除，原因身份相同。
- 回执边界：测试在同一个原生message回调内，让生产Client处理真实回执后同步abort，工厂拒绝发布；两个Worker各终止一次。
- 正常恢复：使用正式Worker创建Viewer，随后signal再取消不影响它；观察窗口内frameSerial从ready推进49，保持running；前后整张160×90 Canvas PNG SHA完全相同。
- 三组生命周期共6个真实Worker，全部收到浏览器close事件，native terminate各1次；最终Canvas为0，无非预期页面/渲染错误。

原生等待测试是在**实际GPU工作已经完成后的测试保留点**挂起，不能说成GPU驱动hang、TDR恢复或物理资源全部即时归零。测试标记/保留Promise只在测试Worker，不进入普通产物。

最终5组相关门禁全新执行，无SHA复用：本初始化门禁、BrowserSmoke、mainTaskRecovery、clockFeedback、temporalFacade。原框架颜色精度门限、任务/Clock、实际模型加载、TAA公开接口和资源恢复断言保留；不算完整native全局回归或新性能验收。

## 测试失败与测量边界

- 第一浏览器夹具把取消放在后置的独立消息监听器。浏览器在两个listener间执行微任务，Viewer已经发布，实际published=true正确；保留完整结果/源码后，仅改为同原生回调中的精确发布窗口。
- 第二次两个取消窗口通过，但新增截图断言将0.5的8位呈现中点硬写成128；实际PNG为32/64/127。保留原PNG和失败，改用同一实际Viewer取消前后整图精确比较。原BrowserSmoke颜色门限±2没有修改，并在最终回归通过。最终观测仍记录32/64/127/255，不把量化结果改写成128。
- 首次strict还发现测试listener探针的rest参数缺少tuple类型；只修正native测试端口类型，失败日志保留。

## 命令、归档与回滚

```text
npm test
npm run typecheck
npm run build
node tools/runViewerInitializationAcceptance.mjs tools/projectConfig.json
node tools/runMigrationRegression.mjs artifacts/migration/viewerInitialization/regressionPlan.json
node tools/recordMigrationCheckpoint.mjs tools/viewerInitializationCheckpointConfig.json
```

证据根目录：`artifacts/migration/viewerInitialization/`。最终浏览器结果为`browser/2026-11-01T08-09-06-302Z/results.json`，其余门禁见`regressionProgress.json`；源码、测试JS、两次browser失败、两次CPU红测、Worker字节证明和回滚保留于manifest/checkpoint。

回滚：按beforePatch恢复3个main文件与projectConfig，再重建3入口。新增测试/运行器/fixture可保留为未接入证据；如需移出遵守同盘安全回收。旧工程及正式Cesium产物未写入，没有新代理、新会话或Git初始化。

原Backend93项现**3等价行为、44明确API适配、24首版外后置非通过、22待核对**。继续剩余动态状态/clear/诊断契约、完整14模块和独立旧优化100层性能对照。此轮没有FPS、GC、GPU负载或长尾改进结论；129层停止，Low128未采用，已结束预算不追加。
