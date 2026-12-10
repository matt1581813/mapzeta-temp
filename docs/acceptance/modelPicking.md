# 普通 glTF 与九段中国尊点选验收

2026-12-10。使用本机 Chrome 的 WebGPU Viewer、独立 Scene Worker 和 Resource Worker。九段资产为 `cluster-glass-ue035-20261204/tiles`。按指定顺序先验普通 glTF，再验 MZTT。

## 普通 glTF

前后两个不透明三角重叠。初次点击后方模型得到 Feature ID 0 和 primitive extras。加入无 ID 的前景后，同一像素返回前景模型的 mesh 0、primitive 0。移除前景后恢复后景身份。点击背景返回 `undefined`。结构化属性表的第 0 行解得 `height = 217`。暂停后点同一像素，帧序号保持 37。

## 九段现场

九段同时加载，960 × 800，HDR 和 TAA 均开启。分别将相机对准各段，在 10 km 和 230 m 两个距离下采样。每个机位同帧查询中心附近八个独立像素，记录其中第一个属于目标段的像素。每一条 `scene.pick` 都只查询指定像素，点击结果中保留坐标。近景也会命中当前仍用根页绘制的组件。

| 段 | 远景 Feature ID（页） | 近景 Feature ID（页） |
|---|---:|---:|
| bottom | 5（0） | 4（1） |
| 01 | 3371（0） | 2688（0） |
| 02 | 3738（0） | 2064（1） |
| 03 | 1236（0） | 2413（1） |
| 04 | 3540（0） | 3949（1） |
| 05 | 6453（0） | 2762（1） |
| 06 | 5529（0） | 3952（0） |
| 07 | 3692（0） | 4563（1） |
| top | 6578（0） | 7133（0） |

18 个命中中有 12 个根页、6 个细页。独立 Rust `FeatureDirectory::face_at_vertex` 使用浏览器命中的几何、页、簇、三角和簇内顶点重新查询。18 个 Feature ID、sourceMesh、sourcePrimitive 均一致。另从九份原始 GLB 的 JSON 块核对源 mesh、primitive 范围及顺序。

实点覆盖 2 个整几何常量、2 个整簇常量、12 个逐顶点 ID 和 2 个逐面 ID。01 段远景取到逐顶点 ID 3371，06 段远景取到逐面 ID 5529。另用生产读取器和 Rust 对照 06 段的逐面记录，得到 4643。

在塔冠前放入没有 ID 的不透明 glTF，再点中心。结果为模型 10、mesh 0、primitive 0。移除 glTF 后返回塔冠 Feature ID 7133。暂停九段场景再次点选，结果相同，帧序号维持 768。

## 加载、修复与边界

九段验收记录了 2330 个 HTTP 206 和 29 个 HTTP 200。MZFT 的 249 个请求均返回 206。失败 URL 和浏览器错误列表为空。这些请求是全部采样像素与混合场景检查的合计。

首轮近景漏选底座和 03 段，补入了细节切换期间实际提交的索引范围。暂停测试也发现提交后临时列表已清空，修正后可复用最近提交帧的簇列表与深度。最初远景底座的短等待有空命中；最终夹具先核对九段实际驻留，再对显示后的像素采样。各次原始结果保留在同一证据目录。

按需创建的私有深度和整数附件与画布同尺寸，同帧多个点击共享附件；只读回所点像素。此项验收覆盖正确性。持续悬停、点击延迟、4K 显存峰值和 240 FPS 成本未测量。MZFT 的结构化属性返回表号和行号。普通 glTF 的内联结构化属性可直接返回已支持类型的值。

## 复测与证据

构建后运行以下命令，输出目录使用新的目录名。

```powershell
node tests/browser/picking/run.mjs gltf D:/aitmp/mapzeta-pick-gltf
node tests/browser/picking/run.mjs nine D:/aitmp/mapzeta-pick-nine "C:/gitcode/rustcode/组件/模型/model-lod/testcase/china-zun/mztt/cluster-glass-ue035-20261204/tiles"
```

已通过四个 TypeScript 工程检查、WGSL 词法检查、生产构建、真实浏览器着色器编译及 82 项相关回归。

原始记录见 [glTF](D:/aitmp/mapzeta-nanite/pick-viewer-20261210-1796872470151/final/submitted/gltf.json)、[九段像素命中](D:/aitmp/mapzeta-nanite/pick-viewer-20261210-1796872470151/final/submitted/nine-hits.json)、[混合场景和暂停](D:/aitmp/mapzeta-nanite/pick-viewer-20261210-1796872470151/final/submitted/mixed.json)、[Rust 和原始 GLB 对照](D:/aitmp/mapzeta-nanite/pick-viewer-20261210-1796872470151/final/submitted/oracle.json)、[编码覆盖](D:/aitmp/mapzeta-nanite/pick-viewer-20261210-1796872470151/final/submitted/encoding-coverage.json)、[Range 日志](D:/aitmp/mapzeta-nanite/pick-viewer-20261210-1796872470151/final/submitted/nine-requests.json)、[塔冠近景截图](D:/aitmp/mapzeta-nanite/pick-viewer-20261210-1796872470151/final/submitted/near-top.png)。
