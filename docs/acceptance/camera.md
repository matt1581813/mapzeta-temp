# Worker 三维相机基础切片验收

日期：2026-10-28，北京时间。模块 3 的相机/视图基础通过；完整输入、缩放、内容绘制和相机套件尚未迁完。

## 实际功能

Scene Worker 拥有 Camera、原生 frustum、稳定 FrameView 和深度投影准备。main 只保存 CameraHandle 与低频数值镜像。公开接口：

```ts
await viewer.camera.setView({
  destination: Cartesian3.fromDegrees(-117.16, 32.71, 12345.678),
  orientation: {heading: 0.3, pitch: -0.7, roll: 0.1},
});
await viewer.camera.setProjection({kind: "orthographic", width: 1000, near: 1, far: 1001});
const lastReceived = viewer.camera.getSnapshot();
```

也可在 ViewerOptions.camera 提供 view/projection。坐标为双精度 ECEF，角度为弧度。公开异步返回表示 Worker 配置应用完成，不冒充显示器已呈现。

3D setView 保留原 down/north、HPR 旋转顺序和世界 direction/up 行为。FrameView 复用 view/inverse、相机相对旋转、projection/inverse、组合矩阵；只有 pose/projection 脏时计算。稳定帧无配置遍历、JSON 视角 key、矩阵数组或不可变视角捕获。需要异步保留时显式 captureDepthSnapshot，保留原快照的不可变性。

resize 在 API 边界一次验证设备限制，再准备 Camera 投影，最后同步更新真实 surface；失败保留原 Camera/表面。输入边界验证方向独立性与 native frustum 条件，不随帧重复检查。

## 验证

先迁测试/真实页面与运行器，保存缺实现失败，再迁实现。来源和完整身份见 [provenance.json](../../artifacts/migration/camera/provenance.json)。

- 7 项原 CameraSpec 三维行为：Cartesian、正交宽度回退、HPR 顺序、单独改变 heading/pitch/roll、direction/up。
- 4 项新增：真实 world/relative FrameView、Reverse-Z 切换/resize、错误原位保留、resize 准备失败保留旧状态。
- 单元总计 154/154；四种 TS 环境通过；构建三入口，28 份可达产品源。Camera 和 ViewDepthState 现已进入实际 Scene Worker 图。
- [真实相机浏览器 4 组](../../artifacts/migration/camera/browser/2026-10-27T17-10-21-876Z/results.json) 通过，含命令捕获、HPR、两投影、实际尺寸、错误与旧句柄隔离。
- 三档任务 6 组、限帧 4 组、Clock 5 组、框架 7 组回归全部通过。框架新增检查确认拒绝 resize 后 Camera 与 GPU 表面一起保留。

## 明确剩余边界

页面仍是 320×180 清屏功能夹具；没有以它验证模型/地球的相机画面或整屏性能。输入/严格原缩放、地形/深度拾取、flyTo、原 home/矩形视角、其他参考变换、GPU 高低位位置、视锥/遮挡与 TAA 消费仍待迁入。

当前未指定视角的框架初始位置为经纬 0/0、椭球高 20000000 米，FOV π/3、near=1、far=5e8；原公开地球页面的固定视角与 Cesium home 仍需迁移。当前正交 setView 采用原无 globe 时的椭球高度回退，要求正宽度；实际 ground-pick 生产者恢复后再接回原完整宽度/缩放语义。

完整模块 3 未验收；原 CameraSpec 其余用例没有计入通过。未改变旧正式 Worker，未运行 129 层或整屏性能测试。
