# 普通主线程 TAA 公开接口验收

2026-10-31，北京时间。基线：`artifacts/migration/temporalIntegration/checkpoint/sourceSnapshot/manifest.json`。

**1548/1548 Node、core构建与main/render/resource/tests四环境strict、普通三入口467输入通过；本候选重跑公开入口及六组受影响浏览器门禁。** 接受公开配置、协议与真实Scene生命周期，不宣称完整原画质、全局回归或性能已验收。

## 生产接口与线程边界

- `ViewerOptions.antiAliasingConfiguration`用于初始化；`SceneHandle.antiAliasingConfiguration`是不可变请求，`getAntiAliasingState()`只读主线程缓存。
- `updateAntiAliasingConfiguration(patch)`按发出顺序暂存连续修改，返回命令收据；真实采用由后续`antiAliasingState`的active/status证明。`resetAntiAliasingHistory()`是显式切镜确认，不补帧、不等待GPU、不分配新历史目标。
- `AntiAliasingBinding`关联真实请求/回执，保留非默认Off初始化修订。旧回执不能覆盖新请求；旧成功回执仍可作为后续拒绝的回滚依据。同值失败可重试，普通同值更新不重复发命令。
- Scene协议21、Resource协议9，三入口正常一起构建。Scene Worker保有原NaturalEnvironment/TAA/HDR准备、采用、历史及GPU所有权；主线程没有渲染实现。
- TAA要求启用真实Cesium或内部UE手动SDR HDR，保持各自颜色语义。Off只关闭TAA；关闭HDR前先发Off。联合合同在初始化及实际Worker配置入口检查，不在帧循环复查。
- 周期`frameTasks`和无关控制回执不携带AA配置；主线程把已解码状态接入新快照根，不重复克隆或归一化。状态变化才发AA事件。过时失败被过滤；实际准备失败非fatal，保留旧场景和输入。

参数、默认值、单位、范围与调用示例见[公开API](../publicApi.md)。没有新增帧驱动、无界队列、GPU-idle等待或旧正式Worker替换。

## 实际验证

1. 原facade旧回执/重复Off、四种非默认Off初始化规格适配真实`AntiAliasingBinding`；补充拒绝回滚、同值失败重试、连续patch、非法参数/profile与显式reset，共5项。状态协议另2项验证requested/active与外部输入拒绝。
2. `npm run test:temporalFacade`使用普通构建main/Scene/Resource执行公开接口；第二组使用同一生产Scene加有限故障/历史探针，无替身渲染。四组原非默认Off初始化后立即更新TAA，实际修订1→2，无旧事件覆盖。
3. 真实glTF、默认Off空场景GPU资源0、连续patch、准备/就绪、两个HDR切换、暂停显式reset无新增帧/资源、resize和Off后整张PNG完全恢复通过。
4. 稳定窗口继续真实提交，AA消息/重复命令/帧通知AA负载均为0，缓存AA身份不变。准备失败保留HDR/Off画面，同值调用实际发送新请求并恢复；关闭句柄拒绝操作，最终探针GPU/请求为0，零非预期WebGPU错误。
5. 本候选重跑`test:ordinaryCesiumHdr`、`test:ordinaryUnrealHdr`、`test:temporalSurface`、`test:temporalResolve`、`test:temporalHdr`、`test:temporalOwner`。原22颜色数值、覆盖/曝光补充、内部提交/resize/取消断言保持通过。

源码SHA、结果与回滚差异见`artifacts/migration/temporalFacade/checkpoint/provenance.json`。同目录上一级保存`strict-checkpoint.log`、`unit-checkpoint.log`、`build-checkpoint.log`、`browser-checkpoint.log`及六项regression日志。

## 保留的失败与修正

`browser-first.log`捕获缓存身份失败：帧通知已省略AA，但无关任务注册回执仍带新AA状态，替换稳定缓存。修正为仅initialize/configureAA/resetAA/inspect四种明确操作带AA，原断言不变，整个公开门禁重新通过。`unit-binding-first.log`保留旧Scene20硬编码断言失败；版本断言按真实Scene21更新，Resource版本独立。

## 未完成

- 完整原静态/运动/反遮挡/双刚体/环境变化画质；当前小画布功能截图不能代替4倍真实Off参考与原门限。
- 本候选全部必要全局门禁，主屏实际物理分辨率20层初始化/完全就绪静止/移动加载性能，14模块总审计。
- 129层保持停止；没有本轮FPS、GPU/CPU负载或GC长尾结论。
