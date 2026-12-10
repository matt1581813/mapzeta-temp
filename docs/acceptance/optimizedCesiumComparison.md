# 已优化 Cesium Worker 与 MapZeta 的迁移对照

2026-11-01。按用户补充要求，比较对象包含旧工程已优化并固化的 WebGPU Scene Worker。不能只与官方原生 WebGL Cesium 比较，也不能把未经采用的工作区候选当作迁移基线。

## 来源已经核实

- 旧正式版本：2026-10-27 TAA 部署 manifest，1864个构建输入。
- 当前磁盘上的6个配套正式产物全部与该 manifest 的 SHA256 相同，已只读复制到 artifacts/migration/optimizedCesiumComparison/reference/runtime；旧工程未修改或重新构建。
- 旧正式报告、UniformSnapshot固化、两次十分钟结果、UE/TAA分析与用户接受记录、后端复用和分配修正，共13份文件按原字节与SHA留存。
- 已通过聊天读取工具回查本聊天，历史技术结论继续以正式部署清单和具体运行原件核实。

## 已找到的旧成绩，不删除不利样本

| 版本/场景 | 窗口 | FPS | p95/p99 ms | 最大 ms | ≥25/50 ms | 整卡GPU均值 |
| --- | --- | ---: | --- | ---: | --- | ---: |
| 旧正式Worker，20层本地影像/standard/HDR关闭，正常复测 | 600s | 239.53 | 4.7/5.1 | 32.6 | 2/0 | 41.80% |
| 同旧正式代码、同轨迹，前一不利长测 | 600s | 221.85 | 5.2/9.1 | 225.1 | 597/212 | 48.23%，峰值100% |
| 旧UE HDR＋TAA，用户接受的移动短测 | 10s | 约230.2 | 见原analysis | 34.9 | 见原analysis | 约53% |
| MapZeta，20层实时Esri/大气关闭/HDR关闭/AA Off | 600s | 238.87 | 4.7/5.1 | 45.8 | 11/0 | 38.24% |
| MapZeta，20层实时Esri/standard/UE HDR/TAA | 600s | 232.26 | 见原summary | 86.4 | 30/11 | 71.56% |

旧239.53FPS那轮没有GC trace；不能用它宣称旧GC频率低于当前。旧UE短测与当前600秒也不能互换验收范围。

## 配置差异是必须补齐的对照条件

旧普通长测使用Geographic、本地NaturalEarthII、maximumLevel=2、所有层相同URL，且开启standard大气/受光/太阳/Bloom相关路径；当前新20层普通控制使用WebMercator、实时Esri、maximumLevel=18、按层添加不同查询参数，关闭大气与受光。旧UE接受短测还使用不同曝光和运动采样窗口。

这些差异影响请求共享、解码和GPU资源数、重投影、细节层级、pass数以及持续加载量。不能仅按“20层、1440p”计算新旧性能增减，也不能把旧本地3秒加载与新实时网络68秒解释为移植退化。

## 优化机制的当前对应关系

| 旧已采用机制 | MapZeta实际位置/证据 | 当前判断 |
| --- | --- | --- |
| 三档任务队列、持续真实新帧、配置变更边界 | src/shared/scheduling/FrameTaskQueue.ts；src/render/runtime/FrameTasksRuntime.ts；原Clock/任务门禁 | 功能机制有当前验收；全负载收益单独比较 |
| uniform页面、稳定Schema/打包、编码快照与提交/取消 | src/render/gpu/UniformPageSet.ts；uniforms/UniformPacker.ts；pipeline/FrameTransaction.ts | 自有实现承担原约束；不是保留旧类名即算迁移 |
| 纹理数组、mipmap视图/绑定复用、有界资源退休 | src/render/globe/imagery/ImageryTextureArrayPool.ts；gpu/textures/TextureMipmapGenerator.ts；gpu/shaders/BindGroupCache.ts | 原CPU/真实GPU门禁已适配；创建量按同负载再比 |
| 大气视角/稳定参数与临时容器减少 | environment/atmosphere/AtmosphereViewState.ts、AtmosphereViewRenderer.ts | 当前数值、稳定提交及生命周期有独立证据；旧未固化workspace候选不混入基线 |
| 两套内部统计记录、GPU一次性命令语义 | 当前正式产品不启用旧统计对象图；诊断数字数组留在测试Worker | 不把删除统计API当性能等价证明；编码器仍必须一次性创建 |
| 原地形矩阵读回装箱修正 | 新独立矩阵/数值容器与已验收uniformAllocation切片 | 当前两处分配修正有证据，但不得把不同场景采样字节直接相除 |
| RenderBundle复用 | 当前WebGPUBackend._encodeSurfacePass仍直接编码drawIndexed；原生Bundle仅在功能测试使用 | **确有机制差异，旧Backend契约18等及对应性能未闭合** |
| 标准GPUTexture呈现附件简写 | 旧正式selectWebGPUPresentationAttachment在初始化选择；MapZeta当前仍逐呈现帧createView | **功能静止121帧：旧显式view=0，MapZeta=121。确有对象创建差异，尚未作单因素性能验证** |
| 外部图片拷贝预热、可选GPU timestamp等 | Backend旧契约57–63/67以后仍待审计 | **未补齐，不以其他绿色门禁替代** |

## 下一步的匹配验证

先复用旧正式6产物及原观察器，在新工程的隔离测试目录提供原字节；不替换旧工程或MapZeta正式Worker。第一组统一成旧20层NaturalEarthII/Geographic2/共享URL/standard/兼容显示/AA Off，核实相机、曝光、时钟、原色来源和实际图层参与。先做真实小功能验收，再冻结旧/新两组性能输入，按同种子、同主屏、同窗口测量。

后续100层只能沿用原10服务×10副本、alpha/LOD8等全部定义，不能拿20层本地结果代替。当前原生100层第120秒后出现约1Hz异常且恢复失败，已排除正常性能比较；GC-only trace没有native rAF、外层CesiumWidget或可见性转换历史，不能推断具体节流或帧外函数。该失败不自动重跑。

本页已完成来源核验、差异盘点、下述功能门禁及首对匹配性能；**固定两轮已结束，不自动追加或重跑**。剩余36项Backend契约、14模块总审计与整体迁移继续。

## 共同场景功能验收（2026-11-01）

`artifacts/migration/optimizedCesiumComparison/functional/2026-11-01T02-44-35-071Z` 两边均通过。192×192、20层、同一42张原JPEG/共享URL/Geographic2、standard大气/受光/太阳Bloom、HDR Off/AA Off和冻结时间：旧版两块实际绘制瓦片各发布20层；MapZeta两块地表/20个可见图层就绪。两边均通过真实透明度0→0.5及相机移动→返回后的各自初始PNG一致、持续新submit、原18秒轨迹前缀和销毁检查。旧版资源登记0、Backend关闭、ShaderSystem已销毁；MapZeta GPU/请求登记全0，无记录溢出或未预期错误。489产品/core输入在前后核验一致。

旧正式版本实际启动5个Worker（Scene、Resource、网格计算、数组transfer测试、增量地形拾取），全部关闭；MapZeta实际启动并关闭2个Worker。旧CPU辅助Worker来自原Build的31份JS及静态依赖，1,225,477字节，独立归档到 `reference/taskWorkerManifest.json`，修改时间为2026-10-15。旧历史run记录了网格/transfer URL，但原六输出部署manifest未覆盖这些辅助文件；不把其当前SHA说成独立证明历史运行字节完全相同。未重编或改写旧正式文件。

### 保留的夹具失败

- `02-29-32-895Z`：测试误写主线程Globe代理不支持的baseColor，改为真实Scene Worker配置。
- `02-32-04-156Z` 和 `02-40-02-339Z`：隔离服务漏带原TaskProcessor计算文件，真实请求失败，根瓦片一直LOADING；后者完整记录了正常相机/画布及14,365次新submit。不是Worker渲染架构失效。
- `02-43-44-526Z`：补入网格/transfer后实际两瓦片×20层已就绪，但遗漏增量地形拾取Worker；继续保留失败，补齐原Build文件。没有删除发布/错误/资源断言制造通过。

跨引擎初始截图另存 `pixelComparison.json`：平均RGB通道差1.6436、最大156，654/36864像素的最大通道差>10。相机数值/尺寸、图层输入、时钟与效果配置已对齐，但各自合法深度/网格/原生采样路径仍不同。此功能结果证明各自行为与恢复，不宣称跨引擎逐像素等价，也不将小画布FPS作为主屏性能。

### 有限性能预算

功能通过后冻结 `performanceInputManifest.json` 的392个测试/归档输入；产品仍另按489输入核验。只做旧正式Worker、MapZeta各一次60秒完全就绪静止＋600秒同种子移动，当前主屏实际物理分辨率、DPR1、两边均headless真实WebGPU/compositor；不等同于实际屏幕扫描输出。入口GPU<60%，失败不自动重试；每轮源与完整样本保留。`performanceProgress.json` 记录运行状态。原官方原生三轮预算仍终止，不重启Native100。

旧/新观察器布局与调用层数不同，数字缓冲占用单列。堆观测包含Scene/Resource/main三端，旧额外CPU辅助Worker堆未单独查询；浏览器进程CPU与整卡GPU/显存包含它们。单次配对不能证明所有长尾已修复或RenderBundle是唯一差异原因。100层旧优化版本的匹配对照、剩余36项Backend契约与14模块总审计继续待完成。

## 有限性能结果

完整数据、每分钟及动静转换见 [结算报告](../../artifacts/migration/optimizedCesiumComparison/performanceReport.md)、`performanceSummary.json`、`finalIntegrity.json`。两边实际均为2560×1440/240Hz，完整60段轨迹数值相同。所有489产品/core及392冻结测试输入在结算后SHA不变，正式Worker未替换。

| 版本/窗口 | FPS | p95/p99 ms | 最大 ms | ≥25/50 | 帧CPU均值 ms | GPU均值/峰值 % |
| --- | ---: | --- | ---: | --- | ---: | --- |
| 旧正式/静止60s | 239.31 | 4.6/4.9 | 32.3 | 1/0 | 1.00 | 36.83/80 |
| MapZeta/静止60s | 239.65 | 4.5/4.7 | 13.4 | 0/0 | 0.69 | 41.02/77 |
| 旧正式/移动600s | 238.69 | 4.7/5.2 | 47.0 | 1/0 | 1.31 | 41.81/86 |
| MapZeta/移动600s | 239.42 | 4.6/4.9 | 47.7 | 1/0 | 0.84 | 39.07/81 |

初始化旧3.66s、新3.36s；仅为本地2级输入。两边移动后恢复、错误检查、资源释放和完整trace均通过。移动GC为旧335/新333次，基本相当；静止旧26/新58次，不能宣称频率降低。移动最大长间隔两边同线程GC/清扫重叠均0，GC-only不足以确定原生原因。GPU峰值均超过60%，不能写全程低于60%。

新移动writeBuffer均值45.16/帧，旧7.92/帧；起始选中瓦片均55，终点均73、位置相同。这是需要继续检查的上传调用差异，仍须按实际逐帧draw/页布局分析，不能直接认定为统一回退根因。旧RenderBundle与附件简写缺项不因平均帧CPU较低而取消。功能/性能原始失败、像素差异、观察开销与辅助Worker历史SHA限制继续保留。整体迁移及100层旧优化对照未完成。
