# 有界 GPU timestamp 诊断验收

2026-11-01。本项功能验收通过，完整14模块和最终综合性能仍未完成。

## 用途和位置

原 Backend 默认关闭 timestamp，`installedHdrPerformanceProbe` 仅在显式 diagnostic 窗口开始和结束时使用。原 `WebGPUTimestampProfiler` 与 `summarizeWebGPUTimestamps` 均已核对正式 TAA manifest/sourceStore 的 SHA；来源、原规格和实际调用者保留于 `artifacts/migration/gpuTimestampDiagnostics/reference/`。

当前实现是 `tests/browser/shared/GpuTimestampCapture.ts`，作为独立验收工具使用。**普通产品492个源码/core输入和三个入口图均未改变**，正式 Worker 不导入它。当前门禁仅测专用原生 render/compute 工作，不把它称为普通场景全部 pass 的 GPU 总耗时，也尚未将它启用到长期性能窗口。

原 catalog67/68/69/85–89 共8项按当前独立工具接口适配；原 Jasmine body/hooks 没有执行。旧 Backend 公开计时 API、隐式外部帧、NPVG 的 B1/B2 提交管线没有恢复。

## 保留的算法和分配边界

- 显式开关、adapter/device 能力与 unsupported 原因；关闭或不支持时不创建 query/buffer，不伪造 GPU 时间。
- 默认64pass/120frame，最大512pass/32768frame；512pass 使用4096个 query slot。原 `querySetCount` 字段表示 query slot 数，不是 query-set 对象数量。
- 四条固定 lane，resolve 目的地按256字节对齐，每个 pass 只复制16字节时间对，结果行按256字节对齐。
- 256pass×2048frame 的 result/readback 各8,388,608字节；超出 pass/frame 容量显式计数，不扩容或等待。
- source frame 通过 Map 做 O(1) 查找；无身份的 null 帧分开，取消删除原 source 索引，重试不会加入已失效的行。
- 每个 lane/pass 的 token 和 timestampWrites 字典在窗口开始时准备。121帧 CPU 端测试只使用4个 token/4个字典；不复制原实现每 pass 新建两个对象的写法。
- capture shape 只在入口验证。Scene 内部帧号、类型和 encoder 不逐帧/逐 pass 重复类型、结构或范围检查。

帧路径只编码查询 resolve/copy，**不新增 submit、map 或 queue completion promise**。显式 `endCapture` 同步关窗，然后在窗外提交一次读回复制并 map 一次；不调用 `queue.onSubmittedWorkDone()`。资源所有权、部分创建失败以及 destroy 与正在等待的 map 相遇仍需结算；这些是真实状态转换，未进入产品帧路径。

## CPU 结果

新增8项测试覆盖关闭/adapter与device不支持、render+compute的固定索引和16字节布局、帧/pass溢出、abort/retry索引、121帧四lane复用、null帧、256/512上界、map拒绝、每一个buffer创建位置失败、reading重入以及destroy期间的native map结算。

测试始终运行实际迁移记录器。替身只在 native GPU 分配、resolve/copy/map/submit 边界；独立合成时间对固定相差1ms，没有复制记录器的帧/索引/汇总算法。

最终 **1754/1754 CPU、四套 strict** 全新执行通过。其中8项为本功能新增，未将缺实现时无法执行的测试登记为8项断言红测。

## 原生 Worker/GPU 结果

实际 NVIDIA/Lovelace、Worker rAF、OffscreenCanvas、生产 Backend 与原帧事务运行，原生设备请求只在本测试 Worker 的冷入口显式增加 timestamp-query，随后恢复原方法。

1. 121个连续 Scene 提交，每帧原 presentation surface 加一个真实绿色三角形 pass、一个 storage 自增 compute pass。两个被测 pass、resolve/copy、finish 和 submit 均属于该帧原 encoder。
2. 窗内观察121个 encoder/finish/submit、242个render pass、121个compute pass；逐帧 native identity、pipeline、dispatch 和 end 完整匹配。
3. 关窗后仅新增1次诊断复制提交，Scene serial 仍为121。121行均取得真实 native 时间对；仅1个query-set对象、3个buffer，分别实际销毁1/3次，无queue completion调用。
4. 下一次正常Scene提交检查实际纹理全部绿色、storage=121，serial=122。该输出检查在计时窗口外。
5. 第二个有限窗口在真实 submit 边界拒绝一次，Scene serial保持122；abort删除source17。重试同一source17成功，serial=123，结果只有capture row1/source17一行。实际storage=122，证明失败命令未执行、重试执行一次。
6. 第二个窗口同样只作1次边界复制/map；两个窗口合计2个query-set/6个buffer均按实际计数销毁，queue completion调用仍为0。最终Backend buffer/texture/registry账本0，无非预期native/页面错误。

**浏览器会量化 GPU timestamp，许多极小 pass 的差值为0。** 原始结果保留，不能将0解释为GPU没有工作，也不能用这个4×4夹具推出FPS/GPU占用改善。像素和storage另行证明工作实际发生；本项没有主屏性能、GC或Dawn注销/ACK长尾结论。

## 失败记录

- 缺实现阶段：8项规格和实际测试页先保存，编译明确拒绝缺失记录器，body执行数为0。
- 首次CPU：Node端夹具缺少WebGPU标准枚举，1项关闭测试通过、7项在native边界失败；只补Node枚举端口，未给产品加环境回退。失败源码与编译脚本保留于 `firstCpuFailure/`。
- 首次strict：noUncheckedIndexedAccess拒绝typed-array的隐式自增，改为已知索引读取加1再写回，没有运行时检查。
- 首次native：Worker内真实GPU内容/计时/生命周期已通过，但测试observer的snapshot仍持有live数组，两个较早边界最终都包含后来的123次提交。仅在窗口结束处显式detach测试观测数组，未改产品或放宽121/122边界断言。原结果与235项来源/编译产物保留于 `firstBrowserFailure/`。

## 命令、证据和剩余项

```text
npm test
npm run typecheck
node tools/runGpuTimestampAcceptance.mjs tools/projectConfig.json
node tools/runSceneFrameGraphAcceptance.mjs tools/projectConfig.json
node tools/recordMigrationCheckpoint.mjs tools/gpuTimestampCheckpointConfig.json
```

最终原生结果为 `artifacts/migration/gpuTimestampDiagnostics/browser/2026-11-01T09-21-42-151Z/results.json`；原SceneFrameGraph及此前动态状态/清屏/预热/生命周期门禁在同配置下再次通过，结果为 `artifacts/migration/sceneFrameGraph/browser/2026-11-01T09-21-44-741Z/results.json`。仅这两组相关native门禁，不冒充全局回归。

原Backend93项现在 **3等价行为、57明确API适配、24首版外后置非通过、9待核对**。79–83队列完成探针、84旧外部source joins和90–92 CPU诊断仍需按实际调用者处理；完整14模块、独立旧优化100层匹配性能与最终交付继续。

回滚无需改产品：从beforePatch恢复projectConfig及映射，新增诊断测试/工具可保留为未导入证据。任何移出操作遵守同盘安全回收。旧工程与正式Cesium Worker只读；129层停止，Low128未采用，已结束预算不追加。
