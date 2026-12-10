# 椭球四叉树、LOD 与加载生命周期验收

日期：2026-10-28。普通 Viewer 的三维椭球选择、细化、祖先回退、需求取消、缓存回收与加载收敛切片通过。**完整模块 9 仍未结束**：原填充瓦片、默认地球异步启动和完整交互/高度相关消费者仍有待迁工作。多层影像、大气、HDR、TAA 和整体性能继续按原计划推进。

## 已接入的实际产品链

`GlobeSurface` 现在持有真实 `QuadtreeSelector`、`TileLoadDemand`、`TileReplacementQueue` 和 `GlobeView`，不再固定绘制两个根。CPU 网格仍由正式 Resource Worker 生成/transfer，GPU 上传使用既有 `schedulePreparation` 和 publication 预算。地球与模型进入同一个 surface 物理 pass，共用 Reverse-Z 深度；未新增空 pass、补帧计时器、主线程资源回调或逐帧 GPU idle。

- 默认 SSE=2（CSS 像素）、缓存软目标=100，沿用原值。当前帧需求和真实未完成工作优先于缓存目标。
- 相机视锥、投影误差比例、经纬度与遮挡相机只在真实 View/Projection/尺寸/像素比例变化时准备，所有瓦片共享这些容器。
- 地平线遮挡点使用原始 double 网格坐标和裙边计算，8 个冻结来源样本误差 <1e-10；不从已经量化到 float32 的顶点反推。Resource Worker 的 320 个 position scratch 重用，结果顶点仍是唯一可 transfer 分配。
- `terrainReady` 只在真实 CPU 结果到达后成立；创建包围体不会让一个瓦片提前变成可细化地形。几何、uniform 槽和绑定全部准备成功才同时发布 drawable。
- 四叉树保留原近到远顺序、SSE、后代加载限制和整棵子树的祖先回退。新瓦片即使相机没有变化，也会写入第一次 MVP；重新选中旧瓦片按自己的最后 View/Projection revision 更新。
- 五类需求与必要祖先被增量维护。全部新成员/离开成员先发布，再取消实际未完成工作；已就绪内容仍由 LRU 回收。没有逐帧重建 Set、JSON 视角 key 或相机快照。
- 已准入 `pixelRatio` 经初始化和 resize 到 Scene，LOD 不把设备像素比例误当成更细的 CSS 误差目标。
- Scene 协议现为 **v4**，Resource 协议为 **v7**；三个入口必须成套构建。旧端点被拒绝，历史验收保留原版本。

## 测试先行与本轮修正

首先保存 `integrationBaseline/`（745 单元检查点、普通地球还是两根），迁入真实页面/断言。普通门禁在缺少真实 LOD 收敛状态时实际失败：`browser-before-integration.log`。视图/遮挡参考测试也先保留缺实现失败。

原 CPU 来源和测试完整文件在 `reference/`：

- Tile 15、WebMercator 19、LRU 7 条原规格通过，由一个 Node wrapper 执行，不重复加到 Node 总计中。
- 4 个原选择场景的 21 个连续阶段，rendered/high/medium/low/height 队列与冻结原实现完全一致。
- 原 6 个区域、16 个相机位置的 bounds/distance 误差 <1e-6。
- 原 8 组需求规格中 7 组通用/地形行为已适配；共享影像祖先取消那一组留待真实影像关联迁入，未用空影像数据制造通过。
- 冻结参考 CPU bundle 仅用于期望数值，没有进入产品运行图；现有来源 manifest 和 SHA 均保留。

本轮复现并修正的具体问题：

1. **加载派发任务占住唯一额度。** native/publication/logical 都设为 1 时，额外 coordinator 先占额度，再等待空闲额度启动实际请求；240 个真实帧仍停在两根、8 个排队、0 个实际加载。现在去掉该层任务，原选择阶段和真实完成回调直接按已有 credit 准入 CPU 请求；昂贵网格计算仍在 Resource Worker，GPU 准备仍走原预算。失败源码、编译后的测试 Worker 和结果保存在 `browser/lifecycle-2026-10-28T09-26-20-233Z/`，没有改限帧器、扩大额度或增加队列。
2. **验收读取了上一帧的就绪状态。** 切换相机后显式 inspect 返回的 pose 已更新，但 Globe 的选择尚未执行。测试现在至少等待两个真实完成帧，再判断当前视角收敛；保留旧失败，不放宽回收断言。
3. **三轴椭球兼容回归。** 原配置允许 [3,2,1]，新增 native OBB 路径只接受旋转椭球。WGS84 保留原 OBB；三轴输入在瓦片创建时按连续 geodetic-normal 区间构造保守 AABB，不仅包围几个采样点。3 个区域（含跨日期线和极点）的采样验证、真实三轴 Viewer 绘制/收敛通过。此分支不在每帧重新构造包围体。
4. **中心相机保留了旧经纬度。** 原生转换在椭球中心没有解。现在显式保留 undefined 状态，选择不制造不存在的经纬度，距离使用实际盒体，遮挡跳过无解的地理条件；从中心返回外部的真实页面恢复通过。

## 实际结果

| 检查 | 结果 |
| --- | --- |
| Node | 763/763，无失败/跳过 |
| strict TS | main/render/resource/tests 四环境通过 |
| 普通构建 | 三个独立入口，97 个自有产品输入；树/视图/需求/回收已进入普通 Scene Worker |
| 远景 | 10 个驻留瓦片，8 个实际选中，最高 1 级，所有队列收敛 |
| 近景 | 34 个驻留瓦片，4 个实际选中，最高 7 级，所有队列收敛 |
| 加载覆盖 | 当前测试近景的中央 48,705 像素全部是地球；就绪后整幅 512×384 的 196,608 像素均为地球，没有露底缝隙 |
| 稳定资源 | 观察 30 个真实通知帧，buffers=36、textures=1、BindGroup createCount=2 不增加；真实新提交继续 |
| 像素比例 | 同一 512×384 CSS 视角从 ratio=1 改为 2，实际 buffer=1024×768，最高 LOD 和选中瓦片数保持一致 |
| 转到背面 | 旧表面回收 24 个已发布瓦片，新视角达到 7 级并收敛；实际画面保持覆盖 |
| 正交 | 原生正交 SSE、跳过地平线剔除，测试视角达到 6 级并收敛，无露底像素 |
| 显隐/共享深度 | 地球隐藏/恢复、模型位于地球前方、移除地球后模型继续绘制通过 |
| 最小资源额度 | native=1、publication=1、logical=1 下正常细化到 7 级，没有 coordinator 自占额度停滞 |
| 真实取消/迟到 | 在测试端口边界延迟已由正式 Worker 计算/transfer 的结果；取消立即停止逻辑加载，native credit 保持 1 直到实际迟到结果交付；未上传被取消几何 |
| 销毁/重建 | 加载中销毁后迟到结果不能复活资源；同设备重新创建表面并细化通过；最终 buffers/textures/请求账本全部归零 |
| 错误 | 零页面、帧及非预期 WebGPU 错误 |

以上是明确的功能夹具计数，**不是**性能测试。未在本轮采集整体 FPS、p95/p99、CPU/GPU/显存、GC 或 20 层加载耗时，未运行 129 层。

普通页面当前结果：`artifacts/migration/quadtree/browser/2026-10-28T09-53-34-878Z/results.json`，同目录保存实际截图。迟到/销毁结果为 `browser/lifecycle-2026-10-28T09-53-38-528Z/results.json`；测试用实际产品类和正式 Resource Worker，只在 native 消息交付边界控制延迟，没有替换 GPU 或复制业务算法。各结果及对应源码身份列入 `provenance.json`。

15 项普通/相关门禁为 quadtree、ellipsoidTerrain、minimalModel、camera、browser、frameTransaction、drawBindings、gBuffer、loadBudget、resourceClient、resourceSharing、imageSharing、modelSource、cacheControl、cacheLeases，均通过。最后两个合法输入修正后重跑受影响地球/生命周期/模型/相机检查；未变化的资源/预算等门禁保留先前同轮身份，不伪称所有历史结果属于同一源码 SHA。

## API 与下一步

```ts
const viewer = await Viewer.create("stage", {
  globe: { maximumScreenSpaceError: 2, tileCacheSize: 100 },
});
await viewer.scene.globe.configure({maximumScreenSpaceError: 3});
const state = (await viewer.inspect()).globe;
// state.tiles 是驻留 GPU 瓦片数，renderedTiles 是当前选中绘制数。
// tilesLoaded 表示当前需求已收敛；取消后的 native 尾部另由资源账本负责退休。
```

仍显式启用 globe，初始化仍等待两个根建立初始覆盖。默认地球异步启动、原填充瓦片/上采样、严格原鼠标缩放/高度消费者与真实影像关联仍待完成。当前最高地址级别遵循已准入 CPU 请求的 0—30；不可宣称全部 Cesium 视图模式或真实 DEM 已支持。

原祖先回退和已发布 fill 的 CPU 分支测试通过，不代表产品已有 fill mesh 生产者。后续不能删掉这一剩余项，也不能把原位置缓存/高度回调的完整 specs 当作已执行。

来源、测试日志、构建身份、源码快照和回滚差异记录保存在本组件 artifacts 下。旧工程保持只读，没有替换旧正式 Worker、初始化 Git、提交、推送或永久删除文件。完整 14 模块迁移目标保持进行中。
