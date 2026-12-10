# 已核实旧性能机制补迁

2026-11-02。按用户“先全部移植以后再对比性能”的顺序完成开发源码迁移，先做功能和资源生命周期验收。M14.5 综合性能尚未验收，正式分发仍是原492输入版本。

## 已实现的五项机制

| 机制 | 实际实现与边界 |
| --- | --- |
| 材质容量分档 | `ImageryBatchLayout` 与 `ImagerySurfaceDraw` 使用2、4、8至256的有限容量；保留两页批次、图层顺序、采样与颜色算法。此前独立GPU组件退步记录仍有效，本阶段不宣称性能收益。 |
| 准备即时唤醒 | `PublicationQueue` 的零延迟准备通过同Worker的MessageChannel续跑，正延迟保留定时器；原截止时间、额度、FIFO、取消与关闭不变。它不生成场景帧。 |
| UV/T几何复用 | 同一实际不可变地形发布身份共享坐标GPUBuffer，最后一个实际读者释放时退休。没有身份标记的通用stage仍独立捕获可变调用者数据。实际20次生产publication的CPU测试由20次创建/上传变为1次。 |
| 未变化材质选择复用 | 只在dirty准备边界核对真实来源、几何、层序、f32 alpha和映射。完全相同时保留GPU receipt和租约，推进覆盖/完成标志；稳定帧不新增扫描或字符串key。 |
| CPU映射/关联/材质续跑 | FramePipeline经Globe传递同一活动FrameLoadBudget；每Tile保留映射、关联、遮挡与材质游标，持久双向队列公平续跑。没有新增固定层数额度、每层Promise或Worker往返。 |

CPU分段期间保留旧完整绘制。完整映射才确认revision；扫描中图像就绪通知只改变版本并入队，不能误报最终完成，也不能每次通知重启全部工作。保守不透明证明完成前阻止新隐藏图像请求，队首阻塞可在原访问上限内轮转。透明性未知、极区缺口和撤销不透明性继续保留真实需求。

祖先仍被材质草稿选用时保持其实际订阅，直到目标接管；真实几何替换丢弃旧草稿，取消/视图离开/退休摘除队列，旧可见cohort不能在图层失败后继续映射。即时释放、单次layer.map和最终所有权交接仍是原子工作单位。

## 源码和分发身份

- 493个开发产品/core输入，相对原492输入为7个文件修改、1个新增，计算包和协议不变。
- 三入口隔离构建有461份输入：main只含19份main、0份render/resource；Scene含195份render、0份main/resource；Resource含8份resource、0份main/render。
- Scene Worker独占Scene、Camera、LOD、GPU、Shader、HDR/TAA、原生Worker rAF与submit；Resource继续专用端口直连。main保持API、DOM、输入、配置和生命周期职责。
- 普通dist的40份输出、已验收两个SDK/core包均保持基线SHA。本阶段未替换正式Worker或发布包。
- 原始五项源码检查点：`artifacts/migration/legacyOptimizationMigration/allFiveCheckpoint/manifest.json`。后续测试工具修正通过旁列manifest记录，不改写该原始检查点。

## 验证与保留的失败

最终产品注释补全后，实际执行1801/1801 CPU测试、main/render/resource/tests四环境strict和三入口隔离构建，日志为`combinedAllCpu.log`、`combinedStrict.log`、`combinedBuild.log`。

20组原生组合验收全部通过，汇总为`artifacts/migration/legacyOptimizationMigration/functionalAcceptance.json`。最终控制器实际执行12组，另8组是同一产品源码的此前本轮执行，逐一重新核对身份并归档，没有重复运行冒充新样本。共核验9749份归档文件身份。它们使用真实OffscreenCanvas、生产Scene/Resource、原生Worker rAF、WebGPU提交和像素检查；编译输入/输出立即归档，防止后续覆盖`.tmp`后丢失证据。

已保留并诊断以下不利结果：

1. 新控制器误要求独立surface夹具同时提供普通buildMetadata；实际夹具只有完整testBuildMetadata。原生surface已通过，修正归档并离线核验，没有重跑该组。
2. 持久缓存夹具在Globe移除ACK后立即要求资源零。接受版492与迁移版493的精确原生对照都在ACK后保留1个buffer、2个texture，下一实际帧全部归零且两个Worker关闭。测试改为等真实帧退休，保留最终零资源断言。
3. 原discard夹具以尚未接入影像的资源数作为空影像基线。原接受版也触发相同失败；影像接入会异步准备必要的raw FP16附件，公共tilesLoaded不是这项私有准备的完成信号。最初只调整附件计数仍失败，已保留。最终使用只读实际runtime观察等待颜色owner发布，先隐藏同一empty来源取得完整颜色基线，再显示触发discard。原“新增texture为零”和稳定资源断言恢复，并补零数组页/驻留/复制断言；没有修改产品帧循环或GPU工厂。

此前容量分档组件退步、即时唤醒截图标签失败以及其他终止预算继续保留，不将它们写成通过。完整细节见本切片progress、各修正manifest、cacheRemovalDiagnostic与discardAttachmentDiagnostic。

## 尚未完成

- 五项补迁的组合功能/生命周期验收已完成。
- 独立492/493源码的统一20层/100层4次预算已结束：1次迁移版100层完整完成、3次初始化失败，0个有效配对。迁移版100层静止239.83FPS/GPU56.19%，移动169.82FPS/GPU98.41%/最大83.3ms，性能尚未通过。详见`artifacts/migration/legacyOptimizationComparison/report.md`；失败保留、不自动重跑，不计算旧新提速。
- 根据综合验收决定采用与正式分发，不把迁移源码存在等同于性能通过或正式Worker已更新。

CPU双精度、Cesium GPU高低位、Reverse-Z保持。129层测试保持停止；无代理、旧工程写入、限帧改动、逐帧参数重检/序列化/RPC/queue完成等待、补帧timer、停止静止出帧或无界GPU资源保留。
