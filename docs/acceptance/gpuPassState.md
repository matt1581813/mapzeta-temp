# 动态 GPU 状态与显式清屏验收

2026-11-01。本项功能验收通过，**仅新增测试与接口映射，产品代码没有改动**。Scene Worker 继续独占场景、GPU、Shader、LOD、帧循环和提交；完整14模块与最终性能仍未验收完成。

## 原合同与接口适配

冻结的原 `WebGPURenderBackendSpec` catalog12/17/51/52/53、原实现和修改前文件保留在 `artifacts/migration/gpuPassState/`。原 Jasmine body/hooks 没有执行，这五项记为明确 API 适配。

- 原12/17：不恢复扁平 `command.dynamicState`、旧 prepared admission 私有证书或字符串 key。当前 feature 在同一 Scene encoder 的真实 native pass 上设置 viewport、scissor、blend constant 和 stencil reference；生产 RenderBundle 缓存只记录稳定几何、管线和绑定。
- 原51–53：不恢复 `absorbClearIntoActivePass`。生产 FrameGraph 编排显式 stage，保留各 pass 的 clear/load/store/readOnly 与真实顺序。测试证明 discard、未指定清除的 aspect、先前 draw、非默认目标及只读深度不会使后续 clear 丢失或提前。
- 原 Reverse-Z clear0 和普通场景不变。测试的 stencil 目标、clip-space 几何和独立深度清值只是 GPU 接口夹具，不代表新增 Scene stencil/MSAA/模型材质能力。

## 原生 GPU 结果

使用真实 Backend、资源 registry、Shader/PipelineCompiler、DrawBindingCompiler、FrameGraphExecutor、RenderBundleCache 和原帧事务；运行于实际 Worker rAF 和 WebGPU 提交路径。硬件标识为 NVIDIA/Lovelace。

| 实际场景 | 已定义内容的独立期望 | 测试物理 pass 数 |
| --- | --- | --- |
| 同 pass 四组动态状态与深度范围 | 4×2 红/黄/绿/黑八像素；stencilReference=2 的蓝色被拒绝；viewport 深度范围得到0.375 | 2 |
| 颜色 discard 后清屏 | 后续蓝色；已存储深度0.75不变 | 2 |
| 深度 discard 后清屏 | 已存储绿色不变；后续深度0.5 | 2 |
| 省略清除的 aspect | 红/0.75 → 红/0.5 → 蓝/0.5，各阶段分别读回 | 3 |
| 实际几何之后清屏 | 绿色 draw 写入0.25，随后蓝色 clear 保留0.25 | 2 |
| 非默认目标、只读深度之后清屏 | 黑/0.75 → 红/0.75 → 蓝/0.75 | 3 |

六个场景各使用 **1个原 encoder、1次 finish、1次接受的 submit**；观察到的事件均属于该同一 encoder。测试 pass 共14个，另有 Backend 原有的6个正常 presentation surface pass，合计20个；没有 compute pass。此计数是测试场景的实际执行量，不是产品新增 pass 或固定每帧成本。

第一场景的同一 draw 只记录 **1个 bundle，命中3次、重放4次**。动态状态变化实际影响像素，不污染缓存身份，也没有向 command 添加隐藏字段。

**discard 后未定义的内容不复制、不作期望。** 只有后续 clear/store 恢复后才读取该 aspect。每阶段读回防止最终 clear 掩盖中间错误。资源释放后 buffer、texture、registry、cache entry 账本均为0；不是浏览器全部 native GPU 对象数量为0的证明。

扩展 SceneFrameGraph 门禁以及原完整 MRT 门禁均首次通过；原有断言保留。MRT 原22项、20层普通影像、三个显示分支和整 PNG 恢复仍通过，无非预期 WebGPU/页面错误。

## 验证身份与 CPU 结果复用

四套 strict 本轮重新执行通过。**1746项 CPU 测试沿用父 Viewer 初始化检查点的真实通过结果，本轮没有重新执行1746项。** `cpuExecutionIdentity.json` 验证397个输入/配置与父源码快照相同，并按原配置以 `write:false` 重建143个执行脚本，与保留的前次 `.tmp` 脚本逐字节相同；根 lock 使用父实际 native metadata 的 SHA 验证。

只有此前7项 Viewer 初始化脚本具备独立前次执行归档，其余脚本依靠原输入/配置/lock 身份及前次输出比对绑定，不能称为本轮新 CPU 执行。492个产品/core 输入与普通三入口保持相同，Worker 的渲染所有权没有迁向 main。

首次内联身份验证器错误假设父源码快照包含根 `package-lock.json`，在已完成源码/输出比对后失败。原输出未另存日志；`cpuVerifierFailure.json` 如实记录该缺口。修正为读取父真实 `testBuildMetadata.sources` 后，整项验证重新通过。之后 MRT 的成功和外层命令退出码不用于伪装该首次验证成功。

## 命令与证据

```text
npm run typecheck
node tools/runSceneFrameGraphAcceptance.mjs tools/projectConfig.json
node tools/runMrtInspectionAcceptance.mjs tools/projectConfig.json
node tools/recordMigrationCheckpoint.mjs tools/gpuPassStateCheckpointConfig.json
```

两份实际结果：

- `artifacts/migration/sceneFrameGraph/browser/2026-11-01T08-44-31-174Z/results.json`
- `artifacts/migration/mrtInspection/browser/2026-11-01T08-47-08-861Z/results.json`

源码、普通产物、测试执行产物、前次 CPU 身份证明、diff、回滚和失败说明随本项 checkpoint 归档。只执行这两组相关 native 门禁，不冒充完整全局回归。

## 剩余范围与回滚

原 Backend93项现为 **3等价行为、49明确API适配、24首版外后置非通过、17待核对**。剩余为计时/队列完成/CPU 诊断合同，还需核对实际首版消费者；完整14模块和独立旧优化100层对照继续。

本次没有新的 FPS、GC、Dawn 注销/ACK 长尾或移动端60FPS结论。不追加已结束的20层/官方Native/96帧预算；129层停止，Low128未采用。

回滚产品无须操作；按 `beforePatch/manifest.json` 恢复 SceneFrameGraph 测试入口、运行器和映射。新增 `passStateContract.ts` 可保留为未导入证据。需要移出文件时使用同盘安全回收；旧工程和正式 Cesium Worker 未写入。
