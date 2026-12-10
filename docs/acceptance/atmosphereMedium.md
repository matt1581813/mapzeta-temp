# 大气介质 LUT 验收

2026-10-29，北京时间。功能与本轮回归通过：1359 Node、strict4、ordinary3/147输入、53组浏览器证据（本候选执行46、同SHA复用7）。完整模块11和首版仍进行中。

## 实际实现

- `shared/environment/AtmosphereConfiguration/Parameters/Types/Styles/SolarGlowStyles`：15个原预设、显式SI参数、颜色和太阳艺术源分开；入口脱离调用者可变数据、拒绝getter/非法GPU数值，修改时派生km/f32条件和依赖键，同值不通知。帧内不解析配置、不序列化view。
- `render/features/environment/atmosphere/AtmosphereCoordinates`：原Float64 ECEF→缩放椭球球壳、相对高度、轨道进入/地面终止及完整深度范围。使用与经纬度/Web Mercator定位共同的ECEF；球壳高度不冒充真实地形高。
- `AtmosphereUniformValues`：原24 vec4＋2矩阵、512-byte ABI；光照lux、夜间月光存储尺度、太阳源和显示项分开，支持复用容器。这里只验收数值准备，Sky/AP尚未运行。
- `AtmosphereLutScheduler`：current/candidate有界；最多两块，每块T 8行或MS 4行；现有预算回调决定准入。相机/Clock/曝光不取消介质进度。计划/块/结算记录复用，仅原提交接受后推进；过期结果不覆盖当前代际。
- `AtmosphereLutResources/Medium`：实际`rgba16float` T/MS创建、视图、稳定绑定和管线。准备期一次上传分块参数表：standard 16×512=8192 bytes，high 28×512=14336 bytes（本机动态对齐为256）。有工作时一个native compute pass、最多两次dispatch；完成后没有介质计算pass。
- T只有依赖相同且已经完成才共享；g/scattering/albedo-only变更沿原合同重做MS、保留T。替换中保留旧完整介质；prepare失败保留错误，不逐帧重试。Backend是唯一GPU/registry/退休所有者。

普通Scene的帧率调度和深度/view借用未被改写。Pass词汇将`atmosphereMedium`记为partial：真实生产者已存在，普通环境消费者尚待接入。没有新增天空或未来效果的空执行器。

## 原测试与来源

正式`candidate-K993vT/manifest.json`＋sourceStore为实现来源；冻结在`artifacts/migration/atmosphereMedium/reference/manifest.json`，26份来源/规格/夹具有SHA。构建/测试不需要运行或导入旧引擎。

迁入46个原用例：参数29、预设5、坐标6、调度6；Node账本以一个original-suite wrapper计数，其内部46项逐项报告。另有9项实际配置边界、稳定容器/无序列化、单额度、ABI和WGSL来源检查。

原参数规格的两个公共Atmosphere实例改用独立实际配置owner的`update/getResolved`，保留数值/隔离断言。1个旧scalar/Cartesian3 alias安装用例保存在`tests/legacy/atmosphere/cesiumShellPending.txt`，属于后续Cesium shell，**未计通过**。原完整规格保留；资源view-pair/AP/天体及完整配置硬件门禁仍待真实消费者，不算本功能已执行。

原数值夹具SHA：`86908ed63acda70b807fe5da977ac4b7ced6b91a222bba51c3b2aa7abc666f75`，在新GPU运行前冻结；T绝对门限0.015、MS相对门限0.2均未放宽。实际GPU读回与原独立Float64 Simpson/Tensor oracle对照，测试没有复制产品积分作为期望。

## 测试结果

- `npm test`：**1359/1359**，0失败/跳过；内含46项原规格。
- `npm run typecheck`：main/render/resource/tests四环境strict通过。
- `npm run build`：三个入口、147份普通产品可达输入，Scene14/Resource9不变。
- `npm run test:atmosphereMedium`：真实transferred OffscreenCanvas、Worker rAF、原Backend surface/同encoder/queue.submit。
- 本轮受影响回归：**53组通过**，46组实际执行、7组按全部source/output SHA复用。`regressionResults.json`、`identityPreflight.json`和`final-*.log`记录实际结果。

Standard T=256×64、MS=32×32；最大T绝对误差约0.0003725，最大MS相对误差约9.83%，在原门限内。High=512×128/48×48实际生成并读回；完整LUT每个texel alpha=1，无未写行、非有限或负通道。真空T全1、MS全0。

| 场景 | 实际结果 |
| --- | --- |
| 零预算 | surface仍实际提交3帧；无compute、游标不动 |
| 计划但未编码 | 原submit接受，介质游标仍不推进 |
| submit前故障 | serial不推进、两块重试，不发布 |
| submit接受后observer故障 | 原serial已接受；介质正确推进16行 |
| Standard完整生成 | 16块、8个成功介质帧后原子发布；故障尝试另计 |
| 24稳定帧 | 24实际surface提交；纹理/owned view/绑定/buffer/compute pipeline/compute pass创建数不增加 |
| 显示颜色修改 | 不重新创建或生成介质 |
| g-only替换 | 实际T身份保持；MS更换后回到2 textures＋1 buffer |
| 新view分配失败 | 两个部分父纹理清理；旧active/T身份保持；原错误保留、不重试，显式disable/恢复后继续 |
| 过期低质量候选 | 完成后舍弃，不覆盖旧active；资源回到2＋1 |
| 取消native pipeline等待 | 迟到后不分配纹理/参数，退出全零 |
| 已分配2纹理/1buffer时取消绑定等待 | 迟到结果不发布，textures/buffers/registry由2/1/3→0/0/0 |
| 同一等待时销毁owner | 迟到绑定和部分资源归零 |
| 单额度 | low实际8帧/8块完成 |
| 新owner恢复/失效设备 | 同设备新owner恢复；generation失效拒绝prepare。不是物理device-loss重建验收 |
| 最终销毁 | textures/buffers/registry=0，pending=false，非预期WebGPU错误=0 |

`counts.ownedViews`仅统计Backend拥有的资源视图；呈现swapchain view及一次性encoder/command buffer没有被消除。测试rAF控制、故障注入和readback仅在测试Worker，普通Worker没有这些探针。

本轮是小画布功能验证，未测完整场景FPS/p95/p99、整卡GPU/显存趋势、CPU/JS内存/GC或主屏20层加载，不代替综合性能验收。129层保持停止。

## 保留失败与回滚

实现前模块缺失、测试Worker路由错误，以及首次native准备发现缺少固定第四组的失败均保留。第四组已按既有Shader ABI使用同一empty group，没有改ABI或删数值断言绕过测试。

完整来源/日志/失败、普通及功能构建身份、workspace delta和未执行回滚步骤保存到`artifacts/migration/atmosphereMedium/checkpoint/`。前置完整快照为`sceneDepthInputs/checkpoint/sourceSnapshot/manifest.json`；恢复前逐文件核对后续用户修改。新增输入只能按同盘安全回收处理。本轮没有删除文件、初始化Git或替换旧正式Worker。

## 下一功能

继续真实同帧Sky/AP（包括high horizon）与有限view-pair租约，再接普通NaturalEnvironment/SceneColorTarget合成；随后恢复天体、太阳透射/Bloom、双HDR和TAA。消费者迁入时补显式retained medium lease；当前生成记录不能被异步消费者无限期借用。
