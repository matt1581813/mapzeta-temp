# Cesium 独立 HDR 显示消费者验收

日期：2026-10-30，北京时间。前置完整检查点：`hdrConfiguration/checkpoint/sourceSnapshot/manifest.json`（1388份SHA）。本项只接受独立display消费者，普通环境的共同线性HDR合成/影像profile/公开API与内部UE GPU消费者仍待连接。

## 实际实现

- `src/render/features/postProcess/PostProcessColorPass.ts`：现有Shader/管线/绑定缓存和UniformPageSet的native生命周期边界；稳定descriptor、参数字节、绑定和地址复用，不拥有目标/出帧/submit。
- `hdr/HdrDisplayConsumer.ts`：原Cesium曝光、五tone、inverse gamma和独立兼容显示控制；参数意义/来源与UBO字段注释保留。
- `hdr/shaders/hdrDisplay.wgsl`：原64字节ABI，原fragment数学不变，只把固定vertex buffer改成等价vertex_index三角形。

原native顺序为premultiplied common HDR先除alpha，乘Cesium线性曝光，执行原tone和1/gamma，按UNORM范围clamp，再乘alpha输出。alpha<=0直接零。原兼容分支单独执行Reinhard/artistic控制及sRGB分段编码，不与native叠加两次gamma。当前不含自动曝光或UE Film。

原资源/程序/参数准备只发生在创建边界；encode不重复解析配置/源码、查源纹理注册表或创建字符串key。实际异步prepare仍检查已发生的取消/设备/owner退休，迟到native结果需要回收。同步encode保留未准备/已销毁与当前uniform地址生命周期约束。

同帧参数真正改变且旧地址已编码时，分配另一个地址并在原事务结算后回收旧地址；稳定帧使用同一地址。CPU descriptor和动态offset容器复用，不能池化已结束的native pass encoder。当前output view只在同步native编码期间借用，所有出口清除。

## 原数值与实际 GPU

来源冻结为 `artifacts/migration/cesiumHdrDisplay/reference/manifest.json`，10份正式源/原规格/原硬件页。先迁原gamma/64字节断言和原540loop输入/CPU独立GLSL期望，再迁实现；缺实现失败保留。测试预期从冻结原CPU参考表达式生成，未从产品WGSL推导，原<=1byte门限未放宽。

| 门禁 | 实际结果 |
| --- | --- |
| 原gamma/ABI规格 | 原曝光/1gamma/native分支和兼容sRGB表达式保留；实际64字节布局通过 |
| 原540数值 | 5tone×3曝光×3gamma×3alpha×4颜色；真实FP32输入→UNORM读回，最大误差1byte，原门限通过 |
| 补充4种兼容对照 | 原未改vertex-buffer shader使用独立native pipeline和参数buffer，与产品同次Scene submit；四组输出逐byte完全相同。不是原4项common-HDR合成测试 |
| 同帧A/B/A | 原一consumer，三个实际地址0/256/512，一次submit；A两次输出[52,186,242,255]逐byte相同，B为[94,230,251,255]；此处为实际BGRA顺序 |
| 稳定24真实帧 | 真正转交OffscreenCanvas、Worker rAF、原Backend draw/queue.submit/compositor；24submit/24HDRpass（另有原surfacepass），texture/view/group/buffer/writeBuffer无增长 |
| 未准备/已销毁 | 原错误明确保留，不留下output view借用 |
| 部分native UBO绑定失败 | 真实buffer创建后失败，部分owner清理，账本回原值 |
| 真实native材质迟到取消 | 不同source身份强制真正新group，创建后扣留，再取消/销毁，迟到返回仍清理；账本恢复 |
| stage/提交前/提交后故障 | 原接受增量0/0/1；均恢复新帧和**原A像素**，output view全部清除 |
| 最终退出 | textures/buffers/registry均0，非预期WebGPU错误0 |

数值报告明确记录实际format；例子中的expected按native通道顺序显示，RGBA输入不与BGRA读回混淆。

## 本轮捕获并修复的真实问题

新故障像素门禁实际复现了“已显示A→改写B→native pass编码失败→恢复A却显示B”。失败像素为BGRA `[94,230,251,255]`，期望A为 `[52,186,242,255]`，见 `native-reverted-parameters-before.log`。

原因是`HdrDisplayConsumer`在native编码前就改写私有参数和uniform staging，但缓存的`_cesium`身份仍是成功的A。编码抛错后，UniformPageSet按原正确语义保留待上传的B；恢复A时缓存仍以为A有效，走markUsed，因而继续上传/使用B。这不是帧调度或GPU等待问题。

最小修复：在真正修改参数时先将`_hasValues=false`，只有本次encode成功才重新标记有效。恢复A会完整重写参数；不增加每帧校验、序列化或try/catch。原64字节数学、UniformPageSet/FrameTransaction及限帧器未改。修复后同一故障流程、540数值、兼容对照和三种故障均通过。

before/after源码与实际失败报告/源身份保存在 `bugEvidence/`；所有不利样本保留，没有以只恢复submit计数代替恢复像素。

## 构建、回归与剩余工作

全量 **1443/1443 Node**，main/render/resource/tests四组strict；普通三入口 **199** 输入，Scene17/Resource9不变。**61组**浏览器证据核验：**15组**当前执行，**46组**相关源码/产物SHA一致后复用。本消费者未接普通运行图，不能把standalone通过算成普通Scene HDR完成。

命令：

```text
node tools/runUnitTests.mjs tools/projectConfig.json
node tools/typecheck.mjs tools/projectConfig.json
node tools/build.mjs tools/projectConfig.json
node tools/runCesiumHdrDisplayAcceptance.mjs tools/projectConfig.json
node artifacts/migration/imageryPersistentCache/runRegressions.mjs artifacts/migration/cesiumHdrDisplay/regressionConfig.json
node artifacts/migration/cesiumHdrDisplay/captureCheckpoint.mjs artifacts/migration/cesiumHdrDisplay/captureConfig.json
```

下一功能：真实共同线性HDR合成和普通环境采用，保留原4合成、20影像、8状态恢复与公开配置/主线程所有权；随后内部UE Film/LUT、完整MRT/motion、TAA与主屏20层综合性能。原完整硬件恢复规格尚不能算通过。此小画布功能验收没有FPS、p95/p99、GPU/CPU、显存、GC或长期卡顿结论；129层停止，旧工程未改、未替换旧正式Worker。
