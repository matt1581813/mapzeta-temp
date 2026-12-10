# 已完成 GPU LOD 模块阶段验收单

日期：2026-11-17。结论：**已完成模块范围验收通过**。本次未修改产品实现，未接入正式模型集合或替换正式 Worker。

验收任务：`.ai/subagents_tasks/2026-11-17/naniteGpuLodAcceptance/`。机器可读结论与身份审计：`delivery.json`、`evidenceAudit.json`、`acceptedSourceIdentity.json`。唯一原生组已结束，不自动追加测试。

## 1. 验收范围与逐项结果

| 已完成项 | 结果 | 证据与边界 |
| --- | --- | --- |
| GPU LOD 元数据、Cesium high/low及物理索引 | 通过 | 本次相关CPU测试；旧单BANK与本次多选择存储BANK原生比较 |
| 透视／正交、粗细LOD、缺失页parent回退、迟滞 | 通过 | 原CPU数值测试和10场景原生选择/请求/间接参数/画面比较；不据单个配置场景声称每个质量阈值都产生不同画面 |
| 固定8组件批量选择，共享相机/六平面 | 通过 | 原实际设备单BANK、本次4个选择存储BANK执行；组件workgroup语义保留 |
| 实际限制下自动存储分组和dispatch分组 | 通过（模块范围） | CPU覆盖dispatch3/物理8192B分组及单组件过大拒绝；本次真实GPU执行8192B测试窗口下自动生成的4组 |
| 稀疏配置/就绪更新、未编码重试、独立历史 | 通过 | 相关生产实现CPU测试；本次多BANK混合就绪和提交拒绝后的完整恢复 |
| 稳定帧复用及真实新帧 | 通过 | 本次32次真实render/submit；新增选择compute、writeBuffer、buffer、bundle、completion与生产CPU选择扫描均0 |
| 部分创建失败、abort/submit拒绝、关闭到零 | 通过 | 本次CPU原生边界故障测试、实际queue.submit拒绝恢复、最终所有资源账本0 |
| WGSL开发期保留字门禁 | 通过 | 本次114文件检查、7项真实CLI/词法测试、共同单组件与批入口实际原生编译 |
| 已做短性能对照与CPU分段定位 | 证据核验通过 | 当前源码/构建身份与既有结果相同，保留本组结果的适用范围；本次没有重新跑性能 |

“通过”仅覆盖已有固定成员原型及相关基础模块。不是普通Viewer/流式完整Nanite或最终产品的全量验收。

## 2. 本次重新执行的检查

| 检查 | 实际结果 |
| --- | --- |
| 相关CPU/原生API边界及WGSL测试 | **33通过，0失败，0跳过** |
| 四项目strict | main/render/resource/tests全部通过 |
| 相关TS静态检查 | 15文件，0错误/警告 |
| WGSL扫描 | 114文件通过 |
| 普通三入口隔离构建 | 3入口、550源输入通过；未写正式dist |
| 新原生正确性组 | 1组、8组件、10场景通过，30张三路径原PNG保留 |

测试入口仍使用项目原有脚本：

```powershell
$env:NODE_OPTIONS='--max-old-space-size=2000 --max-semi-space-size=16'
node tools/runUnitTests.mjs .ai/subagents_tasks/2026-11-17/naniteGpuLodAcceptance/projectConfig.json
node tools/typecheck.mjs .ai/subagents_tasks/2026-11-17/naniteGpuLodAcceptance/projectConfig.json
node tools/build.mjs .ai/subagents_tasks/2026-11-17/naniteGpuLodAcceptance/projectConfig.json
```

33项包括原GPU LOD/CPU LOD/提交事务/批准备测试、WGSL检查测试及新增两项验收夹具恢复测试。新夹具测试验证临时准入对象在成功和实际创建失败后均恢复原设备属性，部分backing归零。

## 3. 新原生验收的真实边界

实际 Scene Worker `nvidia/lovelace`，Chrome157.0.8103.79，主屏及canvas backing2560×1440，主屏240Hz。保留真实OffscreenCanvas、Scene/Resource Worker、rAF、原Backend提交与compositor；HDR Off/AA Off。

真实 device 授予：`maxBufferSize=268435456 B`、`maxStorageBufferBindingSize=134217728 B`。为了在小场景中触发拆分，本次**仅在batch.create冷态准入时**暂借8192B较小测试窗口，正常生产分组代码自动得到 **4个选择存储BANK**，实际创建17个buffer（1个共享View+4×4个storage/indirect父资源），最大6440B。GPUBuffer、shader、pipeline及执行均为真实原生对象。

8192B是测试值，不是实际硬件授予值或WebGPU设备能力声明。limits和createBuffer在Scene帧开始前恢复，恢复身份已检查；原几何池仍为 **1个几何BANK**。因此本次证明多选择存储BANK的执行和地址隔离，**不代表跨几何BANK流式驻留或大于128MiB物理分配验收**。

原生组沿用实际单BANK测试的10场景：视锥外、root回退、近处完整、正交粗/细/缺失/返回、透视恢复、混合就绪、单组件配置。每场景CPU、独立GPU、批GPU的簇mask、缺失请求、全部五字间接参数和PNG逐项一致。

前四组件分别：root回退504三角形、近处完整3500、正交粗126；后四组件各32。混合就绪为`[3500,504,3500,504,32,32,32,32]`。

## 4. 新原生生命周期结果

- 32个稳定新帧：serial+32、render+32、submit+32；buffer/compute/bundle/completion/writeBuffer/写字节/生产CPU LOD扫描增量均0。
- 在真实帧调用queue.submit的入口注入一次同步异常：serial保持782；所有组件的已提交历史槽保持原值；重新启动原scheduler后恢复到serial786，选择/请求/间接参数精确匹配CPU。这是提交边界故障测试，不等同真实驱动故障或device-lost恢复。
- 最终buffer、texture、Registry、请求、Manager backing/预算计费/退休/预留，以及Resource目录/页/预留全部为0；非预期页面/WebGPU错误0。
- Manager最高计费2,910,816B，包含比较夹具同时保留的独立/批选择器，不是整个场景显存。
- 本组是短正确性测试，运行期5秒主机粗采样未产出记录；仅保存入口GPU/显存/内存和设备信息。本次不给出运行期GPU占用均值或新FPS性能结论。

原生完整证据位于 `artifacts/migration/naniteGpuLodAcceptance/native/`：`results.json`、`prepared.json`、原源快照、精确生成的`generatedSceneWorker.ts`、构建/source map、30张三路径PNG及最后带标签画面。

## 5. 既有证据的复核

| 已保存组 | 当前源及输入输出身份 | 保留结论 |
| --- | ---: | --- |
| 实际单BANK10场景 | 376项全部匹配 | 原真实device单BANK正确性继续有效 |
| 短性能对照 | 376项全部匹配 | 选择CPU/GPU局部开销降低；原移动整帧CPU+7.77%不利样本仍保留 |
| 5μs时钟CPU分段ABBA | 375项全部匹配 | 两批窗口CPU均低于两独立窗，本组平均0.25594→0.19612ms；旧上升未复现，唯一原因仍未确认 |
| 本次多BANK原生 | 378项全部匹配 | 新补齐4个选择存储BANK的实际GPU执行 |

既有短测为固定8组件和特定观察器，不代替正式场景性能。旧CPU时钟约100μs，新诊断约5μs且包装不同，不能直接比较两组绝对均值。GPU时间戳65.536μs量化和逐帧间诊断复制的限制继续适用。

参考：[批处理实现](../naniteGpuLodBatch.md)、[短性能结果](../naniteGpuLodBatchPerformance.md)、[CPU分段归因](../naniteGpuLodCpuAttribution.md)。两次历史夹具失败及全部不利样本未覆盖或删除。

## 6. 未纳入及下一阶段

以下尚未完成，不列为本次通过项：真实`NativeModelCollection` GPU接入、GPU需求驱动资源请求/动态成员/逐出与物理地址更新、GPU meshopt完整链路、uniform调用去重/bundle版本机制、普通Viewer与HDR/TAA联合验收、九组中国尊完整场景240FPS，以及正式Worker替换。

本次新增的只有测试冷态准入夹具、两项测试、独立配置/运行器及验收记录；产品源码与此前接受版本一致。普通三入口输出在`.tmp/.build/naniteGpuLodAcceptance/distribution`，没有Git初始化、提交或推送。

不需要回滚产品改动。验收夹具的原生属性恢复在finally执行，成功/失败已分别测试；原批处理代码如需另行回退，沿用原任务`baseline/`中的单组件选择器及原完整shader，不覆盖其他并行工作。

**本阶段可作为真实模型集合接入前的模块基线。**
