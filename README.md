# MapZeta

当前验收（2026-11-01）：双HDR/TAA原画质及20层地球/大气/时钟组合、原100层匹配功能通过；113组完整功能基线及矩阵修正后的5组相关回归已执行，原失败保留。最近全量CPU为1760项，492产品/core输入保持。[独立SDK/core安装包](docs/acceptance/distribution.md)已通过strict消费者和真实双Worker/默认资产验收；综合性能和最后总验收仍在进行，见[当前要求核对](docs/acceptance/firstReleaseRequirementAudit.md)与[迁移进度](docs/migrationProgress.md)。Scene Worker保持完整渲染权威和唯一GPU所有权。

独立的 WebGPU 地理场景引擎，工程位置为 `C:/gitcode/web/mapzeta`。

新增待核对项：[100层显隐恢复的GPU输入与像素差异](docs/acceptance/imageryGpuWorkload.md)。小型固定输入门禁通过不代表该实景恢复问题已经解决；整体首版仍未验收完成。

第一版参照 **CesiumJS 1.146.0** 的设计和行为，基础计算以官方 **@cesium/core 0.1.0** 为基础，维护在本地派生包 **packages/cesiumCore（0.1.0-mapzeta.3）**。数学、时间、坐标和天文计算归入该包，MapZeta定义运行时、Worker协议与渲染实现，完整Cesium shell后续独立建设。见[计算包说明](docs/corePackage.md)。

采用 **TypeScript + WGSL**，目录按自己的执行架构组织：`main` 是主线程入口，`render` 是完整 Scene Worker 渲染内核，`resource` 是资源 Worker，`shared` 是协议与纯计算。功能 Shader 随功能维护，公共 WGSL 按实际复用进入 GPU 公共库。Cesium 的目录结构不作为项目约束。

TypeScript 编译为 JavaScript ESM。后续 Rust/WASM 按已测量的批量计算边界独立移植；当前没有 WASM 实现，也不预建通用转接层。

**首版交付范围是本聊天已经验收通过的功能集合。** HDR、TAA、大气、影像数组、GBuffer 管理及已固化的性能/生命周期改动都在范围内。分步实现不缩减这个集合，也不自动加入 Cesium 全部功能。

## 历史阶段状态（2026-10-28）

2026-10-28：已按测试先行逐项验收三档任务绑定、原生 rAF/限帧、Clock 基础、固定参考系数学、Reverse-Z 准备、Worker Camera/稳定 FrameView、GPU uniform 页/值历史/scope、五 MRT/GBuffer 管理、原生资源帧事务、Shader 布局缓存、编译诊断、模块缓存、WGSL 与 compute/render 管线编译器、GPU 资源身份/退休、BindGroup 缓存、原生 uniform 数值布局/打包/引用、绘制绑定准备、独立资源结果发布队列、Fetch/XML 传输及资源双 Worker 直连/取消/有界发布、在途 Blob 下载共享及图像 canonical/独立克隆、普通帧加载预算与发布窗口、独立原生 IndexedDB Blob 存储与 HTTP 缓存/事务凭据、资源 Worker 直连缓存控制及 Blob lease/current/单向接受释放、每连接页面资源环境/相对 URL、每服务器有界准入与等待请求优先级/更新/容量淘汰、Scene 本地 Fetch/图片有限重试。单元累计 681 项通过；静态 glTF 资产准备及正式资源通道模型加载已验收，普通模型绘制仍待接入。另有存储 24 项、HTTP 缓存 24 项、直连缓存控制 9 项、Blob 租约 11 项原生检查通过；四种 TS 环境及对应真实浏览器/硬件检查通过。详见 [当前迁移进度](docs/migrationProgress.md)。普通 GPU 链仍只清屏；地球、模型、影像、HDR、TAA 等尚未迁完，14 个完整模块未整项验收。旧通过记录不算新工程通过。

| 阅读入口 | 内容 |
| --- | --- |
| [首版功能与验收范围](docs/firstRelease.md) | 必须重建的功能、原验收证据、已知限制及实施顺序 |
| [14 个模块迁移计划](docs/migrationPlan.md) | 每个模块先迁测试代码/页面，再迁实现及验证 |
| [当前迁移进度](docs/migrationProgress.md) | 已通过切片、证据和完整剩余事项 |
| [迁移来源清单](docs/migrationInventory.json) | 已核对的源入口、测试入口与 SHA；不是完整间接依赖闭包 |
| [框架验证记录](docs/frameworkStatus.md) | 当前真实能力、命令结果、失败记录及未完成项 |
| [模块和目录设计](docs/architecture.md) | 线程、资源、渲染、坐标与目录边界 |
| [公共接口设计](docs/publicApi.md) | 已实现的生命周期/任务/时钟/相机接口及仍未实现的草案 |
| [版本与来源清单](docs/versionBaseline.json) | 固定上游版本、旧正式源码来源与证据 SHA256 |
| [开发规则](AGENTS.md) | 项目约束和开发技能入口 |

## 开发命令

```text
npm ci
npm run typecheck
npm test
npm run build
npm run test:distribution
npm run test:browser
npm run test:frameTasks
npm run test:frameCadence
npm run test:clock
npm run test:geographic
npm run test:depthState
npm run test:camera
npm run test:uniformPages
npm run test:uniformValueHistory
npm run test:gBuffer
npm run test:frameTransaction
npm run test:shaderLayouts
npm run test:shaderModules
npm run test:shaderCompiler
npm run test:pipelines
npm run test:gpuResources
npm run test:bindGroups
npm run test:uniformPacking
npm run test:uniformLayoutReference
npm run test:drawBindings
npm run test:publicationQueue
npm run test:fetchTransport
npm run test:resourceClient
npm run test:resourceSharing
npm run test:imageSharing
npm run test:loadBudget
npm run test:indexedBlobStore
npm run test:resourceBlobCache
npm run test:cacheControl
npm run test:cacheLeases
npm run test:resourceAddress
npm run test:serverAdmission
npm run test:requestPriority
npm run test:requestQueueCapacity
npm run test:requestRetry
npm run test:gltfAsset
npm run test:modelSource
npm run dev
```

开发页默认是 http://127.0.0.1:8897/。配置位于 tools/projectConfig.json；浏览器检查使用配置中的本机 Chrome 路径和独立临时端口。页面当前展示框架清屏，不是地球效果。业务源码使用 TypeScript；工具和公共 ESM 用法示例使用 JavaScript。

@cesium/core 0.1.0 的发布源码需要三个未声明依赖，已按固定版本补齐，原因及版权见 [第三方说明](THIRD_PARTY_NOTICES.md)。

旧工程 `C:/gitcode/web/cesium_webgpu/cesium-1.142` 保留作参考和对照，不作为 MapZeta 的运行依赖。
