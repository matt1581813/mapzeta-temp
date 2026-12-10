# 影像分批精度：真实输入红样本、浮点修复及管线生命周期

2026-11-02。**已确认一个可独立复现原 11 级差异的应用侧机制，并实施修复。首版迁移、原四阶段 100 层恢复及整体性能尚未全部验收。**

## 因果证据

来源为 [GPU 输入采集](imagerySourceIdentity.md) 的实际 30 个 RGBA8 源纹理、完整 mip、300 条 ordered layer/alpha/mapping；逐 span SHA 校验后，导出固定 `sources.bin`。旧 GPUWorkload 中，完整关联唯一匹配该瓦片，初始 101 批、恢复 15 批。Camera MVP 在所有瓦片间相同，不能单独拿它定位瓦片。

以正式 `ImagerySurfaceDraw.stage/prepare` 调用控制有序 sublist 边界，所有变体共享同一原生纹理/数组内容、sampler、图层顺序、alpha、矩形、变换、mesh 和 MVP。没有 CPU 模拟混合算法或替代渲染器。默认 300 输入的生产容量分为 256+44 两批，作为额外参考。完整顺序为 101→15→2→101。

唯一基线：`artifacts/migration/imageryBatchReplay/runs/2026-11-01T17-02-03-380Z/results.json`。

| 比较 | 原 UNORM 基线 | 浮点候选 |
|---|---:|---:|
| 101 批 vs 15 批最大通道差 | **11** | **1** |
| 101 批 vs 默认 2 批最大差 | 10 | 1 |
| 15 批 vs 默认 2 批最大差 | 见原始 comparisons.json | 1 |
| 恢复 101 批 vs 原 101 批 | 0 | 0 |
| 101/15 比较中差值 ≥3 的像素数 | 245,837 | 0 |

基线原生执行、恢复、资源归零和真实 Worker 关闭通过，质量门槛仍是原来的 **≤2**，因此运行状态保留为 `valid_quality_red`，不是无效或被忽略的样本。四张图片对应当前 2560×1440 主屏，中心 512×512 quad 完整覆盖 UV0..1；这是合成组件功能测试，不是缩小分辨率的性能测试。

机制：每个影像 batch 的 shader 内部用浮点累积，但 batch 之间通过硬件 source-over 写回 8 位 UNORM 附件。分批边界改变后，中间结果量化次数和位置改变。固定全部实际 texels 后仅改变边界即可得到 11 级差异；恢复边界后精确恢复，排除了这组对照中的下载、解码、源内容改变等因素。

## 产品补丁

1. `src/render/runtime/SceneWorkerRuntime.ts`：在原 `_attachImagery` 完成真实颜色所有者连接后，向同一个 NaturalEnvironment 声明影像浮点合成需求。没有改 rAF、限帧器、RPC、提交或主线程分工。
2. `src/render/features/environment/NaturalEnvironment.ts`：影像需要 raw 浮点累积，即使 HDR/AA/天气关闭也准备 RGBA16float；使用已有 raw/无额外 gamma 的管线和已有 compatibility 最终输出。HDR 公开配置仍 disabled，不加入曝光/tone 语义。无影像 direct 保留，真实 Globe 移除撤销需求。切换和 resize 在原完整候选的准备/采用/退役边界完成，稳定帧不扫描图层或重验参数。
3. `src/render/globe/imagery/ImagerySurfaceDraw.ts`：回归发现 raw FP16 管线在 HDR 开启期间引用归零、切回时重建。新增一条**惰性、固定上限为一条**的 program 所有者引用，复用现有 `PipelineHandle.acquire`；program 销毁时释放。不是无界缓存，也不增加每帧创建。

三个原始文件在 `artifacts/migration/imageryBatchReplay/beforePatch/` 保存，来源与独立分发基线一致；core 不变。固定配置、物理附件的推导发生在实际影像接入/颜色模式/resize 边界。帧内增加的标量仅是原资源状态分支，未增加参数校验、归一化、克隆或序列化。

## 真实候选与成本

唯一大纹理候选：`artifacts/migration/imageryBatchReplay/candidate/runs/2026-11-01T17-21-12-908Z/results.json`。实际 SDK Viewer 创建 Scene/Resource 两个 Worker、OffscreenCanvas 与直连 MessagePort。测试只控制局部 quad 输入；真实 Scene、Camera、FramePipeline、影像集合/program/pool、SurfaceColorState、NaturalEnvironment、原生 Worker rAF/submit 均为生产实现。通过真实 `_attachImagery` 请求，不能由测试直接设置浮点附件。

- 与红样本的 `fixture.json` 和 `sources.bin` SHA 完全相同。
- 原生观察实际 source=rgba16float、raw `hdr` 存储 profile、**没有 HDR consumer**；公开 HDR/AA 都为 disabled。
- 每个已观察阶段帧 **2 render pass、1 encoder、1 submit**：opaque 浮点色附件→已有 compatibility 最终输出。未加 FP32 common scratch、独立 encoder/submit、GPU-idle 等待或帧驱动。
- 原 ≤2 门槛内，候选相对原两批参考最大差 2；不是通过改变颜色、透明度、顺序、画质或隐藏帧消除差异。
- 先 resize 再恢复原尺寸，整个 PNG 最大差 0；移除 Globe 后浮点 source/需求/effect 均消失，实际新帧继续，恢复单 pass/单 encoder/单 submit。
- 最终 textures/buffers/registry/requests 均为 0，0 非预期错误；两个实际 Worker 在 browser.close 之前关闭。

成本：原 direct 的影像场景增加一张固定当前尺寸 RGBA16float 色附件及一次全屏最终输出；2560×1440 为 **29,491,200 字节（28.125 MiB）**。已有 HDR 浮点路径复用既有附件和合成；未无限保留 GPU 资源。原生 pass encoder 仍为 WebGPU 必需的一次性对象。

## 回归与修正过程

大纹理候选验证的是前两文件阶段。随后第三文件只修复 raw FP16 管线的引用持有，不改 Shader/布局/输入/颜色运算；当前三文件的验证如下，不冒充重新运行已终止的大纹理候选：

- 新增 `ImagerySurfaceDraw.test.ts` 管线生命周期测试，实际生产对象在原实现释放后 handle.pipeline 变 undefined，红测成立；加一条所有者引用后转绿，最终 refCount=0、pipeline=undefined。
- `node tools/runUnitTests.mjs tools/projectConfig.json`：**1761 通过、0 失败**，`allCpuRetained.log`。
- `node tools/typecheck.mjs tools/projectConfig.json`：四环境 strict 通过，`typecheckRetained.log`。
- `node tools/build.mjs tools/projectConfig.json`：三隔离入口、460 可达源码；main 不引入 render/resource，两个 Worker 不引入 main。Scene Worker 仍独占完整渲染链。
- 当前三文件的四组原生功能门禁全部通过，记录在 `artifacts/migration/imageryBatchReplay/regression/progress.json`：
  - 普通 Cesium HDR：`artifacts/migration/ordinaryCesiumHdr/browser/2026-11-01T17-33-00-898Z/results.json`。
  - 普通 UE HDR：`artifacts/migration/ordinaryUnrealHdr/browser/2026-11-01T17-36-24-192Z/results.json`。
  - TAA 公开接口：`artifacts/migration/temporalFacade/browser/2026-11-01T17-36-39-259Z/results.json`。
  - 大气/HDR 合成：`artifacts/migration/atmosphereHdrComposition/browser/2026-11-01T17-36-46-084Z/results.json`。

原 Cesium 门禁首轮失败于“开 HDR 必须替换所有管线”旧内部格式断言：raw 和 HDR 现在均为 FP16，地形/模型应复用，影像仍必须切 gamma shader/group。适配为更具体的 native reuse/profile 断言，原像素/资源/完整恢复门槛不变。第二轮又揭示 raw 管线回收问题，补生产引用并保留整个 commands 身份恢复断言后才通过。UE 的“关 HDR 后 current 必须不存在”适配为 raw FP16 存在、HDR consumer/FP32 scratch 缺席，原 PNG/失败/取消/读者/零资源断言仍保留。

失败、不利样本及对应源/编译记录均保留：两次 ordinaryCesiumHdr 失败（17:24:52、17:27:58）、`rawPipelineRed.log`、最初 replay fixture 的 tuple 类型错误日志、自检/旧实景失败。没有放宽 ≤2、没有删掉恢复断言或改原 numerics。

## 未完成与后续

2026-11-02续接：[纯影像无消费者历表工作已修正并通过真实红绿门禁](pureImageryClock.md)；[原100→20→1→100整场景恢复也已通过](imageryCompositionRestore.md)，实际资源和121→2分批改变时全屏最大差1，原M10.4/M10.5恢复缺口关闭。以下原切片记录中的“待验收/未修正”是当时状态；最终性能与当前独立分发仍开放，旧失败的所有像素不宣称已唯一归因。

- 这证明并修复一个足以产生 11 级差异的应用机制；**旧失败时全部源 GPU bytes 未保留，不能宣称那次全画面所有差异都已唯一归因**。原 100→20→1→100 整体恢复流程尚未在当前补丁后重新验收，M10.4/M10.5 保持开放。
- 纯影像合成现在保持 NaturalEnvironment effect；其 `beginFrame` 原先会更新历表/光照。静态审查已确认调用存在，下一项需核对纯影像没有实际天体/天气消费者时的额外计算，不能让这次精度修复引入无关每帧工作；尚未量化或声称修复。
- M14.3/M14.5 的完整初始化、静止、移动、CPU/GPU/GC/长尾仍未通过；本轮无新性能窗，不能从颜色改善推出 FPS 改善。原 100 层 166.10FPS/GPU98.70%/最大92.4ms 的历史未通过项保留。
- 独立 SDK/core 分发此前验收属于修改前基线；当前三文件须在最终交付时重新打包验证，不把旧压缩包称为当前代码。
- 所有已终止的 selfcheck、live fingerprint、原 GPUWorkload/灰色/RGB、原大纹理基线/候选和 20/native/uniform96/100 长测都不自动重跑，129 层仍停止。后续原生验证须另行声明补丁/假设、精确范围和有限预算。

回滚：先核对后续修改，仅用 beforePatch 中的三个原始产品文件恢复此补丁；本轮未执行回滚、删除、提交或推送。测试和证据独立留存，删除只可同盘安全回收。
