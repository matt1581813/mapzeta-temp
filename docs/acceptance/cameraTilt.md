# 三维中键与 Ctrl 倾斜验收

日期：2026-10-29，北京时间。模块 3/4/9 的本功能切片通过，完整迁移继续。

## 已实现

- 普通 Viewer 的原默认中键、Ctrl＋左键、Ctrl＋右键倾斜。main 仅转发原生 button/modifier/位置/时刻，动作、锚点和惯性在 Worker。
- 高空围绕中心射线的椭球交点旋转；太空未命中采用原 grazing center，较低天空输入回退为有地理上方向约束的 look。
- 近地使用真实地形/深度交点，缺失时沿用数学椭球回退；保持独立的垂直/水平枢轴、地下中心限距、极轴限制、碰撞后半径与方向基修正。
- 三个倾斜输入独立保留历史，共用 tilt 惯性状态和 `inertiaSpin=0.9`。顺序为左拖→右拖→滚轮→中键→Ctrl 左键→Ctrl 右键→Shift look；缩放取消 tilt/spin，tilt 取消 spin、保留 zoom。
- `enableTilt=true`；`maximumTiltAngle=null` 对应原未设上限，0—π 为显式弧度上限。仅配置入口验证；禁用时取消待处理输入和惯性，保持真实新帧。
- `CameraOrbit` 复用内部 ENU 运算容器，`CameraTilt` 拥有枢轴与几何分支；Scene 仍只接收完整 ECEF 位姿，没有增加公开任意参考系 API。保留 spin/tilt 原共享 looking 标志。
- 内层地形 tilt 已修正碰撞时，本控制回合不再重复做末尾碰撞修正。正交旋转沿用原低空保宽、高空局部枢轴距离策略；直接碰撞/恢复不重算宽度。
- 无新增 GPU pass、GPU 资源或逐帧通信；保持真实 OffscreenCanvas、Worker rAF 和提交。CPU 向量、矩阵、射线与四元数按 owner 复用。
- Scene **v10** / Resource **v9**；旧 Scene v9 无本配置合同，三个入口须成套更新。

## 测试先行与来源

先迁原页面/运行器/输入，再保存缺 `enableTilt` 的 Node 与真实浏览器失败，最后接实现。冻结原源码/specs、构建配置、native bundle、生成器及 SHA 在 `artifacts/migration/cameraTilt/reference/`。453 个正式 sourceStore 原输入独立构建，仅追加 private exports。

实际执行原 `ScreenSpaceEventHandler`、`CameraEventAggregator`、`update3D`、局部 Camera transform、椭球/地形倾斜、惯性及内外碰撞顺序；只控制 DOM 宿主、外部地形/深度/高度和 Date，不以 MapZeta 算法产生期望值。

26 组原数值覆盖高空与反向轴限制、三种鼠标通道、偏心/低空/惯性、碰撞后方向基、地下、无地球的椭球与深度回退、天空 look/太空 grazing、高低空正交、自定义椭球、倾角 0/π÷4、最小距离、交叉惯性和按住左键切换 Ctrl/Shift。

## 实际结果

| 项目 | 结果 |
| --- | --- |
| Node | **1030/1030**，无跳过，新增 30 项 |
| strict TS | main/render/resource/tests 四环境通过 |
| 普通构建 | 三入口、**117 产品输入**；Scene v10 / Resource v9 |
| 原倾斜回合 | 26 组通过；ECEF <1e-5 米、方向基 <1e-9、正交宽度 <1e-5 米，实际 surface/depth 查询次数一致 |
| 其他检查 | 禁用/再启用不恢复旧惯性、main 原生中键/Ctrl 事实、配置准入和旧协议拒绝通过 |
| 普通浏览器 | 三种手势的原位姿、独立禁用且连续新帧、0 倾角、DPR=2 和销毁七项通过 |
| 受影响回归 | 16 组通过：cameraTilt、cameraMouse、cameraDrag、cameraInput、cameraNavigation、terrainFillGlobe、camera、depthState、quadtree、quadtreeLifecycle、globeStartup、ellipsoidTerrain、minimalModel、frameTasks、frameCadence、browser |
| 错误 | 无非预期页面/Worker/WebGPU 错误 |

主结果：`artifacts/migration/cameraTilt/browser/2026-10-28T18-52-17-281Z/results.json`。命令/各回归位置见 `regressionResults.json`，源码 SHA、三入口及三个 source-built 功能 Worker 身份、原来源、所有失败、差异和未执行回滚方案见 `artifacts/migration/cameraTilt/checkpoint/`。

复现：`npm test`、`npm run typecheck`、`npm run build`、`npm run test:cameraTilt`。原数值生成：`node artifacts/migration/cameraTilt/reference/generateTiltOracle.mjs artifacts/migration/cameraTilt/reference/tiltOracleConfig.json`。

## 仍未完成

- 单/双指触摸、缩放/倾斜及完整组合；非默认修饰键映射未声明支持。
- 公开 constrainedAxis、跟踪/非 ECEF Camera、剩余 Camera API、普通 Scene 深度拾取生产者及异步拾取加速。
- 影像数组、大气、双 HDR、TAA 和完整首版交付。
- 未跑实际物理分辨率 20 层初始化/完全就绪静止/移动加载，未采本轮 FPS、CPU/GPU、GC/长尾。小尺寸功能通过不代表这些性能通过；129 层测试继续停止。

旧工程只读；本轮没有删除/移动文件、初始化 Git、提交、推送或替换旧正式 Worker。
