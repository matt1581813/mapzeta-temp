# 原生帧调度与限帧切片验收

日期：2026-10-28，北京时间。模块 4 的第二个运行切片通过；Clock、加载预算和完整场景性能仍待恢复。

## 已迁移

`NativeFrameScheduler` 负责一个原生 Worker rAF 请求，保留 native receiver、取消、销毁及迟到回调处理。消费回调在构造时安装一次，移除了旧实现每次 request 的函数参数检查与包装闭包；没有定时器或主线程补帧。

`FrameCadence` 保留正式源码的有符号时间余额算法、半周期准入、长暂停重新定基和不补跑行为。稳定帧只计算标量；相同配置不重置时间。`FrameScheduler` 将两者接回真实 FramePipeline。

`Viewer.create(..., {rendering: {targetFrameRate: 240}})` 为默认值；null 表示不额外限制原生回调。`viewer.configureRenderLoop({enabled, targetFrameRate})` 显式暂停/恢复。静止不会自动暂停，frameSerial 是接受提交计数，不能当作显示扫描帧数。

## 验证

先迁旧测试/页面和验收运行器，保存缺实现失败，再迁实现。来源和 SHA 见 [provenance.json](../../artifacts/migration/frameCadence/provenance.json)。

- 原限帧测试 57 项：4 档目标帧率 × 13 档输入频率，原时间量化/相位组合及 240 Hz 缺陷、暂停、配置、600 秒合成序列均保留。
- 原原生调度测试 4 项：receiver、单一 pending、能力缺失、取消/销毁。
- 新运行链 3 项：真实 Scene/Pipeline 的暂停重启、稳定回调身份、任务失败停止。
- 总计单元 99/99；四种 TS 环境通过；构建三个独立入口，21 份产品源码。
- [原生浏览器功能 4 组](../../artifacts/migration/frameCadence/browser/2026-10-27T16-22-08-989Z/results.json) 通过。
- [三档任务回归 6 组](../../artifacts/migration/frameTaskBinding/browser/2026-10-27T16-22-48-400Z/results.json) 和 [框架回归 7 组](../../artifacts/framework/browser/2026-10-27T16-22-52-131Z/results.json) 通过。

未出现非预期 WebGPU 或页面错误。浏览器仍为 headless、320×180 功能夹具，没有完成整屏 FPS/CPU/GPU/GC 或长尾验收。600 秒合成时间戳用例是数值回归，不是十分钟实际性能测试。

原 `runFrameTaskCadence.mjs` 的 30 秒原生回调→准入→排队/执行测量涉及旧运行时和加载队列，本轮只保留其来源。资源预算和帧事务迁入后再接回其完整测量合同，不把新功能页面冒充原诊断已迁完。
