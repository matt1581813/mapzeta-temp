# UE 5.9 中国尊 03 段：透明路径首轮实测

2026-11-12。四种组合各完成一次模型测试，固定预算结束；没有追加性能复测。结果为**单段模型吞吐数值线通过，透明画质尚未全部通过**。

## 结论

- 同一份真实 UE 5.9 构建、主屏物理 2560×1440、173 个不透明组件＋24 个玻璃组件，四组的静止/移动平均 FPS 均超过 240，p95 均低于 4.1667 ms。
- 本文四组名称的普通/Nanite 指玻璃几何路径；173 个共享不透明组件均保留 Nanite，并非整段模型全部改成普通网格。
- 几何路径已核实：普通玻璃组 0/24 Nanite proxy，Nanite 玻璃组 24/24；共享不透明组件均保留 Nanite。GPU trace 也记录到实际 Nanite、AVBOIT 和 Nanite extinction 工作。
- 小型独立颜色夹具揭示了真实限制：普通默认混合的三项误差均为 0；Nanite 默认混合的单层/叠层/翻面叠层误差为 0/84/16；两种 AVBOIT 均为 1/48/48。冻结门槛是 RGBA 每通道最大差 ≤2，未放宽。
- Nanite＋AVBOIT 的两个 20 秒窗口各有 10 次 ≥25 ms 间隔，最大 43.745/39.544 ms；其他三组均为 0 次。所有窗口均无 ≥50 ms 间隔。保留这些不利样本，尚未唯一归因。
- 每组启动时均有同一条 UE `FText` 内存序列化 Smoke Test 失败，已原样保留。没有关闭自检、过滤原始错误或修改引擎序列化实现。整个引擎零错误验收仍未通过。
- 本轮不选择产品透明方案。几何簇/LOD 与透明合成应继续作为独立决策；需要先明确透明正确性合同，再扩大到九段。

## 固定条件与证据身份

- 引擎源码：`D:/ue_code/UE_5.9-preview-source`，commit `726c6b8ecaf688541ecab4dac2c4829a86afec84`，Build.version 5.9.0。结束后跟踪源码无 diff，仅 `.tmp/` 未跟踪产物。
- 独立工程：`D:/aitmp/mapzeta-nanite/build/nanite/ueProject59/MapZetaNaniteBench.uproject`。旧 5.8 工程和旧 Cesium 工程未覆盖。
- 主屏每次由启动器查询并核对：物理 2560×1440、240 Hz；系统逻辑 1707×960。真实截图均为 2560×1440。
- 模型仅用 03 段、真实 Unlit 材质、alpha=0.35、双面；HDR/AA 关闭，100% 渲染比例，VSync/帧率上限关闭，无动态降质。
- 正常 Nanite 簇 LOD，`MaxPixelsPerEdge=1`、源保留比例 1、trim error 0、512 MB Nanite streaming pool。未改成全部最细簇。
- AVBOIT 固定 PixelSize=8、PhysicalSlices=128、VirtualSlices=2048、Adaptive=1、RGB=1、MaxDistance=20000 cm、NaniteSWExtinction=2；四组均在组件创建前设置支持和运行开关。
- 每组 10 秒静止预热＋20 秒静止、10 秒移动预热＋20 秒移动，随后截图正面/侧面/背面；截图与导入工作不在计时窗口。
- FPS 来自原生 `OnBeginFrame` QPC 间隔，属于真实 offscreen 游戏帧吞吐。显示器物理扫描仍为 240 Hz。
- GPU/显存/功率是整卡 1 Hz 采样，包含其他进程。入口 GPU 分别为 2%、0%、2%、2%，均满足 <60%。运行中未通过限帧把利用率固定为同一水平。
- 三个候选和普通默认组使用相同 GPU trace/轻量计时配置。详细 CPU/GPU CSV 未启用；没有 Game/Render/RHI 线程 CPU wall/on-CPU 数据，不能以帧间隔代替线程耗时。

性能证据根：`D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-transparency59-model-performance/`。

其中 `sourceIdentity.json` 绑定当前引擎/Renderer/驱动 DLL、启动器、工程配置与两份新 5.9 资产审计报告。测试结束后列出的文件 SHA256 全部一致，`performance-comparison.json` 的 `sourceFilesChanged` 为空。

## 模型吞吐、尾延迟、整卡负载

单位：间隔 ms，显存 MiB，功率 W。p95/p99 和最大值为帧间隔；GPU 为整卡利用率。

| 路径 | 窗口 | FPS | p95 | p99 | 最大 | ≥25/≥50 ms | GPU 均值/最大 | 显存均值 | 功率均值 |
| --- | --- | ---: | ---: | ---: | ---: | --- | --- | ---: | ---: |
| 普通＋默认 | 静止 | 311.06 | 3.844 | 4.229 | 5.859 | 0/0 | 47.9%/53% | 2799 | 72.58 |
| 普通＋默认 | 移动 | 308.60 | 3.810 | 4.154 | 6.032 | 0/0 | 47.2%/53% | 2799 | 72.05 |
| Nanite＋默认 | 静止 | 417.66 | 3.381 | 4.102 | 15.753 | 0/0 | 63.1%/84% | 2813 | 86.95 |
| Nanite＋默认 | 移动 | 480.11 | 2.686 | 3.150 | 4.769 | 0/0 | 71.5%/82% | 2813 | 91.25 |
| Nanite＋AVBOIT | 静止 | 384.30 | 3.434 | 4.933 | 43.745 | 10/0 | 80.2%/85% | 2984 | 98.72 |
| Nanite＋AVBOIT | 移动 | 379.00 | 3.469 | 4.622 | 39.544 | 10/0 | 79.0%/84% | 2992 | 96.13 |
| 普通＋AVBOIT | 静止 | 288.61 | 4.059 | 4.497 | 6.742 | 0/0 | 55.2%/62% | 2811 | 80.96 |
| 普通＋AVBOIT | 移动 | 298.79 | 3.993 | 4.411 | 6.142 | 0/0 | 56.8%/62% | 2811 | 81.38 |

所有八个窗口达到本轮已冻结的平均 FPS≥240、p95≤4.1667 ms 数值线；≥25 ms 次数是另行报告的不利指标，不暗中增加或修改门槛。单次短窗口不证明长期长尾消失。

进程 private bytes 的宿主 2 秒采样峰值依次为 3.895、4.088、5.575、3.922 GiB；working set 峰值为 2.553、2.696、4.118、2.514 GiB。四组均正常退出 0，未触发内存或超时限制。

## 小型颜色夹具与实际路由

真实 Engine Plane 网格，两张独立地图，各 7 个玻璃面片与 4 个不透明背景/参考面片。单层红色 alpha=.35；三层 RGB 的 alpha=.25/.5/.75，深度按 source-over 顺序放置；另一组三层翻面并保留双面材质。

参考色在 CPU 独立按线性 source-over 计算，再生成真实不透明参考面片，与实际透明面片经过同一输出变换。检查固定内部 17×17 像素、参考色相对背景的存在性和红/蓝主色顺序；不使用灰色默认材质相互匹配冒充成功。默认 Pawn 球形帮助组件在所有截图中一致，位于面片采样区外。

| 路径 | 单层最大 RGBA 差 | 三层最大差 | 翻面三层最大差 | 玻璃 Nanite proxy | 本夹具颜色门槛 |
| --- | ---: | ---: | ---: | --- | --- |
| 普通＋默认 | 0 | 0 | 0 | 0/7 | 通过 |
| Nanite＋默认 | 0 | 84 | 16 | 7/7 | 未通过 |
| Nanite＋AVBOIT | 1 | 48 | 48 | 7/7 | 未通过 |
| 普通＋AVBOIT | 1 | 48 | 48 | 0/7 | 未通过 |

两种 AVBOIT 的原始 PNG SHA256 完全相同。该事实只说明本组三层案例中几何路径改变没有消除近似混合误差，不推广为任意场景等价。

夹具证据：`D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-transparency59-fixture-runtime-enabled/`，各组 `capture/fixture-pixel-check.json`、`routing-audit.json`、原 PNG、有效 CVar 回显和原始 trace 均保留。

真实 GPU trace 经现有 5.8 UnrealInsights **分析工具**导出，实际 Renderer 为本次新构建的 5.9，未混用旧 Renderer DLL。夹具普通组无 Nanite 几何事件；Nanite 默认组有 3013 次 `Nanite::DrawGeometry`；Nanite＋AVBOIT 有实际 `AVBOIT` 和 2474 次 `AVBOIT::ExtinctionSplat`。所有计数是全进程范围，包含预热和截图，不能当作每帧创建数或静止/移动 GPU 成本。

本夹具覆盖非交叉的已知分层颜色和翻面条件，尚未验证任意交叉玻璃、任意层数、PBR/HDR、 picking 或所有相机位置。

## 中国尊图像差异

以本轮普通默认混合为共同参考，保持原 RGBA 最大差≤2 的门槛。其他三组的正/侧/背截图均未通过整图门槛。

| 候选 | 正面最大差 / >2 像素 | 侧面最大差 / >2 像素 | 背面最大差 / >2 像素 |
| --- | --- | --- | --- |
| Nanite＋默认 | 82 / 23920 | 82 / 23758 | 82 / 23732 |
| Nanite＋AVBOIT | 82 / 27315 | 82 / 27123 | 82 / 27115 |
| 普通＋AVBOIT | 5 / 3020 | 5 / 2952 | 5 / 2945 |

整图比较不能唯一拆分簇 LOD/边界、排序及近似合成的贡献；`MaxPixelsPerEdge=1` 也不是颜色误差保证。原 24 个合并玻璃组件相对 1664 个组件的历史局部差异仍保留，本轮内部对照没有关闭该失败。

已生成 `model-comparison.png` 与 `fixture-comparison.png`，左上方标注各自方案和统计；标签在缩略图外，原始 PNG 未改。

## GPU 成本与长尾的证据边界

`gpu-whole-process-summary.json` 为已保存 trace 的聚合，含预热与截图，不能冒充两个计时窗口的分项平均值，也不能相加嵌套 scope。

- 普通默认的 `RenderTranslucency` 平均约 .0645 ms/事件；普通 AVBOIT 约 .2044 ms/事件，另有实际 AVBOIT 体积处理。
- Nanite 默认的 `RenderTranslucency` 平均约 .0447 ms/事件；Nanite＋AVBOIT 约 .2910 ms/事件。
- Nanite＋AVBOIT 每个透明显式帧对应约两次 `Nanite::DrawGeometry`，默认路径约一次；该组合还记录到 `AVBOIT::ExtinctionSplat`，平均约 .1745 ms/事件。这是额外实际 GPU 工作的证据，不能把这些可能嵌套的均值直接求和为整帧时间。
- 所选透明绘制/AVBOIT/Nanite 几何绘制 scope 没有单个 ≥25 ms 事件。全进程聚合中的 `Nanite::Streaming`/`Nanite::Transcode` 则每组各有一个 ≥25 ms 事件，最大约 119–144 ms；两者可能嵌套，不能按两次独立停顿相加。该聚合包含启动与预热，尚未与计时窗口长尾做同次时间轴关联，不能据此归因那 20 次间隔，也不能声称所有 GPU scope 都无长事件。这不足以排除其他 GPU 工作、队列空隙、CPU/驱动或调度等待。
- Nanite＋AVBOIT 的长间隔在窗口中呈不规则分布并有连续两帧的簇集，不是已证实的固定周期。逐事件时间戳在 `naniteAvboit/capture/long-tail-events.json`。
- 本轮没有 CPU/CSwitch 采集，未将长尾归因于 GC、原生对象释放或某个 Present 等待点，未提交猜测性修复。

## 本轮实际修正与准备失败

正式 MapZeta Worker/Renderer、旧 Cesium 和旧 UE 工程未修改；未提交或推送。本轮源码修改集中于测试/准备工具：

- `tools/nanite/selectUeDependencies.py`：按官方 manifest 选取受限 pack，校验 SHA1 后发布缺失文件，保留原 manifest、不覆盖冲突文件。
- `tools/nanite/runBoundedNaniteProcess.ps1`：可选磁盘余量预算，继续使用既有进程/主机内存与超时上限。
- `tools/nanite/runUeNaniteBenchmark.ps1`：真实引擎版本与二进制身份、正确性夹具模式、初始化前的两层 Nanite 透明开关/OIT 配置、Shader Worker 并行 2、一次性有效值回显。
- `tools/nanite/prepareUeTransparencyFixture.py`、`checkUeTransparencyFixture.py`、`auditUeTransparencyMaps.py`：真实夹具、独立颜色检查与实际 5.9 资产重新审计。新增 Python AST/PowerShell parser 检查通过，关键路径也已在真实引擎执行。

独立 5.9 工程另外恢复 Cascade 插件来注册 RendererSettings 需要的两个 CVar，并把自动相机测试的输入类显式设为 Engine 基础输入类。旧 5.8 配置未改。

重要失败均保留：

1. 初次 C++ 构建到 112/2700 后进程消失，无正常退出记录，原因未知。成功中间产物用于续编译。
2. 续编译的 C++/链接全部完成，但末尾元数据子进程使用硬编码 bundled dotnet，而该运行时不完整。补 123 个官方运行时文件（18.786 MiB 压缩）后，仅补跑 2 项 WriteMetadata，18.3 秒 exit0。
3. `ShaderCompileWorker` 另行构建，300 动作，约 345 秒成功。Cascade 增量 22 动作约 54 秒成功。
4. 首次启动缺 DXC/ShaderConductor 两个运行库（15.389 MiB 压缩）；补齐后完成约 19 分钟首次冷 Shader 编译，随后因缺 `NaniteHiddenSectionMaterial` 等资产退出，**不是超时**。7 个材质/函数资产官方包约 .033 MiB。
5. 一次准备入口未指定初始地图，启动了 OpenWorld/HLOD，已停止并保留记录，后续准备/审计显式用 `/Engine/Maps/Entry`。
6. Python 插件及当前挂载插件缺辅助模块，按实际缺项补齐约 .205/.017 MiB 的官方包。夹具最终真实生成，正常退出0。
7. 原始普通夹具有 EnhancedInput 配置 ensure；改为明确的基础输入类后 ensure 消失、原 PNG 完全一致。
8. 最初 Nanite 夹具虽有有效 Nanite 数据，7/7 proxy 都回退为普通网格。源码 `NaniteResourcesHelper.h` 的材料审计还要求 `r.Nanite.AllowTranslucentMaterials`（默认0），此前只打开了 `r.Nanite.AllowTranslucency`。补齐运行时开关后实测 7/7、模型 24/24 Nanite proxy，并有实际 GPU 事件。先前回退结果未冒充 Nanite 通过。

这些记录说明，UBT 声明依赖图覆盖 C++ 构建，不足以单独证明可启动：还需覆盖递归工具宿主的完整运行时、动态加载 DLL、按名字加载的特殊材质/函数、已启用插件的 Python 辅助文件及配置所引用的类。后续最小工程应在长 Shader 编译前先核对这些已知启动依赖。

## 复现与恢复

运行入口（已执行，输出目录不可覆盖，不能直接重跑已完成预算）：

```powershell
./tools/nanite/runUeNaniteBenchmark.ps1 -Configuration <evidence>/ordinaryDefault.config.json
python tools/nanite/summarizeUeNaniteBenchmark.py <evidence>/ordinaryDefault/capture
```

正确性夹具使用同一启动器的 `-CorrectnessFixture`，其 .25 秒驱动窗口明确标为非性能验收。图像派生脚本 `summarize-artifacts.py`、GPU 导出 `*/gpu-analysis/export.rsp`、实际命令/退出码、宿主日志与原 trace 都在证据根。

恢复仅涉及独立试验工程配置与工具。`2026-11-12-minimal59-cascade-dependency/MapZetaNaniteBench.before.uproject`、`2026-11-12-transparency59-fixture-captures-input-fixed/DefaultInput.before.ini` 保留修改前配置；`2026-11-11-transparency59-project/executionStatus.beforeNativeBuild.json` 等保存阶段状态。正式 MapZeta Worker 无需回滚。未清理、永久删除或覆盖历史失败证据。

## 未完成

- UE 5.9 的 FText Smoke Test 失败与 Nanite＋AVBOIT 长尾仍未归因/修复。
- Nanite 常规透明的多层正确性、AVBOIT 精确颜色合同、模型整图差异及旧玻璃合并差异尚未关闭。
- 当前是单个 03 段模型诊断，九段完整场景、HDR/TAA、长期尾延迟、物理呈现和移动设备都未验收。
- UE/Web 共享簇/LOD/meshopt 格式、HTTP 云端流送、Web 普通/簇几何与 32 层 OIT 两条实际管线仍未实现。本轮 UE 原生资产与 DDC 测试不作为这些能力的完成证据。
