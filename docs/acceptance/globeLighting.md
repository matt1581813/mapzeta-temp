# 普通地球光照与原后处理八状态验收

日期：2026-10-30。功能切片已完成；最终源码和回归身份由本目录对应的 checkpoint/provenance.json 核验。完整首版迁移继续，不能将本项当作全部模块、TAA 或性能通过。

## 实际完成

- 普通 `Viewer` 的 `globe.enableLighting`，默认 `false`；`globe.configure({enableLighting:true})` 真实准备并采用地球太阳／月光 Lambert 着色。有大气时借用当前 View 所保留的真实透射 T。
- `GlobeSnapshot.enableLighting` 表示请求，`activeLighting` 表示已采用的表面颜色合同，不能把配置命令确认当作已呈现。
- 原 80／128 字节光照布局，共享 Scene/record uniform；原照度、月面视差、椭球法线和预曝光算法，独立于显示曝光。同帧 A/B/A 保留两个不同地址并恢复 A，不覆盖已编码值。
- 物理光照及 UE 的影像使用真实 `rgba8unorm-srgb` 源变体、线性 mipmap 和 linear-lighting 重投影。原始 UNORM 图像保留以精确恢复 Cesium/兼容原色。一个来源共享 HTTP／解码，不因显示切换重新下载。
- `ImagerySurfaceDraw` 在准备期建立对应的来源／材质批次，复用几何、UV、MVP 和已有 draw packet。准备完成的颜色／附件合同在收集本帧 draw list **之前**采用，避免批次数变化后仍编码旧列表。
- 受光关闭 HDR 时也保留原独立 common-HDR／display 两阶段及一个 FP32 scratch。两个无真实消费者的临时浮点兼容 Shader 已安全回收，不留占位分支。
- 真实晚到模型、镜像 winding、fill 到 native 替换、颜色切换、取消、resize、提交前后故障及最终资源退休。

最小 glTF 仍是既有的不透明无贴图 baseColor 显示，**没有新增 PBR 或模型受光**。UE 的模型存储缩放随实际当前颜色合同采用；不能把地球受光开关解释成完整场景材质升级。

## 来源与边界

设计参照 CesiumJS 1.146；计算依赖仍固定 `@cesium/core 0.1.0`。实际迁移代码取旧正式 sourceStore 的 SHA 身份，见 `artifacts/migration/globeLighting/reference/manifest.json`，未使用旧 HEAD 覆盖成果。

`GlobeLightingUniforms` 使用 `UniformPageSet`／`UniformValueHistory` 与原 Backend/FrameTransaction。原 WGSL 只有 group 0 → group 1 的布局适配；检查点脚本逐字核验原方程。没有新 GPU 所有者、补帧计时器、主线程帧 RPC、逐帧参数归一化、GPU idle 等待或无界资源保留。

派生资源至多包含 legacy/linear × native/geographic 四种来源表示；原纹理及派生纹理的实际字节均计入既有空闲缓存，限制为 256 项／64 MiB；数组池继续独立执行其真实页预算。读者先于派生来源和 T 父资源退休，晚到取消必须等待真实原生准备结算后清理。

## 原八状态已恢复

| 顺序 | 原状态名 | 核心断言 |
| --- | --- | --- |
| 1 | forward-off-20-layers | 20 个半透明图层完整发布；不创建后处理计划 |
| 2 | hdr-lighting | 真实受光；单个全尺寸 rgba32float scratch |
| 3 | exposure16 | 曝光改变像素，不重建后处理计划 |
| 4 | solar-disk | 真实历表方向的太阳圆盘可见 |
| 5 | solar-bloom | Bloom 扩大可见范围 |
| 6 | atmosphere | standardEarth/low 真实大气合成 |
| 7 | resized-atmosphere | 80×64 后附件和单个 FP32 scratch 尺寸一致 |
| 8 | atmosphere-color-controls | 白平衡、饱和度、对比度真实改变整图 |

这些是原后处理状态，**不是 MRT 状态**。旧通用 bundle 名 `mrtHardwareWorker` 实际执行 `testPostProcessScene`；独立 MRT 测试在旧 `testSceneMrt.js`，继续单独迁移。

原 96×96、20 层、RGBA(60,120,180,0.5)、layer alpha=0.5、2026-10-21T12:00:00Z 和固定地球／太阳视角已保留。该序列验功能和原断言，不宣称新旧几何下所有图像字节相同。

## 验证结果

- Node 1463／1463；main/render/resource/tests 四环境 strict；三个普通入口，238 个产品输入；Scene19／Resource9。
- 68 组完整浏览器证据核验。每组的结果、实际执行或复用依据及源码／产物 SHA 见 `artifacts/migration/globeLighting/checkpoint/provenance.json`；只有所有现存身份完全一致才复用。
- 原独立 WGSL／原始 f32 UBO 与实际产品光照 packing/history 对照：80／128 字节两种布局，共 192 个 f32 字逐位相同；同帧 A/B/A 地址正确，消费者在提交前退休仍正确。
- 真正 minify 的 512×512 黑白棋盘按独立线性均值比较。期望约 146.1599／255，误差小于 2 字节。另保留早先 256 夹具的各次失败，不能把 256 仍混合 mip0/1 时的差异冒充 512 基线。
- Geographic、WebMercator、混合 × 兼容、Cesium、内部 UE，共九个 20 层数值组合：兼容和 Cesium 最大误差 0 字节，UE 最大误差 1 字节，保留原 2 字节容差。显示切换没有新增 HTTP；关闭受光后整张原色图完全恢复。
- Scene EV15→12 不改变 UE 手动曝光下的完整图像；UE 与 Scene 物理存储曝光相互补偿。
- 各显示模式至少 24 个真实新 submit，无新增稳定 texture/view/bind group/buffer/pipeline 或 writeBuffer；UE 稳定帧不重新生成 LUT。
- 原捕获失败、queue.submit 被拒、提交后观察者失败，实际序号增量分别为 0／0／1；后续完整像素恢复。部分原生创建失败和实际完成后才返回的取消对象，资源计数恢复原值。
- 原色仍绘制时扣留已创建的线性材质、取消受光请求，未错误发布；旧帧继续真实提交，整图恢复。
- 受光状态中新加载 glTF 及镜像数值误差 0；真实扣留 native 地形时有 fill，释放后 fill 为 0、数值仍在原容差内。所有 Viewer 退出前 GPU textures/buffers/registry 与请求所有者归零。

真实命令：`npm test`、`npm run typecheck`、`npm run build`、`npm run test:globeLighting`；完整受影响回归使用 `node artifacts/migration/imageryPersistentCache/runRegressions.mjs artifacts/migration/globeLighting/regressionConfig.json`。最终完整身份由 `captureCheckpoint.mjs` 再次检查，未运行的范围不能由这些小画布推定通过。

## 发现与修复

1. **错误过滤色空间。** UNORM mip 采样以后才做 EOTF，无法恢复正确线性过滤。增加真实 sRGB 来源变体，保留原 HTTP／原始来源和关闭恢复语义；没有放宽原数值门限。旧 UE 测试中“来源集合完全不增”的附带断言相应改成原始身份保留及新增 sRGB 表示有界，原图像／HTTP／几何核心断言保留。
2. **采用时序。** 原先收集 draw 后才采用颜色；真正线性来源可能改变批次数。把完整 ready record 的采用放到原 FramePipeline 的任务／Clock 之后、draw 收集之前；原编码和提交仍归 Backend。
3. **fill/native 包装身份退化。** 新 `SurfacePassBindings` 每次替换 geometry 都创建新 wrapper，原门禁失败。`TileSurfacePublication.prepareDraw` 现在连完整 wrapper 一起借用，在 commit 才更新 pass profile，保留原断言。
4. **扩展夹具收尾超时。** 像素与全部资源归零之后，测试 HTTP 服务关闭仍等待连接。测试收尾先停止接收，再关闭剩余测试连接；新增原生响应账本，一轮 44／44 响应完成。改动仅在测试夹具，未修改产品帧调度。原 180 秒看门狗失败完整保留。

失败及不利证据位于本 feature 的 `.log` 和独立 `browser/*/results.json`；包括早期过滤、协议、绑定身份与夹具收尾失败。没有将未复现或重跑一次通过解释为普遍长尾修复。

## 固化、回收与未完成

完整回滚基线为 `artifacts/migration/ordinaryUnrealHdr/checkpoint/sourceSnapshot/manifest.json`。新检查点、delta、provenance 和 rollback 保存在 `artifacts/migration/globeLighting/checkpoint/`。恢复前比较当前 SHA，保护后续编辑；未初始化 Git，也未修改或替换旧正式 Worker。

安全回收批次 `20261030-133908__shaders`：原路径为 `C:/gitcode/web/mapzeta/src/render/features/postProcess/hdr/shaders/atmospherePhysicalComposite.wgsl` 及 `atmospherePhysicalCompositeHorizon.wgsl`；同盘移动至 `C:/AI/recovery/trash/20261030-133908__shaders/gitcode/web/mapzeta/src/render/features/postProcess/hdr/shaders/`，两文件均校验通过。执行记录为 `artifacts/migration/globeLighting/recycled-unused-compatibility.log`。

尚未完成：独立前向/MRT、实际 motion/reactive 生产、TAA 原恢复／画质门禁，以及当前主屏分辨率 20 层的初始化／完全就绪静止／移动加载性能。太阳月球 Simon1994／IAU2000／TEME 已迁入并消费真实 Scene Clock；EOP/XYS 精密数据加载仍未接入。129 层测试继续停止。
