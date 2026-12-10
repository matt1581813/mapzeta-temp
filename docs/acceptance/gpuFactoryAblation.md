# GPU工厂包装消融：预算已完成，对照不合格

2026-10-31。唯一因素是12个GPU对象创建/销毁/上传/当前纹理方法的计数包装；真实submit计时、固定36,480,312字节数组、rAF和FramePipeline记录保留。产品/core没有修改。

[冻结计划](../../artifacts/migration/performance/gpuFactoryAblation/plan.md)规定B/V/B三个独立场景，各静止60秒+移动60秒；已全部完成，不追加样本。

## 校准与实际修复

- 首轮异步测试入口尚未初始化即超时，B已完成、V无测量窗口。日志和[主机失败事实](../../artifacts/migration/performance/gpuFactoryAblation/calibration/hostFailure.json)保留。
- 测试入口改为静态依赖，准备/导出导入实际Worker入口，避免初始化窗口和第二runtime。
- 确认trace关闭路径的真实错误：先创建完成事件Promise，再await关闭请求；连接已关闭时两者均拒绝，完成事件Promise无人处理导致主机异常退出。现在用Promise.all同时接住请求与事件；[原测试失败](../../artifacts/migration/performance/gpuFactoryAblation/closed-trace-before.log)、[修正后四项传输测试](../../artifacts/migration/performance/gpuFactoryAblation/closed-trace-after.log)保留。这是主机测试工具修复，不是Scene停顿修复。
- [修正后的校准](../../artifacts/migration/performance/gpuFactoryAblation/calibrationStatic/qualification.json)实际身份、相同数组字节、全PNG误差0、最终GPU/请求0和原生trace无丢失全部通过。

## 已测结果

以下为成功`queue.submit`入口的真实间隔，每项60秒。它们不能整体当成有效的静止/加载配对结论。

| 轮次 | 静止标记FPS / max / ≥25,50 | 移动标记FPS / max / ≥25,50 |
| --- | --- | --- |
| B开启 | 239.05 / 80.7ms / 3,1 | 239.58 / 12.5ms / 0,0 |
| V关闭工厂包装 | 239.10 / 86.2ms / 1,1 | 239.13 / 22.4ms / 0,0 |
| B恢复开启 | 239.03 / 75.3ms / 2,1 | 239.07 / 42.4ms / 1,0 |

B的80.7ms间隔含74.390ms完全包含的同线程CppGC清扫CPU；恢复B的75.3ms含72.556ms清扫CPU。V的86.2ms没有同线程GC清扫重叠，但这不是“禁包装修复GC”的证明。

**关键失效条件：** V的“静止”前后相机位置实际改变，期间Worker用户任务数均0、出现107个新影像请求；其“移动”窗口新影像请求反而0。未捕获输入来源，不将其归责于用户或产品错误。该轮与B不满足相同静止/移动加载条件，不能据此计算包装关闭的CPU收益或唯一因果。原数据保留并[明确标为不合格](../../artifacts/migration/performance/gpuFactoryAblation/comparison/qualification.json)。

整卡GPU均值约37.1%—39.4%，各窗口最大≤50%。三轮trace无丢失，最终textures/buffers/registry/requests均0、错误0。[完整数值](../../artifacts/migration/performance/gpuFactoryAblation/comparison/summary.json)包括p95/p99、帧CPU/submit wall、heap、显存和原生帧事件。旧失败和不利样本未删除。

## 当前验收状态

本轮`npm test`为1585/1585、四环境strict通过，见`unit-final.log`和`strict-final.log`；102组历史当前产品功能门禁没有重跑，本轮没有产品字节变动。禁用的对象槽位是未收集，不能解释为创建0。

没有产品补丁可采用，也没有修改限帧、画质、正常输入、GPU等待或正式旧Worker。新发现的全屏[大气波纹缺陷](atmosphereOrbitalRipple.md)优先定位；后续性能固定窗口必须验证相机/任务和真实请求条件，条件失效即保留失败，不靠重标窗口追求通过。
