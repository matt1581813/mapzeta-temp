# 椭球瓦片与普通地球绘制基础

日期：2026-10-28。模块 9 的网格生成、正式资源 Worker 准备和根表面绘制切片通过。完整四叉树选择、LOD、祖先回退、填充瓦片、需求舍弃和加载收敛尚未通过。

## 实现与原行为

- `shared/tiling/GeographicTilingScheme.ts` 保留西北起算、相邻边、弧度/原生度转换、边界点选东南瓦片和 result 复用。数学类型和投影来自 `@cesium/core 0.1.0`。当前是引擎内部工具，不代表完整 Cesium TilingScheme shell。
- `resource/loaders/createEllipsoidTerrainMesh.ts` 实现已准入的零高度椭球切片，沿用原 16×16 网格、64 个裙边顶点及原边顺序。每个结果是一份 320×5 的 float32 XYZ/UV；XYZ 相对瓦片 double 中心，避免直接以 float32 保存大地坐标。
- `shared/tiling/createTerrainGridIndices.ts` 保留原 1710 个 uint16 索引；同一表面两个根共用一个 GPU index buffer。
- `shared/data/EllipsoidTile.ts` 和正式 Resource Worker 的 ellipsoid 操作接入既有 native/publication 上界。Scene 已准入地址不再本地重复捕获，独立 Worker 接收新消息时校验；结果数组真正 transfer。
- `render/features/globe/GlobeSurface.ts`、功能 WGSL 和 `main/GlobeHandle.ts` 接入普通 Viewer。每个原根瓦片有真实 geometry/uniform/DrawBinding；地球和 glTF 进入同一个 surface 物理 pass，使用同一 Reverse-Z depth32float。
- Backend 以真实内容 owner 持有共享深度。模型集合移除最后模型只能释放自己的需求；地球移除也不能破坏仍存活的模型。物理 resize 只换深度目标，保留实际需求。帧结束清除聚合命令数组中的引用，防止显式暂停后保留已经退休的 draw。

原光滑椭球 provider 的 LOD 误差使用宽度 64；原 HeightmapTerrainData 的裙边使用实际宽度 16、`min(error*4,1000m)`。两者不同，不能混用。本轮还保留原 HeightmapTessellator 使用 native-degree 范围计算裙边偏移、再加到 radian 变量的既有数值行为，没有顺便改动网格边缘。

新 GPU 布局为显式 float32 XYZ/UV；没有复制旧 TerrainEncoding 的量化/通用高度图类体系。四个非量化原样本逐顶点对照通过。真实 DEM、通用编码高程和整个旧 TerrainProvider API 不在本切片通过范围；原来源/测试仍保留以便后续逐项对应。

## 来源与测试先行

从旧正式 `candidate-K993vT` 的 manifest/sourceStore 解析并 SHA 验证 **99 个 CPU 参考输入**，仅在证据目录构建 `reference/nativeReference.mjs`。该旧代码只用于生成期望，未进入 MapZeta 普通依赖图、测试页面或绘制后端。

先保存原 GeographicTilingSchemeSpec、EllipsoidTerrainProviderSpec、HeightmapTessellatorSpec；生成两根、3 级和 10 级四组原顶点/UV/索引夹具；再迁地理行为测试与 CPU 数值断言。缺实现的单元失败保留。普通页面先在缺少 globe 状态处实际失败，之后才接入实现。

`@cesium/core` 的 Rectangle 已不提供旧静态 validate；初次失败后改为配置入口验证实际字段，未增加帧内检查。集成时旧测试固定 v5 期望与新协议不符的失败也保留，端点和测试已一并升级。

补充复现了 `1e-200` 正半径可以越过仅“正数”检查、导致实际几何下溢的问题，现于半径入口按 float32 可表示范围拒绝；失败日志 `unit-radius-before-fix.log` 保留。该校验不在网格循环、draw 或帧管理中执行。

## 验收证据

| 项目 | 实际结果 |
| --- | --- |
| Node | 713/713，无跳过；比前一模型检查点新增 23 项 |
| strict TS | main/render/resource/tests 四环境通过 |
| 正式构建 | 三入口、90 个自有产品输入；Scene v3 / Resource v6 |
| 原数学/网格 | 地理坐标转换/边界/result 复用；四样本全部 320 顶点的 XYZ/UV 误差 <1e-5，1710 索引完全一致 |
| 网格补充 | 相邻高层瓦片同边误差 <0.01m；自定义椭球零表面高度；非法地址/半径拒绝 |
| 原生传输 | 真实 MessageChannel + 正式 ResourceWorkerRuntime，唯一顶点发送端 buffer.byteLength=0；native in-flight 归零 |
| 共同预算 | 地形结果与 GPU 准备共用一个 publication 预留；取消结果不提前释放，后续 GPU 准备正常恢复，无队列溢出 |
| 普通地球 | 两个真实原根瓦片；512×384 中蓝色表面 76248 像素 |
| 模型遮挡 | 正面红模型 1600 像素；移到背面为 0；隐藏地球后背面模型重新可见（324 像素） |
| 独立资源退休 | 移除模型，地球继续绘制；移除地球，剩余模型仍绘制；最终 buffers/textures/models/draws 均为 0 |
| 稳定帧 | buffers=4、textures=1、BindGroup createCount=2，观察窗口均不增长；实际新提交继续 |
| 投影/尺寸 | 透视、正交、resize 均保留实际表面像素与正确深度 |
| 错误 | 零页面及非预期 WebGPU 错误 |

最终普通 Worker 结果：`artifacts/migration/ellipsoidTerrain/browser/2026-10-28T05-57-27-244Z/results.json`，同目录保留截图。13 项受影响回归加本功能共 14 项门禁：ellipsoidTerrain、minimalModel、browser、camera、frameTransaction、drawBindings、gBuffer、loadBudget、resourceClient、resourceSharing、imageSharing、modelSource、cacheControl、cacheLeases 均通过。下溢入口补丁后另运行完整 Node/类型/构建和本功能门禁；WGS84 数据及其余消费者未改行为，较早回归仍保留对应构建身份。

这是小尺寸功能门禁，未采集整体 FPS、p95/p99、CPU/GPU、GC 或加载性能；不计作主屏分辨率 20 层验收。没有运行 129 层。

## 当前 API、缺口与下一步

```ts
const viewer = await Viewer.create("stage", {
  globe: {baseColor: [0, 0, 0.5, 1]},
});
await viewer.scene.globe.configure({show: false});
await viewer.scene.globe.configure({show: true});
await viewer.scene.globe.remove();
```

本切片通过显式 globe 选项开启根表面，初始化等待两根准备；它是迁移基础。完整默认地球、相机视域驱动的四叉树细化、祖先回退/填充、异步启动加载和需求舍弃仍须恢复并验收，不能用固定两根替代最终地球实现。当前颜色是无影像的 opaque baseColor；尚无影像/大气/HDR/TAA。

背面模型测试验证了普通 Scene 的真实共同深度，但没有执行原完整椭球遮挡/HDR/TAA 多场景门禁；这些仍列为后续集成项。新旧协议须成套构建，不能混用旧 Scene v2 / Resource v5 Worker。

来源、当前源码/产物、失败与通过证据见 `artifacts/migration/ellipsoidTerrain/provenance.json` 和 `sourceSnapshot/manifest.json`；`rollback.json` 指向前一模型基线及新增文件清单。未回写旧工程、替换旧正式 Worker、初始化 Git 或提交/推送。
