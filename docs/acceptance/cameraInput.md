# 三维滚轮、缩放锚点与惯性验收

日期：2026-10-29，北京时间。模块 3/4/9 的本功能切片通过；完整 14 模块迁移继续。不是完整相机交互或首版综合性能验收。

## 本轮完成

- 普通 Viewer 默认接入 DOM wheel → 原 Scene 消息通道 → Worker 60 Hz 控制 → Camera → 真实 WebGPU 提交。输入单向发送，没有 requestId、Promise、ACK 或全场景回传。主线程仅在有待发输入时运行原生 rAF 合并，最多 60 Hz；同一消费回合保留最后一个滚轮量，单位、符号和 Shift/Ctrl/Alt 语义保留。
- `CameraController` 迁入原固定 ECEF 三维 zoom3D/handleZoom：距离与限距、偏心锚点、低空平移/高空旋转、无地球深度锚点及过远交点忽略、惯性锚点复用。保留原零旋转轴修正，不以 epsilon 改写原行为。
- 惯性使用原指数衰减、0.5 像素截止。原 wheel 的 press/release 同时发生；采用跨线程可比较的 `performance.timeOrigin + timestamp`，不创建每回合 Date。内核控制任务作为现有 60 Hz 队列的 prelude，在用户任务之前执行，不占用户任务 ID，也不重置共同 cadence。
- `GlobeSurface.getHeight` 查询最深的已存在、已发布 native/fill CPU 网格，包含不在当前绘制集的有效缓存。沿树不调用 lazy child getter，不创建第二棵高度缓存树；保留原法线射线、原点回退、双面求交和未命中语义。三轴椭球采用其精确法线弦中点，避免调用只接受旋转椭球的 core Z 轴方法。
- `SceneGroundState` 持有稳定高度结果。只在相机实际位置版本或表面发布/退休/显隐版本变化时重查网格；原点没有地理位置时清空，不复用旧值。Scene 的三维地下判定需要可用地面高度，隐藏/移除后清除。
- 迁入原 `adjustHeightForTerrain` 的实际高度修正及地形渐稳过程，不把地面默认成零。静止加载更精确网格时，仍可继续完成原渐稳修正。
- Camera 的地理换算/HPR 使用实际 Scene 椭球。自定义椭球的拾取、惯性距离和碰撞阈值默认分别为最小半径的 0.025、0.00063、0.0025；WGS84 保持 150000/4000/15000 米。
- 主线程 `viewer.cameraController.getConfiguration()/configure()` 和 `Viewer.create(...,{cameraController:{...}})` 已接入。全配置只随初始化和显式配置确认返回，不进入 frameTasks 通知。Scene ABI **v7** / Resource **v9**，三入口成套构建。

没有新增 GPU pass、补帧定时器、主线程相机运算、逐帧参数校验或 GPU-idle 等待。静止仍提交真实新帧。

## 测试先行与原参照

原文件、原 specs 和 SHA 清单在 `artifacts/migration/cameraInput/reference/manifest.json`。正式控制器来源 SHA：`9c6643a87a21d09c03e9828e3a8696a0789d16448b1ba89738d5b3184fdd5727`。

引用构建器从已固化 sourceStore 按 SHA 读取 453 个原输入，只追加私有函数导出。三个生成器不导入 MapZeta 计算：

1. **20 组原三维滚轮**：高低空、中心/偏心、真实/未命中边界、限距、地下、正交、无地球 depth 与惯性、两种自定义椭球场景。执行原 Camera、zoom3D/handleZoom/maintainInertia 以及末尾 adjustHeightForTerrain。surface/depth/ground-height/Date 属于受控外部边界，未把它称为完整浏览器控制器参考。
2. **8 组原真实网格高度**：原 Globe.getHeight、现有子树、HeightmapTerrainData 与 TerrainMesh.pick 实算；包含缓存深层、缺失祖先/后代、无网格、负高、东北回退及原法线原点回退。Node 宿主仅关闭原拾取子树异步构建，未替换三角算法。
3. **两组原碰撞收敛序列**：无输入时地面逐渐稳定，以及高度到达、变化、下降和退休；逐步比较相机位置，防止只测试一次滚轮而漏掉持续修正。

先保存缺模块/缺队列 prelude 失败，再迁实现。真实页面/运行器在普通 Viewer 接入前保存了缺 cameraController 的失败。所有失败保留，不删除、不放宽原数值。

## 结果与发现

| 检查 | 实际结果 |
| --- | --- |
| Node | **922/922**，无 skip；比上一检查点新增 56 项 |
| strict TS | main/render/resource/tests 四环境通过 |
| 普通构建 | 三入口、**112 个产品输入**；Scene v7 / Resource v9 |
| 新原数值 | 20 组滚轮、8 组网格高度、两组碰撞序列通过；世界位置容差 1e-5 米，高度 RTC 对照 1e-4 米 |
| 普通滚轮页面 | 中心缩放、正交宽度、DPR 1→2、禁用但连续出帧、惯性/blur、暂停恢复、移除、custom ellipsoid、销毁/重建共 9 项通过 |
| 受影响浏览器 | 13 组通过：cameraInput、cameraNavigation、terrainFillGlobe、camera、depthState、quadtree、quadtreeLifecycle、globeStartup、ellipsoidTerrain、minimalModel、frameTasks、frameCadence、browser |
| 页面/Worker/WebGPU | 无非预期错误；保持原 OffscreenCanvas、Worker rAF 和实际提交 |

真实发现：首次自定义椭球低空用例失败，相机原先仍按 WGS84 做 HPR/地理换算。让 Scene/Camera 固定引用实际椭球后，原世界位置、方向和拾取次数全部匹配。没有以限帧或画质变化绕过差异。

独立碰撞参考初次遗漏 Node 原场景的 drawingBuffer 尺寸，导致原 Camera 构造失败。补齐宿主事实后生成成功；此前缺夹具的单元失败日志也保留。这是测试宿主问题，未据此修改产品算法。

主结果：`artifacts/migration/cameraInput/browser/2026-10-28T16-52-11-137Z/results.json`。完整命令、各门禁结果、源码身份、差异与回滚在 `artifacts/migration/cameraInput/checkpoint/`。最后一轮 13 组门禁使用同一源码冻结版本：10 组记录普通构建身份；terrainFillGlobe、depthState、quadtreeLifecycle 三组使用真实产品源码另建功能 Worker，记录 testBuildMetadata。两类 SHA 分别逐项复核，不把独立 GPU 夹具等同于普通场景功能。

## 未完成

- 拖拽平移/旋转/倾斜、触摸与捏合、其余惯性和输入组合。
- 普通 Scene depth picking 生产者；当前深度接口及原独立深度边界已验证，未冒充真实模型深度拾取。
- 原异步拾取子树加速、完整相机 home/flight/矩形及其他参考系。
- 多影像数组、大气/天体、双 HDR、TAA 的普通画面链继续按计划迁移。
- 未测完整物理分辨率 20 层初始化、完全就绪静止、移动加载、GPU/CPU、GC 与长尾；本轮小画布门禁不代表这些性能通过。129 层测试保持停止。

旧工程只读，没有替换旧正式 Worker、初始化 Git、提交或推送。

## 2026-11-19 椭球导航补充

纯椭球场景的滚轮碰撞采用大地高 0 米，最低视点还需加上相机配置的 `minimumZoomDistance`。低细节瓦片的三角形是弦面，高空缩放时它可落在椭球内数万米。`GlobeSurface.getCameraCollisionHeight` 向控制器提供导航高度，`GlobeSurface.getHeight` 和 `pick` 仍报告已经发布的网格。配置地形数据源时，碰撞跟随可用地形的实际高度，包括负海拔。地形尚未发布时，高度为 `undefined`。

原 183.68 公里机位的连续向内滚轮回放同时调用真实相机、瓦片高度查询和大气入口。修正后，30 Hz 与 60 Hz 两种控制频率下各输入 65 次，最低大地高均约 1 米。[相机回放记录](../../.ai/subagents_tasks/2026-11-18/cloud-visual-quality/visual/reported/fixes/ground/cameraReplay.json)
