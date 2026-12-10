# 大气共同 FP32 HDR 生产者验收

2026-10-30，北京时间。范围是独立的大气共同HDR输出及真实输入/资源生命周期。普通公开HDR owner、模式原子采用/resize和内部UE Film/LUT仍待下一切片。

## 实现

复用已有`AtmosphereComposite`的512byte ABI、四种Sky/AP组合、真实同帧深度、高质量horizon和原GPU所有者。创建时`output:"hdr"`选择原`sceneLinear=true`Shader和RGBA32float；默认仍原融合兼容显示。所有Shader在功能目录静态准备，不逐帧生成源码。

- HDR输出只含共同预曝光RGB/coverage，排除白平衡、tone和sRGB输出。原独立显示消费者继续负责这些步骤。
- `AtmosphereHdrProfile`是接收方已准备的内部值，不是逐帧解析的用户config。Cesium nominal flag2、physical flag3，背景按原声明色pow(gamma)；内部UE flag3，背景一次sRGB解码后乘配置期推导的`SCENE_COLOR_SCALE*displayExposure`。兼容/一般物理flag1/0保持原embedding。
- FP16/FP32线性表面直接采样，兼容UNORM变体仅在输入处作一次已有sRGB解码。新类型逐字段说明了gamma、physical与backgroundScale的含义。
- 参数只因真实View/光照/config/profile/背景改变而重写，稳定帧不重建资源或上传。保留原参数缓存的更新顺序，没有照搬其他消费者的无效位防御。
- 同步输出view在成功和失败退出时清除；源/depth/View仍是原所有者的借用。没有新device、frame loop、submit、GPU-idle等待或历史保留。

原正式来源与测试冻结在`artifacts/migration/atmosphereHdrComposition/reference/`：`createAtmosphereCompositeArtifact`、`HdrCompositeShaderLibrary`、原`AtmosphereRenderer`参数语义及`HdrSeparationSpec`。只把固定vertex buffer改为等价vertex_index三角形；原vertex-buffer Shader独立保留用于硬件对照。

## 实际验证

| 检查 | 结果 |
| --- | --- |
| 原结构断言 | standard/high两项：共同HDR返回`combined,alpha`，无white balance、`atm_displayColor`或`atm_srgb` |
| 独立原Shader | standard/high各6种profile×3种coverage，共36组；每组比较全部147456个FP32字节，逐byte相同，共5308416字节 |
| 原真实输入 | 普通Viewer/Scene/Resource Worker，实际Clock、Sky/AP/high horizon、模型深度；受控FP16 surface/Sun/Moon颜色用于独立合成断言，未用旧引擎替代 |
| 输入分支 | compatibility、Cesium gamma1/2.2 nominal、Cesium physical、一般physical、UE辐射度背景；surface/Sun/Moon尺度分别0.5/0.25/0.75 |
| UNORM适配 | 两质量各3组，读取真实原UNORM输入字节后独立CPU sRGB解码为原Shader的FP32输入；最大误差1.1920928955078125e-7，保留1e-6门限 |
| 稳定帧 | 每质量/两种输入分别24真实新submit，texture/view/group/buffer/writeBuffer均无增长；没有以旧帧代替 |
| B失败后恢复A | 编码/提交前/提交后故障接受增量0/0/1，恢复均真实submit1；全部原Shader字节一致，center还与原A相同，输出view已解除借用 |
| native生命周期 | blank-view部分创建失败、实际material group创建后被保留并取消，前后GPU账本一致，错误显式返回 |
| 退出 | textures/buffers/registry=0，pending/admission/native/local/owned/shared账本=0，非预期WebGPU错误0 |

新增2项Node为直接原结构断言。全量1452/1452 Node、四环境strict、普通三入口205输入通过；Scene17/Resource9不变。完整浏览器回归执行/同SHA复用分布见本切片`currentState.json`与`checkpoint/provenance.json`。

## 保留的失败与经验

1. 实现前两项原结构规格因新Shader尚缺失败；类型检查也保留两次夹具的readonly字段错误与改正记录。没有跳过断言。
2. 首次UNORM参照假定清屏alpha0.5量化成128，GPU实际输入为`[64,32,16,127]`，造成最大0.002972差异。已保留失败目录`browser/2026-10-29T21-58-14-297Z/`。改为从真实GPU读输入字节再应用独立oracle，不改变产品解码、不放宽1e-6门限。
3. 第一次故障夹具在`endFrame`提交器之前注入消费者，处于`Backend.draw`的effect/abort范围之外，异常遗留active事务，后续只有旧读回数据。保留`browser/2026-10-29T21-59-48-446Z/`。已把注入移到实际effect.encode调用内；正确门禁同时验证原A像素、accepted serial和资源归零，不能凭旧像素相同宣称恢复。
4. 缓存策略必须按当前消费者真实更新顺序判断，不能因别处需要无效位就机械添加；本消费者在native编码前记录已stage的B身份，恢复A自然触发重写，保留原流程。

## 命令和剩余工作

```text
node tools/runUnitTests.mjs tools/projectConfig.json
node tools/typecheck.mjs tools/projectConfig.json
node tools/build.mjs tools/projectConfig.json
node tools/runAtmosphereHdrCompositionAcceptance.mjs tools/projectConfig.json
node artifacts/migration/imageryPersistentCache/runRegressions.mjs artifacts/migration/atmosphereHdrComposition/regressionConfig.json
node artifacts/migration/atmosphereHdrComposition/captureCheckpoint.mjs artifacts/migration/atmosphereHdrComposition/captureConfig.json
```

完整SHA快照、差异、测试身份和回滚步骤保存至本切片checkpoint。原UNORM兼容消费者仍是普通默认路径；独立测试probe不是普通公开HDR完成。下一项连接普通HDR owner/API/协议与真实准备/采用、resize及原8恢复状态；再接内部UE Film/LUT、完整MRT/motion、TAA和主屏20层综合性能。

日月真实历表已经迁自Cesium并接Scene Clock；EOP/XYS精密数据加载仍未接。不新增全分辨率FPS/p95/p99/CPU/GPU/显存/GC/长测结论；129层测试继续停止，旧工程和旧正式Worker未修改。
