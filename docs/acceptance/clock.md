# 原生场景时钟基础切片验收

日期：2026-10-28，北京时间。通过的是原生时间推进和显式配置/API；完整主线程 Clock 事件反馈与场景/图层重入仍待迁入。

## 功能与 API

Scene Worker 使用固定 `@cesium/core 0.1.0` 的原始 Clock，不复制推进算法。每次准入绘制在 Worker 用户任务、系统场景准备之后 tick 一次，再进入 GPU 绘制。shouldAnimate=false 只暂停模拟时间，静止帧仍提交。

```ts
const viewer = await Viewer.create("map", {
  clock: { currentTime: JulianDate.fromIso8601("2026-10-09T00:00:00Z"),
           clockStep: ClockStep.TICK_DEPENDENT, shouldAnimate: true },
});
await viewer.clock.configure({ multiplier: 2 });
const result = await viewer.clock.tick(); // 单独推进原生时钟；不要求额外渲染
const lastReceived = viewer.clock.getSnapshot(); // 已收到的状态，无隐式查询
```

创建时采用原 Clock 构造选项；部分更新按对象属性插入顺序调用原生 setter，保留系统时钟模式等副作用。日期以 TAI dayNumber/secondsOfDay 传输，手动 tick 返回真正的 JulianDate。主线程配置完成是异步语义，没有把旧镜像当作同步远端返回值。

Worker 用户模块可通过 scene.clock 使用原生 Clock/onStop/onTick；这些本地事件不产生主线程消息。原主线程完整事件订阅、延迟反馈/图层重入验收还未完成，不能据本页将旧完整绑定套件标为已迁移。

## 对象与校验

普通帧直接调用 core Clock.tick，没有额外事件捕获数组、临时监听器、日期字符串或逐帧主线程 RPC。core 自身每次 tick 创建一个新 JulianDate，这是其旧日期别名失效语义；本轮保留并测试，未修改依赖源码。

公开 API 校验配置；Worker Clock 所有者在接收命令时校验字段及有效区间，Scene 协议层不重复做同一遍字段检查。零长度 LOOP_STOP 在配置入口拒绝：原生向前循环会反复减去零而无法终止。该检查不进入帧路径。

## 验证结果

先迁测试与页面，保留缺实现失败，再迁实现。

- 9 项原生行为切片：默认值、顺序/结果、system-step、副作用、多次 stop 原事件顺序、双向 clamp、暂停标志、TAI 精度、别名、拒绝无效配置。原规范存在更多主线程绑定用例，本轮未将其计作通过。
- 全部单元 108/108，四种 TS 环境通过；构建三独立入口、24 份产品源。
- [真实 Clock 浏览器 5 组](../../artifacts/migration/clock/browser/2026-10-27T16-33-59-828Z/results.json) 通过，含手动推进无绘制、实际 TAI 传输、错误恢复、每提交一次 tick、销毁重建。
- 三档任务 6 组、限帧 4 组、原框架 7 组回归通过，具体身份见 [provenance.json](../../artifacts/migration/clock/provenance.json)。

以上浏览器均为 headless、320×180 功能夹具。未完成整屏性能、GC/长尾、图层回调重入及完整旧 Clock 绑定套件；完整模块 4 仍未验收。
