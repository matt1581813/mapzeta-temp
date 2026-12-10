# 中国尊透明路径对照计划

2026-11-12。状态：UE 5.9 原生构建、真实颜色夹具、模型资产审计与四组单轮性能对照均已完成；固定预算关闭，不追加测试。**单段模型吞吐数值线全部达到，透明画质未全部通过，尚未选择产品方案。** 完整结果见 [首轮实测报告](naniteTransparency59Results.md)。

## 当前结果与未完成项

- 四组都使用同一 UE 5.9、03 段、173 个不透明组件＋24 个玻璃组件、2560×1440、Unlit、HDR/AA 关闭。表中的普通/Nanite 指玻璃几何；共享不透明组件均使用 Nanite。
- 普通默认、Nanite 默认、Nanite AVBOIT、普通 AVBOIT 的静止/移动平均 FPS 分别为 311.06/308.60、417.66/480.11、384.30/379.00、288.61/298.79。八个窗口均达到平均 FPS≥240、p95≤4.1667 ms；这是 offscreen 游戏帧吞吐，不是物理扫描帧率。
- Nanite AVBOIT 静止/移动各有 10 次 ≥25 ms 间隔，最大 43.745/39.544 ms，尚未归因；全部组均无 ≥50 ms 间隔。未因单次短测声称长尾消失。
- 普通默认颜色夹具三项最大差均为 0；Nanite 默认为 0/84/16，两种 AVBOIT 均为 1/48/48。每通道最大差≤2 的门槛保持，其他三组未通过多层颜色检查；模型整图检查和历史玻璃合并差异也未关闭。
- 实际玻璃 proxy 和 GPU 事件均已核实，不再使用早期回退为普通 proxy 的夹具结果。每组启动仍有相同 FText Smoke Test 失败，未过滤或改写为零错误。
- `2026-11-12-transparency59-model-performance/progress.json` 为 completed，四组均退出 0，源身份未变化。收尾检查没有本任务活动 UE/Shader Worker/导出进程；正式 Worker、旧 Cesium 与旧 UE 工程未替换，未提交或推送。
- 九段、HDR/TAA、长期尾延迟、Web 共享簇/LOD 格式及 HTTP 流送尚未验收。当前不自动扩大范围。

最终证据根：`D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-transparency59-model-performance/`。有效颜色夹具：同级 `2026-11-12-transparency59-fixture-runtime-enabled/`。下列准备记录保留当时状态，不作为当前进度。

## 整体渲染管线待办

2026-11-24 决定延后冠部 PBR 和玻璃合成。进入整体渲染管线设计时再确定材质路径、透明算法及实际 pass 的归属。

- **材质与光照**。一起定义普通模型与簇几何的材质输入、`OPAQUE` / `MASK` / `BLEND` 语义、双面法线以及前向和 GBuffer 的分工。中国尊冠部的七种非玻璃材质可作为无贴图金属度–粗糙度 PBR 的验收资产。旧 NPVG 的 `NpvgMaterialState.js` 与 `NpvgGpuClusterPullingShaders.js` 提供材质表和 `shadeFactorSelectedClusters` 参考。
- **玻璃几何与合成**。分别决定普通网格或叶簇、透明排序与合成，再定义它们如何读取 Reverse-Z 深度、写入线性 HDR，以及在哪个阶段参与 TAA。先核对能否归入已有语义 pass。若采用 OIT，需明确片元存储格式、深度与颜色预算、溢出表现及每帧开销。
- **旧版参考**。7 月的 `ModelWebGPUBlendShaders.js` 和 `SceneWebGPUOitStage.js` 用材质 RGBA 做逐像素收集、深度排序和合成。历史配置采用半分辨率、32 层与全分辨率边缘修正。8 月提交 `de82256` 的 `NpvgGpuClusterPullingRendererResources.js` 则为玻璃叶簇提供 alpha 混合、只读深度及可选 PBR。已有记录分别覆盖这两条路径，叶簇结合逐像素 OIT 的画质仍待验证。此前的普通 Cesium glTF 截图另作材质外观参考。 [旧版会话](codex://threads/019f5e75-1fac-7e52-89d8-6747f9d74d28)
- **验收**。同资产、同机位先对照 PBR 明暗与高光。透明另用重叠、交叉和双面场景核对像素顺序，再用中国尊静止、环绕和缩放检查 HDR/TAA 下的闪动、帧耗时与显存。

## 历史准备记录：最小 Win64 构建

- 没有继续下载整套剩余 4.48 GiB。按真实构建依赖选取官方文件，几批选包清单共约 47.4 MiB 压缩量（不含 NuGet 恢复）；仍按官方 SHA1 校验，原始官方 manifest 未改。新增 `tools/nanite/selectUeDependencies.py` 执行独立选包与校验发布。
- 复用本机 UE 5.8.1 安装版的完整 .NET 10.0.203 **编译 SDK**，已成功构建并发布本份 5.9 的 UBT；没有借用旧 Renderer DLL。实际 MSVC 14.50.35730、Windows SDK 10.0.26100.0。
- 独立 5.9 项目关闭默认插件，显式保留 PythonScriptPlugin、EditorScriptingUtilities、InterchangeEditor。真实 UBT 已解析 766 模块（677 C++、89 External），UHT 已生成 14749 文件。完整动作清单为 2700 项：1260 Compile、1343 Link、95 个 ISPC 生成头复制动作、2 WriteMetadata；95 项不是 95 个托管工程。
- 为核实 External 模块运行时文件，曾临时扩展 UBT JSON 导出器；已逐字节恢复源码并重新构建 stock UBT。5.9 跟踪源码当前无 diff，仅有独立 `.tmp/` 未跟踪产物。
- 首次原生构建完成到 112/2700 后进程消失，没有正常完成或编译报错记录；原因未证实。原日志及资源记录保留。2026-11-11 22:35（北京时间）利用成功产物续编译，UBT 确认剩余 2587 动作；没有重复启动另一份并行构建。
- 续编译仍限制并行 2，剩余时间预算 13750 秒、根进程 working/private 各 8 GiB、运行物理空闲至少 8 GiB、D 盘至少 20 GiB，10 GB 独立 UBA 缓存。不以中间模块成功声称编辑器可运行。
- 小透明夹具准备脚本与像素检查器已完成 Python 语法检查。夹具包含 7 个透明、4 个不透明组件，使用真实 Engine Plane、普通/Nanite 两张独立地图；单层、三层叠加、翻面双面各与独立线性 source-over 参考面片比较。像素门槛仍是每通道最大差 ≤2，另检查参考面片确实区别于背景、透明组件的实际 proxy 数量；AVBOIT 激活仍须独立引擎日志和 GPU trace，不能由像素检查器代证。
- 续编译的 C++ 与链接全部完成，但末尾元数据子进程缺少 `.NET 10 System.Diagnostics.DiagnosticSource`，整个运行 exit 6，失败保留。源码 `EpicGames.Build/Unreal.cs` 固定解析 bundled Dotnet，`ActionGraphBuilder.CreateRecursiveAction` 使用该路径，因此外层完整 SDK 不会改变元数据子进程的宿主；这次失败不是 C++ 或 Renderer 编译错误。
- 实际 bundled `Microsoft.NETCore.App/10.0.7` 缺 123 个官方文件；本机旧 SDK 的同名文件 SHA1 不符，未混用。仅为这个运行时闭包选取官方包，18.786 MiB 压缩、32.275 MiB 展开，逐文件校验后发布。补跑确认为仅 2 项 WriteMetadata，18.3 秒、exit 0；编辑器、Renderer 与测试模块二进制身份已保存。
- `ShaderCompileWorker` 是另一个原生程序，编辑器动作清单不包含它。现已启动其 300 动作构建，并行仍为 2、1800 秒预算、相同内存/磁盘限制；尚未声称它构建通过或编辑器已能渲染。
- 小夹具像素检查还要求已知红/蓝参考面片保持正确主色，避免实际面片和参考面片都使用灰色待编译材质时互相匹配而误报通过。新增 `auditUeTransparencyMaps.py` 在真实 5.9 中重新打开复制地图，核对组件、Nanite 保留参数、材质与共同不透明输入；目前仅语法通过，尚未运行。
- **尚未完成**：5.9 启动、ShaderCompileWorker 可用性、真实夹具执行、5.9 模型资产重新审计、四组渲染质量和性能。四组性能执行数仍为 0；正式 MapZeta Worker、旧 Cesium 和旧 UE 项目未覆盖，没有提交或推送。

证据根为 `D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/`：`2026-11-11-minimal59-complete-build-plan/actions.json`、`2026-11-11-minimal59-runtime-ledger/`、`2026-11-11-minimal59-native-build/`、`2026-11-11-minimal59-native-build-resume/`。最后一目录的 `interruption.json` 和备份 UBT 日志保留异常中断；`build/run.json`、`build/stdout.log`、`build/memory.jsonl` 是续编译的真实状态来源。

元数据依赖失败与恢复：`2026-11-12-minimal59-dotnet-runtime/`、`2026-11-12-minimal59-native-metadata/`（含 `editorIdentity.json`）；后续程序：`2026-11-12-minimal59-shader-worker/`。首次续编译运行的 `build/run.json` 应保持失败，不能因后续两项成功而改写历史。

## 历史准备记录：原生构建前

本节记录准备阶段当时的未完成状态；已由文首和最终报告中的真实执行结果更新，原失败证据保留。

- Web 调度解锁已实测：同一原生分辨率空场景，默认浏览器/应用240为239.87提交FPS，默认浏览器/应用null为239.75，独立解除同步浏览器/应用null为1745.73。它是原生Worker回调和成功WebGPU提交的吞吐，不是物理扫描输出或中国尊成绩；仍有一次38.9ms长尾。详见[验证记录](webCadenceCeiling.md)。
- 独立5.9工程已建立在 `D:/aitmp/mapzeta-nanite/build/nanite/ueProject59`，8765个Config/Source/Content文件、1253835681字节与旧工程逐文件SHA256相同；只修改新副本uproject描述，不复制旧DLL、Intermediate、Saved或DDC。旧工程没有升级保存。
- 四组配置位于 `D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-11-transparency59-project/matrix.json`，明确标为未执行，仍需5.9新二进制、原生资产核查与透明正确性夹具。普通/Nanite两张复制地图各用于Method0与Method1。
- 启动器现在支持可选 `engineExecutable` 与入口 `oitMethod:0|1`；未提供引擎路径时仍使用原5.8入口。AVBOIT的NonNanite、Nanite、Method及固定质量在组件构建前通过启动ini设置。记录实际Build.version与编辑器SHA256，不再硬编码5.8为所有运行的身份。PowerShell语法检查与原5.8版本路径读取通过；5.9原生执行尚未验证。
- 官方依赖获取已经实际尝试：首段因改用本地精确复用而主动停止，续传段运行到1800秒预算仍未完成。匹配5.9官方预期内容后，从5.7只读来源复制71545文件/24.746GiB，从5.8只读来源再复制7140文件/2.868GiB；每个发布文件均校验读取与写入字节的SHA1，目标存在时不覆盖。
- 5.7的 `M_Default.uasset` 已被修改，未复用；5.8中一个同大小的 `UbaDetours.lib` 哈希不同，亦排除。首次复制的MAX_PATH失败及修复前脚本、第一次3分钟只读核验超时、所有下载中断/失败均保留，没有写成通过。
- 最终官方只读GitDependencies核验exit0：剩余24412个新增依赖、更新0、移除0；匹配当前manifest全部文件，仍需约4.480GiB完整压缩包、14.937GiB展开内容。无缓存复用时按完整包清单估算，实际续传行为以官方工具为准。5.9源码Git工作区仍干净；没有完整Setup、引擎编译或UE四组GPU测试。本轮停止追加下载，现有进度可继续使用。

最终核验及剩余清单：`D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-11-transparency59-final-preflight/remaining.json`。工程与后续入口：同级 `2026-11-11-transparency59-project/`；预检查、三份精确复制日志与源码快照：同级 `2026-11-11-transparency59-preflight-160635/`。只读核验前检查没有遗留incoming或临时manifest，不执行文件删除。正式Worker、旧Cesium、用户旧版引擎修改均未覆盖；没有提交或推送。

## 目标与边界

用户最终目标是九段中国尊、保留玻璃、主屏原生分辨率、HDR/TAA、正常簇 LOD，静止和移动达到 240 FPS。完全加载指固定轨迹所需细节驻留。先使用 03 段选择几何与透明合成路径，再逐段增加；不能用模型诊断代替完整场景验收。

本轮采用代码消融的两因素四组合设计：玻璃几何路径、透明合成路径。不同时改变合并粒度、材质、LOD 质量、分辨率或相机。保留历史失败，不修改正式 Worker、旧 Cesium 工程或既有 UE 5.8 资产。

## 第一阶段：同版本 UE 的四种方法

四组都在同一份 UE 5.9 Preview 构建中运行，不拿不同版本的 FPS 作为单因素收益。引擎源码：`D:/ue_code/UE_5.9-preview-source`，固定提交 `726c6b8ecaf688541ecab4dac2c4829a86afec84`。

| 方法 | 玻璃几何 | 合成 | 要回答的问题 |
| --- | --- | --- | --- |
| 普通网格＋默认透明 | 普通网格 | UE 常规排序与透明混合 | 当前兼容路径的成本和画面 |
| Nanite＋默认透明 | Nanite 簇 | Nanite 常规透明混合 | 固定合成算法，改变几何路径后有何变化 |
| 普通网格＋AVBOIT | 普通网格 | 自适应体素 OIT | 固定普通几何，改变合成后有何变化 |
| Nanite＋AVBOIT | Nanite 簇 | 同一 AVBOIT 配置 | 两者组合的实际成本、质量及交互 |

这里的默认透明不保证任意交叉玻璃的逐像素正确排序；Nanite 的簇 LOD 也不自动解决透明排序。AVBOIT 是近似算法，不能预先称为等价替代。

### 入口配置与激活证明

- 所有组都在进程初始化前设置 `r.Nanite.AllowTranslucency=1` 和 `r.Nanite.AllowTranslucentMaterials=1`；普通组的玻璃资产仍不启用 Nanite。后者默认 0，是实际材料审计/proxy 路由所需，漏设会回退普通几何。不能测量途中切换只读支持变量。
- 默认透明两组固定 `r.OIT.Method=0`；AVBOIT 两组固定 `r.OIT.Method=1`。
- AVBOIT 两组共同显式设置 `r.AVBOIT.Support=1`、`r.AVBOIT.Nanite=1`、`r.AVBOIT.NonNanite=1`。普通网格参与 AVBOIT 的开关默认是 0，漏设会造成无效对照。
- AVBOIT 首轮固定源码默认质量：PixelSize=8、PhysicalSlices=128、VirtualSlices=2048、Adaptive=1、RGB=1、MaxDistance=20000 cm、NaniteSWExtinction=2。它们不是旧 Web 的 32 层排序容量；不自动扫描这些参数。
- 固定 `r.OIT.SortedTriangles`，记录资产实际是否请求三角形排序，不另行作为本轮因素。
- 每组在预热后、计时前一次性审计有效配置、实际玻璃 Nanite proxy、材质和网格身份；禁止以开关回显代替实际路由证据。
- AVBOIT 源码对 debug-view shader 与 MSAA 有禁用条件。首轮使用真实 Unlit 材质并确认没有触发 debug-view 禁用；若旧测试启动参数导致回退，先修正夹具并保留失败记录。
- GPU 路由证据须看到实际 AVBOIT gather/extinction/resolve 或相应真实路径。既有 5.8 trace 没有独立 NaniteTranslucency 事件，不能用历史聚合事件补作本轮直接证据。
- OIT Method 切换会重建组件 render state；四组分别启动进程、在加载前冻结配置，计时窗口内不切换。

源码依据：`Engine/Source/Runtime/Renderer/Private/OIT/OIT.cpp`、`OIT/AVBOIT.cpp`、`Nanite/NaniteTranslucency.cpp`。5.9 常规透明与 extinction 的硬件光栅路径均根据 `TranslucencyBin.RasterPipeline.bIsTwoSided` 选择剔除状态；只证明源码处理已变化，不证明完整双面输出通过。

## 固定场景与有限预算

- 使用同一 03 段、173 个不透明组件与 24 个玻璃组件。所有不透明资产相同；只改变玻璃的几何路径。不将组件数写作 DrawCall 数。
- 玻璃原色、alpha=0.35、双面、原变换和源三角形保留。相同 Nanite 构建配置与目标边长尺度保持，`MaxPixelsPerEdge=1` 不解释为严格颜色误差界。
- 为 5.9 创建独立项目/资产副本，记录新旧输入 SHA 与实际构建版本；禁止升级保存冻结的 5.8 基线。
- 启动前查询主屏物理分辨率与刷新率，并核对实际输出尺寸。上次为 2560×1440、240 Hz，不能将其当作永久常量。
- 首轮是模型诊断：真实 Unlit 材质，关闭 AA/HDR，100% 渲染比例、无动态降质，VSync/帧率上限关闭。offscreen 游戏帧吞吐与物理显示呈现分开说明。最终 HDR/TAA 和完整场景另行验收。
- 固定次序：普通默认 → Nanite 默认 → Nanite AVBOIT → 普通 AVBOIT。每方法一个独立进程，各 10 秒静止预热＋20 秒静止、10 秒移动预热＋20 秒移动。每组最多 300 秒看门狗；不自动重跑失败、不因结果有利追加长测。
- 计时之后拍固定正面、侧面、背面与恢复视角；导入、编译、完整身份审计、截图和额外读回不计入测量窗口。四组使用一致的计时和 GPU 追踪配置，并说明诊断开销。
- 一次运行只能支持探索判断，不能证明长期尾延迟消失。若某组构建失败、路由回退或资产不完整，记录为无效/未执行，不进入性能排名。

### 质量门槛

1. 相同源几何、材质、双面和组件覆盖是前提，缺玻璃或少贡献不能换取性能通过。
2. 保留既有 RGBA 每通道最大差 ≤2 的成对图像检查，并报告变化像素、空间分布和原 PNG。超限仍记录为失败；AVBOIT 超限只能列为质量与性能权衡，不能改门槛后声称等价。
3. 普通排序不是唯一正确性真值。另准备小型已知颜色/alpha/深度的重叠、交叉及双面玻璃夹具，用独立逐像素 source-over 参考检查方向、漏面和层贡献；正确性夹具不参与中国尊 FPS。夹具未接通前不声称透明正确性通过。
4. 24 组件玻璃相对原 1664 组件仍有历史局部画面差异未通过。本轮内部对照不能关闭这项失败，也不据此直接采用合批资产为产品版本。

### 指标与判定

- 真实帧间隔：平均 FPS、p95/p99、最大间隔、≥25/50 ms 次数、原始帧数与时间戳；不能把 GPU 时间倒数当 FPS。
- CPU：Game/Render/RHI 线程及准备/提交成本，注明可用字段与缺测；并行阶段不相加。
- GPU：不透明/Nanite、透明收集或 extinction、合成/resolve、整体帧 GPU 时间；不能以整卡利用率替代每帧耗时。
- 资源：实际组件、可见簇/三角、全卡 GPU 负载、显存、进程内存、功率/温度/频率、错误与恢复。全卡采样包含其他进程，必须注明。
- 模型诊断数值门槛沿用平均 FPS ≥240、帧间隔 p95 ≤4.1667 ms，同时要求质量和实际路由检查。满足它仍不代表最终九段/HDR/TAA 通过。
- 固定合成的两组比较几何路径；固定几何的两组比较合成；组合效果不能由单项节省相加得到。

## 第二阶段：Web 的两种对照

Web 吞吐对照可使用独立 Chromium 解除同步模式与应用 `targetFrameRate:null`。本机原生分辨率空场景三窗口已确认实际 Worker rAF/queue.submit 能超过 240，详见[帧率上限验证](webCadenceCeiling.md)。该诊断不代表中国尊或新簇管线成绩，正常同步的最终产品门槛保持。

| 方法 | 几何 | 合成 | 当前状态 |
| --- | --- | --- | --- |
| 普通网格＋32 层链表 OIT | 普通网格/组件级剔除 | 场景级逐像素链表，统一排序与合成 | 旧工程有来源，MapZeta 尚未迁移 |
| 簇网格＋32 层链表 OIT | Nanite 式簇 LOD/簇剔除 | 与上一组同一 OIT 实现和预算 | 新簇管线与共享资产格式尚未实现 |

Web 两组以相同共享输入、Reverse-Z、双面与透明颜色合同作内部对照，不能直接拿 UE 的 native `.uasset` 冒充可流送的 Web 格式。32 层只是有界排序容量；全局节点池溢出或超层尾部近似必须报告，不能称为任意层精确排序。旧 RGBA8/baseColor 实现也不能直接宣称支持完整 HDR/PBR。

UE SortedPixels/MLAB（`r.OIT.Method=2`）另列备选，需 ROV 与项目 shader 设置；它不是旧 Web 的 32 层链表算法。首轮不增加 MLAB、三角排序开关扫参或玻璃合并格子实验。Web AVBOIT 移植亦不在当前已实现能力中。

## 环境准备、停止与回滚

- 计划建立时 5.9 只有干净源码，未有可运行 UnrealEditor；当前独立 5.9 构建已运行四组对照。准备阶段先核查 Win64 依赖与磁盘预算，不借用 5.8 DLL 冒充 5.9 修复。
- 不直接运行带附加系统安装的完整 Setup.bat。依赖准备使用官方 GitDependencies，先 dry-run；如出现移除项或本地修改冲突，保留记录并停止，遵守同盘安全回收规则。
- 下载线程/构建并行最多 2；单个 GPU 测量串行。入口整卡 GPU <60%、空闲物理内存 ≥16 GiB；运行中空闲 <8 GiB 或 UE working/private 任一超过 12 GiB 则停止本任务进程并保留失败。构建成本另外记录，不混入 FPS。
- 所有大产物和原始日志放在 `D:/aitmp/mapzeta-nanite`，不覆盖历史记录。先保存执行命令、配置、源/二进制/资产 SHA 与资源预算，再启动真实负载。
- 回滚为关闭本次独立测试进程、恢复调用旧版独立项目；不覆盖、reset 或清理用户修改，不替换正式 Worker，不提交或推送。

首轮完成四组或出现阻塞后，交付实测/静态判断/未运行清单。后续增加模型段数、HDR/TAA、共享格式与云端流送各有独立验收边界，不由本计划自动算完成。

## 已执行的环境预检查

2026-11-11，官方 GitDependencies 的 Win64 用途 dry-run 已 exit 0；排除目录和精确命令见证据的 launch.json。结果为新增 129,818 个依赖文件、更新 0、移除 0，耗时 16.75 秒、峰值 private 131.98 MiB。所选文件全部在当前 Commit.gitdeps.xml 中匹配，所需完整压缩包约 22.480 GiB，所选解压文件约 55.593 GiB。该估算不包含编译中间文件、PDB、DDC、项目副本；不是最终磁盘需求或实测下载量。

证据：`D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-11-transparency59-preflight-160635/` 的 `launch.json`、`summary.json`、`dependency-estimate.json` 及原始 stdout/stderr。引擎 Git 工作区检查仍干净。仅执行 dry-run 和清单尺寸统计；没有启动依赖传输、完整 Setup、编译或性能测试。目录中的 plan.md 是执行预检查前的冻结快照，当前文档追加本节作为结果记录。
