# 普通公开 Cesium HDR 与实际日月链路验收

2026-10-30，北京时间。状态：本功能已验收；完整首版迁移仍在进行。

1455/1455 Node、四环境 strict、普通三入口220个产品输入通过；Scene协议18、Resource协议9。65组浏览器证据中54组本候选执行，11组按全部现存源码和产物SHA相同复用。身份与完整来源见 `artifacts/migration/ordinaryCesiumHdr/checkpoint/provenance.json`；最新完整源码快照见同目录 `sourceSnapshot/manifest.json`。

## 实际迁入的功能

- `main/Viewer.ts`接收初始化`hdrConfiguration`；`SceneHandle.updateHdrConfiguration`允许参数patch，连续调用按发起顺序合并。
- `shared/postProcess/HdrState`、Scene协议和主线程桥区分requested/active、配置revision和实际采用revision。`hdrState`/`hdrerror`只在状态变化时通知；收到配置不代表画面已采用。
- `NaturalEnvironment`管理真实当前/候选、取消、失败与resize。只有原Backend的实际接受提交才能推进HDR active；旧画面在新配置准备期间继续出新帧。
- `SurfaceColorState`协调模型、地球native/fill和影像：先准备匹配的浮点管线/逐影像gamma，再与RGBA16float附件一起采用。初始尚无影像所有者、HDR期间新增图层/模型及迟到地形都使用实际当前颜色合同。
- `HdrScenePasses`连接已验收生产者和真实PostProcessPipeline：surface→日月/透射/可选太阳Bloom→共同FP32 HDR→Cesium显示→当前canvas。只使用一个FP32 scratch，同一Scene encoder内编码，仍一次submit。
- 曝光、tone operator、gamma与背景转换保持原语义；逐影像输入解码发生在混合前。数值编辑使用已有程序/资源，稳定帧不归一化配置、重建稳定资源或重复上传不变参数。

这是原Cesium HDR与兼容显示的真实公开消费者。内部UE参数数据已存在，Film/LUT消费者尚未迁入，`enabled:true,pipeline:'unreal'`会在修改请求/当前状态前明确拒绝；没有用Cesium显示冒充UE。

## 天体历表确认

固定`@cesium/core 0.1.0`没有日月历表导出，因此已移植Cesium的实际实现：

| 文件 | 功能 |
| --- | --- |
| `src/shared/astronomy/Simon1994PlanetaryPositions.ts` | 日月地心惯性位置 |
| `src/shared/astronomy/Iau2000Orientation.ts` | 月面IAU2000姿态参数 |
| `src/shared/astronomy/IauOrientationAxes.ts` | 月面姿态矩阵 |
| `src/shared/astronomy/computeTemeToPseudoFixedMatrix.ts` | 原TEME到pseudo-fixed地球自转变换，保留UTC近似与闰秒行为 |
| `src/render/features/environment/celestial/NaturalCelestialState.ts` | Scene Worker消费真实Scene Clock，复用结果容器，冻结时间不重复求日月位置 |

本轮重跑6项原STK/IAU数值规格，以及结果容器、冻结240帧、日期变更、旋转提供者、月面懒算和6个TEME闰秒参考样本，全部通过。EOP/XYS精密数据尚未加载，不宣称已完成高精度ICRF转换。

## 原规格与集成结果

原正式源码/测试身份保存在本功能`reference/manifest.json`，适配说明见`reference/testAdaptations.json`。

| 检查 | 实际结果 |
| --- | --- |
| 原20层数值 | alpha0.2，20组gamma/exposure/五种tone operator × Geographic/WebMercator/混合，共60组；最大误差1byte，原门限2byte |
| 独立显示/合成回归 | 原540显示数值及1byte门限、原4项共同合成和独立原大气WGSL对照继续通过；没有用新实现生成期望值 |
| 关闭恢复 | 三种影像来源均完整RGBA hash恢复；没有重取影像或重新生成mipmap来完成切换 |
| 初始化/新增所有者 | 初始HDR、首个随后新增的影像集合、新模型和镜像CW管线均正确采用RGBA16float |
| 真正等待的地形 | 扣留Resource Worker真实结果，native/fill跨越HDR采用/关闭；解除后fill归零、地形收敛 |
| 准备失败/取消 | profile绑定故障保持旧命令/资源和完整像素；扣留已创建native结果时仍持续真实新submit，取消后迟到结果清理 |
| 连续resize | 扣留已完成native显示准备的旧请求，再发新请求；旧请求取消、新请求采用140×100，之后可恢复原尺寸与像素 |
| 额外环境状态 | 8个实际大气/HDR/resize/透视正交恢复状态通过；它们不是原MRT/forward的8状态门禁 |
| 真实日月 | 有/无大气各测太阳、太阳Bloom、仅月亮，共6组；实际历表指导相机，太阳924像素、月亮926像素，保留原>100像素门限 |
| 真实Bloom | 无大气4→8个native pass/帧，有大气5→9；原4段Bloom实际执行。隐藏后完整画面恢复，没有旧光晕残留 |
| 稳定帧 | 每影像来源和每日月组合至少24真实新submit；本次日月实际92–96个submit，Backend管理的稳定texture/view/group/buffer/pipeline创建和writeBuffer无增量 |
| 退出 | textures/buffers/registry全部0；pending/admission/native/local/owned/shared请求账本0；非预期WebGPU/页面错误0 |

这是小画布功能验收。一次性encoder/pass/command buffer和当前呈现view仍遵循WebGPU生命周期，没有池化复用。

## 本轮修复与保留失败

### 移除太阳后错误更新旧太阳

失败见`browser/2026-10-29T22-58-52-587Z/results.json`及`resume-celestial-native.log`。前两组太阳场景成功，接着从保留的太阳EV30切为仅月亮EV0时，普通配置命令抛出`Solar disk requires safe independent pre-exposure`。

`CelestialEnvironment.configure`已按“无太阳、零辐射度”计算新storage scale，却在`_sync`退休旧太阳前把它写入旧SolarViewState。无太阳的scale没有真实太阳亮度上限，对旧太阳并不合法。

最小修复仅在仍请求太阳时更新其storage；已移除的旧太阳由同一次配置中的既有`_sync`释放。没有删除原范围检查、伪造成功、添加逐帧判断或无界保留。同一复现和后续日月/大气/Bloom切换全部通过。

### 测试等待点拦错接口

前一轮和本轮基线均复现“resized display binding was never held”，本轮结果见`browser/2026-10-29T22-52-58-825Z/`。64字节uniform group由UniformPageSet同步创建，没有经过测试拦截的异步`backend.createBindGroup`。

现于真实`HdrDisplayConsumer.prepare`完成native准备后扣留完成，使连续resize仍经过原资源/取消路径。没有修改产品准备实现来迎合测试，也未放宽像素/生命周期断言。修改前测试文件、太阳产品文件和SHA见`resumeBaseline-20261030/`。

## 命令、回滚与剩余工作

```text
npm test
npm run typecheck
npm run build
npm run test:ordinaryCesiumHdr
node artifacts/migration/imageryPersistentCache/runRegressions.mjs artifacts/migration/ordinaryCesiumHdr/regressionConfig.json
node artifacts/migration/ordinaryCesiumHdr/captureCheckpoint.mjs artifacts/migration/ordinaryCesiumHdr/captureConfig.json
```

完整SHA快照、相对上一已验收大气HDR快照的差异、测试身份和回滚步骤保存在本功能checkpoint。没有执行回滚、初始化Git、提交、替换旧工程正式Worker或删除用户文件。

下一功能为内部UE 5.7.4手动SDR Film/LUT。完整MRT/motion及原MRT/forward八状态恢复、TAA、EOP/XYS精密数据与主屏20层初始化/完全就绪静止/移动加载性能仍未完成。本功能不提供FPS/p95/p99、CPU/GPU/显存、GC或长停顿结论；129层测试保持停止。
