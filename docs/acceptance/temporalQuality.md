# TAA 原静态、运动与双模型画质验收

2026-10-31，北京时间。基线：`artifacts/migration/temporalFacade/checkpoint/provenance.json`。本轮没有修改产品渲染源码。

**原Cesium路径5种场景、内部UE路径7种场景通过。** 1548/1548 Node、core及四环境strict保持通过。原独立指标函数3个、原runner核心断言14个逐字保留，见`artifacts/migration/temporalQuality/originalAssertionAudit.json`；原测试及新增必要来源在`reference/manifest.json`先冻结，再迁实现。

## 测试与真实输入

- `npm run test:temporalQuality`；`npm run test:temporalUnrealQuality`。
- 原320×240、真实Off参考1280×960、4倍box下采样、60FPS目标，实际初始化快照核对尺寸和帧率。每种模式保留原600ms等待。此为小画布功能/画质检查，不是性能测量。
- 原地理位置116.3913°/39.9075°/椭球高50m、10倍模型、摄像机局部[30,-45,35]；实际主线程core矩阵。原斜面+8根亚像素杆、蓝色前景glTF及原材质参数保留，实际Resource加载及Scene绘制。
- 测试Worker包装真实`FramePipeline.render`以施加原刚体/相机轨迹。显式捕获时使用同一原encoder，在commonHDR/temporal真正输出后复制FP32纹理，不增加提交或使用视觉替身。8连续接受相位逐项捕获。诊断状态、地图矩阵和读回分配只存在于测试，不进入普通bundle。
- UE按实际已准备的存储补偿解码到独立场景辐射度；不应用曝光/Film生成参考像素。原PNG展示代码只是线性红通道诊断，原f32与多模型RGB数据均保留。

## 结果

| 指标 | Cesium | 内部UE |
| --- | --- | --- |
| Off边缘MSE | 0.0715281087 | 0.0715281087 |
| 8相位TAA平均边缘MSE | 0.0263326652 | 0.0262901859 |
| 边缘误差下降 | 63.19% | 63.24% |
| 原静态1.05非退化与0.85改善门限 | 通过 | 通过 |
| Off细线缺失像素 | 292 | 292 |
| 各TAA相位缺失范围 | 0–60 | 0–60 |
| 快速刚体/快速相机/切镜ghost像素 | 0/0/0 | 0/0/0 |
| 完全反遮挡ghost像素 | 0 | 0 |

UE原两个RGB场景保持两名实际模型可见、非黑背景和原门限：

- 部分反遮挡：367个变化内部像素，revealedMSE=8.49e-10。
- 相反运动：1296个变化内部像素，revealedMSE=2.71e-7。
- 两者均满足原`changedInteriorPixels>20`、`mse<=max(offMse*2,.001)`、`revealedMse<=.001`。

每条路径还实际运行原22+12补充GPU数值；错误为空，最终texture/buffer/registry/请求均为0。实际结果在`artifacts/migration/temporalQuality/cesium/2026-10-30T19-52-50-810Z/quality.json`和`unreal/2026-10-30T19-53-41-431Z/quality.json`。

## 原失败与适配修正

`strict-adapter.log`保留测试私有类型交叉产生never的编译失败，修为显式Pick公开方法及实际私有探针结构。`cesium-first.log`/`cesium-startup-diagnostic.log`保留启动失败：测试server只通过`/testAssets/`提供构建夹具，误用磁盘`.tmp`URL返回404；修正为原server真实公开路径，没有改产品或扩大server目录。

`cesium-served-worker.log`有像素通过结果，但测试使用了错误的`renderLoop`选项，实际为默认240FPS。该样本保留为补充，**不计原60FPS门禁**；修正到真实`rendering.targetFrameRate`并增加实际快照断言后，两条路径按原60FPS重新执行通过。不改原判定门限，也不把首次通过覆盖不利样本。

## 下一步与未完成

原`runTemporalGpu`中UE存储曝光/显示曝光/Film/LUT及profile历史连续性的完整原生集成断言仍须逐项核对或迁移；已有CPU/生命周期检查不冒充这些像素/原生计数证明。完整TAA与14模块尚未总验收。继续必要全局回归、主屏实际物理分辨率20层初始化/完全就绪静止/移动加载性能；129层保持停止。本轮没有FPS、整卡GPU、GC频率或长尾改善结论。

准确源码身份、所有失败、回滚差异与结果SHA见`artifacts/migration/temporalQuality/checkpoint/provenance.json`。
