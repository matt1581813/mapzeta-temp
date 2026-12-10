# 主线程任务异常后的输入与模型加载恢复

2026-10-31，北京时间。独立基线：`artifacts/migration/imageryAdmission/checkpoint/sourceSnapshot/manifest.json`。本项不改GPU、资源调度、相机算法或限帧器。

## 实际复现

真实Viewer、真实Scene/Resource Worker中，先扣留原Box.gltf HTTP响应正文，再让Clock回调抛错。旧实现后续主线程任务仍执行，Worker也最终成功准备模型，但：

- 原生DOM滚轮不再发送cameraInput，输入包0→0，Camera移动0m。
- 原模型readyPromise被提前拒绝，原因却是Clock回调的用户错误；放行真实HTTP后原生模型状态ready、draws=1、真实画面196个非黑像素。

直接证据：`artifacts/migration/mainTaskRecovery/browser/2026-10-30T22-04-27-123Z/results.json`。首次夹具误用内部`source:{url}`而非公开`ModelOptions.url`的失败另保留在`browser-before-implementation.log`，它不是产品根因。

## 根因与两文件修正

`SceneTaskHost.reportError → bridge.error`把本地任务异常送进了致命通信故障通道。Viewer._onError无条件销毁CanvasInput，模型/影像集合的bridge.error监听也终结待准备Promise。该异常实际没有损坏Worker或transport。

- `src/main/SceneHandle.ts`：本地主线程回调/订阅错误改发同一主线程EventTarget的内部`taskerror`，不冒充远端fault。
- `src/main/Viewer.ts`：构造期安装一个稳定taskerror监听，转发同一个原始Error到现有公开Viewer.error；销毁时移除。该路径不执行致命清理。

原bridge.error致命处理与SceneWorkerClient._fail未修改；真实Worker/GPU/通信错误仍走原清理。Worker用户任务异常原有停止语义保留。公开error事件名称不变，没有增加跨线程消息、每帧检查、补帧、GPU命令或重试调度。

## 验收

`npm run test:mainTaskRecovery`在普通正式构建和仅观察资源的源码构建，各测试Clock/main任务两种异常，共4场景：

- 错误通过既有公开error准确报告一次，后续主线程任务继续。
- 真鼠标滚轮经过DOM→原FIFO→Worker60Hz控制，相机均移动981747.1841146126m。
- 同一个原readyPromise在原HTTP正文放行后正常ready；真实原Box模型draws>0，各784个非黑像素。
- 正常销毁清空canvas；观察构建texture/buffer/registry/请求均0，非预期页面/Worker/WebGPU错误0。

实际结果：`artifacts/migration/mainTaskRecovery/browser/2026-10-30T22-04-56-110Z/results.json`。保留原资产SHA、全部来源/构建身份和4张实际PNG；HTTP只改变交付时机，不替换模型/相机算法或画面。

1572项Node、core及main/render/resource/tests四环境strict、普通三入口454个保留源码/468个esbuild输入通过，Scene23/Resource9、core0.1.0-mapzeta.3不变。7组受影响浏览器回归另行记录在`artifacts/migration/mainTaskRecovery/regression/progress.json`，新门禁按完整同SHA复核；归档前据最终状态确认。

这是输入/加载恢复功能验收，不是主屏性能或人为GPU device-loss新试验。继续正式20层GC/堆/呈现/观察开销和14模块总审计，129层仍停止。
