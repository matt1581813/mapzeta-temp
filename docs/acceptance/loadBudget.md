# 普通帧加载预算与发布窗口验收

日期：2026-10-28，北京时间。模块 4/6 的时间预算基础与普通帧集成通过；完整内容加载仍未完成。

## 产品行为

`src/render/pipeline/FrameLoadBudget.ts` 承接原 SceneWebGPULoadBudget 的时间窗、队列片和准备配额行为。默认 CPU reserve=0.75ms、最大 tile queue slice=1.25ms、每帧新准备上限=8；窗口加载份额=0.5。quota 基础可测试，但尚无 globe/GPU staging 内容消费者，不把它们算成已接入。

`FrameScheduler` 在限帧准入之前把所有原生 rAF 时间交给预算，`FramePipeline` 在真实任务/Clock/submit/state 通知的完整范围内计时，并把完成后的共同截止时间交给 ResourceClient/PublicationQueue。启动先关闭窗口；超时帧不会从完成时刻获得新的完整间隔；暂停清除 deadline/pending，恢复从真实下一帧重新开放。帧失败不授予 completed-frame 进度。

当前 pipeline 在原生 rAF 内同步执行，没有旧实现的异步有序 render-consumer 队列。因此未来 rAF 的存在不设置 pending=true；真实 active-frame exclusion 仍由 begin/end 负责。暂停仍清除所有 pending gate，后续若增加真正等待的 render consumer 才由该所有者设置 pending。

未额外限帧时，cadence 由互不重叠的九间隔中位数确认，保留最快已确认节奏，四个短/长异常不能独自决定中位数。使用固定 Float64Array 和原生数字排序，每九间隔处理一次；稳定 target interval/share 在配置或确认时派生，不在帧内重新归一化/校验。帧钩子没有类型/范围检查或 JSON key。

## 时钟证据

[独立实际探针](../../artifacts/migration/loadBudget/clockProbe.json) 同时记录当前 Chrome 的 Window 与 Worker timeOrigin、Worker rAF timestamp 和 performance.now。该次 Worker/Window 原点相差 27.3ms，而 rAF 与 Worker now 的差为约 0.2—0.4ms。产品直接使用 Worker 时钟，没有按 callback 延迟猜测原点偏移。后续门禁也保留实际原生时间；交付延迟不被任意阈值误判成时钟错误。本项不声称已做其他浏览器兼容验收。

## 验收与保留失败

[来源和目标身份](../../artifacts/migration/loadBudget/provenance.json) 绑定正式 sourceStore 与原规格 SHA。原规格是当前源码参考，不虚构与旧验收快照的逐字对应。

- 原 7 项 CPU 断言保留：完成窗口不扩张、未确认 cadence、实际 interval/reserve、未渲染帧推进、无剩余 queue budget、准备 quota、destroy。
- 3 项组件补充：九样本 cohort/outlier、禁止帧内 Number/JSON 校验、构造入口校验；6 项实际 Scheduler/Pipeline/Queue 集成覆盖启动、跳帧观测、uncapped、超时、暂停/重启和失败。
- 单元缺实现失败先保存。预实现浏览器编译尝试因夹具缺括号失败；它不是产品缺实现的运行时证明，已明确保留限制，没有改写成运行时失败。修正夹具后执行真实门禁。
- `npm test`：573/573，零 skip/todo；四环境 strict 类型通过；正常构建三个入口、54 份可达产品输入。
- `npm run test:loadBudget`：[最终结果](../../artifacts/migration/loadBudget/browser/2026-10-27T23-19-17-326Z/results.json) 与 [构建身份](../../artifacts/migration/loadBudget/browser/2026-10-27T23-19-17-326Z/testBuildMetadata.json)。三个 FIFO 发布都在实际提交后、截止前执行；暂停可 drain 但提交序号不变，恢复继续原生 rAF；13 次实际提交对应 13 帧，错误零。
- 资源直连、图像共享、Blob 共享、帧任务、cadence、Clock、Camera、正常 Viewer/Worker 八项受影响回归通过。原 signed-credit 准入算法和原 NativeFrameScheduler 未修改。

## 未完成与回退

真实 tile/GPU staging 消费者、加载收敛和性能、公开 loadTimeRatio 配置、原完整 cadence 诊断、Clock 反馈/重入、缓存/leases/one-way notices 与其余调度仍待完成。16×16 功能页不作为完整内容、FPS/GC/长尾证明。另有六份 uniform/draw helper 仍只在独立 GPU 消费者中执行。

没有新帧定时器、主线程逐帧消息或 GPU-idle 等待。未更改旧工程、正式 Worker 或 Git。回退 FramePipeline/FrameScheduler 至前一验收身份，按安全回收撤回新增预算/测试/工具文件与注册，然后重建并跑相关门禁；历史证据保留。
