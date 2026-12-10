# 颜色门禁适配与同次原生清扫定位

2026-11-08。用户批准继续原色延迟准备之后的验收与一次有界采集。

两套旧颜色门禁已完整通过；当前产品/core/构建608项仍与 `deferRawMips/deferredManifest.json` 一致。此次产品渲染代码没有新增补丁，变更位于测试观察、测试主机工具和记录。长停顿门槛仍未通过。

## 颜色门禁具体修改与实际结果

1. 新 `tests/browser/surfaceColorProfiles/inspectImageryComposites.ts` 在显式测试边界观察真实已发布瓦片、原始有序输入、选中的 raw/gamma/linear 合成纹理，以及实际 draw 到 native binding 的身份关系。`tools/assertImageryColorTransition.mjs` 检查这些对象之间的真实关联，取代“换颜色必须更换 pipeline／必须保持同一个合成 command”的旧假设。模型、地形、坐标缓冲、uniform及输入源仍要求保持身份。
2. `surfaceColorProfiles/sceneWorker.ts` 保存并恢复普通场景已有的 FP16 effect 和颜色契约；旧夹具关闭测试 HDR 时强行切成 presentation/undefined，实际上改变了普通场景的基线。
3. 退休合成目标进入已有32MiB idle缓存；测试逐项读取这些真实texture父对象、注册view和字节数，检查扣除明确缓存后的资源严格相等，而不是宽泛容许资源增长。最终销毁仍要求literal zero。
4. UE输出逐帧推进蓝噪声；恢复图片按全图全部RGBA通道差≤1色阶检查，变化测试要求差异超过噪声相位。独立数值oracle仍保持原≤2色阶。稳定帧要求无新texture/view/group/buffer/pipeline/LUT，并且每帧恰好只有已有的16字节抖动参数写入。
5. `ordinaryCesiumHdr/sceneWorker.ts` 的 holdRaw/failRaw 跟踪真实绑定收据取得，包括缓存命中，保留真实引用和取消流程。旧钩子要求出现新native factory，命中缓存时根本不会触发。UE输出故障钩子匹配现有scene color/LUT/blue-noise三个texture，而不是历史两个。

最终实际执行（Node heap 2048MiB）：

```text
node tools/typecheck.mjs tools/projectConfig.json
node tools/runSurfaceColorProfilesAcceptance.mjs tools/projectConfig.json
node tools/runOrdinaryUnrealHdrAcceptance.mjs tools/projectConfig.json
```

- 四套strict通过。
- Surface颜色：geographic/web-mercator/mixed，各20个原数值用例，共60个；最大误差均1级。故障/取消、模型及镜像、真实迟到填充地形、稳定资源、最终GPU及请求归零均通过。
- UE颜色：三种投影各8个原相机数值用例，共24个；最大误差均1级。还实际通过控制参数、联合曝光拒绝、冷raw切换取消/失败/重试、原画面保留、模型/镜像/迟到地形、太阳/月亮、大气、连续resize/正交恢复、底色/背景与最终归零。无非预期错误。
- 正式结果分别为 `artifacts/migration/surfaceColorProfiles/browser/2026-11-08T09-25-23-908Z/` 和 `artifacts/migration/ordinaryUnrealHdr/browser/2026-11-08T09-25-33-368Z/`。
- 全部中间失败仍在 `artifacts/migration/performance/colorGateSweepFollowup/`；修改前源码、patch、交付SHA、产品608项身份检查也在此。没有用新小测试冒充两套完整门禁。

## 一次有界原生记录

20层Esri/LOD18/UE HDR+TAA/standard/自然光，2560×1440@240Hz；就绪静止10秒、原种子随机移动180秒。WPR仅覆盖移动，独立240秒截止。采集于09:08:19Z启动、09:11:27Z停止，ETL合并于09:16:02Z完成；不是8分钟测量。文件7,044,726,784字节，未重复采集。

`tools/runRandomMotionPerformance.mjs` 新增显式 `nativeCaptureConfig` 选项，默认不启用。复用现有独立管理员采集器，窗口末尾同时停止系统采集与浏览器trace，随后才等待ETL合并。失败也停止本次唯一WPR实例，保留两路导出结果。没有新增生产Worker回调、补帧、GPU-idle等待或产品限帧改动。

本次记录使用数值/工厂观察版测试Worker，额外开启WPR CPU/CSwitch/ReadyThread栈及浏览器GC类别，**是侵入性诊断，不是新性能验收或正式无观察器帧率**。GC trace未包含完整Viz/GPU呈现事件。

| 指标 | 静止10秒 | 移动180秒 |
|---|---:|---:|
| FPS |239.03|238.69|
| p95 / p99 |5.2 / 6.0ms|4.8 / 5.5ms|
| 最大间隔 |9.8ms|73.0ms|
| ≥25 / ≥50ms |0 / 0|6 / 2|
| 帧CPU wall均值 / 最大 |1.812 / 5.2ms|1.165 / 6.2ms|
| submit wall均值 / 最大 |0.0339 / 0.5ms|0.0468 / 2.0ms|
| 浏览器合计CPU（32线程归一化） |4.93%|4.38%|
| 整卡GPU均值 / 最大 |43.7 / 45%|53.32 / 69%|
| 整卡显存峰值 |6218MiB|7315MiB|

初始化98.038秒；移动后实际恢复，两个Worker关闭、texture/buffer/registry/request归零、无非预期WebGPU/帧错误。性能原结果保留全部请求失败等记录。原600秒配对预算不变，本轮180秒不拼入旧对照样本。

## 同次证据：两段CPU开销

浏览器trace声明 `clock-domain=WIN_QPC`，采集器QPC频率10,000,000Hz。以真实submit间隔和Scene性能标记映射到同一个QPC时间轴，按原始CSwitch区间裁剪，不把采样次数当耗时。

Scene PID6108/TID61776；GPU进程PID62048，热点服务线程TID61028。Chrome156.0.8078.80；本机模块CodeView与已有匹配PDB核对记录在module-debug-identity.txt，沿用已下载符号，无下载新包。原有PDB Info age2与模块/DBI age1的公开包差异仍保留，不隐去。

| 同次真实间隔 | Scene CPU运行 | GPU热点线程CPU运行 | Scene GC/清扫重叠 | 原生栈 |
|---|---:|---:|---:|---|
|72.3ms|71.918ms|4.241ms|67.597ms|Scene清扫、包装对象析构、wire客户端Unregister|
|随后73.0ms|6.207ms|72.669ms|0|GPU热点线程74个CPU样本中59个含Server::DoUnregisterObject|
|31.9ms|31.474ms|3.119ms|28.569ms|再次出现Scene清扫|
|随后32.9ms|3.091ms|32.779ms|0|GPU热点线程32个CPU样本中23个含DoUnregisterObject|

另25.0ms、26.2ms间隔的GPU热点线程分别实际运行24.716ms、25.993ms，分别有20、21个注销路径样本。这些区间不是GPU线程40ms墙钟但几乎没有CPU的等待形态。

72.3ms段中，Scene原生栈出现 `cppgc::...SweepFinalizer::FinalizePage`、`MutatorThreadSweeper::FinalizeAndSweepWithDeadline`、`dawn::wire::client::ObjectBase::Unregister` / `Client::Unregister`，以及Blink GPU对象、DOMArrayBuffer析构。随后73ms段中出现 `Server::DoUnregisterObject → ApiObjectBase::DeleteThis/Destroy → RenderPassEncoder::DestroyImpl/RenderEncoderBase::DestroyImpl`、CommandBuffer、ComputePassEncoder、Texture、BindGroup、RenderBundle等相关释放路径。

这明确定位了两种CPU工作及其同次先后顺序：客户端集中清扫／注销，随后GPU服务线程集中注销／析构。不能再把本次73ms归结为“GPU线程没获调度”或“纯GPU等待”。Scene在第二段主要处于Wait/UserRequest，并非Scene帧函数连续执行73ms。

## 证据边界与未做的推断

- WPR解码eventsLost=0；211222个相关CPU样本、2647788条相关切换。原生栈记录解码亦零丢失。六个长间隔选出306个样本，其中279个带Chrome模块帧；缺失／非Chrome帧保留，不按0开销处理。
- 采样命中数不是对象数，也不是独占CPU时间。完整内联栈会包含多个函数，不能相加。
- 客户端若干模板析构栈同时显示GPUTextureView、DawnObject<Sampler>、ObjectBase<Device>等名称，可能受共享实现/相同代码折叠和符号命名影响。**不能据此宣称29个TextureView被回收、释放了Device，或判定某类对象数量最多。** 具体类型仍需wire ObjectType/对象身份或可区分的完整析构代码支持。
- 本次没有UnregisterObjectCmd对象ID，也没有同次完整SwapBuffersAck/GPU-busy/BeginFrame事件；不能声称客户端每个释放对象已逐一连到服务端，或完整证明了本次呈现背压链。前轮其他事件的呈现证据不能移植成本次证明。
- 旧66.8ms事件与本次72.3/73ms不是同一事件；不能把机制扩成所有长尾的统一根因。
- 本轮没有发现新的可安全消除的应用侧重复创建错误。一次性pass encoder/command buffer不能复用。当前4个真实render pass已有不同输入/输出依赖；若未来考虑融合，需要先证明依赖和数值语义等价，不以捕获到析构热点为由直接合并。

因此本轮不加入猜测性产品对象池或资源延寿补丁，也没有额外基线/候选性能轮次。后续具体缺口是对象类型/身份与服务端成本账本，以及能保持语义的API调用/物理pass减少机会；现有按需原色准备仍保留。

## 证据文件与工具回滚

主目录 `artifacts/migration/performance/nativeSweep/deferredRawCapture/`：

- `browser/2026-11-08T09-06-16-445Z/`：真实trace、逐帧数据、原构建输入快照、结果、GC和间隔分析。
- `native.etl`、collector-ready/result：同次CPU/调度原始数据及有界起止。
- `direct-pcs.jsonl`、`direct-scheduling.jsonl`、`direct-stack-records.jsonl`：流式解码结果。
- `moduleIdentity.json`、`module-debug-identity.txt`、`focus-symbols.jsonl`：模块范围与527个目标地址的符号结果。符号解析需在匹配PDB所在completion目录运行，早先两个解析路径失败试探也保留。
- `focus-samples.json`、`focus-summary.json`、`focus-scheduling.json`：六个长间隔的精确QPC、含栈样本和实际CPU区间；对应三个Python分析脚本可复核，无浏览器访问。

本次native运行的movingEndBudget快照是在ETL合并后取得，不能作为移动结束瞬间的资源账本；本报告只使用窗口结束前已冻结的moving-samples和CPU/GPU采样。交付工具已将该资源快照移到导出之前，语法检查通过，没有为此追加采集；执行时的原脚本SHA和完整副本仍在该run/sourceStore。

所有诊断预算终止。工具修改可用colorGateSweepFollowup/before及changes.patch逐项回滚；产品无需回滚，608项身份未变。仍需后续解决长停顿，不能把功能门禁通过当成性能门禁通过。
