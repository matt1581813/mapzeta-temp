# 真实Scene帧图执行与颜色目标验收

2026-10-29。状态：本功能已验收；完整环境/双HDR/TAA画面链及首版整体验收仍进行中。

## 具体实现

- `src/render/pipeline/frameGraph/FrameGraphExecutor.ts`在准备边界把实际本地stage方法绑定到不可变plan，保留原receiver及拓扑顺序；帧内只调用已捕获方法。不创建计划/描述符、不扫描参数、不接管encoder、提交或退休。实际编码错误直接交给原FrameTransaction丢弃。
- `src/render/gpu/WebGPUBackend.ts`构造时准备纯清屏和有共享深度的真实表面计划。普通Scene的`draw()`现通过它们执行原表面编码，保留原uniform写入、真实呈现纹理租期、一个native pass和一次原事务提交。地球、影像、模型都仍使用原有实际draw列表。
- `src/render/gpu/SceneColorTarget.ts`恢复单颜色存储所有权，默认rgba16float，显式支持rgba32float/rgba8unorm/bgra8unorm；不接受隐式sRGB目标或多采样。尺寸/格式在资源创建入口校验，稳定帧只使用保留snapshot。
- 颜色目标以`prepare → publish`替代原atomic update的组合：完整候选准备后才替换current，支持与后续真实显示绑定一起发布；分配/视图失败保留现有current/pending。目标只拥有颜色，深度、GPU设备和原事务仍由实际拥有者管理。
- 颜色目标本身目前进入独立真实GPU消费者，普通环境/HDR尚未消费它；这与已进入普通Worker的FrameGraphExecutor分开记。

## 原断言与适配

完整来源/SHA：`artifacts/migration/sceneFrameGraph/reference/manifest.json`，正式sourceStore的WebGPUSceneColorTarget/FrameGraph及两份完整原spec已冻结。

- SceneColorTarget原前8组均保留实际核心断言：UNORM/linear隔离、FP32容量、非法尺寸/采样在分配前拒绝、稳定/冻结身份、视图失败保旧、成功后才退休旧资源、设备代际、销毁一次。适配为真实prepare/publish接口。另补2组候选取消及后续分配失败保留现有候选。
- 原FrameGraph retained encode的“不接管caller提交、保留实际执行方法/计划”职责迁移，加拓扑/receiver、编码失败传播、缺失/重复/外图绑定，共5项。
- 旧graph对象在自身结构变更后拒绝旧plan；新执行器独立拥有不可变plan，当前执行器可以在新候选builder构建期间继续使用。这一所有权调整明确记录：真实调用者在资源发布时一起替换/释放执行器；普通Backend两份计划在构造后不变，不新增逐帧builder-staleness检查。
- 原颜色spec末2项是旧影像GPU JSON key/colorProfile语义，不属于颜色目标自身；留到真实linear/legacy影像解释接入，不算本轮通过。完整原FrameGraph附件resolver、NPVG/replay、旧commit token运行套件未迁，也不宣称已通过。

## 实际结果

| 项目 | 结果 |
| --- | --- |
| Node | **1342/1342**，零fail/cancelled/skipped；新增10项目标+5项执行器 |
| strict/构建 | 四环境通过；普通三入口、147产品输入；Scene v14/Resource v9不变 |
| 浏览器 | **51组有效证据**；本候选实际执行48组，3组按全部现存source/output SHA相同复用 |
| 原生设备 | NVIDIA/lovelace，真实OffscreenCanvas Worker、生产Backend/FrameTransaction/Target/Executor |
| FP16/FP32 | 两种均精确读回`[1.5,-0.25,4,0.5]`，保留大于1和负值；2×3分别48/96字节 |
| RGBA/BGRA UNORM | 两种均读回`[0.2,0.4,0.6,0.8]`，24字节；BGRA实际通道顺序正确 |
| 依赖/提交 | 图按clear→copy编码，同一个原encoder/提交；4种格式首次接受序号1—4 |
| 稳定/失败/替换 | 300次相同准备保留snapshot/view；真实view创建失败后旧目标保留；完整resize准备时两个parent，发布后只剩1 |
| 编码失败/恢复 | 真实pass已编码后注入异常；原事务丢弃、提交序号不前进；同设备随后真实读回恢复，接受序号5 |
| 默认新帧 | 4次真实Worker rAF、4次Backend.draw：4次提交、4个RenderPassEncoder、同一描述符身份 |
| 活动帧退休 | 编码后destroy目标，submit前仍有1份native parent；原事务接受后归零，GPU读回依然正确，最终接受序号10 |
| 最终 | buffers/textures/registry均0，frameActive=false，原生/页面错误0 |

回归覆盖普通Viewer地球、模型、影像双投影/混合、LOD、缓存、缺图/遮挡、相机输入、原生出帧、资源及独立GPU组件。复用的是drawBindings、depthState和publicationQueue三组；日志显示47次新调度，另1组native门禁先单独执行并按本候选身份接入，合计48次。没有把复用组称作本轮重跑。

## 命令、证据与失败

```powershell
npm test
npm run typecheck
npm run build
npm run test:sceneFrameGraph
node artifacts/migration/imageryPersistentCache/runRegressions.mjs artifacts/migration/sceneFrameGraph/regressionConfig.json
node artifacts/migration/sceneFrameGraph/captureCheckpoint.mjs artifacts/migration/sceneFrameGraph/captureConfig.json
```

本阶段保留`unit-owner-name.log`、`typecheck-native.log`、`build.log`、`native-first.log`、`regressionResults.json`、`identityPreflight.json`与`final-*.log`。

硬件结果：`artifacts/migration/sceneFrameGraph/browser/2026-10-29T08-29-24-979Z/results.json`；同时保存普通构建和包含全部实际native依赖/输出、运行器、页面、lock的functional身份。完整可恢复源码、workspaceDelta、来源/测试/失败SHA、构建、原生事实及未执行rollback在本阶段`checkpoint/`，入口`currentState.json`。

先迁测试的缺实现失败保留。首次实现有一处构造参数`_owner`误写为`owner`，strict与10项目标测试均确实失败；修正命名后完整通过，原两份失败保留。没有删除断言、放宽期望或改变队列/限帧参数。

## 尚未完成

后续接实际Scene深度/同帧View与大气、后处理/双HDR、TAA消费者，保持目标/绑定/历史的正确发布。完整Scene前向/MRT/motion、其他原组合门禁以及主屏分辨率20层初始化/完全就绪静止/移动加载性能仍未完成。此门禁不是全分辨率FPS、CPU/GPU、GC或长尾测试。129层保持停止；未初始化Git、提交、替换旧正式Worker或执行回滚。
