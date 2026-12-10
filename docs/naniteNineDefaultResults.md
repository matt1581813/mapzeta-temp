# 九段中国尊：Nanite 不透明＋普通玻璃首轮性能

2026-11-12。一次性能运行已完成，静止与移动各 30 秒。**本轮模型诊断数值线通过：静止 326.10 FPS，移动 310.95 FPS，两个窗口的 p95 均小于 4.1667 ms。** 全部九段存在，未通过删件、删玻璃或降低既定分辨率取得结果。

这是 UE 5.9 原生 offscreen 游戏帧吞吐；HDR/AA/光照关闭，正常 Nanite 簇 LOD。最终 HDR/TAA 完整场景、物理扫描输出、Web 管线及云端流送仍未验收。固定一次性能运行预算已结束，不自动追加复测。

## 条件与真实资产

- 引擎 `D:/ue_code/UE_5.9-preview-source`，commit `726c6b8ecaf688541ecab4dac2c4829a86afec84`。跟踪源码无 diff，仅 `.tmp/` 未跟踪。Renderer 与测试模块均为实际 5.9 构建。
- 独立工程 `D:/aitmp/mapzeta-nanite/build/nanite/ueProject59/MapZetaNaniteBench.uproject`；新地图 `/Game/Bench/NineDefault20261112Sequential`。
- bottom、top、01–07 共九段，组成一栋建筑；不是复制九座整栋中国尊。
- 原生重开审计得到 **3,218 个模型组件**：OPAQUE 1,314、MASK 1,337、BLEND 567。前两类启用 Nanite，保留源三角构建设置；玻璃是普通网格，`r.OIT.Method=0`。
- 运行时玻璃审计为 **567 个、0 个 Nanite proxy**。保留原 .35 透明度、双面、颜色和 MASK 截止值。顶部实际共享 701 个网格资产对应 1,702 个组件，未展开为重复几何资产。
- 原始源三角共 **147,527,994（含实例）**，该值不代表逐帧实际绘制三角数或显存大小。
- 主显示器实查：物理 **2560×1440 / 240 Hz**；系统逻辑 1707×960。实际 PNG 为 2560×1440。100% 渲染比例、无动态降质、VSync/帧率上限关闭。
- Unlit、HDR/AA/阴影关闭；Nanite `MaxPixelsPerEdge=1`、源保留比例 1、trim error 0、streaming pool 512 MB，禁用动态边长预算降质。
- 相机由真实导入后的整栋包围盒一次确定，半径约 1,009.8 米，焦点高度约 263.72 米；随后冻结。整栋视角和此前 03 段近景不同，不能把两次 FPS 直接解释为九段比单段更快。
- 每窗口前预热 65 秒；移动预热覆盖完整 60 秒环绕轨迹。预热、身份审计、截图、准备/导入和文件导出均不在计时窗口。

## 实测

FPS 来自原生 `OnBeginFrame` QPC 间隔；p95/p99/最大均为帧间隔，单位 ms。整卡 GPU/显存/功率为 1 Hz 采样，包含其他进程；不是单帧 GPU 耗时。

| 窗口 | 帧数 | FPS | p95 | p99 | 最大 | ≥25 / ≥50 ms | GPU 均值 / 最大 | 显存均值 / 最大 MiB | 功率均值 W |
| --- | ---: | ---: | ---: | ---: | ---: | --- | --- | --- | ---: |
| 静止 30 秒 | 9,784 | 326.10 | 3.491 | 3.747 | 4.551 | 0 / 0 | 51.47% / 58% | 5085.6 / 5093 | 66.68 |
| 移动 30 秒 | 9,329 | 310.95 | 3.700 | 4.059 | 25.946 | 1 / 0 | 48.57% / 51% | 5127.6 / 5133 | 65.24 |

两个窗口达到预定平均 FPS≥240、p95≤4.1667 ms 数值线。显示器物理扫描仍为 240 Hz；不把 offscreen 吞吐说成显示器每秒呈现 326 张。

性能进程正常退出 0，未触发预算；2 秒宿主采样的 private 峰值 **5.515 GiB**、working set 峰值 **3.812 GiB**。启动前整卡 GPU 15%。两个测量窗口中全卡利用率最大分别 58%/51%，并非 GPU 满载。

显存口径补充：上述约 5 GiB 为原运行的整卡量，无法精确回溯 UE 独占份额。后续一次隔离[显存专用诊断](naniteNineVramResults.md)得到 UE 进程 WDDM 专用显存静止 1594.35 MiB、环绕后 1595.10 MiB、采样峰值 1597.24 MiB；Nanite 簇池已提交 576 MiB。两次运行后台负载不同，不把后续值写成原性能运行的历史统计。

Web 体积补充：另一次只读[原生编码体积审计](naniteWebPayloadBaseline.md)得到 Nanite 根／流送块 2.528 GB，加打包层级／索引数组约 2.541 GB；不含普通玻璃、最终容器及外层压缩。编辑器资产约 1.858 GB 会漏算 DDC 中的流送数据，不能作为 Web 发布包大小。UE 吞吐通过不代表 Web 体积或流送已经验收。

移动唯一 ≥25 ms 事件位于样本索引 7,345（从 0 起）、累计结束时间约 23.7316 秒，间隔 25.9455 ms；原始样本和逐事件记录保留。没有 CPU/GC/CSwitch trace，不能把它认定为 GC、驱动或某个应用函数导致。本轮没有追加定位运行。

## GPU 路由与驻留证据边界

原始 `capture/gpu-routing.utrace` 约 255 MB。既有 5.8 UnrealInsights 只用作**分析工具**，实际测量 Renderer 为 5.9。对同一已保存 trace 的导出得到：

- `Nanite::DrawGeometry` 63,180 次，证明存在实际 Nanite GPU 几何执行；其全进程平均约 .4563 ms/事件，最大 1.1013 ms。
- `RenderTranslucency` 63,180 次，全进程平均约 .1795 ms/事件，最大 2.5966 ms。
- AVBOIT 事件为 0，和本轮默认透明配置一致。
- `Nanite::Transcode` 61 次，全进程最大 150.13 ms，包含启动/预热；最后一个结束于 trace 时间约 142.971 秒。

上述 scope 包含启动、预热、两个窗口与截图，不作为计时窗口专属平均值，不相加嵌套事件。不能声称整个 trace 无长 GPU 事件。GPU-only trace 也不足以唯一归因那次 25.9455 ms 间隔。

本轮采用正常簇 LOD，九段资产/组件和共享实例覆盖已核实。预热时间和已保存转码事件提供可检查的流送证据，但**未采集“未满足的细节请求/待发布 cut/驻留缺口”完整计数**，因此不把等待 65 秒直接等同于严格“所有轨迹需求均已驻留”门禁通过，也不保证近景贴近立面仍达相同 FPS。

## 必要的准备修正

原工程只有 03 段可复用，其余八段需要准备，合计成功执行 38 个有界原生导入批次；这不是 38 轮性能测试。

1. 顶部包含共享 primitive：准备工具新增显式实例保留，并在分批时保留多节点对同一网格的引用；实际源/输出逐三角核查覆盖所有实例。
2. 底部包含 uint16 索引：读取时保留合法索引宽度，输出前升为 uint32，再加顶点偏移，避免溢出。
3. 顶部源浮点旋转造成轻微非正交残差：共享节点显式编码为可导入 TRS，把引入位移计入原 **0.1 mm** 限额。八段实际最大位置误差约 **2.08e-6 米**，未放宽原门槛。九项相关测试通过。
4. UE 5.9 材质编译入口拒绝 NullRHI：首批失败保留，后续用真实 RHI/offscreen 准备，未跳过材质编译。
5. 底部一个 9,334,311 三角网格被 UE 估算需要 13,472 MB，实际 private 达 13,637,349,376 字节后触发原 12 GiB 保护。仅把它划为 38 个≤25 万三角的小网格、3 个最大约 122.7 MiB 的导入文件。读回每个三角的位置/法线位值、顺序、材质、变换全部一致；两个专项测试通过。总组件从 3,181 增至 3,218，但源三角数未减少。独立 Nanite 网格改变了簇/LOD 组织，不宣称产品逐像素等价。
6. 首次整栋组装同时排队约 2,008 个静态网格，private 达 13,645,922,304 字节，被同一保护停止。组装阶段补上编译并发 2，并逐个声明的子地图等待编译、释放已无引用的编辑器临时对象；仍保留所有活跃场景资产。新组装正常退出 0，private 峰值 **9.35 GiB**。未抬高 UE 的 12 GiB 上限。

其他准备脚本的参数名、UTF-8 恢复读取和既有空目录处理错误均保留原日志；未改写失败运行。主机内存不足时确实没有启动 UE；两次批间 GPU 门槛暂停也有记录，后来改为批前有界等待，阈值保持 60%。

源码改动仅在 `tools/nanite/prepareChinaZunGeometry.py`、`splitPreparedGlb.py`、相关测试，以及新增 `splitLargePreparedPrimitive.py` 与专项测试。正式 MapZeta Worker/Renderer、旧 Cesium、旧 UE 工程和引擎 C++ 未修改；没有提交或推送。

## 未通过与未运行

- 每次引擎启动仍有同一条 `FText` 内存序列化 Smoke Test 失败，性能捕获原样保留；本轮不是引擎零错误验收。未发现测量中的新增 DXGI device lost/hung 或材质编译失败。
- 历史 03 段玻璃合并的局部画面差异未关闭；大网格独立簇之间的完整图像等价未验收。普通透明对任意交叉玻璃的正确性也未保证。
- HDR/TAA、地球/影像/天气/GI 全场景、物理呈现、WebGPU/移动设备、HTTP 流送及 UE/Web 共享格式未测试。
- 单次两个 30 秒窗口不证明长期长尾消失；未做新的 10 分钟长测、129 层测试、参数扫描或新的性能配对。
- 未重新执行整个 MapZeta 回归/TypeScript 构建，因正式 TS/WGSL 没有修改；只运行本轮直接相关的 Python 几何测试、实际原生准备/重开审计和这一轮性能流程。

## 证据、命令与恢复

证据根：`D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-nine-default/`。

- `capture/summary.json`、`static-ticks.csv`、`moving-ticks.csv`、`gpu.csv`、`environment.json`、`engine.log`、`routing-audit.json`、原 trace 和正/侧/背 PNG。
- `nine-native-audit.json`、`assembly-preparation.json`、`queue-bounded.json` 和全部导入报告。
- `performance-source-identity.json`：绑定实际原生地图、网格、材质、引擎/Renderer、驱动模块和配置，共 **2,381 文件**；运行后 `performance-source-verification.json` 的 `sourceFilesChanged=[]`。
- `source-geometry-summary.json`、`assets/bottom-large-chunks/manifest.json`、`long-tail-events.json`、`gpu-route-summary.json`。
- `performance-run/run.json`、`assembly-sequential-run/run.json` 和逐 2 秒 `memory.jsonl`；所有失败的原 run.json 独立保留。
- GPU 导出初次 2 GiB 分析预算不足，原失败保留；同一 trace 在独立 4 GiB 分析预算下正常导出，峰值约 2.24 GiB。此操作只读已有 trace，没有重跑场景。

实际验证命令（工作目录 `C:/gitcode/web/mapzeta`）：

```powershell
python tools/nanite/testPrepareChinaZunGeometry.py
python tools/nanite/testSplitLargePreparedPrimitive.py
```

场景入口由证据中的 `run-imports.ps1`、`assemble-and-audit.py`、`run-after-imports.ps1` 驱动；真实引擎参数与退出码均在各 `run.json`。`runUeNaniteBenchmark.ps1 -Configuration <证据根>/performance.config.json` 已运行，输出目录不可覆盖，本轮预算不允许直接重跑。汇总为 `python tools/nanite/summarizeUeNaniteBenchmark.py <证据根>/capture`。

恢复：正式 Worker 无需回滚；三份原准备工具在证据 `reference/`。新增地图/资产使用独立包路径，旧 03 和旧工程保留；拒绝输出、失败导入、两次内存停止及原始 trace 都未删除。需要回收时另按用户的同盘安全回收流程处理，不在本轮清理。
