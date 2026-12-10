# 框架实施与验证记录

日期：2026-10-27，北京时间。范围：迁移前的可运行框架，不代表首版业务功能通过。

这是历史框架检查点。普通地球、模型及后续迁移的当前状态以 [migrationProgress.md](migrationProgress.md) 为准，不能将下文的“只清屏/待实现接口”当作现在的能力。

## 已实现

- main/render/resource/shared 四个目录，TypeScript strict，按 DOM、WebWorker 两类环境分别检查。
- 公开 Viewer.create、inspect、resize、destroy；其余 Scene/Camera/Model 接口仍是后续迁移设计。
- 主线程创建 Scene Worker、Resource Worker 和直接连接端口；真实 OffscreenCanvas/WebGPU 初始化、Worker rAF 清屏和 queue.submit。
- 静止仍提交真实新帧。状态查询是显式 API，不逐帧发消息。
- 按 CSS 尺寸和 pixelRatio 处理实际绘制尺寸；拒绝无效/超出设备限额的 resize，保留原有效状态。
- Worker 加载失败时释放部分所有权；销毁返回稳定 Promise，关闭两个 Worker、移除自己创建的 canvas，支持重新创建。
- 未完成显式请求最多 64 个，是 API 传输入口的内存上界，不是帧队列或 GPU in-flight 数。
- esbuild 分别构建主入口和两个 Worker，沿共享 chunk 检查依赖图；生成声明、源码/产物 SHA、第三方声明。

## 依赖与安装

运行依赖：@cesium/core 0.1.0、mersenne-twister 1.1.0、urijs 1.19.7、earcut 3.0.2。后三项是 core 0.1.0 发布源码实际引用但其 dependencies 未声明的补充；版本按 Cesium 1.146 对应声明固定，未改数学库源码，也未把缺失导入标成 external。

开发依赖：TypeScript 7.0.2、esbuild 0.28.2、@webgpu/types 0.1.74、@types/node 24.19.2、playwright-core 1.64.1。当前 Node 24.15.0、npm 11.12.1。版本和完整性记录见 package-lock.json。

安装遇到一次 TLS 连接重置和一次下载超时。使用已有系统代理的单次命令参数、已有缓存及限制并发完成安装；没有修改全局网络设置或关闭证书校验。失败记录见 [setupFailures.json](../artifacts/framework/setupFailures.json)。

## 验证结果

| 检查 | 实际结果 |
| --- | --- |
| npm run typecheck | main、render、resource、tests 四个项目通过 |
| npm test | 11/11，通过真实配置/协议实现；不是旧功能回归的替代 |
| npm run build | 3 个独立入口通过，当前 12 个产品源码输入；主线程没有渲染 Worker 实现，Worker 没有 main 实现，无 @cesium/engine/widgets 运行依赖 |
| npm run test:browser | 7 组真实浏览器功能检查通过，详见原始结果 |
| 最终产物与浏览器测试身份 | 后续构建仅补充第三方声明，12 份源码和所有 JS/map 产物 SHA 与该浏览器轮一致 |

浏览器为本机 Chrome 156.0.8078.48，使用 headless 功能测试，无额外 WebGPU 放行标志。测试画布 320×180，resize 验证 512×288，deviceScaleFactor=1。实际画布像素为 [32,64,127,255]，与预期清屏值一致；静止显式两次查询中 accepted submission serial 从 1 增加到 21。观察到 6 个 Worker 关闭（含故意启动失败的一轮）。非预期页面/运行错误为空。该轮不覆盖桌面显示器实际 Present/扫描或其长停顿。

原始证据：[结果](../artifacts/framework/browser/2026-10-27T14-45-25-800Z/results.json)、[该轮构建身份](../artifacts/framework/browser/2026-10-27T14-45-25-800Z/buildMetadata.json)、[画布截图](../artifacts/framework/browser/2026-10-27T14-45-25-800Z/framework.png)。

测试覆盖 core 数学入口、真实 Worker 连接、静止新提交、呈现像素、尺寸变化与拒绝恢复、重复销毁、关闭后调用拒绝、启动失败清理和重新创建。没有做网络资产解码、相机/glTF/地球/影像、HDR/TAA、设备失效恢复或性能/GC验收。

主机入口整卡 GPU 一次读数约 72%；因此这轮只按明确的小尺寸功能夹具解释，不提供 FPS/负载收益结论。frameSerial 是提交接受计数，不能当作显示器扫描帧数。

## 真实未完成项

Resource Worker 当前只完成端口握手和销毁，没有资源请求/解码任务。FrameScheduler 已接入三档 CMD、原生 rAF 所有权、正式有符号余额限帧策略及原生 Clock tick；主线程 Clock 事件反馈/重入、加载预算及完整 cadence 诊断仍待迁入。WebGPUBackend 当前只清屏，没有迁入原 GPU 缓存、Shader 系统和绘制链。

另已完成帧任务队列及真实三档绑定：原测试先迁，保留缺实现失败，再迁实现；当前单元 35 项、真实绑定浏览器检查 6 组、原框架回归 7 组通过。详见 [切片验收](acceptance/frameTasks.md)。这还不能算完整时钟/帧管理模块通过。

所有业务模块按 [迁移计划](migrationPlan.md) 继续。当前未初始化 Git、未提交/推送，也未修改旧工程或替换旧正式 Worker。

2026-10-28 补充：限帧切片后累计单元 99 项通过，真实原生调度页面 4 组、三档绑定 6 组和框架 7 组通过。详见 [调度验收](acceptance/frameCadence.md)。完整模块和整屏性能仍未验收。

时钟基础切片后累计单元 108 项，Clock 真实浏览器 5 组及全部已有功能回归通过；见 [时钟切片](acceptance/clock.md)。时钟反馈重入和完整模块仍未验收。

固定参考系切片后累计单元 132 项，真实主线程 ENU/HPR/Float64 浏览器检查和框架回归通过；见 [地理计算切片](acceptance/geographic.md)。这是 core 计算复用，不代表相机或 glTF 已迁入。

独立 Reverse-Z 投影准备切片后累计单元 143 项，9 个真实 WebGPU 数值样本通过；见 [深度准备切片](acceptance/depthState.md)。它尚未接入普通 Scene，相机、GPU 场景附件和原完整 Reverse-Z 套件仍待验收。

Worker 相机基础切片后累计单元 154 项，真实相机 4 组和所有受影响浏览器回归通过；见 [相机切片](acceptance/camera.md)。深度投影已接入实际 Camera/Scene 图，普通 backend 仍清屏；完整输入/缩放、场景内容、附件与性能门禁仍未完成。

Uniform 页基础切片后累计单元 171 项。3073 槽位/四页/三次 native 提交、活动帧退休和全部受影响浏览器回归通过；见 [uniform 页切片](acceptance/uniformPages.md)。完整 Shader/consumer 历史和场景绘制仍未验收。

Uniform 值历史/scope 切片后累计单元 187 项。原 16 项历史/证明断言、真实 GPU 三次提交和取消/退休、原页及框架回归通过；见 [值历史切片](acceptance/uniformValueHistory.md)。尚未接入普通绘制消费者，完整模块未通过。

五 MRT/GBuffer 管理基础后累计单元 197 项。原 10 项布局/目标规格、真实六纹理光栅化读回/稳定/resize/失败/退休以及受影响回归通过；见 [GBuffer 切片](acceptance/gBuffer.md)。实际 Scene 前向/MRT、运动生产者及完整帧图仍未接入。

原生资源帧事务后累计单元 207 项。9 项原核心提交/失败/结算和 1 项生命周期、原真实 GPU 数据及取消、额外上传失败恢复/提交后异常与全部受影响回归通过；见 [帧事务切片](acceptance/frameTransaction.md)。正常清屏使用同一事务，但专用后处理/影像/TAA 参与者和实际内容尚未迁完。

准备期 Shader 布局缓存后累计单元 223 项。原 8 项缓存行为与 8 项生命周期/接口检查、native 四组 GPU 执行、稳定布局、真实 validation 失败缓存通过；见 [布局缓存切片](acceptance/shaderLayouts.md)。完整 Shader/interface/packing/draw binding 和实际内容仍未完成。

Shader 编译诊断 CPU 切片后累计单元 236 项，原 13 项捕获/映射/报告断言、四环境类型和正常构建通过；见 [诊断切片](acceptance/shaderDiagnostics.md)。未改普通 Worker 执行路径，原生编译消费者待迁入。

Shader 模块缓存后累计单元 253 项；真实 GPU 缓存句柄/释放/失败/迟到隔离及框架/layout/事务回归通过，见 [模块缓存切片](acceptance/shaderModuleCache.md)。完整产品 Compiler 和实际场景内容仍待迁入。

WGSL 源码/原生编译器后累计单元 273 项；原 12 项编译行为和 8 项补充、实际 GPU 编译/错误行映射/能力准入及受影响回归通过，见 [编译器切片](acceptance/shaderCompiler.md)。普通场景仍清屏，完整 Shader interface/packing、pipeline/binding 和场景内容尚未完成。

Compute/render 管线准备后累计单元 299 项；原 21 项和 5 项补充、真实 native async 计算/光栅化输出、共享/失败/失效与受影响回归通过，见 [管线切片](acceptance/pipelines.md)。三个入口的产品输入为 46 份；普通内容、资源绑定、完整 Shader interface/packing 和 warmup 仍未验收。

GPU 资源身份/退休基础后累计单元 309 项，产品输入 47 份；10 项所有权/退休检查、真实 uniform/native 生命周期及受影响回归通过，见 [资源基础切片](acceptance/gpuResources.md)。完整绑定 cache/DrawBindingCompiler 和场景内容仍待迁入；未将资源登记替代完整模块验收。

BindGroup 缓存切片后累计单元 344 项，产品输入 48 份；35 项 MapZeta 行为/容量检查、原 35 项保留/替代映射、实际动态 uniform/纹理/sampler GPU 输出和 10 组受影响回归通过，见 [绑定缓存切片](acceptance/bindGroups.md)。数值 packing、DrawBindingCompiler、完整内容和整屏性能仍待验收。

原生 uniform packing 后累计单元 418 项，原 66 项与 8 项补充通过；实际 WGSL 混合 ABI、稳定 prepared byte view、两个提交和受影响回归通过，见 [打包切片](acceptance/uniformPacking.md)。普通构建仍 48 份可达输入，新 4 份产品 helper 由独立真实 GPU 消费者构建验证；普通绘制接入、layout reference 和 DrawBindingCompiler 尚未完成。
