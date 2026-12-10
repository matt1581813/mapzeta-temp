# 原生清扫热点与普通 Worker 对照

日期：2026-10-31。状态：确认一个具体原生热点，产品修复未成立，性能验收仍未完成。当前102项浏览器功能门禁、1584项Node测试和四环境strict的记录分别保留在功能检查点及后续随机轨迹工具测试日志中。本轮只改诊断工具，未改产品/core。

## 1. 采集、符号及原始证据

- [管理员采集结果](../../artifacts/migration/performance/nativeSweep/capture01/collector-result.json)：自有WPR实例正常停止，最大210秒，实际约140.8秒，ETL约5.89GB；[ETW统计](../../artifacts/migration/performance/nativeSweep/capture01/native-stats-profiled.txt)中丢失事件和缓冲均0。
- 对应实际Scene为PID27364/TID71164。按这个PID的ETL Image记录取Chrome基址`0x00007ff924c20000`，实际版本156.0.8078.79。未使用旧155符号或其他进程的ASLR基址。
- [符号接收记录](../../artifacts/migration/performance/nativeSweep/capture01/symbol-receipt.json)：全部258个压缩分片完整，压缩MD5匹配；解压PDB约5.71GB，保留SHA256。仅补下缺失的135号分片，未覆盖其余分片。
- PDB GUID为`89A82F05-4E6D-FE1E-4C4C-44205044422E`，匹配实际DLL。必须保留的差异：PDB Info Age为2，DBI Age为1，DLL CodeView Age为1；[直接读取的头信息](../../artifacts/migration/performance/nativeSweep/capture01/pdb-headers.json)原样记录，没有把Info Age冒称一致，也没有解释其未经核实的来源。
- [符号化完整账本](../../artifacts/migration/performance/nativeSweep/capture01/scene-window-symbolized-samples.json)保留原始PC、栈地址、RVA、函数及源码行。458个Chrome RVA均可解析。折叠/内联符号不能独立证明动态对象类型。

## 2. 可以确定的热点和不可扩大解释的边界

当前保留的ETL导出覆盖51.4—52.3秒，目标Scene有301个SampledProfile样本，其中2个没有附随栈，未丢弃。51.7—51.8秒范围有90个样本，83个经过清扫路径，70个经过`GPUTexture::~GPUTexture`，64个经过`DissociateMailbox`，62个经过`UntrackMailboxTexture`。这些是栈命中，不是对象创建/注销计数或精确CPU毫秒。

这次Chrome原生trace中74.6ms提交间隔包含约72.193ms同线程CppGC清扫墙钟。此前的QPC/UTC接收记录把该事件映射到ETL约51.71秒，但两种时钟的映射误差尚未正式给出上下界。因此上述100ms样本区域与目标事件位置吻合，**不把它提升为已经精确限定74.6ms边界内的类型占比**。

从精确Chrome版本下载并记录哈希的[官方源码接收记录](../../artifacts/migration/performance/nativeSweep/capture01/browserSource/source-receipt.json)显示：

1. `GPUCanvasContext::getCurrentTexture`为新一帧建立`GPUTexture`与`WebGPUMailboxTexture`。
2. `GPUTexture::~GPUTexture`调用`DissociateMailbox`；释放邮箱引用可进入`WebGPUMailboxTexture`析构。
3. 邮箱析构调用`DawnControlClientHolder::UntrackMailboxTexture`。
4. Holder以`Vector<WeakPtr<WebGPUMailboxTexture>>`登记；注销逐项查找，再`EraseAt(i)`。

这是一个与原生CPU样本一致的具体链路。尚未取得列表实际长度、每类对象退休数量、创建/最后使用/注销帧和批次分布，所以不能仅凭线性查找就宣称已量化平方级退化，也不能认定Scene重复创建普通Texture、BindGroup是主因。它与旧工程GPU服务端`DoUnregisterObject`/Present等待属于不同证据事件，不能合并成所有停顿的统一根因。

## 3. 未包装正式 Worker 的两分钟控制

命令：`node tools/runObserverOverhead.mjs tools/ordinaryTailControlConfig.json`。

控制只运行一次独立场景：20个独立Esri来源、Cesium HDR/Off、standard大气、太阳/Bloom、2560×1440实际全屏、目标240FPS；实际执行`dist/workers/sceneWorker.js`，不改GPU/rAF原型、不分配逐帧数值数组。仅在阶段边界给Scene打原生标记并读取heap/计数，仍有原生trace成本。

| 60秒窗口 | Scene计数FPS | 原生rAF p95 / p99 ms | 原生rAF最大ms | ≥25 / ≥50ms次数 | 整卡GPU均值 / 最大 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 静止 | 239.55 | 4.241 / 4.427 | 18.592 | 0 / 0 | 38.65% / 42% |
| 移动加载 | 239.28 | 4.242 / 4.576 | 18.192 | 0 / 0 | 39.36% / 44% |

浏览器实例CPU占32逻辑处理器约2.75%/2.65%，不是整机CPU。原生trace丢失事件为false；两个实际Worker销毁完成，页面错误0。GPU owner账本未包装，不能把关闭完成写成逐项owner计数0。

这里的间隔来自**原生Worker FireAnimationFrame调用**，不是实际`queue.submit`或物理显示时间。就绪采用原公开状态和2秒等待；没有私有Resource/fill归零的证明，不等同于五组合严格静止门禁。本次未出现≥25ms间隔，不能据一次控制宣称问题修复或探针是唯一原因。

原始结果、trace和离线分析：

- [控制进度](../../artifacts/migration/performance/ordinaryTailControl/progress.json)
- [完整结果](../../artifacts/migration/performance/ordinaryTailControl/ordinaryNativeFrames/results.json)
- [原生帧间隔与清扫分析](../../artifacts/migration/performance/ordinaryTailControl/ordinaryNativeFrames/native-tail-analysis.json)
- [两次独立采集的清扫对照](../../artifacts/migration/performance/nativeSweep/capture01/ordinary-probed-sweep-comparison.json)：普通整体清扫CPU171.812ms、探针整体233.615ms；并非配对同次GC，不能据此算优化收益。

## 4. 源码、检查和剩余项

修改的测试工具：

- `tools/performance/NativePerformanceObserver.mjs`：可单独启用原生timeline帧事件；增加Scene边界标记。
- `tools/runObserverOverhead.mjs`：阶段边界打标和保存真实Scene时钟，不在帧内查询。
- `tools/ordinaryTailControlConfig.json`：固定一次60+60秒控制，不自动追加。

上述两个MJS的`node --check`通过；控制运行成功。未重新执行完整1584项及102组功能测试，因为[源码核验](../../artifacts/migration/performance/ordinaryTailControl/sourceQualification.json)确认553个产品/core检查点文件无变化、正式构建494项来源与输出身份一致；历史通过数不冒称本轮重跑。

当前不存在产品补丁，也没有待回滚的正式Worker修改。诊断改动可按文件恢复；全部基线、不利样本和新trace保留。没有Git提交、发布或旧工程Worker替换。

下一步先收窄探针与普通版本的GC批次/生命周期差异，补齐原生时钟和对象账本；只有证明语义正确且确实降低热点的最小应用修改才进入候选。五组合性能仍未通过，原种子十分钟长测及其硬件校准、14模块逐项需求核对和最终交付仍未完成。129层测试保持停止。
