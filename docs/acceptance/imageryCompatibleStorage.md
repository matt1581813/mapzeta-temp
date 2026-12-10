# 原色/线性数组兼容存储：准入修正功能验收

2026-10-31。修复一类已经证实的假性容量耗尽：copy-compatible的RGBA8原色与sRGB来源原先按采样format分别分配物理页，原色1536槽满时，即使另一类仍空673槽也不能继续准入。本项只改一个产品文件，完整20层性能仍需候选长测。

## 根因证据与边界

原完整20层失败保留在[性能失败记录](imageryTwentyLayerCurrentPerformance.md)：16页/1GiB已分配，实际2399/3072槽驻留，raw1536满、linear673空闲；没有非活动tile可回收。两个category除format外的尺寸/mip/采样器完全相同。源码`registerSource`把format放入存储key，`_reserve`只查该category，导致错误边界是采样解释分池，而不是总驻留槽耗尽。

新增一次逐页/reader诊断在移动227966.5ms因`ResourceRequestError`终止，**没有捕获第二个容量失败**；不重跑挑结果。该诊断就绪时实际sampled1394/raw备用1394，37个published均linear、prepared raw-profile0，逐页事实完整保留。它用于证明备用角色，不能代替原容量首发数据；离线第一次汇总误以为必有firstBudget的错误也已记录并更正。

本项不假定存在整张空页，不撤销原色备用消费者；采用WebGPU允许的RGBA8 UNORM/sRGB存储与视图兼容性，直接消除这两个category之间的准入隔离。源各自不同的mip/重投影字节仍独立保存，不合并为同一源数据。

## 最小产品修改

`src/render/globe/imagery/ImageryTextureArrayPool.ts`：

1. 同尺寸、mip数量、采样器的两个RGBA8来源使用共同存储key。
2. 物理数组texture使用rgba8unorm并声明rgba8unorm-srgb的viewFormats。
3. 每来源仍占独立layer，原完整mip链逐层原样复制。
4. 每物理页至多缓存两个sampling view；各自format不同，texture/sampler/free-list共享，物理页及预算只计一次。
5. batch仍最多绑定两个array view。第一次需要另一解释时在原资源准备路径创建缓存view；稳定帧没有新增查找、分配或参数验证。
6. 第二view创建失败保留已有父页/消费者/free-slot；页销毁只退休一次父texture/sampler，原registry同步撤销所有子view。

没有改影像质量、source mip生成、HDR准备/采用契约、原色备用保留、LOD、预算1GiB、帧管理或主线程通信。图层/批次层序及两类颜色语义通过原消费者回归检查。

## 测试先行、失败与适配

先新增五个真实Pool/Backend测试，mock仅native GPU端口；原1610通过、新5失败。实际修复后覆盖：

- raw/sRGB同物理页、独立层与独立view；两视图仍占两个逻辑binding槽。
- 一个raw页满、另一个sRGB页有余量且所有旧层均pinned时，新raw成功准入；物理页/预算不增加。
- 两来源所有原mip复制到同texture的不同层，不改变源或目标mip次序。
- 释放/重用一个层不损坏另一解释；两view复用、父页只销毁一次。
- 第二view原生创建失败不消耗slot、不重建/销毁原父页，允许正确重试。

旧派生压力用例原三来源/384字节现在恰好容纳全部raw/linear，已不会触发其预期回收。保留全部原回收/旧可见内容/lease断言，增加一个真实独立pinned来源维持压力，并新增“raw目标已就绪、派生两次准备、实际reservation failure”的断言。没有删除回收分支检查或放宽期望；第一次1项失败保留在`storageGreen.log`。

新增native预算用例首次复用了已销毁默认pool所绑定的测试factory，因而拒绝；修正为向实际新budget pool注册真实native源，原失败及最终成功均保留，未改产品以掩盖夹具错误。

## 原生数据正确性

在原10个hardware bodies之外增加两个真实GPU用例，原断言/阈值全部保留：

| 数据 | 原色视图读回 | sRGB视图读回 |
| --- | --- | --- |
| 两来源base RGB均编码128 | 128/255≈0.501961 | 解码后≈0.215861 |
| 独立mip分别编码64/192 | 64/255≈0.250980 | 解码后≈0.527115 |

纹理通过真实queue.writeTexture准备，真实Pool复制和真实textureLoad读回；RGBA alpha均1。原色误差<1e-6、sRGB硬件解码误差<1e-3。两个来源使用同一native parent、不同layer及不同view，证明不是混用mip链或错误gamma。

另一原生用例按真实page.layers填满一个raw页，第二页先有一个sRGB源，在全部旧层pinned且releaseUnused=0时再准入raw：始终2页/原byte预算，旧residency身份保持，新raw与sRGB实际像素正确。所有测试texture/binding注册资源最终0，非预期WebGPU错误0，无queue-idle等待。

## 当前功能结果与尚未完成

- CPU：1615/1615。
- strict：main/render/resource/tests四套通过。
- 普通构建：三个入口、457可达源；计算包/Scene23/Resource9不变。
- array native：原10项+新2项全部通过。
- 受影响回归：17组新执行全部通过，加本次同源码native array门禁精确核验，共18组。覆盖重投影、层序/预算/LOD、持久/GPU缓存、遮挡舍弃、surface颜色、两条HDR、globeLighting、TAA公开接口/20层组合和共享深度。

本项证明兼容存储准入和原视觉/资源契约，不证明所有实际活跃工作集都一定小于1GiB，也不构成所有稀有长尾或整体首版通过。下一步用当前完整源码检查点跑一次原20层静止60秒+600秒移动，网络/容量/高负载失败全部保留。加载89秒/静止CPU约4ms等此前不利结果未撤销。module5完整schema、14模块审计、原生Cesium同环境对照和移动设备60FPS仍未完成；129层保持停止。

## 命令与回滚

`node tools/runUnitTests.mjs tools/projectConfig.json`

`node tools/typecheck.mjs tools/projectConfig.json`

`node tools/runImageryArrayPoolAcceptance.mjs tools/projectConfig.json`

`node tools/build.mjs tools/projectConfig.json`

`node tools/runMigrationRegression.mjs artifacts/migration/imageryCategoryPressure/regressionPlan.json`

原件、失败、诊断和功能来源在`artifacts/migration/imageryCategoryPressure/`，完整源/构建检查点见其`checkpoint/provenance.json`。回滚仅撤回Pool的本项存储key/view别名编辑并核对后续变更，再重建三入口；测试/诊断可按保存原件和安全回收规则撤回。保留之前LOD、影像源/非活动缓存压力恢复、呈现纹理及warmup修正；无旧工程/Git修改。
