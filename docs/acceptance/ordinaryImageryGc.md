# 普通20/100层自然GC与分配来源

2026-10-31。模块14的测量与定位结果；整体迁移、正常性能与稀有长尾仍未通过。实际普通Worker、OffscreenCanvas、Worker rAF与新submit均保持，不做强制GC或每帧GPU工厂包装。

## 有限采集实际结果

冻结计划、进度与原始文件：`artifacts/migration/imageryScaleGcAcceptance/largeGc/`。

首轮20层场景完成，但144862949字节trace的64MiB环形缓冲区溢出，`dataLossOccurred=true`。保留于 `twenty/ordinaryTrace/`，不能用它排除GC，也不计为成功的GC采集。后续关闭逐帧timeline事件，保留V8/CppGC和阶段/realm标记，缓冲预算不增加。补采预算已明确记录，未循环追加。

其后100层及20层GC-only均完整完成、trace无丢失、错误0，加载恢复与两个Worker退出正常：

| 场景/60秒阶段 | 实际submit FPS | 整卡GPU均值 | 结束Scene JS使用堆 | minor/major次数 | V8暂停并集 | 最长V8暂停 | 最长CppGC工作 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 20层静止 | 182.278 | 61.53% | 37.132 MiB | 206/4 | 154.241 ms | 9.252 ms | 5.610 ms |
| 20层移动 | 188.489 | 64.68% | 33.710 MiB | 143/9 | 258.564 ms | 12.647 ms | **29.109 ms** |
| 100层静止 | 236.871 | 53.41% | 29.656 MiB | 78/26 | 92.768 ms | 3.077 ms | 5.570 ms |
| 100层移动 | 209.127 | 65.95% | 31.694 MiB | 83/22 | 183.783 ms | 7.833 ms | 6.407 ms |

初始化分别为20层178.699秒、100层42.347秒。20层开启标准大气/UE-TAA；原100层配置/起点/功能不同，不能直接将差异归因于层数。整卡GPU含其他应用，移动窗口曾到100%；不据此剔除不利样本。JS使用堆不是总进程内存或GPU显存，embedder heap/backing storage另见原始结果。

GC-only没有足够原生Worker rAF事件，p95/p99、最大帧间隔、≥25/50ms次数均**未采集**，不能填0或与另一轮帧间隔拼成同次事件。普通Worker也没有逐帧GPU工厂、帧CPU wall与最终GPU owner计数；Worker正常退出不等于已测得GPU计数0。

## 已确认的大块清扫

20层移动期Scene线程pid54560/tid37800：`CppGC.IncrementalSweep` 29.109ms，线程CPU28.692ms；子项 `CppGC.SweepFinish` 29.100ms、CPU28.687ms。这是实际清扫CPU工作。该窗口Cpp sweep工作并集164.141ms。V8暂停与CppGC工作分开统计，嵌套事件不重复相加，不把所有Cpp工作称作V8 stop-the-world暂停。

这与原20层600秒中的207.1ms事件不同，后者同线程GC重叠0且原生等待点仍未归因。上述trace不能证明所有掉帧由GC造成，也没有原生对象类型/析构成本账本。

## 独立分配诊断

按冻结条件只做一轮独立20层5秒静止/60秒移动诊断，65536字节采样间隔，保留minor/major已回收样本；84215 samples，trace无丢失，真实恢复/退出与错误0。启停位于移动外围，不调用getSamplingProfile、Debugger或强制GC。该轮FPS不计普通性能成绩。

真实JS/maps及源码已在 `artifacts/migration/uniformAllocation/baseline/` 按497项SHA归档；实际SourceMap定位及可重跑分析见 `originalMappedAllocation.json`、`originalAnalysisConfig.json` 和 `tools/analyzeAllocationProfile.mjs`。

| 分配调用路径 | 估算自分配字节 |
| --- | ---: |
| beginFrame → DrawBindings.writeUniforms | 2151301332 |
| draw → DrawBindings.writeUniforms | 947623352 |
| 上述两条write路径的native next | 合计577332760 |
| captureRigid → Matrix4.multiply | 777524748 |
| captureRigid本身 | 267325612 |

总估算5524438956字节、12318个观察到的移动submit，约448485字节/submit；采样还含边界查询和任务建立，不能称为精确每帧对象数、回收最多的类型或29.109ms CppGC的唯一原因。

后续按 `uniformAllocation/plan.md` 单因素完成两处最小修正及相关验收：冻结列表索引遍历、multiply直接写已有Float64结果。真实Scene约372426→285428估算字节/submit，但GC累计暂停并未稳定改善。完整证据、保留的不利结果及回滚见 [uniformAllocation.md](uniformAllocation.md)，不把此项写成整体性能通过。

原100层600秒因HTTP连接关闭失败、20层207.1ms非GC长尾及14模块全量审计均保持未完成；129层测试保持停止。
