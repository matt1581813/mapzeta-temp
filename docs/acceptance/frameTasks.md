# 三档任务队列切片验收

日期：2026-10-28，北京时间。模块 4 的独立功能通过；不等于整个时钟/限帧模块通过。

## 实际迁入的功能

| 队列 | 执行位置 | 时序和限制 |
| --- | --- | --- |
| 系统逐帧 | Scene Worker | 每次实际渲染前执行，仅引擎内部注册；当前准备真实 Scene 帧时间 |
| 用户 60 Hz | Scene Worker | 以 60 Hz 为时间基准，低于 60 FPS 时每帧最多执行一次，不补跑积压周期 |
| 用户约 12 Hz | 主线程 | 默认每 5 个 60 Hz 基准帧执行；只在有本地任务时订阅 Worker 完成帧信号，并合并到一个主线程 rAF |

任务注册、一次性命令、取消、配置变更和销毁均接入真实 Viewer → Worker 链路。Worker 任务通过已声明的 moduleId/version 引用执行，不传函数源码；主线程回调接收稳定的 SceneHandle。渲染帧不克隆/序列化任务或稳定配置。

Worker 用户任务 → 私有系统任务 → WebGPU draw/submit → 增加提交序号 → 需要时发低频通知。用户任务失败不发布成功帧；一次性任务在调用前消费。主线程一次性回调失败仍清理并取消订阅，通过 Viewer error 事件报告。

## 测试顺序与结果

先迁原队列 12 项测试，再迁绑定 6 项和运行时 1 项行为及真实页面；保留实现缺失的红灯日志。新增 5 项真实协议/异常测试，未删除原核心断言。源码、测试来源和 SHA 见 [provenance.json](../../artifacts/migration/frameTaskBinding/provenance.json)。

| 命令 | 结果 |
| --- | --- |
| `npm run typecheck` | main/render/resource/tests 四种环境通过 |
| `npm test` | 35/35；含此前 23 项、7 项原绑定/运行时行为、5 项边界/异常 |
| `npm run build` | 三个独立入口，19 个产品源码输入；未跨线程打入执行实现 |
| `npm run test:frameTasks` | 6 组真实浏览器检查通过：注册/捕获/频率、取消、实际像素、缺失模块/函数拒绝、once、旧句柄隔离 |
| `npm run test:browser` | 原框架 7 组回归全部通过 |

证据：

- [绑定原始结果](../../artifacts/migration/frameTaskBinding/browser/2026-10-27T16-14-19-356Z/results.json)
- [框架回归结果](../../artifacts/framework/browser/2026-10-27T16-14-23-325Z/results.json)
- [绑定源码身份与日志](../../artifacts/migration/frameTaskBinding/provenance.json)

这些是 Chrome headless、320×180 固定夹具的功能测试，不是物理屏幕 Present、20 图层性能、GC 或长尾验收。合成 240 帧测试验证 60 次 Worker 执行和 12 次主线程信号；不将其当作真实 240 FPS 性能结果。

## API 适配与剩余工作

Worker 任务的 `addWorkerTask` / `enqueueWorkerCommand` 返回 Promise，表示远端注册完成，不表示任务执行完成。native postMessage 在第一次 await 前捕获 options，无额外 structuredClone。主线程注册仍同步返回本地 ID，订阅失败通过 error 事件报告。

旧模块 factory 的 `create` 改为 `createTask`；在 Viewer 初始化用 `{moduleId, version, url}` 声明一次。旧 Scene runtimeId/objectId/generation 的身份检查在这个仅有单一 Scene 的切片中改为独立 Worker 通道及关闭后不可再用的绑定，真实重建测试验证旧句柄不能操作新 Viewer。后续多对象仍须实现对象级代际与取消合同。

尚未迁入 Clock/反馈重入、原目标帧率量化/预算策略及原生 cadence 页面。无相机、模型、地球、影像、大气、HDR、TAA 或五 MRT。继续按迁移计划逐功能实施，不替换旧正式 Worker。
