# Nanite 剩余优化与 UE 性能对照

后续：用户授权用适量CPU减少下载，新[紧凑metadata候选](naniteCompactMetadata.md)已完成配对验收；完整GPU包328.42→281.03MiB。下文保留旧版本及其全部不利结果，便于回滚和比较。

2026-11-17。当前状态：**本轮模型集合优化、完整03段功能及短性能验收完成**。正式dist/Worker未替换。CPU LOD默认路径保留，GPU集合通过`NativeModelCollection.create(..., storage, {gpuLod:true})`选择。最终结论与当前34文件身份核对在任务目录`delivery.json`。

本轮范围为完整中国尊03段：173个虚拟几何组件、24个普通玻璃组件、2,944个原生LOD页。九段完整场景240FPS、普通Viewer/HDR/TAA整合和packed resident绘制均不能由本轮结果代替；TAA扩展仍按用户要求后置。

## 已实现

| 工作 | 具体实现与边界 |
| --- | --- |
| 减少逐draw重复准备 | Backend相邻相同bindings只调用一次uniform writer；明确维护命令revision的固定范围复用bundle，未提供版本的可变消费者仍完整匹配 |
| 完整模型集合GPU LOD | NativeModelCollection接入NativeGpuLodBatch；GPU模式不再执行CPU簇selector。保持Cesium双精度MVP/high-low、Reverse-Z greater-equal和原覆盖/迟滞 |
| GPU索引整理 | 按组件×实际几何BANK生成间接参数与连续索引，输出容量随实际物理索引容量，不按全部逻辑LOD索引414657540B分配 |
| 流式反馈与生命周期 | 原Scene encoder/submit中编码选择、整理、请求copy；最多一个异步map，60Hz合并需求。安装/逐出事件更新就绪、地址和BANK；复用已有取消、依赖、容量事件和资源退休 |
| GPU meshopt | 原生stride4及普通玻璃stride12/indexSequence；独立约4KiB块一次上传/submit/map，只读每块40B完整性状态，几何直接供GPU安装/绘制，不全量读回上传 |
| 驻留工作表 | 仅安装/逐出改变工作表，count/copy跳过未驻留或不相关BANK区域；移动帧复用容器。tile前缀保持确定性簇顺序，逐出后清空旧计数 |
| Resource元数据预算 | 新profile独立metadata可LRU回源；跨资源共享原maximumBytes预算，不能缓存时仍允许有界job完成。旧v3地址依赖graph保持原语义 |

核心实现目录：`src/render/features/virtualGeometry/`、`src/render/gpu/codecs/`、`src/resource/loaders/nanite/`。跨Worker新契约位于`src/shared/data/MeshoptGpuData.ts`、`MeshoptGpuGeometry.ts`；Resource协议18。资源/CPU仍在Resource Worker，GPU、LOD、相机、rAF与submit仍由Scene Worker拥有。

## 新GPU资产profile

`tools/nanite/interop/createGpuMeshoptAssets.mjs`按资源和Range转换真实旧包，原包只读。配置见任务目录`gpuAssetConfig.json`，新包在`D:/aitmp/mapzeta-nanite/artifacts/migration/naniteGpuAssets03/`。

- 原始整流SHA/CRC在转换时验证，作为conversion provenance保留。旧v3运行时校验不变。
- Resource校验metadata解码内容及encoded body；GPU校验每个decoded chunk的SHA/CRC。**新profile运行时并不重新计算旧整流SHA**。
- `metadata`是CPU meshopt-stride4参数/地址表；`source`是GPU编码块的精确HTTP body。两者各有容器Range、长度和身份。
- `chunk.byteOffset`是encoded body内偏移；`storedByteOffset`是HTTP容器内偏移，两者不可混用。
- `byteLength`是有效decoded字节，`paddedByteLength`是GPU输出对齐长度；仅最后一块允许尾部padding。
- Native parameters保留64 u32/cluster和resolved vertex addresses；它们不是CPU展开的几何。
- Decoder最多2048块，编码/解码各8MiB，资源请求仍受原1MiB块、Resource并发和Manager预算限制。没有无界GPU队列。

体积代价必须保留：原几何编码203873963B，新几何body205633836B（约+0.86%）；加压缩metadata后新GPU容器合计约285.735MiB。并非更小的替代包。所有Native metadata解码252237424B，加目录45958124B超过256MiB，因此必须可逐出缓存，不能永久保留全部参数。GPU解码作为显式可选profile，不应仅凭稳态FPS默认用于所有资产。

## 功能与检查证据

任务记录：`.ai/subagents_tasks/2026-11-17/naniteCompletion/`。所有失败日志保留；不重启旧终止配置。

- 183项相关CPU测试通过：真实生产读写器/所有权/Range边界；包括encoded损坏、缓存转移、取消与重开、跨资源LRU、预算无剩余时回源、GPU map拒绝、部分分配失败、关闭中job收口和反馈单map上限。
- main/render/resource/tests四个strict项目通过；WGSL保留字检查通过。词法检查不代替原生GPU编译。
- 新增及修改TS文件按项目格式与lint检查；普通三入口隔离构建、声明生成通过，输出在`.tmp/.build/naniteCompletion/ordinary`，正式dist未替换。
- `gpuChainValidated`：真实NV/Lovelace、2560×1440，完整03旧CPU与新GPU profile正侧PNG逐像素一致，均957140三角形；8组件无预加载流送，两次实际逐出各4页并恢复14128三角形。每case最终buffers/textures/registry/requests/Resource metadata为0，WebGPU错误0。
- `parallelNormal`：小块并行版正侧PNG与冻结CPU相同、实际逐出4+4页、零最终资源。
- `residentNormal`：驻留工作表版同样通过上述功能项；性能受外部GPU满载干扰，不能验收性能。
- `residentLruNormal`、`residentLruUnlocked`：用户关闭外部负载后，最后相同源码的两组通过；正侧PNG仍逐像素相同，正常组8组件实际逐出4+4页并恢复，全部最终资源及Resource缓存归零、错误0。
- 注入的map/submit故障是明确API边界测试，不等同于实际驱动device-lost验证。

## 已完成的短测

主屏原生2560×1440；模型Unlit，玻璃保留，HDR/AA Off；每窗预热5秒/测12秒。正常浏览器与UE离屏吞吐分列，未限帧浏览器仍使用真实OffscreenCanvas、Worker rAF、queue.submit及compositor，但不是显示器超过240Hz。

| 已保存版本与测量方式 | 静止FPS | 移动FPS | 移动CPU帧wall均值 |
| --- | ---: | ---: | ---: |
| 本轮CPU LOD对照，正常呈现 | 239.33 | 238.83 | 1.538ms |
| GPU LOD，原串行整理，正常呈现 | 239.42 | 239.58 | 0.379ms |
| GPU LOD，原串行整理，解除同步诊断 | 742.73 | 347.97 | 0.386ms |
| GPU LOD，小块并行整理，正常呈现 | 240.00 | 240.00 | 见原始rows |
| 最终驻留工作表＋LRU，正常呈现 | 239.58 | 239.75 | 0.733ms |
| 最终驻留工作表＋LRU，解除同步诊断 | 565.36 | 493.30 | 0.485ms |
| UE5.9同输入相机，离屏Development/CSV | 354.35 | 347.71 | RenderThread2.808ms；不是Web CPUwall同一计量 |

CPU对照与GPU集合使用同一当前Backend，**不是本轮全部修改前的完整源码基线**。1.538→0.379ms约降低75.3%，只说明本组GPU集合CPU wall差异；不能称所有优化的独立收益或跨引擎CPU速度比。

原串行GPU整理移动均值2.125824ms，选择0.498688ms、surface0.206848ms；小块并行后整理1.880064ms。最终未限帧组整理1.179648ms，约减少44.5%；选择0.402432ms、surface0.206848ms。GPU时间来自FPS窗外64个继续移动的同encoder帧，量化约65.536us，不是FPS窗内精确平均。surface端点静止探测不能当移动全GPU时间。

最终正常移动p95/p99为4.235/4.485ms，最大9.955ms；静止p95/p99为4.245/5.070ms、最大11.645ms。两窗≥25/50ms均0。正常移动整卡GPU采样51/51/53%，显存1660–1661MiB（整卡）。未限帧移动p95/p99为2.825/3.425ms、最大8.020ms，≥25/50ms均0；整卡GPU采样81/100%，这是追求吞吐的诊断，不能转称正常240FPS时也满载。

不利结果同样保留：最终CPU wall高于首个GPU组的0.379ms；最终静止解除同步565.36FPS低于原串行版742.73FPS，尚未唯一归因。最终正常组启动10.072秒、未限帧组11.734秒，均慢于CPU对照5.801秒；这些是整条初始化链路差异，不是GPU meshopt单因素因果证明。新profile加载体积和启动代价未通过收益证明，因此保持显式可选，不自动替换旧v3。以上比较只有单次短组，不宣称稳定提升幅度或把静止退步归因GC。

长尾保留：CPU正常移动最大41.875ms、≥25ms一次；原GPU正常移动最大20.845ms、≥25ms零次；UE移动最大29.5836ms、≥25ms一次。都是12秒短窗，不能外推十分钟发生率或无trace归因GC。

### UE条件与错误

UE复制已有模型地图为`/Game/Bench/MapZetaComparison03_20261117`，原地图和资产未覆盖。`prepareUeAlignedCamera.py`记录实际camera location、forward/right/up、FOV、aspect、focus与60秒轨迹；Web记录转换回模型坐标的实际direction/up。坐标方向差约1.5e-12，UE aspect为float32；截图均2560×1440。没有假称两个渲染器的所有LOD决策、遮挡、玻璃排序与GPU管线相同。

UE原始数据：`D:/aitmp/mapzeta-nanite/artifacts/migration/naniteCompletionUeAligned/`。GPU均值静止1.190ms、移动1.238ms；整卡GPU移动均值47.8%（范围见原始样本），显存约2524MiB是整卡，不是模型专属分配。UE日志有一条启动期`LogAutomationTest`的FText序列化自检错误，必须保留；不是“UE全程零错误通过”。捕获窗、截图和退出成功，未见device-lost或材质回退，但不能据此忽略该严格错误门禁。

## 保留的外部干扰与最终收口

`residentNormal`启动GPU0%，测试中途整卡升到100%，退出后仍100%；Windows GPU引擎计数器定位另一个Edge PID46836的3D引擎接近100%。其56.7/9.92FPS、34/66ms GPU数据完整保留为受干扰样本，不归因候选。`residentUnlocked`在创建claim前被入口负载门禁拦截，没有启动浏览器。

用户关闭外部负载后，入口整卡GPU回落至21%，运行新冻结的`residentLruNormalConfig.json`与`residentLruUnlockedConfig.json`完成最终对照；每个独立输出/claim一次。原启动门禁失败日志保留，最终运行使用`*IdleRun.log`，没有覆盖失败记录。本轮已收口，不自动追加样本或重新跑UE。未验收九段完整场景240FPS、普通Viewer/HDR/TAA及packed resident绘制，不替换正式Worker。

回滚：GPU集合使用`gpuLod:false`；资产省略`gpuPages`和玻璃`gpu`恢复旧v3解码。索引整理原实现的两文件快照在任务目录`compactionBaseline/`，首次9文件快照在`baseline/`。这些不是完整工作区备份；恢复前逐文件核对SHA，不能覆盖其他会话改动。工作区没有Git根，本轮未初始化/提交/推送。
