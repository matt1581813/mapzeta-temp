# 纯影像的历表工作：真实消费者调度验收

日期：2026-11-02。状态：功能门禁通过；不是FPS、GC或原100层性能验收。前置精度修复见[影像分批精度](imageryCompositionPrecision.md)。

## 问题与最小修正

raw影像为消除跨批8位量化改用FP16累积后，NaturalEnvironment即使没有天气、光照或HDR消费者也参与每帧编码。原beginFrame无条件更新日月历表、光照及天体视角；Clock推进时会实际执行core中的Sun/Moon计算。这些计算对于纯影像输出没有消费者。

仅修改`src/render/features/environment/NaturalEnvironment.ts`的工作派发：同时检查请求中的天气/光照/HDR和本帧仍在绘制的view/lighting/body消费者；有消费者才更新历表、光照和body。异步切换期间保留旧光照消费者，不能只看最新请求。Clock、相机、深度、rAF、submit及资源退役均沿原链执行；无逐帧参数校验、序列化、新容器或主线程往返。

修改前副本：`artifacts/migration/pureImageryClock/beforePatch/NaturalEnvironment.ts`。在核对后续改动后可仅恢复该文件；未执行回滚。

## 实际红绿结果

真实Viewer、Scene/Resource Worker、OffscreenCanvas、原生Worker rAF和原submit；本地主屏2560×1440、一个实际PNG影像、Clock.shouldAnimate=true。每个阶段只记录32个真实成功提交帧，每阶段Clock值实际变化31次。

计数顺序：celestial update / core Sun / core Moon / light update / body dispatch。

| 阶段 | 基线 | 候选 |
| --- | --- | --- |
| rawBefore | 32/32/32/32/32 | 0/0/0/0/0 |
| lit（实际光照） | 32/32/32/32/32 | 32/32/32/32/32 |
| retained（请求关闭、旧光照仍实际绘制） | 32/32/32/32/32 | 32/32/32/32/32 |
| rawAfter | 32/32/32/32/32 | 0/0/0/0/0 |

retained阶段只在测试入口暂挂真实raw材质绑定准备，不替代历表或输出实现。两版本均完成原raw PNG精确恢复、GPU/request账本0、两个真实Worker正常关闭后再判断纯影像调用；基线保留为有效红样本，候选通过。每版本一次browser预算均已终止，不自动重跑。

- 基线：`artifacts/migration/pureImageryClock/baseline/runs/2026-11-01T18-10-37-809Z/results.json`
- 候选：`artifacts/migration/pureImageryClock/candidate/runs/2026-11-01T18-12-33-974Z/results.json`
- 冻结计划：`artifacts/migration/pureImageryClock/plan.md`

## 当前源码验证

- 四环境strict：`typecheckCandidate.log`；普通三入口：`buildCandidate.log`，均位于`artifacts/migration/pureImageryClock/`。
- 全部CPU：1761通过，`artifacts/migration/pureImageryClock/allCpu.log`。
- 四组全新native回归：ordinaryCesiumHdr、ordinaryUnrealHdr、temporalFacade、atmosphereHdrComposition；`artifacts/migration/pureImageryClock/regression/progress.json`为completed、reuse为空。
- 最初探针的TS可选时间和索引类型错误仅修测试入口；`typecheckProbe.log`与`typecheckProbeCorrected.log`均保留，之后才启动native。

计算仍在Scene Worker，Resource专用端口直连，main只负责API/DOM/输入/配置/生命周期。没有修改计算包、帧限速器、画质或正常静止连续出帧。

## 未完成

本项本身不关闭原100恢复：随后单独有限验收已通过，见[原100恢复验收](imageryCompositionRestore.md)。当前独立SDK/core打包验证和M14性能也未通过本项关闭。不从0调用推断具体CPU耗时、FPS/GC收益或原生DoUnregisterObject/Present长尾的原因；已终止的旧性能和指纹预算、129层测试均不重跑。
