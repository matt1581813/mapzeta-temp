# Nanite GPU LOD：正交尺度补验与单组件短测

2026-11-17。**正交尺度覆盖缺口已修复并通过原生验收；单组件性能对照已完成，尚无明确加速收益。** 本轮仅修改测试夹具及回归测试，GPU 选择算法、生产 Camera、正式 Worker / dist 未更改。

## 修正与回归

原夹具先设置正交宽度，再 `Camera.setView()`。Camera 按原 Cesium 行为重新计算地面距离/椭球高度对应的宽度，导致同一位置的 coarse/fine 标签实际上使用同一尺度。

先把真实夹具的位姿设置移入 `tests/browser/nativeGpuLod/applyNativeGpuLodPose.ts`，供浏览器和 CPU 回归调用，保留原顺序验证失败：请求 10000，实际得到 `156.0002003776671`。随后调整为 **先 setView、后 setProjection**。生产 Camera 行为保持原样。

`tests/browser/nativeGpuLod/sceneWorker.ts` 使用此实际函数，并在显式诊断边界记录最终 projection、深度约定和 projectionY；`tests/render/NativeGpuLod.test.ts` 验证 10000→100→10000 宽度、发布矩阵及透视恢复。没有新增每帧参数检查。

离线验证：17 项相关 CPU 测试通过，四个 strict 配置通过，三个改动 TS 文件 lint 通过；112 个 WGSL 检查及三入口隔离构建通过，记录 550 个产品输入。构建输出在 `.tmp/.build/naniteGpuLodOrthographic/distribution`。

## 原生正确性：一组、8 个场景

实际 NVIDIA/Lovelace Worker、Chrome 157.0.8103.52、2560×1440、DPR1、HDR/AA Off；真实双 Worker、OffscreenCanvas、Worker rAF、原 queue.submit 和呈现路径。仍使用 mesh90 固定有界物理驻留。

| 场景 | 最终实际宽度 | 三角形数 |
| --- | ---: | ---: |
| 初始视锥外 | 透视 | 0 |
| 根回退 | 透视 | 504 |
| 完整近景 | 透视 | 3500 |
| 正交粗尺度 | 10000 | 126 |
| 正交细尺度 | 100 | 3500 |
| 正交细尺度、逻辑缺失 | 100 | 504 |
| 返回正交粗尺度 | 10000 | 126 |
| 恢复透视 | 透视 | 3500 |

8 组 GPU selected / missing requests / 间接参数与原 CPU 对照精确一致，16 张 CPU/GPU PNG 逐对 SHA 相同。粗细 cut 确实不同，返回粗尺度后恢复同一选中掩码。

稳定窗口新增 32 encoder/render/submit，新增 buffer、compute、bundle、completion 等待和 CPU 扫描均为 0。一次注入提交拒绝时 serial 保持 460、历史槽不变；恢复到 serial 464 后选择再次匹配。最终 Backend 资源、Manager 活跃/退休/预留账本、Resource 请求及元数据均归零，非预期错误 0。

本组冻结 344 份输入、8 份输出；旧的两组 TERMINAL 结果没有覆盖或重跑。

## 性能：一组四个短窗口

正确性通过后，同一真实设备/浏览器中依次执行 CPU 静止、GPU 静止、CPU 移动、GPU 移动。每窗口预热 240 帧；静止各测 1200 帧（约 5 秒），移动各测 2400 帧（约 10 秒），共 7200 个测量帧。CPU 与 GPU 使用相同、按帧编号确定的 50～5000 米轨迹，质量及数据相同。

CPU 模式调用真实 `NativeLodState`，按原 `NativeGeometrySet` 的 revision 复用原则，仅在 cut 变化时保留物理范围并 stage；GPU 模式调用真实 `NativeGpuLodSelector`，使用既有 indirect 绘制。两条路径都使用真实 `NativeRootPrimitive`。这是单组件原型的选择与绘制比较，不是普通 Viewer 或整个 CPU `NativeGeometrySet` 流式调度器的端到端对照。

| 指标 | CPU 静止 | GPU 静止 | CPU 移动 | GPU 移动 |
| --- | ---: | ---: | ---: | ---: |
| 实际提交/秒 | 239.80 | 239.40 | 239.90 | 239.60 |
| CPU 帧 wall 均值 ms | 0.1142 | 0.1143 | 0.1300 | 0.1249 |
| CPU 帧 wall p99 ms | 0.30 | 0.40 | 0.30 | 0.30 |
| 帧间隔 p95/p99 ms | 4.30/4.40 | 4.30/4.40 | 4.30/4.50 | 4.40/4.60 |
| 最大帧间隔 ms | 7.50 | 8.60 | 8.90 | 14.10 |
| ≥25 / ≥50 ms 次数 | 0/0 | 0/0 | 0/0 | 0/0 |
| CPU 扫描回合 | 0 | 0 | 2662 | 0 |
| compute pass | 0 | 0 | 0 | 2400 |
| 新 bundle | 0 | 0 | 6 | 0 |

每个测量帧均有一个真实 encoder/render/submit；四窗口均无新 GPU buffer 或 queue completion 等待。CPU 2662 次是包含迟滞附加扫描的回合数，不是 2662 个渲染帧。

提交率受正常 240Hz 调度限制，**不是显示器扫描帧率，也不是解除同步吞吐上限**。本轮 CPU 帧时间多数落在 0.1ms 计时台阶；移动均值差约 0.0051ms、单次顺序对照，不能据此认定稳定 CPU 收益。GPU 移动的最大间隔及 p99 略大，不隐去这些结果。没有 trace，不能对间隔作 GC 或原生服务归因。

### GPU 时间与负载

实际设备启用 timestamp-query。每种模式/轨迹另测 64 个真实帧，CPU 窗口外各一次 boundary copy/map；没有每帧等待 GPU 空闲。

| 窗口 | render 均值 ms | selection compute 均值 ms | render 零读数/64 |
| --- | ---: | ---: | ---: |
| CPU 静止 | 0.064512 | 无 | 1 |
| GPU 静止 | 0.060416 | 无 | 6 |
| CPU 移动 | 0.002048 | 无 | 62 |
| GPU 移动 | 0.032768 | 0.086016 | 36 |

**这些值有约 0.065536ms（65.536μs）的明显量化台阶**，GPU 移动的 compute 也有 8/64 个零读数。零值不代表无成本；不据这些短 pass 的均值计算精细性能倍数。64 帧探针与主 CPU 窗口分开，不能从主帧间隔中扣掉这些 GPU 时间。GPU 路线新增了真实选择 compute，成本需要在更大组件规模上重新判断。

整卡 GPU 均值分别为 31%、13%、20%、24%；对应样本仅 1、1、2、2 个，无法据此认定利用率稳定改善。整卡显存窗口均值约 2301～2358MiB、样本最大 2370MiB，包含其他进程，不是本模型独占显存。测试进程家族私有内存峰值约 722.35MiB；全组家族 CPU 采样均值约 2.38%（按 32 个逻辑处理器归一，含宿主和监控），不等同于 Scene Worker 单线程 CPU。

恢复后的 CPU/GPU PNG SHA 一致；最终 Backend/Manager/Resource 账本归零、非预期 WebGPU/页面/监控错误 0。不是每个运动机位都做了逐帧画面对照。恢复和计时资源释放均正常结束。

## 身份、证据和命令

正确性和性能共用的 320 个产品输入及浏览器 SHA 完全相同；原产品选择器和 Shader 与本轮修改前 SHA 相同。性能冻结 346 份输入、8 份输出，运行后逐一复核身份。

- 任务及修改前源码：`.ai/subagents_tasks/2026-11-17/naniteGpuLodOrthographic/`
- 正确性：`artifacts/migration/naniteGpuLodOrthographic/native/`
- 性能原始行、summary、全部长间隔及身份：`artifacts/migration/naniteGpuLodOrthographic/performance/`

```powershell
node --max-old-space-size=2000 --max-semi-space-size=16 tools/runUnitTests.mjs .ai/subagents_tasks/2026-11-17/naniteGpuLodOrthographic/projectConfig.json
node --max-old-space-size=2000 --max-semi-space-size=16 tools/typecheck.mjs .ai/subagents_tasks/2026-11-17/naniteGpuLodOrthographic/projectConfig.json
node --max-old-space-size=2000 --max-semi-space-size=16 tools/build.mjs .ai/subagents_tasks/2026-11-17/naniteGpuLodOrthographic/projectConfig.json
```

原生两组各由本任务或 `performance/` 下的 `runNativeGpuLod.mjs <nativeConfig.json> prepare` / `run` 顺序执行一次，均保留独立 `nativeLaunch.json`；已结束，不自动追加样本。

回滚应只撤销本轮测试文件差异，并保留证据；不要用旧目录覆盖同期产品源码。两份原有测试文件的修改前副本与源清单在本任务 `baseline/` / `sourceBaseline.json`，共享位姿函数是本轮新增文件。

## 当前结论与后续

单组件正确性已完成本轮闭环，正交覆盖问题属于测试夹具，未发现需要修改 GPU LOD 算法的证据。单组件短测没有明确速度收益；保留原型，下一步应评估多组件选择/参数生成的批处理成本和收益，再考虑扩大到整段。

多组件 GPU 路线、GPU 反馈驱动流式请求/物理逐出、普通 Viewer、GPU meshopt、玻璃 Nanite/AVBOIT、九段 Web 240FPS 和原长尾机制仍未完成；TAA 扩展继续暂停，正式 Worker 未替换。
