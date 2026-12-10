# MapZeta 哈希校验审查

2026-11-26。已删除 Viewer 的 MZTT 首包整包 SHA-256 选项。以下其他检查供逐项决定。运行频率来自代码路径，性能样本来自既有缩放记录。

## 已移除的首包检查

调用 `viewer.scene.models.add({ type: 'mztt', url, mztt: { byteLength, bounds } })` 即可加载首包。旧调用应删除 `mztt.sha256`，公共入口会拒绝这个字段。Resource Worker 依据 URL、声明长度和缓存上下文读取首包，继续检查长度与二进制结构。使用同一 URL 更新同长度资产时，应使用版本化 URL 或使相应缓存失效。此次变更兼容原来的二进制文件。见 [模型协议](../src/shared/protocol/ModelProtocol.ts)、[Worker 请求协议](../src/shared/nanite/MzttTile.ts) 和 [瓦片缓存](../src/resource/loaders/nanite/mztt/TileCache.ts)。

## 建议优先审的在线内容检查

| 优先级 | 执行位置与频率 | 实际检查 | 审查建议 |
| --- | --- | --- | --- |
| 1 | Scene Worker 提交的 GPU Meshopt 解码，每批一次额外计算 pass | 每个输入块使用一个 GPU invocation 扫描解码输出，逐字节计算 CRC32，再按 64 字节计算 SHA-256。每块回读 40 字节，包含解码状态、CRC 和 SHA，结果不匹配会拒绝安装。见 [解码器](../src/render/gpu/codecs/MeshoptGpuDecoder.ts) 和 [validateDecoded](../src/render/gpu/codecs/shaders/meshoptDecode.wgsl)。 | 最值得先做单因素对照。只关闭两种摘要计算与比较，保留真正的解码失败状态和同一回读时机，比较同轨迹 GPU 时间、安装时间、画面和错误。 |
| 2 | Resource Worker 读取 GPU Meshopt 细节，发生在上传前 | 对解压后的参数和仍处于编码状态的几何体分别计算 SHA-256 和 CRC32。相邻 Range 合为一次 HTTP 请求后仍分别验证。`_readCached` 中，若读缓存回调未执行，本次仍会调用 `decode`，可能对已缓存的编码字节再次验证。见 [GPU 块读取](../src/resource/loaders/loadMeshoptGpuBlock.ts) 和 [字节校验](../src/resource/codecs/meshopt/loadMeshoptBlock.ts)。 | 分开计时参数、编码体和缓存重入路径。CPU 与 GPU 校验的是不同形态的字节。 |
| 3 | Resource Worker 准备 MZTT 粗层，在首次处理包或从持久化缓存重建时执行 | 对每个普通几何的根负载、每个玻璃几何的位置块和索引块，分别按包内字段验 SHA-256，再解码或复制。准备好的索引内存缓存命中会复用结果。见 [prepareTile/readRoot](../src/resource/loaders/nanite/mztt/prepareTile.ts)。 | 单独审查首次出画时的累计成本。删除外部整包校验后这里仍实际执行。 |
| 4 | Resource Worker 为组件打开 MZTT 细节流 | 已准备好的根页在 `openMzttDetail` 中按解码后的 `data.source` 再算 SHA-256，对照外部路由目录，防止根页与组件配错。见 [NativePageStore](../src/resource/loaders/nanite/NativePageStore.ts)。 | 与上一项分开决定。覆盖解码后的根和跨目录关联。 |
| 5 | Resource Worker 加载外部细节目录或索引 Range | 启用外部目录时，`mztt.detailCatalog.sha256` 目前必填。先验目录字节，再解析路由。细节索引按行读取 32 字节摘要并在解压前验证，通用 `loadResource` 也核对其资源描述符。已准备好的相应内存池命中直接返回，网络及 IndexedDB 取回后进入验证。见 [目录入口](../src/resource/ResourceWorkerRuntime.ts)、[目录描述符](../src/shared/nanite/NativePreparedRoots.ts) 和 [TileCache](../src/resource/loaders/nanite/mztt/TileCache.ts)。 | 分开决定运行时重算、磁盘格式和缓存身份。接口支持纹理资源，此次模型测试未验证纹理 mip 流送。 |
| 6 | 其他 Nanite 加载入口，按根批次或块 | 预制启动批次在解析前验整块 SHA-256。CPU Meshopt 几何路径验证解码结果的 SHA-256 和 CRC32。见 [预制批次](../src/resource/loaders/nanite/loadPreparedRootBatch.ts) 和 [CPU 解码](../src/resource/codecs/meshopt/loadMeshoptBlock.ts)。 | 单列旧入口，避免把它的工作计入每次 MZTT 加载。 |

已有八段首次缩放样本中，第 7 至 8 秒整卡 GPU 的四次采样为 44%、84%、84%、100%。同秒有 42 个解码批次、136 次安装、564 次物理缓冲创建，驻留池替换和新增通用 BANK 都是 0。按现行解码路径，这对应 42 个额外校验 pass。缺少逐 pass GPU 计时和仅关闭摘要的对照，现有数据无法量化其占比。[时间窗原始数据](D:/aitmp/mapzeta-nanite/mztt-buffer-peak-20261126/alignment.json)

## 校验字段、缓存身份与离线使用

| 范围 | 当前用途 | 变更影响 |
| --- | --- | --- |
| Nanite 路由、格式与共享几何 | 二进制目录和清单携带指纹。外部路由表当前每个 block 存 64 字节十六进制 SHA 文本，读取时验证字符并按需切片；MZTT 细节索引记录使用 32 字节二进制 SHA。玻璃批次会比对已有 CRC 与长度，GPU metadata 会比较块的已有指纹。见 [路由布局](../src/shared/nanite/NativeRootCatalogLayout.ts)、[路由解析](../src/resource/loaders/nanite/NativeRootCatalog.ts)、[组件](../src/render/features/virtualGeometry/NativeModelCollection.ts) 和 [GPU metadata](../src/shared/data/MeshoptGpuData.ts)。 | 有些值兼任查表和去重键。取消逐块重算可以独立评估。缩小表或去掉标识需处理导出工具、读取器、旧包和缓存版本。 |
| IndexedDB | 对应用分区和资源请求身份计算 SHA-256，用作库名与记录键。输入可能包含策略允许参与区分的请求头。[ResourceBlobCache](../src/resource/cache/ResourceBlobCache.ts) | 建议保留。改键会影响持久化命中、分区隔离以及请求头在磁盘上的表示。 |
| Shader、布局、管线及 BindGroup | 准备或编译时根据描述生成 SHA-256 缓存键。部分诊断入口检查键的 64 位十六进制文本格式。[摘要入口](../src/render/gpu/shaders/computeShaderDigest.ts)、[BindGroupCache](../src/render/gpu/shaders/BindGroupCache.ts)、[布局缓存](../src/render/gpu/shaders/PreparedLayoutCache.ts) | 这些键不扫描下载的几何内容。建议保留缓存身份语义。 |
| Uniform 布局 | 接入外部布局引用时用 `schemaHash` 验证布局兼容，draw 绑定准备时也比较已有标识。Packer 对同一布局缓存摘要 Promise。[布局引用](../src/render/gpu/uniforms/createUniformLayoutReference.ts)、[Packer](../src/render/gpu/uniforms/UniformPacker.ts)、[绑定准备](../src/render/gpu/shaders/DrawBindingCompiler.ts) | 这是实际的布局兼容性校验。删除前需考虑相同字节大小但成员布局不同的输入。 |
| 正式构建 | 构建工具记录源码、输出与天文资产摘要。复制云资产时实际对照预期长度和 SHA-256，失败会中止构建。[build.mjs](../tools/build.mjs) | 只影响构建。可分别审查来源记录与阻断构建的校验。 |
| 导出、实验、依赖与验收 | Nanite 导出工具产生块级字段，Viewer 和缓存验收工具对样本、源码或截图做比对。UE 依赖与云参考工具有 SHA-1，Chrome 调试符号工具有 MD5。npm 锁文件带依赖完整性值。[导出工具](../tools/nanite/interop)、[Viewer 验收](../tools/runMzttViewerAcceptance.mjs)、[缓存验收](../tools/runMzttCacheAcceptance.mjs)、[UE 依赖](../tools/nanite/selectUeDependencies.py)、[云参考](../tools/cloudForkReference/verifyReference.mjs)、[调试符号](../tools/performance/downloadChromeSymbols.py) | 普通 Viewer 加载不会执行这些脚本。部分导出工具写入运行时格式，修改时要匹配读取器。 |

## 审查范围与验收

扫描源码、widgets、packages、examples、tools、tests、.ai/experiments 及根目录包与配置文件。逐文件索引含关键词和行号，包含声明、注释和测试，不可用命中文件数估算执行次数。历史文档、生成目录、第三方安装目录、外部数据与二进制程序体未列入源码索引。[逐文件索引](D:/aitmp/mapzeta-nanite/mztt-hash-review-20261126/hash-sites.tsv)

四个 TypeScript 项目检查通过，三个隔离入口构建成功，24 项针对性测试通过，包括旧整包字段在主入口和 Worker 协议入口被拒绝。真实中国尊 05 段在 2560 × 1440 的 Viewer 中，通过公共 API 分别使用默认 32 MiB 和显式 64 MiB 细节池加载，两次均取得根绘制与细节簇，细节错误均为 0。两次均未传整包摘要；测试工具在浏览器启动前做的样本身份核对属于离线验收。范围为单段功能回归，九段 FPS 和摘要耗时没有重测。[原生浏览器结果](D:/aitmp/mapzeta-nanite/mztt-hash-review-20261126/2026-11-26T05-19-24-828Z/results.json)
