# 同帧大气视角 LUT 验收

2026-10-29，北京时间。验收对象为真实 Sky/AP/high horizon 生产者、有限像素租约与原始数值门禁；普通环境合成、日月、双 HDR、TAA 和完整模块 11 继续迁移。

## 实现与所有权

- `render/features/environment/atmosphere/AtmosphereViewRenderer` 使用原 Backend、ShaderCompiler、PipelineCompiler、BindGroups 和 UniformPageSet，保留 512-byte 参数 ABI。没有新的 device、提交队列或出帧循环。
- 两组 Sky/AP 输出；high 每组再有 horizon。Sky/AP 独立匹配，共四个预绑定组合。变化时在原 encoder 的一个 compute pass 中完整生成，high 的 base/fine 随同一次真正接受的提交发布。无工作不创建 pass。
- `AtmosphereViewState` 保留精确数值证明：透视旋转只更新 AP，太阳艺术源只更新 Sky，曝光/显示颜色不重算 LUT；正交矩阵、viewport、真实光照和介质代际属于依赖。A/B/A 可复用仍有效的旧结果。
- `captureAtmosphereView` 从 Camera 借用权威 ECEF 位置，复用稳定捕获/矩阵数组，不使用 JSON key。实际移动时创建必要的不可变数值证明，而非每帧复制稳定状态。
- `FrameView.positionWC` 借用 Camera 原容器，不增加协议字段、跨线程消息或逐帧坐标转换。经纬度和 EPSG:3857 坐标入口仍先转换到共同 ECEF；本切片没有改变这些入口语义。
- `AtmosphereMedium.retainCurrent/releaseLease` 显式保留已完成 T/MS 像素。producer 被替换/销毁后，view 仍持有真正父纹理；最后一个 lease 退出才退休父纹理。不保留旧 producer 的 dispatch UBO/绑定。
- `front` 是最后接受的输出身份，非前台纹理以后可复写，不是时序历史。`currentFrame` 是原事务中的同步借用；`samplingUniformSlot` 只有 encode 后的当前帧参数语义，不是已提交历史的参数快照。

普通环境尚未调用本生产者，因此 pass 词汇将 `atmosphere.view` 记录为 partial，未将它记成完整普通 Scene 功能。

## 已修复的实际缺陷

1. **从 viewMatrix 反推 Camera 位置引入精确证明误失效。** 相机原位旋转后，反推 Z 从 6361000 变成 6361000.000000001，而真实位置没变。改用 Camera 权威位置；未加 epsilon，也未放宽匹配。
2. **失败提交污染采样参数。** A 已发布，B 高度参数已由 writeBuffer 写入，queue.submit 却失败；回到 A 时 LUT 命中，不会 dispatch，参数仍描述 B。现在在实际参数变化且 AP 无需生成时恢复其固定参数地址，不创建 compute pass。真实 GPU A→失败 B→A 读回精确相同。稳定帧仍不重复 pack/upload。

## 来源与测试适配

正式来源是 `candidate-K993vT/manifest.json` 和 sourceStore；本切片先冻结 19 份来源/原规格/硬件输入，见 `artifacts/migration/atmosphereView/reference/manifest.json`。WGSL 从冻结字符串模板提取，来源记录在 `shaderAdaptations.json`；产品不导入或运行旧引擎。

13 项 CPU 检查保留原复用、太阳源、丢弃、A/B/A、显示隔离、旋转、240 稳定帧、投影及光照语义，并补充可变 FrameView 的物理尺寸/投影类型和重入。原 CPU 场景替换为实际 Camera，不把 stub 结果当作硬件结果。high 共同发布和异步准备改为下面的真实硬件验证。

原 AP 数值夹具在 GPU 运行前冻结，SHA 为 `86908ed63acda70b807fe5da977ac4b7ced6b91a222bba51c3b2aa7abc666f75`。沿用 5 个原样本及第 6 个“月光 0.25 lux、太阳仍为 100000 lux 但被地球遮挡”的派生样本。独立 CPU oracle 是原 Float64 单次散射计算器。

数值夹具使用**真实产品 AP kernel**、真实 T、黑色 MS、原固定参数页/布局和同一原帧提交；输出 2×2×128 的最后深度端点，读取四个 FP16 texel。黑色 MS 只属于测试，产品没有单次散射替代模式；普通 Sky/AP 使用真实计算的 MS。保持 radiance 相对误差 ≤10%，近零绝对误差 ≤2e-7，grey T 绝对误差 ≤0.015。

## 门禁与结果

- `npm test`：1372/1372；其中 original-suite wrapper 内另有 46 项原参数/预设/坐标/调度规格。
- `npm run typecheck`：main/render/resource/tests 四环境 strict。
- `npm run build`：普通三入口、147 份可达产品输入，Scene14/Resource9。
- `npm run test:atmosphereView`：真实 transferred OffscreenCanvas、Worker rAF、Camera、Backend.draw、queue.submit；数值、发布和资源门禁通过。
- `npm run test:atmosphereMedium`：租约改动后重新通过原 T/MS 门禁。
- 受影响浏览器门禁以 `artifacts/migration/atmosphereView/regressionResults.json` 为准，完整 54 组（47组本候选执行、7组完整同SHA复用）；每组记录本候选执行或完整相同 SHA 复用，不能把复用算成本轮重跑。

| 场景 | 验证内容 |
| --- | --- |
| standard 首次生成 | Sky/AP 同帧有实际像素，发布前 front 不存在 |
| 24 个稳定帧 | 实际提交 24 帧；texture/view/buffer/bind group/pipeline/compute pass/writeBuffer 均不增加 |
| 透视旋转、glow、颜色 | 分别只更新 AP、只更新 Sky、两者不重算 |
| 未编码/submit 前失败 | 即使 surface 提交，未编码 view 不发布；失败前台保持，下一帧真正重做 |
| submit 后 observer 失败 | serial 已接受，view 正确发布；下一帧不重复重算 |
| 失败 B 后回到 A | 30m 深度采样的全部 12 个实际 GPU 数值恢复到 A |
| 正交、同宽高比 resize | 实际 Camera/物理 viewport 改变，两类 LUT 失效并更新 |
| native pipeline/binding 取消 | 真正 native 结果被扣留后取消，迟到清理；资源回到原基线 |
| 第二个 view 创建失败 | 已创建父纹理/页/绑定清理；旧 front 不变 |
| 完整销毁后同设备重建 | 新 producer/view 实际生成并可读，无假成功 |
| medium low→high 替换 | 旧 view 独立持有旧像素；新 view 准备完成后再换 owner |
| high base/fine | 同一次原提交发布；失败不换 front；重试/接受后 observer 故障均保持共同发布 |
| high horizon 全纹理扫描 | 实际 192×152×160 texel；无非有限/负值/越界 T；首层零散射、T=1，后续有非零散射和衰减 |
| producer 先销毁 | standard/high view 仍通过真实 GPU 读取同值 |
| 设备代际失效/最终退出 | 旧 view 拒绝参与；textures/buffers/registry 全零；无非预期 WebGPU 错误 |

本轮的高质量体积扫描、数值读回及故障注入仅在测试 Worker。功能画布小不代表 high LUT 缩小；LUT 使用原真实尺寸。没有测试整场景 FPS、CPU/GPU 负载、GC/显存趋势或实际主屏 20 层性能。

## 保留失败与剩余边界

- 缺失实现、Camera 位置反推舍入和失败提交参数未恢复的失败已保留；对应最终实现通过原断言。
- 首次 horizon 非零断言失败时相机朝向地面，根本未覆盖地平线；测试改用明确水平视角，未删非零/衰减或全纹理有效性断言。原失败日志/results 保留。
- 原 60 组 analytic aerial sampling/过滤/紧凑细网格查询组合尚未迁入；当前产品采样 WGSL 编译与实际查询不替代那一完整门禁，接真实合成消费者时补齐。
- 普通 NaturalEnvironment current/pending 采用、SceneColorTarget 合成、天空/天体实际画面、太阳透射/Bloom、双 HDR 与 TAA 仍未通过。本切片的手动原事务消费者不算普通 Viewer 集成。
- 完整首版及 14 模块迁移保持 active；129 层测试继续停止。

## 检查点与回滚

源文件、构建身份、原参考、失败记录、workspace delta 与未执行回滚步骤保存到 `artifacts/migration/atmosphereView/checkpoint/`。前置完整快照为 `artifacts/migration/atmosphereMedium/checkpoint/sourceSnapshot/manifest.json`。恢复前核对后续用户修改；新增文件只按同盘安全回收处理。本轮未删除文件、初始化 Git、提交或替换旧正式 Worker。
