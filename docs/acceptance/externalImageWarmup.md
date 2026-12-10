# 外部图片首次复制预热与启动设备丢失验收

2026-11-01。本项功能通过；完整14模块、Backend剩余契约和综合性能仍未验收完成。

## 实现与边界

只改两个产品文件：

- `src/render/gpu/prewarmExternalImageCopy.ts`：在冷初始化做一次真实1×1 ImageBitmap→rgba8unorm复制，使用原flipY=false、premultipliedAlpha=false选项；完成后销毁纹理、关闭位图，返回冻结的complete/failed/unsupported诊断。
- `src/render/gpu/WebGPUBackend.ts`：在发布Backend和调度首帧前等待该预热；初始化失败时也解除已配置的画布上下文并释放设备。

来源是冻结正式Cesium Worker中已经采用的单格式预热。其注释记录过首次复制触发浏览器内部管线编译、耗时32–110ms；**本轮没有重新测得这个耗时，也不据此宣称MapZeta长停顿已修复。** 当前移植的是同一初始化优化和资源合同。

预热只针对影像canonical上传的rgba8unorm，未扩大到rgba8unorm-srgb月图。格式数组共享且冻结，没有逐帧配置检查、额外渲染pass、Scene submit、RPC或补帧计时器。正常帧继续由原Scene Worker rAF和FrameTransaction提交真实新帧。

### 必要的冷边界判断

可选预热的bitmap/copy/completion API只在新设备入口检查一次；不在帧、draw或实际图片上传时重复检查。缺失时只跳过该优化，不提供假的图片复制实现。普通预热失败被记录，后续真实上传仍使用原错误通道。

`onSubmittedWorkDone()`只在初始化复制成功后调用一次。原生validation scope在等待完成之前已pop，避免后续native调用继承旧scope；它不是帧限流器或资源逐帧退休门控。

两项确定性红测证明设备所有权会在位图/完成await期间失效：第一候选仍返回Backend。最终实现订阅该设备的真实device.lost；位图返回时已失效则不再分配复制资源，预热期间已收到丢失通知则清理后抛错，由工厂解除上下文/释放设备。该状态判断每次启动执行，不进入正常帧循环；启动后的Runtime设备丢失处理保持原路径。

## 测试先行与结果

1. 原34项Backend通过，新增8项失败，实际源和编译JS存于`cpuRed/sourceManifest.json`。
2. 第一候选42项通过，1737全CPU/strict4及7组相关native通过，按单独来源保留为provisional。
3. 新增两处启动设备丢失测试后，42通过/2失败，错误为“Missing expected rejection”；见`lossRed/`。
4. 最终Backend **44项**、全CPU **1739项**、四套strict、普通三个入口/460源码输入通过。产品/core总492个输入，只有上述2路径变化，core/main/resource/协议23/9不变。

CPU覆盖原57–61的复制一次、参数、临时资源释放、optional失败/unsupported、validation/pop拒绝；另覆盖位图构造失败、完成拒绝、scope先pop、稳定帧不重复等待，以及两处已观察到的设备丢失。原Jasmine body/hooks没有执行，按当前工厂接口明确适配。

### 真实GPU

最终7组相关门禁全部重新执行，无SHA复用：SceneFrameGraph、textureMipmaps、imageryArrayPool、imageryLodDemand、celestialBody、temporalEnvironment和BrowserSmoke。第一候选7组不冒充最终执行，完整来源和中间产物保留在provisional清单。

- 成功路径：原生warmup copy=1、queue completion=1、临时texture destroy=1、bitmap close=1；初始化没有Scene submit。随后13次实际Worker rAF新提交仍只有那一次完成等待；真实新图片上传像素为17/61/173/255，GPU资源账本0。
- 原生丢失路径：在实际复制后调用真实GPUDevice.destroy，并等待真实device.lost。工厂拒绝返回Backend，texture destroy=1、bitmap已关闭、context unconfigure=1、scope平衡、Scene submit=0。
- 此故障夹具记录的device.destroy调用为2次：一次是故障注入，一次是工厂释放其部分所有权；该原生方法按规范幂等。这不是正常帧或正常初始化的重复销毁，也不是独立测量浏览器所有native对象已为0/TDR恢复的证据。
- 原32帧模型/稳定bundle、FP32清屏、mipmap、数组/LOD、日月及双HDR/TAA/Clock组合、普通Viewer生命周期原断言持续通过，无非预期WebGPU/页面错误。

最终实际结果入口：`regressionProgress.json`，其中SceneFrameGraph为`artifacts/migration/sceneFrameGraph/browser/2026-11-01T07-26-40-719Z/results.json`。本项是功能门禁，没有新的主屏FPS、p95/p99、GC、Dawn注销/ACK因果或100层性能数据。

## 命令、来源和失败

```text
npm test
npm run typecheck
npm run build
node tools/runMigrationRegression.mjs artifacts/migration/externalImageWarmup/finalRegressionPlan.json
node tools/recordMigrationCheckpoint.mjs tools/externalImageWarmupCheckpointConfig.json
```

证据根目录`artifacts/migration/externalImageWarmup/`，包含修改前源码、原正式源码/规格、两轮红测、第一候选7组、最终7组、两个产品版本的来源清单和回滚信息。增加原生丢失夹具时曾漏写GPUDeviceLostInfo的native类型品牌断言，strict拒绝；仅在native测试端口修正类型声明，失败日志保留为`typecheckLossFirst.log`，没有更改产品数据校验。

旧Backend93项现**3等价行为、43明确API适配、24首版外后置非通过、23待核对**。原63按当前工厂“观察到丢失则拒绝初始化”适配，不恢复旧early-instance/ready事件接口；原62“外部在初始化等待期间销毁旧Backend实例”仍待核对，不能从本测试直接算通过。

## 回滚与后续

按`beforePatch/manifest.json`恢复Backend及CPU测试，按`beforeNativeAdaptation/manifest.json`恢复测试Worker/运行器，再重建三个普通入口。新产品helper可保留为未导入源码；若需同时恢复完整tests类型检查，新browser夹具也须移出活动测试目录，按同盘安全回收执行。失败证据保留，不永久删除。

旧工程和正式Cesium Worker未写入；没有建Git仓库、代理或新会话。继续23项Backend及完整14模块要求审计、独立冻结的旧优化100层对照。已结束的20层/官方Native/96帧预算保持结束；129层停止，Low128未采用。
