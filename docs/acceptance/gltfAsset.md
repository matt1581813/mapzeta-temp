# glTF 静态资产读取与准入验收

日期：2026-10-28，北京时间。模块 8 的 **Resource CPU 资产准备切片** 通过；普通模型加载/绘制与模块 8 整体验收仍未完成。

## 已实现

`src/resource/loaders/GltfAsset.ts` 提供 `GltfAsset.parse(source)` 和 `prepare(externalBuffers?)`。前者读取真实 UTF-8 glTF JSON 或 GLB 2.0，输出按 glTF buffer 索引排列的只读 URI；后者从 inline base64、GLB BIN 或调用者提供的外部缓冲准备数值数据。没有导入旧 Cesium 引擎或 WebGL loader。

资产准入沿用正式源码 `validateNativeModelAsset` 的静态、不透明、无贴图、indexed triangles/FLOAT VEC3 边界：

- 拒绝 BLEND/MASK、纹理材质、扩展、蒙皮、动画、形变及不支持的 primitive/accessor 类型。
- 支持 uint16/uint32 索引、位置 accessor 偏移与 byteStride、节点 matrix 或 TRS、层级累乘、重复 mesh 实例、doubleSided 和默认白色。
- 二进制范围、实际 index 范围和非有限位置在输入/准备边界检查；实际位置包围盒在打包同一次遍历中计算。
- geometry 的位置/索引按 accessor 缓存；同 mesh 的多个节点实例复用 geometry。父节点唯一性/环检查和树遍历迭代执行，4096 层合法树不依赖调用栈。
- 输入字节仍归调用者，输出是独立 Float32/uint16/uint32/Float64 数值存储，不含 GPU 对象。每次 prepare 的输出互不污染。

数据合同在 `src/shared/data/ModelAsset.ts`。节点矩阵仍是 **glTF 原坐标的 node-world matrix**；地理 modelMatrix、Cesium 模型轴修正、刚体运动和 GPU MVP 由下一步实际 render consumer 接入，不能将这份矩阵称为已经实现 ECEF 模型绘制。

这不是完整通用 glTF loader：当前 inline buffer 接纳 base64，普通外部资源的请求/取消/重试/预算要由真实内容 owner 接入现有 ResourceClient；本类不自行绕过调度器联网。无默认 scene 时使用无父节点集合；未承诺完整 Cesium GltfLoader 的 glTF 1.0、扩展、材质和所有资产行为。

## 测试先行与来源

先保存原 minimalGltf runner、Worker、地理选项以及原 Box.gltf，再新增对应 Node/Worker 页面。Node 与浏览器均保留 `Could not resolve GltfAsset` 的缺实现失败记录。源准入采用正式 manifest/sourceStore 的 SHA 版本；旧 runner 的全部像素/显隐/缩放/椭球遮挡/HDR/取消断言保留为**待执行**，没有将它们删掉或计为本次通过。

原页面的重要对应已进入资产测试：Box 的实际位置、36 索引、红色材质、根节点变换；three-index triangle 变体；原 BLEND 拒绝。其余输入格式/范围/树和所有权检查是新产品入口所需的独立检查。

## 实际结果

| 检查 | 结果 |
| --- | --- |
| Node 单元 | 665/665，新增 15 项；零 skip/todo |
| strict TS | main/render/resource/tests 四环境通过；曾出现的 readonly 类型错误修正并保留原失败日志 |
| 普通构建 | 三个隔离入口、65 个当前可达产品输入；此 CPU helper 尚未接进普通 Worker 图 |
| 原 Box | 24 顶点/72 float、36 uint16 索引、实际颜色/节点矩阵/包围盒正确 |
| 格式与所有权 | JSON/GLB/inline/外部 buffer、strided packing、uint32、源字节保留与 accessor 复用 |
| 准入/错误 | 透明/贴图/形变/扩展/错误数据、越界 index、NaN、截断/GLB header、环/多父节点明确拒绝 |
| 真实浏览器 Worker | 从 HTTP 读取原 Box、生成的 external/GLB 变体，实际解析并 transfer typed geometry，数值完全对应；BLEND 真实失败 |
| 受影响回归 | geographic、普通 Viewer 通过 |

命令为 `npm run test:gltfAsset`；确切结果、所有实际生成夹具的 SHA、来源和可恢复快照见 [provenance.json](../../artifacts/migration/gltfAsset/provenance.json)。几何打包、输入校验、图遍历和分配仅发生在资产准备期，没有逐帧模型快照或重复检查。

## 尚未接入

普通 Resource Worker 的模型命令与实际内容加载所有者、分段预算/取消、GPU geometry/material consumer、主线程地理矩阵/模型句柄、原模型真实像素门禁、HDR/TAA 消费者均未迁完。普通 Viewer 仍清屏。本项不是模型渲染通过，也没有采集整场景 FPS/CPU/GPU/内存/GC。

按本项 sourceSnapshot manifest 可恢复当前 partial checkpoint；旧正式 Worker 和旧工程没有修改，未初始化 Git、提交或推送。

## 后续正式资源接入

2026-10-28：[模型来源验收](modelSource.md) 已将该 CPU decoder 纳入正式 Resource Worker，增加活动几何 requiredBuffers 和累计矩阵溢出拒绝；真实 Scene 侧来源协调与原生传输/取消通过。旧独立快照保留，普通 Scene 模型 GPU 绘制仍未完成。
