# 模型参数批量上传：第一阶段完成

2026-11-16。完成五阶段中的第一阶段：共享模型参数缓冲、按实际私有参数版本复用打包结果。完整中国尊03段，173个原生组件＋24个普通玻璃组件，模型管线、HDR/AA Off。shader、MVP、高低位、Reverse-Z、LOD和meshopt算法保持原样；正式dist未替换。

## 产品改动

| 文件 | 变化 |
| --- | --- |
| `src/render/features/virtualGeometry/NativeModelCollection.ts` | 集合拥有208B记录、256槽、span上传的参数arena；原生组件和玻璃共用，所有借用者销毁后集合释放arena |
| `src/render/features/virtualGeometry/NativeGeometrySet.ts` | 将集合arena传给primitive，不改LOD、需求、BANK或cut事务 |
| `src/render/features/virtualGeometry/NativeRootPrimitive.ts` | 每个primitive拥有一个逻辑槽、借用集合arena；独立消费者保留自有arena。原相机/投影变化分支更新数值后递增版本 |
| `src/render/gpu/shaders/DrawBindingCompiler.ts` | 可选固定私有`revision: {value}`；版本不变时复用打包结果，经原`reusePrepared`注册当前事务使用。未提供版本的消费者保持原可变源语义 |

私有参数所有者必须在任何数值变化时递增`value`，并保持token和数值容器身份稳定。形状和初值只在prepare入口验证。只有写入成功才记录版本；失败写入不会伪装完成。复用仍检查真实槽位使用/退休，提交或上传失败的脏数据由原uniform事务重传。

共享arena复用原UniformPageSet和Backend的分配、提交、结算、退休。Backend逐draw调用保留，准备后的writer避免重复打包；没有新增逐帧Set、字符串key、管理器、GPU owner或提交队列。

## 已执行验证与保留失败

- 修改前源码和SHA保存在任务目录`sourceBaseline/`与`sourceBaseline.json`。
- 第一次prepare缺少任务子目录，未启动浏览器；输出同盘保留为`baselinePrepareFailed/`，补齐目录后成功。
- 新测试先观察到330通过、3失败，命中不支持版本和未共享arena的缺口；补丁及补充生命周期测试后，最终**334/334相关测试通过**。
- 首次strict发现新测试遗漏`indexCount`；修正测试输入后四组strict通过。
- 三入口隔离构建通过，542个源码输入；受影响TS格式与语法lint通过。没有全仓回归。
- 预算为基线/候选各一个浏览器、各120秒看门狗；两次均passed，现已终止，不自动追加。
- 独立审计核对342个当前源码身份、398个共同输入身份；共同源码差异恰为上述四个产品文件。两版本使用同一个测试计数器，没有CPU profiler或trace。

冻结计划、配置和全部日志：`.ai/subagents_tasks/2026-11-16/naniteUniformBatchStage1/`。

## 短测条件与结果

主屏和drawingBuffer2560×1440/240Hz、DPR1，实际Scene Worker NVIDIA/Lovelace；真实双Worker、OffscreenCanvas、原生Worker rAF、原queue.submit及呈现。两版本共用487页驻留闭包、相机、轨迹公式和画质；静止/移动各预热10秒＋测20秒。测量期间不改代码、不构建或测试；GPU timestamp位于窗口外。

基线UTC04:20:17.571～04:21:27.673；候选UTC04:28:56.619～04:30:07.063。CPU是帧执行wall，FPS来自真实接受帧间隔。

| 指标 | 基线静止 | 候选静止 | 基线移动 | 候选移动 |
| --- | ---: | ---: | ---: | ---: |
| FPS | 239.45 | 240.00 | 238.05 | 238.75 |
| 打包次数/帧 | 459 | **0** | 478.66 | **197** |
| uniform上传次数/帧 | 0 | 0 | 197 | **1** |
| uniform上传字节/帧 | 0 | 0 | 40976 | 50384 |
| CPU帧wall均值 ms | 0.681 | **0.243** | 2.145 | **2.047** |
| CPU帧wall p95/p99 ms | 1.10/1.40 | 0.50/0.60 | 3.10/4.00 | 2.90/3.70 |
| 帧间隔p95/p99 ms | 4.30/4.40 | 4.30/4.30 | 4.30/6.00 | 4.30/4.80 |
| 最大间隔 ms | 29.10 | 8.00 | 9.20 | 9.90 |
| ≥25/≥50ms次数 | 1/0 | 0/0 | 0/0 | 0/0 |
| 整卡GPU均值/最大 | 37.87%/40% | 38.87%/41% | 35.57%/42% | 31.31%/42% |
| 整卡显存均值 MiB | 2372.80 | 2339.00 | 2373.00 | 2341.38 |

静止CPU均值下降64.32%，移动下降4.57%，均为这一组短测差值。直接机制证据是静止不再反复打包、移动上传197→1、多range共用打包结果。单次4.57%不能当作稳定重复收益；移动仍有CPU簇LOD和逐模型矩阵。

span上传包含动态对齐间隙，每移动帧额外9408B，增加22.96%；参数缓冲从197槽合计50432B变为一个65536B缓冲，增加15104B。几何Manager的18个父buffer/190.07MiB容量不变。这是减少原生调用的空间/复制取舍，上传字节并未减少。

GPU/显存/整机CPU含其他进程；每窗口GPU仅13～15个样本、整机CPU3个低频样本，不能由差值确定本补丁的GPU或物理显存收益。基线静止29.1ms长尾与候选移动9.9ms略高于基线9.2ms均保留。没有trace/GC归因，不宣称偶发停顿已解决。

## 正确性与生命周期

- 两版本都安装487页；测量窗口零新请求/安装/buffer/compute/queue completion等待。
- 每个接受帧仍一个原encoder/render pass/submit/呈现；新bundle静止0、移动28，两版本一致。
- 恢复正面、侧面PNG分别与基线文件字节及SHA**完全相同**，只接受这两个固定机位。
- 未捕获非预期WebGPU、Resource、页面或监控错误。正常恢复/侧视/销毁通过；buffers/textures/registry/pending、Manager收费、Resource元数据、上传暂存最终归零，转移buffer全部detached。
- 334项测试包含197个真实primitive共用arena、独立颜色字节、静止/移动上传、多range复用、失败提交重传、上传失败、同帧改值拒绝、退休槽拒绝、失败创建不影响其他借用者及活动帧退休。

## 超过240帧的探测与剩余范围

此前[独立解除同步探测](webCadenceCeiling.md)在空场景实测1745.73次真实提交/秒。独立Chromium的`--disable-frame-rate-limit --disable-gpu-vsync`与应用`targetFrameRate:null`可探测吞吐余量；不是物理扫描帧率或标准网页配置。

本轮没有新的不限帧中国尊测试。后续应使用本阶段两套冻结模型构建、同相机/轨迹及独立有限预算；不能用空场景或历史不同相机UE数据替代模型成绩。当前阶段已直接量化CPU毫秒和每帧工作量。

未完成：第二阶段View/实例分离、CPU LOD重复处理、GPU簇选择、GPU meshopt、普通Viewer/HDR/TAA接入、九段完整场景及长测。保留本补丁，没有正式Worker替换、Git初始化、提交、推送或旧工程写入。

## 命令、证据与回滚

从项目根执行，Node堆2000/16MiB；CPU子进程1000/8MiB、并发2：

```powershell
node --max-old-space-size=2000 --max-semi-space-size=16 tools/nanite/interop/runNativeResidencyUnit.mjs .ai/subagents_tasks/2026-11-16/naniteUniformBatchStage1/unitConfig.json
node --max-old-space-size=2000 --max-semi-space-size=16 tools/typecheck.mjs tools/projectConfig.json
node --max-old-space-size=2000 --max-semi-space-size=16 tools/build.mjs .ai/subagents_tasks/2026-11-16/naniteUniformBatchStage1/isolatedBuildConfig.json
```

原生prepare/run使用既有`runNativeFull03Benchmark.mjs`及任务目录`baselineConfig.json`、`candidateConfig.json`，两个claim已消耗，不能复用为重跑授权。

完整结果：[comparison.json](../artifacts/migration/naniteUniformBatchStage1/comparison.json)、`baseline/results.json`、`candidate/results.json`。离线复核工具`compareSavedUniformBatch.mjs analysisConfig.json`已执行，结果不覆盖写入；新审计须使用独立输出。

任务目录`rollback.json`列出四个产品文件的修改前路径/SHA及预期当前SHA。先核对再恢复，不能覆盖用户后续修改；新增文件另行保留或按同盘安全回收处理。夹具、源码快照、失败和原始样本全部保留。
