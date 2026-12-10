# 填充瓦片 CPU 几何切片

日期：2026-10-28。范围：原填充网格生成的数值行为。普通 Scene 邻接传播、资源准备、GPU 发布和完整模块 9 尚未通过；不能据本记录称填充瓦片已经出现在普通地球中。

## 已迁移的实际能力

- `src/shared/terrain/createTerrainFillMesh.ts`：保留原邻边/对角/最近边端/包围体中值的取高顺序，四角按 NW→SW→SE→NE 补齐；支持更粗网格的精确/插值角点、部分更细边、跨日期线及 dirty fill 的原选择行为。
- 普通分支生成三角扇。邻边复制原解码后的实际位置，中心顶点使用最终 OBB 中心；边缘高度扩大范围后不重新计算原 middle height/RTC 中心。
- 曲率分支生成原 9×9 表面与四边裙边（117 顶点、576 索引），使用四角最大高度，保留原启用条件和 skirt 误差。
- `TerrainMeshData.ts` 明确地理地址、XYZ/UV、独立高度/Mercator T、原边序和读写所有权。结果不持有邻瓦片；准备 scratch 不随结果逃逸。
- `writeConstantTerrainGrid.ts` 共用既有 16×16 椭球与新的 9×9 fill 数学，普通 Resource Worker 的唯一顶点分配/真 transfer 合同不变。
- `createTerrainBoundingBox.ts` 提取已验收的 WGS84 OBB/三轴保守包围体，避免 shared 反向依赖 render。原地球相机距离逻辑保持在 Scene 层。

这些函数在 CPU 准备阶段使用，不新增逐帧参数检查、快照或 RPC。原先已经结束的 GPU encoder/command buffer 不涉及本次改动。

## 独立来源与测试先行

`artifacts/migration/terrainFill/reference/manifest.json` 保存冻结来源与原 specs；`nativeReferenceManifest.json` 记录构建独立参考所用的 200 份 SHA 核验输入。参考 bundle 只用于生成数值，不进入产品图。

`generateMeshOracle.mjs` 执行原 `TerrainFillMesh.update`、原 HeightmapTerrainData、原编码/插值/拓扑，仅替换 GPU vertex-array 分配/销毁这一外部边界。当前有 20 个来源 mesh、22 个结果场景，输出到 `tests/fixtures/terrainFill/nativeMeshes.json`。

新测试先注册到 `tools/projectConfig.json.tests.unitEntries`，保留实际缺少产品 import 的失败 `unit-before-implementation.log`，随后实现。比较全部顶点 XYZ/UV、高度、Mercator T、索引和四边索引列表，不在测试中复制填充算法。

测试准备中发现两项必须如实区分的事实：

1. 最初“大高度范围”只修改包围体范围，原算法会给四角同一个中间高度，仍走 grid。原样本/配置保存为 `nativeMeshes-initial.json` / `meshOracleConfig-initial.json`，重命名该场景描述并补上真正高低不同的邻角，独立原实现确实产生五顶点 fan。
2. 冻结 `_createMeshSync` 用 `result.gridWidth * result.gridHeight` 生成 `vertexCountWithoutSkirts`，但冻结 tessellator 不返回这两个字段，结果为 NaN（JSON 中为 null）。参照保留该原值；MapZeta 明确记录真实表面数量 81。测试另外断言完整原拓扑 117 顶点/576 索引，不让错误的 NaN 元数据成为新类型合同。首次因此失败的六个用例保留在 `unit-first-implementation.log`。

其余已明确的格式适配：WebGPU 使用 uint16 代替原小扇形 uint8 索引，索引值序列逐项相同。冻结 UV 变换的 `Math.EPSILON5` 实际为 undefined，因此原 snap 不生效；本次保留该数值行为。当前 V1 地球无光照 XYZ/UV 路径，不迁或宣称验收法线、材质、water mask、地形夸张与真实 DEM。

## 结果

| 检查 | 实际结果 |
| --- | --- |
| `npm test` | 788/788 通过；新增 22 组原始几何数值、1 项真实分支覆盖、2 项所有权/三轴输入检查 |
| `npm run typecheck` | main/render/resource/tests 四环境 strict 通过 |
| `npm run build` | 三入口、99 个可达自有产品输入；普通图仅增加共用网格/包围体计算，fill producer 尚未接入 |
| `npm run test:ellipsoidTerrain` | 真实普通 Worker 16×16 网格/共同模型深度、显隐、退休通过 |
| `npm run test:quadtree` | LOD、祖先覆盖、DPR、三轴椭球、中心相机和收敛通过 |
| `npm run test:quadtreeLifecycle` | 单额度、迟到/取消、销毁/恢复、异步启动通过 |
| `npm run test:globeStartup` | 默认/关闭/初始隐藏启动通过 |
| `npm run test:minimalModel` | 普通模型变换、显隐、释放回归通过 |

以上五个浏览器回归均零非预期页面/WebGPU 错误。它们证明共用数学抽取没有破坏现有画面，不能代替新 fill 的真实场景门禁。未采集主屏 20 层加载/FPS/CPU/GPU/GC 性能，未运行 129 层测试。协议保持 Scene v5 / Resource v7。

证据身份、当前源码快照、相对于默认地球检查点的差异与回滚说明保存在 `artifacts/migration/terrainFill/geometryCheckpoint/`。旧工程只读；未提交、推送、替换旧正式 Worker 或删除文件。

## 后续必须完成

迁原邻接传播与填充需求选择，建立 tile CPU mesh 的有界所有权；通过现有额度调度 CPU 任务/GPU 上传并独立取消、按版本发布。核对填充与祖先回退的真实选择条件，不能靠测试强塞一个原本不会进入 rendered 集合的瓦片。完成真实像素、原边缘/高度和取消/退休门禁后，才把普通场景填充计入通过。
