# TAA 独立颜色融合与覆盖编码验收

2026-10-31，北京时间。基线为 `artifacts/migration/temporalSurface/checkpoint/sourceSnapshot/manifest.json`。

**本次接受独立的真实 GPU 颜色融合消费者，普通 TAA API、完整场景联动和性能仍未完成。** 1532/1532 Node、计算包构建及 main/render/resource/tests 四环境 strict、普通三入口构建通过（440 个不同输入，Scene20/Resource9）。本候选实际重跑九组受影响浏览器门禁，不把上一阶段的75组全回归冒充本轮执行结果。

## 实现与原测试对应

- `TemporalResolveParameters.ts`：原192字节、48个浮点参数，两个角色共享固定容器；当前逆投影取真实 jittered raster view，上一帧投影取成功提交的 unjittered history。相对视角矩阵继续由 core Matrix4 在 Float64 中计算，不改为世界单精度 MVP。
- `TemporalResolvePass.ts` 和 `shaders/temporalResolve.wgsl`：五个预绑定输入，一个 pass 同时输出 FP32 颜色与 R32 深度历史；原 YCoCg 方差裁剪、双线性 footprint、运动/深度拒绝和曝光补偿算法保留。全屏三角形由 vertex_index 产生，不再需要旧顶点缓冲。
- `PostProcessColorPass.ts`：只在准备时增加可选第二输出格式；旧单输出消费者保持一附件。同步编码退出和原生失败均清除两个输出视图借用。页释放仍经过 Backend。
- 原 ResolveStage 的 jitter/near/far/固定参数存储断言迁入真实参数类测试；原 shader 的192字节、五输入和双输出由真实参数打包与 native pipeline/读回验证。原 geometry shader 签名由已接受的 temporalSurface 门禁继续验证，其 high/low ABI不退回旧MVP。
- 原 `verifyTemporalResolveSamples.js` 的22组颜色期望和 `<1e-5` 门限原样保留。另加12组有限远平面覆盖、无效输入、前帧背景、曝光补偿和拒绝标志测试；最大颜色误差为 `1.6689300552652497e-8`。

原文件、规格、工具和必要夹具及 SHA 见 `artifacts/migration/temporalResolve/reference/manifest.json`。测试只运行 MapZeta 的实际消费者，没有旧引擎作为隐藏执行端。

## 深度0与背景的真实缺口

正交 near1/far1025 的实际 ImagerySurfaceDraw 能按既有 greater-equal 覆盖规则，在远平面输出颜色 `[64,128,192,255]`；背景为 `[10,20,30,255]`，但两者 rawDepth 都是0。原不透明模型的 greater 会拒绝等于 clear0 的片元，因此该夹具采用真实影像覆盖，不修改模型深度比较规则。

旧冻结 resolve 用 rawDepth0 识别背景，不能直接用于本引擎。当前内部编码为：surface.y 背景-2、覆盖但无有效前驱-1、静态地形2、刚体原始预期前深度0..1。六张历史纹理及52B/pixel不变。历史 R32 中负数表示背景，非负数保留真实覆盖深度，包括有限正交0。选择相同深度0的 footprint 时，真实覆盖优先于空背景。

22个旧夹具里的“0表示背景”在输入边界明确转换为新标记；输出背景深度断言相应从0转为-1，真实覆盖深度仍逐值严格相等。颜色期望、运动与深度容差未放宽。原失败保存在 coverage-before.log 及其结果目录。

## 生命周期与稳定帧

- 两组预绑定角色交替执行24次真实 Worker rAF、24次原 Backend submit、24个 resolve pass；所属纹理、视图、绑定组和缓冲区创建计数不增长。192字节帧参数仍按真实输入写入，这不表示零上传或全场景零分配。
- 原生 pass 失败、提交拒绝、提交接受后 observer 失败的接受增量分别为0/0/1；两附件借用均清除，下一个实际编码的颜色恢复到0.35、覆盖深度0。
- 参数页部分创建失败和 material native 已创建后取消均清理完整，父资源最后释放，最终 GPU 注册、纹理和缓冲区计数归零；零非预期 WebGPU 错误。
- 新取消夹具第一次复用了已准备的输入，命中绑定缓存而没有进入预期 native 挂起点，触发30秒测试看门狗。该失败完整保留。修正为不同真实父纹理后，明确触发 late-native 边界并通过；不是产品修复，也不将缓存命中报告为取消测试通过。

## 实际检查

`npm test`；`npm run typecheck`；`npm run build`；真实 raster inverse 补充断言另针对性重跑两项。

本候选依次重跑并通过：`test:postProcess`、`test:cesiumHdrDisplay`、`test:unrealSdr`、`test:ordinaryCesiumHdr`、`test:ordinaryUnrealHdr`、`test:mrtInspection`、`test:temporalSurface`、`test:temporalCoverage`、`test:temporalResolve`。

所有日志、native结果、执行源和构建身份保留在 `artifacts/migration/temporalResolve/`；最终结果与源码身份汇总见 `checkpoint/provenance.json`。回滚参照为前一阶段完整检查点；本轮无提交、推送或旧正式Worker替换。

## 下一步与未完成

1. 将融合插入普通 `HdrScenePasses` 的 common HDR之后/display之前，接既有 PostProcessPipeline temporal phase；不能借显示后的测试 inspector充当产品入口，也不能覆盖 NaturalEnvironment。
2. 接普通 Off/TAA配置、准备/采用/失败保留、原子resize、曝光/profile/切镜/显隐/图层变更及accepted-submit状态。当前22数值用例是固定已知GPU输入，不等于完整场景历史角色/画质验收。
3. 移植完整原静态/运动/反遮挡画质门禁、两HDR与resize/恢复；随后实际主屏分辨率20层初始化、完全就绪静止、移动加载性能及14模块总审计。129层仍停止。

未给出FPS或整卡GPU结论；本轮均为小尺寸功能验收。计算包维持私有 `@cesium/core@0.1.0-mapzeta.3`，未发布；卫星传播器/SGP4/TLE仍不在已实现能力中。
