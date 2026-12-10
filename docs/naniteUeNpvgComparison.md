# 中国尊：旧 NPVG 与 UE 5.8 的差异及 240 FPS 瓶颈

日期：2026-11-10。实测范围是中国尊 **03 段**，不是九段整栋。UE 5.8.1 / CL 56057345，RTX 4080 Laptop，2560×1440；Development Editor 的独立 `-game -RenderOffscreen` 进程。真正 Unlit，保留源颜色、玻璃、双面属性，AA/HDR/光照关闭以隔离模型管线。不是最终产品 HDR/TAA 验收。

## 结论

当前完整 03 场景的主要瓶颈是**大量独立玻璃网格的普通透明渲染准备路径**，包含动态网格收集、逐帧透明绘制命令生成/排序及等待这些任务完成。不透明 Nanite 路径在同一场景中有超过 240 FPS 的能力。

最有力的隔离证据：保留全部资产驻留，只将 1,664 个玻璃组件排除出可见性/命令准备后，静止 **482.139 FPS**、移动 **478.795 FPS**。保留玻璃、关闭额外 Unlit 调试路径时，30 秒窗口分别为 **170.169 / 187.034 FPS**。这个诊断同时去掉玻璃的 CPU 和 GPU 工作，因此不能把两个帧时间的差全部算成 CPU 时间；CPU trace、源码缓存合同和此前 GPU 阶段计时共同把优先改造位置指向玻璃的 CPU 提交路径。

**隐藏玻璃不是交付优化，也不是完整场景通过。** 本轮没有修改 MapZeta 正式渲染源码、正式 Worker、旧 Cesium 或 UE 引擎源码。没有增加其他八段或继续扫描合并尺寸。

## 旧 NPVG 与当前 UE 的实际差异

| 项目 | 旧 NPVG 240 帧记录 | 当前 UE 测试 |
| --- | --- | --- |
| 输入 | `top.compat.npvg3`；不是当前 03 段；精确旧相机/输入 SHA 的原始报告当前缺失 | 完整 03 段源几何，16,920,103 三角；源/候选几何逐构件核验 |
| 不透明组织 | GPU 簇选择、间接绘制，记录为一个不透明 draw | 原结构 5,102 个不透明组件；32 米候选合并到 173 个，走实际 Nanite |
| 玻璃组织 | 文档明确将 2,844 个透明实例烘焙为一个 primitive；一个透明 draw | 1,664 个玻璃组件保持独立，61,152 个源三角，走普通透明路径 |
| 透明算法 | 全分辨率逐像素 OIT，最多 32 层；当时探针没有池溢出 | 普通 UE Translucent，不能假定已经开启等价的逐像素 OIT |
| 材质 | `top.compat` 修改过玻璃 alpha 等参数；部分单独测试为 Lambert/简化 PBR | 保留 03 源颜色/alpha，显式 MSM_UNLIT；不是相同着色/透明合同 |
| CPU 提交 | GPU 驱动批量绘制，少量物理 draw；后期源码还有稳定状态复用 | SceneVisibility、动态/静态网格命令准备、RDG、RHI 多线程；候选原 CSV 静止约 1,034 次 RHI draw/帧，移动约 948 次 |
| GPU 时间 | 历史移动 GPU span 均值 2.056 ms | 先前完整候选 CSV：静止 2.276 ms、移动 2.189 ms；不能移植为轻量轮的 GPU 时间 |
| 深度 | 历史为 log 深度 | UE 原生深度；MapZeta 仍要求 Reverse-Z，不因本对比改变合同 |
| 计时 | 浏览器 rAF；显示器约 240 Hz；120 秒，旧辅助门槛为 95% 时间 ≤4.5 ms | 引擎 OnBeginFrame QPC 实际间隔；不锁帧、不启 VSync；探索门槛含 p95≤4.167 ms |
| 实测范围 | 静止 239.9507、移动 237.7233 FPS 的长期文档记录 | 当前新测 03 段；不是同数据、同相机的引擎排名 |

旧记录确实支持用户记忆，不能说旧 NPVG 从未达到约 240 FPS。来源为只读旧工程 `Documentation/NpvgNaniteWebGpuPlan.md` 的 2026-07-25 cadence、2026-07-25 physical browser smoke、2026-07-27 bootstrap 及 PBR/MSAA 章节；`NpvgCurrentStateGenerationAndPerformance.md:532` 也保留汇总。两份权威旧原始 JSON 当前未找到：

- `.ai/.tmp/npvg-v3-static-oit32-2560x1440-120s-20260725.json`
- `.ai/.tmp/npvg-v3-moving-visible-oit32-2560x1440-120s-r4-20260726.json`

后期 `NpvgSceneBatchRenderer.js` 的 stable-no-copy 分支能证明当前旧源码有稳定输入复用，但它晚于上述单模型记录，不能倒推全部后期优化都参与了七月 240 帧测试。原始常驻三角数也不能当单帧实际绘制三角数。

## 已闭合的调用链

以下 UE 路径均相对 `D:/UE_5.8/Engine/Source/Runtime/`。

### 1. 测试的 Unlit 调试开关触发额外动态收集

`Engine/Private/PrimitiveDrawingUtils.cpp:1578` 的 `IsRichView()` 包含：

```cpp
!ViewFamily.EngineShowFlags.Lighting && ViewFamily.EngineShowFlags.UnlitRichView
```

当前测试使用 `ShowFlag.Lighting 0`。`Engine/Private/StaticMeshSceneProxy.cpp:2434` 的 `GetViewRelevance()` 在 rich view 下设置 `bDynamicRelevance`，于是普通玻璃进入：

`SceneVisibility → FDynamicMeshElementContext::GatherDynamicMeshElementsForPrimitive → GetDynamicMeshElements`。

原 CPU trace 的稳定静止窗口 20–23 秒包含 479 个完整帧。RenderThread 的等待路径为：

| 等待位置 | wall ms/帧 |
| --- | ---: |
| InitViews → ProcessVisibilityTasks → WaitForVisibilityTasks | 1.651 |
| FinishDynamicMeshElements → Tasks.DynamicMeshElements.Wait | 1.071 |
| FrameRenderFinish → RenderFinish → mesh pass setup 同步 | 0.855 |

这些是同线程 wall 区间，不是原生 on-CPU 采样；不能和后台线程的累积任务时间相加。GameThread 主要在等待渲染链推进；RHIThread 也有大量等待。

仅增加启动参数 `ShowFlag.UnlitRichView 0` 后，大量 `DynamicPrimitive` 收集消失，`FinishDynamicMeshElements` 等待显著缩短。恢复视角截图与原轻量基线 **所有 RGB 像素相同**；分辨率、材质、几何和玻璃没有减少。但均值只从 166.584/178.194 变到 170.169/187.034 FPS，且静止 p95/p99 变差；不能称它为完整修复或稳定性能收益。

### 2. 静态玻璃仍逐帧生成透明绘制命令

`Renderer/Private/BasePassRendering.cpp:2542` 注册不透明 BasePass 时包含 `CachedMeshCommands`；紧随的透明 pass 注册只有 `MainView`，没有这个缓存标志。

`Renderer/Private/SceneVisibility.cpp:1286` 必须同时满足 pass 的 `CachedMeshCommands` 等条件才使用缓存命令。透明静态网格因此仍被加入动态命令构建请求。后续调用为：

`SetupMeshPass → FParallelMeshDrawCommandPass::DispatchPassSetup → FMeshDrawCommandPassSetupTask::AnyThreadTask → GenerateDynamicMeshDrawCommands → AddMeshBatch`，随后更新透明排序键、排序并准备实例剔除。

其中 `MeshDrawCommands.cpp:606` 同时处理动态收集结果和静态网格的逐帧命令构建请求。所以“消除 DynamicPrimitive”不等于“消除透明命令准备”。候选 trace 中主要剩余任务就是 `MeshDrawCommandPassSetupTask`；RenderFinish 会等待它们完成。

### 3. 为什么以前仅关透明绘制没有提速

`SceneVisibility.cpp` 的透明静态网格请求入队，以及 `SceneRendering.cpp` 的 `SetupMeshPass()`，没有用 `EngineShowFlags.Translucency` 阻止上述准备工作。仅 `ShowFlag.Translucency 0` 仍保留了大量上游 CPU 工作。因此那一轮不能排除透明 CPU 路径，也不应重复拿它当成“玻璃没有成本”的证据。

最后一轮启动时只对导入的 `AStaticMeshActor` 中 BLEND 组件调用 `SetHiddenInGame(true)`。实际日志确认排除 **1,664** 个组件，资产仍在同一地图中加载，CPU 可见性/命令准备与实际玻璃绘制一起退出。剩余不透明场景达到约 480 FPS，支持“当前独立玻璃表示方式是主要瓶颈”，并否定“这份不透明 Nanite 自身只能 150–180 FPS”的解释。

## 本轮测量与不利样本

全部输出位于 `artifacts/migration/naniteUe/2026-11-10-03/`。下表均为真实引擎帧间隔；前两项每窗口 30 秒，恢复轮及最后诊断每窗口 10 秒。

| 配置/阶段 | FPS | p95 / p99 ms | 最大 ms | ≥25 / ≥50 ms | 整卡 GPU 均值 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 轻量基线/静止 | 166.584 | 6.849 / 7.563 | 8.602 | 0 / 0 | 38.03% |
| 轻量基线/移动 | 178.194 | 6.676 / 7.610 | 25.644 | 1 / 0 | 37.07% |
| 关闭 rich view/静止 | 170.169 | 8.399 / 12.472 | 17.189 | 0 / 0 | 37.83% |
| 关闭 rich view/移动 | 187.034 | 6.479 / 8.385 | 29.480 | 1 / 0 | 37.70% |
| 恢复 rich view/静止 | 133.509 | 10.729 / 15.950 | 19.602 | 0 / 0 | 39.50% |
| 恢复 rich view/移动 | 125.532 | 13.024 / 19.885 | 42.809 | 6 / 0 | 40.60% |
| 排除玻璃诊断/静止 | 482.139 | 2.475 / 2.739 | 4.016 | 0 / 0 | 75.40% |
| 排除玻璃诊断/移动 | 478.795 | 2.451 / 2.663 | 3.360 | 0 / 0 | 73.90% |

保留不利情况：

- rich-view 关闭候选的静止尾部变差，没有把均值改善写成全面改善。
- rich-off trace 和恢复轮整卡 GPU 峰值达到 76% 和 66%，恢复轮显存也明显波动。整卡指标包含其他进程；本轮没有关闭别人的程序，也没有为这些波动确定具体外部进程因果。恢复轮不能当干净的吞吐反事实。
- 排除玻璃后 GPU 占用变高，伴随实际出帧从约 170–187 提升到约 480；每秒执行更多帧，不能据此说单帧 GPU 更重。轻量轮没有分项 GPU 时间。
- 第一次新增玻璃排除诊断在测量前因工具扫描了准备模型合同以外的组件、解引用空材质而退出 3；栈明确指向测试驱动 BeginPlay。失败原目录保留，没有 FPS。改为遍历准备好的 StaticMeshActor 后，独立新目录的有限运行正常退出并确认组件数。这个失败不是 UE Nanite 资产损坏的证据。
- ContextSwitch 通道实际因当前进程无 ETW 特权未能开启；CPU/task/frame trace 有效，但不能声称取得了原生 on-CPU/调度证据。没有借用之前的管理员授权假装当前 token 已提权。
- 单次短诊断不是长尾消除证明；本轮没有统一归因所有偶发停顿。

## 修改、复现和恢复

仅修改测试工具：

- `tools/nanite/runUeNaniteBenchmark.ps1`：可选 CPU trace、关闭 UnlitRichView、排除玻璃诊断；配置默认不启用这些新因素。
- `tools/nanite/summarizeUeNaniteBenchmark.py`：支持已预分配记录的 OnBeginFrame 区间，与旧 CSV 分开标明；不混用别轮 GPU 阶段计时。
- `tools/nanite/ueBenchmark/Source/MapZetaNaniteBench/NaniteBenchmarkDriver.cpp`：只在启动时的显式诊断参数下排除玻璃；没有逐帧组件扫描或改变引擎帧调度。
- `.tmp/.build/nanite/ueProject/` 中同步并编译同一测试模块；没有修改模型或已保存地图。

相关真实执行命令（均从 MapZeta 根目录）：

```powershell
./tools/nanite/runUeNaniteBenchmark.ps1 -Configuration artifacts/migration/naniteUe/2026-11-10-03/cpu-trace.config.json
./tools/nanite/runUeNaniteBenchmark.ps1 -Configuration artifacts/migration/naniteUe/2026-11-10-03/rich-off-trace.config.json
./tools/nanite/runUeNaniteBenchmark.ps1 -Configuration artifacts/migration/naniteUe/2026-11-10-03/rich-off-light.config.json
./tools/nanite/runUeNaniteBenchmark.ps1 -Configuration artifacts/migration/naniteUe/2026-11-10-03/rich-on-restored.config.json
./tools/nanite/runUeNaniteBenchmark.ps1 -Configuration artifacts/migration/naniteUe/2026-11-10-03/glass-excluded-verified-input.config.json
python tools/nanite/summarizeUeNaniteBenchmark.py artifacts/migration/naniteUe/2026-11-10-03/glass-excluded-verified-input-capture
```

这是复现记录，不是要求重新追加样本；捕获目录按现有工具约束不可覆盖。两份 trace 的 `export.rsp` 和 `analysis.log` 保留真实 UnrealInsights 导出命令；原 `events.csv` 按线程/嵌套深度流式累计完整窗口内 wall 区间，父事件减直接子事件得到独占 wall。`critical-path-summary.json` 和 `render-wait-paths.json` 保留结果。候选静止/移动的 RenderThread 窗口为 55–58 / 65–68 秒；最初候选 `static-stats.csv` 的 54–57 秒含少量预热，不用它计算纯静止 FPS。

启动器、驱动都已实际编译/运行；轻量汇总器处理了实际基线、候选、恢复、诊断文件并核对 PNG 尺寸和错误。成功窗口进程 exit 0、没有非预期 DXGI/UE 错误。未运行 Shipping、物理屏幕呈现、九段、完整 HDR/TAA 或新一轮长测。

恢复办法是使用原 `light-timing.config.json`：新诊断参数只存在于新进程，模型/map 未保存任何隐藏状态。测试进程均已退出；下次完整场景仍显示玻璃。本轮不提交或推送。

## 下一步

1. 后续 Unlit 模型基线应显式关闭 UnlitRichView，并保持真实 Unlit 材质；重新取得干净基线，不能继续引用详细采样的 146/156 FPS 当引擎上限。
2. 优先准备一个**保留全部玻璃几何、材质、业务映射的批量透明候选**。不透明 32 米方案先不再扫参数。玻璃合并不能只看组件数：必须确定逐像素 OIT/排序合同，核查合并导致的 primitive 排序变化、相交玻璃、前后层与移动视角。
3. 下一次只比较当前 03 与一个明确候选；保留玻璃的实际性能和画面同时达标后，再逐段加入其余模型。480 FPS 诊断只证明不透明路径有余量，不能保证加回正确透明后必到 240，更不能保证九段加 HDR/TAA 后达标。
