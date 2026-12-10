# Scene Worker RenderBundle缓存迁移

2026-11-01。本项编码/缓存功能验收记录；完整14模块、剩余Backend契约与最终性能仍未完成。最终门禁和源字节以本项`checkpoint/provenance.json`为准。

## 具体实现与所有权

共4个产品文件：

- 新`src/render/gpu/IndexedRenderBundleCache.ts`：同一准备命令或有序范围的原生命令记录、命中、真正变化的pass兼容身份、依赖资源同步失效。
- `WebGPUBackend.ts`：在原opaque surface pass执行bundle；仍由原FrameTransaction/Worker rAF创建当帧encoder/command buffer并提交。注册表退休同时撤销绑定与bundle；设备和Backend结束时清空。
- `IndexedDraw.ts`：`bundleRange`只由已经证明连续、非空的发布者在首packet设置；范围自身按原顺序借用，不在帧循环重新slice、排序或拼key。
- `ImagerySurfaceDraw.ts`：同瓦片多个batch作为一个真实有序范围，地形/模型仍使用单命令。

缓存记录固定GPU命令，**不记录相机、矩阵或uniform内容**。这些值继续在现有地址更新、由原提交前上传器flush。真正的pipeline、顶点/索引资源、索引数/格式、当前native BindGroup或动态offset改变才重录。TAA使用当前真实pipeline及group3覆盖，原surface仍是一个物理pass，新增语义pass为0。

缓存按pass保留当前实际工作集，结束时移除未使用条目；编码过程中临时同时持有上一次和本次集合。资源反向索引在退休边界直接删除受影响条目，不扫描所有历史帧。稳定命中没有描述符/矩阵快照、JSON、字符串key、闭包或Map entry-pair分配；每个native pass只比较实际兼容状态。附件格式副本只在真实变化时建立。sampleCount、depth/stencil只读和所有颜色槽的顺序分别参与兼容性。

数据和所有判断仍在Scene Worker；main、Resource Worker、协议23/9、计算包、高低位坐标与Reverse-Z未改。没有新增应用RPC、补帧计时器、GPU-idle等待、无限资源保留或旧帧回放。RenderPassEncoder/CommandEncoder/CommandBuffer仍是合法的一次性对象。

## 原断言与CPU红绿测试

原正式Backend与93项Jasmine规格按SHA冻结于`artifacts/migration/renderBundleCache/reference/`。原体没有执行；接口适配通过当前真实Backend/registry/compiler测试，只有原生GPU端口使用替身。

修改前原23项Backend通过、新3项缓存业务断言失败（实际native bundle记录0，期望1）。初始red编译中间产物被后续构建覆盖；为避免伪称保存，另按冻结旧MapZeta产品和当时测试源重建、重新执行红测：26项中23通过/3失败，35输入及完整可执行字节存于`redReproduction/`。这不是原始Cesium Jasmine执行。

最终Backend33项通过，包含原生记录失败/提交拒绝重试、活绑定被独立clear、动态profile/material/offset改变、资源退休、可见集合2→1→0，以及明确delete/clear。

| 原编号 | 当前保留方式与区别 |
| --- | --- |
| 16、18 | 准备后的命令复用真实bundle；缓存/资源/绑定改变撤销；不恢复旧隐藏admission证书，使用当前工作集Map |
| 19 | 颜色、depth格式、sampleCount、depth/stencil只读独立改变，重录且只保留当前兼容条目；颜色数组有序比较 |
| 20 | 当前明确的prepared pass合同替代任意beginPass修改；真实depth32float只读5MRT通过。stencil与sampleCount4独立变更是CPU描述符测试，不代表新增产品stencil/MSAA功能 |
| 23 | 删除有/无条目、undefined、clear及结束后查询；不销毁调用者资源 |
| 24 | 两命令范围只录一个bundle，原CPU3/6索引数/顺序与真实两pipeline/两draw GPU对照通过 |
| 25 | 当前V1索引流/格式/数量保留；没有恢复任意旧firstIndex/baseVertex/firstInstance/indirect接口 |

当前93项分类为**3等价行为、35明确API适配、24首版外后置非通过、31待核对**；24/25本次补齐缓存证据，计数未重复增加。权威映射为`artifacts/migration/backendContractAudit/assertionMapping.json`，修改前副本同本项reference保存。

## 真实GPU与原测试

- 模型：真实Resource Worker解析、带源前缀的映射上传、原Reverse-Z管线、索引字节和32次实际新提交断言保留。增加一个真实就绪绘制作为warmup后，稳定32帧新增buffer/pipeline/BindGroup/bundle均0；总计只记录1个bundle，32次命中、33次重放（含warmup）。模型退休后bundle条目/反向索引均0，原GPU/请求账本0。
- 原模型观察器只数直接`drawIndexed`，迁移后首次GPU门禁因此失败。新观察器保留真实native bundle的弱身份和标量索引参数，原生executeBundles先照常执行，再统计这些实际录制的参数；没有重放测试命令或放宽32次断言。
- 原MRT18项保留，新增2项：真实5MRT、depth32float只读的生产缓存与直接绘制全部6附件字节相同；真实两pipeline有序范围录成1个bundle、命中后输出与直接路径逐字节相同。总20项通过。
- 原20层、双HDR、Off/TAA、移动32帧、动画Clock32帧、当前大气相机误差<1mm、Off完整恢复及资源0门禁保留。另有真实LOD迟到准备和TAA失败/恢复门禁。

本项全CPU**1728通过、0失败**，四套strict、普通3隔离入口/459源码输入通过。产品/core总491个输入（新增1个缓存文件），具体改动4路径，core不变。7组相关GPU门禁重新执行通过：SceneFrameGraph、MRT、imageryLodDemand、temporalOwner、temporalEnvironment，以及Cesium/UE两组原始TAA质量门禁；斜线、细线、运动、反遮挡的原断言保留。实际结果见`regressionProgress.json`；没有把局部回归计作完整全局回归。

## 同一实际帧的原代码对照

独立运行截图比较不能代替相同输入：跨运行UE Off/恢复PNG相同；Cesium Off/恢复出现824像素、835通道最大1byte差异；TAA/Clock差异更大。原逐运行Off恢复精确相同的断言持续通过，原始PNG、实际像素统计与不利结果全部保留。没有将差异唯一归因为时序或声称所有图片相同。

因此从冻结的**修改前MapZeta Backend**机械提取原直接编码body，保持body SHA不变，生成为测试专用`encodeDirectReference.ts`。只改变其测试接收者的附件视图，不创建第二个device/Scene，不调用第二次history begin，也不重新生成GPU参数。两条路径在同一真实帧共享实际draws、matrix、pipeline、uniform、clock和jitter；原提交负责两者。

Cesium/UE各测Off和TAA，共4次真实帧、12个附件，**5,529,600字节全部相同**。Off比较`rgba16float + depth32float`；TAA再比较`rg16float motion + rg32float surface`。实际颜色和深度非零，避免把空白缓冲相等当作证据。每次提交序号正好推进1；只在测试里追加一个独立的原直接opaque pass和readback，不进入正式Worker或性能窗口。最终两端资源0。

该证明覆盖本帧缓存编码等价，不等于跨独立会话的累计TAA画面严格一致；更不证明FPS/GC/原生注销或长尾改善。跨运行的1byte静态差异仍作为完整显示基线的边界保留，未降低原门禁。

## 失败、来源与回滚

证据根目录：`artifacts/migration/renderBundleCache/`。

- `beforePatch/`、`beforeNativeAdaptation/`、`reference/`保留修改前产品、原观察器、旧正式代码/规格及映射。
- `cpuRed*.log`保留原始与源码绑定重现；`sceneFrameGraphFirst.log`保留旧计数失败。
- `typecheckFirst.log`为新内部readonly pass与原生可变字典类型的首次失败；修正为真实变化时准备独立native descriptor。`typecheckReferenceFirst.log`记录诊断曾误用不存在的depth getter，未为此扩展产品API。
- 同帧诊断第一次在帧外读取surface借用失败；修正为真实encode内读取。第二次把`rg32float`当4bytes，被WebGPU拒绝行stride；改用明确存储字节数，不误用attachment预算成本。两次失败目录、完整sourceStore、原生错误均保留于`sameFrameReferenceProgress.json`。
- `pixelAndEncodingComparison*.json`、`crossRunPngDifference.json`保留全部相等与不相等证据；`reference/directEncoding.json`绑定原函数body、生成文件与来源。生成参考只能运行`node tools/prepareRenderBundleReference.mjs tools/renderBundleReferenceConfig.json`，不手工改body。
- `candidateProduct/manifest.json`、`checkpoint/`及`finalIntegrity.json`记录真实源码/产物、门禁、4路径diff、回滚和未完成项；旧工程及6个正式Cesium产物未写入。

回滚产品：恢复`beforePatch/manifest.json`中的Backend/IndexedDraw/ImagerySurfaceDraw并重建三个入口。新增缓存文件可先保留为未导入源码；需要移出时遵守同盘安全回收，不永久删除。测试回滚另按两个before目录恢复；失败证据保留。

下一项继续31个Backend契约逐项审计，再做完整14模块与独立冻结的旧优化100层对照。旧20层/官方Native长测及uniform96帧预算保持结束；不追加10分钟、不跑129层、Low128不采用。
