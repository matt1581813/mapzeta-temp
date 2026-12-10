# 三维相机射线、已绘制地形求交与直接缩放

日期：2026-10-28。模块 3 的本切片通过；鼠标/触摸输入、惯性、屏幕锚点缩放、深度拾取和完整交互仍继续迁移。

## 已实现

- Scene Worker Camera 的 `getPickRay`：保留原透视与对称正交三维射线，坐标单位为左上角 CSS 像素。物理视口与 pixelRatio 在 initialize/resize 边界设置；不使用相机快照或 GPU 投影反演生成射线。
- `pickEllipsoid`：原 `IntersectionTests.rayEllipsoid` 首个正向交点，支持近地面、椭球内起点、自定义 Ellipsoid 和 caller result 复用；未命中不改变给定 result。这是数学椭球拾取，与地形求交分开。
- `GlobeSurface.pick`：仅检查真实当前绘制集、完整已发布的 native/fill CPU 几何。保留原 bounding sphere 排序和背面剔除，最终执行原三角形最近非负参数查询；不以椭球交点冒充地形命中。
- `move`、六方向 move、`zoomIn/zoomOut`：main CameraHandle 显式异步命令，计算在 Worker；Worker 用户任务也可直接调用实际 Camera。默认方向移动/zoom 距离 100000 米，任意向量的 scale 保持，不改变朝向；3D 直接 zoom 平移位置，不改变 FOV。
- 正交 `setView`/move/zoom 使用当前真实地形的中心射线距离；无已绘制地形或未命中时保留原椭球高度回退。Scene 创建、移除、销毁时显式安装/撤销实际 surface picker。投影准备失败时不发布候选 pose。

协议为 **Scene v6 / Resource v9**。v6 新增 `moveCamera` typed motion，旧 v5 端点拒绝；三个入口一起构建。参数只在公共方法或接收消息边界验证，已准入 motion 在内部直接执行。显式 Camera 命令有正常响应；正常渲染帧没有新增 RPC、参数遍历、JSON key 或矩阵快照。

本阶段 `move(direction, amount)` 要求显式 amount，避免继承旧实现该参数省略时产生 NaN 的行为；六方向/zoom 保留已验证的 100000 米默认值。当前 Camera 视口必须先经正尺寸准入，所以没有增加旧 Camera 对零尺寸 canvas 返回 undefined 的初始化状态。非三维模式和 off-center 公开配置未接纳，不据这组测试声称通过。

## 原来源与独立参照

`artifacts/migration/cameraNavigation/reference/manifest.json` 保留固化 Camera.js 与原 CameraSpec；Globe/TerrainPicker 参照也在实现前保存并 SHA 绑定。主实现及测试先后顺序：

1. 先添加原 3D 射线/椭球/移动行为、真实地球页面与正式 Worker 命令测试，保存缺实现失败。
2. 接入生产 Camera、Globe CPU 查询及 v6 消息，再执行普通 Viewer 页面。
3. 原冻结 `nativeReference.mjs` 中真实 `HeightmapTerrainData._createMeshSync` / `TerrainMesh.pick` / `TerrainPicker` 独立产生数值。生成器不导入 MapZeta 计算。Node 宿主没有原 TaskProcessor Worker，仅在宿主边界关闭异步子树细分，保留原同步根叶的完整三角查询；没有替换查询算法。
4. 16×16 原生地形的 0—3 级四组数值进入 `nativeTerrainPicks.json`；9×9 曲率网格的前向四个地址进入 `nativeCurvaturePicks.json`。普通填充门禁在真实 CPU/GPU fill 已绘制而 native 结果仍等待时，按该独立原数值检查实际求交。

普通 Scene 先筛 bounding spheres，再按原顺序扫描候选 mesh 的三角形。输入是已保留的真实 typed storage，不复制 mesh、构建临时 triangle 数组或按帧捕获 Ray。查询只由显式相机操作触发；当前未迁原异步 picking 子树加速，成本须随完整交互/场景性能继续验证。

## 测试发现及处理

首次真实测试中的加载等待错误地使用了 Promise-valued 浏览器条件，未真正等待返回的 Worker 状态，因而拿到根覆盖或尚未绘制的阶段。现在由宿主明确 await 每次结果，要求实际后续帧、非空绘制集和 native 收敛。DPR 对照显式暂停同一几何，再恢复真实 rAF，隔离 LOD 自身变化；这只是有限功能步骤，不是静止停帧策略。

新增填充求交测试最初假设精确网格顶点必能命中。独立原 9×9 TerrainPicker 对该精确顶点同样未命中；原生浮点三角边界规则并不保证这种输入。改用独立原版离顶点射线及其真实网格交点，按 1e-5 米对照，没有修改产品 epsilon、背面规则或几何。

所有失败与不利记录保留：缺实现、初始 native 类型声明问题、错误就绪等待、DPR 下不同 LOD 比较、网格顶点假设等，不把它们删除或当作产品修复成功的证据。

## 实际结果

| 检查 | 结果 |
| --- | --- |
| 单元 | **866/866**，无 skip；本轮新增 18 项 Camera、8 项三角/独立原地形查询、1 项消息准入 |
| strict TS | main/render/resource/tests 四环境通过 |
| 正常构建 | 三入口，106 个自有产品输入；Scene v6 / Resource v9 |
| 原网格独立数值 | 四个 16×16 地址的最近交点/距离误差 <1e-5 米 |
| 实际普通地球 | 斜视正交 ground distance 与原 3 级结果约 **2,483,736.62908052 米**一致 |
| DPR | 同几何下 1→2 后 ground distance 保持，实际 drawing buffer 400×300→800×600 |
| 移除地球 | 撤销 picker 后恢复约 2,000,000 米原无地形高度回退 |
| 真填充求交 | 延迟 native 的实际 fill 命中与原 9×9 参照误差约 **6.05e-9 米** |
| 生命周期 | 旧 Camera 句柄拒绝操作；实际 Viewer 重建、填充取消/退休及同设备恢复通过 |
| 错误 | 零非预期 WebGPU/页面/Worker 错误 |

12 组相关浏览器门禁通过：cameraNavigation、terrainFillGlobe、camera、depthState、quadtree、quadtreeLifecycle、globeStartup、ellipsoidTerrain、minimalModel、frameTasks、frameCadence、browser。

主结果：`artifacts/migration/cameraNavigation/browser/2026-10-28T15-14-18-726Z/results.json`；填充附加求交：`artifacts/migration/terrainFill/globeBrowser/2026-10-28T15-14-20-546Z/results.json`。来源、运行命令、源码快照、构建身份与回滚保存在 `artifacts/migration/cameraNavigation/checkpoint/`。

## 下一步与边界

这是 Camera 原始 3D move/zoom 及其真实地形依赖。还没有把鼠标滚轮换算成距离，也没有原 ScreenSpaceCameraController 的惯性、锚点/碰撞限距和拖拽/触摸；不能据直接 API 通过声称严格原屏幕交互完成。深度/模型拾取、原 home/矩形/flight、其他参考坐标变换、高度消费者继续迁移。

未测完整主屏 20 层影像初始化/完全就绪静止/移动性能或 GC 长尾；129 层测试保持停止。旧工程只读，未部署旧正式 Worker、提交或推送。完整 14 模块目标继续。
