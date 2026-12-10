# 同帧深度与视角输入验收

2026-10-29。状态：本功能已验收，普通Scene已接通；完整大气/双HDR/TAA及首版整体验收仍在迁移。

## 实现与合同

- `pipeline/contracts/FrameView.ts`定义实际Camera复用数值容器和活动事务内的`SceneFrameInputs`借用。Camera保留原CameraFrameView类型别名；FramePipeline直接把同一帧的frameView传给Backend。
- `WebGPUBackend.currentFrameInputs`只在实际draw事务内可读，引用同一份draw/view/depth记录；实际深度Pass编码后才置depthEncoded。提交或丢弃后借用清除，不是可异步保留的历史。新帧不调用captureDepthSnapshot、不克隆矩阵、不做配置校验/JSON key或主线程RPC。
- `prepareIndexedDepth(owner)`复用原独立owner寿命，现返回按实际attachment生成的缓存不可变`SceneDepthSnapshot`。格式depth32float、sampleCount=1，支持渲染/采样/读回；重复准备不创建新的真实性证书。`isSceneDepthSnapshot`在准备/发布边界按本Backend当前真实身份判断，复制对象、resize旧资源及失效设备均不通过。
- 存在实际深度owner时，空draw帧也在同一个表面Pass里清深度0；隐藏/移除物体不会让后续消费者继续读旧遮挡。未引入第二个清屏Pass。
- resize先完整分配新depth/view，再改变画布和退休旧parent。真实view创建失败保留旧资源/尺寸；Runtime在该接口失败边界恢复Camera原尺寸和pixelRatio。Camera修订号可能因准备与恢复前进，不能把本项说成所有修订号不变。
- 共享`sceneDepthReconstruction.wgsl`来自正式sourceStore，去除文件末尾空白后的正文逐字相同；不可变源码元数据由现有ShaderSource/Compiler和模块缓存承接。透视无限远与正交有限far语义、物理顶左viewport、[0,1]深度及coverage要求均保留。

当前Scene深度来自真实地球/模型几何。未来若增加DepthPlane等代理深度，消费者仍须区分来源；代理重建值不能冒充真实地形高度。这个输入服务未提供完整全场景coverage/motion producer。

## 原断言与适配

来源及完整原spec：`artifacts/migration/sceneDepthInputs/reference/manifest.json`。冻结正式Backend与原深度库工厂；独立执行工厂得到原WGSL正文。

原4组DepthReconstruction断言已迁：不可变来源/现有准备缓存、非对称透视独立frustum-ray参考、透视infinity与正交finite-far、viewport/大ECEF位移不改变投影。使用MapZeta现有最终stage Source/Compiler替代旧库注册器；实际原生模块身份复用在GPU消费者验证。另有3项真实FramePipeline/Scene/Camera单元，验证当前view直接传递、240帧不调用不可变快照捕获、失败不推进场景完成。

未运行完整原WebGPURenderBackendSpec或实际物理device-loss重建套件，不把本次逻辑device-generation失效检查说成设备重建恢复。

## 实际结果

| 项目 | 结果 |
| --- | --- |
| Node | **1349/1349**，零fail/cancelled/skipped；新增4项原重建组+3项帧输入 |
| strict/构建 | 四环境通过；普通三入口147产品输入；Scene14/Resource9不变 |
| 浏览器 | **52组有效证据**，本候选50组执行、2组全部source/output SHA相同复用 |
| 普通生产链 | 主入口Viewer→真实Scene Runtime/FramePipeline→原Box glTF及实际Resource Worker→真实rAF/Backend光栅深度；GPU探针仅在source-built测试Worker |
| 初始透视 | 相机Z=10、Box前面Z=1，实际depth≈0.111111112，重建eye Z=-9 |
| 相机移动 | 相机Z=8，实际depth≈0.142857149，重建eye Z=-7；viewRevision前进 |
| 正交 | near=1/far=1000，实际depth≈0.993993998，重建eye Z=-7 |
| 隐藏/移除 | draws=0时实际采样depth=0，covered=false重建无效；恢复模型后仍正确-7 |
| 稳定身份 | 12个主任务间隔内snapshot/原生group身份稳定；native Shader handle确实复用；frame input始终同一对象 |
| 失败resize | 真实view创建注入失败；旧32×24画布/相机aspect/深度generation保留，继续重建-7 |
| 成功resize/DPR | CSS40×20、DPR1.5，实际60×30；旧snapshot失效，generation1→2，同帧重建仍-7 |
| 提交失败/恢复 | 原native submit注入失败，接受序号136→136，事务/借用清除；恢复原rAF后重建正确 |
| 失效owner | 已有缓存深度时逻辑device-generation失效，借用入口拒绝inactive，旧证书不再有效 |
| 退出 | buffers/textures/registry均0，错误0；普通场景已接受帧序号达到150后销毁 |

GPU采样和重建发生在同一个原encoder内，追加在实际表面Pass之后；证据提交序号在queue.submit接受后立即捕获，未用稍后mapAsync完成时的较新序号替代。

正交rawDepth=0且covered=true另有命名清楚的**数值库输入**用例，重建finite far=-1000；该例显式覆盖raw输入，记录中仍保存实际Box采样值作为来源。它不是伪造Scene画面或coverage producer。其余几何样本都使用实际textureLoad深度。

提交失败检查使用暂停后的单次故障事务，输入是测试已观察的真实模型draw引用，失败未提交；该次不计普通rAF/FPS。正常恢复来自原Worker rAF。最终逻辑设备失效检查后直接清理，不声称继续在失效设备渲染。

## 命令、来源与失败留存

```powershell
npm test
npm run typecheck
npm run build
npm run test:sceneDepthInputs
node artifacts/migration/imageryPersistentCache/runRegressions.mjs artifacts/migration/sceneDepthInputs/regressionConfig.json
node artifacts/migration/sceneDepthInputs/captureCheckpoint.mjs artifacts/migration/sceneDepthInputs/captureConfig.json
```

本阶段单元`unit-final.log`，strict`typecheck-stale-owner.log`，构建`build-stale-owner.log`，全部门禁`regressionResults.json`和`identityPreflight.json`。复用组为drawBindings和publicationQueue；其余50组都在本候选执行，恢复调度日志的49计数另加已执行native门禁，不称52组全部重跑。

最终原生结果：`artifacts/migration/sceneDepthInputs/browser/2026-10-29T09-22-10-286Z/results.json`，带ordinary/functional全部现存源码、产物、页面/Box/lock身份。完整sourceSnapshot、workspaceDelta、构建/原始来源/失败SHA、原生事实和未执行rollback在本阶段`checkpoint/`，入口`currentState.json`。

保留缺实现失败；首次strict发现固定core类型禁止直接写Matrix4索引，测试改用原Matrix4.setTranslation API，数值断言不变；首次原生测试因探针WGSL字段名meta是保留字而失败，原编译诊断确实传到主线程，修正测试字段后继续。失败原文和结果均保留。后续也修正诊断中的提交序号捕获时机，并补齐cached depth的失效设备入口检查，最终按新身份重新回归。

## 尚未完成

真实大气/天体、双HDR/TAA消费者，全场景coverage/motion/历史及MRT组合、主显示器物理分辨率20层初始化/完全就绪静止/移动加载性能仍待迁移。本例32×24及60×30是功能画布，没有本阶段FPS、CPU/GPU/GC或长尾结论。129层继续停止；没有初始化Git、提交、替换旧正式Worker或执行回滚。
