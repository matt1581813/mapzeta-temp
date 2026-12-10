# 前向/MRT 材质检查验收

2026-10-30。从普通 Scene 精密参考系的 2729 文件检查点继续。**1498/1498 Node、core 构建及四环境 strict、普通三入口 432 输入、72 组浏览器门禁通过：69 组本轮实际执行，3 组逐项核对相同源码/输出 SHA 后复用。** Scene20/Resource9 不变。

## 已实现范围

原 `SceneWebGPUMrtDebugStage` 的地理定位材质平面及全部原 `testSceneMrt`/Operations/Forward 断言已接回 MapZeta。该平面验证附件写入、运动和检查显示；完整场景材质 GBuffer、延迟光照和真实表面 motion/reactive 继续迁移。

| 文件 | 职责 |
| --- | --- |
| `src/render/features/gbufferDebug/GBufferDebugStage.ts` | 原材质平面、三条准备好的管线、五色/深度管理器、实际前向/MRT 帧图、读者/父纹理生命周期 |
| `src/render/features/gbufferDebug/GBufferDebugView.ts` | 固定数值工作区、CPU 双精度矩阵、当前/上一成功提交的相机高低位和历史发布 |
| 同目录 `shaders/` | parameters、geometry、material、forward、inspection 五份 WGSL；保留原材质、sRGB、oct normal 和 UV motion 公式 |
| `src/render/pipeline/contracts/SceneFrameEffect.ts` | 新增独立本地 `SceneFrameInspection` 借用接口，保留已有环境/HDR effect |
| `src/render/gpu/WebGPUBackend.ts` | 已有 display 后可选编码检查消费者；实际 submit/discard 后结算历史，清掉当前帧借用 |

消费者显式安装，正常 Worker 不加载调试 Shader 或资源。普通构建仍是原三个入口；432 输入中没有 `gbufferDebug`。消费者使用原 Backend/Camera/Shader/布局/管线/绑定/uniform 页/FrameGraph/FrameTransaction，不创建第二个 GPU 所有者或提交循环。

物理成本为：未安装零额外 pass；安装后前向检查 1 个 pass，MRT 检查 2 个 pass，分别完成五附件写入和依赖其结果的显示。正常场景和原环境/HDR 仍由自己的 pass 编码。三个检查阶段归入已有 forwardOpaque/gBuffer/displayOutput 语义，不增加占位语义角色。

## 精度与布局

- CPU 模型、视角和矩阵直接使用本地 `@cesium/core@0.1.0-mapzeta.2` 的双精度原类型；本切片没有修改计算包。
- GPU current/previous 分别使用真实 Camera high/low，对平面的固定 anchor high/low 分别相减再相加。固定模型的 anchor 可以共用；上一成功提交的 Camera 半值和矩阵独立持有。不会保留可变的 FrameView。
- WGSL 数值块由原 144 bytes 适配为 368 bytes；动态地址按设备 alignment 分配。位置 Shader 不再执行原 GL clip 深度映射，直接消费原生 Reverse-Z。
- 沿用已验收 GBufferManager：`rgba8unorm-srgb` base/AO、`rg16float` normal、`rgba8unorm` material、`rgba16float` emissive、必需 `rg16float` motion，加 `depth32float`。颜色附件配额 32 B/sample；六纹理存储估计 28 B/pixel，两个数值含义不同。
- 原正交 normal-Z 深度期望按用户约定变为 `1-(1000000-100)/(4000000-100)`，原 `1e-5` 容差保留；深度拒绝由 clear0 改为 Reverse-Z clear1。其余材质、motion、像素及资源门限不放宽。

## 测试与实际结果

入口为 `npm run test:mrtInspection`，页面为 `tests/browser/mrtInspection/index.html` 和 `viewer.html`。前者使用真正转移的 canvas 做原数值/像素/生命周期门禁；后者调用普通 Viewer 和真实 Scene/Resource Worker。旧引擎没有作为隐藏执行后端。

原核心断言包括五目标值、精确 material ID7、首帧/静止 motion0、相机左右符号/数值、失败不推进历史、正交移动/切换、12 次路径/通道切换不重建、六纹理原子 resize、第三纹理失败保留、前向/MRT 底色精确 RGBA 相等、独立 RGB blend/保护 AO 与其他目标、真正 RenderBundle/直接编码逐 byte 相等、深度拒绝和四附件无隐式深度。

新增实际 native 门禁覆盖显示读者失败、迟到 native 取消、pending resize 回到 current、路径切换失败后重试和已接受提交后的 observer 错误。总计 18 项 native 命名门禁；另有 6 项 CPU 历史/复用规格。

最终硬件为 **NVIDIA/Lovelace**，实际 granted limits 为 8 个颜色附件、32 B/sample。24 个稳定新提交期间：textures 32→32、views 32→32、groups 10→10、pipelines 4→4、writeBuffer 27→27，提交 35→59。这里的创建计数包含前面的失败候选/测试 overlay，并非每帧数量；最后 textures/buffers/registry 全零。

普通透明影像夹具保留原 `rgba(60,120,180,0.5)`、20 层、各层 alpha0.5、Geographic/maxLevel0。两个实际发布地形记录各持有全部20层并完成覆盖；静止新提交 30→76，移动后86。原兼容显示、Cesium HDR、内部 UE HDR 的六通道均可切换；撤销检查后，三种模式各自的**完整 PNG SHA 完全恢复**，资源数回到各自进入前水平，环境 effect 身份保持。最终原资源与请求账本为零。

这是小尺寸离线功能门禁，不是主屏性能结论；没有运行 129 层或新增十分钟长测。

## 本轮捕获并修正的问题

1. **正交运动被错误重置。** 原 Cesium 平移也会调整正交宽度；新适配最初把所有 projectionRevision 当作切镜，使期望约0.009132的 motion 变成0。改为投影类型、路径或 extent 真正切换时重置；普通宽度变化继续计算运动。原容差不变。
2. **失败路径的模式状态过早采用。** 编码阶段更新 mode 后，失败重试会误以为路径没变，产生约0.007996的 motion。现在独立保存已成功提交的模式，重试仍保持零历史；已实际接受的提交即使 observer 抛错也会正确发布。
3. 两个测试适配问题单独记录：原生 map buffer 只能获取一次相同映射区间；测试最终消息不能投给正式 Scene 协议解析器。只修测试代码。
4. 普通 UE 的物理相机默认可以把单位范围的无光照夹具压成黑色，恰好与 Reverse-Z 远深度显示相同。原失败保留；这项恢复测试显式采用 `physicalCamera:false, compensation:0` 的单位曝光，不修改产品默认值，也不删除图像差异断言。

缺实现失败、上述不利样本和所有尝试保存在 `artifacts/migration/mrtInspection/`。原测试、辅助文件和实现 SHA 见 `reference/manifest.json`。最终完整门禁为 `browser/2026-10-30T11-03-42-703Z/results.json`；回归账本为 `regressions/results.json`，其余为 `unit-final.log`、`typecheck-final.log`、`build-final.log`。

## 检查点与后续

[检查点](../../artifacts/migration/mrtInspection/checkpoint/provenance.json)绑定完整源码、工作区差异、失败记录、当前普通和专用 Worker 身份、原来源及回滚方法。未操作旧正式 Worker，未初始化 Git、提交或推送；未创建代理，未删除文件。

下一项是普通地形/模型的真实 motion、有效性/reactive 和提交后历史，再接回原 TAA 的 Cesium/内部 UE 两条 HDR 门禁。原后处理八状态已由 globeLighting 切片独立验收；不要将该八状态误记为另一套未执行的 MRT 八状态。最后仍须主屏物理分辨率下的20层初始化/完全就绪静止/移动加载性能及14模块缺口审计。
