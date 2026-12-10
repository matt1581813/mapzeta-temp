# 中国尊九段半透明 Nanite 验收

## TAA 停稳玻璃覆盖标记（2026-12-04）

正式 Scene Worker 在 OIT 颜色合成时复用 TAA 的 RG16F 运动附件。只有当前无抖动视图、投影与上一张成功提交的有效历史相同，才在可见且有透明颜色贡献的像素写入现有覆盖标记。其余像素保留不透明物体运动。此策略共用现有合成 pass 和 TAA 的八相位采样。移动时沿用颜色合成，首个离开停稳状态的帧仍能识别上一帧的透明历史。

先试过在所有帧写覆盖标记。TAA 对运动中没有单一前驱的多层透明颜色拒用历史，这使环绕时的幕墙和楼冠更容易闪。三种 Web 路径和既有 UE 参考使用同一相机轨迹，幕墙共同采样点 6,075 个，楼冠 5,055 个。表内为重投影后 8 位亮度波动 P95，数值越低越稳。移动结果含窗框遮挡与重采样变化。每条 Web 路径实测 288 个输出帧，UE 为前次主视口的 288 帧。[配对统计](<D:/aitmp/mapzeta-nanite/glass-temporal-coverage-1796369380882/settled/paired.json>)、[既有 UE 原始样本](<D:/aitmp/mapzeta-nanite/facade-release-1796366601695/ue2/pixel-frames.csv>)。

| 区域和动作 | 原 Web | 全程标记 | 正式版停稳标记 | UE |
| --- | ---: | ---: | ---: | ---: |
| 幕墙拉近 | 10.79 | 15.64 | 10.90 | 6.50 |
| 幕墙环绕 | 5.66 | 11.81 | 5.66 | 1.35 |
| 幕墙停稳 | 3.96 | 1.00 | 1.00 | 1.43 |
| 楼冠拉近 | 13.80 | 19.06 | 13.98 | 8.66 |
| 楼冠环绕 | 6.78 | 13.99 | 6.78 | 1.56 |
| 楼冠停稳 | 4.56 | 1.00 | 1.00 | 1.53 |

九段实景的 GPU 运动附件在同一帧的 OIT 合成前后分别读回中央 512×64 区域。SDR + TAA 与 Unreal HDR + TAA 的停稳帧各写入 11,326、11,312 个标记，修改像素数恰好等于新增标记数。移动帧前后逐像素一致，关闭 TAA 后没有运动附件，再次开启得到 11,413 个标记。近景共同玻璃内部相对 UE 的静态平均绝对通道差从 2.47 变为 2.44/255。[正式附件读回](<D:/aitmp/mapzeta-nanite/glass-temporal-coverage-1796369380882/attachment/new-result.json>)、[同掩模颜色统计](<D:/aitmp/mapzeta-nanite/glass-temporal-coverage-1796369380882/static.json>)。

2560×1440、240 FPS 上限、每项一个 6 秒窗口，按 Scene Worker 提交帧计数，GPU 为整卡均值。Unreal HDR + TAA 静止、环绕、缩放分别为 240.0、240.0、238.0 FPS，P99 为 4.8、6.0、6.5 ms，GPU 为 50.7%、55.3%、57.8%。上一版缩放 235.5 FPS、7.7 ms、54.5%，两次单轮测量不足以推断覆盖标记单独带来的帧时或 GPU 成本。SDR 关闭 TAA 分别为 239.2、239.7、239.0 FPS。[性能采样](<D:/aitmp/mapzeta-nanite/glass-temporal-coverage-1796369380882/settled/perf/new-result.json>)、[上一版对照](<D:/aitmp/mapzeta-nanite/facade-release-1796366601695/perf/new-result.json>)。

构建、四个 TypeScript 工程、40 项时序测试、原生 temporalResolve 和 temporalCoverage 验收、修改文件的静态检查均通过。当前结果支持收录停稳策略。运动中的多层玻璃历史重投影仍是与 UE 的主要画质差异之一。[测试记录](<D:/aitmp/mapzeta-nanite/glass-temporal-coverage-1796369380882/unit.log>)、[原生覆盖回归](<D:/aitmp/mapzeta-nanite/glass-temporal-coverage-1796369380882/coverage.log>)。

## 正式幕墙材质、默认模型曝光与 UE 连续帧对照（2026-12-04）

九段从原 GLB 重新构建。中国尊生产脚本只对名为“玻璃”的 BLEND 材质写入 UE 幕墙的不透明度 0.35。与上一版逐文件读取比较，9 份首包的差异仅限 663 行材质的不透明度，其他 11,396 个瓦片文件逐字节一致。59,284 个源 primitive ID 全部保留，最细层逐 ID 的三角数一致。九段均在正式 Viewer 中加载，性能采样期间所在的完整会话记录了 2,026 个 HTTP 206、28 个 HTTP 200 和零失败请求。[新版清单](<C:/gitcode/rustcode/组件/模型/model-lod/testcase/china-zun/mztt/cluster-glass-ue035-20261204/tiles/manifest.json>)、[逐段回读](<D:/aitmp/mapzeta-nanite/facade-release-1796366601695/asset-check.json>)。

当 Viewer 以 `globe:false` 创建，且未配置环境及 Unreal 曝光参数时，初始化采用单位曝光。启动后再打开 Unreal HDR 也沿用该值。原物理相机 F4、1/60 秒、ISO 100 和 +1 EV 会把单位范围的模型颜色乘以约 1/480。显式曝光参数、初始化时带地球或环境的场景沿用原配置语义。该选择发生在创建 Viewer 时，运行期间切换到物理照明场景时可通过 `scene.updateHdrConfiguration` 设置对应相机。[Viewer 配置入口](<C:/gitcode/web/mapzeta/src/main/Viewer.ts:147>)。

正式版本与既有 UE 同视角近景截图中，20,281 个共同玻璃内部像素的 RGB 中位数分别为 (180,206,213) 与 (184,207,214)，平均绝对通道差为 2.41/255。两者都启用 HDR 色调映射与 TAA，截图为 SDR 最终输出。[静态截图](<D:/aitmp/mapzeta-nanite/facade-release-1796366601695/glass-compare.png>)、[像素统计](<D:/aitmp/mapzeta-nanite/facade-release-1796366601695/comparison.json>)。

连续帧取自 Web 最终 GPU 呈现纹理和 UE 游戏主视口后缓冲。2560×1440，水平视场 60°，60 FPS 目标，各采 288 帧。分别以立面和楼冠为中心，从 1,200 米拉近至 586 米，绕转 ±0.72° 后停稳。每条轨迹 144 个连续提交帧，采样中央 512 像素宽、全高条带，每轴步长 4。UE 实际报告 567 个半透明 Nanite 代理。按最近玻璃表面重投影后，对共同可见的玻璃采样点统计当前像素亮度与前后帧平均值之差。指标含窗框遮挡、重采样与透明表面变化，单位为 8 位亮度级。[连续帧与固定采样诊断](<D:/aitmp/mapzeta-nanite/facade-release-1796366601695/paired.json>)、[UE 帧序列](<D:/aitmp/mapzeta-nanite/facade-release-1796366601695/ue2/pixel-frames.csv>)。

| 区域与方法 | 拉近 P95 | 环绕 P95 | 停稳 P95 |
| --- | ---: | ---: | ---: |
| 幕墙，正式 Web | 10.72 | 5.57 | 3.88 |
| 幕墙，UE | 6.50 | 1.35 | 1.43 |
| 楼冠，正式 Web | 13.75 | 6.70 | 4.38 |
| 楼冠，UE | 8.67 | 1.56 | 1.50 |
| 楼冠，Web 诊断，仅固定 TAA 投影采样相位 | 17.97 | 4.21 | 1.00 |

固定采样显著减少停稳波动，同时使拉近指标变差。正式渲染继续使用八相位。当前簇玻璃的 OIT 合成只输出颜色。TAA 的已有着色器可读取透明覆盖标记，这条合成路径尚未写入该标记。标记对画质的独立贡献仍待验证，下一项对照可仅接入覆盖信息，沿同轨迹复测玻璃、窗框和楼冠。[玻璃合成输出](<C:/gitcode/web/mapzeta/src/render/features/virtualGeometry/shaders/nativeGlassResolve.wgsl:12>)、[TAA 覆盖判定](<C:/gitcode/web/mapzeta/src/render/features/temporalReconstruction/shaders/temporalResolve.wgsl:144>)。

| 九段正式 Viewer，6 秒窗口 | FPS | 帧间隔 P99 | 整卡 GPU 均值 |
| --- | ---: | ---: | ---: |
| SDR 静止 | 239.5 | 4.6 ms | 43.0% |
| SDR 环绕 | 239.8 | 6.5 ms | 44.0% |
| SDR 缩放 | 238.0 | 6.7 ms | 44.8% |
| Unreal HDR + TAA 静止 | 239.5 | 4.9 ms | 56.8% |
| Unreal HDR + TAA 环绕 | 240.0 | 6.1 ms | 53.8% |
| Unreal HDR + TAA 缩放 | 235.5 | 7.7 ms | 54.5% |

性能使用原生分辨率和同一轨迹，240 FPS 上限，按 Scene Worker 实际提交统计，与画质回读分次运行。上一版 HDR + TAA 缩放为 237.6 FPS、P99 6.8 ms、整卡 GPU 60.3%，但当时使用过暗的物理曝光。每项一组，当前数据不足以把差值归因于某个着色器。[正式性能记录](<D:/aitmp/mapzeta-nanite/facade-release-1796366601695/perf/new-result.json>)。

构建、TypeScript、修改文件的 ESLint 和 Prettier、日月集成及 TAA 光度测试通过。天空太阳场景的修正前后对照保留物理曝光，固定显示抖动相位后，SDR 和 HDR 图逐像素一致。HDR + TAA 的八帧循环按最接近相位匹配后，共 294,912 个像素样本中有 77 个不同，最大通道差 30/255。原二十层环境回归的 Unreal 关闭 TAA 后 PNG 全等断言失败，最大差 1/255。仅在测试进程固定显示抖动相位后，该组原有断言全部通过。UE 首次后缓冲格式未通过夹具要求，调整到 8 位后完整录得 288 帧，UE 在保存后关闭离屏窗口时发生 Slate 异常。保留两次日志。[天空太阳输出](<D:/aitmp/mapzeta-nanite/facade-release-1796366601695/sky-cycle/results.json>)、[固定显示相位的环境回归](<D:/aitmp/mapzeta-nanite/facade-release-1796366601695/env-fixed/results.json>)、[UE 日志](<D:/aitmp/mapzeta-nanite/facade-release-1796366601695/ue2/engine.log>)。

## UE 画面对照与曝光修正（2026-12-04）

此前 HDR/TAA 的提交、帧率和细节簇统计只验证绘制路径。复核 Unreal HDR 默认配置的近景 PNG 时，三通道最大值仅为 1/255；该模型的默认曝光画面尚未通过。只关闭物理相机曝光后，最大值升到 238/255。固定曝光、相同视角下，UE 材质实际 Opacity 为 0.35，Web 普通玻璃和新版簇玻璃均沿用底座的 0.851。临时将 Web 玻璃调到 0.35，HDR 色调映射到 SDR 输出后的共同玻璃内部平均通道差由 51.59 降到 2.38（满量程 255）。正式资产和默认设置均未变更。[画面与运动对照](<D:/aitmp/mapzeta-nanite/current-glass-ue-visual-1796365858297/report.md>)、[性能对照](<D:/aitmp/mapzeta-nanite/glass-zoom-opt-1796364256882/report.md>)。

## 后续缩放性能验收（2026-12-04）

九段同轨迹、2560×1440、240 FPS 上限。正式 Viewer 复用玻璃簇的间接绘制命令，并在共享几何池中提前排除受保护页之间放不下的请求。原 LRU 顺序、细节阈值和池预算保持一致。SDR 缩放由 180.1 升至 238.2 FPS，P99 由 24.9 降至 6.7 ms。Unreal HDR + TAA 缩放由 173.7 升至 237.6 FPS，P99 由 31.9 降至 6.8 ms。同日普通玻璃对照分别为 238.8 和 237.5 FPS。HDR + TAA 缩放仍有 GPU 成本差距，整卡均值普通玻璃约 40%，当前半透明 Nanite 约 60%。每项为 6 秒采样窗口。[性能对照及证据目录](<D:/aitmp/mapzeta-nanite/glass-zoom-opt-1796364256882/report.md>)。

## 首次功能验收

2026-12-04。MapZeta 的正式 `scene.models.add`、Resource Worker 和 Scene Worker 加载了单独导出的九段 MZTT。玻璃材质与几何存储类型独立，已有普通索引玻璃仍可加载。新资产的每一项 BLEND 放置均指向原生簇几何。测试逐项检查了二进制材质引用和几何行。

## 资产

| 段 | 玻璃几何 | 玻璃放置 | 玻璃几何页（含根页） | 源 primitive ID |
| --- | ---: | ---: | ---: | ---: |
| 底座 | 2 | 2 | 34 | 8 |
| 01 | 48 | 48 | 64 | 5,784 |
| 02 | 40 | 40 | 64 | 5,545 |
| 03 | 32 | 32 | 64 | 6,766 |
| 04 | 32 | 32 | 64 | 6,742 |
| 05 | 40 | 40 | 80 | 7,711 |
| 06 | 40 | 40 | 72 | 6,646 |
| 07 | 48 | 48 | 80 | 7,600 |
| 冠部 | 212 | 381 | 260 | 12,482 |
| 合计 | 494 | 663 | 782 | 59,284 |

同一份几何可供多个放置使用。简单玻璃可只有根页。九段最细层的源 ID 全部可回读，各 ID 的最细层三角数与输入一致。这里验证的是资产回读。九段 tiles 目录共 4,679,106,405 字节，原 vertex-feature 版本为 4,795,220,043 字节，这些是整套发布文件的磁盘字节数。[新版清单](<C:/gitcode/rustcode/组件/模型/model-lod/testcase/china-zun/mztt/cluster-glass-20261204/tiles/manifest.json>)、[逐段结果](<D:/aitmp/mapzeta-nanite/cluster-glass-1796361986094/nine-verified.json>)。

生产入口以 organized/unified-20261203 的九段 GLB 为源，使用现有 UE FeatureBake 命令行、Nanite 中间格式工具、meshopt 和 Rust MZFT 2 写入工具。它将源标识按每个几何至多 64 个材质槽交给 UE 构簇，在 MZTT 材质表写回原材质 alpha 和双面标志。八段复用已烘焙的不透明数据，底座整体重建。另机重建需要提供脚本引用的 UE 可执行文件、冻结工具和旧烘焙输入。用新的工作和输出目录执行 `python buildClusterGlass.py <work> <output>`。静态站将输出中的 tiles 作为根目录，并提供 HTTP Range。[资产生产入口](<C:/gitcode/rustcode/组件/模型/model-lod/tools/nanite/buildClusterGlass.py>)。

## 实际绘制

根页先提供覆盖，拉近时按视角流送细节页。Scene Worker 把 GPU 选中的簇按材质和绕序分开提交。在不透明颜色、Reverse-Z 深度已写入后，玻璃读取深度，将可见半透明片元写入场景共享链表，再按深度合成到当前颜色目标，随后执行 HDR/TAA 后处理。索引绘制过渡期间沿用同一半透明合成。该实现保留 32 个排序槽位，超出的远层合并。全屏节点池还有独立硬上限，耗尽后后续片元会丢弃。2560×1440 本机上限为 800 万个 16 字节节点，另有每像素 4 字节链表头，共约 136 MiB，不代表整卡占用。玻璃不写不透明深度和运动矢量。是否采用 UE AVBOIT 可以独立评估。[正式通道调用](<C:/gitcode/web/mapzeta/src/render/gpu/WebGPUBackend.ts:958>)、[透明通道](<C:/gitcode/web/mapzeta/src/render/features/virtualGeometry/NativeGlassOit.ts>)。

## 真实 Viewer

Chrome 原生 WebGPU 离屏，2560×1440，九段同场，远景 12 km，同一方向拉近至约 586 m。使用正式 Viewer 构建。夹具只在采样时从 GPU 读回透明片元分配计数，并在隐藏时记录实际缓冲销毁。表内为各姿态的单次采样。

| 状态 | 所有细节簇 | 玻璃细节簇 | 已接入 GPU 细节路径的玻璃组件 | 通过深度测试的玻璃片元 |
| --- | ---: | ---: | ---: | ---: |
| SDR 远景 | 52 | 0 | 0 | 1,973 |
| SDR 拉近 | 12,751 | 2,691 | 170 | 513,568 |
| SDR 退回 | 52 | 0 | 0 | 1,973 |
| HDR + TAA 再次拉近 | 12,720 | 2,671 | 170 | 512,826 |

九段均返回 ready。观察到 1,686 次有效 Range（HTTP 206）和 28 次 HTTP 200，失败 URL 为零，浏览器和 Viewer 报错均为零。HDR 与 TAA 的活动配置已核实。隐藏全部九段后实测透明缓冲释放。普通玻璃对照也用原九段资产在同一 Viewer 完成。此轮覆盖功能、流送和画面输出，未测 240 FPS、运动闪烁或与 UE 的 GPU 耗时差。[浏览器结果](<D:/aitmp/mapzeta-nanite/cluster-glass-1796361986094/realNine/realNine-result.json>)、[网络记录](<D:/aitmp/mapzeta-nanite/cluster-glass-1796361986094/realNine/realNine-network.json>)、[同视角对比](<D:/aitmp/mapzeta-nanite/cluster-glass-1796361986094/nine-glass-comparison.png>)、[HDR/TAA 近景原图](<D:/aitmp/mapzeta-nanite/cluster-glass-1796361986094/realNine/hdr-taa.png>)。

## 回归及证据来源

修改涉及的 TypeScript 工程、构建和 ESLint 通过，147 个 WGSL 文件通过保留字检查，透明通道也经真实浏览器 GPU 管线执行。可独立运行的 67 项针对性测试全部通过，包含材质从簇绘制切换到索引范围绘制时仍保持半透明和双面状态。另有两个历史测试文件依赖缺失的 naniteWebFull03Data/catalog.json，未完成这两组回归。[最终检查](<D:/aitmp/mapzeta-nanite/cluster-glass-1796361986094/final-verified.log>)、[历史夹具失败记录](<D:/aitmp/mapzeta-nanite/cluster-glass-1796361986094/unit.log>)。

首次启动旧夹具时覆盖了旧验收目录中的 viewer-result.json 和 viewer-network.json。已用原资产重测，恢复的两份 JSON 已标明重测来源，原始 JSON 时间序列无法还原。原截图和 Feature ID 记录保留。本次新版验收使用独立路径。[旧结果重测说明](<D:/aitmp/mapzeta-nanite/mzft2-viewer-1796295286911/viewer-json-replay.md>)。
