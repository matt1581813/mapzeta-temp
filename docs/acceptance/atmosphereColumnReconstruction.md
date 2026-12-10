# 地面大气采样方格修正

2026-11-07：已确认本视角physicalColumn双线性插值造成规则梯度折点，替换为保单调PCHIP重建并重建正式三入口。针对性技术验收通过。用户核对新旧截图来源后明确“这里就可以过了”，并授权“固化到正式的worker里面去”：当前LOW/standard/high、UE HDR＋TAA的大气方格视觉修正验收通过，保留PCHIP和原强度蓝噪声组合；完整移动长尾和其他设备验证不在本次视觉验收范围。

## 根因与实测

真实链路：地表深度重建 → `atm_sceneAerialResolved` → 到达地面边界 → `atm_physicalColumnSample` → 大气HDR合成 → TAA → UE Film/LUT → 8位呈现。此前仅检查浮点颜色每像素不同，过强排除了上游采样网格；数值连续并不代表梯度连续。

2560宽/128列的端点对齐网格间距约20.1575px，强折点在x846、866、886/887、906/907等节点。真实分支标记证明固定暗部掩膜中8710/8710像素均有有效覆盖、相交地面且直接返回physicalColumn端点。8位量化损失也真实存在，不能将它当作排除上游网格的依据。

唯一Scene、原算法→候选→候选蓝噪声→真实分支标记→恢复；20层Esri/alpha0.5/standard/UE HDR/TAA/EV10014，105E/25N/1万公里向下、固定2026-10-21时钟，实际2560×1440/240Hz。ROI x780/y560/160×160，所有方案共用baseline显示亮度1～40码掩膜。蓝通道相对二阶差分，接近X节点<1.5px与远离节点>3px分别统计：

| 方案 | 节点附近均值 | 节点/格内比 | Film后节点/格内比 | 提交FPS | 整卡GPU均值 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 双线性，无抖动 | 0.0129555 | 58.260 | 4.903 | 240.00 | 45.50% |
| PCHIP，无抖动 | 0.00205486 | 1.049 | 1.006 | 239.60 | 51.12% |
| PCHIP，原强度蓝噪声 | 0.00205459 | 1.049 | 1.006 | 239.51 | 52.47% |
| 恢复双线性 | 0.0129552 | 58.015 | 4.902 | 240.00 | 44.94% |

节点附近折点下降84.139%，恢复/基线=0.999973。候选格内曲率增加，因为曲率从边界脉冲变为平滑曲线；84%不是主观画质分数。每状态仅10秒，GPU为整卡负载，含外部应用及诊断均匀分支；这不是GPU时间戳或正式移动/长尾验收。整卡显存6125～6162MiB不能当作引擎独占显存。

## 产品改动

只改`src/render/features/environment/atmosphere/shaders/groundBoundarySampling.wgsl`：逐轴Hermite，节点导数用保单调加权调和平均；相邻格子共享导数。Y使用每列地平线warp后的真实screen间距，X保留原端点网格。极值/平台处零导数和图像边缘单侧割线是数学边界，不是重复参数校验。

不加radiance floor、log映射或全屏模糊；保留地面截断、末格光学深度、AP体、积分、纹理格式/尺寸、alpha/透射率单位。不增Pass、纹理、绑定组、CPU容器或调度。最坏纹理读取4→16并增加ALU，有实际成本。蓝噪声默认强度仍为1。

## 执行与结果

全部Node使用`NODE_OPTIONS=--max-old-space-size=2048`。诊断入口GPU32%，功能门禁入口GPU5%。没有追加100/129层或长测。

- `node tools/runUnrealNativeDitherComparison.mjs tools/atmosphereColumnReconstructionConfig.json`：独立预算1/1 completed；真实Worker rAF/submit/compositor，同帧FP32保存，0错误，正常销毁textures/buffers/registry=0。
- `node tools/analyzeAtmosphereColumnReconstruction.mjs tools/atmosphereColumnReconstructionConfig.json`：共同掩膜、逐列、真实分支和恢复指标保存；不启动浏览器。
- `node tools/typecheck.mjs tools/projectConfig.json`：strict4通过。`node tools/build.mjs tools/projectConfig.json`：469输入、三个隔离入口完成。
- `node tools/runAtmosphereViewAcceptance.mjs tools/projectConfig.json`：原物理数值、低/高档、正交/透视/resize、取消、提交失败恢复、稳定资源和最终归零通过。新增实际产品WGSL：4种解析纹理/warp×923查询，非有限0、越[0,1]0；仿射误差1.24118e-7、节点误差8.94070e-8、跨节点差分斜率变化0.06740，均通过预先冻结门限。解析纹理为独立数值夹具，不代替真实场景。
- `node tools/runAtmosphereHdrCompositionAcceptance.mjs tools/projectConfig.json`：standard/high各18项旧参考全部相同；UNORM、稳定资源、失败恢复/取消和最终归零通过，原断言未变。只证明原门禁覆盖场景未受影响，不等于覆盖所有地面视角。

全套CPU/全部浏览器回归、完整移动长尾、其他设备未重跑，不将历史通过计成本轮通过。本次主观画质验收已关闭；M14.5整体性能仍按其独立验收线推进。

## 证据与回滚

证据根目录`artifacts/migration/atmosphereColumnReconstruction/`。run为`runs/2026-11-07T10-48-25-402Z/`，保留PNG、各状态linear/display FP32、`gridAnalysis.json`、源码/构建manifest/sourceStore和结果。`labeledComparison.png`从左到右为原版无抖动、候选无抖动、候选原蓝噪声，同一420×580区域，无缩放/提亮/模糊；全分辨率候选为`cubicBlue.png`。截图来自隔离诊断，正式采用同一采样算法，未再跑正式截图。

View门禁：`artifacts/migration/atmosphereView/browser/2026-11-07T10-57-35-560Z/results.json`；HDR门禁：`artifacts/migration/atmosphereHdrComposition/browser/2026-11-07T10-59-15-954Z/results.json`。

`baselineGroundBoundarySampling.wgsl`、`product.patch`和`productSourceDelta.json`保留原文件及最小差异：前SHA `c0406c2167c488235aaeba93f6bb5d92efd8e11e80362618d0920d8412f04db3`，后SHA `15d057e5a79d48321256088a2ebad1f44c175edf25d29f8b7aa2263f5a827a51`。`integrationManifest.json`及`integrationSourceStore/`保存落地身份。实验后工具新增显式`columnBaseline`参数，使产品升级后仍可重建原双线性；实际已执行的原配置/脚本由run内manifest/sourceStore保留。

回滚先核对当前SHA，用apply_patch恢复保存的原文件并重建三入口，不覆盖后续用户修改。未删除、初始化Git、提交、推送或修改旧Cesium工程。

## 用户验收与正式Worker固化

用户接受的是19:34正式构建截图：见`artifacts/migration/atmosphereQualityGpu/runs/2026-11-07T11-34-05-570Z/`。该轮确实加载`/dist/workers/sceneWorker.js`及Resource Worker，三档都为实际UE HDR ready、TAA ready；同视角静止/小角度运动各10秒，三档239～240提交FPS、整卡GPU约39%/43%/48%，恢复正常、0错误且两Worker正常关闭。不是仅对隔离候选截图验收。

标箭头的差图已像素匹配到15:53修复前图片，双方HDR/TAA/相机/环境参数相同；来源解释见`artifacts/migration/screenshotProvenance/results.md`。旧实验结果和拒绝记录保留，不追溯改为通过。

固化产物为默认Viewer加载的`dist/workers/sceneWorker.js`，同步项目规定的main/Scene/Resource三入口构建。显存尺寸、质量档位、噪声强度和现有帧调度维持已验收配置。核对所有正式源码/产物SHA与已测19:34版本，排除测试诊断分支进入默认Worker；记录在`artifacts/migration/atmosphereFormalWorkerFreeze/manifest.json`。已消费的质量、插值和历史测试预算全部保持终态，不再追加本项长测。
