# 原生虚拟几何：同设备对照与有界驻留验收

后续新增[两个小物理BANK功能验收](naniteMultiBank.md)：root/detail跨BANK安装和实际绘制已在独立NV额度通过，三姿态差0、账本归零。本文单BANK历史证据和预算保持原样，不把新结果回写为旧组执行内容。

## 2026-11-15 后续：单 BANK 父资源接入公共 Manager

本批仅修改 `NativeGeometryPool` 的三个父 backing 创建/释放路径：调用形态及 positions/normals/indices 原生属性保留；实际 owner 在准备边界显式初始化同一 Backend 的 Manager。三流合计 32MiB 上限、原 size/usage/label、成对区间分配、pin、LRU、安装和提交语义不变。预算/metadata/单次容量拒绝会同步抛出带具体 reason 及 cause 的错误，并只回滚本次创建的 backing；活跃 encoder 内回滚或销毁在原 submit/abort 结算前继续计费。

CPU170/170、四项目strict、隔离三入口构建通过；主审独立复跑170项并增加两个Nanite/云共用Manager场景。随后使用新的独立预算执行本次源码的真实GPU门禁，**单BANK managed backing功能验收通过**；原有GPU结果未被直接当作本批证据。

实际原生证据：`artifacts/migration/naniteManagedBacking/`。候选/参考均nvidia/lovelace、2560×1440；fixed/managed及旧NV的47391位置分量、47391法线分量、10500索引全部差0，原GLB正面/侧面/恢复PNG最大通道差均0。对原GLB最大位置误差0.00012508392333998586m、最低normal dot0.9999791391504514，有向三角形集合一致。LOD/正交、取消/淘汰重载、提交拒绝/接受后异常、准备中销毁均通过。

六个32真实新帧窗口新增buffer/compute/bundle/completion wait均0；候选三个managed backing恒计463956字节、GLB oracle为0，最终所有Manager/Backend/Resource账本0，WebGPU与host错误0。一次浏览器、约10.22秒，额度终态passed，不追加。主审完整记录与原始日志见 `.ai/subagents_tasks/2026-11-15/nanite-managed-backing/review.md`；整卡7%/5%与1475/1475MiB只是边界样本，不是性能验收。

所有历史TERMINAL预算保持；普通Viewer尚无NativeGeometryPool调用，正式Worker/dist未替换，多BANK未实现。以下保留原同设备对照的历史结论及范围。

2026-11-15完成；准备工作在2026-11-14开始，证据目录沿用当时冻结的日期。**单组件、小型共享 f32 池的原生驻留/淘汰/重载与提交生命周期验收通过。** 产品实现未修改，正式Worker和dist未替换。

后续[显卡身份核实与NVIDIA复核](naniteGpuBaseline.md)确认本组实际为AMD、旧基线为NVIDIA；用户切回NV后旧normal逐位恢复。下文“尚不能唯一指出因素”是本组当时的证据边界，当前以该后续结论为准。高性能适配器偏好只在后续初始化补丁加入，本组原始源码/结果不改写。

前置：[有界驻留实现与原始失败](naniteResidency.md)、[动态LOD与cut事务](naniteRuntimeSelection.md)。旧组及其normal逐位失败保持原样，所有旧预算仍TERMINAL。本次是新的同设备因果对照和条件式生命周期验收，不把旧failed改成passed。

## 1. 法线差异推进到什么程度

同一个实际Scene Worker、GPUDevice和Backend中，分别创建固定BANK与共享池BANK。两者消费**同一份**Resource传来的root/detail对象，固定BANK先安装，共享池后安装，不追加HTTP。记录原始source/parameters SHA、normal输入字段指纹、安装前后源不变，并观察真实native对象身份。

| 对照 | 本次结果 |
| --- | --- |
| WGSL source key | 两BANK均为`61e8b7ce1e376eabdc0d034d22e02ef97c3a0121e9c8a1ce757b155a887968df` |
| Shader module | 相同moduleKey，相同原生module身份1 |
| Compute pipeline | 两条路径复用同一main/references原生pipeline，实际dispatch身份序列`1,2,1,2,1,2,1,2` |
| position | 47391个分量，fixed/pooled逐值完全一致 |
| normal | 47391个分量，fixed/pooled逐值完全一致 |
| index | 10500个索引，物理地址诊断归一化后fixed/pooled完全一致 |
| 旧position/index基线 | 仍逐值完全一致 |
| 旧normal基线 | **当前fixed与pooled共同**有37852个分量不同，最大差4.3213367462158203e-7 |

因此，在这次真实执行中，共享池的地址重定位**没有引入法线位差**。上轮失败来自把不同运行的normal输出作为逐位因果基线。旧环境缺少足够的驱动/编译信息，尚不能唯一指出具体哪个原生因素改变了最后几位，不能宣称已找到某个驱动bug或修好了浮点算法。

本轮使用同次fixed输出作为池路径的精确因果基线，**没有增加容差**。同次fixed/pooled只要任意分量不同就停止，后续驻留流程不会执行。旧normal差异完整写在结果里，原始独立GLB数值阈值和像素最大通道差≤2均保留。不能因为当前材质unlit不读取normal就删除normal检查。

## 2. 物理地址和数据正确性

夹具预留17个顶点和21个索引，避免逻辑地址恰好等于物理地址掩盖重映射错误：

- 根页物理顶点基址17、索引基址21。
- 细节页物理顶点基址3916、索引基址4362。
- 完整fine真实bundle为`firstIndex=10605,count=10500`，对应逻辑firstIndex10584。
- GPU回读位置/法线按真实物理区间读取，只有索引地址在诊断边界恢复逻辑编号；CPU没有构造候选几何或解码normal/strip。
- 与原始GLB：15797个安装顶点，7080个当前选中顶点，3500三角形；最大位置差0.00012508392334m，最低normal dot0.9999791358683088，有向位置三角形集合相同。

初始化root两阶段分别被fixed和pooled执行，detail同理，最初dispatch为`[23,23,23,23,61,61,61,61]`；这是诊断双路径的实际工作量，不是产品重复加载。对照完成后fixed BANK立即销毁，后续只保留原pooled产品路径。

## 3. 本次闭合的原生生命周期

| 检查 | 实际结果 |
| --- | --- |
| 缺页/取消/重访 | 第一条Range只发1字节后保持未完成；root504，远离后126且取消，重访后完整3500 |
| 真实LOD | 1500/800/5000/50m为882/1764/126/3500；正交width10000/100m为126/3500 |
| submit同步拒绝 | active仍为旧3500，`evictUnusedPages()`返回0，不能回收被旧cut保留的detail；恢复后126 |
| submit接受后observer抛错 | scheduler停止但新3500 cut已正确提交；恢复保持正确 |
| 物理淘汰 | 接受远处父cut后释放1个detail页，slot从2变为-1，usedVertices15814→3916，usedIndices21105→4362 |
| 容量压力 | 另一个测试专用、受锁的分配占用刚释放的区间；同一实际模型回退root504，保留一份已下载页，waitingForCapacity=1，无错误 |
| 容量恢复 | 释放压力分配即由原事件机制恢复安装，不重新HTTP；完整3500，waitingForCapacity=0 |
| 空间复用 | detail重新使用slot2、同样的物理基址，generation1→3（中间generation2属于压力分配） |
| 重载数据 | 与本次初次完整安装的全部GPU位置/法线/索引逐值完全相同；根输出在所有切换/故障/重载后原始位不变 |
| 准备中销毁 | 真实持住新页native绑定Promise；destroy等待它清理，结束后仅剩池的3个buffer/registry和17顶点测试前缀 |
| 全部销毁 | 候选与原GLB参考Scene的buffer/texture/registry/request全0，两个Resource Worker真实关闭且entries/pages/pending/reservedBytes全0 |
| WebGPU错误 | 0 |

压力分配只测试实际分配器容量和pin，不提供替代的渲染几何；整个窗口仍由生产Scene/FramePipeline/原生Worker rAF持续提交真实新帧。

root、双路径完整、故障后稳定、容量等待、重新安装完整、GLB参考共**6个32帧窗口**，各自serial/submit +32，新增buffer/compute/render bundle/queue completion wait均0。可获得选择器前后状态的稳定与重载完整窗口新增LOD扫描0。没有据此声称所有JS分配或Dawn注销为0。

目录/root各2次、detail4次：取消1次、初次成功1次、淘汰重载1次、准备中销毁检查1次。容量释放本身没有再下载detail。候选10个转移buffer和参考2个fetch buffer都实际detach为0；详细Range和SHA见原始结果。

## 4. 画面与环境

主显示物理模式2560×1440/240Hz，drawing buffer与PNG同尺寸；HDR/AA Off，真实OffscreenCanvas、Worker rAF、WebGPU submit/compositor。启动GPU0%、可用RAM约42.4GiB，Node堆≤2048MiB。记录驱动617.42、Chrome版本和adapter身份，不能用它们倒推旧运行环境。

| 原始GLB配对视角 | 最大通道差 | 超出2的通道数 |
| --- | ---: | ---: |
| front | 0 | 0 |
| side | 0 | 0 |
| restored | 0 | 0 |

截图比较隐藏DOM标签；另保留有左上角说明的截图，避免把标注当像素差或混淆测试场景。

## 5. 代码与检查身份

- **产品源码没有修改**。新增`tests/browser/nativeResidencyControl/{sceneWorker,resourceWorker}.ts`和`tools/nanite/interop/{runWebNativeResidencyControl.mjs,webNativeResidencyControlConfig.json}`。
- 128项先前CPU通过结果本轮没有重新执行：实际重新编译13个CPU入口，产物逐个SHA与先前已执行版本完全相同，见`cpu-same-binary-reuse.json`。不是仅靠四个类名推定整个测试相同。
- main/render/resource/tests四项目strict TS本轮重新通过。
- 新隔离三入口构建通过：main 24/0/0，Scene 0/242/0，Resource 0/0/18；547为全部esbuild输入数，不是修改文件数。已有云工作在并行变化，它们不归本次修改，不以旧构建覆盖当前工作区。
- Resource协议仍16。Scene独占Camera/LOD/GPU/Shader/rAF/submit，Resource直连端口，main不参与几何和渲染。没有新帧循环/主线程RPC/逐帧校验/JSON/等待GPU idle/无界缓存。

唯一新组一次准备/一次浏览器、240秒上限，已通过并**TERMINAL**；不追加。证据目录保留准备时日期：

`D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-14-native-residency-control/`

包含`plan.md`、`attempt1/results.json`、`control.json`、实际输入/driver/config/source SHA、全部原生回读和PNG、bundle/maps、`summary.json`、同编译CPU复用证明、strict与隔离构建、baseline/checkpoint/diff和接续说明。旧失败目录不改写。

```powershell
# 已执行，预算关闭；此处仅作命令记录。
node --max-old-space-size=2048 tools/nanite/interop/runWebNativeResidencyControl.mjs tools/nanite/interop/webNativeResidencyControlConfig.json
```

## 6. 还没有完成的部分

当前池仅预分配三个有界f32 buffer，本例463956B；释放页归还可复用区间，不缩小buffer或等于驱动显存下降。**通过范围是这个静态单组件样本的真实容量/地址/提交正确性**，尚无多资源原生工作集验收。

packed resident、GPU-driven/indirect、普通Viewer的Native API/HDR/TAA接入、完整part03/九段/玻璃及240FPS均待后续。本轮没有FPS/p95/p99/最大间隔/≥25或50ms长尾/CPU帧wall/GPU时间结论。

下一步先验证少量真实组件共享同一池的工作集与公平调度，再接普通模型入口和扩大中国尊场景；继续区分数据包压缩、物理驻留与渲染细节三个问题。回退前按SHA核对用户后续修改，在独立目录按patch恢复；不得覆盖并行云工作或自动删除新增文件。

在扩大规模前，按[实际buffer限制与多BANK虚拟地址设计](naniteVirtualBuffers.md)继续验证多真实组件、公平调度和池/资源预算。两小BANK的身份、跨BANKreference及绘制已独立验收，按需扩容和大场景仍未实现，不能用扩大单buffer绕过128MiB storage绑定限制。
