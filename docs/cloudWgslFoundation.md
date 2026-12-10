# 云采样与光学厚度 WGSL 基础

任务：`2026-11-12/cloud-wgsl-foundation` revision **3**。

当前状态：**本批基础模块验收通过**，见[独立主审记录](../.ai/subagents_tasks/2026-11-12/cloud-wgsl-foundation/review.md)。第 4 次有界原生启动的数值/稳定帧整组通过后停止重跑整组；按修订 3 只补了 1 次准确的 nearest-sampler 失败释放验证，也已通过，预算合计 **5/6**，全部停止。首次 GPU 69% 与中途 66% 的门槛拒绝均保留，未绕过负载门槛。该结果仅验收下面的采样/介质/光学厚度基础，完整可见云与普通 Viewer 接入尚未完成。

## 本批模块

| 文件/API | 实际职责 |
| --- | --- |
| `CloudParameters.ts` / `captureCloudParameters` | 固定四层的入口捕获、原层间隔/有效高度和 uniform 数值；24 vec4/384 bytes 的 MapZeta 原生 ABI，逐行含义、默认值、单位写在源码邻近注释 |
| `CloudTextureSet.create` | 借用已准备的 weather/turbulence ImageBitmap 与三个 X-major uint8 volume；创建稳定 native textures/views/samplers，3D 无 mip，2D 复用现有数值 mip generator |
| `CloudTextureSet.encodeMipmaps/settlePreparation/destroy` | 编码进调用者 encoder；仅 accepted submit 提交 mip 就绪，discard 可重试；由已有 Backend 退休父资源 |
| `CloudKernel.prepare/configure/encode/destroy` | 使用原 ShaderSource/ShaderCompiler/PipelineCompiler/BindGroupCache 与四组 ABI；消费预备 input/output buffer，配置变化时上传，稳定 encode 无参数上传或资源准备 |
| `shaders/cloudSampling.wgsl` | STBN load、cube-sphere UV、weather、layer density、media 与明确的 high/low 相对减法 |
| `shaders/cloudRayIntersections.wgsl` | 原逐 lane discriminant mask、地面/云壳/影长/haze 距离分支 |
| `shaders/cloudOpticalDepth.wgsl` | 原 `createMarchOpticalDepth` 的步长增长、累计 extinction 和 rayDistance；零迭代仍为 **0.5/0** |

这些模块尚未导入普通 Viewer、SceneWorkerRuntime 或正式 Worker。没有新增公共配置/协议，没有创建独立产品 GPUDevice、finish/submit 循环或 GPU-idle 等待。`configure` 在帧间采用一次新捕获；一个 uniform 地址不是同一帧多份参数版本。

纹理集不下载、不另建解码链、不关闭调用者 bitmap。调用者沿已有资源入口用 `premultiplyAlpha:false`、`skipColorSpaceConversion:true` 和明确 flipY 准备；纹理集借用到 create 成功/失败结算后，调用者负责 close。测试 loader 仅提供 fixture 准备，不声称验证真实 Resource Worker 下载链。参考 Texture 显式 `flipY=false`，因为 fixture bitmap 已翻转一次；候选也不二次翻转。

## 来源和数值参考

源提交保持 `55e36d6f5649c3d110300ec28d5824f8e72a2a78`。上一批 `cloudForkReference` 的源码、素材和证据保持只读。

本批参考 Worker 直接导入实际固定 `common.ts`、`rayIntersections.ts`、`marchClouds.ts:createMarchOpticalDepth`，通过 **Three 0.184.0 TSL → WebGPURenderer compute → 原生 WGSL**。没有复制候选 WGSL/CPU 算法充当 oracle。`getSTBN` 使用的 screenCoordinate 是 fragment builtin；本批唯一 stage 适配把 compute 的 frag-coordinate 映射到 query/globalInvocationID.xy，原 modulo/textureLoad 不变。

静态连接还要求 `STBNTextureNode`。按任务修订 2，只下载同 SHA 的 **1805 bytes**；constants/STBNLoader 从旧参考原样复制。3 文件逐个通过既有 tree 的 blob/长度/SHA256 校验；源清单与 MIT 原文位于 `tests/fixtures/cloudWgslFoundation/referenceDependencies/`。`.ts.source` 后缀只用于避开根 `tests/**/*.ts` 扫描，内容未改，esbuild 按 TypeScript 加载。STBN 入口固定 128×128×64，与原 modulo/load 合同一致；解析小体素的 nearest probe 采样 shape。没有安装依赖。

最终参考 bundle 记录 **86 个输入**；候选 bundle 记录 **240 个输入**，构建工具拒绝 Three/旧参考进入候选执行图。首轮无效的独立 src builder 导入曾导致 337 输入；已改为包装实际 `renderer.backend.createNodeBuilder` 返回的真实实例。完整身份见 `artifacts/migration/cloudWgslFoundation/referenceBuild.json`、`candidateBuild.json`。

## 已执行结果

- **3 项实际 CPU 测试通过**：调用真实原 CloudLayers/uniform 准备与生产 capture 比较，含默认四层、原 intervals/intersection/union 断言、自定义负高度位置、height=0 的 shadow 层和入口捕获。
- **四工程 TypeScript 检查通过**：main/render/resource/tests，直接调用各 tsconfig 的 tsc；日志在本批 artifacts。
- **参考和候选隔离构建通过**；JS 入口语法检查通过。
- **第 4 次原生通过**：真实原 TSL 生成的 WGSL 与候选的 **93,144 个有限输出最大绝对差 0**，**6,696 项非有限分类一致**。比较经过 Float32→JS/JSON，不是原始 GPU buffer 字节比较，不证明 -0 或 NaN payload 一致。
- 实际 NVIDIA/Lovelace 适配器，reference/candidate/page 错误均 **0**；解析体素/非对称像素/mip、原 STBN byte/slice、零迭代 0.5/0、距离 lane mask 和独立 high/low 相对差通过。
- 32 次 Worker rAF 的实际 Backend.draw：新 accepted submit **+32**、真实 canvas borrow **+32**，texture/view/group/write 增量均 **0**。它是 transferred-canvas Backend Worker 功能夹具，未验收普通 SceneWorkerRuntime/Viewer 云集成。
- 第 4 轮的 native pipeline 完成后取消、全局第 2 次 sampler 工厂失败、测试注入 queue.submit 拒绝、mip discard/重试、active-frame 内释放通过；最终 textures/buffers/registry 均 **0**。全局第 2 次实际是 repeat-linear 之前，不能据此宣称覆盖第二个 repeat-nearest 失败；准确分支已由下面的第 5 轮单独补证。没有把测试注入拒绝描述为硬件自然故障。

完整通过证据：`artifacts/migration/cloudWgslFoundation/native/2026-11-12T06-58-10-260Z/`。启动前封存 332 项来源/输入/bundle 身份，实际源 bytes 在本批 sourceStore；同轮 inputSnapshots 保存执行 bundle、runner/config/scenarios/packed input，源身份不依赖可变 stage。

首次参考静态连接因缺少 `stbn` 导出失败，原输出保留在 `referenceBuild.log`；按修订 2 补齐固定源码后通过。主审在 GPU 前指出并已修正：参考 double-flip、第二 sampler 创建失败时的第一个 sampler 归属、零高 shadow/负 altitude 的原高度合同、四组 pipeline ABI、compute descriptor 的稳定分配，以及候选夹具的真实 transferred-canvas draw 路径。没有修改原算法或放宽已观察结果的阈值。

失败原生轮次全部保留：

1. `06-34-18-043Z`：补丁作用于另一个 builder 类，参考 shader 的 fragCoord 未定义，24 个连锁原生错误；oracle 无效，候选无错误也不能计为数值通过。
2. `06-35-55-064Z`：真实 builder 适配后，原 160 点的有限值差 0/非有限分类一致；轴向点使积分取样 UV 几乎固定，coverage0.3 的非零积分覆盖不足，整体失败。
3. `06-55-56-023Z`：保留原 160，再追加 160 非轴向/下层多步样例；shadow 批次已有 23 个非零多步 tau，但独立 c.xy 的逐级 media 仍未覆盖非零，整体失败。
4. `06-58-10-260Z`：只对追加 160 的 weather/media probe 使用实际 getGlobeUv(position)，原 160 与直接 2D mip probe 不变，全部条件通过。生产算法、密度、门限、packed 输入未改。原 160 数值与第 2/3 轮一致，审计在 `native4OriginalPrefixAudit.json`。

前两轮 stage 曾被后续构建覆盖；已按明确旧改动确定性重建其 4 个 bundle、各 runner/config，SHA 均与旧 run 完全匹配，保存于各轮 `recoveredSources/` 并明确标为重建验证，未冒充预先封存。第 3/4 轮在启动前直接封存。一次恢复工具的 Windows 路径匹配失败亦保留在 `sourceRecovery.log`，修正后验证成功。

修订 3 的第 5 次原生只执行资源准备失败：`native/2026-11-12T07-12-07-872Z/`。真实顺序是 clamp/linear（id 3）→repeat/linear（id 12，创建后 live=true）→repeat/nearest（按 descriptor 准确注入）。实际 release 调用包含 id 3、id 12；id 12 随后 live=false、native reference 清空。准备前/失败后/Backend 销毁后 texture、buffer、registry 均 0，native/page 错误 0。该轮启动前封存 237 项来源；未运行参考 oracle、320 矩阵或 32 帧窗口，未改变产品代码或第 4 轮数值。

首次调用已有 `tools/typecheck.mjs` 自动执行了既有 core build。后续改为直接运行四个 tsc，避免再次进入受保护包的构建；产品/旧参考的实际前后哈希检查另存本批 artifacts。

## 已冻结的原生验收设计

- 6 个参数批次，每批 **320** 个查询：原 160 按 Float32 字节保留，追加 160 非轴向/下层/多步样例。覆盖 coverage 0/0.3/1、detail/turbulence/shadow 开关、LOD/jitter、层内外/交叠、零/多次积分、负坐标重复、STBN frame 0/1/63/64/65 与 x 跨 128。packed input SHA256=`310116e24029ca95a96aa20864a33ce14c01aa82407581b1e175149572210da4`，原 160 前缀 SHA256=`360c755c6fde48f92f3628eff4c3ecd0326b7cc2a0fc76bd00eac2ce9ee61d56`。
- 默认 shape128³/detail32³/STBN128×128×64 使用真实固定字节。另以 **2×3×4** 的 `3*(x+3*y+17*z)` 解析体素核验 xyz 步长、三线性、负坐标重复和 nearest；以非对称 2×2 彩色像素核验最终方向与实际 mip。
- 原 STBN/texelLoad 的整数 byte 选择精确比较；同输入/格式 LOD0 **1e-6**；仅实际 mip/8bit 量化使用 **2/255**。weather/media/optical 分层阈值在任何 GPU 输出前冻结于 `foundationConfig.json`；逐 row 保存最大误差、最坏样本及非零 weather/extinction/多步 tau 计数，不以全零通过。
- 参考与候选 Worker 顺序运行，前一 device 完成释放后才启动下一 Worker。保留实际生成的参考 WGSL 与哈希。
- 候选是实际 **WebGPUBackend Worker 功能夹具**：接收页面 transfer 的 canvas，稳定窗口通过 Backend.draw + frame inspection 把 compute 与原生 canvas 清屏放入同一 submit，检查 32 次 rAF/新 submit/canvas borrow、texture/view/group 创建和参数上传增量。
- 已执行 mip discard/重试、测试注入 queue.submit 失败后的未接受状态、native pipeline 完成后的取消、准确 repeat-nearest 失败时已建 repeat-linear 的释放、active frame 内释放后的 Backend 退休、最终资源计数；准确 sampler 分支的证据来自第 5 轮。
- 真实创建的 material bind layout 为 **5 sampled textures、2 samplers、3D=3/2D=2**；不是 README 的 32 或 ShaderSource 元数据推断，也不把显式 layout 统计冒充任意未来 shader 的实际采样执行频次。

追加 160 的非零覆盖（原零结果保持）：

| 参数批次 | 非零 extinction | 非零多步 optical depth |
| --- | --- | --- |
| coverage .3，detail/turbulence 开 | 9 | 18 |
| coverage .3，detail 关 | 15 | 25 |
| coverage .3，turbulence 关 | 9 | 17 |
| coverage .3，detail/turbulence 关、shadow 开 | 13 | 23 |
| coverage 0 | 0 | 0 |
| coverage 1 | 126 | 140 |

## 坐标与未完成能力

采样/壳/积分入口消费**已校正的 planet-space f32 米坐标**，fixture 按 `bottomRadius=6360000 + 层内高度` 构造，不把未经 correctAltitude 的 WGS84 相机直接传入而得到全零。原 f32 距离一致性和几何精度是不同验收。

`cloudRelativeHighLow` 保留 `(high-originHigh)+(low-originLow)`，独立厘米样例门限 0.3 mm；这只验证相对差，不能证明 ECEF→大气空间、radial height 或 shape 相位已完成高精度 Camera 接入。真实 Camera/ECEF 校正接入仍未完成。

完整 createMarchClouds 主视线辐亮度、BSM 生产/消费、Bruneton LUT、普通 Viewer/SceneRuntime、深度/coverage、HDR/TAA/history、视觉/性能均不在本批已实现/通过范围。STBN 的单独原图许可缺口沿用上一批记录。

## 复现

工作目录 `C:/gitcode/web/mapzeta`，Node old-space≤2048 MiB：

```powershell
node --max-old-space-size=2048 tools/cloudWgslFoundation/buildReference.mjs tools/cloudWgslFoundation/foundationConfig.json
node --max-old-space-size=2048 tools/cloudWgslFoundation/buildCandidate.mjs tools/cloudWgslFoundation/foundationConfig.json
node --max-old-space-size=2048 tools/cloudWgslFoundation/runCpu.mjs tools/cloudWgslFoundation/foundationConfig.json .ai/subagents_tasks/2026-11-12/cloud-wgsl-foundation/runs/<run-id>/cpu.log
```

原生复现命令如下；本次首次完整通过后已经停止，不再自动重跑。runner 检查整卡负载，并持久化最多 6 次启动/每次 120 秒的预算；不轮询、绕过或自动追加：

```powershell
node --max-old-space-size=2048 tools/cloudWgslFoundation/runFoundation.mjs tools/cloudWgslFoundation/foundationConfig.json
```

修订 3 的一次最小资源补证使用 `runSamplerFailure.mjs samplerFailureConfig.json`，共享原 6 次预算并额外限制该 kind 最多一次；本次已经使用，不能自动重跑。

全部运行使用本批 `.tmp/.build/cloudWgslFoundation` 与 artifacts，不替换 dist，不运行旧服务或 20/100/129 层压力测试。
