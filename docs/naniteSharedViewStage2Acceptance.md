# Nanite 第二阶段：模型验收通过，后续聚焦 LOD

2026-11-16。按用户最新决定暂停 TAA 后续工作，收口 Nanite 模型第二阶段。**修正版在本轮单段模型范围内通过精确像素、性能绝对线与生命周期检查**；性能只是一次短配对，移动小幅改善、静止下降，不称为稳定收益。正式 `dist` / Worker 未替换，完整九段与普通 Viewer 集成尚未验收。

后续已按用户同意完成[视锥共享与需求版本的 CPU 验证](naniteCpuLodStage3.md)，相关 373 项测试及两个独立精确对照通过；本页保留第二阶段原始源码和性能，不将这些数值归给后续 LOD 修改。

## 1. 当前实现与历史版本

当前版本保留 CPU Float64 MVP、GPU 原运算顺序及 anchor/camera high-low 分别相减，模型采用用户已确定的 Reverse-Z / `greater-equal`。静态实例 48B、逐模型 MVP 64B、公共 View 96B。原 GPU f32 局部变换版本因像素不一致被拒，历史约 654 次/秒不能作为当前修正版收益。

详见[阶段实现和历史失败](naniteSharedViewStage2.md)、[数值根因](naniteSharedViewStage2RootCause.md)、[模型深度规则](modelDepthNearOrEqual.md)。本次收口没有再修改产品 TS/WGSL、提交逻辑、LOD 算法或正式构建。

## 2. 运行范围与身份

- 中国尊 03 段：173 个原生虚拟几何组件、24 个普通玻璃组件，487 页驻留闭包。玻璃仍为普通几何，不能称半透明 Nanite 已实现。
- 实际 Scene Worker 为 NVIDIA/Lovelace；Chrome 157.0.8103.52；2560×1440、DPR1，HDR/AA Off。
- 沿用独立 Chrome 的解除同步探测参数；真实 OffscreenCanvas、Worker rAF、原 `queue.submit()` 和呈现。本文 FPS 是**真实提交吞吐**，不是显示器突破 240Hz 的扫描帧率，也不是 UE 同相机性能对照。
- 每版一个浏览器、120 秒看门狗；静止、移动分别预热 10 秒、测 20 秒。没有追加模型运行、九段或长测。性能窗口无 CPU profiler / trace；GPU timestamp 是各窗口之后的 64 帧定点探针。
- 基线北京时间 19:23:54.423～19:25:06.608；修正版 19:28:15.767～19:29:28.540。
- 入口整卡 GPU <60%、空闲 RAM ≥4GiB；解除同步后静止 GPU 超过 60% 的不利数据照常保留。Chrome 私有内存上限 8GiB、证据上限 128MiB/版，Node 主堆 2000/16MiB。

冻结清单的 857 份源码、7 份基线覆盖均已重新核对 SHA。两性能构建分别记录 346/348 份源码（含各自配置）；实际共同生产模块有 6 份改动，新增 `ModelViewUniforms.ts`、`SurfacePassBindings.ts`。7 份覆盖中的普通 `ModelCollection.ts` 未被这条原生模型入口导入。399 项共同输入 SHA 一致，另各 4 项为独立构建输出；Resource Worker JS/map 文件字节相同，浏览器二进制 SHA 相同。其他线程在冻结之后的工作不混入本对照。

## 3. 性能结果

| 指标 | 基线静止 | 修正版静止 | 基线移动 | 修正版移动 |
| --- | ---: | ---: | ---: | ---: |
| 真实提交/秒 | 1545.43 | 1475.60 | 616.12 | 638.17 |
| CPU 帧 wall 均值 ms | 0.1257 | 0.1469 | 1.4245 | 1.3713 |
| CPU wall p95 / p99 ms | 0.20 / 0.30 | 0.30 / 0.40 | 2.20 / 2.80 | 2.10 / 2.70 |
| 帧间隔 p95 / p99 ms | 0.90 / 1.20 | 1.00 / 1.20 | 2.50 / 3.20 | 2.40 / 3.10 |
| 最大帧间隔 ms | 52.20 | 27.50 | 14.80 | 29.60 |
| ≥25 / ≥50ms 次数 | 1 / 1 | 2 / 0 | 0 / 0 | 1 / 0 |
| 实际接受帧数 | 30910 | 29514 | 12324 | 12765 |
| uniform 打包/帧 | 0 | 0 | 197 | 198 |
| uniform 上传/帧 | 0 | 0 | 1 | 2 |
| uniform 上传字节/帧 | 0 | 0 | 50384 | 50336 |
| 窗口外 GPU pass 均值 ms，64 帧 | 0.201728 | 0.199680 | 0.200704 | 0.217088 |

移动提交吞吐 +3.58%、CPU wall 均值 −3.73%；静止吞吐 −4.52%，CPU wall 增加约 0.0212ms。修正版的 198 次打包为 197 个模型 MVP 加 1 次公共 View，上传变为 MVP 与公共 View 两批。加载 ready 为 6433.2 / 6943.7ms。总 GPU buffer 记录比基线多 65792B；几何 Manager 的 199307304B 容量不变。

**没有忽略退步：**修正版移动最大间隔 29.6ms 高于基线 14.8ms，静止 ≥25ms 次数 2 次高于基线 1 次。基线静止 52.2ms 违反本轮静止无 ≥50ms 的绝对线；原 runner 的 `passed` 不能覆盖这一事实。修正版满足 ready<25s、静止/移动各≥235提交/秒、静止无≥50ms、移动最大<60ms 的全部本轮绝对线。

只有一组配对，不能确定相对差是稳定收益或退步。没有同次 trace，不能归因 GC、GPU 服务、系统抢占，也不能称历史长停顿已解决。窗口外 GPU 时间不能从同窗口 CPU 时间中直接相减来分摊瓶颈。

### 主机负载

| 指标 | 基线静止 | 修正版静止 | 基线移动 | 修正版移动 |
| --- | ---: | ---: | ---: | ---: |
| 整卡 GPU 均值 / 最大 % | 90.69 / 96 | 93.57 / 97 | 44.07 / 49 | 46.14 / 56 |
| 整卡已用显存均值 / 最大 MiB | 2170.08 / 2171 | 2172.71 / 2175 | 2174.93 / 2185 | 2173.00 / 2175 |
| 整机 CPU 均值 / 最大 % | 69.33 / 82 | 72.67 / 79 | 65.33 / 70 | 58.33 / 68 |
| GPU 样本数 / CPU 样本数 | 13 / 3 | 14 / 3 | 14 / 3 | 14 / 3 |

整卡与整机统计包含其他进程，不能作为本页面独占显存或 Scene Worker CPU。静止提交约 1500 次/秒时 GPU 高负载与正常 240Hz 测试不是同一条件；本轮没有新的正常同步性能结果。

## 4. 正确性与资源生命周期

- 性能窗口后锁定同一有效逻辑 cut 和玻璃顺序，再经过正常 `NativeGeometrySet` 提交结算。正面、侧面 PNG 文件 SHA 和全部文件字节精确一致，因此像素亦完全一致；只接受这两个机位，不扩展为所有视角证明。
- 实际接受帧计数来自 before/after serial；间隔记录比提交少 1，不用间隔行数归一化上传次数。
- 每个接受帧一个 encoder、render pass、submit；两版移动窗口各创建 28 个 bundle，静止 0。窗口无新 Resource 请求、安装、几何 buffer、compute 或 queue completion 等待。
- 两版无非预期 WebGPU、页面、Resource、主机监控或窗口错误。恢复正面、侧视、正常销毁通过。
- 最终 buffers / textures / registry / pending、buffer/staging 字节、Manager backing/收费/退休、Resource entries/pages/pending/reservedBytes 全为 0；每版 1022 个转移 buffer 均 detached。
- high/low 原功能门禁通过 4 个案例；不代表卫星轨道/惯性系/EOP 全功能验收。

## 5. 已执行检查与暂停项

新鲜执行：369 项相关 CPU 测试全部通过；main/render/resource/tests 四组 strict 通过；普通三入口隔离构建通过，549 个源码输入、48 个输出记录。首个构建因测试 helper 未正确导出失败，修正 helper 后独立构建成功，旧日志保留；不是产品渲染失败。没有全仓回归。

已有 UE HDR/TAA 功能结果保留：7 个原质量场景通过，零错误。Cesium 首组在新增夹具的错误设备字段访问处失败，质量场景执行数为 0；设备检查已修正，用户虽批准一组恢复，但随后要求暂停 TAA，因此**恢复组未启动，不能记为通过**。不继续为 Nanite 主线追加 TAA 工作，也不宣称两条 HDR/TAA 完整验收。

## 6. 下一步：CPU LOD 公共计算与需求更新

当前代码链：`NativeModelCollection.prepareFrame → NativeGeometrySet.prepareFrame → NativeLodState.select/_scan → _updateDemand → 原 cut 事务 → 原提交`。

从保存结果重新统计：

| 移动窗口 | LOD scan 合计 | scan/接受帧 | selectionRevision 增量 | 发生 cut 变化的组件 |
| --- | ---: | ---: | ---: | ---: |
| 基线 | 2334489 | 189.426 | 28 | 21 |
| 修正版 | 2416375 | 189.297 | 28 | 21 |

修正版 173 个原生组件各至少扫描 12765 次，基础扫描共 2208345 次，另有 208030 次迟滞扫描。低 cut 变化次数**不能证明扫描都多余**：相机移动时仍须判断可见性、投影误差、覆盖和缺失页。既有旧源码 CPU profile 将 31.72% 非 idle 样本归于 LOD，仅可作历史热点线索，不能当作当前耗时比例。

已核实的两个重复工作位置：

1. `NativeLodState.select()` 每组件调用同相机 `computeCullingVolume()`；集合处理玻璃时又调用一次。该库复用 plane 对象，但会重复计算六个平面。当前移动帧是 173+1 次调用；优先研究由集合计算一次、所有组件只借用相同未抖动视锥，保留独立消费者路径。
2. `NativeGeometrySet.prepareFrame()` 以扫描发生作为 `_updateDemand()` 条件；每次会复制预取掩码、遍历依赖、检查取消并尝试请求。扫描发生不等于需求改变。后续可分离需求与 cut 的版本，但必须保留预取、驻留变更、取消和容量恢复，不能只靠 cut 不变就跳过需求处理。

先做一个因素的真实生产实现对照，精确比较 selected、spans、requestedPages、迟滞及提交/取消结果；再决定产品补丁与新的有界原生验证。此次没有实现上述优化，没有增加 GPU 预算，也没有把 LOD 更新改成定时或低频。

GPU 簇选择/间接绘制和 GPU meshopt 留在后续。当前 meshopt 为 Resource CPU/WASM，原生 Nanite 页展开为 Scene GPU；本轮稳态零解码/安装，GPU meshopt 不会直接消除本窗口的 CPU LOD 成本。

## 7. 证据、命令与恢复

任务：`.ai/subagents_tasks/2026-11-16/naniteSharedViewStage2Acceptance/`。
结果：`artifacts/migration/naniteSharedViewStage2Acceptance/`。

离线审计只读取保存结果和源码，不启动浏览器：

```powershell
node --max-old-space-size=1000 --max-semi-space-size=8 .ai/subagents_tasks/2026-11-16/naniteSharedViewStage2Acceptance/analyzeSavedModelRuns.mjs .ai/subagents_tasks/2026-11-16/naniteSharedViewStage2Acceptance/analysisConfig.json
```

已运行的检查入口：

```powershell
node --max-old-space-size=2000 --max-semi-space-size=16 tools/nanite/interop/runNativeResidencyUnit.mjs .ai/subagents_tasks/2026-11-16/naniteSharedViewStage2Acceptance/unitConfig.json
node --max-old-space-size=2000 --max-semi-space-size=16 tools/typecheck.mjs tools/projectConfig.json
node --max-old-space-size=2000 --max-semi-space-size=16 .ai/subagents_tasks/2026-11-16/naniteSharedViewStage2Acceptance/runFrozenBuild.mjs
```

两性能运行入口为任务目录 `runPerformance.mjs`，配置 `baselineConfig.json` / `candidateConfig.json`，顺序 `prepare` 后 `run`。它们已经执行，claim 已消费，不可作为再次运行授权。日志为 `baselineRun.log` / `candidateRun.log`。功能入口 `runFunctional.mjs highLow projectConfig.json`，UE 已完成、Cesium 恢复暂停。

新生成 `comparison.json`、`pixelComparison.json` 汇总身份、每帧计数、长尾、主机/GPU指标和绝对线；各版 `results.json`、`prepared.json`、源码快照、PNG、原失败日志均保留。审计输出使用排他创建，复核应换输出位置，不能覆盖既有记录。

本次只新增审计与文档，不存在产品补丁回滚。若后续决定撤销第二阶段，可参考冻结 `baselineOverlay/` 七份文件及 SHA；必须先核实当前修改，另核对新文件的引用，不能整目录覆盖或直接删除新增共享模块。正式 Worker 始终未替换。
