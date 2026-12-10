# 独立后处理管线与临时目标验收

日期：2026-10-30，北京时间。前置完整检查点：`solarBloom/checkpoint/sourceSnapshot/manifest.json`（1308份SHA）。这是模块12的准备/执行基础功能；原普通环境仍保留兼容融合显示，完整双HDR尚未完成。

## 实际代码与边界

代码均位于 `src/render/features/postProcess/`，只在 Scene Worker 本地调用：

| 文件 | 职责 |
| --- | --- |
| PostProcessStageContract.ts | 创建时捕获并冻结原阶段顺序、颜色域、尺寸类别、逻辑读写和历史约束；不逐帧重验 |
| PostProcessTypes.ts | 资源物理描述、稳定帧借用及真实stage编码/结算类型；不拥有GPU资源 |
| PostProcessTargetSet.ts | 按原 first/last consumer 精确复用同尺寸/格式的临时纹理；复用现有SceneColorTarget所有权 |
| PostProcessPipeline.ts | 原FrameGraph编译一次、现有FrameGraphExecutor固定调用顺序、稳定帧记录和实际提交后历史结算 |

preparePlan先验证完整阶段/依赖，再分配scratch；实际native消费者由发布功能准备，全部就绪后才能采用。新计划失败不改变旧计划。颜色域明确区分scene-linear、display-linear、sRGB/display encoded和environment-layers，保留原阶段规则。禁止未拆开的legacy-display插入其他处理，也限制每视图最多一个时序重建、显示变换和输出编码owner。

临时目标只在 `lastPassIndex < firstPassIndex` 且物理宽高/格式相同时复用，防止同一pass读写同一存储；import/history/presentation与未使用声明不分配scratch。原有SceneColorTarget承担native创建、失败回收与提交安全退休；没有第二资源注册表、历史池或无界缓存。

beginFrame显式借用原Scene encoder/depth；encode只执行已准备回调；endFrame以真实Backend提交接受状态结算历史并清空借用。编码本身不推进历史，未编码的捕获帧即使调用submitted=true也不提交历史。正在执行的计划不能提前释放，已经结束的pass encoder/command buffer不复用。此层不finish/submit、不开rAF/定时器、不等待GPU。

新增代码尚未接入普通环境默认入口，普通三入口仍199输入，默认出帧行为不变。现有31种语义pass身份与HDR/display partial状态未因helper存在改为完成。真实功能测试直接绑定已有Backend/SceneFrameEffect/FrameTransaction，证明该执行层能承担后续消费者，而不是宣称普通双HDR已经接通。

## 原测试与实际结果

来源冻结在 `artifacts/migration/postProcess/reference/manifest.json`：34份正式源/原测试，含两条HDR路径供后续逐功能移植。已迁本功能原7项Pipeline和2项TargetSet规格，再实现，缺实现的真实失败保留。测试只在native分配/view/release边界记录；生产图、目标和结算算法没有复制到夹具。具体API对应与剩余原规格见 `reference/testAdaptations.json`。

| 门禁 | 实际结果 |
| --- | --- |
| 原7项Pipeline | direct无目标、稳定单次准备/同帧记录、提交历史、active/重复/退役限制、融合/颜色/temporal约束、旧计划失败保持全部通过 |
| 原2项TargetSet | a/c同存储、b独立、仅2目标/2048字节，input/history不分配；部分创建回收通过 |
| 5项补充 | 冻结依赖、转换/顺序/重复owner、历史回调、结算异常借用清空、不同尺寸不复用通过 |
| 实际转交画布 | 原Backend真实Worker rAF/queue.submit/compositor；原生缓存copy Shader读回[0.25,0.5,0.75,1] |
| 稳定24帧 | 同帧记录不变；texture/view/group/buffer/writeBuffer无增长；实际24submit、120nativepass（每帧surface1+测试copy4） |
| stage/提交前/提交后故障 | 接受数0/0/1，历史结算false/false/true；借用清空，下一真实帧恢复 |
| 部分native分配失败 | 已分配的新父资源回收，原完整3资源账本不变、旧计划继续显示 |
| resize | 成功准备全部消费者后退休旧计划/发布新surface，scratch仍2纹理、1024字节、宽8 |
| direct恢复与退出 | direct每帧1真实nativepass/submit；无新scratch/group，textures/buffers/registry全部0、非预期WebGPU错误0 |

首次原生测试因夹具只提供一个布局组，被项目已有四组布局契约拒绝；修正夹具为四组后通过，没有修改产品布局规则。最初optional类型错误、未实现导入和native夹具错误全部保留，不算产品修复或删改验收门限。

全量 **1431/1431 Node**，四环境strict；三入口 **199** 输入，Scene17/Resource9不变。**60组**浏览器证据：**15组**本轮执行通过，**45组**全部相关源码/产物SHA匹配后复用。完整来源、证据、delta和回滚说明在 `artifacts/migration/postProcess/checkpoint/`。

命令：

```text
node tools/runUnitTests.mjs tools/projectConfig.json
node tools/typecheck.mjs tools/projectConfig.json
node tools/build.mjs tools/projectConfig.json
node tools/runPostProcessAcceptance.mjs tools/projectConfig.json
node artifacts/migration/imageryPersistentCache/runRegressions.mjs artifacts/migration/postProcess/regressionConfig.json
node artifacts/migration/postProcess/captureCheckpoint.mjs artifacts/migration/postProcess/captureConfig.json
```

## 尚未验收

普通环境独立HDR/display采用、Cesium五tonemapper真实像素、内部UE手动SDR Film/LUT、原完整后处理硬件显示对照和具体uniform A/B/A消费者仍待迁移。完整MRT/motion、TAA与主屏20层综合性能随后执行。本次native copy stage只验证通用管线，不是HDR/TAA替身；没有报告FPS、p95/p99、CPU/GPU、显存、GC或长期卡顿结论。129层测试保持停止，旧工程只读、没有初始化Git或替换旧正式Worker。
