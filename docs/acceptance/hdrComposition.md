# 共同线性 HDR 合成验收

日期：2026-10-30，北京时间。前置完整检查点：`cesiumHdrDisplay/checkpoint/sourceSnapshot/manifest.json`（1421份SHA）。本项接受无大气共同HDR生产者及实际后处理计划，不把普通场景所有格式/profile组合或完整HDR模块算成完成。

## 实际代码

`src/render/features/postProcess/hdr/HdrCompositeConsumer.ts` 使用已验收 `PostProcessColorPass`，借用实际surface及可选完整Sun/Moon层，输出独立RGBA32float scene-linear颜色。`hdrSceneComposite.wgsl` / `hdrCelestialComposite.wgsl` 保留原16字节曝光向量、独立存储补偿、native nominal-unlit/physical模式、混合及alpha数学，不执行tone、白平衡或输出编码。固定vertex buffer改成等价vertex_index，原顶点版本保留在测试中。

`configurePhotometry` 在真实控制/源代际变化入口执行原EV和source/Sun/Moon storage scale补偿，全部成功才改写私有vec4；不在稳定encode反复调用带校验的曝光helper。相同配置不清除尚未成功编码的dirty状态。encode仅写真正改变的固定参数，沿原同帧地址规则执行，成功后清dirty；异常保留待重写状态。

消费者不拥有目标、出帧、submit、资源Worker或历史。所有资源仍走原Backend/FrameTransaction，真实异步取消/退休及输出view借用规则由已验收公共color-pass拥有者处理。

## 原断言与真实结果

来源冻结为 `artifacts/migration/hdrComposition/reference/manifest.json`，7份原源/规格/硬件参考。先迁原无display断言、原4项float预期，再迁实现。原数值输入/期望从冻结硬件页提取，不从新产品实现推导。

| 验证 | 实际结果 |
| --- | --- |
| 原2种纯HDR代码规格 | scene/celestial都无displayLinearToSrgb和tone映射；16字节布局保持 |
| 原单FP32所有权规格 | 16×8×16字节、仅1目标；active不能释放，discard结算后只释放一次 |
| 原转换/历史/重复限制 | 四种错误在准备边界抛出，native分配0 |
| 原4组GPU数值 | 无/有celestial × lit/unlit，原1e-6门限不变；physical输出[0.125,0.0625,0.03125,0.5]，native unlit为[0.25,0.125,0.0625,0.5]，alpha均精确0.5 |
| 补充非零日月/独立storage | 原未改vertex-buffer shader使用独立native pipeline/参数buffer，与产品同次submit；compat/native × physical/unlit四组FP32全部16字节完全相同，native部分alpha精确0.8125 |
| 实际后处理计划 | 原FrameGraph/Executor、1张1×1FP32 scratch（16字节）、一次编译；common HDR后接真实Cesium display，同一encoder/submit写真实canvas |
| 稳定24真实帧 | 真转交OffscreenCanvas/Worker rAF/Backend draw/compositor；24submit、24合成+24display，texture/view/group/buffer/writeBuffer无增长 |
| stage/提交前/提交后故障 | 接受增量0/0/1，改写B失败后恢复A的**实际FP32像素**均正确；使用同一未重建计划 |
| 非法storage | sourceScale=0在入口拒绝，旧参数/后续实际输出保持 |
| 退出 | 独立参考前后账本一致，全部textures/buffers/registry归零，非预期WebGPU错误0 |

原HDR ownership里的旧shader/compiler semantic hash不能直接当作新ShaderSystem身份：已明确改变顶点输入与模块标识，保留完整原来源SHA和不变fragment数学，并用独立原Shader的真实输出对照。没有声称旧hash规格通过。原大气分离和完整Scene显示/影像/恢复门禁仍待对应真实实现。

## 构建与剩余工作

全量 **1447/1447 Node**，四环境strict；普通三入口 **199** 输入、Scene17/Resource9不变。**62组**浏览器证据：**15组**本候选执行通过，**47组**相关源码/产物SHA一致后复用。完整源码、原断言适配、结果、delta和回滚步骤位于 `artifacts/migration/hdrComposition/checkpoint/`。

命令：

```text
node tools/runUnitTests.mjs tools/projectConfig.json
node tools/typecheck.mjs tools/projectConfig.json
node tools/build.mjs tools/projectConfig.json
node tools/runHdrCompositionAcceptance.mjs tools/projectConfig.json
node artifacts/migration/imageryPersistentCache/runRegressions.mjs artifacts/migration/hdrComposition/regressionConfig.json
node artifacts/migration/hdrComposition/captureCheckpoint.mjs artifacts/migration/hdrComposition/captureConfig.json
```

本功能仍未进入普通Viewer运行图。已核实地球、影像、模型几何管线当前硬编码UNORM附件，普通HDR接入必须先按实际采用边界准备/切换正确浮点格式并保留旧可用画面；不能仅改SceneColorTarget格式。影像gamma解释必须在正确输入阶段完成，不得用最终图后置pow替代多层混合前的处理。随后继续大气HDR合成/公开配置、原20影像/8恢复状态、内部UE Film/LUT、完整MRT/motion、TAA和主屏20层性能。

这是一组小画布功能验证，没有新的FPS、p95/p99、GPU/CPU、显存、GC或长期卡顿结论；129层测试保持停止，旧工程未改、未替换旧正式Worker。
