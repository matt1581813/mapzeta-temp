# 主线程 Clock 事件与回调重入验收

2026-10-31，北京时间。基线：`artifacts/migration/temporalEnvironment/checkpoint/sourceSnapshot/manifest.json`。本项补齐原主线程反馈缺口；完整迁移、主屏20层性能和14模块逐项总审计仍未完成。

## 真实实现与接口

Worker继续使用`packages/cesiumCore`中的原生Clock，计算包维持`0.1.0-mapzeta.3`且本轮不改计算源码。`SceneClock`仅在构造期附加一个稳定原生onStop监听器，累加真实`stopCount`，销毁时释放；普通帧不创建反馈快照或临时监听器。

主线程`ClockHandle.onTick/onStop`使用已有`scene.frameTasks`主线程队列。默认`mainIntervalFrames=5`，即60Hz基准约83.3ms一次，可随同一队列配置。任一事件有监听时只登记一个任务；全部移除即释放兴趣。无人订阅时真实Worker出帧及原生tick继续，没有额外周期反馈。

```ts
const remove = viewer.clock.onTick.addEventListener((clock) => {
  const confirmed = clock.getSnapshot(); // 已收到的冻结TAI状态；不发RPC
  // 应用可显式调用layer.configure或Globe.configure，并等待它们的异步确认。
});
remove();
const date = await viewer.clock.tick(); // 实际回执后通知一次；不要求GPU绘制
```

`addEventListener(listener, scope?)`按callback/scope配对去重，返回可在销毁后调用的移除函数；公开事件只提供订阅接口。监听器是同步主线程函数，不传到Worker。新增监听器不加入正在执行的一轮，移除/销毁撤销同轮后续调用；用户抛错后也会结算待移除条目。异常沿已有任务错误通道报告，不吞错。

每批有新的tick时最多调用一次onTick；期间发生一个或多个stop，则先onStop再onTick。`getSnapshot().stopCount`保留完整原生累计次数，不通过回放回调追补。手动tick捕获实际JulianDate结果后再执行回调，所以即使回调销毁Viewer，已完成的返回值仍有效。Clock状态与三个日期只在wire接收边界冻结，不在逐帧循环克隆/校验。

惰性的同值配置回写不发RPC；有未完成configure/tick时仍发送用户对旧确认值的有意修正，保留发起顺序。`clockStep=SYSTEM_CLOCK`即使同值也调用原生setter，保留刷新系统时间的副作用。资源释放/关闭判断针对已复现的回调销毁与实际所有权转换，不是帧循环参数检查。

## 原四项测试的对应关系

原测试在实现前按SHA冻结于`artifacts/migration/clockFeedback/reference/manifest.json`，不运行旧引擎作为MapZeta替身。

| 原场景 | MapZeta验证与明确差异 |
| --- | --- |
| onTick隐藏Globe和layer，下一次确认保留写入，再恢复 | 真Viewer和HTTP PNG下发两条隐藏命令，确认两者false；同值时间回写零Clock命令；恢复后整张PNG逐字节相同。typed API是显式异步configure，不宣称同步修改旧Cesium对象 |
| 惰性同值Clock回写不阻止其他对象确认 | 实际回调发起同值configure，没有Clock RPC；真实Globe/layer确认正常进入句柄，回调返回后不再应用旧对象镜像 |
| 关闭旧私有registry gate仍接收Clock/Camera事实 | 新内核没有旧registry或私有bridgeGate，不能逐字映射。不创造空gate；移除不相关main用户任务后，Clock观察继续，真实Worker一次性任务移动相机12m，main回调收到新Clock和Camera事实 |
| onTick销毁后不再访问旧registry句柄 | 真回调销毁Viewer并撤销同轮后续监听；手动tick返回有效值；真实销毁确认关闭scheduler/tasks/resource连接；独立原生资源观察构建显示GPU/请求归零 |

## 结果与范围

- `npm test`：1562通过，0失败；新增9项直接测试生产ClockHandle、FrameTaskBinding、SceneClock和解码器，仅外部transport/rAF边界替身。
- `npm run typecheck`：core构建及main/render/resource/tests四环境strict通过。
- `npm run build`：三个正式入口、454个保留源码输入、esbuild全部输入468；Scene22/Resource9。测试观察器和页面不进入普通构建。
- `npm run test:clockFeedback`：普通构建与只观察销毁计数的源码构建各7组功能检查均通过。每组约1.15s窗口14次回调，默认只一份兴趣；无监听周期反馈0；原生相机移动11.999999999775719m。
- 暂停手动tick只推进一次、实际LOOP_STOP两次、合并事件顺序`stop,tick`，提交序号不变。用户监听器错误每构建仅预期1次，后续监听恢复；无非预期页面/Worker/WebGPU错误。
- 观察构建最终texture/buffer/registry/请求均0。普通构建直接验证销毁确认与canvas/任务关闭，不将其无内部计数记录写成实测GPU计数。
- 相关回归10组全部重新执行通过：框架、frameTasks、frameCadence、原Clock、Camera、CameraInput、最小模型、普通影像、公开TAA、双HDR/大气/TAA20层组合。另1组新Clock反馈门禁按完整相同SHA复核，因此本检查点为11组有效浏览器门禁。进度为`artifacts/migration/clockFeedback/regression/progress.json`的`completed`；历史99组没有计作Scene22本轮重跑。

实际新门禁：`artifacts/migration/clockFeedback/browser/2026-10-30T21-13-28-427Z/results.json`，完整来源/输出快照在同目录。单元、strict、build和回归日志均在`artifacts/migration/clockFeedback/`。原缺反馈的红测和首次Scene版本断言失败继续保留。

320×240、60FPS、本地真实2×2彩色PNG是功能夹具；上述回调数量不是吞吐/原生240FPS性能验收。没有重启129层测试，没改旧工程或其正式Worker。

## 后续

本项归档后公开现有加载预算`loadTimeRatio`，随后按主显示器实际物理分辨率跑20层初始化、完全就绪静止、移动加载，记录CPU/GPU/内存/GC/对象/长尾；最后核对14模块全部原需求与缺口。不能凭功能门禁宣称整项目完成。
