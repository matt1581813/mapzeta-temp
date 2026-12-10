# 公开资源加载窗口比例配置

2026-10-31，北京时间。独立基线：`artifacts/migration/clockFeedback/checkpoint/sourceSnapshot/manifest.json`。本项把已有`FrameLoadBudget.configureFrameScheduling`比例接到公开接口，不改变预算算法、出帧链、画质或GPU准备配额。

## 接口与语义

```ts
const viewer = await Viewer.create('map', {
  rendering: { targetFrameRate: 240, loadTimeRatio: 0.5 },
});
await viewer.configureRenderLoop({
  enabled: true, targetFrameRate: 240, loadTimeRatio: 0.75,
});
await viewer.configureRenderLoop({enabled: false, targetFrameRate: 240});
// 省略loadTimeRatio保留0.75，不把暂停/恢复重置为默认值。
```

创建时默认0.5，与原内部固定值一致；显式值为[0,1]内有限数。公开配置/wire入口拒绝无效值，Worker快照必须带合法实际比例，Scene升级23、Resource仍9，三个入口一起构建。更新确认不等于某个新资源已呈现。

现有链为`Viewer → SceneWorkerRuntime → FrameScheduler → FramePipeline → FrameLoadBudget`。前三者仅在配置变化时传递已验证标量，FrameLoadBudget沿原算法计算帧完成后的资源准备/发布截止时刻。省略更新使用Scheduler实际当前值；只改比例不重置限帧信用。帧循环没有新增配置检查/克隆/序列化/消息往返。

这不是请求并发数、每帧GPU操作数或总加载耗时承诺。0关闭帧后时间窗口，真实静止新帧仍继续；既有请求、显式手动工作和帧内CPU队列有各自所有权，不能据0推断它们全部停止。原8个新准备额度、1.25ms同步队列上限和reserve均不修改。设备差异仍由原真实耗时/原生节拍预算处理；本项没有添加自动调参。

## 先测试再接实现

先增加3项直接生产单元和真实Viewer浏览器门禁，旧实现分别出现范围拒绝缺失、实际getter缺失和初始快照比例缺失；失败保存在`unit-before-implementation.log`和`browser-before-implementation.log`。测试中没有复制预算算法或假渲染器。

随后只接配置、反馈标量及必要版本/类型；四环境strict、core构建和1565项Node测试全部通过。新增单元验证0/.25/.5/.75/1与错误值、真实预算截止时刻、比例更新不提前准入下一帧、省略保留及原默认精确半窗口。原Clock、帧节拍与热路径无校验测试继续通过。

`npm run test:loadTimeRatio`普通构建和只观察配置/销毁的源码构建都通过：

- .25创建，真实Resource地球根瓦片加载并绘制；native预算实际为.25。
- 60FPS名义节拍下，原预算对测试时刻100的真实deadline为104.16666666666667；改.75后112.5，不是仅验证主线程字段。
- 暂停/恢复省略比例保留.75；显式0时真实新submit继续，native deadline为100。
- 1合法；6种错误更新与错误创建在入口拒绝，未创建额外Worker/canvas，既有配置保持1。
- 未指定比例的新Viewer实际反馈.5；源码观察构建texture/buffer/registry/请求全部归零，没有非预期WebGPU或页面错误。

实际结果：`artifacts/migration/loadTimeRatio/browser/2026-10-30T21-23-06-725Z/results.json`，同目录保留真实来源/输出快照。相关5组回归全部重新执行通过：原帧节拍、实际加载预算、预算内影像、Clock事件重入和双HDR/大气/TAA20层组合。加上1组完整同SHA复核的新比例门禁，本检查点为6组有效浏览器门禁，进度位于`artifacts/migration/loadTimeRatio/regression/progress.json`，不把早期Scene22/21测试计作本轮执行。

## 剩余

这仍是320×240功能验收。主屏实际物理分辨率20层初始化、完全就绪静止、移动加载性能、CPU/GPU/内存/GC/逐帧对象/长尾和14模块逐项审计仍待完成；没有重启129层测试或修改旧正式Worker。
