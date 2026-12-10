# Nanite GPU LOD 多组件批处理

2026-11-17。**实现及离线门禁完成，额外授权的一组原生正确性通过，性能对照取消；未替换正式 Worker。**

后续用户另行授权的单组短性能对照已完成，见 [局部收益及整帧 CPU 不利结果](naniteGpuLodBatchPerformance.md)；它使用独立预算，没有重开本文已结束的三组测试。

已完成模块现已重新验收，补齐4个选择存储BANK原生执行，见 [阶段验收单](acceptance/naniteGpuLodCompletedStage.md)；原已结束组及失败证据保持原状。

## 实现范围

- `src/render/features/virtualGeometry/NativeGpuLodBatch.ts`：固定组件集合的选择资源 owner；共享相机和六平面，每个活动存储 BANK 一个 compute pass，活动组件各一个 workgroup。每组件独立的两个历史槽，只用实际 Backend `frameSubmissionSerial` 提交接受结算。准备后未编码、abort、原生 submit 拒绝都保留待重试工作。
- `prepareNativeGpuLodBatch.ts`：创建时按当前 device 授予的 storage/buffer/dispatch 限制自动分组；调用方不提供物理拆分尺寸。每组件元数据不改原有相对地址，描述符提供四个 u32 字基址。
- `shaders/nativeGpuLodSelection.wgsl`：从已接受单组件着色器抽出的共同选择函数；保留高低位相减、透视/正交、缺失页与迟滞算法。单组件和批处理入口共同调用它。批入口通过 `workgroupUniformLoad` 将存储描述符变成工作组一致参数。
- `shaders/nativeGpuLodBatch.wgsl`：活动组件索引表入口；仍属于 `geometry.nativeSelect`，没有新增语义 pass。
- 相机变化一次上传 192 B；每个活动 BANK 一次上传复用的参数前缀。就绪事件更新已创建视图，合并进该 BANK 的上传范围。稳定新帧不新增选择上传或 compute。
- `createDraws` 接受同一几何绑定或逐簇实际绑定，间接参数包含所在 BANK 中的参数偏移。几何仍由原 Manager/Pool 和调用方持有；没有虚构能访问未绑定资源的软件地址。

8 个本轮组件在实际设备中只需一个选择存储 BANK。全部组件变化时，由 8 个独立 compute pass、8 个视角准备、40 个选择 backing，变为 1 个 compute pass、1 个视角准备、5 个选择 backing。原生正确性组也验证了同样的工作组数下 pass 数减少；**不是已测得的 GPU 性能收益**。

未接普通 Viewer、流式增删/逐出或 GPU→Resource 需求反馈，不代表完整 Nanite，不涉及 HDR/TAA、九段或 240 FPS 的新验收。

## 已执行验证

任务目录：`.ai/subagents_tasks/2026-11-17/naniteGpuLodBatch/`。

| 检查 | 实际结果 |
| --- | --- |
| WGSL 开发词法检查 | 114 文件通过；不是原生编译证明 |
| 相关 CPU 测试 | 24 项通过，含原单组件/CPU 选择/提交事务及新增批处理真实数据测试 |
| 严格类型检查 | main/render/resource/tests 四项目通过 |
| 相关 TS 静态检查 | 9 文件，零错误/警告 |
| 普通三入口隔离构建 | 通过，550 源输入；输出在 `.tmp/.build/naniteGpuLodBatch/distribution` |
| 原生第 1 组 | 失败：沿用单组件 Resource 夹具，默认最多 4 个打开资源，第 5 个拒绝；未进入选择器创建 |
| 原生第 2 组 | 失败：第四组件 mesh103 的细节页因物理几何池不足未安装；尚未创建批选择器 |
| 修正后的额外授权原生组 | 通过：10 场景，实际 Worker NVIDIA/Lovelace，2560×1440，全部簇 mask/请求/间接参数和三路径 PNG 精确一致 |
| 独立 GPU 与批 GPU 性能对照 | 取消，不能报告 FPS/尾部/GPU 加速 |

前两组均使用主屏 2560×1440、OffscreenCanvas、Resource/Scene Worker 和原生 WebGPU 安装路径，主机 NV 负载已记录。初始化在返回 Worker adapter 身份之前失败，不能把整卡 NV 信息当作这两组的实际 Worker 设备验收。它们没有画面比对、32 新帧、失败恢复或最终账本归零通过证据。浏览器已退出；失败记录与源码快照保留。

## 两处夹具错误及修正

### Resource 资源数量

`ResourceWorkerRuntime` 的原有默认是 4 个资源，沿用旧单组件夹具时遗漏了容量配置。新增专用 Resource 夹具，以既有入口显式配置 `maximumResources=8`、元数据预算 8 MiB；不改产品默认。

针对这 8 个真实目录，用真实 `NativePageStore` 和 meshopt 解码，CPU 门禁验证全部打开并关闭到零。

### 几何池的物理取整

原夹具逻辑预算 2 MiB，经 `prepareNativeStorage` 的最大页量子取整后，实际只分配 **1,774,140 B**、59,890 顶点和 84,195 索引。所有 12 页需 **1,858,608 B**、63,336 顶点和 84,636 索引。前七页被持有后，mesh103 的第八页无法分配；是有限容量拒绝，不是 GPU 满载，也不是批选择算法判错。

专用夹具改为 3 MiB 逻辑几何预算，保持 Manager 总预算 8 MiB。新增 CPU 门禁使用真实 `NativeGeometryPool`/`NativeResidencyState`/Manager：重现 2 MiB 在 mesh103 拒绝；3 MiB 保留全部 12 页，释放后 backing 归零。

三个执行/测试入口共同读取 `tests/browser/nativeGpuLodBatch/fixture.ts`，避免资源数与几何预算在 Worker 和 CPU 门禁间再次分叉。修正后的候选源码和输出 SHA 绑定到 `artifacts/migration/naniteGpuLodBatch/correctedPrepared/`，用户明确额外授权后执行了一组，结果通过。授权记录为任务目录 `additionalAuthorization.json`；原两组失败未覆盖。

## 追加原生正确性结果

- 一个真实 Scene device，`adapter.vendor=nvidia`、`architecture=lovelace`；几何 BANK=1、选择存储 BANK=1。原生编译实际执行了共同单组件入口和批入口。
- 10 场景：初始视锥外、root 回退、近处完整、正交粗/细/缺失/返回、透视恢复、混合就绪、单组件配置。每场景 CPU/独立 GPU/批 GPU 的选择及绘制 PNG 精确一致，30 张原图保留；近处实际前景像素 1,135,417。
- 截至最后一次普通场景，两条 GPU 路径均执行 65 个组件 workgroup：独立路径 65 个 compute pass，批路径 10 个 compute pass；批路径共享相机上传 7 次、状态上传 10 次。原生事件计数验证了合并与稀疏分派，没有据此声称帧时间改善。
- 前四个组件 root 回退各 504 三角形、完整各 3500、正交粗各 126；后四个各 32。混合就绪为 `[3500,504,3500,504,32,32,32,32]`。配置场景实际仍选完整簇，不能将它称为已验证新质量阈值造成不同画面；稀疏配置独立历史和分派另有 CPU 门禁。
- 32 个稳定新帧：32 次真实 render/submit；新增 buffer/compute/bundle/completion/writeBuffer/CPU LOD 扫描均为 0。
- 注入一次实际 queue.submit 拒绝后，serial 和所有已提交历史槽保持原值；重启原 scheduler 后选择、缺失请求与间接参数精确恢复。
- 最终 buffer、texture、Registry、请求、Manager backing/计费/退休、Resource 目录/页/预留全部为 0，非预期 WebGPU 错误为 0。Manager 最高计费 2,910,804 B，包含比较夹具同时保留的独立和批选择资源，**不是整场景显存**。
- 本组很短，运行期 5 秒主机采样未产出记录；只保留入口整卡 GPU/显存、内存和设备信息。不提供本轮 FPS/p95/p99/整卡运行负载结论，不从截图或 pass 数反推性能。

## 测试入口与证据

```powershell
$env:NODE_OPTIONS='--max-old-space-size=2000 --max-semi-space-size=16'
node tools/runUnitTests.mjs .ai/subagents_tasks/2026-11-17/naniteGpuLodBatch/projectConfig.json
node tools/typecheck.mjs .ai/subagents_tasks/2026-11-17/naniteGpuLodBatch/projectConfig.json
node tools/build.mjs .ai/subagents_tasks/2026-11-17/naniteGpuLodBatch/projectConfig.json
```

- 第一次失败：`artifacts/migration/naniteGpuLodBatch/correctness/results.json`、`prepared.json`、`source/`。
- 第二次失败：`artifacts/migration/naniteGpuLodBatch/correctnessRecovery/results.json`、`prepared.json`、`source/`。
- 追加通过：`artifacts/migration/naniteGpuLodBatch/correctedPrepared/results.json`、30 张三路径 PNG、`prepared.json`、`source/`；任务目录 `delivery.json` 汇总实际计数。
- 修正后离线：任务目录的 `unitCorrected.log`、`typecheckCorrected.log`、`lintCapacity.json`、`buildCorrected.log`、`prepareCorrected.log`。
- 本轮基线、源码 SHA、差异和进度保留在任务目录。没有 Git 初始化、提交或正式 dist/Worker 替换。

本轮共三组（前两组失败，一组用户额外授权通过），全部结束；没有追加性能样本。后续若做性能对照，应另行限定预算，在同一真实 device、同数据/质量/轨迹下比较独立 GPU 与批 GPU，不能把本次原生正确性当作加速验收。

## 回退

任务 `baseline/` 保留原单组件选择器和完整原着色器。恢复其中 `NativeGpuLodSelector.ts` 与 `shaders/nativeGpuLodSelect.wgsl` 即可回到本轮之前的单组件实现；新增批处理尚未进入普通三入口，不需要改帧调度器。不得覆盖本轮其他并行云/时序修改。
