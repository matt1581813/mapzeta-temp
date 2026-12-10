# 三维左键拖拽与短拖惯性验收

日期：2026-10-29，北京时间。模块 3/4/9 的本功能切片通过，完整 14 模块迁移继续。

勘误：本记录原“旋转与缩放互相关闭惯性”的描述有误，已在后续 [右键/Shift 验收](cameraMouse.md) 按原完整事件回合纠正。缩放关闭 spin 惯性，左拖不会关闭已有 wheel 惯性。下列版本/数量为本切片历史检查点，当前实现和验收以该后续记录为准。

## 已实现

- 普通 Viewer 的默认无修饰键左键拖拽：表面 pan、太空 trackball rotate、低空/天空 look、切线或地下 strafe。沿用原 spin3D 的分支与连续手势状态，不把所有拖拽简化成绕地心旋转。
- 原短拖惯性：默认 inertiaSpin=0.9，1 禁用；press→release 小于 0.4 秒时才启用，保留原指数衰减和 0.5 像素截止。特别保留原 aggregator 的“前一个消费回合运动”语义，而非最后一个 raw event。按下期间不播放释放惯性。
- 同一 Worker 消费回合保留第一个 start 和最后一个 end；松手前未消费的真实移动仍执行。新滚轮动作按原 update3D 顺序关闭 spin 惯性；左拖不反向关闭旧 wheel 惯性，两个启用开关独立（该组合语义由后续完整回合验证并修正）。
- DOM PointerEvent 使用实际 pointer capture 和 document 接收通道；默认左鼠标以外、修饰组合和 touch 本轮不接入。pointercancel 沿原 pointer-up 通道处理。blur/隐藏/暂停/销毁沿已有 reset 清理待发输入和手势。
- 主线程复用 wheel/dragStart/dragMove/dragEnd packet。移动共用现有 pending-only rAF，最多按 60 Hz 发送；手势开始/结束和结束前的最后一段待发移动在真实边界单向发送。**不是所有消息总数限制为 60 条/秒**。没有 Promise、requestId、ACK 或 Scene snapshot 回调。
- Worker 拖拽与滚轮共用现有 60 Hz prelude；位置、方向、平移球、射线和临时数值容器复用。没有新 GPU pass、GPU 资源、补帧定时器或 GPU-idle 等待，静止继续真实出帧。
- Scene 协议 **v8** / Resource **v9**，三入口成套构建；旧 v7 不认识拖拽消息，明确拒绝混用。

## 来源和测试先行

来源及原 specs 在 `artifacts/migration/cameraDrag/reference/manifest.json`，沿用正式冻结控制器 SHA `9c6643a87a21d09c03e9828e3a8696a0789d16448b1ba89738d5b3184fdd5727`。原 native bundle 独立放在新 reference 目录，没有覆盖上一滚轮检查点的原引用。

1. 先迁原参考文件/规格，生成 **23 组独立数值**，再写生产 Controller/协议断言并保存缺功能失败。
2. 原 spin3D、pan3D、rotate3D、look3D、strafe、continueStrafing、maintainInertia、adjustHeightForTerrain 和原 Camera 真执行。surface/depth/ground/Date 及 aggregator 的上一消费回合运动是受控外部边界；生成器不导入 MapZeta 运算。
3. 数值覆盖连续 pan、终点移出地球、天空 look/太空旋转、近地、切线/地下 strafe、无地球 depth/no-depth、正交、旋转/三轴椭球、极向 look、短拖惯性、单回合无前一运动和长拖不启用惯性。
4. 普通 DOM 页面/运行器先保存缺 inertiaSpin 的真实失败，再接 main PointerEvent；主线程指针单元也先保存缺监听/聚合及 capture 的失败。
5. 最后使用普通 Viewer 和真实 Worker/GPU 验证，再跑受影响回归。没有旧引擎充当 MapZeta 页面执行后端。

## 发现并修复的实际偏差

补测原静止正交碰撞过程时，发现原生 height correction 只写 position，不调整 frustum.width；迁移代码却复用了自动更新正交宽度的位置方法。

失败证据：`orthographic-collision-before-fix.log`，预期宽度 **10 米**，实际变成 **1000.9999999981374 米**。这会在新地面高度稳定后引入意外缩放。

最小修复：Camera 的准备期位置发布显式区分“需要重新计算正交宽度”与原直接位置写入；strafe 和地面碰撞传 false，真正的 move/zoom/setView 仍维持其原调整语义。新增原 Camera + adjustHeightForTerrain 的 **35 步**独立序列，每一步同时核对位置和正交宽度。没有改限帧、SSE 或画质。

## 实际结果

| 项目 | 结果 |
| --- | --- |
| Node | **963/963**，无 skip；比上一检查点新增 41 项 |
| strict TS | main/render/resource/tests 四环境通过 |
| 普通构建 | 三入口、**113 个产品输入**；Scene v8 / Resource v9 |
| 原拖拽数值 | 23 组通过；ECEF 误差 <1e-5 米，方向基 <1e-9，正交宽度 <1e-5 米 |
| 原正交碰撞 | 35 步位置及固定宽度通过 |
| 普通 Viewer | 实际拖拽与原数值一致、DPR 1→2、禁用但连续出帧、释放惯性/blur、移除地球、销毁六项通过 |
| 受影响回归 | 14 组通过：cameraDrag、cameraInput、cameraNavigation、terrainFillGlobe、camera、depthState、quadtree、quadtreeLifecycle、globeStartup、ellipsoidTerrain、minimalModel、frameTasks、frameCadence、browser |
| 错误 | 无非预期页面/Worker/WebGPU 错误 |

主结果：`artifacts/migration/cameraDrag/browser/2026-10-28T17-29-24-456Z/results.json`。普通构建与独立 source-built 功能 Worker 的身份分别验证，不把 depth 等独立 GPU 夹具当成普通 Scene 的完整功能。来源、所有失败、命令、源码快照、差异和未执行的回滚方案在 `artifacts/migration/cameraDrag/checkpoint/`。

## 未完成与解释边界

- 中键/右键及修饰键操作、倾斜、触摸/捏合及其组合。
- Camera constrainedAxis、跟踪/非 ECEF 参考变换和其他剩余 Camera API；本次原数值明确是固定 ECEF、无轴约束的已准入相机。
- 普通 Scene 的真实 depth-picking 生产者、原异步拾取子树加速及完整交互性能。
- 影像数组、大气/天体、双 HDR、TAA 和首版综合交付继续迁移。
- 未测完整物理分辨率 20 层初始化/完全就绪静止/移动加载的 FPS、CPU/GPU、GC 和长尾。小尺寸功能页面不代表这些性能通过；129 层测试保持停止。

旧工程只读，未安装旧正式 Worker、初始化 Git、提交或推送；没有删除或移动文件。
