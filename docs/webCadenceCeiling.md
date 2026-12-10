# Web 240 FPS 上限与解锁验证

2026-11-11。实测范围：本机 Chrome 157.0.8103.39、RTX 4080 Laptop、主屏 2560×1440 / 240 Hz。真实 MapZeta Scene Worker＋Resource Worker、OffscreenCanvas、原生 Worker rAF 与 WebGPU queue.submit。使用原生分辨率空场景隔离调度能力；未加载中国尊、影像、地球、HDR/TAA。

## 两层限制

1. MapZeta 的默认 `rendering.targetFrameRate` 是 240。`FrameScheduler` 通过现有 `FrameCadence` 限制每个原生回调最多提交一帧；设为 `null` 后不额外限帧，仍使用同一 Worker rAF。
2. 正常 Chromium 的 rAF 在本机跟随约 240 Hz 的 BeginFrame 节奏。仅解除 MapZeta 上限，实测仍约 240 FPS。WebGPU 标准 Canvas 配置没有供应用选择 immediate/关闭 VSync 的呈现模式。

现有公共接口即可解除应用上限：

```ts
await viewer.configureRenderLoop({
  enabled: true,
  targetFrameRate: null,
});
```

创建时也可使用 `Viewer.create(container, { rendering: { targetFrameRate: null } })`。`null` 表示不额外限帧，不保证浏览器会产生更快的原生回调。

独立 Chromium 测试进程再加入：

```text
--disable-frame-rate-limit --disable-gpu-vsync
```

这些是浏览器进程级测试参数，网页 JavaScript 无法自行给正在运行的浏览器启用。当前实测有效，但不是所有浏览器/版本的标准能力。测试启动器使用独立浏览器实例与临时用户配置，不修改用户浏览器或产品默认值。

## 三窗口实测

每窗口预热 2 秒、记录 8 秒；三个窗口各一次，前两窗口使用同一默认浏览器实例，第三窗口使用独立解除同步实例。不调用逐帧 GPU completion，不增加 RPC 或定时器出帧，也不增加在途队列。复用既有固定容量性能记录器，GPU 对象工厂观察关闭，实际 submit 时间与原生回调仍分别记录。

| 浏览器 / 应用上限 | 实际提交 FPS | Worker rAF Hz | p95 / p99 ms | 最大间隔 ms | ≥25 / ≥50 ms |
| --- | ---: | ---: | --- | ---: | --- |
| 默认 / 240 | 239.87 | 239.87 | 4.4 / 4.5 | 8.6 | 0 / 0 |
| 默认 / null | 239.75 | 239.75 | 4.4 / 4.5 | 12.7 | 0 / 0 |
| 解除同步 / null | 1745.73 | 1745.71 | 0.8 / 1.1 | 38.9 | 1 / 0 |

第三窗口记录 13,967 个真实已提交场景帧。实际 FPS 由成功 GPUQueue.submit 调用入口的间隔计算，不用 GPU 耗时倒数或配置值代替。

| 浏览器 / 应用上限 | 全卡 GPU 平均 / 峰值 | 全卡显存平均 / 峰值 MiB | CPU 帧 wall 平均 ms |
| --- | --- | --- | ---: |
| 默认 / 240 | 24.25% / 54% | 3313.88 / 3359 | 0.0633 |
| 默认 / null | 27.38% / 38% | 3367.63 / 3395 | 0.0666 |
| 解除同步 / null | 47.63% / 54% | 3391.88 / 3470 | 0.0384 |

全卡一秒采样包含其他进程，每窗口只有 8 个样本；不限帧吞吐也不同，不能由利用率换算单帧 GPU 成本。没有采集该次 38.9 ms 的完整原生 trace，不能将其归因为 GC、呈现或具体 GPU 工作。单轮短测不能证明长尾稳定。

## 结果与限制

- 本机解除同步后，Worker 回调与真实 WebGPU 提交均突破 240，证明 240 不是 WebGPU 的固有限制。
- 显示器仍只能按 240 Hz 扫描；1746 次提交/秒不代表显示了 1746 张独立画面，也未直接测量每帧 GPU 完成或实际扫描输出。
- 使用该模式可比较模型管线的吞吐余量。正式交互测试仍需使用正常浏览器同步、保留用户要求的新帧与完整 HDR/TAA；UE/Web 比较必须明确各自计时与呈现边界。
- 不据此宣称中国尊达到 1746 FPS、完成 Web Nanite、解决透明排序或修复长停顿。下一步实际模型对照需固定资产、相机与质量，另测 CPU/GPU 分项。
- 两个浏览器实例各关闭两个真实 Worker；最终 textures/buffers/registry/requests 均为 0，捕获到的 WebGPU、页面及渲染错误均为空。产品默认 240 和正式 Worker 没有被替换。

## 复现与证据

工具：[runCadenceCeilingProbe.mjs](../tools/performance/runCadenceCeilingProbe.mjs)，配置：[cadenceCeilingConfig.json](../tools/performance/cadenceCeilingConfig.json)。使用既有资源看门狗运行，Node 堆 2048 MiB、进程 working/private 2 GiB 上限、入口物理空闲 16 GiB、运行至少保留 8 GiB、总计 180 秒；本轮实际 35.21 秒、Node 峰值 private 172.91 MiB，最小主机空闲 24.06 GiB。

```powershell
node --check tools/performance/runCadenceCeilingProbe.mjs
node --max-old-space-size=2048 tools/performance/runCadenceCeilingProbe.mjs tools/performance/cadenceCeilingConfig.json
```

实际执行通过 `tools/nanite/runBoundedNaniteProcess.ps1` 加上述资源限制，精确参数与退出码保存在 host 记录。仅语法检查和三窗口原生诊断已执行；没有运行产品完整回归。

完整证据：`D:/aitmp/mapzeta-nanite/artifacts/migration/webCadenceCeiling/2026-11-11T08-21-36-588Z/`，含 results.json、源与输出 SHA 元数据、逐帧数字记录、实际浏览器命令行和截图。主机记录：`host/20261111-162135/`。

首次启动 `2026-11-11T08-20-32-976Z` 在创建 Viewer 前因 `Browser.getBrowserCommandLine` 缺少 `--enable-automation` 失败，未产生测量窗口；失败原始记录保留。补充该测试所需启动参数后，才执行上表三窗口。没有删除不利结果，也没有自动追加性能轮次。
