# 第二阶段：共享 View 与实例分离

2026-11-16 最新状态：恢复原 CPU 双精度 MVP 的修正版已通过本轮 Nanite 单段模型验收，两个机位 PNG 字节一致、资源最终归零。移动真实提交吞吐 616.12→638.17 次/秒，静止 1545.43→1475.60 次/秒；单次短配对收益有限且有负面长尾，不称稳定提升。详见[当前验收与 LOD 下一步](naniteSharedViewStage2Acceptance.md)。用户要求先聚焦 Nanite，TAA 后续暂停；正式 dist 未替换。

**下文保留各时点的历史执行记录。**其中“等待原生验收”“尚未执行”等描述是当时状态，以以上最新验收记录为准。第一阶段保持独立已验收。早先 GPU 局部线性变换版本虽完成性能/功能运行，但精确像素失败，继续保持拒绝，不能固化；其结果不可归给当前修正版。

## 已执行的有限预算

- 模型性能：第一阶段基线和GPU局部变换候选各一个浏览器，各120秒看门狗；同一03段173原生＋24玻璃、487页驻留闭包、2560×1440原生分辨率、实际NVIDIA/Lovelace，HDR/AA Off。
- 复用既有解除同步探测：独立Chromium开启`--disable-frame-rate-limit --disable-gpu-vsync`，应用仍是原生Worker rAF、OffscreenCanvas、queue.submit和呈现。数值为真实提交吞吐，显示器扫描仍240Hz；不是正常同步FPS或UE同条件性能差。
- 每版静止/移动各预热10秒、测20秒。没有CPU profiler或trace，GPU timestamp在窗口外。
- 额外功能：原high/low一组、原Cesium和UE HDR/TAA质量各一组，均通过，但这些GPU检查针对的是**随后被像素门禁拒绝的局部变换版本**，不能转称当前修正版通过。
- 冻结预算已用完。已发起追加修正版一次120秒模型验收及两项HDR/TAA功能回归的请求；未得到答复前不启动。

任务、原始日志和配置：`.ai/subagents_tasks/2026-11-16/naniteSharedViewStage2/`。

## 被拒绝版本的实测

| 指标 | 基线静止 | 候选静止 | 基线移动 | 候选移动 |
| --- | ---: | ---: | ---: | ---: |
| 提交FPS | 1528.11 | 1470.24 | 376.89 | 653.60 |
| CPU帧wall均值 ms | 0.123 | 0.142 | 2.387 | 1.327 |
| CPU帧wall p95/p99 ms | 0.20/0.30 | 0.30/0.40 | 7.40/8.90 | 2.10/2.80 |
| 帧间隔p95/p99 ms | 1.00/1.20 | 1.00/1.30 | 8.00/9.70 | 2.40/3.10 |
| 最大间隔 ms | 44.10 | 17.90 | 17.80 | 6.10 |
| ≥25/≥50ms次数 | 1/0 | 0/0 | 0/0 | 0/0 |

静止吞吐下降、CPU wall上升同样保留；不只挑选移动收益。两次原生host结果都passed，完全驻留、恢复和销毁通过，但这不包含后来离线执行的精确PNG对照。总体候选因下列像素门禁失败而拒绝，没有改写host原结果。

| 固定机位 | 不同像素数 | 最大通道差 |
| --- | ---: | ---: |
| 正面 | 218 | 142 |
| 侧面 | 160 | 56 |

原门槛为精确一致，没有放宽。完整记录为`artifacts/migration/naniteSharedViewStage2/pixelComparison.json`。被拒版本的Source单独保存于`rejectedGpuLinearSource/`，清单在任务目录`rejectedGpuLinearSources.json`；性能构建和普通HDR/TAA的源码快照也各自保留。

## 已确认的数值变化和修正策略

原算法先在CPU Float64合并`View * modelLinear`，再将MVP收窄到f32，GPU执行`MVP * vertex + View * relativeOrigin`。被拒版本把它改为GPU f32的`View * (modelLinear * vertex) + View * relativeOrigin`。矩阵结合顺序和收窄位置改变，不能因实数数学等价就要求栅格边界精确一致。此处没有捕获每个差异顶点的GPU clip原值，也没有把所有历史长停顿归因于本次回归。

后续[离线归因](naniteSharedViewStage2RootCause.md)已经重建两机位全部173个唯一逻辑cut，命令差异只来自两处物理区间合并；377/378个差异像素符合玻璃贡献增减。离线时CPU覆盖模型没有解释出这378处变化，不能据此声称全是边缘移动；随后单独获准的原生对照已捕获实际深度及可见数量，结果见本文末及独立归因记录。

当前修正版保留原CPU Float64 MVP及原GPU表达式，只分离所有权和数据：

| 数据 | 大小 | 更新和所有者 |
| --- | ---: | --- |
| 静态实例：颜色、anchor high/low | 48B/实例 | 模型创建、变换或材质变化时更新；实例拥有逻辑槽 |
| 逐模型View相关MVP | 64B/实例 | 用原CPU双精度运算，随实际View/模型变更更新；集合统一管理动态槽和批量上传 |
| 公共View：relativeViewProjection、camera high/low | 96B/集合 | 单一共享writer，随实际View/投影变化更新 |

当前shader仍分别做anchor/camera高低位相减，Reverse-Z不变。原生组件和普通glTF共用`ModelViewUniforms`及同一个StaticModelProgram。模型参数使用group0的静态实例/MVP两个binding，View使用group1；group3继续保留给原TAA。没有新pass、RPC、独立GPU owner或提交者。

原生集合销毁所有借用者后释放View和MVP池；普通模型最后一个实际需求移除时释放共享View，准备尚未返回的结果按真实Promise身份撤销并回收。该判断只在异步加载/移除边界，防止已移除模型的迟到原生结果重新发布，不进入帧参数校验路径。额外记录未发布MVP槽，确保绑定准备中途取消也能回收。

GPU局部变换版本曾需要历史kind2以匹配新顺序；恢复CPU MVP后，TemporalGeometry、TemporalSurfaceState和上一帧WGSL已恢复第一阶段原字节，不保留未使用的历史分支。

## 修正版已通过的离线验证

- **367项相关CPU测试、四组strict和三入口隔离构建通过**。构建记录543个源码输入；没有全仓回归。
- 使用两个独立编译的真实生产版本：冻结的第一阶段NativeRootPrimitive/Shader/Backend，以及当前修正版。只在原生writeBuffer边界捕获实际打包结果，不复制业务矩阵算法或CPU模拟栅格器。
- 原目录173个模型，各73个真实轨道视角，共**12629组**。将拆分UBO按原208B字段顺序重新排列，全部字节和SHA相同：`7b30578a90321a1060cd1a30d12d9d1a36fefd96d41462b5c2d85ed7e12916ac`；两边各2626832B，最终buffer账本归零。
- shader当前clip表达式在映射UBO字段名后与第一阶段相同，未改变乘法/加法顺序。该证据支持修正，但不替代原生绑定、像素及HDR/TAA回归。
- 原GPU局部版本期间新增测试曾暴露fixture把`endFrame(false)`误当abort、错误匹配released/destroyed；均保留失败并改为真实`abortFrame`及原错误语义。修正版新增检查还修正了camera只平移时MVP本可不上传的夹具假设、ES2022不支持findLast，以及离线捕获的真实buffer标签后缀。没有放宽生产错误/像素断言。

离线入口：任务目录`verifyPackedModelFields.mjs packedFieldsConfig.json`；结果为`artifacts/migration/naniteSharedViewStage2/packedFields/comparison.json`。两个结果文件按独立版本保存，不覆盖写入；复跑需要新的输出目的地。

## 尚未完成

修正版GPU像素、原生恢复/销毁和性能；修正版Cesium/UE HDR/TAA。当前367项CPU结果不能替代这些门禁，先前654FPS和96B/帧的数值也不能归给当前修正版。修正版按原精度保留逐模型MVP，旋转时计划为公共View＋MVP两批上传，实际计数以获准后的运行结果为准。

本轮进一步修复修正版遗漏的片元ABI：原片元仍按旧80B结构从偏移64读取颜色，而当前绑定为48B/颜色偏移0。产品只改这一份WGSL；新增真实模块声明/上传检查先失败后通过，相关测试现为368项，strict4/isolated3通过。该错误不属于原被拒版本的色差原因。原corrected prepare绑定旧片元SHA，已过期且保留，不能用于启动或验收当前源码。该修正之后的独立原生诊断结果如下。

后续用户单独批准的根因诊断已完成，预算1次/120秒终止：真实同一NVIDIA设备/同一GPU几何/同一cut的旧旧、旧新、新旧、新新以及恢复旧旧，完整精确复现历史218/160像素；377处为greater下玻璃可见片元数量变化，1处为不透明表面胜出变化，未解释0。所有历史/恢复像素差0，几何前后SHA相同、最终GPU/Resource账本0、无WebGPU错误。这确认保留原CPU双精度MVP的修正方向，不构成修正版普通呈现/性能/HDR-TAA验收。两边均反向深度；另行核实UE5.9常规半透明辅助函数用greater-equal而当前Web用greater，但本轮没有改变比较规则。完整调用与证据见[原生归因记录](naniteSharedViewStage2RootCause.md)。

后续LOD/GPU簇选择/GPU meshopt及完整九段仍未实施。没有正式Worker替换、Git初始化、提交、推送、旧工程写入或新增代理。

2026-11-16用户随后明确要求模型比较规则与UE一致。当前普通颜色/HDR和TAA/MRT已独立改为greater-equal，369相关CPU检查、strict4/isolated3及一个新的原生10例等深度/前后遮挡功能门禁通过，见[比较规则验收](modelDepthNearOrEqual.md)。此前根因诊断的greater证据保留为历史版本；新规则不消除CPU双精度MVP修复的必要性，也不等于第二阶段完整性能和两条HDR/TAA已通过。
