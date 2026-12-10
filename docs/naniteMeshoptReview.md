# 旧 NPVG 的 meshopt 实现复查

2026-11-12。用户指出旧 Web 项目已经对虚拟几何使用 meshopt。回查实际源代码、九段构建配置和已生成的 03 段记录，确认该说法成立。**先前将 meshopt 主要限定给普通玻璃，以及笼统否定完整 Nanite 块可进行 meshopt 字节级编码的说法过窄，现已修正。**

## 已有两种编码方式

旧项目根：`C:/gitcode/web/cesium_webgpu/cesium-1.142`，本轮只读，没有修改或运行其构建脚本。

1. **按语义流压缩。** `Tools/npvg/analyze-npvg-leaf-shared-pages.mjs` 的实际代码在约 2242 行对共享顶点使用 `MeshoptEncoder.encodeVertexBuffer(vertexBytes, vertexKeys.length, 8)`，随后对索引使用 `encodeIndexBuffer(indexBytes, indices.length, 2)`；顶点记录为量化位置＋oct 法线。编码后直接用 MeshoptDecoder 回解并逐字节核对。该分支还包含映射流、局部索引及 descriptorless 变体，不能把所有 codec 视为同一布局。
2. **完整块字节级压缩。** 同文件约 2443 行使用 `encodeVertexBuffer(canonicalPage.bytes, canonicalPage.bytes.byteLength/4, 4)`，回解后验证完整字节一致；此分支命名 `meshopt-gpu-page`。`analyze-npvg-v2-semantic-meshopt.mjs` 也有将对齐完整旧根数据按 stride=4 编码的对照。因此 meshopt 的顶点编码 API 可把满足记录长度约束的数据当作字节记录处理，不能笼统说它不接受完整块。

两者均可再按独立块使用 Zstandard。`analyze-npvg-leaf-shared-pages.mjs` 约 2474 行将 meshopt payload 送入 `_compressZstandard`，约 2486 行选择 `meshopt-gpu-semantic`；后面还回解 Zstandard 并逐字节验证中间 payload。

## 编码器与实际解码链都存在

- `packages/engine/Source/Scene/Model/Extensions/Npvg/NpvgSemanticPageCodec.js`：按 position、normal、可选 tangent/color/UV 和索引识别语义流，实际调用 MeshoptDecoder 解码。支持可选属性不代表本次九段源 GLB 必然有这些属性。
- `NpvgMeshoptGpuDecoder.js`：真实 WGSL 及 WebGPU 多阶段解码实现，顶点记录支持当前实现的 stride 范围，并有 triangle 模式。
- `NpvgV3PageProvider.js`：按 codec 分派、延后 GPU 解码及 CPU fallback 的载入入口。
- `packages/engine/Source/Workers/decodeNpvgSemanticPage.js`：持久 Worker 内 Zstandard 解压后执行语义 Meshopt CPU 解码，transferable 返回数据与各阶段耗时。

本轮只读代码，未重新运行旧 GPU decoder 或浏览器验收，不能将代码存在说成对 UE5.9 原生块的兼容性已经验证。

## 九段构建确实使用过

`test/npvg-nine-unified-glass-20260919/build.config.json` 及 `Tools/npvg/buildNpvgAsset.mjs` 的 `_createPageConfig` 将 root/detail 都配置为 `forceGpuMeshoptSemanticPages=true`，按独立块 Zstandard level 10 编码，目标解码块约 128 KiB。

03 段目录 `test/npvg-nine-unified-glass-20260919/npvg/models/china-zun-03/china-zun-03-2026-09-19T10-58-28-578Z/` 保存了实际 `detailPages.config.json`、`detailPages.report.json` 和 `container.report.json`：

- detail 配置明确 `forceGpuMeshoptSemanticPages=true`、positionBits=16、non-root-all。
- 报告记录 `attributeEncoding=8-byte q-position plus exact oct8 normal record`、`topologyEncoding=Meshopt triangle index buffer preserving physical-cluster order`、`outerCodec=independent Zstandard level 10 per page`。
- materialized container 文件存在，`fileByteLength=245194816`。其中还包含移除 descriptor 的后处理，不能只用早期 detail archive 文件大小代表最终 container。

这是旧 NPVG 的历史构建事实。它的网格组织、构建器版本、量化网格和 LOD 契约均与本次 UE5.9 原生编码计数不同，**不能直接拿历史 container 与当前约 2.541 GB 相除来宣称 meshopt 的压缩收益**。

## 对当前工作的修正

用户随后明确虚拟几何与玻璃都需要 meshopt；两类的共同存储层、量化约束、保序玻璃和执行端分工现见[综合方案](geometryMeshoptPlan.md)，尚未实施新的 Web 编码／解码管线。

- 虚拟几何的簇／LOD 组织与网络 codec 分层，meshopt 完全可以成为 Web Nanite 风格格式的一部分。继续借鉴旧实现的共享顶点、量化记录、局部索引、独立块压缩和 GPU 解码。
- 旧 NPQ2/NPVG 语义解码器不是 UE5.9 原生 Nanite bitstream 解析器。直接沿用前，必须核对数据布局、依赖、精度、索引顺序和输出字节。
- 对当前原生块可以先比较原样、Zstandard、按对齐记录 meshopt、meshopt＋Zstandard；保留原长度以处理对齐填充，实际做逐字节回解，再比较体积、解码成本及暂存内存。
- 语义流方案应在真实导出时保留正确的簇和 LOD 关系，不能沿用已知有问题的旧层级而仅凭压缩率宣布格式通过。
- 去默认 UV 仍是已经授权的独立因素；不能在同一个候选同时去 UV、换编码和调整量化后，把所有收益归给去 UV。用户本轮追加的旧实现核查已完成，UV 候选与当前 UE5.9 meshopt 对照均尚未启动。

没有修改旧项目、正式 Worker、引擎或模型资产，没有新增性能轮次、提交或推送。本轮只增加／修正当前 MapZeta 文档。
