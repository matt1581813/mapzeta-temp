# 地球 uniform 消费者所有权原断言验收

2026-10-31。模块5原UniformPageSet规格剩余三项完成当前架构的适配验证；本轮产品代码和计算包均未修改。

## 来源与架构映射

原`WebGPUUniformPageSetSpec.js` SHA256为`2745610bdccbdd68c4494e7046295bd4cb2b45ab762e6cad3b1aeee5ad4f2ee1`；完整原测试、迁移前测试/工具和精确SHA见`artifacts/migration/uniformConsumerOwnership/baseline.json`。

MapZeta每个Scene拥有一个Backend。旧mesh内部的跨消费者空间uniform/批次缓存，分别落在当前`ImagerySurfaceDraw`的独立receipt、每个绘制owner的uniform页及已有`DrawBindingCompiler`入口；原消费者值历史已由`UniformValueHistory`切片覆盖。本次测试真实这些生产组件，只有Node的native GPU端口使用现有mock。真实浏览器验证没有替代渲染组件。

| 原未迁测试 | 当前实际断言与适配 |
| --- | --- |
| 独立tile的100个选择槽、缩至2清理尾部、零选择与替换mesh隔离 | 准备两个独立receipt，各真实100个packet，重复prepare保持同一数组及首尾packet；新组成2packet先准备，再退休旧receipt，旧数组清空、99项消失、另一receipt的100packet不变；空影像为0packet |
| 两个Scene消费者借同mesh、uniform隔离、选择性退休 | 两个绘制owner共享同Backend、同GPU positions/indices和CPUmesh；各自MVP/address/group不同，实际上传平移0与0.5。销毁左owner后右packet/group/共享mesh仍有效，右端未变值后续上传0次 |
| 外来或退休mesh消费者不能创建空间快照 | 同Backend的外来receipt在prepare入口拒绝，buffer/binding数量不变；destroyed绘制owner在stage入口拒绝且无新buffer；原owner仍能正常prepare |

API差异明确保留：原`getDrawSelections(tile,count)`在同数组上调整数量；当前真实组成变化准备新的不可变receipt，再退休旧组成，稳定帧复用其commands/packets。旧零选择最少1槽用于地表基底；当前空影像产生0影像packet，普通Globe始终另行发布基底terrain命令，实际`terrainFillGlobe`原填充/原生地形门禁已重验。没有引入第二套旧选择缓存或每帧resize/clone。

原“两个Scene owner”适配为同Scene/Backend的两个真实绘制消费者，验证相同的共享几何、独立空间数据和选择性释放契约；这不是对跨Backend共享GPU对象接口的实现声明。外来身份检测保留在真实receipt/资源准入边界，不进入每帧循环。

Node的100packet测试使用400个4×4 native端口fixture源，两页×每页2层的真实批次规则得到100packet；没有HTTP或实际400图层场景，没有恢复129层测试。

## 真实GPU结果

在现有`tests/browser/imagerySurfaceDraw/worker.ts`增加两阶段，仍由实际Scene、FramePipeline、Worker rAF、OffscreenCanvas和原生submit驱动。原9个截图阶段和≤2字节像素阈值全部保留。

| 阶段 | 左侧真实像素 | 右侧真实像素 |
| --- | --- | --- |
| 两消费者共享网格 | `[255,0,0,255]` | `[0,255,0,255]` |
| 左owner退休 | `[0,0,255,255]`背景 | `[0,255,0,255]` |
| 全部退休 | `[0,0,255,255]` | `[0,0,255,255]` |

两者使用不同uniform而positions/indices为同一native身份。稳定至少30个新帧没有新buffer/texture/binding，实际观测116个新帧；左commands0、右commands1。最终460帧/460次真实提交，buffer/texture/registry均0、WebGPU错误0。已查看实际两阶段PNG；这是256×256组件功能验证，不是主屏性能测试。

## 命令与身份

- `node tools/runUnitTests.mjs tools/projectConfig.json`：1610/1610，本项新增3项。
- `node tools/typecheck.mjs tools/projectConfig.json`：main/render/resource/tests四套strict通过。
- 普通三个入口、457可达源及输出SHA全部核验，556个产品/core文件与预热检查点一致；没有为测试改产品或重建冒充新实现。
- `node tools/runImagerySurfaceDrawAcceptance.mjs tools/projectConfig.json`：原9阶段+新2阶段真实native像素/生命周期通过。
- `node tools/runMigrationRegression.mjs artifacts/migration/uniformConsumerOwnership/regressionPlan.json`：uniformPages与terrainFillGlobe两组新执行通过，本项上述native门禁精确源码核验纳入；共3组相关检查。

首次CPU新增用例出现1失败：测试把`GpuResourceReference`与native GPUBuffer直接比较，未找到write记录。修为读取已存在的`.resource`后测试通过；原失败`unit.log`保留，不能将其归因产品所有权故障。没有重跑失败渲染或放宽像素门禁。

原页规格现在36/37行为有已记录的适配覆盖；旧dual system/backend构造形式由当前单owner构造替代，仍单独列API适配，不冒充原形式测试通过。完整Module5的manifest/descriptor原断言审计、14模块总审计、20层600秒与加载比较/其余长尾仍未完成。

原始结果、图像、构建/源身份及回滚保存在`artifacts/migration/uniformConsumerOwnership/`和其checkpoint。回滚仅涉及本轮测试/工具/文档，先核实后续修改并遵守安全回收；没有产品补丁需要撤回。
