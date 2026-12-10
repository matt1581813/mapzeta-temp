# 社区 WebGPU 云参考基线

任务修订：`2026-11-12/cloud-fork-reference` revision 1。状态：**参考基线验收通过**，主审已独立复跑 30 项上游测试并核验来源和素材，见[主审记录](../.ai/subagents_tasks/2026-11-12/cloud-fork-reference/review.md)。本批只固定来源、素材、离线场景和真实上游 CPU 测试；MapZeta 尚未接入该云算法。

## 固定来源

- 仓库：`ly05010419/three-geospatial`，提交 `55e36d6f5649c3d110300ec28d5824f8e72a2a78`，tree `50113e8305a2da693cc0704c26ce7321bc6f174c`。
- 本次 GitHub 分支快照只有 `main`，指向上述提交。包 README 的示例链接仍使用 `webgpu-clouds-port`；本批没有切换到该名称或其他来源。
- [sourceManifest.json](../artifacts/migration/cloudForkReference/sourceManifest.json) 逐项记录 118 个原样文件的仓库路径、SHA URL、Git blob、长度与 SHA256，以及 5 个真实素材载荷的 URL、长度与 SHA256。
- [referenceConfig.json](../tools/cloudForkReference/referenceConfig.json) 是可重现的精确下载列表和预算。累计下载 **5,771,521 bytes**，单文件最大 2,097,152 bytes；未下载整仓、历史、模型集合或依赖。
- 根、clouds、core、atmosphere 的 LICENSE 均原样保留在 `reference/`，包括 Shota Matsuda MIT、级联/视锥的 vtHawk MIT 及 atmosphere 许可证中的附加版权条款。fork README 明确 WebGPU 移植并非 Takram 官方发行。
- `D:/three-geospatial/three-geospatial` 的源码及其未提交修改未用作参考；只读取其版本匹配的已安装依赖。旧 Cesium/WebGL 工程未运行、未修改。

## 素材

实际字节均匹配本次固定 tree 中的 Git LFS `oid sha256` 与 `size`。详细布局、编码、采样及许可证据见 [assetManifest.json](../artifacts/migration/cloudForkReference/assetManifest.json)。

| 素材 | 原始文件 | 加载后的形式与用途 |
| --- | --- | --- |
| local_weather | 512×512 RGBA8 PNG，679,653 bytes | 2D 数值纹理；RGBA 对应四层天气。LinearMipmapLinear/Linear，Repeat；需要 2D mip |
| shape | 128×128×128 单通道 uint8，2,097,152 bytes | 原始体素，直接成为 Data3DTexture Red/UnsignedByte；Linear，XYZ Repeat，无 mip |
| shape_detail | 32×32×32 单通道 uint8，32,768 bytes | 原始细节体素；Linear，XYZ Repeat，无 mip |
| turbulence | 128×128 RGBA8 PNG，49,691 bytes | RGB 映射为位移，A 在该路径未使用；2D mip，Repeat |
| STBN | 128×128×64 单通道 uint8，1,048,576 bytes | 原始标量时空噪声；Nearest，XYZ Repeat，无 mip；z 为时间切片 |

`.bin` 无文件头/填充，`offset=x+width*(y+height*z)`。PNG 是二维压缩图片，不能当作原生三维数据。所有纹理在上游按 `NoColorSpace` 作为数值采样；turbulence PNG 自带 sRGB chunk，但加载器明确不做 sRGB 解码。2D Texture 默认 flipY 与真实 WebGPU 上传结果尚未做 GPU 核验。

clouds 素材 URL 固定在上游提交 `45a1c6c1bb9fd38b3680fd120795ff4c32df68ff`；STBN 固定在 `9627216cc50057994c98a2118f3c4a23765d43b9`。未用占位图、随机噪声或重新生成数据替换。

**缺口：**STBN 文件完整可用，但 `apps/data/src/targets/stbn.ts` 只说明由本地 `stbn_scalar_2Dx1Dx1D_128x128x64x1_*.png` 的通道 0 逐层拼接，固定 tree 未包含这些原图或单独许可出处。仓库 MIT 已保留，不能据此宣称其第三方素材再分发许可已核清。无缺失的默认素材字节；STBN 的单独来源/许可仍待补齐。

## 首个原始云体合同

[rawSceneContract.json](../artifacts/migration/cloudForkReference/rawSceneContract.json) 固定全部对照参数。[upstreamDefaults.json](../artifacts/migration/cloudForkReference/upstreamDefaults.json) 来自真实上游类的 CPU 构造与真实天体方向函数，未创建 renderer/GPU。

- 使用 Vanilla 示例相机：ECEF `[4529893.894855564, 2615333.425024031, 3638042.815326614]` m，XYZ 欧拉角 `[0.6423512931563148,-0.2928348796035058,-0.8344824769956042]`，FOV 75°，near 1 m，far 400,000 m。
- 日期固定 `2025-01-01T07:00:00Z`。示例控制器的 `year=2025/dayOfYear=1/timeOfDay=9` 再减 2 小时，也得到该时间；不能忽略每帧 controls 对日期的更新。
- 太阳 ECEF 方向为 `[0.2242703391677732,0.8929558593112737,-0.3902981530717727]`，由固定源码和 astronomy-engine 2.1.19 算出。
- 原样保留四层 CloudLayers.DEFAULT、coverage 0.3、密度/消光、形状重复和相位参数。选 `high`，显式关闭 haze、lightShafts、temporalUpscale；保留 shapeDetail、turbulence、powder、groundBounce 和内部 BSM。Basic 在该提交默认 low，Vanilla 默认 high，两者未混用。
- 固定对照尺寸 1280×720、DPR 1，替代示例依赖窗口的尺寸；零速度、零偏移，不动画。
- 首轮不传 scene depth，无表面几何，不附加表面云影或场景大气合成。坐标仍是 WGS84 ECEF，云/大气底球半径 6,360,000 m、顶球 6,420,000 m、worldToUnit 0.001，correctAltitude=true。
- 输出直接取 `marchNode.getTextureNode('output')` 的线性 RGBA16F；RGB 已含云内部的大气透射/内散射，该部分没有公开关闭开关，必须提供匹配的真实 LUT。Alpha 是 `remapClamp(T,1,minTransmittance)`，不是严格的 `1-T`。
- raw 输出不经过场景 AP、lensFlare、tone mapping 或 dithering，曝光/预曝光为 1。示例展示端 AgX Punchy/曝光 10 只作为展示参数记录。

### 历史与 pass 的精确边界

| 项目 | raw 合同 | 实际入口 |
| --- | --- | --- |
| 云 march | 全分辨率执行；STBN 固定 slice 0、投影抖动 0 | `marchNode.setSize`、`marchNode.update` |
| 内部 BSM | 执行当前帧 march；3 cascades、512²、far 随相机 400 km | `updateShadowMaps`，`dispatchMode:'explicit'` |
| BSM 时间 resolve | 跳过；clear compute 同样不派发 | `shadowNode.temporalPass=false` |
| BSM 随帧抖动 | 单独关闭 | `shadowNode.temporalJitter=false` |
| 云 resolve/history/upscale | 整个 pass 跳过 | 不调用 `CloudsNode.updateBefore` 或 `resolveNode.update` |
| 表面云影、光束 | 不接入 | 不调用表面接收端；不附加 shadowLength 消费者 |

`temporalUpscale=false` 只去掉 4×4 交错采样/上采样。CloudsResolveNode 的对应分支仍读取 historyColor、variance clipping，并以 temporalAlpha=0.1 混合；不能称为 history-free。`CloudsNode.updateBefore` 总会调用云 resolve，不适合直接用来驱动上述 raw 合同。

### raw 驱动尚需实现的最小适配

仅构建 march 输出子图，不会自然调用 `CloudsNode.setup`。其 `updateShadowMapCamera` 依赖 facade setup 捕获的 private context/camera，缺失时会直接返回，级联矩阵可能未更新。

合同已明确一个待实现的参考适配：raw 输出 owner 的合法 `setup(builder)` 中显式调用一次 `cloudsNode.setup(builder)`，丢弃它返回的 resolve 表达式，再返回 march 输出；完成 march/BSM 子图的真实 build 和 LUT readiness 后，依次显式 BSM、march。不能写 private 字段或认为子图 build 已自动完成 facade 初始化。

该 owner 本批未实现、未执行 GPU。下一批捕获前必须证明 facade/march/shadow 使用同一真实 context/camera、级联矩阵已由原算法更新并响应相机变化、提交顺序正确、无 history 采样/resolve 和 GPU-idle 等待。完整验收条件在 JSON 的 `rawOwnerInitialization` 中。

## pass、依赖与移植边界

[passInventory.json](../artifacts/migration/cloudForkReference/passInventory.json) 分开列出 LUT 准备、BSM march/时间 resolve、云 MRT march、云时间 resolve、表面影和最终合成的输入输出与开关。[dependencyGraph.json](../artifacts/migration/cloudForkReference/dependencyGraph.json) 保留 537 条语法 import/re-export 边；它不等于运行期 shader 绑定图。

Vanilla 请求 `maxSampledTexturesPerShaderStage:32`。这是设备 limit 请求；本批未生成 native bind-group layout，未测每个 pass 的真实 sampled texture 数。shape/detail/turbulence、BSM、scene depth、单独 Mie/高阶散射和历史纹理都有实际条件，不能把 32 当成某 pass 的实测绑定数。MapZeta ShaderCompiler 的 sampledTextures 声明元数据也不能代替 TSL runtime 反射。

下一批最小算法文件是 `common/marchClouds/marchBSM/rayIntersections/phaseFunction/structuredSampling/shadowSampling`、云层和 uniform 准备，以及 `CloudsMarchNode/CloudShadowNode` 的真实输入输出规则；需要历史能力时再移植 Resolve、temporalJitter、varianceClipping。原样 Three/TSL 源码依赖 Three runtime 的节点、builder、材质和纹理 owner，不能当 WGSL 直接执行。

适配时保留以下具体边界：

- MapZeta 由唯一 Scene Worker 编码、提交、持有 GPU。Resource 只做字节/CPU工作。现有 arraybuffer fetch 与共享无 body GET Blob 是不同合同，云二进制不能直接假定走 image decode/sharing。
- 现有 Backend 可接收 3D texture/view descriptor；影像 mipmap helper 仅支持 2D 单层，不能直接用于 3D 噪声。上游 3D 噪声无需 mip；只对 2D 天气/扰动准备数值 mip，不先扩造公共纹理池。
- WebGPU NDC z 为 [0,1]；clip y 向上、screen UV y 向下。MapZeta 必须使用 Reverse-Z 和同帧 FrameView/独立 depth coverage；rawDepth=0 不能一概视为背景。上游提供 depth mode 开关，但 depthToViewZ/投影矩阵仍需按真实 MapZeta 约定复核。
- CPU ECEF 保持 Float64，GPU camera/position high/low 分别相减；不能直接复制上游单 f32 camera translation，也不能靠调整密度掩盖坐标误差。
- 上游 Bruneton LUT 参数/纹理布局及 sun/sky radianceToLuminance、luminanceScale 必须先与 MapZeta LUT/颜色域逐项对应；已有 MapZeta 大气能力不自动等价。预曝光只应用一次，raw 对照先固定 1。
- FrameView/同帧纹理借用在 submit/discard 后到期；纹理、绑定、历史 resize/替换按 accepted submit 与设备代际提交/退休。上游在 encode 后立即 swap history 的做法不能直接成为 MapZeta 的成功提交合同。
- Vanilla 的 `queue.onSubmittedWorkDone()` 与 timestamp probes 是示例诊断，不能移入正常帧循环，也不能把它作为新的运行基础。

## 真实验证与重现

工作目录均为 `C:/gitcode/web/mapzeta`，Node 24.15.0，每进程 old-space 上限 2048 MiB。所有脚本显式配置，准备下载顺序执行；Vitest 最多一个 fork。

```powershell
node --max-old-space-size=2048 tools/cloudForkReference/prepareReference.mjs tools/cloudForkReference/referenceConfig.json
node --max-old-space-size=2048 tests/reference/cloudFork/runUpstreamTests.mjs tools/cloudForkReference/runtimeConfig.json .ai/subagents_tasks/2026-11-12/cloud-fork-reference/runs/<run-id>
node --max-old-space-size=2048 tools/cloudForkReference/captureDefaults.mjs tools/cloudForkReference/captureConfig.json
node --max-old-space-size=2048 tools/cloudForkReference/verifyReference.mjs tools/cloudForkReference/referenceConfig.json .ai/subagents_tasks/2026-11-12/cloud-fork-reference/runs/<run-id>/referenceVerification.json
```

先执行测试 runner 生成 `.tmp/.build/cloudForkReference` 的窄 barrel，再执行默认值提取。captureDefaults 使用内存内 Vite SSR/middleware，不监听 HTTP 端口，不开浏览器；真实 renderer/GPU 从未创建。

| 原样上游测试 | 实际数量 | 证明范围 |
| --- | --- | --- |
| CloudLayers / FrustumCorners / CascadedShadowMaps | 3 / 2 / 1 | 间隔组织、视锥、级联 CPU 数学 |
| temporalJitter / shadowLength | 7 / 2 | 抖动计算、TSL 输出类型/合同 |
| uniforms | 2 | 真实 WebGPU uniform 打包与保留 WebGL 打包的值比较 |
| CloudsNode / CloudsResolveNode | 9 / 2 | 节点参数、开关/派发门控及上游 fake renderer 的 clear/history 状态 |
| AtmosphereContext | 2 | 平移参考帧往返与默认高阶散射遮挡设置 |

总计 **9 文件、30 tests**，使用未改动的 `.test.ts` 和原断言。只适配 package resolution，窄 barrel 指向真实固定源码，未复制业务算法；保留上游已有 spies/fake renderer，不把它们视为真实 GPU/视觉验证。[testMapping.json](../artifacts/migration/cloudForkReference/testMapping.json) 记录每项测试名、测试文件身份与 import，runtimeConfig 记录对应真实依赖。

只读复用的精确版本：Three 0.184.0、Vitest 4.1.2、Vite 7.1.5、jsdom 22.1.0、tiny-invariant 1.3.3、float16 3.9.3、astronomy-engine 2.1.19。根依赖和锁未修改；没有安装新依赖。

最终实施证据：`runs/20261112TCloudReference/upstreamBound/`，exit 0，30/30；含 raw stdout/stderr、JSON reporter、命令/版本/适配层哈希。首次 Three 子路径 alias 失败保留于 `upstreamFirst/`；首次 tree 元数据身份失败保留于 `prepareInitial.log`，未删失败记录。

`verifyReference` 真正读取 118 个源码与 5 个载荷，核对 Git blob/SHA256/长度/LFS oid；PNG 另校验 chunk CRC、zlib 解压长度、RGBA8 非交错尺寸与行过滤器；raw 核对体素字节布局长度。它只证明来源和编码事实，不能计入上游算法 tests 或视觉通过。

**未执行：**GPU shader/绑定/上传、raw 参考 owner、LUT GPU 生成、截图比较、性能、浏览器、旧服务、100/129 层测试、MapZeta 全量回归。未实现 MapZeta 云 pass。受保护产品路径的前后 958 文件清单与最终差异报告见任务 runs；无产品路径修改。
