# Nanite GPU LOD 反馈合批

2026-11-18。已采用到源码。同一四段场景每次反馈复制从 **707 条降到 7 条**，减少 99.0%。每次复制编码的 CPU wall 从 **53.0 降到 4.3 微秒**。两种模式均接近 240 FPS，实际缺页请求、取消、重装和画面对比通过。[上一阶段](naniteResidentBankDraws.md)

## 实现

批量选择的每个 LOD BANK 先放组件掩码和历史，再连续存放缺页请求。组件的请求起始地址写入本来已经分配的元数据头第 15 个下标，按 `u32` 字编号。单组件选择器继续使用原来的缓冲地址。反馈在创建时为每个 LOD BANK 准备一次请求复制，为每个几何 BANK 准备一次间接参数复制。每个组件的 CPU 使用者仍从同一块 staging 取自己的区域。[布局](../src/render/features/virtualGeometry/prepareNativeGpuLodBatch.ts) · [读回](../src/render/features/virtualGeometry/NativeGpuLodFeedback.ts)

四段中 701 个组件的请求占 45,696 B，6 个几何 BANK 的间接参数占 84,120 B，合计 129,816 B。沿用同一个读回缓冲、最多一个在途异步 map、约 60 Hz 的反馈调度，以及真实提交后才开始映射的约定。

## 实际流式行为

- 小场景用 8 个组件、4 个实际 GPU LOD BANK 执行 10 个姿态，验证透视、正交、缺页回退和混合就绪。簇选择、缺页请求、五字间接参数及三条路径的图像与 CPU／独立 GPU 对照一致。4 BANK 来自夹具冷态 8192 B 准入窗口，恢复设备原限制后执行正常帧。
- 四段选取有真实选中簇的 `03:mesh29` 第 1 页。淘汰后 GPU 标记缺页，Resource Worker 发出对应本地 HTTP Range。测试服务保留该响应等待数据。转开视角后缺页标记和挂起操作清除，服务观测到此连接关闭。转回原视角重新请求并装入，物理 BANK 1 的该页从代际 1 更新为代际 2。
- 正面、侧面的两组 A/B 图片逐通道差异均为零。四段最终 WebGPU 错误为零，Scene 缓冲、纹理、注册、待处理项和 Resource metadata 账本归零。

## 四段同场景测量

03／04／02／05 共 701 个 Nanite 组件、112 个玻璃组件。一个 Scene、一个实际 NVIDIA Lovelace device、2560×1440、240 Hz，HDR 与 AA 关闭。两种模式共用批量布局、选择和整理 shader、资源、反馈所有者与输出字节。基线把同一连续区域拆回每组件一条复制，候选使用产品的按 BANK 复制。对照测量复制粒度的作用。按 A/B/B/A 各预热 5 秒、测移动 12 秒，之前预走完整 60 秒轨迹。四个测量窗口内的新增资源请求和应用限帧拒绝均为零。

| 窗口 | 实际提交 FPS | CPU wall ms | 每次反馈编码 µs | 编码次数／复制命令总数 | 最大间隔 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| A1 基线 | 239.749 | 0.7877 | 53.74 | 628／443,996 | 16.105 |
| B1 合批 | 239.748 | 0.7658 | 4.41 | 633／4,431 | 16.110 |
| B2 合批 | 239.914 | 0.7866 | 4.26 | 627／4,389 | 8.280 |
| A2 基线 | 238.997 | 0.9548 | 52.28 | 629／444,703 | 17.330 |

| 指标 | 基线 | 合批 |
| --- | ---: | ---: |
| 复制命令／次 | 707 | **7** |
| 复制命令／秒 | 约 37,020 | **约 367** |
| 读回 B／次 | 129,816 | 129,816 |
| 每次反馈编码 CPU wall | 53.01 µs | **4.33 µs** |
| 几何编码 CPU 区间／帧 | 0.0411 ms | 0.0285 ms |
| 完整 CPU wall／帧 | 0.8712 ms | 0.7762 ms |
| 实际提交 FPS | 239.37 | 239.83 |
| p95／p99 | 4.230／4.345 ms | 4.225／4.325 ms |
| ≥25／≥50 ms 次数 | 0／0 | 0／0 |
| 测量窗口整卡 GPU | 36–41% | 38–40% |

模式均值为两窗口等权均值，分位数来自合并的原始帧间隔。两组反馈编码均值相差 48.68 µs，每秒约 52 次，折合约 0.011 ms／提交帧，与几何编码区间的下降量级一致。完整 CPU wall 受第二次基线时段上升影响，不能把整帧均值差都归于此改动。GPU 选择和整理仍继续，候选整理探针均值约 0.672 ms；两个模式的探针不隔离整理本身。短测满足本次帧率区间，历史 25 ms 等长尾的原因仍待原生 trace。

浏览器进程树 private 峰值 2,416,889,856 B，整卡显存峰值 3,359 MiB，后者包含其他应用。还有一次 63% 的 GPU 采样发生在测量窗口前，已保留。

## 检查与回滚

- 188 项相关测试、4 个严格类型项目、生成 Worker 严格检查、格式和 lint、117 个 WGSL 文件扫描、3 个隔离入口和 555 个源码输入通过。复核四段实测构建 3,627 条输入身份。
- 一次启动检查检测到整卡 GPU 100%，当时浏览器尚未启动。首次四段原生组的流式检查通过，计时因夹具缓存了初始 813 条绘制而提前结束，窗口真实绘制首尾均为 1,072 条。修正只涉及切换时刷新夹具计数，原数据和原构建保留。后续一组完整 A/B/B/A 通过。
- [计划](../.ai/subagents_tasks/2026-11-18/naniteGroupedFeedback/plan.md) · [原生四 BANK 结果](../artifacts/migration/naniteGroupedFeedback/multiBankCorrectness/results.json) · [完整四段结果](../artifacts/migration/naniteGroupedFeedback/fourSegmentChecked/results.json) · [指标汇总](../artifacts/migration/naniteGroupedFeedback/fourSegmentChecked/summary.json) · [失败记录](../artifacts/migration/naniteGroupedFeedback/fourSegment/results.json) · [交付回执](../.ai/subagents_tasks/2026-11-18/naniteGroupedFeedback/delivery.json)
- 本轮采用范围为源码，正式 Worker 分发与九段验收是后续工作。需要回滚时先核对当前 SHA 与回执候选，按回执成组恢复着色器、布局、反馈与关联测试，保留后续编辑。

## 索引复用的切入点

选择 Shader 已经比较候选簇掩码与上次接受的掩码。迟滞可能继续选用上次的掩码，可以从最终选择分支得出精确的簇变化标记。页的物理地址和 BANK 变化也要独立纳入，避免同一簇仍用旧地址。先量化四段轨迹中这两项均不变的比例，再验证能否跳过整组索引整理，包括当前整理前的 offsets 清理。[簇比较](../src/render/features/virtualGeometry/shaders/nativeGpuLodSelection.wgsl#L170) · [物理地址更新](../src/render/features/virtualGeometry/NativeGpuLodBatch.ts#L219)
