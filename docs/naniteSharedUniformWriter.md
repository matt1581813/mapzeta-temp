# Nanite 共享 uniform 写入器：CPU 优化验收

后续：[分开浏览器的并行前缀复验](naniteParallelPrefix.md)曾未通过整体条件并恢复 Shader；随后[同场景 ABBA 对照](naniteSameScenePrefix.md)通过相对条件，精确候选已采用到 Source。本文的 CPU 优化仍保留，正式 Worker 未替换，四段／九段 240FPS 未完成。

2026-11-17。用户授权继续优化 [共享 MVP 后剩余的 uniform 热点](naniteSharedProjection.md)。本轮完成三处产品修改、一组真实四段配对及一个短纯 CPU ABBA；不增加场景规模。

## 根因及修改

上一轮只共享了投影矩阵的值、revision 和槽位。`DrawBindingCompiler.prepare()` 仍为每个组件创建独立的 writer 和 `packedRevision` 闭包。相机变化时，即使 701 个 Nanite 组件引用完全相同的矩阵，也会分别打包并比较同一组字节。112 个玻璃组件同样重复。

本轮使**打包状态归共享数据所有**：

| 文件 | 实现 |
| --- | --- |
| `src/render/gpu/shaders/DrawBindingCompiler.ts` | 增加显式 `prepareUniform()`，返回一个本 Worker 内的已准备数据源；`prepare()` 可借用它的同一个写入函数。原始描述符沿用原校验和写入语义。 |
| `src/render/features/model/ModelViewUniforms.ts` | 每个精确线性变换对应的投影记录保留一个已准备源，生命周期随该投影引用计数。 |
| `src/render/features/virtualGeometry/NativeRootPrimitive.ts` | 为投影首次准备写入源，后续组件和不同程序都借用同一个源。实例颜色、位置 high/low、绑定租约仍各自持有。 |

`prepareUniform()` 参数与所有权：

- `name`：当前程序中已有的 uniform 语义名，例如 `modelProjection`，不是组件 ID。
- `input`：原来的 `{pages, slot, values, revision?}`。pages/slot 属于数据所有者；数值容器在准备时捕获，后续只修改其已有数值。使用 revision 时，所有者在数据变化后递增它。
- 返回源：仅能在同 Worker、同设备所有者及完整 Schema 相同的程序间借用。它不持有程序、BindGroup 或 GPU 资源租约，因此最初准备它的程序可以先销毁；实际槽位仍由投影所有者释放。
- 没有 revision 的源保留原来的可变数值语义，不会偷偷缓存数值。未知描述符、Schema/owner 不匹配、复制／伪造源及已退休槽位在准备入口拒绝。

没有按成功提交序号或帧序号跳过生命周期检查。每个组件仍执行原来的 `reusePrepared()` 使用登记；失败上传仍保留 dirty 数据，已编码槽位仍不能被不同值覆盖。新增的类型／Schema 判断只发生在创建和准备入口，不进入逐帧热路径。

没有改动 Shader、pass、draw 包、几何、玻璃顺序、LOD、high/low 精度、Reverse-Z、调度器或真实提交路径；没有额外队列、GPU-idle 等待、RPC、补帧或无限缓存。

## 真实四段配对

本轮新基线已包含上一轮共享 MVP。基线／候选各一个浏览器，顺序执行，240 秒上限；真实 03/04/02/05 共 701 Nanite＋112 玻璃组件，实际 NV/Lovelace、主屏与 drawingBuffer 均 2560×1440，240Hz 普通呈现。60 秒整圈预热，静止和移动各 5 秒预热／12 秒采样。GPU 探针放在 FPS 窗口之外。

### 移动

| 指标 | 本轮基线 | 共享写入器 |
| --- | ---: | ---: |
| FPS | 214.58 | **235.42** |
| p95 / p99 | 8.985 / 11.615 ms | 5.365 / 7.960 ms |
| 最大间隔 | 16.905 ms | 12.915 ms |
| ≥25 / ≥50 ms 次数 | 0 / 0 | 0 / 0 |
| 帧 CPU wall | 1.547161 ms | **0.720632 ms** |
| uniform 写入／使用登记 | 1.010709 ms | **0.301809 ms** |
| 模型准备，含矩阵／LOD／包收集 | 0.223827 ms | 0.163524 ms |
| 每帧上传次数／字节 | 2 / 416 | **2 / 416** |
| rAF／实际提交／限帧拒绝 | 2576 / 2576 / 0 | 2826 / 2826 / 0 |
| 测量期新增下载 | 0 | 0 |

本次观察到 uniform 区间减少 70.14%、帧 CPU wall 减少 53.42%。这些是顺序配对的实测差值，不代表可重复的浏览器加速比例。两时段主机空闲内存等状态不同，多个 CPU 区间也变化；不能把帧率及所有 CPU 差值全部归因于此补丁。

尤其不能直接拿上一轮 237.33 FPS 或 uniform 0.735 ms 与本轮比较来判定回归／收益。本轮保留了较慢的新基线；另以如下短纯 CPU 对照核实代码收益。

### 静止

| 指标 | 基线 | 候选 |
| --- | ---: | ---: |
| FPS | 233.70 | **238.00** |
| p95 / p99 | 5.240 / 8.585 ms | 4.240 / 6.085 ms |
| 最大间隔 | 14.150 ms | 14.125 ms |
| ≥25 / ≥50 ms 次数 | 0 / 0 | 0 / 0 |
| 帧 CPU wall | 0.750326 ms | 0.553550 ms |
| uniform 写入／使用登记 | 0.417459 ms | 0.283789 ms |
| 每帧上传次数／字节 | 0 / 0 | 0 / 0 |

这是各 12 秒短窗口，不证明此前 31.485 ms、50 ms 或其他长停顿已修复。没有新增 trace，不归因 GC、Dawn 注销或 Viz 背压，也没有重跑旧十分钟／129 层测试。

## 纯 CPU ABBA

为分离前述时段波动，使用真实生产 NativeRootPrimitive／ModelView／DrawBindingCompiler／UniformPageSet，只替身原生设备工厂与队列副作用。813 组件分 701 米制和 112 厘米制；100 帧预热＋600 帧测量，每次独立受限 Node 进程。顺序固定，未追加循环：

| 顺序 | 实现 | CPU ms／帧 |
| --- | --- | ---: |
| 1 | 基线 | 0.266132 |
| 2 | 候选 | 0.089850 |
| 3 | 候选 | 0.076501 |
| 4 | 基线 | 0.253449 |

模式均值 **0.259790 → 0.083175 ms，减少 67.98%**；四次最终 buffer 都归零。这支持减少数字打包工作确有收益，但不是浏览器整帧、GPU 或呈现性能。

CPU 单测另直接验证：197 个真实 NativeRootPrimitive 对同一线性变换只创建一个投影 writer，每个变化的 revision 只打包一次；重复区间不再重新打包。提交拒绝后不重复打包，但原字节仍重新上传；最初程序销毁后同伴仍正常工作。

## GPU、负载及资源

移动 GPU 探针各 64 帧：

| pass 均值 | 基线 | 候选 |
| --- | ---: | ---: |
| LOD 选择 | 0.324608 ms | 0.324608 ms |
| 绘制数据整理 | **1.405952 ms** | **1.406976 ms** |
| surface | 0.089088 ms | 0.101376 ms |

整理仍是 GPU 主要热点，本补丁没有 GPU 加速结论。探针有设备时间戳量化，不能与 CPU 时间机械相加。

- 移动整卡 GPU 三次采样：基线 49/36/53%，候选 53/53/55%；样本少，不能排除尖峰。
- 移动整卡显存：基线 2819–2827 MiB，候选 2839 MiB；含其他程序，不是模型独占显存。整组峰值分别为 2828、2963 MiB，原始高负载样本保留。
- 浏览器进程树 private 峰值：2480017408B／2472046592B，均低于 8GiB 上限。Node 主进程 2000/16 MiB，子进程 1000/8 MiB，测试并发 2；没有并行浏览器。
- 两组 WebGPU 错误 0，真实提交持续进行；销毁后的 buffer、texture、registry、pending、Resource metadata 全部为 0，转移后 detached 检查均为 0。

## 验证、交付与回滚

- 原生正面／侧面两张 2560×1440 PNG，逐像素逐通道差异 **0**。
- **105 项相关 CPU 测试**通过；新增共享 writer 的次数、跨程序存活、上传失败重试、同帧覆盖拒绝、非版本源行为、Schema/owner/复制与伪造源/退休槽位的准备拒绝。
- 四个 TypeScript strict 项目、五个改动文件 ESLint、三个隔离入口／555 个源码依赖通过，WGSL 开发扫描 117 文件通过。原生组实际执行了模型管线；CPU 替身不当作 GPU 证明。初次 ESLint 的两处测试花括号错误已修正，失败日志保留。
- 候选 3621 条身份记录全部匹配；两个浏览器组共同输入只改变上述三个产品文件，基线快照 SHA 也匹配。CPU ABBA 的两个版本分别绑定这三个文件的基线／候选 SHA。
- 产品修改保留在 Source，**正式 dist／Worker 未替换**，没有提交或推送。普通 Viewer 的 HDR/TAA 集成及九段 240FPS 未在本轮验收。

证据目录：

- `artifacts/migration/naniteSharedUniformWriter/{baseline,candidate}/`：prepared、claim、results、PNG 和实际构建。
- `.ai/subagents_tasks/2026-11-17/naniteSharedUniformWriter/`：冻结计划、配置、精确运行器和命令日志、summary、CPU ABBA、源码快照、workspace.diff、交付回执。

复现命令为受限 Node 执行该目录的 `runWebUeComparison.mjs <baseline.json|candidate.json> <prepare|run>`；CPU 为 `runUnit.mjs`、`runCpuComparison.mjs`。原生预算已经终止，不自动重开这些命令。

回滚时先核对目标文件仍匹配交付候选 SHA，再仅恢复 `baseline/src/` 的三个文件；不能覆盖后来用户修改。保留上一轮共享 MVP 与全部原始／不利样本。

剩余：逐组件使用登记仍有成本，候选 uniform 约 0.302 ms；GPU 整理约 1.407 ms；帧供给／长尾原生原因仍未闭合。下一优先级是 GPU 绘制整理，不能凭本次短窗口宣称稳定 240 FPS 或停顿完全解决。
