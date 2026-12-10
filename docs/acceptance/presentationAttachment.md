# 呈现附件简写迁移验收

2026-11-01。本项功能通过；完整14模块迁移、剩余36项Backend契约及综合性能继续未完成。

## 具体补齐的旧优化

旧正式Worker已在设备初始化选择标准`GPUTexture`颜色附件写法；MapZeta此前仍对每个当前画布纹理调用`createView()`。匹配20层对照中，稳定帧旧版显式view=0、新版=1，构成已验证的机制差异。

现在由`src/render/gpu/selectPresentationAttachment.ts`在Scene Worker初始化时，用有效1×1目标探测一次原生WebIDL。支持时直接返回每帧新借到的当前纹理；旧浏览器同步TypeError则选择显式view函数。其他错误原样抛出，临时纹理在finally销毁。探针只有一次texture/encoder/pass，**不finish、不submit**，不进入GPU资源缓存。每帧调用已选函数，没有能力判断或参数检查。

WebGPU仍可能为纹理附件创建内部临时视图；本项减少的是显式JS/Blink包装对象，不声称消除所有原生view或测得Dawn注销量下降。

## 代码和所有权

- `gpu/WebGPUBackend.ts`保留一个选定函数，在现有`getCurrentTexture`和过期纹理退休之间使用；原FrameTransaction、Worker rAF、提交/丢弃及新帧语义不变。
- `pipeline/contracts/SceneFrameEffect.ts`及环境、HDR、UE输出、MRT检查消费者的**输出附件**采用原生`GPURenderPassColorAttachment['view']`类型；共11个已有产品文件及1个新增选择器。
- `PostProcessColorPass`的采样输入`sourceViews`、GBuffer/场景颜色/深度和历史纹理仍是明确的`GPUTextureView`；未把采样绑定放宽为任意纹理。
- main仍拥有DOM/输入/配置，唯一Scene Worker拥有场景/GPU/帧提交，Resource Worker通过专用端口交付资源/CPU结果。构建检查三个隔离入口；本项没有主线程渲染或RPC新增。
- CPU端保留双精度、高低位位置和Reverse-Z约定；无log深度、Shader、限帧、画质、pass合并、预算或无界资源池改动。

## 原测试与基线

证据目录：`artifacts/migration/presentationAttachment/`。

- `reference/manifest.json`保存正式选择器原字节（SHA `df9d2c4955f8fbec87bc9c55c6698816c51211fb63cf7ab4aab146c5872aa3c4`）及旧CPU/硬件规格。测试规格从只读旧工程冻结，未独立宣称其历史SHA已经证明。
- 原4项选择器核心断言适配至真实新生产函数：新纹理原样返回且无createView、WebIDL回退、非WebIDL错误传播、encoder工厂TypeError不被吞掉。旧Jasmine body和旧硬件Worker未原样执行，不将适配记作它们原体通过。
- 新Backend业务红测在修改前为原3生命周期通过、新“零显式视图”失败；实际得到两个view对象，非缺模块编译失败。实现后4项全通过。旧浏览器回退分支仍执行原重复身份/失败submit/resize/销毁断言。
- Node原生端口补齐初始化API，并先断言一次探针纹理已销毁、submit=0，再开始原操作计数。没有以产品缺失API回退或删除旧数值断言应付夹具。
- `baseline/nativeManifest.json`冻结修改前太阳/Bloom与MRT门禁的实际547份输入/输出。候选像素与此新基线直接比较。

## 实际验收

| 检查 | 结果 |
| --- | --- |
| 受影响CPU | 150/150 |
| 全量CPU | 1714/1714，0失败 |
| 严格类型 | main/render/resource/tests四套通过 |
| 普通构建 | 3隔离入口，458源码输入 |
| 太阳/Bloom基线对照 | 16状态画布SHA逐项相同，原生pass数量逐项相同 |
| MRT及显示基线对照 | Off/Cesium/UE三路径×6通道，共18通道SHA相同；三条显示与恢复SHA相同 |
| 相关原生回归 | SolarBloom、MRT、PostProcess、HdrComposition、SceneFrameGraph、TemporalEnvironment共6组重新运行通过 |
| 双HDR＋TAA | 真实20层、每路径32移动帧和32时钟帧、当前位置大气捕获、Off完整恢复及资源0通过 |
| 新20层实际帧 | 192×192、121静止新submit、4319移动新submit、初始化与相机恢复画布SHA等于修改前 |

稳定121帧：显式呈现view由1/帧变0/帧，仍为每帧1次画布借用、1个command encoder、1个command buffer、1次submit，render pass仍为3/帧。移动加载仍有合法mipmap/资源view，不能将其全部视为呈现包装；实际平均约0.01667显式view/帧。最终buffer/texture/registry/request全0，两个Worker关闭，无非预期WebGPU错误。

实际观察为NVIDIA/Lovelace，本机支持纹理附件简写；旧WebIDL回退仅原生API端口测试通过，未在旧硬件浏览器独立实测。

## 失败、范围与回滚

`baselineRed.log`保留3绿1红。`typecheckFirst.log`、`typecheckFinal.log`保留调试executor和两个测试输出声明未放宽的类型失败；修正输出类型后四套strict通过，采样输入类型保持原约束。

未重跑整个109组功能集；本次只有6组相关新执行与新增20层功能门禁。未追加十分钟性能或GC/ETW窗口，不将本项说成47ms非GC长尾修复，也不能把此前489输入的旧优化对照当作当前490输入版本性能。旧官方Native100和匹配20层两轮预算仍终止，129层不测试，Low128未采用。

后续继续RenderBundle、移动uniform上传/批量提交和36项Backend/14模块总审计。现有性能观察器停止后导出累计counter的边界问题单独待修，不混入本次产品补丁。

运行命令及实际结果路径见`regressionProgress.json`与`checkpoint/gateResults.json`；CPU、strict、构建和新20层功能日志均同目录保留。`checkpoint/sourceSnapshot/manifest.json`、`sourceDiff.json`、`provenance.json`记录当前字节、具体12产品文件、core不变及源绑定验收。还原11个已有产品文件的基线快照并重建三个入口可回滚；新增选择器若需移出，必须按用户同盘安全回收规则处理，不永久删除。旧工程和6个Cesium正式产物未替换。

本项起始baseline完整覆盖产品/core，另外仅选择相关夹具；最终snapshot覆盖当前整个声明目录。因此`sourceDiff`中baseline未记录的非产品文件只表示首次收录，不能据此声称它们均在本项新增。真实产品改动以明确核验的12路径为准，完整说明同存`baselineQualification`。
