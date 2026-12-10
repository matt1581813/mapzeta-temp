# 普通几何颜色格式与影像输入 profile 验收

2026-10-30，北京时间。范围是普通模型/地球/影像渲染器的真实格式与输入解释准备/采用；公开HDR配置与完整环境HDR仍待接入。

## 实现与边界

- `render/pipeline/contracts/SurfaceColor.ts` 定义两个实际附件角色：presentation使用Backend原UNORM，hdr使用RGBA16float。
- `StaticModelProgram`保留原CCW/CW/双面三变体，按实际HDR需求再准备三条浮点管线。`ModelCollection`只在配置采用时替换命令pipeline；新模型和镜像/位置更新使用实际当前格式。未采用的准备意图不决定后续模型的当前格式。
- `GlobeSurface`准备一个浮点变体，采用时更新已有native/fill命令；真正`_publishGpu`边界再次选择当前pipeline，防止候选在等待绑定时捕获的旧格式进入新附件。地形缓冲、uniform与原几何/深度语义保留。
- `ImagerySurfaceDraw`保留原兼容Shader不变。新native-Cesium片段在**每个原UNORM/mip采样之后、每层混合之前**执行原`pow(rgb,gamma)`；不使用最终合成图的后置pow。
- `ImageryColorProfile`拥有共享16byte gamma、一个真实pass-group绑定，候选取消或旧记录撤下后释放。所有tile继续借用原MVP与material/page组，gamma变化只写共享16byte，不改ECEFxyz、不逐tile上传、不重新解码/重投影/mipmap。
- 已准备命令和native material异步准备完成后的新命令都选择当前profile。稳定帧不编译、创建profile/纹理/绑定、不验证稳定配置。

尚未引入公开“接受配置但不渲染”的HDR接口。浏览器测试通过显式test-only probe把**真实生产HDR合成/显示消费者**借入原普通Scene帧，验证这里的渲染器输入准备；它不是普通正式HDR owner。Scene17/Resource9不变。

## 原断言与真实结果

原来源冻结在`artifacts/migration/surfaceColorProfiles/reference/`：正式TAA sourceStore中的`GlobeSurfaceWGSL.js`，原`CesiumHdrImagerySpec.js`、`sceneWebGPUPostProcessScene.js`、`cesiumHdrNumerical.js`及各自SHA。

原公式从原测试代码提取执行成独立字面期望，不复制产品算法作为oracle：20层、循环三种16×16颜色、alpha0.2、gamma1/2.2、exposure0.5/2、五tone，原门限<=2byte。输入PNG经真实Resource Worker传输/解码和现有mipmap/array链处理。

| 门禁 | 实际检查 |
| --- | --- |
| 原20数值组合 | Geographic20、WebMercator20、混合20，共60；当前执行最大误差均1byte，原2byte门限保留 |
| 原UNORM证明 | 全部实际source格式rgba8unorm、5级mip；每个当前已发布tile保留20层 |
| 无内容重载 | 格式采用前后source/page/copy计数及HTTP次数相同；command/positions/indices/MVP/material身份不变 |
| 关闭恢复 | 三种投影每种完整画布RGBA SHA恢复，与HDR关闭前相同 |
| 稳定真实帧 | 每种至少24个任务观察期；实际95—96新submit，无texture/view/group/buffer/write/pipeline增长。完整回归以实际结果中的serial为准 |
| 新模型/镜像 | HDR采用后真正加载Box；普通及镜像CW管线均RGBA16float，恢复时全部原UNORM，WebGPU错误0 |
| 等待地形/填充 | 保留一个真实已转移地形结果，实际1个fill绘制跨越HDR/原模式采用；释放后原生地形收敛，fill0、全部当前正确格式 |
| 真实准备失败 | native gamma-group失败，当前命令/资源/完整画布保持；错误明确返回 |
| 原生迟到取消 | 真group已创建后保留其native返回，旧Scene继续至少12任务观察期的新submit；取消后迟到group/buffer退回原账本，原画布不变 |
| 退出 | textures/buffers/registry=0，pending/admission/native/local/owned/shared账本=0，非预期WebGPU错误0 |

3项新增Node规格测试生产实现：准备不改当前、采用只换pipeline/pass组、关闭完整身份恢复；共享gamma写入；真实material-await后的当前profile发布；未采用候选释放。保留原11项影像规格。全量1450/1450、四环境strict、三入口201产品输入通过。

## 失败记录与调整

1. 实现前3项新测试因缺少`prepareColor`失败，保留`unit-before-implementation.log`。
2. 第一轮浏览器在60数值组合已通过后，模型夹具把URL对象传给只接受字符串的公共入口，按真实入口报错；修正为`.href`，未放宽产品参数校验。失败目录`browser/2026-10-29T21-30-57-666Z/`保留。
3. 首次补充fill测试仅修改SSE，128画布/远相机未产生新地形请求；记录显示heldTerrain=0、pending=0，不归因产品失败。改为原已验收近地200km视角使实际请求/填充发生；失败目录`browser/2026-10-29T21-34-45-014Z/`保留，原核心断言不变。

这些是功能性夹具问题，不是GC或帧停顿修复；没有新的全分辨率FPS、p95/p99、CPU/GPU/显存/GC/长测数据。129层保持停止。

## 命令、身份与下一项

```text
node tools/runUnitTests.mjs tools/projectConfig.json
node tools/typecheck.mjs tools/projectConfig.json
node tools/build.mjs tools/projectConfig.json
node tools/runSurfaceColorProfilesAcceptance.mjs tools/projectConfig.json
node artifacts/migration/imageryPersistentCache/runRegressions.mjs artifacts/migration/surfaceColorProfiles/regressionConfig.json
node artifacts/migration/surfaceColorProfiles/captureCheckpoint.mjs artifacts/migration/surfaceColorProfiles/captureConfig.json
```

完整回归及SHA快照汇总见本切片`currentState.json`与`checkpoint/provenance.json`，不把前一版本通过直接算本候选通过。新功能引起身份变化的门禁重新执行，其余仅按全部现存输入/产物SHA一致复用。

下一项是普通环境HDR owner：共同/大气HDR合成、真实公开配置/消息与候选采用、resize/故障/显隐恢复；保留原8状态，随后内部UE手动SDR Film/LUT、完整MRT/motion、TAA与主屏20层综合性能。日月历表已迁自Cesium并接Scene Clock，EOP/XYS精密数据未接；完整首版仍进行中。
