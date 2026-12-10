# 九段中国尊：切线、UV、meshopt 与量化审计

2026-11-12。只读核查源 GLB 和 UE 实际已构建资产，未删除属性、修改构建精度、重建 Nanite 或增加性能测试。

## 结论

| 项目 | 源 GLB | 当前 UE Nanite |
| --- | --- | --- |
| 显式切线 | 九份全部没有 TANGENT | 1819 个网格全部关闭显式切线，实际 TangentPrecision=0；全部根块 25617 个簇的切线标志均为 0 |
| UV | 九份全部没有 TEXCOORD，纹理数为 0 | 导入／构建后补出一套 UV；2217 个实际网格的传统顶点缓冲均为一套，全部 Nanite 根簇也均记录一套 |
| meshopt 编码压缩 | 没有 EXT/KHR_meshopt_compression bufferView | 本流程没有额外 meshopt 编码；Nanite 使用自己的簇／索引／属性编码 |
| 位置量化 | POSITION 为 float32，无 KHR_mesh_quantization | 1819 个实际资源 PositionPrecision=4，即 2^-4 厘米＝0.625 mm 网格步长 |
| 法线量化 | NORMAL 为 float32 | NormalPrecision 从设置 -1（auto）解析为 8；编码器使用八面体法线，每分量 8 位，后续继续位流编码 |

**因此不能把当前约 2.541 GB 解释成“还没量化、带着大量源 UV／切线”。位置和法线已经量化，主 Nanite 路径没有显式切线。** 已发现的具体冗余候选是 UE 补出的一套 UV；它当前没有贴图消费者，但删除的实际收益尚未测量。

## 实际核查范围

- 源输入来自冻结九段 manifest：逐个只读取 GLB JSON 头，不把 5.102 GB 二进制一次读入内存。每份模型 primitive 属性集合都恰好为 POSITION/NORMAL，均为 5126（float32）。没有 TEXCOORD、TANGENT、COLOR 属性，images/textures 数为 0，无 meshopt bufferView、无 KHR_mesh_quantization 声明。
- `prepareChinaZunGeometry.py` 入口只接收该 POSITION/NORMAL 静态三角结构，输出也只写这两个属性，没有默默剥离源 UV 或切线。
- UE 导入脚本 `prepareUeChinaZun.py` 为当前测试建立纯常量颜色／透明度 Unlit 材质。MASK 也使用常量 alpha，无纹理／法线贴图消费者。此结论只适用于本基线，不能推广到未来有贴图、光照、GI 或法线贴图的模型。
- 原生只读入口覆盖与先前相同的 2217 个唯一网格，其中 1819 个有 Nanite 数据，398 个普通玻璃网格。逐资产集合、路由和完整 Nanite 字节计数均与上一轮一致。
- 资源级 Nanite 设置全部为 explicitTangents=false、positionPrecision=4、normalPrecision=-1、tangentPrecision=-1、keepPercentTriangles=1、trimRelativeError=0。1819 个实际资源精度全部为 4／8／0。
- 实际解析全部 1819 个根块内的 SOA packed cluster header，共 25617 个簇：UV count 全为 1，显式切线全为 0。采用编码器实际布局及公共常量，先检查记录是否落在该根块内；没有为了属性检查拉取 2.5 GB 细节数据。**没有逐个解码全部细节簇头**，这一证据范围单列，不能把根块统计说成全 2396116 个簇的直接逐一检查。

## UV 与传统网格的区别

2217 个网格的 generateLightmapUvs 都为 false，所以这不是本批构建显式生成了额外光照 UV。recomputeTangents 全为 true、recomputeNormals 全为 false；传统顶点缓冲使用半精度 UV，未启用高精度切线基。

源没有 UV，而构建结果有一套，说明该套坐标由 UE 的导入／构建流程引入。当前未扫描全部生成坐标的数值，不宣称它们一定全为零。Nanite 编码器按每簇每套 UV 写入 8 字节 `FPackedUVHeader`，UV 的实际属性位宽另行编码，因此不能直接用 float32 顶点 UV 字节数推算删除后的包体收益。删除 UV 也可能改变顶点合并、簇组织和 LOD，必须在隔离候选中重新构建再量化。

传统 fallback／玻璃仍有引擎生成的切线基和 UV 缓冲，合并资源大小为 48,941,280 字节（两项合计，不是单独切线大小）。它们与主 Nanite 比特流不同：这些 RAM/GPU 资源字节不能当成 Web 发布包的可直接削减量，也不能因主路径无切线就说全部传统网格没有切线。

## 压缩策略建议

1. **先做默认 UV 的单因素候选**：只在当前纯色测试输入的专用构建中去掉无消费者 UV，保持 0.625 mm 位置精度、法线、材质、玻璃、三角保留比例和簇 LOD 契约。比较真实根／流送字节、基础层、画面、簇数和 UE 性能。尚未实施，不提前承诺百分比收益。
2. **普通玻璃单独做 Web 网格导出及 meshopt／位置量化评估**。当前没有这份 Web 发布物，不能把 UE 普通顶点格式当成已经做了 meshopt 传输压缩。若修改玻璃位置精度，需要单独定义误差并验收。
3. **Nanite／虚拟几何也应纳入 meshopt 对照**。回查旧 Web 代码后修正先前过窄的建议：旧 NPVG 已同时实现按属性／索引分流的 meshopt，以及把完整对齐数据块作为 stride=4 记录做 meshopt 字节级编码，之后还能独立包 Zstandard。对于 UE 原生编码块，字节级方式也可以作为候选，但其收益必须按当前数据的实际往返结果测量；语义方式则需适配实际导出布局。不能把 meshopt 限定为普通玻璃。详见[旧实现复查](naniteMeshoptReview.md)。
4. 当前分支 `NANITE_USE_UNCOMPRESSED_VERTEX_DATA=0`，不是启用了调试用未压缩顶点模式。构建器默认位置量化、八面体法线和索引位流均有实际源码依据；后续应在这些已存在的机制之上比较候选，而不是重复添加已有量化。

上述候选未运行；本轮仅完成事实核查。用户同意后拟进行默认 UV 单因素试验，但又明确要求先回查旧 Web 的 meshopt 实现，因此尚未启动 UV 候选构建；先复用已有压缩设计核对实验边界，再继续该候选。先前 UE 吞吐基线仍保留，Web 传输体积／完整发布物仍未验收。

## 证据与安全边界

证据根：`D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-nine-attributes/`。

- `source-attributes.json`：九份源 GLB 的实际属性、componentType、扩展和纹理引用统计。
- `capture/nanite-payload-sizes.json`：逐唯一网格的实际设置、fallback 格式、量化结果及根簇属性直读结果。
- `attribute-summary.json`、`payload-summary.json`：汇总及与之前字节统计的一致性结果。
- `Source/` 与 `diagnostic-source.diff`：属性诊断维护源码及相对原性能驱动的差异；编译在原隔离诊断工作树中进行，没有改动正式／原性能二进制。
- `build-run/` 和 `native-run/`：一次构建成功、一次只读原生审计成功，退出 0，PID 44924。private 峰值 4,309,336,064 字节，working set 峰值 3,700,101,120 字节；未触发原有内存预算。
- `verify-payload-unchanged.py` 可重新分析保存的数据和检查原输入，不启动引擎；`original-source-verification.json` 验证原性能绑定的 2381 个文件 SHA256／大小未改变。原 FText 序列化 Smoke Test 错误保留，不宣称引擎零错误。

源码依据：`Runtime/Engine/Classes/Engine/EngineTypes.h` 的 FMeshNaniteSettings；`Developer/NaniteBuilder/Private/Encode/NaniteEncode.cpp` 的精度选择、PackCluster 和 SOA 输出；`NaniteEncodeGeometryData.cpp` 的法线／UV／索引编码；`NaniteEncodeShared.h` 的 FPackedUVHeader；`Shaders/Shared/NaniteDefinitions.h` 的压缩模式常量。引擎根 `D:/ue_code/UE_5.9-preview-source`，仍为原冻结引擎。
