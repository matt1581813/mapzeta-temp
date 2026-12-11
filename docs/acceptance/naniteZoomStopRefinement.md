# 九段中国尊缩放停稳后的细化与簇身份验收

2026-12-10。真实 WebGPU Viewer、九段中国尊、NVIDIA 硬件加速、Unreal HDR、TAA。两轮原版和两轮修正版使用独立的 Chrome 配置，按塔冠、接缝、下部侧面的顺序拉近。下部侧面最终位置与方向在四轮中逐分量相同。ID 读回和预算归因仅用于验收；测试读回没有进入交付的 Worker。

## 两轮为什么选出不同的簇

先前两轮只保存了绘制计数。这次保留同一版 Worker 和轨迹补采两轮。先记录交互松手画面，再以普通定位重设同一姿态，比较已经让细化继续后的原版参考帧。以模型、组件、粗根或细节目录、页号、页内簇号标识几何；分别读回 GPU 候选列表、实际绘制列表，并按实际提交的索引范围还原 CPU 回退绘制。物理 BANK 地址转换为源 ID 后比较。页数按组件实例计。

| 原版下部侧面 | 第一次 | 第二次 |
| --- | ---: | ---: |
| 已注册细节组件，其中由 GPU 选簇 | 296 / 281 | 296 / 281 |
| 当前视角请求页 | 1,058 | 1,058 |
| 已驻留细节页 | 919 | 918 |
| 已请求且尚未驻留 | 139 | 140 |
| GPU 不透明候选簇 | 14,650 | 14,794 |
| GPU 实绘不透明簇 | 10,665 | 9,413 |

两轮请求的页 ID 和 GPU 负责的组件 ID 完全相同。驻留集合有 883 页相同，36 页只在第一轮、35 页只在第二轮。将 GPU 候选与索引回退合并后，只有第一轮有的簇为 1,468，只有第二轮有的为 1,513。其中分别有 1,467 和 1,512 个属于驻留页发生变化的组件。剩余两个粗根候选样本的差异未进一步归因。遮挡还会改变最终实绘数量，因此只用实绘总数不能判断选簇原因。[驻留、候选和实绘的逐 ID 差集](D:/aitmp/mapzeta-nanite/lower-cut-ids-20261210-131000/old-id-diff.json)

**只改变驻留页即可重现组件 29 的选簇结果。** 中国尊 `01-1` 的组件 29 在第一轮有页 0–3，第二轮有页 0–7。固定目录、模型变换、相机、分辨率与误差阈值，用两个新建的生产选簇器分别输入这两组就绪页。输出为 102 簇 / 10,577 三角形和 201 簇 / 23,635 三角形，各自逐 ID 匹配对应旧轮的 GPU 候选。例如第一轮选了页 1 的簇 89，第二轮选了页 4 的簇 12。[页掩码重放](D:/aitmp/mapzeta-nanite/lower-cut-ids-20261210-131000/fixed-a/replay.json)

**共享池的限制来自可连续分配的顶点范围。** 修正版第二轮的近景仍有 138 个目标页未能安装；这些页所需的顶点为 14,005–16,962。共享几何池开放的 14 个 BANK 中，最大可回收连续顶点范围为 13,894。已用的 2,185 个槽位当时全部有引用，槽位总上限为 4,096；按同一时刻的物理索引余量与紧凑索引配额检查，没有页单独被这两项卡住。实际预约失败来自共享池。实际就绪的子组因而可以随各组件的预约先后而异；未安装完整子组的父簇保留覆盖。该统计描述此机位与预算。[共享池实测](D:/aitmp/mapzeta-nanite/lower-cut-ids-20261210-131000/fixed-b/held3-ids.json) · [整组预约与淘汰](../../src/render/features/virtualGeometry/NativeGeometryPool.ts) · [组依赖和父簇更新](../../src/render/features/virtualGeometry/NativeLodState.ts)

## 正式 Worker 改动

交互停止后，Scene Worker 继续根据最后的无抖动相机准备当前所需的细节。相机姿态、投影和尺寸稳定时继续复用视锥和选择数据；只有就绪信息等真实输入变化时才更新选簇，保留原有的完整组依赖、父簇覆盖与提交确认。一个迟到的可见瓦片也可在当前相机的下一帧提交。共享池需要为可见根页让位时，允许释放仍在短期保留范围内的视锥外组件。页预算维持原设置。[瓦片准备](../../src/render/features/virtualGeometry/mztt/TileGpuResidency.ts) · [细节选簇与发布](../../src/render/features/virtualGeometry/mztt/MzttGpuDetailRaster.ts) · [相机接口](../publicApi.md)

## 修正结果

| 同一下部侧面，松手后保持相机不动 | 第一轮 | 第二轮 |
| --- | ---: | ---: |
| 实绘不透明簇，首个静止样本 → 稳态 | 2,336 → 9,376 | 2,431 → 9,487 |
| 实绘不透明三角形 | 167,433 → 942,366 | 174,297 → 943,736 |
| 实绘玻璃簇 | 663 → 1,597 | 675 → 1,597 |
| 实绘玻璃三角形 | 52,939 → 154,022 | 55,329 → 154,022 |
| 91 个静止 GPU 帧样本中末尾计数一致 | 45 帧 | 44 帧 |
| 从首个静止样本到上述稳定段 | 2.29 秒 | 2.35 秒 |
| 稳态仍缺的目标页 | 150 | 138 |

每轮同一近景的三个独立 GPU 读回中，已驻留页、候选簇、实绘簇和实际索引回退簇 ID 均相同。第二轮加强核验中，近景和拉回 1,400 米后的机位各取 13 份完整身份快照，每份逐项比较页、GPU 候选、实绘、索引回退与三角数。每组分别跨 21 个提交间隔，相邻快照间隔 1–2 帧，均无变化。1,400 米处两轮均满足当前视角所请求的 658 页，缺页数为零。合并两条绘制路径后，两轮的候选也都是完全相同的 23,908 个簇；各自稳定后的实绘集合仍有跨轮差异。候选和遮挡后的实绘应分开验收。

用于统计相邻计数的上限为 20 FPS；逐 ID 加强核验暂时降到 4 FPS。本次未测性能。HUD 表中的不透明和玻璃数来自 GPU 簇绘制统计，另行核验的索引回退未加到这四个 HUD 数值中。[汇总与跨帧断言](D:/aitmp/mapzeta-nanite/lower-cut-ids-20261210-131000/verification.json) · [近景逐 ID 检查](D:/aitmp/mapzeta-nanite/lower-cut-ids-20261210-131000/fixed-b/near-adjacent.json) · [零缺页逐 ID 检查](D:/aitmp/mapzeta-nanite/lower-cut-ids-20261210-131000/fixed-b/ready-adjacent.json) · [实测画面](D:/aitmp/mapzeta-nanite/lower-cut-ids-20261210-131000/fixed-b/lower-stop.png)

构建、TypeScript 和改动文件 ESLint 通过。项目单测 2,035/2,040 通过；五项失败涉及旧 Shader 缓存摘要断言两项、缓存协议版本、HDR 参考值和缺失的天气权重样本。额外选取的 Nanite 测试通过 70 项，两个历史测试文件因缺失 `naniteWebFull03Data/catalog.json` 未执行其用例。原版第一次加探针时夹具语法错误，未进入轨迹，保留失败记录。上述两轮原版与两轮修正均完成九段 Viewer 检查。[项目单测日志](D:/aitmp/mapzeta-nanite/lower-cut-ids-20261210-131000/project-unit.out) · [额外测试日志](D:/aitmp/mapzeta-nanite/lower-cut-ids-20261210-131000/unit.log) · [构建](D:/aitmp/mapzeta-nanite/lower-cut-ids-20261210-131000/build-final.log)


## 下部侧面共享几何池按视角需求扩容

2026-12-10。九段中国尊沿塔冠、接缝、下部侧面的既有轨迹运行。真实 Chrome 使用 NVIDIA WebGPU、UE HDR 和 TAA。最终机位的位置、朝向、上方向及 1,058 个目标页 ID 与旧对照逐项相同。验收探针只读取状态和记录分配事件，测试没有注入额外注册额度。20 FPS 用于采样，本次验收容量与静止稳定性。

| 实测条件 | 稳态物理 BANK | 当前视角就绪 / 请求页 | 缺页 |
|---|---:|---:|---:|
| 旧版默认额度 | 14 | 919 / 1,058 | 139 |
| 旧版手工放开到 512 MiB | 16 | 1,041 / 1,058 | 17 |
| 第一版自动扩容 | 16 | 1,015 / 1,058 | 43 |
| 最终版自动扩容，每增一个 BANK 都重新考虑可回收空间 | 16 | 1,041 / 1,058 | 17 |

最终版在下部侧面第 697、698 个提交帧先后物理创建第 15、16 个 BANK，当时根和细节的注册贡献为 320 MiB。视角仍需要的细节组在普通预约及可行回收都失败后，等两个真实提交帧再试。改变需求会取消旧重试。每次按一个 BANK 扩大可寻址范围，用整个组试放并检查回收，能容纳后才创建实际缓冲。仅供预取的页继续使用普通额度。[组预约](../../src/render/features/virtualGeometry/NativeGeometrySet.ts) · [共享池](../../src/render/features/virtualGeometry/NativeGeometryPool.ts)

稳态几何缓冲占用 512 MiB，已分配区间合计 402.98 MiB。仍有 611,779 个空闲顶点位置，而 17 页合计需要 254,697 个。最大的可回收连续顶点区间为 13,811 个，最小缺页也需要 14,360 个。逐页检查均能找到满足普通索引和紧凑索引要求的 BANK。4,096 个槽位中用了 2,306 个，均仍有引用。按每个 BANK 内可整理出的空间离线试排，17 页全部放得下，实际 GPU 区间搬移仍待实现。[逐 BANK 快照](D:/aitmp/mapzeta-nanite/lower-auto-bank-20261210-140148/final/held.json) · [逐页试排及两版结果](D:/aitmp/mapzeta-nanite/lower-auto-bank-20261210-140148/verification.json)

最终版静止读回的 31 组绘制计数全部相同，不透明部分实绘 11,122 簇、1,182,841 个三角形，玻璃实绘 1,597 簇、154,022 个三角形。跨 7.84 秒的三份快照中已就绪页和缺页 ID 集合一致，读取队列已清空，页面和细节加载错误均为零。不同运行的分配布局有差异。最终版与手工放开额度时都缺 17 页，只有 5 个缺页 ID 相同。第一版与最终版各运行一次，不能据此把两次的数量差全部归因于回收策略。[静止读回](D:/aitmp/mapzeta-nanite/lower-auto-bank-20261210-140148/final/settling.json) · [旧对照](D:/aitmp/mapzeta-nanite/lower-pool-growth-20261210-134703/report.md)

构建及四组 TypeScript 类型检查通过。共享池、几何 BANK、驻留、细节安装和 LOD 的 74 项针对性测试通过。全项目单测 2,035/2,040 通过，五项失败与前次记录相同。改动文件 ESLint 仍报告拾取代码中已有的一处单行 if 缺少花括号。[专项测试](D:/aitmp/mapzeta-nanite/lower-auto-bank-20261210-140148/tests-final.log) · [BANK 测试](D:/aitmp/mapzeta-nanite/lower-auto-bank-20261210-140148/bank-tests.log) · [全项目测试](D:/aitmp/mapzeta-nanite/lower-auto-bank-20261210-140148/project-unit.log) · [静态检查](D:/aitmp/mapzeta-nanite/lower-auto-bank-20261210-140148/eslint.log)

## 九段多角度复查

2026-12-10。单次启动真实九段中国尊 Viewer，使用 RTX 4080 Laptop、UE HDR、TAA 和原测试窗口尺寸，依次测试七个不同机位，并返回下部侧面一次。每站执行滚轮输入，松手后持续提交，等读取队列排空和绘制计数稳定，再采集页 ID、GPU 实绘簇 ID、索引绘制回退簇 ID 和画面。20 FPS 的设置用于区分稳定期各次采样。[测试设置](D:/aitmp/mapzeta-nanite/nine-angle-bank-20261210-142522/settings.json) · [各机位截图](D:/aitmp/mapzeta-nanite/nine-angle-bank-20261210-142522/views.jpg)

| 停稳机位 | 实际 BANK | 当前目标页 | 已就绪 | 缺页 | 几何池已用 MiB |
|---|---:|---:|---:|---:|---:|
| 塔冠斜侧 | 10 | 494 | 494 | 0 | 214.36 |
| 上部接缝 | 14 | 761 | 761 | 0 | 317.82 |
| 下部侧面 | 16 | 1,058 | 1,044 | 14 | 404.25 |
| 底座 | 16 | 583 | 583 | 0 | 269.24 |
| 下部对侧 | 16 | 1,047 | 991 | 56 | 380.49 |
| 塔冠背侧俯视 | 16 | 624 | 624 | 0 | 252.54 |
| 返回下部侧面 | 16 | 1,058 | 1,014 | 44 | 390.16 |
| 全塔远景 | 16 | 808 | 808 | 0 | 384.17 |

各站 24 组停稳读回的簇数和三角形数一致。每站间隔 61–66 个提交帧的两次快照中，候选、实绘、回退簇及已就绪页 ID 集合逐项相同。每站稳态读取队列均为空。整组共观察到 9,705 个 HTTP 206 响应，记录的 HTTP 错误、浏览器错误及细节加载错误均为零。[逐站原始统计与差集](D:/aitmp/mapzeta-nanite/nine-angle-bank-20261210-142522/results.json)

三个缺页观察点均达 512 MiB。下部对侧共余 1,350,345 个顶点位置，56 页仅需 862,431 个，但各 BANK 最大可回收连续范围为 14,479 个，最小缺页就需 14,636 个。三站的每个缺页都无法找到连续顶点空间，都能满足索引要求。离线假设 BANK 内可整理空间，分别能放入全部 14、56、44 页。返回下部侧面的位置、方向、上方向及 1,058 个需求页 ID 与首次相同，之前缺的 8 页已装入，另外 38 页变为缺页。两个时刻的稳定实绘簇也有差异。访问顺序改变了驻留布局及最终可用细节。[首次侧面](D:/aitmp/mapzeta-nanite/nine-angle-bank-20261210-142522/lower-b.json) · [对侧](D:/aitmp/mapzeta-nanite/nine-angle-bank-20261210-142522/rear-b.json) · [返回侧面](D:/aitmp/mapzeta-nanite/nine-angle-bank-20261210-142522/returnLower-b.json)

另用独立 Viewer 复现底座机位，在同一相机和 HDR 下切换 TAA 开、关、再开。583 个目标页全部就绪。每种状态收敛后取 7 张截图，两两组成 21 对。在画面中央 1,111,920 个像素中，RGB 任一通道的 8 位差值超过 16 的像素数，中位数分别为 1,694、0、2,705。关闭 TAA 时全部 21 对的最大通道差值为 2。差异较明显的位置包括底座入口玻璃边缘与细框。三段各自的候选、实绘、回退簇 ID 均稳定。切换抗锯齿状态后，候选与回退集合仍相同，遮挡后的不透明实绘集合有差异。本轮能将静止像素变化定位到启用 TAA 的渲染路径，尚未区分投影抖动、遮挡和玻璃历史合成各自的贡献。[像素对照统计](D:/aitmp/mapzeta-nanite/nine-angle-bank-20261210-142522/base-taa/results.json) · [重新开启 TAA 后的差异位置](D:/aitmp/mapzeta-nanite/nine-angle-bank-20261210-142522/base-taa/pixel-locations.jpg)


## UE 5.9 同机位流送对照

2026-12-10。在 UE 5.9 预览版的九段中国尊关卡依次回放前节八个观察点。将 Web 记录的 ECEF 位置、朝向、上方向转换为楼体本地坐标，再按 UE 的厘米和坐标轴设置相机。首次校准查出 UE 在宽窗口沿用了 16:9 的视角换算。正式对照统一使用 2561 × 1238、水平视场角 60° 和相同的稳态机位，并核验 UE 实际视口及投影矩阵。八个观察点建筑亮区掩膜的交并比为 99.16%～99.91%。两端启用 TAA。UE 使用 D3D12、Nanite HZB 双阶段剔除、满渲染分辨率和 512 MiB 细节流送池，567 个玻璃组件均使用 Nanite 代理。20 FPS 用于观察逐帧驻留。Web 一栏沿用前节的实测。两端停靠顺序相同，运行间的输入时序和采样帧不同。[相机转换](D:/aitmp/mapzeta-nanite/ue-angle-slots-20261210-143810/matched/poses.json) · [UE 配置](D:/aitmp/mapzeta-nanite/ue-angle-slots-20261210-143810/matched/ue/args.json) · [两端截图](D:/aitmp/mapzeta-nanite/ue-angle-slots-20261210-143810/matched/same-view.jpg)

| 机位 | Web 目标页 / 缺页 | UE 稳态请求 / 缺页 | UE 全场景已占流送槽 / 4,096 |
|---|---:|---:|---:|
| 塔冠斜侧 | 494 / 0 | 422 / 0 | 761 |
| 上部接缝 | 761 / 0 | 657 / 0 | 1,289 |
| 下部侧面 | 1,058 / 14 | 932 / 0 | 2,420 |
| 底座 | 583 / 0 | 656 / 0 | 2,672 |
| 下部对侧 | 1,047 / 56 | 905 / 0 | 2,841 |
| 塔冠背侧俯视 | 624 / 0 | 610 / 0 | 2,862 |
| 返回下部侧面 | 1,058 / 44 | 921 / 0 | 2,893 |
| 全塔远景 | 808 / 0 | 441 / 0 | 2,956 |

在隔离的测试模块内，于 UE 渲染帧结束时只读同一版本流送管理器的请求、注册、驻留表和待安装计数。按运行时资源 ID 与局部页号复核实际物理槽。UE 的请求包括该轮反馈及依赖，两端使用各自离线构建的分页，页 ID 和请求页数不能跨引擎直接对应。表取每站最后一份完整快照。每站最后两秒逐帧的未满足请求及待处理页均为 0，期间流送质量系数为 1。首次到下部侧面时，相机到位后记录到的峰值为 654 个未驻留请求。从首个最终机位渲染帧样本起，约 0.45 秒后两个计数持续归零；下部对侧、返回下部侧面分别约 0.15、0.05 秒。这些时长受本轮 20 FPS 采样约束。[逐帧计数](D:/aitmp/mapzeta-nanite/ue-angle-slots-20261210-143810/matched/ue/frames.csv) · [汇总](D:/aitmp/mapzeta-nanite/ue-angle-slots-20261210-143810/matched/comparison.json)

重返下部侧面时，首次占用的 2,420 个流送页全部仍在原物理槽，又有 473 个其他页在池里。首次和返回的稳态请求中有 921 页相同，逐个保持原槽，首次另外 11 页当帧没有请求。全程最多占 2,956 槽，实测没有把 UE 细节池压满。根页另行计容，本场景收集到 2,217 个根页，每个根页槽为 32 KiB，合计约 69.3 MiB 的根槽容量，实际预留可向上取整。Web 的 512 MiB 供根页和细节几何共享，两端的容量统计边界不同。[首次槽映射](D:/aitmp/mapzeta-nanite/ue-angle-slots-20261210-143810/matched/ue/lower-7.csv) · [返回槽映射](D:/aitmp/mapzeta-nanite/ue-angle-slots-20261210-143810/matched/ue/returnLower-7.csv)

UE 给每个流送页一个固定 128 KiB GPU 槽，通过槽号定位整页。页内簇按编码的页内偏移读取顶点与三角形。需要替换时，管理器沿 LRU 跳过本轮用到的槽，选择无依赖引用的可复用槽，整页换入。Web 当前为每个页寻找可配对的变长顶点和索引连续区间，还要满足同 BANK 的紧凑索引额度。下部对侧实测 56 页均只受连续顶点区间限制。这说明可借鉴 UE 的整槽分配与回收，GPU 槽尺寸和装入后的数据布局应按 Web 自身的真实页大小设计。[页尺寸](D:/ue_code/UE_5.9-preview-source/Engine/Shaders/Shared/NaniteDefinitions.h:56) · [UE 页地址](D:/ue_code/UE_5.9-preview-source/Engine/Source/Runtime/Engine/Private/Rendering/NaniteStreamingManager.cpp:1171) · [UE 选择可复用槽](D:/ue_code/UE_5.9-preview-source/Engine/Source/Runtime/Engine/Private/Rendering/NaniteStreamingManager.cpp:3940) · [Web 的区间分配](C:/gitcode/web/mapzeta/src/render/features/virtualGeometry/NativeResidencyState.ts:124)

底座另存 7 张 UE 稳态截图。相同中央区域内，21 对截图中，任一 8 位通道帧差超过 16 的像素数中位为 1,439，Web 上一轮两次开启 TAA 时分别为 1,694 和 2,705。截图未跨引擎对齐 TAA 抖动相位，结果说明两端都存在静止像素差，不能据此定位到同一着色阶段。[UE 像素统计](D:/aitmp/mapzeta-nanite/ue-angle-slots-20261210-143810/matched/comparison.json) · [Web 开关对照](D:/aitmp/mapzeta-nanite/nine-angle-bank-20261210-142522/base-taa/results.json)


## 绘制索引碎片与共享几何 BANK 配比

2026-12-10。在同一条九段轨迹对照了现版、混合固定槽和只改顶点/索引容量配比的版本。现版首次下部侧面、下部对侧、返回下部侧面的稳态缺页为 25、71、87。每一个缺页都能在每个 BANK 找到足够的连续绘制索引空间，连续顶点空位均不足。固定槽对应 28、46、74 个缺页，三个机位槽内空置 41～45 MiB。保留变长分配，把每个 32 MiB BANK 的设计容量从每顶点 3 个索引调为 2 个，三个机位和另外五站的稳态缺页均为 0。三个近景的目标页 ID 完全相同，总上限为 512 MiB。正式 Worker 的配比仍为 3。该组用于驻留正确性，未测帧率收益。[实验报告](D:/aitmp/mapzeta-nanite/page-slot-index-20261210065225/report.md) · [逐 BANK 结果](D:/aitmp/mapzeta-nanite/page-slot-index-20261210065225/results.json)

调整配比后，每次停下并收敛，后续约 2.6 秒的绘制计数稳定，首末簇 ID 一致。首次和返回下部侧面的 1,058 个目标页都齐全，但第一次有 529 个不透明簇走普通索引绘制，返回时这 529 个都进入 GPU 候选。合并两条路径后，返回时还多 3 个根簇候选。跨停靠点的绘制路径一致性仍待验证。[首次清单](D:/aitmp/mapzeta-nanite/page-slot-index-20261210065225/ratio/lower-ids-b.json) · [返回清单](D:/aitmp/mapzeta-nanite/page-slot-index-20261210065225/ratio/returnLower-ids-b.json)

## 共享几何池两端分配与三次同机位回访

2026-12-10。两组均用每顶点 2 个索引的容量配比和 512 MiB 上限。九段真实 Viewer 完成 16 个停靠点，其中 4 次在完全相同的下部侧面请求相同的 1,058 个目标页，两组每站均无稳态缺页。根页从低地址、细节页从高地址的候选在第一次返回时最大连续顶点空位为 76,224 个，原分配器为 106,489 个。第二次为 155,933 对 106,489，第三次为 304,403 对 76,224。最后两组顶点空位总数完全相同，各有 9 个 BANK 能立即安装代表性大页。两端分配值得保留为实验，本轮没有证明应设成全局默认。[验收报告](D:/aitmp/mapzeta-nanite/bank-ends-20261210-1514/report.md) · [逐机位数据](D:/aitmp/mapzeta-nanite/bank-ends-20261210-1514/results.json)

每次停稳后继续观察的 49～52 个提交帧内，采样的簇和三角数稳定，首末簇 ID 一致。跨机位往返的绘制集合仍有差异。候选首次有 529 个簇走普通索引绘制，返回时该路径为 0；合并两条路径后，首次和第三次各有 209 和 5 个独有的实绘簇。此事需要单独验证绘制路径交接。正式 Worker 和全局默认配比保持原状。

## 缩放停止后细节组件转入 GPU 绘制

2026-12-10。修复了首批 GPU 细节批次创建后，后到组件长期留在普通索引绘制的问题，并把每个不透明批次各 BANK 的偏移量合并到一个 Uniform Buffer。九段在相同的 2∶1 实验配比下跑了 11 个停靠点，均装齐目标页，普通路径残留、重复实绘 ID 和细节错误均为 0。每站收敛后再观察约 2.6 秒，采到的簇数和三角数稳定，首末 ID 相同。正式构建使用默认 3∶1 配比另验一次下部侧面，绘制正常，实际点选返回 Feature ID 1804。[验收报告](D:/aitmp/mapzeta-nanite/detail-handoff-20261210-1534/report.md) · [正式页面结果](D:/aitmp/mapzeta-nanite/detail-handoff-20261210-1534/formal/smoke.json)

三次停在完全相同的下部侧面，1,058 个目标页及细节簇候选 ID 相同。正常八相位 TAA 的三次实绘为 13,133、13,179、13,143 个簇。诊断中固定子像素采样相位后，三次的候选和实绘 ID 完全一致，均为 13,134 个簇、1,376,975 个三角形。正式渲染保留正常 TAA，本轮未测 FPS 收益。[逐站 ID 对比](D:/aitmp/mapzeta-nanite/detail-handoff-20261210-1534/results.json)

## 保留八相位 TAA 的同机位实绘簇验收

2026-12-10。九段示例在 HDR 和八相位 TAA 下，三次停稳在完全相同的下部侧面。三次均装齐同一批 1,058 个目标页，19,326 个候选簇、13,143 个实绘簇的 ID 逐个一致，实绘 1,377,919 个三角形。不透明占 11,546 簇和 1,223,897 个三角形，玻璃占 1,597 簇和 154,022 个三角形。两次返回的实绘 ID 对称差均为 0，修复前用已装齐页面的对照分别为 52 和 20。11 个停靠点各继续绘制约 2.6 秒，覆盖 50～52 个提交帧，八个相位均有实际提交，采样计数和首末 ID 稳定。收敛后观察窗中新增参考深度构建与可见性复核次数均为 0。[逐站实测](D:/aitmp/mapzeta-nanite/settled-visibility-20261210-1796891173198/defaultConfigured-result.json) · [首次清单](D:/aitmp/mapzeta-nanite/settled-visibility-20261210-1796891173198/defaultConfigured/lower-ids-b.json) · [第二次回访清单](D:/aitmp/mapzeta-nanite/settled-visibility-20261210-1796891173198/defaultConfigured/returnLower2-ids-b.json)

根簇视锥从光栅投影里扣除 TAA 的 XY 偏移，并保留覆盖完整序列的像素边界。可见性刚改变时立即绘制；相机和簇集合相同后，取自然到来的相位 0 完整不透明深度，在相位 1 用这份深度和匹配的历史变换预测，再用当帧深度复核。成功提交后复用该结果，后续相位继续生成自己的颜色和深度。核对 UE 5.9 Preview 主视图源码，Nanite 保存当前和上一帧矩阵，主阶段用历史投影和历史 HZB，后阶段用当前投影和当前 HZB。固定参考相位是 Web 用来满足同机位回访确定性的策略。[UE 视图](D:/ue_code/UE_5.9-preview-source/Engine/Source/Runtime/Renderer/Private/Nanite/NaniteShared.cpp:407) · [UE 遮挡测试](D:/ue_code/UE_5.9-preview-source/Engine/Shaders/Private/Nanite/NaniteCullingCommon.ush:649) · [Web 根簇视锥](C:/gitcode/web/mapzeta/src/render/features/virtualGeometry/shaders/nativeRootFrustum.wgsl:51) · [Web 深度与复核](C:/gitcode/web/mapzeta/src/render/gpu/WebGPUBackend.ts:998)

只改可见性、保留原 3∶1 池布局时，三次分别缺 29、58、65 页；两次回访分别有 2,177 和 1,525 个实绘 ID 与首次不同。九段页面现通过 Viewer 的 naniteIndicesPerVertex 选用 2∶1，在相同的 512 MiB 上限内为顶点多留空间。正式分配器的 11 站均无稳态缺页、普通路径残留、细节错误、重复提交或失败的 HTTP 响应。其他 Viewer 的默认值为 3。另用未注入统计探针的正式构建检查了同一机位的绘制和鼠标点选，取得相同绘制计数，Feature ID 和 sourceMesh 均为 1804，sourcePrimitive 为 0。本轮限 20 FPS 验证正确性，没有重测 240 FPS、逐像素质量或 UE 运行时簇清单。[原配比](D:/aitmp/mapzeta-nanite/settled-visibility-20261210-1796891173198/default-result.json) · [正式页面](D:/aitmp/mapzeta-nanite/settled-visibility-20261210-1796891173198/formal/smoke.json)
