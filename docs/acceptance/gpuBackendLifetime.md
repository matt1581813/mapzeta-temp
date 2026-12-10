# Backend原生工厂、帧生命周期及Pass名称验收

2026-11-01。本切片通过；模块5及全部14模块仍未总验收。产品仅补齐稳定surface pass描述符的语义label，其他新增内容为测试和证据。

后续[真实GPU故障/重建验收](gpuFaultLifecycle.md)已完成，最新1688CPU/strict4、Backend17项当前测试；新增内容只为测试，原产品label修正保持不变。下表基线/候选数字保留本切片当时结果。

## 实际遗漏与修正

原WebGPURenderBackendSpec第14项要求logical pass label进入原生render pass。MapZeta的FrameGraph已有`Forward opaque surface and motion`，但Backend的稳定`_pass`只设置colorAttachments，实际native描述符丢失名称。

新增生产实现测试先失败：实际undefined，期望上述已准备名称，见`passLabelRed.log`。产品仅在`WebGPUBackend.ts`的稳定描述符初始化赋`scenePassDefinitions.forwardOpaque.label`，原描述符仍跨帧复用。没有新增帧检查、JS字符串拼接、GPU pass、对象缓存或资源退休策略。WebGPU仍按原生API处理传入标签；本轮未测它的性能开销，也不宣称FPS/GC收益。

实际GPU验证直接读取四个新`GPURenderPassEncoder.label`，全部等于准备名称；不是只读测试自己构造的描述符。原四格式/HDR像素、默认四帧四submit四native pass/一个描述符，以及退出资源0断言全部保留。

## 14项当前实现测试

新增`tests/render/gpu/WebGPUBackend.test.ts`，native API端口是唯一double，FrameGraph、Backend、DrawBindingCompiler、资源注册和帧事务均为实际产品实现：

- 原生异步render/compute Promise直传；缺失原生async工厂时原错误传播，零同步fallback。
- binding/layout描述符直传及scope平衡；两个held-native完成按各自scope失败/成功，pop先调用再await。
- canvas configure失败时销毁已取得device，未启动帧或分配业务资源。
- native映射buffer/texture描述符与身份注册；映射数据由明确调用者写入，不把测试写内存冒充旧Backend完整上传API。
- general buffer/texture逻辑退休立即生效，物理销毁分别等真实submit、abort或submit拒绝后的discard；最终账本0。
- invalidate后旧引用失效、拒绝新资源、已有资源仍可物理释放，设备代际和destroy保持一次。
- native finish失败不推进提交serial，下一帧实际新编码/提交恢复。
- depth替换view失败保留原尺寸/身份，成功替换后旧身份失效，Reverse-Z clear为0。
- 真实准备bindings的24个直绘帧，24encoder/24pass/24submit，原生描述符身份1，BindGroup只创建1次；这组CPU端口观察不是硬件FPS或像素证据。
- 上述logical pass label的先红后绿与实际native标签读取。

第一次13项中12过/1失败是Node夹具缺浏览器GPUTextureUsage常量，尚未进入depth业务断言；保留targetedTests.log及nativeFixtureBeforeConstants.ts。只在外部native夹具补标准常量并恢复原环境后13项通过，产品无常量fallback。随后新增的第14项才复现真实label遗漏。

## 基线与候选

证据根目录：`artifacts/migration/backendContractAudit/`。

| 检查 | 修改前 | 修改后 |
| --- | --- | --- |
| 完整CPU | 1684通过；独立label红测失败 | 1685通过 |
| strict与普通构建 | strict4、三入口/457源输入通过 | 相同检查通过 |
| GPU resources | 真实资源/读回/失效/退出通过 | 通过 |
| FrameTransaction | 上传失败、提交后异常、重试/退出通过 | 通过 |
| SceneFrameGraph | 原像素/失败/资源断言通过 | 原断言及4个真实native label通过 |
| 普通Viewer smoke | 初始化/静止新帧/resize/销毁/重建通过 | 通过 |

核心命令为`npm test`、`npm run typecheck`、`npm run build`，以及`node tools/runGpuResourceAcceptance.mjs`、`runFrameTransactionAcceptance.mjs`、`runSceneFrameGraphAcceptance.mjs`和`runBrowserSmoke.mjs`，四个运行器均传`tools/projectConfig.json`。

修改前1199条、修改后1202条实际源码/JS/工具/结果引用分别绑定baselineSourceManifest和candidateSourceManifest，内容按SHA归档；三组GPU Worker内存重建JS与实际运行bundle相同。普通497项源/产物中，产品源码只改变Backend这一处，非“497项仍全同SHA”；实际diff、回滚原件与最终结果见checkpoint。没有重跑全部浏览器门禁，也没有性能长测。

## 原Backend93项的范围

93个原literal注册只读冻结，body/hook均未执行。本切片完成8项明确映射：3等价、5API适配；后续故障切片使累计变为3等价/8API适配。18项明确属于后续透明/MSAA或NPVG/Nanite/间接绘制/page-read能力，按firstRelease第2、3节后置，**不计通过**。最新其余64项仍须核对实际首版要求及证据，不能靠新测试把旧93项全部标绿。

此前Shader接口100项的50等价/50API适配映射继续保留其历史来源；不把本次小修正冒充全模块/全部旧测试通过。完整14模块、20/100层性能、207.1ms非GC长尾及原100层网络失败继续未完成；用户所选128×128 Low仍为隔离参考，129层保持停止。

## 回滚

先核对当前Backend SHA等于candidateSourceManifest，再恢复`baseline/src/render/gpu/WebGPUBackend.ts`，重新构建三入口；后续有人修改时只撤回新增label字段。`WebGPUBackend.diff`可检查唯一产品变化。旧Cesium工程只读，无Git初始化、提交、推送、删除或旧正式Worker替换。
