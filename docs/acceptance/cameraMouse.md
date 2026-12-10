# 三维右键缩放与 Shift 观察验收

日期：2026-10-29，北京时间。模块 3/4/9 的本功能切片通过，完整迁移继续。

## 已实现

- 普通 Viewer 的右键拖动缩放，直接采用原始像素位移；不把右拖当作滚轮角度。与滚轮共用原 zoom 运算、锚点、距离限制和地面碰撞，分别保留输入历史。
- Shift＋左键按原 look3D 改变相机方向，不平移相机；独立 `enableLook=true`，不受 `enableRotate` 控制。左拖原有的天空 look 仍属于 `enableRotate`。
- Worker 接收真实 button/修饰键事实，自己选择动作；modifier 切换保留原 press/release、既有手势起点及各通道运动。右拖先于滚轮，look 最后消费，与原 update3D 顺序一致。
- 默认 zoom inertia=0.8；RIGHT_DRAG 和 WHEEL 共用 zoom 惯性启用状态，保留各自 movement。默认左拖 inertiaSpin=0.9；Shift look 没有释放惯性。
- 主线程复用输入 packet；普通移动与滚轮共用 pending-only 60 Hz rAF。按下、松开、修饰键改变及松开前最后一段运动是实际 FIFO 边界，不声称所有消息加总只有 60 条/秒。右键菜单按原 canvas 语义禁用。
- 滚轮惯性使用当前鼠标位置。Worker 只在需要鼠标 hover 的起止状态改变时发一个 bool 通知；主线程平时仅更新本地位置，订阅到达后才发送变化，结束/暂停则停止。没有主线程惯性公式、逐帧 RPC、定时器或空闲 rAF 循环。
- 四个手势消费者共用稳定的 `CameraGestureState` 容器，输入路由由 `CameraPointerInput` 所有；几何运算仍在 `CameraDrag`/`CameraController`，没有逐事件字符串 key 或 modifier 数组。
- Scene 协议 **v9** / Resource **v9**；旧 Scene v8 的动作型消息明确拒绝。三个入口成套构建。

## 对上一左拖记录的纠正

上一记录写成“新旋转和新滚轮互相关闭旧惯性”，依据不完整。读取原控制器 `_inertiaDisablers` 并执行原完整事件/控制回合后确认：**缩放会取消 spin 惯性，左拖不会取消已有 wheel 惯性**。本次修正产品及错误断言，原完整混合输入数值通过；上一 963 项检查点及其源码仍保留，不能用其不完整的混合输入断言作为后续行为规范。

## 测试先行与来源

冻结来源、原规格和独立 native 构建身份在 `artifacts/migration/cameraMouse/reference/`；控制器原 SHA 为 `9c6643a87a21d09c03e9828e3a8696a0789d16448b1ba89738d5b3184fdd5727`。453 个冻结原输入独立构建，仅追加原 private exports，没有改原算法。

本次直接执行原 `ScreenSpaceEventHandler`、`CameraEventAggregator`、`update3D/reactToInput/activateInertia`、各 action、`maintainInertia`、地面修正和 Camera。Node 宿主只提供 DOM 监听容器、wheel 单位常量、外部 surface/depth/height 和 Date，不重写 aggregator。**24 组**独立原数值覆盖高低空/偏心/限距/地下/正交/自定义椭球/深度、右拖惯性、自由 look/无惯性，以及完整混合输入、hover 移动和 modifier 中途切换。

保留实现前缺功能失败、第一轮事件合同/组合失败。原 oracle 宿主曾漏 `DOM_DELTA_PIXEL/LINE/PAGE` 常量，导致原代码误走 PAGE；已修正宿主并保留错误夹具 `reference/nativeMouse-before-wheel-host-constants.json`，没有修改产品滚轮换算。

## 实际结果

| 项目 | 结果 |
| --- | --- |
| Node | **1000/1000**，无跳过；相对上个检查点新增 37 项 |
| strict TS | main/render/resource/tests 四环境通过 |
| 普通构建 | 三入口、**115 个产品输入**；Scene v9 / Resource v9 |
| 原完整控制回合 | 24 组通过，ECEF 误差 <1e-5 米，方向基 <1e-9，正交宽度 <1e-5 米；同时核对实际 surface/depth 查询次数 |
| 原左拖/地面回归 | 保留 23 组原拖拽、35 步正交碰撞、既有滚轮/高度数值 |
| 普通浏览器 | 原右拖位姿、Shift look、独立开关且连续新帧、DPR=2、真实 hover 订阅起止、暂停取消、销毁七项通过 |
| 受影响回归 | 15 组通过：cameraMouse、cameraDrag、cameraInput、cameraNavigation、terrainFillGlobe、camera、depthState、quadtree、quadtreeLifecycle、globeStartup、ellipsoidTerrain、minimalModel、frameTasks、frameCadence、browser |
| 错误 | 无非预期页面/Worker/WebGPU 错误 |

主结果：`artifacts/migration/cameraMouse/browser/2026-10-28T18-32-16-922Z/results.json`。普通入口与三个 source-built 功能 Worker 分别验证来源身份，不混称普通 Scene 完整能力。源码 SHA、命令、失败、差异及未执行回滚方案在 `artifacts/migration/cameraMouse/checkpoint/`。

可复现命令：`npm test`、`npm run typecheck`、`npm run build`、`npm run test:cameraMouse`；其余回归命令及结果见 `artifacts/migration/cameraMouse/regressionResults.json`。

## 仍未完成

- 中键/Ctrl 倾斜、touch/捏合及其完整惯性组合；其余未准入的修饰组合不声明已支持。
- constrainedAxis、跟踪/非 ECEF 参考系、其他剩余 Camera API、普通 Scene 真实深度拾取生产者和异步拾取加速。
- 影像数组、大气/天体、双 HDR、TAA 及完整首版交付。
- 未跑实际物理分辨率的 20 层初始化/完全就绪静止/移动加载性能，未采本轮 FPS、CPU/GPU、GC 或长尾。小尺寸功能通过不等于完整性能通过；129 层测试保持停止。

旧工程只读；未初始化 Git、提交、推送或替换旧正式 Worker；本轮没有删除或移动文件。
