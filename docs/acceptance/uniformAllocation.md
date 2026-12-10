# Uniform遍历与时序矩阵结果分配修正

2026-11-01收尾（采集开始于2026-10-31）。本项功能与两条分配冗余已验证；完整迁移/20层性能/稀有长尾未通过。没有改限帧、帧任务、画质、LOD、加载预算、GPU对象生命周期或公开接口，也没有采用128×128 Low参考参数。

## 两处产品修改

1. `src/render/gpu/shaders/DrawBindingCompiler.ts`：准备时冻结的私有writes列表改按索引依次调用。原for-of在真实Scene采样中经native next产生分配；保持命令顺序、稳定配置及所有实际page/device/release检查。没有删掉写入：TAA的group3历史数据与普通绘制数据是不同消费者。
2. `src/render/features/temporalReconstruction/TemporalSurfaceState.ts`：原 `Matrix4.multiply → 临时Matrix4 → Float64输出` 改为原核心multiply直接写已经存在的Float64输出。删除唯一多余的_projected中转矩阵及16分量复制，不复制数学算法、不修改188份上游源码。类型桥接仅对应该静态方法已核实的16数字索引读写契约；该内部输出不当作可调用实例方法的Matrix4暴露。CPU Float64、high/low、Reverse-Z、接受/丢弃历史和真实新submit保持。

## 冻结来源和单因素顺序

完整证据根：`artifacts/migration/uniformAllocation/`。原普通20/100层自然GC边界见 [ordinaryImageryGc.md](ordinaryImageryGc.md)。

- `baselineManifest.json` 逐SHA保存采样时497项实际运行输入/产物，含真实JS与SourceMap；原件在baseline目录。
- StageA只改第一处；StageB在StageA之上只改第二处。stageAManifest/stageBManifest和对应目录保存各自源码/JS/maps；`productChanges.patch` 是两处产品差异。
- 同一原20层、2560×1440、18级、标准大气/UE-TAA、种子20261024；各5秒静止/60秒移动分配诊断，65536字节间隔并保留minor/major已回收样本。不启动Debugger、不强制GC、不在窗口内取采样快照、不启用逐帧GPU工厂包装。加载恢复与两个真实Worker退出正常，三轮均错误0、trace无丢失。
- 首次归档Worker地址返回404，在初始化前失败，保留baselineScene；修正只将逐SHA相同字节置于原testAssets路由，没有改服务器策略或产品。失败不计成测量通过，修订预算和后续固定三轮见plan.md。

## 实际分配结果

| 60秒移动诊断 | 观察到的真实submit | 总估算字节 | 约字节/submit | writeUniforms→next自分配 | captureRigid→multiply自分配 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 基线 | 10701 | 3985332152 | 372426 | 418708952 | 568314684 |
| StageA：索引遍历 | 10493 | 3215430120 | 306436 | 未捕获 | 544064148 |
| StageB：再直写Float64 | 12478 | 3561569248 | 285428 | 未捕获 | 未捕获 |

最终约字节/submit比基线低23.36%，比StageA低6.86%。这是该有限采样序列的结果；没有收集逐帧draw数量，不能按“相同draw工作量”声称精确效率倍数。不是精确对象数、回收类型、普通性能或所有CppGC析构的归因。统计采样中未捕获不等于数学意义的零分配。

矩阵单因素CPU隔离另用实际Camera、TemporalRigidState/SurfaceState和非整数旋转/ECEF，128参与者×8192事务，512次预热。168361872→19318880估算字节，约160.56→18.42字节/捕获，下降88.53%；multiply自分配149571408→未捕获。128组16个Float64分量及已接受姿态与独立普通Cesium容器逐值完全相同，包括signed zero。该Node结果不外推为Scene88%收益。

## 不利结果与未通过项

| 60秒移动诊断 | submit FPS（仅诊断） | 整卡GPU均值 | minor/major | V8暂停并集 | 最长V8暂停 | 最长CppGC工作 | 结束Scene JS使用堆 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 基线 | 177.978 | 67.28% | 145/13 | 278.774 ms | 12.526 ms | 37.059 ms | 34.256 MiB |
| StageA | 174.506 | 70.40% | 113/31 | 433.421 ms | 21.346 ms | 6.139 ms | 40.447 MiB |
| StageB | 207.504 | 76.42% | 126/22 | 323.014 ms | 11.315 ms | 18.254 ms | 20.905 MiB |

StageA的major次数/累计暂停比基线更多，StageB的累计暂停也仍更高，不能只报minor变少或最大CppGC降低。整卡含其他应用；保留高负载与不利样本。结束JS堆是不同自然GC边界的瞬时使用量，不是内存上限或保证降幅。初始化169.834/166.612/137.101秒均超过原加载参照，加载性能仍未通过。

GC-only没有原生逐帧rAF事件，p95/p99/最大间隔/≥25/50ms间隔次数均未采集；18.254ms是CppGC事件时长，不是最大帧间隔。普通控制没有帧CPU wall、逐帧GPU创建及最终owner计数，Worker退出不替代GPU0证据。不能以本轮未出现原37ms清扫宣称所有长尾修复。

仍最大的分配调用点是writeUniforms：StageB合计2555364524自分配字节。独立Node实际prepared writer在1048576次写中没有捕获分配样本；完整实际Compiler/Page链（仅native身份与立即上传边界替身）约35.02字节/写，主要在dirty列表及sort，不能用该Node结果解释真实Scene的全部剩余分配。因此没有猜测性修改数值packer。完整链首次验证误读了独立writer的旧bytes，保留failure.json与原workload/maps；修正后核对真实上传页的bytes，失败轮未导出profile，明确不计分配证据。

## 运行过的验证

- StageA与StageB各1617/1617 CPU、四套strict通过，普通三个入口/457输入构建通过；最终运行图实际字节与stageBManifest一致。
- StageA原生10组：UniformPage、UniformValueHistory、UniformPacking、DrawBinding、TemporalSurface、TemporalHdr、TemporalPhotometry、TemporalEnvironment、OrdinaryCesiumHdr、OrdinaryUnrealHdr。
- StageB再次执行受影响6组：TemporalSurface、TemporalHdr、TemporalPhotometry、TemporalEnvironment、OrdinaryCesiumHdr、OrdinaryUnrealHdr；均通过。日志/nativeGates*.json保留；这是相关回归，没有声称104组全局新执行。
- 三轮真实场景分配采集、CPU矩阵逐分量比对、prepared writer/完整绑定链隔离和SourceMap分析已实际运行。新工具使用真实生产实现，诊断不进入普通Worker构建图。

核心命令（各JSON指定独立输出目录；已有证据不覆盖、不自动追加样本）：

```text
npm test
npm run typecheck
npm run build
node tools/runObserverOverhead.mjs artifacts/migration/uniformAllocation/stageBConfig.json
node tools/analyzeAllocationProfile.mjs artifacts/migration/uniformAllocation/stageBAnalysisConfig.json
node tools/analyzeOrdinaryPerformance.mjs artifacts/migration/uniformAllocation/stageBGcAnalysisConfig.json
node tools/runUniformWriterAllocation.mjs artifacts/migration/uniformAllocation/matrixCandidateConfig.json
```

## 检查点与回滚

`checkpoint.json` 绑定最终两文件、验证日志、对照结果与阶段manifest。回滚仅恢复这两文件：恢复到baseline可撤回本轮全部，恢复到stageA仅撤回矩阵直写；恢复前核对当前文件仍等于检查点SHA，有后续修改时应按productChanges.patch选择性撤销。然后按原流程重新构建三个入口，不直接手改生成Worker。旧Cesium工程没有写入，未初始化Git/提交/推送/删除文件。

原20层207.1ms非GC等待、原100层600秒网络失败、完整20/100性能与14模块原断言审计继续保持未完成，129层测试保持停止。
