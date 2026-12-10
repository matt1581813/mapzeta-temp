# 太阳专用 Bloom 验收

日期：2026-10-30，北京时间。前置完整检查点：`celestialTransmission/checkpoint/sourceSnapshot/manifest.json`（1272份 SHA）。本项是模块11的一个已验收功能，完整迁移仍在进行。

## 实际实现与公开参数

`EnvironmentOptions.sunBloom` 沿原 Cesium Scene 默认 **true**；只有显式配置 `sun:{}` 才请求太阳和 Bloom。设为 false 时使用原 raw/transmitted 太阳。环境初始化与 `configureEnvironment` 完整替换使用相同配置；省略字段恢复默认值。Scene协议升至17，Resource仍为9，三个入口成套构建。

代码在 `src/render/features/postProcess/bloom/`：

- `SolarBloomRegion.ts`：按真实相机/投影和太阳方向计算原投影中心及15倍局部半径，原 z>=0 零半径直接绕过。
- `SunBloomRenderer.ts`：拥有原 bright、水平 Gaussian、垂直 Gaussian、全尺寸 additive composite 四段及目标生命周期。
- `SunBloomResources.ts`：准备实际 Shader/管线、固定绑定与每段独立48字节参数地址；不拥有出帧循环或 submit。
- `shaders/sunBloom.wgsl`：原 Rec709、显式双线性、Gaussian 和 alpha 数学；固定顶点 buffer 改成等价 vertex_index 三角形。

缩小目标是 `nextPowerOfTwo(min(ceil(width/8),ceil(height/8)))` 正方形；第四个目标为输入全尺寸。只处理当前已经深度遮挡、并按需要完成大气透射的太阳层，月面和地表不进入 bright pass。不重复乘照度、月相或预曝光。

`NaturalEnvironment` 在原 encoder 中执行 body、transmission、solar Bloom、composite，仍一次真实 Scene submit。沿原 `environment.solarBloom` family，不新增语义身份；family 在可见启用时包含四个必要的物理 pass。不可见、裁剪、隐藏、未就绪或禁用时为零个 Bloom pass，使用已准备的 direct 合成绑定，不采样旧 glow。

四个独立参数地址防止提交前覆盖同一 uniform。曝光在实际配置边界派生；region 随实际数值 revision 更新。稳定帧不创建纹理/view/group/buffer、不重复写参数、不捕获快照、不生成字符串 key。必要的一次性 pass encoder 仍按 WebGPU 生命周期创建。输出 attachment view 在成功及失败时均清空。

## 原测试与实际结果

来源为 `artifacts/migration/solarBloom/reference/manifest.json`，冻结11份正式源和原测试；未改旧工程。测试先迁入，缺实现/API时的实际失败保留。独立参考保留原 vertex-buffer shader，通过真实普通 Viewer/Scene 获取当前太阳层，同一次 Scene submit 编码四个原参考 pass 并读取实际中间结果，没有用替身生成产品输出。

| 验证 | 实际结果 |
| --- | --- |
| 原5个投影/零半径路由规格 | 保留原正面、背面、切平面和恢复断言，通过 |
| 原5个 FP32 数值 | 原阈值1e-5不变，通过 |
| 原 FP16 亮帧→黑帧 | 原0.01阈值不变，黑帧完整输出为[0,0,0,1]，无旧 glow |
| 有/无大气16状态 | 前/后/前、开关、resize均通过；可见启用4pass，其余0；恢复 RGBA hash完全相同 |
| 原四段独立 Shader | 8个可见启用场景，4段全部 FP16 half 字完全相同；产品4/reference4，同次serial/submit各+1 |
| stage/提交前/提交后故障 | 接受状态正确，attachment借用清空，随后真实帧恢复原 RGBA hash |
| 部分 native view失败 | 已创建父资源正确退休，资源账本恢复原值 |
| 真实 native group迟到取消 | 不发布迟到结果，释放已创建资源，账本恢复原值 |
| 普通环境准备失败与取消 | 保留 direct 画面，继续真实出帧；取消后不启用旧/迟到 Bloom |
| 稳定至少24真实帧 | texture/view/group/buffer/writeBuffer计数无增长，submit与Scene serial一致 |
| 最终退出 | GPU textures/buffers/registry=0；请求、共享、远程/本地工作及额度全部0；非预期错误0 |

本项还修复了实际门禁发现的问题：大气 disabled 时 quality 从 standard 改 low 后持续出帧但永远 preparing。原因是无消费者的 mediumKey 仍参与结构/就绪条件，且 resize 候选未采用最新 resolved。现仅在大气 enabled 时将介质键变化作为物理结构条件；disabled 的当前/候选使用当前配置，原 enabled 的 generation/medium身份判断保留。首次失败保存在 `native-first.log` / `native-diagnose.log`。

Node **1417/1417**，main/render/resource/tests四组strict通过；普通三入口 **199** 输入，Scene17/Resource9。浏览器 **59** 组证据：**52**组本候选执行，**7**组全部源码/产物 SHA 一致后复用。原太阳mask、日月14视图/裁剪、大气768采样、透射逐half对照、影像/交互/缓存和真实生命周期门禁同时保留。

命令：

```text
node tools/runUnitTests.mjs tools/projectConfig.json
node tools/typecheck.mjs tools/projectConfig.json
node tools/build.mjs tools/projectConfig.json
node tools/runSolarBloomAcceptance.mjs tools/projectConfig.json
node artifacts/migration/imageryPersistentCache/runRegressions.mjs artifacts/migration/solarBloom/regressionConfig.json
node artifacts/migration/solarBloom/captureCheckpoint.mjs artifacts/migration/solarBloom/captureConfig.json
```

完整源/产物身份、原数值门限、故障保留、delta和回滚步骤见 `artifacts/migration/solarBloom/checkpoint/provenance.json` 及 `rollback.json`。没有初始化Git、提交、删除文件或替换旧正式Worker。

## 天文计算与剩余工作

已确认固定 `@cesium/core 0.1.0` 无日月历表导出，故迁移 Cesium Simon1994 日月位置、IAU2000月面姿态和无精密数据时的 TEME pseudo-fixed 变换，位于 `src/shared/astronomy/`。Scene Worker 的 `NaturalCelestialState` 消费 Scene Clock、复用输出；冻结时间不重复求日月惯性位置。原6项 STK/姿态参考及6项所有权/闰秒/更新补充测试已纳入上述全量通过。EOP/XYS精密地球定向数据尚未加载，不宣称完整高精度ICRF。

下一功能：独立后处理/双HDR/display，随后完整MRT/motion、TAA和主屏20层综合性能。当前仍是原兼容融合显示，不把太阳Bloom称为通用Bloom或HDR完成。此小画布功能验收未采集本阶段 FPS、p95/p99、CPU/GPU、显存、GC或长期卡顿；129层测试保持停止。
