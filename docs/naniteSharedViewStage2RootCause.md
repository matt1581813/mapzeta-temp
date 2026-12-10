# 第二阶段画面差异：离线归因与片元布局修复

2026-11-16。首先离线调查被拒 GPU 局部变换版本的 218/160 个差异像素，随后用户明确批准一组 120 秒原生诊断。**原生同设备四组合现已完整复现历史差异，并将全部 378 个颜色变化定位到实际可见性结果：377 个是玻璃通过深度测试的数量变化，1 个是不透明表面胜出变化。**正式 Worker/dist 未替换；修正版完整性能和 HDR/TAA 验收仍未运行。

## 已确认的范围

### 1. 两份保存结果的逻辑 LOD 相同

原结果的 `restored`、`side` 中，每个组件的三角形数、簇数、选择修订号、活动修订号和页面可用性相同，事务均已结算。但仅有这些标量原本不足以证明 cut 相同。

新增离线入口 `inspectFrozenCuts.mjs config.json` 编译**冻结第一阶段生产代码**，使用真实 Camera、NativeLodState 和 NativeGeometryBank.retainRanges：

- 两个冻结版本的 NativeLodState、NativeGeometryBank 源码逐字节相同。
- 使用原截图机位、原 173 个 LOD 目录、实际保存的页面驻留和物理地址。
- 对实际迟滞规则穷举当前 nominal、1.1、0.9 三种扫描。已结算的 cut 只能是 nominal，或与本机位两个 band 扫描之一完全相同。
- 依据保存的三角形数、簇数筛选后，每个机位的 **173/173 个组件都只有一个可能的 selected mask**，无缺失、无歧义。两版由此得到相同逻辑 cut。
- 使用原生产 retainRanges 映射保存地址，只替换原生 pin 副作用，没有重写映射算法。

| 机位 | 基线命令数：保存/重建 | 候选命令数：保存/重建 | 不透明三角形数：两版 |
| --- | --- | --- | --- |
| 正面 | 481/481 | 479/479 | 966,728 |
| 侧面 | 476/476 | 474/474 | 963,704 |

两条命令差异全部来自 `mesh56` 的 17→16、`mesh57` 的 4→3：候选分配让相邻物理索引区间可以多合并一次。没有因此减少逻辑三角形。原结果并未保存安装后的完整 GPU 位置/索引；**上述结果不等于证明不同分配下的 GPU 解码内容也相同**。

结果：`artifacts/migration/naniteSharedViewStage2/rootCause/cutEvidence.json`，包含逐组件唯一 mask、原始逻辑 spans、两版物理 spans 与源码 SHA。

### 2. 透明排序、材质和公共相机字段一致

- 原保存结果的 24 个玻璃排序在各机位逐项相同。
- 从两个冻结版本的真实 NativeRootPrimitive/UniformPacker/writeBuffer 捕获 197 实例×2 机位，共 394 组。world64、View64、颜色、公共投影 f32、anchor/camera high-low 均相同。
- 24 个玻璃均为同一颜色 `[0, 0.5028864741325378, 0.7529422044754028]` 和 alpha `0.3499999940395355`。
- 原 StaticModelProgram 使用 `depth32float`、`greater`；玻璃不写深度，采用 source-over。这个设置在两版没有变。

### 3. 差异表现主要是玻璃贡献数量变化

| 机位 | 不同像素 | 精确符合增/减一层玻璃的颜色关系 | 两层 | 未匹配 |
| --- | --- | --- | --- | --- |
| 正面 | 218 | 216 | 1 | 1 |
| 侧面 | 160 | 160 | 0 | 0 |

377/378 个像素符合该颜色关系。正面唯一未匹配点为 `(1613,877)`，由 `[105,178,215]` 变为 `[108,182,219]`。这是颜色证据，不是逐片元通过深度测试的真实计数。

### 4. 数值变化已经复现，实际栅格/深度归因尚未闭合

原公式：CPU Float64 计算 `P*L`，收窄 MVP，再由 GPU 计算 `MVP*v + P*relativeOrigin`。

被拒公式：先收窄 P/L，由 GPU 计算 `P*(L*v) + P*relativeOrigin`。

SHA 核对实际提交玻璃流后，对 102,596 个顶点、61,152 个三角形进行 CPU RN32 数值诊断。逐次乘加模型下：

| 机位 | 最大屏幕坐标差 | 最大 NDC 深度差 | 顶点 f32 深度变化数量 |
| --- | --- | --- | --- |
| 正面 | 0.000116941 px | 4.85427e-11 | 4,484 |
| 侧面 | 0.000104107 px | 4.85615e-11 | 6,738 |

在假设 8-bit 子像素量化和 top-left 规则的模型中，378 个差异位置均未预测出任何玻璃三角形覆盖改变。因此，**不能直接声称这批色差全部是玻璃边界移动**；玻璃与不透明表面的严格深度比较更值得验证。

限制：未测得实际 GPU 子像素位数；CPU 模型不是 GPU 顶点输出或原生栅格器；没有实际不透明深度平面。已有 `gpuFused` 栏同时改变 common term 和局部计算，相对基线 separate 的差异不能全部归因于重结合。没有用该栏判定具体根因。

结果：`pixelSamples.json`、`baselineTransforms.json`、`rejectedTransforms.json`、`clipAnalysis.json`，均位于上述 rootCause 证据目录。

## 本轮另行发现并修复的明确代码错误

当前恢复 CPU MVP 的修正版将 group0/binding0 改为 **48B 静态实例**，颜色偏移为 0。但 `staticModelFragment.wgsl` 仍声明旧 `mvp + color`，颜色偏移为 64，结构需要 80B，与真实 48B 绑定不一致。

该问题会违反原生绑定/着色器布局要求，且通过早前的打包字节对照无法发现：后者验证 CPU 写入，没有检查片元模块实际读取位置。**它属于尚未原生运行的修正版，不解释原被拒版本的 218/160 色差**；被拒版本的 112B 结构仍将颜色放在偏移 64。

最小产品补丁只有 `src/render/features/model/shaders/staticModelFragment.wgsl`：片元阶段采用与顶点阶段一致的 `color / anchorHigh / anchorLow` 48B 结构，没有更改变换、混合、深度、帧管理或资源生命周期。

`tests/render/NativeRootPrimitive.test.ts` 新增一项真实生产路径测试：捕获送到 native shader 边界的两个模块，检查实际静态实例声明一致；再执行生产 writer，核对实际 48B 上传中颜色位于开头。它是源码/ABI 和打包验证，不是假装原生 GPU 编译通过。

## 验证与源码身份

- 新测试在正确初始化的 fixture 中先因真实旧片元声明失败，修正后通过。首次 fixture 漏建 Buffer Manager、首次回收顺序错误的失败也完整保留，没有吞掉。
- 368 项相关 CPU/资源/原生边界测试通过；四组 strict 通过；三入口隔离构建通过，记录 543 源输入；本次修改测试的格式/lint 通过。
- 新旧三入口构建清单对照，本轮唯一变化的产品输入为上述片元 WGSL。
- 旧 SHA：`337428938fa9ff60ab20264afa58c8e353283cb1fa9cd29725f2c08e19ca20bd`。
- 新 SHA：`c1ea0a0bde80f83ad11a7673d7ade04b31594fbd40326da0a103c9bf21b98e98`。
- 原 corrected/nativePrepared.json 与 corrected/prepared.json 绑定旧片元 SHA，现已过期。保留原文件，后续必须准备独立目录，不能用旧清单宣称当前源码通过。
- 本轮 GPU/FPS/实际 PNG 验收均未运行。654 FPS 仍只属于被拒版本。

实际入口（工程根目录执行，Node 主堆 2000/16 MiB、测试子进程 1000/8 MiB/并发2）：

```powershell
node --max-old-space-size=2000 --max-semi-space-size=16 .ai/subagents_tasks/2026-11-16/naniteSharedViewStage2/rootCause/inspectFrozenCuts.mjs .ai/subagents_tasks/2026-11-16/naniteSharedViewStage2/rootCause/config.json
node --max-old-space-size=2000 --max-semi-space-size=16 tools/nanite/interop/runNativeResidencyUnit.mjs .ai/subagents_tasks/2026-11-16/naniteSharedViewStage2/unitConfig.json
node --max-old-space-size=2000 --max-semi-space-size=16 tools/typecheck.mjs tools/projectConfig.json
node --max-old-space-size=2000 --max-semi-space-size=16 tools/build.mjs .ai/subagents_tasks/2026-11-16/naniteSharedViewStage2/rootCause/isolatedBuildConfig.json
```

离线归因输出采用 `wx`，不能原路径覆盖。复查读取保存 JSON 即可；如需重新生成，先指定新的输出路径。

## 原生诊断前冻结的验证范围

下一轮应在一个实际 NVIDIA device、同一份 GPU 几何、同一已锁定 cut/排序/机位中交叉切换不透明和玻璃的旧/新变换：旧/旧、旧/新、新/旧、新/新，最后恢复旧/旧。保留原深度与 source-over 语义；另用仅诊断的无深度玻璃覆盖计数和真实不透明 depth32float 读回，区别覆盖与深度。

只有原旧/旧及新/新能重现历史差异，且实际输入身份闭合后，才能把交叉结果用于解释历史事件；若未复现，记录当前证据不足，不能自动追加。该诊断只定位原因，不用于申报性能/产品验收，不更换正式 Worker。

原冻结预算已结束。新诊断单独获准：1 个浏览器、120 秒、仅原 03 单段两机位，不做长测、九段、129 层或 HDR/TAA 扩展。具体冻结合同见任务 rootCause/nativeDiagnosticPlan.json，以下保存实际执行结果。

回滚本轮 ABI 补丁时，只恢复上述片元文件的旧 SHA，并同步撤回新 ABI 测试；不要恢复或覆盖整个第二阶段源码。旧布局本身不适用于当前 48B 修正版，因此回滚用于复现实验，不是可用交付。

## 已执行：同设备、同几何四组合原生对照

用户答复“可以 继续查吧”后执行，新增预算只消费这 **1 次**，没有自动重试。2026-11-16 07:22:27.880–07:22:41.362 UTC，主机记录约 13.482 秒；实际 Worker 为 NVIDIA/Lovelace，主屏和 drawingBuffer 均 2560×1440。

### 执行链路与输入约束

- 复用原 full03 Scene/Resource 夹具的加载、487 页工作集、原 NativeModelCollection、真实 OffscreenCanvas 和 Worker rAF。未更换主线程渲染或独立 GPU owner。
- 测试适配只在隔离构建给原夹具增加一个冷端诊断命令。原 Scene 持续出新帧，诊断 render/copy pass 附加到原 Backend 当前帧 encoder，由其原 FrameTransaction/queue.submit 提交。
- 每机位强制使用已重建的唯一历史逻辑 cut，再经真实 NativeGeometrySet 暂存/实际提交结算；锁定原玻璃排序。173+24 个组件的实际已安装 GPU position/index buffer 和 draw ranges 被四组合共同借用。
- 对六个 BANK 的完整 GPU position/index 流，诊断前后均读回 SHA，相同。四组合没有重建几何、重新安装页面或改变资源分配。
- 使用冻结旧/新 WGSL 顶点表达式、各自原 208B/112B ABI、同一旧片元源码和完全相同的实际颜色/相机/anchor 字段；维持 depth32float、greater、玻璃不写深度、原 cull 与 source-over。
- 额外计数 pass 是诊断：无深度玻璃总覆盖计数、原 greater 深度下的可见玻璃计数，目标 r16float。实际最大计数 8，全部是精确有限整数。它们不属于新增产品 pass。
- 实际深度使用 depth32float COPY_SRC 读回，不用 CPU 栅格器或假想深度代替。所有读回均在原提交被接受之后 mapAsync，queue.onSubmittedWorkDone 调用数为 0。

### 有效性门禁完全闭合

| 机位 | 旧不透明/旧玻璃与历史基线 | 新不透明/新玻璃与历史拒绝候选 | 恢复旧/旧 | 原差异复现 |
| --- | --- | --- | --- | --- |
| 正面 | 0 不同像素 | 0 不同像素 | 0 不同像素 | 218，最大通道差142 |
| 侧面 | 0 不同像素 | 0 不同像素 | 0 不同像素 | 160，最大通道差56 |

因此，这次交叉对照解释的是原历史事件，而不是仅仅创造了另一个相似的画面。

### 实际片元/深度归因

| 机位 | 原颜色变化位置 | 这些位置玻璃总覆盖计数变化 | 玻璃深度通过数量变化且不透明颜色未变 | 不透明表面胜出变化 | 未解释 |
| --- | --- | --- | --- | --- | --- |
| 正面 | 218 | 0 | 217 | 1 | 0 |
| 侧面 | 160 | 0 | 160 | 0 | 0 |

四组合进一步区分是哪侧变换引发可见性变化。下表只统计上述 377 个深度可见性点，单独切换从旧/旧出发，不把数量简单相加成独立贡献：

| 条件 | 正面 | 侧面 |
| --- | --- | --- |
| 仅切玻璃可触发，单切不透明不触发 | 47 | 66 |
| 仅切不透明可触发，单切玻璃不触发 | 169 | 88 |
| 任一单切都能触发 | 0 | 2 |
| 两者一起切才触发 | 1 | 4 |

例如正面 `(1103,331)`：不透明颜色两版同为 `[247,247,247]`；深度从 `0.0005640290910378098` 变为 `0.0005640291492454708`，**正好 1 个 float32 ULP**。旧/旧和旧不透明/新玻璃各有 2 个玻璃片元通过，新不透明/旧玻璃及新/新都只剩 1 个，颜色随之从 `[105,178,215]` 变为 `[161,205,228]`。这里不透明变换单独切换就足以触发原结果。

唯一不透明颜色变化仍是正面 `(1613,877)`：不透明从 `[247,247,247]` 变为 `[255,255,255]`，深度从 `0.0005409528384916484` 变为 `0.0005330672720447183`；四组合的玻璃可见数量都为2，最终玻璃混合后的颜色变成 `[105,178,215] → [108,182,219]`。这不是增减玻璃层，也不能笼统说是所有位置都只有1ULP误差。

全图玻璃无深度覆盖计数另有正面2、侧面5处变化，**均不在原378个色差位置中**；没有隐去这组不利/边界数据。全图不透明深度发生变化的位置为13,028/41,451；其中只有少量最终影响颜色，不能把所有深度变化都算成画面缺陷。

### 能确定的原因与保留的边界

已确认的应用改动是将 CPU Float64 的 `P*L → f32 MVP` 改为 GPU f32 的 `P*(L*v)`。在实际相同 GPU 几何、逻辑 cut、材质和排序下，这个替换足以精确复现历史输出；实际 greater 深度可见性计数和不透明表面结果解释了全部378个色差。可以据此拒绝“实数等价即精确像素等价”的优化方案，保留原 CPU MVP 精度。

尚未读回每个原生顶点的实际 clip 坐标或逐三角形/逐片元身份，也未捕获驱动生成的 FMA 指令。因此不宣称每处都是同一种共面情况、某条原生指令，或任何不同设备/UE-Web 画面差异都由此产生；当前无需追加 GPU 轮次来支持以上可见性结论。

### 回答反向深度与 UE 的关系

本机 UE5.9 源码 `Engine/Source/Runtime/RHI/Public/RHIDefinitions.h:287` 定义 near=1/far=0/IsInverted=1，`CF_DepthNearOrEqual = CF_GreaterEqual`。`Renderer/Private/TranslucentRendering.h:148` 的常规半透明辅助函数在启用深度测试时使用 `false, CF_DepthNearOrEqual`，即只读深度且允许相等。

所以确有一个需要单独对齐的比较语义：该 UE 辅助路径使用 **greater-equal**，当前 Web 静态模型是 **greater**；两者都反向深度。本轮 Web 基线/候选比较规则完全相同，原差异的触发因素是变换精度/结合顺序。没有把比较规则改成 greater-equal、添加深度偏置或切正向深度来通过原门禁。

### 测试结果、负载与剩余交付

- 新夹具独立 strict 检查通过；prepare 保存347个源码身份、406个输入/构建身份，运行前后 SHA 均通过。准备阶段曾因 Windows 路径斜线比较失败，另有一次离线审计用 GBK 读取 UTF-8 失败；都发生在浏览器 claim 前，原记录保留。
- 正面/侧面诊断期间原 Backend 接受448/417个真实新帧，非旧帧回放；零 WebGPU 错误。最终 buffers/textures/registry/requests/Resource metadata/managed backing 全0。
- 整卡采样 GPU 0–98%，峰值整卡显存2525 MiB，最小可用 RAM约43.12 GiB，已采样的 Node+浏览器后代 private memory 峰值约1.38 GiB。整卡数值含其他程序，且本轮有额外诊断 pass/读回，**不用于 FPS、p95/p99 或常规 GPU 开销评价**。
- 本轮没有修改产品源码，沿用此前48B片元ABI修复和保留CPU MVP的修正版；正式Worker/dist未替换。普通修正版性能、精确正常呈现 PNG 与两条HDR/TAA完整验收仍未执行，不能使用原拒绝候选654FPS作为修正版收益。
- 预算已终止，不继续追加样本。下一步只在另行确定的修正版验收中检查正常路径，不再重复本轮根因试验。

实际命令：

```powershell
node --max-old-space-size=2000 --max-semi-space-size=16 node_modules/typescript/bin/tsc --project .ai/subagents_tasks/2026-11-16/naniteSharedViewStage2/rootCause/tsconfigDiagnostic.json --noEmit
node --max-old-space-size=2000 --max-semi-space-size=16 .ai/subagents_tasks/2026-11-16/naniteSharedViewStage2/rootCause/prepareDiagnosticInputs.mjs .ai/subagents_tasks/2026-11-16/naniteSharedViewStage2/rootCause/nativeConfig.json
node --max-old-space-size=2000 --max-semi-space-size=16 .ai/subagents_tasks/2026-11-16/naniteSharedViewStage2/rootCause/runNativeTransformDiagnostic.mjs .ai/subagents_tasks/2026-11-16/naniteSharedViewStage2/rootCause/nativeConfig.json prepare
node --max-old-space-size=2000 --max-semi-space-size=16 .ai/subagents_tasks/2026-11-16/naniteSharedViewStage2/rootCause/runNativeTransformDiagnostic.mjs .ai/subagents_tasks/2026-11-16/naniteSharedViewStage2/rootCause/nativeConfig.json run
python .ai/subagents_tasks/2026-11-16/naniteSharedViewStage2/rootCause/analyzeNativeDiagnostic.py .ai/subagents_tasks/2026-11-16/naniteSharedViewStage2/rootCause/nativeConfig.json
```

原始结果：`artifacts/migration/naniteSharedViewStage2/rootCause/native/results.json`；逐像素四组合颜色、计数、实际深度及其bit值：`pixelAttribution.json`；每机位15份SHA绑定的无损读回和4张RGBA PNG位于该目录的`front/`、`side/`。单一browser claim和源码快照保留，禁止重新运行已消费配置。
