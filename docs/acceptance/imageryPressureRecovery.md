# 数组容量压力下的影像缓存退休

2026-10-31。模块10的本项生命周期修正完成了功能验收；完整首版、加载速度及长尾性能仍未验收。没有修改旧工程、Worker限帧器、画质、1GiB预算或源18级上限。

## 实际故障及根因

原20个独立Esri源、主屏、UE/TAA随机长测在移动27819.4ms时失败；相同60秒种子前缀也复现`Imagery page budget cannot admit the next surface batch.`。首次图层失败处理之前：3071个驻留层中，活动/准备批次引用1317，仅非活动瓦片缓存引用1544，无批次保留210。原色1536槽已满，线性仅余1槽。原故障不是失败清理后才出现的计数。

源码链：`ImageryLayerCollection._deactivate()`保留ready关联及已发布绘制；原退休只跟随地形LRU。数组达到自身容量时，`ImagerySurfaceDraw.stage()`却直接抛普通错误，`_publish()`把它升级为所有相关图层永久失败。活动工作集尚能容纳，非活动影像缓存没有参与容量协调。此前单层LOD修正及本次单层前缀通过见[lodSingleMotion](lodSingleMotion.md)，不能用单层成功代替多层验证。

## 三处产品修正

| 文件 | 实际变化 |
| --- | --- |
| `src/render/globe/imagery/ImageryTextureArrayPool.ts` | 增加专用容量错误；按现有retained批次引用回收无引用驻留，保留源像素、页、view、sampler和全部活动批次。尚未完成的queued复制也保留。 |
| `src/render/globe/imagery/ImagerySurfaceDraw.ts` | 原色/线性来源在空批次仍无法准入时使用专用容量错误；跨两页拆批、真实native/source错误语义不变。 |
| `src/render/features/imagery/ImageryLayerCollection.ts` | 只在真实容量错误后释放失败候选，退休非活动且没有准备任务的影像记录，回收槽位并最多重试一次；当前、祖先/准备覆盖及待准备批次不退休。保留旧可见绘制到新批次完整发布，地形网格/CPU高度缓存不退休。 |

回收发生在已捕获的容量失败边界，扫描现有瓦片/驻留/批次集合，不增加每帧参数检查、遍历、序列化、RPC、补帧、GPU-idle等待或新pass。无法腾出槽位或第二次仍不足时，保留实际错误，不构造无限重试。页复用依赖现有真实frame/queue顺序，不依赖GPU空闲。

### 源缓存同步释放的账目修正

第一候选实际回收时驻留3070→1080，退休66个影像记录；其中1646槽由源缓存同步处置释放、344由最终无引用扫描释放。若只返回后者，在前者已腾出全部容量而后者为0时仍会误报不能恢复。

补充真实Loader/ResourceClient/缓存/Draw回归：关闭源仍保留已发布绘制，随后退休最后一个缓存绘制。旧计数返回0，断言1失败；最终改为整个退休/扫描过程前后的驻留差，1595项全通过。没有模拟或复制缓存回收算法。

## 测试与实际结果

- CPU：初次新增7项，原实现1588通过/6失败；三文件候选1594/1594。新增上述真实源释放回归后1594通过/1失败，最终**1595/1595**。
- `npm run typecheck`四环境严格检查通过；第一次测试夹具显式传入可选undefined被strict拒绝，改为省略字段后通过，失败日志保留。普通三个入口构建通过，456输入，Scene23/Resource9、core仍为0.1.0-mapzeta.3。
- 最终候选重新执行11组浏览器门禁：imageryArrayPool、imagerySurfaceDraw、imageryLayers、imageryLayerBudget、imageryLod、imageryLodDemand、imageryPersistentCache、imageryCacheGpu、surfaceColorProfiles、temporalSurface、temporalEnvironment，全部通过；未复用第一候选的结果。
- 原9项数组硬件规格保持原断言，新增1项真实像素读回：同一已编码帧在回收/覆盖前仍读到旧像素，下一帧读到新像素，相邻pinned图层像素/身份不变，源仍可复用，最终native资源/验证错误0。
- 其他CPU补充覆盖重复批次独立retain、未完成queued复制、活动/准备记录保护、缓存重新进入、线性类别先触顶、活跃集真超限只重试一次、native提交错误不驱逐缓存。

## 原20层前缀复核

每个版本只执行一次原seed20261024的60000ms前缀，充分就绪后静止2000ms，再恢复；没有失败重跑或追加十分钟。两个候选的产品/工具/配置均独立冻结，完整1700余文件快照覆盖普通构建图之外的模块。最终运行前后555个产品/core文件逐SHA复核。

原故障与两个候选的轨迹文件完全相同，SHA256为`e875f64328cd8c9792112375ab8ca91af9cb74c283bbc618ff27b69916ea2a6e`。场景保持20个独立Esri URL、maximumLevel18、SSE2、standard大气/受光地球、UE HDR/TAA、当前主屏2560×1440@240Hz、240目标和1GiB页池。远程网络和整卡负载不同，不作性能改善倍数或因果排名。

| 指标 | 第一退休候选 | 最终含源释放计数候选 |
| --- | ---: | ---: |
| 初始化 | 72.686s | 94.402s |
| 60秒前缀及恢复 | 完成 | 完成 |
| 容量恢复次数 | 1 | 1 |
| 单次退休影像记录 | 66 | 57 |
| 恢复边界驻留变化 | 3070→1080 | 3072→1748 |
| 实际腾出槽位 | 1990 | 1324 |
| 回收CPU wall | 21.0ms | 10.5ms |
| 真实submit FPS | 233.221 | 231.309 |
| 最大真实submit间隔 | 85.0ms | 55.5ms |
| ≥25 / ≥50ms | 6 / 2 | 3 / 1 |
| 整卡GPU均值 / 最大 | 75.917 / 100% | 85.717 / 99% |

最终恢复20层visible、pendingImages/全部准备请求0，地形35块实际绘制、最高4级。数组仍16页/1073737728字节，2350层驻留，其中活动/准备2160、仅非活动缓存76、无批次保留114；两颜色类别各余361槽，没有扩大预算。正常销毁texture/buffer/registry/request全0，页面/图层/WebGPU错误0。39条HTTP失败均为`net::ERR_ABORTED`，原始取消记录保留。

本次两次容量拒绝是已恢复的准入事件，不是两次图层失败。最后一次前缀完整不证明任意路径/更大活跃集永远能装入1GiB；真正活跃集超限仍明确失败。

## 性能和视觉没有通过总验收

最终60秒真实submit间隔p95 5.4ms、p99 8.1ms；帧CPU wall均值1.681ms、p95 4.0、p99 5.2、最大14.3ms。浏览器进程CPU整机归一约4.33%；整卡显存均值6307MiB、最大6315MiB，包含其他进程。上述GPU负载已高于60%，不能用本轮证明低GPU负载下的235FPS要求。

最终Scene minor110/major14，V8暂停并集238.735ms。55.5ms、26.0ms、41.0ms间隔与同线程GC/清扫并集分别重叠52.792、23.506、37.121ms。第一候选85ms同线程重叠79.171ms，另35.7ms无此重叠；回收21ms位于25.2ms非GC提交空档内。不能将不同运行的85→55.5当作改进证据，也不能把全部间隔归为同一个对象/原生等待点。

两个GC-only trace均完整无丢失；固定数字探针38880312字节与生产内存分开。工厂计数是按实际帧记录的JS/native调用次数，不是Dawn wire注销次数；原始全部帧与对象类型计数保留。静止仅2秒，不能代替原60秒完全就绪静止窗口。

已查看恢复PNG：沿用的UE曝光/自然光参数使地图明显偏亮。本轮保持相同控制变量，不把这张图片算作颜色/曝光视觉验收，也不为本项改曝光。

## 证据、回滚与后续

证据根目录`artifacts/migration/imageryPressureRecovery/`：

- `baseline.json`与`baseline/`：原三个产品文件、两个测试文件及性能探针原件；`patches/`保存实际diff。
- `unitRed.log`、`unitGreen.log`、`sourceReleaseRed.log`、`unitFinal.log`；`strictFinal.log`、`buildFinal.log`。
- `regressionFinalPlan.json`、`regressionFinal/progress.json`及每组日志；第一候选回归另存`regression/`。
- `motionPrefix/2026-10-31T06-02-39-293Z/`与`firstPrefixSummary.json`：首候选完整证据，包括不利样本。
- `sourceReleaseMotion/2026-10-31T06-12-12-338Z/`与`summary.json`：最终原始帧/trace/来源/截图/真实submit和rAF两个口径。
- `checkpoint/provenance.json`、`sourceDiff.json`、`sourceSnapshot/manifest.json`：本项功能、测试与来源检查点，非整版完成。

复现最终前缀：`node tools/runRandomMotionPerformance.mjs tools/imageryPressureSourceReleaseMotionConfig.json`。该命令是复现说明，本轮不再追加执行。

回滚仅按baseline恢复上述三处产品编辑，保留此前Loader源就绪修正和GlobeSurface真实DONE细分判据，再重建三个入口；先核对后续用户修改。普通MapZeta构建已使用当前源码，旧Cesium正式Worker没有替换。没有Git初始化、提交、推送、代理或文件删除。

剩余：约70–94秒加载的实际HTTP协议/连接等待证据、呈现纹理/原生清扫和GC对象归因、回收批次的同步成本、当前18级场景完整静止/移动/GC/呈现/观察开销及600秒轨迹、14模块逐条功能与参数总审计。129层保持停止，移动设备60FPS仍须实机。此阶段通过不缩小这些首版要求。
