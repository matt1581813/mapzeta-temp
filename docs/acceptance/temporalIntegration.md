# 普通场景内部 TAA 与双 HDR 集成

2026-10-31，北京时间。基线为 `artifacts/migration/temporalResolve/checkpoint/sourceSnapshot/manifest.json`。

**1541/1541 Node、core构建及四环境strict、普通三入口451输入通过；本候选重跑六组受影响浏览器门禁。** 当前接受真实后处理阶段及普通 Scene Worker 内部的准备/采用/退休；主线程公开配置和状态接口尚未接通，不能称完整TAA或首版完成。

## 实际生产链

原地表物理pass的颜色/运动/表面输入 → commonHDR → 原TAA resolve（一个pass同时写颜色与深度历史） → 原Cesium或内部UE显示。

- `HdrScenePasses` 的两个固定计划各声明真实运动、表面、前帧颜色/深度和写出角色，属于已有temporal phase；几何仍只有原地表遍历。
- 两个计划共用一张FP32 commonHDR scratch，第二计划仅借用它。内部UE的两个显示读者共用一个原LUT，不复制32立方LUT。
- `TemporalResolveRoles` 复用两个固定native绑定和一套192字节参数容器；默认Off不创建历史/抖动/几何所有者。普通bundle现在包含真实预备程序，因此旧检查点的“构造器不在bundle”不再是本阶段合同；当前合同是默认Off无实例化/无所属GPU分配。
- `TemporalFrameState` 保留原按60Hz基准的时间权重、UE/受光地表曝光补偿、跨颜色profile重置、正交天空方向及天体/光源/大气/gamma拒绝。只提交成功才保存其前驱。Camera view只作为同步参数消费；方向数组及参数容器复用。
- `TemporalSceneHistory` 让相同尺寸的当前/候选HDR记录共享几何历史、姿态和光度连续性；resize准备新尺寸完整目标及读者，发布后再释放旧尺寸。
- `SurfaceColorState` 在真实模型、地形、影像准备/发布边界维护当前和待发布时间读者；晚到影像collection先完成相应依赖。旧源不借主线程转发。
- `NaturalEnvironment` 仍是原后处理/resize所有者；当前内部AA配置、状态和显式切镜方法尚未开放到主线程协议。没有新的提交队列、呈现驱动或GPU-idle等待。

配置原默认保持Off；TAA需要启用原Cesium或内部UE HDR。兼容显示embedding不是原TAA输入。每个参数的含义和原范围已放在 `AntiAliasingConfiguration.ts` 的类型注释中，校验仅在配置入口。

## 当前测试证明

原配置3项和1个入口补充；原Stage的跨profile/曝光、光照变化、正交平移/roll及方向改变4项规则和1个时间权重补充已移植。原主线程facade的旧回执/初始非默认Off修订测试仍待实际公开入口迁移，不把它们算作通过。

`test:temporalHdr`：实际转交画布、Worker rAF和原Backend提交；原commonHDR/temporal/display原生消费者执行。Cesium平坦颜色中心为[122,172,239,255]，内部UE为[150,193,222,255]；同profile的Off/TAA整张PNG差异均为0。两种TAA各24稳定新submit/24resolve，无新增所属texture/view/group/buffer；commonHDR始终仅1张，UE LUT始终1张。最终资源归零，零非预期WebGPU错误。这是阶段/绑定/颜色与生命周期检查，不是完整模型边缘画质或性能验收。

`test:temporalOwner`：普通Viewer、真实Scene/Resource Workers和真实glTF；测试端仅从独立probe调用生产内部AA配置入口及有限故障注入。模型/HDR并行初始化、TAA启停、两HDR切换（历史id保持）、160×120→192×144→160×120原子resize、关闭后完整PNG恢复、准备失败后重试均通过。24稳定真实提交每帧4个物理pass，无新增所属GPU结构。拒绝提交保持角色/相位；接受后observer失败仍推进一次；下一帧恢复，最终GPU/请求为0。

本候选还实际重跑 `test:ordinaryCesiumHdr`、`test:ordinaryUnrealHdr`、`test:temporalSurface`、`test:temporalResolve`。原22 GPU数值和12项覆盖/曝光补充保持通过。未执行本候选75组全局回归；上一阶段完整回归属于其历史检查点。

## 实际缺陷与修复

**HDR准备早于首个模型程序时，颜色准备请求丢失。** 原生栈明确经过 StaticModelProgram.pipeline → ModelCollection.adoptColorFormat → SurfaceColorState.adopt → NaturalEnvironment.prepareFrame。HDR请求时没有program/promise，原prepareColorFormat直接返回；模型随后按尚未采用的presentation创建程序和draw，HDR采用时访问尚未准备的HDR管线数组，导致真实帧停止。

最小修正在ModelCollection配置准备入口保存一个`_hdrRequested`布尔值。后来创建的程序先完成已请求的HDR原生family，再发布模型draw；不增加逐帧检查、资源队列或空兜底。原生仅presentation/HDR两个物理format family，这不是无界缓存。相同初始化场景修正后通过，既有双HDR和输入回归也通过。

另保留测试夹具问题：新增Camera夹具首次遗漏必填fov；原AA等待助手曾在实际状态仍preparing时返回。修正夹具后，采用显式await原probe回复并逐项检查真实状态；不放宽生产断言，不据此声称产品状态曾成功。原失败、代码身份和运行日志均保留。

## 未完成

1. 主线程公开Off/TAA配置/初始化、requested/active状态、事件、显式切镜和完整Scene协议；原facade回执与非默认Off初始化规格。
2. 完整原静态/运动/反遮挡、两刚体、曝光、日月/大气变化、resize/取消等质量门禁；当前平坦颜色对照不能代替这些。
3. 本候选全局必要门禁、主显示器实际物理分辨率20层初始化/完全就绪静止/移动加载性能，以及14模块总审计。

129层保持停止。没有本轮FPS、CPU/GPU负载、GC长尾或移动设备60FPS结论。源码、失败、回滚基线和实际结果身份见 `artifacts/migration/temporalIntegration/checkpoint/provenance.json`。
# 2026-11-09 后续候选

[TAA/HDR MRT 合并](temporalDisplayFusion.md)已通过有界功能门禁：TAA应用主链4→3个pass，线性历史与最终显示分别保留。正式Worker未替换，性能未验收。本文此前4个pass的记录保持为当时的实际历史结果。

