# 单指与双指触摸验收

日期：2026-10-29，北京时间。模块 3/4/9 的本功能切片通过，完整首版迁移继续。

## 已实现

- 普通 Viewer 的原生 touch PointerEvent；main 负责捕获、CSS 坐标和接触身份，Scene Worker 负责单指路由、双指距离/角度/高度和相机动作。canvas 的 `touch-action:none` 防止浏览器先消费拖动/捏合。
- 单指沿用原左键及 modifier 路径，包括表面 pan、旋转、look/strafe 和原短拖惯性。双指由原距离变化缩放、角度与高度变化倾斜；没有添加原 PINCH lastMovement 不产生的释放惯性。
- 保留原 1→2→1→0 语义：进入双指时释放 LEFT，PINCH 直到所有接触结束才关闭，剩下一指不会立即变成新的单指拖拽。第三指在场时不产生单/双指动作，恢复两指后继续原 pinch；取消沿原 up 路径。
- 保留原角度跨 ±π 聚合、pinch modifier 不转移、缩放与倾斜的独立开关、当前 cursor 和手势起点区别，以及动作顺序：左拖→右拖→滚轮→pinch zoom→中键→pinch tilt→Ctrl 左键→Ctrl 右键→Shift look。
- main 复用 packet、changed-points 数组及每个 held pointer 的记录，移动按既有 60 Hz pending-only rAF 合并。真实接触/修饰键边界先发送待发移动；发送依赖原生 postMessage 在返回前完成结构化复制。没有每帧创建接触数组/手势 key 或逐帧 RPC。
- Worker 复用 pinch/单指 movement 容器；每次真实接触开始分配一条有明确释放边界的记录，结束/取消/reset/destroy 清除。reset 后迟到且已无 owner 的 move 不恢复旧手势。
- 同现有 Clock/控制队列、CameraDrag/CameraTilt/CameraOrbit、真实地面查询和 GPU 提交工作；没有额外 GPU pass、GPU 资源或补帧 timer，静止仍提交新帧。
- Scene **v11** / Resource **v9**，三个入口成套构建；旧 Scene v10 无触摸 wire 合同，明确拒绝混用。

## 测试先行及来源

冻结来源与原规格来自既有正式 sourceStore，参考与命令在 `artifacts/migration/cameraTouch/reference/`。453 个原输入独立构建；实际执行原 PointerEvent 分支、ScreenSpaceEventHandler/CameraEventAggregator、完整 update3D、pinch 聚合、Camera 和倾斜/碰撞。只替换 DOM 宿主、外部 picks/height 及 Date，不用 MapZeta 运算生成期望。

先生成 22 组 CPU 输入并保存缺触摸实现失败，再补浏览器尺寸的独立单指原参考、保留真实触摸不改变 Worker 相机的失败，最后接入实现。最终 **23 组**原数值覆盖高低空单指/惯性、天空 look、正交/自定义椭球、双指缩放/倾斜/旋转、深度/地下、角度跨界、接触数切换、第三指/取消、modifier、独立开关与最大倾角。

## 实际结果

| 项目 | 结果 |
| --- | --- |
| Node | **1062/1062**，无跳过；比上一检查点新增 32 项 |
| strict TS | main/render/resource/tests 四环境通过；保留初次测试类型错误并修正为实际 discriminant 收窄，未用 unknown 强转绕过 |
| 普通构建 | 三入口、**118 产品输入**；Scene v11 / Resource v9 |
| 原触摸数值 | 23 组通过，ECEF <1e-5 米、方向基 <1e-9、正交宽度 <1e-5 米，实际 surface/depth 查询次数一致 |
| 输入/所有权 | 真实生产 CanvasInput 的位置合并、packet/数组/点身份复用、复制值隔离、FIFO/up/cancel/modifier、hover 结束不丢触摸、reset 迟到隔离、销毁通过 |
| 普通浏览器 | 原单指位姿、实际双指缩放/倾斜、松手稳定、禁用且持续新帧、DPR=2/cancel、销毁六项通过 |
| 受影响回归 | 17 组通过：cameraTouch、cameraTilt、cameraMouse、cameraDrag、cameraInput、cameraNavigation、terrainFillGlobe、camera、depthState、quadtree、quadtreeLifecycle、globeStartup、ellipsoidTerrain、minimalModel、frameTasks、frameCadence、browser |
| 错误 | 无非预期页面/Worker/WebGPU 错误 |

浏览器使用 Chromium 原生触摸注入，实际产生 PointerEvent 并经普通 Viewer/Worker/WebGPU 执行，不调用产品私有输入方法或安装代替相机的测试实现。双指功能与原数值分开验收，不把可能跨消费回合的浏览器双指事件当作固定单回合期望。释放检查先等真实末尾移动完成，再比较后续静止位姿。

主结果：`artifacts/migration/cameraTouch/browser/2026-10-28T19-18-36-466Z/results.json`。回归命令/位置见 `artifacts/migration/cameraTouch/regressionResults.json`；源码、构建及三个 source-built 功能 Worker 的 SHA 身份、所有失败、差异和未执行回滚方案见 `artifacts/migration/cameraTouch/checkpoint/`。

复现：`npm test`、`npm run typecheck`、`npm run build`、`npm run test:cameraTouch`。原数值生成：`node artifacts/migration/cameraTouch/reference/generateTouchOracle.mjs artifacts/migration/cameraTouch/reference/touchOracleConfig.json`。

## 未完成与边界

- 此项不提供完整 ScreenSpaceEventHandler 点击/长按/拾取回调或任意用户映射；原长按计时器不参与本次相机导航路径，没有为未接入的 click 能力加计时器。
- 普通 Scene 深度拾取生产者、公开 constrained/tracking/其他参考系和首版之外的完整 Camera/Cesium shell。
- 多层影像数组、大气/天体、双 HDR、TAA 和完整首版性能交付继续迁移。
- 未跑实际物理分辨率的 20 层初始化/完全就绪静止/移动加载，未采本轮 FPS、CPU/GPU、内存/GC/长尾；未验收手机/掌机实机 60 FPS。小尺寸功能通过不能证明这些目标；129 层测试继续停止。

旧工程只读；本轮没有删除/移动文件、初始化 Git、提交、推送或替换旧正式 Worker。
