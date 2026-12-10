# TAA 八相位大气缓存：未达收益门槛，已撤回

2026-11-02。独立单因素实验，全部预算已终止，不追加浏览器、Scene 或长测样本。M14.5 综合性能仍未通过。

## 决定与实测范围

缓存原八相位 AP、physicalColumn 与 horizon 像素，不改原 WGSL、投影、抖动或采样。标准档额外分配 130 MiB，Scene 级共享池上限 160 MiB。缓存消除了静止 AP 计算，但两条 HDR 路径均未达到预设“GPU 均值降低至少 10% 且至少 0.2 ms”的保留线，因此撤回候选。

主屏实际 2560×1440@240 Hz，可见全屏、真实双 Worker、OffscreenCanvas、原生 Worker rAF、原提交和呈现。B/V/V/B 四个独立 Scene，各含 Cesium/UE × 静止/移动窗口；每窗预热 8 帧、测量 64 帧，正常 TAA history。每变体每 case 共 128 帧，独立 Scene 数为二，不能将帧数作为独立重复数。

| GPU 完整帧区间 | 基线均值 ms | 候选均值 ms | 降低 | 预设门槛 |
|---|---:|---:|---:|---|
| Cesium 静止 | 1.569445 | 1.722207 | -9.73% | 未达 |
| UE 静止 | 1.449231 | 1.424564 | 1.70% | 未达 |
| Cesium 移动 | 1.490018 | 1.452219 | 2.54% | 未回退超过 5% |
| UE 移动 | 1.481083 | 1.432339 | 3.29% | 未回退超过 5% |

时间戳诊断在原 encoder 两端各加一个 marker pass，B/V 承担相同测量开销，区间包括缓存 copy。每帧仍仅一个原 encoder/submit/canvas borrow，窗内没有 queue completion 等待，窗后一次 query copy/map。marker 不进入产品。短窗口 FPS 为 236.31～240.09，最大间隔 7.3 ms、≥25/50 ms 均为零；这些结果不能代替十分钟长尾验收或证明任何原生停顿已修复。整卡一秒采样不能保证覆盖每个短窗，缺失值保留缺失。

## 功能与不利证据

- 320×240 功能组件的两 HDR、两投影、八相位全图最大差为 0；静止 AP 0/32、32 命中/64 复制，移动 AP 8/8 且缓存 store/restore 复制为零，恢复静止后重新命中。这个显式清历史的组件用于核对同相位当前输入，完整 history 由原 TAA 回归覆盖。
- 原自动结果仍为失败：工具误将计划的“静止无新 GPU 对象”扩大为“正交移动全场景也不得分配”。B/V/V/B 移动均有相同 24 buffer/10 bind group；未采集其调用栈，不能将其归因为 LOD。按冻结计划重算的断言通过，原失败、预算和原门槛未修改，也未重跑功能预算。
- 七个原受影响回归组完整通过。atmosphereComposite 原整组因测试探针误读可缺省 view/depth 而失败；其已通过前缀及修正探针后单独执行的原 ordinaryGlobe 子链闭合。不能称原整组重跑通过。探针修复和原断言复用工具保留。
- GPU 成本四 Scene 均错误为零、最终 GPU/request 账本为零、两个真实 Worker 正常关闭。移动缓存复制为零，静止候选有真实 130 MiB texel 分配；分配减少 dispatch 不等于总 GPU 成本降低。

## 回滚与身份核对

先核对受测 493 产品/core 文件 SHA，确认没有后续产品修改，再恢复两个原文件：`NaturalEnvironment.ts`、`AtmosphereViewRenderer.ts`。候选原文、新缓存模块、CPU 测试、依赖候选 getter 的浏览器夹具及配置原文，同盘保存到 `artifacts/migration/atmospherePhaseCache/candidateSource`，10 个文件逐个 SHA 校验；这是保留开发证据的归档，没有删除文件，未使用回收脚本。

普通测试配置仅移除新增缓存测试入口。回滚后新执行：

| 命令 | 实际结果 |
|---|---|
| `node tools/runUnitTests.mjs tools/projectConfig.json` | 1763/1763，零失败/跳过 |
| `node tools/typecheck.mjs tools/projectConfig.json` | main/render/resource/tests 四工程通过 |
| `node tools/build.mjs tools/projectConfig.json` | 三正式入口、460 编译源输入 |

492 产品/core 与原私有 SDK 源基线全部一致；2060 份基线归档、两个 SDK/core 包 SHA 均一致；460 编译源和 40 个普通输出与本实验前普通构建逐字节相同。初版完整性比较器错误地用 SDK staging 输出路径对比普通 dist，失败记录保留；改用冻结的同路径普通构建后差异为零，没有改产品迁就比较器。

Scene Worker 独占 Scene、Camera、LOD、GPU、Shader、HDR/TAA、原生 rAF 和 submit；main 仅 API/DOM/输入/配置/生命周期，Resource Worker 通过专用端口直连 Scene。三个实际入口的 main/render/resource 输入数分别为 19/0/0、0/194/0、0/0/8。没有新渲染 owner、帧调度修改、正式包替换或旧工程写入。

## 权威证据

- [冻结计划](../../artifacts/migration/atmospherePhaseCache/plan.md)、[功能原始结果](../../artifacts/migration/atmospherePhaseCache/runs/2026-11-01T21-56-26-648Z/results.json)、[按原计划复核](../../artifacts/migration/atmospherePhaseCache/planAssessment.json)。
- [原回归及补充子链范围](../../artifacts/migration/atmospherePhaseCache/regressions/assessment.json)。
- [完整 GPU 成本结果](../../artifacts/migration/atmospherePhaseCache/gpuRuns/2026-11-01T22-25-18-823Z/results.json)、[终止预算](../../artifacts/migration/atmospherePhaseCache/gpuBudget.json)。
- [归档清单](../../artifacts/migration/atmospherePhaseCache/rollbackManifest.json)、[回滚完整性](../../artifacts/migration/atmospherePhaseCache/finalIntegrity.json)。同目录保留 CPU、strict、build 日志。

未运行新的完整 20/100 层性能、全局 113 组或移动设备测试，没有解释原 GC/非 GC 长尾。当前完整性能边界仍以 [20/100 原场景结果](currentRendererPerformance.md)为准。
