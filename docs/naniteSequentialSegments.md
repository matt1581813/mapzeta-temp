# 中国尊依次扩展：三段通过，四段遇到帧率瓶颈

2026-11-17，接续[两段记录](naniteSegmentStreaming.md)。本轮加入真实02、05，达到03＋04＋02＋05四段。**九段240FPS目标尚未完成**；遇到首个性能瓶颈后暂停增加第五段。

## 数据与预算

- 02：218 Nanite＋40玻璃，2656原生页、80玻璃属性流精确重建校验。
- 05：161 Nanite＋24玻璃，3047原生页、48玻璃属性流精确重建校验。
- 三段540 Nanite＋88玻璃＝628组件；四段701 Nanite＋112玻璃＝813组件。sourceMesh集合与真实UE审计相同，未复制03，保留材质、变换、玻璃、精度和簇LOD。
- 三段目录129972344B，四段176244400B，原256MiB metadata预算不变；继续GPU meshopt、CPU紧凑metadata重建和展开后LRU计费。
- Manager仍512MiB、几何逻辑池仍208666624B。夹具旧maximumBackings=256不足以容纳四段279个实际backing，初始化时将有限数量额度设为2048，字节预算不改。
- Scene Worker仍独占Scene/Camera/LOD/GPU/rAF/submit；Resource负责下载/CPU，经专用端口直连。正式dist/Worker未替换。

## 相同整栋机位的短测

实际NVIDIA/Lovelace、2560×1440、正常Worker rAF及compositor呈现、240FPS应用目标。先走60秒完整轨迹，再静止/移动各5秒预热＋12秒采样。HDR/AA关闭，仅模型路径。

| 指标 | 三段基线 | 四段基线 | 四段并行候选 |
| --- | ---: | ---: | ---: |
| 当前视角ready | 21.064s | 28.023s | 28.131s |
| 静止FPS | 238.66 | 234.67 | 229.42 |
| 移动FPS | 236.59 | **225.00** | **219.25** |
| 移动p95/p99 | 4.235/7.035ms | 6.925/9.250ms | 8.335/11.585ms |
| 静止最大间隔 | 23.720ms | **50.165ms** | 33.370ms |
| 静止≥25/≥50ms | 0/0 | **3/1** | 1/0 |
| 移动最大间隔 | 12.480ms | 14.280ms | 17.100ms |
| 移动≥25/≥50ms | 0/0 | 0/0 | 0/0 |
| 移动CPU wall均值 | 1.161ms | 1.731ms | 1.744ms |
| 移动CPU wall p99 | 2.625ms | 3.310ms | 3.560ms |
| 移动整卡GPU样本 | 41/46/48% | 43/56/55% | 32/43/40% |
| 浏览器树private峰值 | 1.89GiB | 2.30GiB | 2.25GiB |
| 整卡显存峰值 | 2675MiB | 3225MiB | 2661MiB |

所有FPS窗口新增下载均为0。三段整组HTTP实际140695400B／2348请求。四段原组关闭前诊断失败，缺少最终http字段，不能将其当0；coldHttp/prewarmHttp和服务器累计数据仍保留。

四段原组加载期有整卡GPU100%样本，完整保留。整卡统计包含其他程序，不能当作本场景独占。50.165ms事件没有trace，尚未归因GC、Dawn注销或驱动等待。

四段原组完成FPS窗口后，CPU采样因夹具漏加--enable-automation失败，未做最后卸载账本断言，整个组仍标FAILED。另一次独立6秒CPU诊断和候选组均完成实际卸载：GPU buffer/texture/registry、pending及Resource metadata计费全部归零，WebGPU错误0。

## GPU候选：去除串行前缀

原nativeGpuDrawCompact.wgsl::prefixRanges由一个GPU线程依次处理701个组件的indexCount/firstIndex，每个物理BANK均执行。候选改成256 lane分块scan，跨256/512边界传递相同carry，保持组件顺序和u32结果；不增加pass/buffer/生产读回，不改LOD或画质。

- 真实701组件×6BANK×front/side/moving-end/restore四个边界，逐项验证firstIndex等于按indexCount累加，instanceCount和其他indirect字段正确，输出未超物理容量。
- 两张正侧2560×1440 RGBA截图与基线逐字节一致，差异0；实际新帧和卸载通过。
- FPS窗口外64帧GPU探针：整理 **1.428480→0.847872ms，减少40.64%**；选择0.329728→0.331776ms，surface0.108544→0.103424ms。时间戳粒度65.536μs。
- 该证据支持降低此GPU工作的成本，**不支持整体FPS加速**。候选FPS反而更低，不能称240FPS问题已修复，也不能仅凭两次短测确认shader造成帧率下降。

**候选隔离保留，默认Source按SHA恢复实验前基线。** 候选源码、已测构建和diff保留；正式dist/Worker没有切换。

## CPU证据与未采用的改动

独立6秒移动CPU profile约6994.7ms采样范围，idle约4398.5ms；993.8ms self样本归在实例DrawBindings.writeUniforms→SurfacePassBindings→ModelViewBindings路径，共享View对应self仅约16.2ms。这是实例uniform路径热点证据；**内联调用的self归属不能直接等同于数组循环本身的成本**。

使用真实NativeRootPrimitive/ModelView/DrawBindings/UniformPageSet进行CPU-only ABBA，仅原生GPU端点使用既有fixture。813组件、100帧预热、600帧CPU工作：私有writer数组不冻结没有稳定收益；创建时组合writer调用也受基线波动影响，均未采用。首个CPU夹具缺上传端点的失败日志保留，补齐native-only端点后才有结果。Node/V8结果不是浏览器FPS，不能据此解释Chrome全部耗时。

## 下一步与未完成项

离线核对：701个Nanite的旋转均identity、缩放均1；112玻璃同样如此，考虑米/厘米转换，共两类linear矩阵。当前每个NativeRootPrimitive仍各自计算/打包64字节MVP。下一步可验证按实际linear变换共享投影值/slot/更新，同时保留实例颜色、高低位位置和生命周期。**尚未实现，也未证明是整个帧率问题的唯一原因。** 仍需区分JS计算、Chrome/GPU服务及帧送达等待，不调整限帧器掩盖问题。

01、06、bottom、07、top尚未加入；顶部701唯一几何／1702组件的共享实例与MASK未接入Web。普通Viewer HDR/TAA、动态追加段的渐进发布、云端网络及九段240FPS均未验收。

## 验证、证据和回退

- 154相关CPU测试、4个strict工程、117个WGSL词法检查通过；候选module/pipeline在真实NVIDIA编译执行通过。候选及恢复基线的三入口隔离构建分别通过，均555输入，未写正式dist。
- 三段、四段、短诊断和候选四个原生claim均终止，不自动追加轮次。旧03/04、129层、十分钟、UE性能未重跑；新增UE导出正常退出，原引擎警告另保留。
- 全量记录：artifacts/migration/naniteSequentialSegments/下的through-02、through-05、through-05-diagnostic、through-05-parallel-prefix。CPU profile在diagnostic目录，根summary.json汇总全部样本。
- 计划、配置、日志、progress、源码快照及workspace.diff：.ai/subagents_tasks/2026-11-17/naniteSequentialSegments/。保留错误测试入口配置及修正日志，不记作产品故障。
- candidate/和baseline/保留shader同路径。sourceDisposition.json确认默认Source恢复SHA=67371f643cc714bc77b7418397f700b79b6851494bd9f0e45b339ec992ff0e39。后续试验先核对当前文件，不能覆盖其他会话修改。
- 大数据在D:/aitmp/mapzeta-nanite/artifacts/migration/naniteSequentialSegments/02、05及累计catalog；旧03/04 compact资产只读复用。无文件删除。
