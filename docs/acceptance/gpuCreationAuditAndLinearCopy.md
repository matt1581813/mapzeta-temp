# GPU创建链路审查与线性底图复制合并

2026-11-08。用户批准先审查，再针对证实的冗余做最小修改。此次没有长测、ETW或新增性能轮次；此前预算保持终止。

结论：发现并移除了**加载期的一次独立线性mip0复制提交**。普通带mipmap的线性影像，每个实际消费的源图少1个CommandEncoder、1个CommandBuffer、1次queue.submit；纹理数、视图数、RenderPassEncoder数、滤波算法和像素语义不变。稳定帧不受此补丁影响，尚未测量长尾收益。

## 稳定帧盘点

以下针对此前实际测量的地球视角：UE HDR+TAA，太阳/月亮未进入可见画面。依据当前源码与此前721帧对象普查，不把所有可选功能的语义pass数当成每帧物理pass数。

| 工作 | 入口/所有者 | 创建频率与依赖 | 审查结论 |
|---|---|---|---|
| Scene CommandEncoder/CommandBuffer | `WebGPUBackend.beginFrame/endFrame` | 每真实帧各1个，所有正常场景pass共用一次submit | 一次性WebGPU对象；不能池化重交 |
| 地表render pass | `WebGPUBackend._encodeSurface` | 每帧1次；地形/模型/影像共用附件。TAA同时写motion rg16float、surface rg32float及真正深度 | 已合在同一个地表pass，无空重复pass证据 |
| 大气视角compute | `AtmosphereViewRenderer.encode` | Sky/AP/horizon在同一个compute pass调度；TAA抖动/视角变化时需更新，实际普查每帧1次；无变化且已命中则0次 | 已共用pass；不可把有抖动时的重算当成静态冗余，旧phase cache否决结论保留 |
| Common HDR | `HdrScenePasses._encodeCommon` / `AtmosphereComposite` | 1个render pass，读取地表及环境，输出rgba32float公共辐射颜色 | 是后续TAA输入，不是空load/store |
| TAA resolve | `HdrScenePasses._encodeTemporal` / `TemporalResolvePass` | 1个render pass，读当前颜色/运动/表面及历史，写rgba32float颜色历史和r32float深度历史 | 必须先取得Common HDR结果；直接并pass会读写冲突，融合需另设计shader/MRT |
| UE输出 | `HdrScenePasses._encodeDisplay` / `UnrealSdrOutputPass` | 1个render pass，读TAA结果、LUT、蓝噪声，统一曝光/映射/编码 | 已融合输出，不存在可再删除的独立tone/SDR pass |
| UE LUT | `UnrealSdrLutPass` | 仅真正配置变化生成 | 不逐帧重建 |
| RenderBundle | `IndexedRenderBundleCache` | 按真实geometry/pipeline/binding/offset身份失效重录；稳定帧复用，资源退休主动移除 | 不是每帧无条件生成；不能把bundle与一次性command buffer混同 |
| 可见日月、传输、太阳辉光 | `CelestialTargets` / `AtmosphereCelestialTransmissionPass` / bloom | 可见或状态变化时有额外真实pass；空天体清除只在内容转为空时执行 | 本次没有发现稳定帧重复清空的证据 |

已测典型稳定帧是4个render pass＋1个compute pass＋1个encoder＋1个command buffer，正常稳定资源创建为0。这里没有据析构热点强行减少语义工作。

## 加载期与视图盘点

| 工作 | 当前链路 | 判断 |
|---|---|---|
| 下载/解码→原始mip0 | `ImageryTextureLoader._base` → `copyExternalImageToTexture` | 实际上传，不创建独立copy command encoder |
| 原色链 | `_load/prepareRaw` | 已按需生成；持久缓存租约保留原准备/确认边界 |
| 线性mip0 | `_prepareLinearBase` → 原独立copy/finish/submit | **本轮发现的冗余提交边界**：后续消费者只在mipmap/重投影准备完成后发布，没有中间可见消费者 |
| 原生投影mips | `_process` → `TextureMipmapGenerator.encode` | 相邻mip需先写后读；每级一个render pass。直接塞进同一个render pass会产生附件/采样冲突；不重做已拒绝的滤波实验 |
| 重投影＋mips | `_process` → `ImageryReprojection.encode` | 已在同一encoder中先重投影mip0，再生成输出mips；没有每mip单独submit |
| 数组驻留 | `ImageryTextureArrayPool._flush` | 同批多个source/mip复制共用encoder；在源链完整后复制，不提前采样空mips |
| 瓦片合成＋mips | `ImagerySurfaceDraw._runCompositeFlush/_encodeComposite` | 已把当批瓦片合到一个encoder；每个目标先合成再生成自己的mips，目标按现有32MiB idle池复用 |

视图并非全都等价：`WebGPUBackend.getTextureMipView(texture,level)` 已按实际父纹理＋mip缓存；重投影mip0使用这个缓存。全mip采样view与单mip附件view不同，不能相互替换。数组bank view按实际格式/维度缓存，raw/sRGB解释不能混用。SceneColorTarget、TemporalHistory、GBuffer、环境LUT等在创建/尺寸变化时准备view与binding，稳定帧复用。现代呈现路径直接使用本帧canvas texture附件；旧浏览器fallback若需view，其父呈现纹理逐帧变化，不可跨帧复用旧view。

## 最小补丁

产品只改 `src/render/features/imagery/ImageryTextureLoader.ts`：

- `_prepareLinearBase` 只分配共享sRGB纹理；不再单独编码/提交mip0 copy。
- 首个线性native/geographic消费者在自己的encoder开头复制mip0，然后按原顺序编码mips／重投影；正常原色链不进入这个复制分支。
- `image.linearCopied` 只在实际 `submitTextureWork` 成功返回后设置。准备回调在同一个Scene线程同步执行copy/encode/submit/commit，多个投影共享一次复制，无新增队列、锁或GPU等待。
- 1×1原生线性图没有mipmap pass，但仍需一次copy提交；此情形不宣称节省一个encoder。两个带mips的投影共享源图时，旧3个encoder/submit变为2个；单一带mips的线性投影从2个变为1个。
- 原有image.jobs、源图租约、取消、源图失效、ready发布与持久缓存fresh-current/accept边界保持。首个提交失败不会让另一个消费者跳过未提交的copy。

这是局部依赖合并，不是此前已否决的“跨图片共享辅助批次＋纹理回收池”。没有改GPU容量、限帧、画质、shader、数组bank数或销毁时机。

## 验证结果

证据目录：`artifacts/migration/performance/linearBaseCopyFusion/`。

- 修改前，用生产loader和native边界记录复现 **3≠2**，日志before-test.log。
- 修改后77/77相关单测与四套strict通过。测试覆盖1×1/4×4、两投影并发共享一次copy、copy在读取之前、首次submit失败后另一投影重新copy、原色延迟/重试/释放。
- 首次完整模块执行还暴露旧测试用1ms延迟假定ready已经发生；现在等待原生产ready通知，在两个material segment之间保持selection暂停，原有revision/未加载/最终收敛断言不变，并有3秒截止。原失败after-test.log保留，没有用重跑掩盖。
- 真实GPU棋盘格：两投影五阶段，与上一候选全图对照；raw/Cesium逐字节一致，UE最大1色阶，符合原蓝噪声相位；模式切换不重复下载，最终资源归零。结果functional/results.json。
- 原缓存GPU门禁经纬度和墨卡托通过：`artifacts/migration/imageryPersistentCache/gpuBrowser/2026-11-08T14-01-24-661Z/`。
- 完整UE HDR门禁通过：`artifacts/migration/ordinaryUnrealHdr/browser/2026-11-08T14-01-28-950Z/`。包含20层三投影、原相机数值、故障取消恢复、模型/地形/环境和资源归零。
- HDR/TAA原生组合门禁通过：`artifacts/migration/temporalIntegration/hdr/2026-11-08T14-04-02-627Z/`，覆盖Cesium/UE各自TAA开关、真实历史角色和数值。该门禁是独立时序组合验证，不冒称本轮做过20层移动TAA长测。
- 正式三入口重新构建，469输入隔离检查通过。对608项manifest比较，产品仅loader变化，输出仅Scene Worker及其sourcemap变化。

所有Node执行采用 `NODE_OPTIONS=--max-old-space-size=2048`。没有运行新的长测或全量Node回归；本轮不提供新FPS、GC频率或最大停顿改善结论。此次节省可由实际编码记录确定，能否降低既有72/73ms原生长尾仍待后续单组配对验证。

## 身份与回滚

before/是经SHA核对的修改前loader和测试，changes.patch记录修改，candidateManifest.json绑定当前608项源/构建。回滚只恢复本轮loader及对应测试后重新build，不覆盖此前原色延迟准备和缓存修复。初次快照曾遇到磁盘空间错误；查询可用空间恢复到约6.7GB后重试成功，无文件删除。

## 后续一组性能配对与历史核对

2026-11-08，用户随后授权的唯一一组 baseline→candidate 性能测试已完成，上文“未长测”保留为功能阶段的历史事实。完整数据及局限见[性能结果](../../artifacts/migration/performance/linearBaseCopyFusion/performancePair/results.md)。两版均20层Esri、UE HDR＋TAA、standard、2560×1440@240Hz、60秒就绪静止＋600秒相同随机轨迹；预算已终止，不追加。

移动加载窗口额外encoder／command buffer／submit各35007→25506（−27.14%），每帧总量1.25733→1.17769。这里扣除了每真实帧必需的一次提交，剩余仍包含正常数组复制和瓦片合成；不是初始化提交总数，也不全是冗余。候选移动239.24FPS、静止无≥25ms，但最大71.6ms、≥50ms三次，长尾未达标；初始化84.3秒也未达25秒。基线出现集中长尾与负载差异，不能把144→3次全部归功于补丁。无非预期GPU错误，两Worker关闭，最终资源／请求全0；608项候选SHA重新核对一致。

已读取旧聊天的“共享辅助批次＋纹理回收池”试验：额外提交约4.9万→1.5万，但组合候选未达长尾门槛而整体撤回。该试验同时改两项机制且负载不同，不能单独证明合批或回收池导致GPU上升。后续raw按需生成及缓存兼容修正已保留，本次baseline loader的SHA与其deferredManifest完全相同。本轮只是同一源图内复制／消费者合并，不重上跨图合批或回收池；不同轮次绝对总数不能拼接成连续收益。

后续定位（北京时间2026-11-09）：对原57.5ms事件，29段互不重叠的CppGC.IncrementalSweep完全落在间隔内，合计52.826ms墙钟／51.627ms线程CPU。另71.6／57.8ms的已启用类别内没有本线程GC/CppGC scope，尚无同次原生归因。新一次240秒联合诊断复现最大70.6ms，但浏览器trace与WPR导出均失败、最终ETL缺失，不能用于呈现因果闭环；预算终止、产品608项仍一致。合并磁盘／时限保护已补到测试采集器，仅语法验证通过、未追加WPR验证。完整失败和证据边界见[本轮定位记录](../../artifacts/migration/performance/nativeSweep/linearCopyTailCapture/results.md)。

再次授权后的独立定位（2026-11-09）：分段trace／较小系统profile的一次240秒真实场景完成，完整保留59段和ETL。当前新37.5／27.8ms非Scene-GC事件确认GPU服务CPU工作，分别有31/37和15/30样本经过DoUnregisterObject，第二例还混有D3D12提交；同一交换ACK内恢复ExternalBeginFrame，随后Worker rAF恢复。最大41ms事件有明确CppGC原生栈热点。旧session的Windows显示配置查询等待及已否决label试验也已核对原消息。本轮没有产品补丁，608项保持一致；不能反向追认原71.6／57.8ms或宣布长尾修复。完整结果及预算终止见[当前版本同次归因](../../artifacts/migration/performance/nativeSweep/cadenceAttribution/results.md)。
