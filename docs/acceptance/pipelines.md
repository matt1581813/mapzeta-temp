# Compute/Render 管线准备与生命周期验收

2026-10-31后续：[原warmup三项和当前预热所有权验收](pipelineWarmup.md)已完成，1607CPU/strict4/普通三入口/12相关浏览器组。本页下文保留2026-10-28切片的历史范围，不再把当时warmup pending当作当前缺口；模块5其余完整断言仍待逐条审计。

日期：2026-10-28，北京时间。模块 5 的独立功能切片通过，完整模块仍未通过。

## 产品功能

代码位于 `src/render/gpu/shaders/`：

| 文件 | 职责 |
| --- | --- |
| `PipelineDescriptor.ts` | 在准备入口捕获状态、constants、vertex buffers、targets 和 native 默认值；从真实 handle/layout 推导身份 |
| `PipelineCompiler.ts` | 使用原 Backend 的 native async compute/render 工厂；借用 Shader 到编译结束，协调设备失效 |
| `PipelineCache.ts` | 两种 native 类型共用的生命周期实现，分别实例化，处理并发/失败/取消/引用 |
| `PipelineHandle.ts` | 一个 native pipeline 的逻辑引用与状态；ready Promise 解析为 handle |
| `PipelineReport.ts` | 准备成功/失败的纯 CPU 报告与具体错误 |

`backend.pipelineCompiler.acquireRender(...)` 与 `acquireCompute(...)` 使用已经准入的布局和 Shader handle；调用方法与旧独立 Compiler 有所调整。布局、module 和 device key 均由原对象推导，拒绝调用方覆写身份。`acquireReadyRender/Compute` 只查询已准备身份，不触发异步编译。

这项没有新增物理 Pass。稳定绘制使用已准备管线，所有捕获、默认值派生和 SHA 均在准备期。native pipeline 保有自己的编译依赖；JS Shader 引用只借到 pipeline 准备结束，不无限持有。管线取消由对应 cache/handle 明确处理，不把 module 包装对象的释放误当作 native pipeline 销毁。

依然只有一个 Backend/device；render/compute 使用分开的 native key 域和类型缓存，但生命周期算法共用。设备失效由原 Backend 转发，没有新增监听器或独立 GPU owner。已提交 CommandBuffer 和已结束 PassEncoder 没有池化。

## 测试先行与结果

先迁原 `WebGPUShaderPipelineSpec.js` 的 descriptor 1 项、handle/cache 8 项、render compiler 6 项，以及 `WebGPUShaderComputePipelineSpec.js` 的 6 项；**原 warmup 的 3 项尚未迁入，不计通过。** 新 API 省去可由 handle 推导的原 caller descriptor key；原“错 key”断言适配为拒绝身份覆写、复制和外来 owner。原 loss listener 断言适配为既有 Backend 统一转发。

先保存缺实现的 CPU/硬件页失败，再移植实现。另有 5 项补充：ready observer 退休、负缓存上界/失败引用、异步期间 Shader 借用、代次变化、嵌套状态捕获与默认值复用。初次类型失败和 favicon 404 导致的门禁失败保留，没有过滤错误日志。

| 命令 | 结果 |
| --- | --- |
| `npm test` | 299/299，本项新增 26 项 |
| `npm run typecheck` | 四种 strict TS 环境通过 |
| `npm run build` | 三个隔离入口、46 份可达产品源码 |
| `npm run test:pipelines` | NVIDIA/lovelace 真实 Worker WebGPU 通过 |
| `test:shaderCompiler`、`test:shaderModules`、`test:shaderLayouts`、`test:frameTransaction`、`test:browser` | 受影响回归通过 |

实际结果见 [results.json](../../artifacts/migration/pipelines/browser/2026-10-27T19-50-13-989Z/results.json)，来源/构建身份见 [provenance](../../artifacts/migration/pipelines/provenance.json)。两个 render 请求只创建一次，两个 compute 请求只创建一次。GPU compute 输出 `[17,31,59,127]`，光栅化像素 `[51,102,153,255]`。不存在的 entry point 由真实 native async pipeline 拒绝，两次失败请求仅创建一次。设备失效后旧 pipeline 清空，最终 render/compute/module cache 均为零，非预期页面/WebGPU 错误为零。

## 尚未完成

普通画面仍清屏。完整 Shader interface/packing、资源绑定/BindGroup 缓存、有界 warmup 调度、真实内容与整屏性能尚未验收。当前 8×8 页不作为 FPS/GC/长尾性能证据；没有启动 129 层测试，也未修改旧正式 Worker。

回退时恢复 `artifacts/migration/pipelines/baseline/` 的 Backend 和 module cache，再按用户同盘安全回收规则处理本项新文件并回退配置入口，重新构建及运行上一项门禁。旧功能验收证据保持原样。
