# 九段中国尊：UE 进程显存与资源分项

日期：2026-11-12。用户要求查清此前约 5 GiB 的具体显存占用。本次完成一次专用内存诊断，沿用已冻结九段场景、2560×1440、Unlit、HDR/AA 关闭、正常 Nanite 簇 LOD、不透明/MASK Nanite＋普通玻璃；不作为新的性能复测。

**结论：本轮 UE 进程专用显存约 1.56 GiB，宿主采样峰值 1597.24 MiB；此前约 5 GiB 是整卡统计，不能归属为九段模型独占。** 旧性能运行没有进程级显存记录，无法精确回溯当时每个后台进程的份额。本轮真实测得的进程值不冒充旧运行的历史测量。

## 进程统计

静止及环绕前分别预热 65 秒，环绕周期仍为 60 秒；在两个预热结束边界各查询一次 DXGI，并导出 RHI 资源清单。Windows WDDM 计数每约 2.8 秒一次（2 秒间隔加查询时间），NVIDIA 整卡统计为 1 Hz。所有数字采用 MiB＝1048576 字节，GiB＝1073741824 字节。

| 项目 | 静止快照 | 环绕后快照 |
| --- | ---: | ---: |
| UE 进程 WDDM DedicatedUsage | 1594.35 MiB | 1595.10 MiB |
| UE 进程 DXGI Local.CurrentUsage | 1589.98 MiB | 1590.73 MiB |
| UE 进程 WDDM SharedUsage／DXGI NonLocal.CurrentUsage | 139.19 MiB | 139.88 MiB |
| UE 进程 WDDM TotalCommitted | 1833.60 MiB | 1835.04 MiB |
| 同时刻整卡 WDDM DedicatedUsage | 3672.15 MiB | 3781.66 MiB |

- WDDM 与 DXGI 的值属于各自统计口径，采样时间也不完全相同，不能互相叠加。专用显存的两种值约差 4.4 MiB；不把这种差异归因到未经测量的具体驱动资源。
- 51 个 UE 进程 WDDM 样本中，DedicatedUsage 峰值 **1597.24 MiB（约 1.56 GiB）**；SharedUsage 峰值 **321.60 MiB**，包括启动阶段；两项峰值不保证同时发生。
- 同一物理 NVIDIA GPU 在 DXGI 中出现两个 LUID 别名，查询数值相同。分析只采用与 WDDM 计数器匹配的 `luid_0x00000000_0x0001326e_phys_0`，不重复相加；AMD 核显独立保留，UE 用量为零。
- 本轮启动前整卡 WDDM 专用显存 2020.15–2024.97 MiB；退出后五次采样 2064.65–2101.61 MiB，UE PID 已不在 GPU 进程计数中。后台占用确有变化，不能靠整卡前后相减得到精确的 UE 份额，也不能把退出后几十 MiB 差值直接认定为 UE 泄漏。

## 已识别的资源分项

以下是 **RHI 资源分配大小**，两个快照的长期资源分项相同。它们不是完整、互斥的物理显存分区：上传缓冲可能使用系统内存，瞬态资源可共享底层堆，不能将本表与进程总量相加。

| 资源 | RHI 大小 | 解释 |
| --- | ---: | --- |
| Nanite ClusterPageData 簇数据池 | **576.00 MiB** | 已提交量，512 MiB 流送池＋64 MiB 根数据分配；不代表池内每个字节都装有当前可见细节 |
| Nanite Hierarchy | 16.00 MiB | 持久层级数据缓冲 |
| Nanite HierarchyUpload 两份 | 32.00 MiB | 上传缓冲，不作为额外专用显存与总量相加 |
| Nanite 其他持久缓冲 | 2.37 MiB | 请求、材质、间接参数等 |
| 玻璃网格缓冲 | **32.61 MiB** | 用实际运行时 567 个玻璃组件的资产身份匹配 Owner，包含顶点、索引及编辑器线框索引；共享网格按实际资源列举 |
| 其余模型网格缓冲 | **78.77 MiB** | 包括不透明/MASK 的传统 fallback、属性及编辑器线框索引，不是逐帧 Nanite 源三角大小 |
| 持久 RenderTarget／Depth 纹理 | 75.81 MiB | 包括 offscreen 输出、引擎粒子附件等，不全是建筑材质纹理 |
| 其他持久纹理 | 54.52 MiB | 含引擎默认纹理、蓝噪声、环境贴图及 UAV 纹理等，不全属于模型 |
| 其他持久缓冲 | 50.32 MiB | 包括 GPUScene、PhysicsField 等 |

上表长期 RHI 资源合计 **918.41 MiB**。另有 bindless resource/sampler heap 统计合计约 **32.83 MiB**，单独保留，不能机械拼成完整的物理显存账本。

静止／环绕快照分别列出 151／162 个瞬态 RHI 资源，逻辑大小合计 **1375.51／1277.50 MiB**。其中包括候选簇、光栅 bin、可见簇、SceneColor/Depth/Velocity 等。它们可能存在底层别名及多帧资源保留，**不能把逻辑和当作新增的实际物理显存**。本轮未完整导出瞬态堆物理占用、空闲区及驱动开销的逐项归属，差额保持未分配，不用猜测填平。

### 防止三种错误读数

1. DXGI `CurrentReservation` 为 **5741.5 MiB**，这是进程的内存预留／工作集预算机制，**不是 CurrentUsage**，不能说 UE 实际用了 5.6 GiB。
2. `rhi.DumpMemory` 中 Reserved Buffer Committed 为 **595.75 MiB**，Uncommitted 为 **9644.25 MiB**。未提交部分只是保留虚拟资源范围，不是实际显存；该命令的简单 total 包含未提交项，不能直接采用。
3. 默认 `D3D12.DumpTrackedAllocations` 只覆盖部分资源，并将五个 reserved buffer 各按 **2048 MiB 虚拟大小**列出、标记 Resident。引擎实现明确尚未准确核算部分驻留资源，**其 10240 MiB 总和不代表物理显存**。相应 RHI buffer 实现则使用 `GetCommittedReservedResourceSize()` 导出已提交大小。

## 验证及边界

- 隔离工程位于 `D:/aitmp/mapzeta-nanite/.tmp/.build/nineVram/ueProject59`；源码维护副本和最小 diff 保存在证据目录。只增加两次快照，不改 Renderer、LOD、限帧、玻璃或分辨率。
- 原 Content 只读复用，构建及运行输出隔离；诊断后原性能输入 **2381 个文件全部 SHA256／大小一致**，包括原驱动和二进制。没有替换正式 Worker，没有提交或推送。
- 隔离模块构建两次均成功（第二次增加跳过软件适配器）。**只启动了一次 UE 显存诊断进程**，PID 38676，退出 0，未触发 12 GiB 内存或 240 秒保护。
- private 峰值 5995286528 字节，working set 峰值 4158767104 字节；运行中宿主空闲内存最低 28699832320 字节。它们是系统 RAM，不能混作显存。
- 实际玻璃路由仍为 567 个组件、0 个 Nanite proxy；与旧运行按网格身份逐项比较一致。新截图为实际 2560×1440，已查看整栋存在。
- 原有 FText 序列化 Smoke Test 错误仍存在。本轮未发现 DXGI device removed/hung/reset／GPU crash 标记，不宣称引擎零错误。
- 两次资源导出会干扰帧时间；生成的短采样文件仅供驱动流程完成，**不报告为新 FPS 或长尾验收**。
- HDR/TAA、产品光照、WebGPU、云端流送以及严格全轨迹细节驻留验收仍未运行。

## 证据与复现入口

证据根：`D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-nine-vram/`。

- `capture/static-dxgi.json`、`capture/moving-dxgi.json`：进程内 DXGI 原始查询，包含适配器身份及字节数。
- `wddm.jsonl`、`gpu.csv`：宿主原始进程／整卡记录，所有适配器均保留。
- `capture/engine.log`、`static-resources.csv`、`moving-resources.csv`：两组完整 RHI／D3D12 导出。
- `vram-summary.json`、`analyze-vram.py`：分项算法、边界说明和机器可读结果。分析命令：`python D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-nine-vram/analyze-vram.py`，只读原始数据并生成派生结果，不启动测试。
- `native-run/run.json`、`native-run/memory.jsonl`：实际启动参数、边界与退出结果；`build-run/`、`build-final-run/` 保留两个构建结果。
- `Source/`、`Config/`、`.uproject`、`diagnostic-source.diff`：可重建的隔离诊断源码及最小改动。
- `original-source-verification.json`：2381 个原始输入未改变。
- `run-diagnostic.ps1`、`sample-wddm.ps1`：已执行一次的采集入口。已有 capture 时入口拒绝重跑；本预算结束，不追加运行。

源码口径：`D3D12RHI/Private/D3D12Resources.h` 的 `FD3D12Buffer::GetResourceInfo`；`D3D12Adapter.cpp` 的 `DumpTrackedAllocationData`；`RHI/Private/RHI.cpp` 的 `DumpRHIMemory`／`RHIDumpResourceMemory`；`Engine/Private/Rendering/NaniteStreamingManager.cpp` 的簇池分配公式。引擎根为 `D:/ue_code/UE_5.9-preview-source`，commit `726c6b8ecaf688541ecab4dac2c4829a86afec84`。
