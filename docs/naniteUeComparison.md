# UE九段与Web四段：性能边界和具体热点

后续进展：同日已完成 [共享投影矩阵与槽位的单因素验收](naniteSharedProjection.md)。本报告保留修改前的原始对照和未解决边界；后续帧率不能替换本报告中的历史样本。

2026-11-17。用户要求核对UE九段是否超过240FPS，并定位Web瓶颈。本轮只做对照和诊断，**没有修改产品实现，也没有将解除同步当作修复**。

## UE记录核实

原UE5.9运行确实为九段3218组件，RTX4080 Laptop、Ryzen7945HX、2560×1440，Unlit、HDR/AA关闭、正常簇LOD、保留567玻璃组件。原生offscreen、VSync及帧率上限关闭：

| 窗口 | FPS | p95/p99 | 最大间隔 |
| --- | ---: | ---: | ---: |
| UE九段静止30秒 | **326.10** | 3.491/3.747ms | 4.551ms |
| UE九段移动30秒 | **310.95** | 3.700/4.059ms | 25.946ms |

已重新核对原capture/summary.json、engine.log、静止/移动QPC数据路径、分辨率和相机。engine.log确认实际D3D12 Adapter0为NVIDIA。原timingsAndCounters只有BeginFrameInterval，**没有可用的GT/RT/GPU逐帧耗时，不能猜测补齐**。这是游戏帧离屏吞吐，不是240Hz显示器物理呈现326帧。

原UE记录状态为`measured-not-visually-accepted`，并保留一条启动期FText自动化错误；本轮核实的是已有吞吐记录，不代表九段最终画质、HDR/TAA或全部错误门禁已通过。其整卡GPU均值为静止51.47%、移动48.57%；这是整卡统计，不能当作本进程独占负载。

## 新Web诊断

真实四段701 Nanite＋112玻璃，使用相同整栋机位和轨迹。默认串行prefix Source保持不变。两个独立组都先走60秒轨迹，再各5秒预热／12秒静止与移动采样；实际NV/Lovelace、2560×1440、5μs时钟、专用Scene/Resource Worker、真实submit和compositor。20个固定CPU边界，无逐draw计时。

| 指标 | 正常呈现，目标240 | 解除同步诊断 |
| --- | ---: | ---: |
| 静止FPS | 230.42 | 143.52 |
| 移动FPS | **232.41** | **137.80** |
| 移动p95/p99 | 5.135/8.345ms | 9.200/10.310ms |
| 移动最大间隔 | 13.945ms | 14.820ms |
| 静止最大间隔 | 29.920ms | **71.170ms** |
| 静止≥25/≥50ms | 2/0 | 2/2 |
| 移动≥25/≥50ms | 0/0 | 0/0 |
| 移动帧CPU wall | 1.457ms | 3.424ms |
| 移动native rAF数 | 2790 | 1655 |
| 移动实际提交数 | 2790 | 1655 |
| 限帧拒绝数 | **0** | **0** |
| 测量期新增下载 | 0 | 0 |

分位数按保存的summary.json口径列示。正常组静止p95/p99为6.325/9.045ms，解除同步组为12.065/14.155ms。正常移动窗口仅有两次整卡GPU采样，分别为56%和52%，整卡显存均为2626MiB；不能由这两个样本证明整个窗口无GPU尖峰。解除同步移动窗口的三次整卡采样为28%、34%、37%，显存3793MiB；这些不是场景独占显存。

解除同步采用原有null目标及Chrome禁帧率/禁vsync参数，没有改限帧算法。该组多个CPU阶段同步变慢，是保留的不利结果，**不能仅据两次顺序运行断言标志导致变慢，不能挑掉它或虚构超过240的结果**。所有共同输入SHA相同；不同的是初始化参数及对应构建。GPU SM整组记录有510–2475MHz变化，CPU测量期频率没有记录；事后WMI值和Turbo电源方案不证明此前每帧频率，不能据此确定功率/温度原因。

这仍不是相同场景的UE/Web速度倍率：UE为九段离屏，Web为四段真实浏览器呈现；解除同步样本尚有未解释的整体时段变化。两者只能并列事实，不能直接声称Web比UE慢多少倍。

## 已确认的帧内热点

正常组移动CPU边界，19个相邻区间相加与整帧标记1.456328ms精确闭合：

| 区间 | 均值 | 占标记帧CPU |
| --- | ---: | ---: |
| 实例uniform写入／使用登记 | **0.802386ms** | **55.1%** |
| 模型准备（含矩阵、GPU LOD准备与包收集） | **0.323458ms** | **22.2%** |
| bundle准备／执行 | 0.118860ms | 8.2% |
| uniform flush，包括真实writeBuffer | 0.077178ms | 5.3% |
| 几何选择／整理命令编码CPU | 0.035665ms | 2.4% |
| 呈现纹理及附件准备 | 0.016004ms | 1.1% |
| queue.submit调用CPU | **0.011174ms** | **0.8%** |
| command finish及此前native收尾 | 0.002207ms | 0.2% |

其余轨迹、Scene帧前/帧尾和结算保存在summary.json。共有4318个固定draw包、813套bindings、701个bundle ranges。没有证据认为CPU调用queue.submit本身是当前平均耗时大头；GPU服务端和呈现等待不包含在这一短调用内，不能由此排除它们。

静止时没有uniform上传，uniform路径仍约0.379542ms，说明保留值的使用登记和逐组件调度本身也有成本。不是每帧都上传了静态材质，也不能简单删除生命周期保护。

### MVP重复工作已核对到字节

实际数据只有两类linear变换：701个Nanite一类、112玻璃按厘米转米后一类。当前NativeRootPrimitive却各自持有projection slot、计算relativeViewProjection×linear并打包64字节MVP。

移动每帧实测5次uniform上传，共**207456B**，正好等于：

- 813个MVP slot，256B对齐、span上传，四个buffer合计**207360B**；
- 公共View **96B**；静态placement没有新增上传。

64字节有效矩阵重复计算/打包，以及813套writer入口，是优先减少的具体工作。span中的对齐空隙是此前减少上传调用的明确取舍，不能单独当成错误。物理上传只有0.077ms，优化重点应先放在每实例计算和writer工作。

若按实际linear变换共享投影值/slot，理论上本数据可只更新两个64B MVP，加同页span的对齐和96B View，共约416B／2次上传。**这是未实现的设计目标，不是实测优化结果，也没有证明它能单独恢复240FPS。** 必须保留CPU双精度、Cesium high/low、实例颜色/位置、拒绝提交重试和生命周期。

## UE架构中可借鉴的具体区别

已读取本地实际5.9源码：SceneData.ush从GPU场景按InstanceId读取LocalToRelativeWorld和PositionHigh；NaniteVertexFactory.ush使用实例数据与Transforms.TranslatedWorldToClip；NaniteRasterizer.usf的ResolveView传递共享NaniteView矩阵。

这条Nanite路径组织的是持久实例数据＋共享View，着色器消费组合结果。当前Web则在CPU上为每个组件重算并打包完整MVP，并生成组件×物理BANK的draw包。可以借鉴共享所有权和批量数据组织，**不能据此声称UE完全没有CPU组件更新或断言某个UE drawcall数**。Web的相机变化不应必然复制同一linear投影813遍。

源码位置：

- Web：src/render/features/virtualGeometry/NativeRootPrimitive.ts::prepareFrame；src/render/features/model/ModelViewUniforms.ts；src/render/gpu/shaders/DrawBindingCompiler.ts::DrawBindings.writeUniforms；src/render/gpu/WebGPUBackend.ts::draw/flushUniformPages。
- UE：D:/ue_code/UE_5.9-preview-source/Engine/Shaders/Private/SceneData.ush，约1140–1167；Nanite/NaniteVertexFactory.ush，约217/308；Nanite/NaniteRasterizer.usf，约188–200。

## FPS供给边界，尚未闭合的部分

正常移动窗口2790次native rAF全部渲染，实际提交2790次，cadence拒绝为0。因此**这组232FPS不是应用限帧器主动舍弃回调造成**。

相邻渲染间隔扣除上一帧测得CPU工作，平均约2.85ms位于被测render函数之外。它包括Worker其他任务、反馈回调/GC、OS调度、浏览器与原生呈现等待；不能直接叫GPU等待或GPU-busy背压，也不能把帧CPU与GPU探针耗时机械相加。

帧供给数值说明差距发生在哪个边界，尚未证明具体原生等待对象。以前Cesium捕获的Dawn注销/ACK链是不同事件，不能直接挪来解释当前四段或71ms样本。下一轮若要唯一归因，需同次短trace同时关联Worker任务、GPU服务和BeginFrame；本轮未自动追加第三组。

GPU探针位于FPS窗口外，正常移动64帧：选择0.332800ms、整理1.408000ms、surface0.097280ms。整理仍为GPU pass中的主要成本；上一轮并行前缀候选的GPU收益与整体FPS未通过记录继续保留，不改写为成功。

## 验证与交付

- 两组均passed、WebGPU错误0，buffer/texture/registry/pending及Resource metadata最终归零。仍持续提交真实新帧，不是旧帧复用。
- 产品代码、shader、正式dist/Worker未修改；所有插桩仅存在独立诊断构建，输入/观察版本/构建都有SHA。normal初次准备在启动前修正窗口关闭时机，未创建原生claim；不记作一次失败原生组。
- 收尾重新流式核验两组各3623条身份记录，去重后3629个输入全部匹配，零冲突、零变更；串行prefix源码仍为67371f643cc714bc77b7418397f700b79b6851494bd9f0e45b339ec992ff0e39。核验回执见任务目录delivery.json。
- 证据：artifacts/migration/naniteUeComparison/normalBoundaries与unlocked，各自prepared/claim/results；summary.json包含每帧CPU边界、闭合、rAF、GPU和负载数据。配置、计划、精确运行器、辅助源码及日志在.ai/subagents_tasks/2026-11-17/naniteUeComparison/。
- UE原证据：D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-nine-default/capture/。没有重跑UE、旧03/04、129层或十分钟组，没有新代理。
- 优先建议：先以共享MVP/更新所有权做一个有明确像素、坐标、生命周期和CPU收益门槛的单因素修改，再测整体帧供给；不继续改写通用writer循环，不改限帧器伪造240，不增加第五段掩盖四段瓶颈。
