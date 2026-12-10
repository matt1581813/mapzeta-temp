# UE、MapZeta 与旧 Web：调用链、CPU 成本和 meshopt 执行端

2026-11-17 后续实现、真实完整03段验收和已对齐UE测试见 [Nanite剩余优化与性能对照](naniteCompletion.md)。下文保留2026-11-16分析时的源码状态，不代表GPU LOD/meshopt仍未实现。

后续实施进度：[第一阶段参数批量上传](naniteUniformBatchStage1.md)通过334项相关测试及一组真实短测，移动上传197→1次/帧、静止打包459→0次/帧，两机位PNG完全一致。以下保留此前只读分析和原CPU采样范围；View拆分、GPU LOD及GPU meshopt仍未迁入。

2026-11-16。本轮只读对照实际源码和已有运行证据，补充历史截图拼版；没有新增模型运行、性能采样或产品补丁。当前模型消费者为 173 个原生虚拟几何组件＋24 个普通玻璃组件，尚未接入普通 Viewer/HDR/TAA。

## 结论

1. **当前 meshopt 在 Resource Worker 的 CPU/WASM 中解码。** Scene Worker 的 compute shader 随后展开原生 Nanite 页的位置、法线和三角形；这两层不能混称为 GPU meshopt。
2. **已知的稳态移动 CPU 热点是 CPU 簇 LOD 和逐模型 uniform。** 已保存的完全驻留移动窗口没有新请求、页安装或 compute；该窗口的每帧成本不能归因于反复 meshopt 解码。
3. **旧 Web 确有可参考的 GPU meshopt、GPU 层级选择和间接绘制实现。** 目前没有将这些管线迁入 MapZeta。其算法可以分项参考，旧 NPVG 层级资产和整套提交管理不应直接替换当前已验证契约。
4. 既有 CPU profile 尚有 39.98% 的移动非空闲样本为未归因的 `(program)`；这次没有完成所有 CPU 或长停顿归因，也没有新的 UE CPU profiler。

## 先纠正 UE/Web 对照条件

历史 UE 建图配置和 Web 目录中的相机输入不同，原截图的构图也不同。目前没有历史 UE 运行时相机矩阵来证明它们相同。因此撤回“同相机／同轨迹性能对照”的含义，保留各次原始结果。

| 留存输入，单位 cm | UE 历史建图 | Web 当前互操作目录 |
| --- | --- | --- |
| 相机位置 | `[11000, -11000, 17800]` | `[-0.0000267, -20729.5772, 18776.9300]` |
| 目标点 | `[0, 0, 17800]` | `[-0.0000267, -0.0000381, 17795.7153]` |
| 相机输入来源 | `ordinaryDefault.config.json` → `prepareUeChinaZun.py` | `NativeSharedProbe.prepareCamera` → `buildFull03Catalog.mjs` → `catalog.json` |

UE 的 311.06/308.60 FPS 是历史未限帧 offscreen 测量；Web 的 238.80/235.77 FPS 是 CPU 诊断条件、真实浏览器呈现下的结果，且发生在叶簇补丁之前。**不能用这些数值计算严格的引擎性能差，更不能由截图证明像素等价。**

对比图只把两张原 PNG 等比排版，已明确标注上述限制：[UE/Web 历史截图](../artifacts/migration/naniteInvocationComparison/ue-web-comparison.png)。原图 SHA 和相机来源见同目录 `imageEvidence.json`。本轮排版浏览器禁用 GPU，没有模型、Scene Worker 或 WebGPU 设备。

## 1. 每帧调用与 UE 的分工差异

当前 MapZeta 实际路径：

```text
Worker rAF → FramePipeline.render
  → NativeModelCollection.prepareFrame
    → 各 NativeGeometrySet.prepareFrame
      → NativeLodState.select / _scan：CPU 层级、簇可见性、投影与 cut 选择
      → _updateDemand：请求集合、依赖和取消／请求状态
      → NativeRootPrimitive.prepareRangeFrame / prepareFrame：模型矩阵和视图字段
  → WebGPUBackend.draw：每个 draw range 调用 bindings.writeUniforms
    → prepared writer → UniformPageSet → queue.writeBuffer
    → 缓存 bundle／普通索引绘制 → 原有 queue.submit 和呈现
```

| 工作 | 当前 MapZeta | UE 5.9 源码中的对应分工 |
| --- | --- | --- |
| 层级／簇 LOD、可见簇选择 | Scene CPU 为各资源遍历；迟滞可能追加扫描 | `AddPass_NodeAndClusterCull` 调度 GPU `NodeAndClusterCull`，使用间接调度 |
| 请求处理 | CPU 从选择结果整理需求、传递依赖并发出实际请求 | GPU 簇处理产生流送请求，CPU 流送管理继续组织 I/O 和安装 |
| 相机公共参数 | 在每个模型 uniform 中重复保存视图矩阵及相机 high/low | `FViewInfo::CreateViewUniformBuffers` 建立 View 参数；GPUScene 管理 primitive/instance 数据和脏更新 |
| 绘制输入 | CPU 合并并发布物理 BANK 的索引范围，复用 bundle | Nanite GPU cull/raster 工作队列和参数；CPU 仍组织 RDG、批次、流送及普通组件 |
| 驻留几何 | 安装时 GPU 展开为 f32 位置／法线及 u32 索引 | 保持 packed cluster 数据，GPU 绘制路径解码量化位置等属性 |
| 本次玻璃 | 普通玻璃组件排序和索引绘制 | 历史性能基线也是普通默认玻璃，不能称为所有玻璃都走 Nanite |

这表明当前实现已消费原生目录并保持页生命周期，但**每帧选择与绘制组织仍是 CPU 驱动**。UE 的收益不能只归给“使用了 Nanite 格式”。表格是源码分工对照，不是新测得的 UE 函数耗时表。

### 已有采样把 CPU 指向哪里

来源为 [CPU 诊断](naniteFull03CpuProfile.md) 中的移动非空闲样本，互斥分类，不是精确函数 CPU 毫秒：

| 类别 | 样本比例 | 已确认的实际调用 |
| --- | ---: | --- |
| LOD 选择 | 31.72% | `_scan`、投影、可见性、掩码比较 |
| uniform 打包／页写入／上传 | 12.12% | prepared writer、页写入、`writeBuffer` |
| 请求与驻留更新 | 3.74% | `_updateDemand` 等 |
| 相机／模型矩阵 | 2.55% | 相机和逐模型矩阵运算 |
| GC | 2.17% | V8 GC 样本；不能由此解释所有帧间隔尾部 |
| 未归因 `(program)` | 39.98% | 保留未知，不自行解释为驱动、GC 或抢占 |

可明确指出的重复工作：

- **每组件 LOD。** `NativeModelCollection.prepareFrame` 逐项调用 173 个 set；`NativeLodState.select` 在相机变化时逐项构造同一个相机的视锥，并遍历自己的层级／簇。集合玻璃路径还构造一次相机视锥。共享视锥是可检查的重复计算，但尚无该子项独立耗时。
- **需求扫描仍随选择运行。** `_updateDemand` 的触发条件是 `selectionPasses` 改变，而非最终请求集合改变；即使没有新请求，也会扫描需求和依赖。这解释了完全驻留时为何仍有该 CPU 栈，不能简单删除必要的取消、依赖及容量状态转换。
- **每模型 uniform。** `NativeRootPrimitive` 每组件创建 208B、`pageSlots: 1` 的 uniform；相机变化时更新 MVP、相同的 relativeViewProjection 和 camera high/low。移动窗口实际记录 **929249 次上传 / 4717 个接受帧 = 197 次上传/帧**。
- **打包调用可能更多。** Backend 对每个 draw range 调 `writeUniforms()`，一个 primitive 的多个 range 共用 bindings，因此打包调用数不等于 197 次上传。本轮未精确统计打包次数。静止上传为零也不意味着跳过所有 writer 准备。

当前 shader 确实读取 `model.mvp`，不能以“未使用”为由删掉模型矩阵。共享视图和静态实例数据的改造必须连同 shader 布局、变换次序、high/low 精度及帧接受语义一起验证。

此前唯一叶簇投影补丁已经完成精确 CPU 对照：249466 次选择的掩码、范围、需求和 revision 相同；487 页驻留状态下投影调用减少 46.01%，全 2944 页 ready 时仅减少 1.22%。这不是 CPU 总耗时或 FPS 的等比例收益；补丁后没有 GPU/FPS 复测，正式 dist 未替换。

## 2. meshopt 与原生页解码是两层

### 当前加载调用链

```text
Resource Worker
  HTTP / Range
  → loadMeshoptBlock
    → MeshoptDecoder.decodeVertexBuffer / decodeIndexSequence（CPU/WASM）
    → 对解压后字节检查 SHA-256 / CRC
  → readNativePageInstallation（原生页头、参数、跨页引用地址图）
  → 专用 MessagePort 转移到 Scene Worker

Scene Worker
  → NativeGeometryBank.install
    → nativePageInstall.wgsl / nativePageDecode.wgsl
    → GPU 展开位置、法线、triangle strip 与跨 BANK 引用
  → 正常绘制
```

`meshopt_decoder.mjs` 使用 `WebAssembly.instantiate`。WASM 在 CPU 上执行，不能因其是二进制模块而称为 GPU 解码。

| 当前数据 | 外层 meshopt 模式 | meshopt 执行端 | 后续展开 |
| --- | --- | --- | --- |
| 原生根／细节页 | `vertex`，stride 4，原生页字节流 | Resource CPU/WASM | Scene GPU 原生几何展开 |
| 普通玻璃位置 | `vertex`，stride 12 | Resource CPU/WASM | 位置已是 float32，普通上传 |
| 普通玻璃索引 | `indexSequence`，stride 4 | Resource CPU/WASM | 索引已是 uint32，保留既定顺序 |

CPU 只为原生页准备地址图，不展开位置／法线／strip；反过来，“原生页展开在 GPU”也不代表外层 meshopt 已迁到 GPU。

已保存的完全驻留移动窗口零新请求、零新安装和零 compute。**GPU meshopt 的直接优化对象是流式加载／安装时的 CPU 工作及传输形态，不会消除这个窗口中持续发生的 CPU LOD 和 uniform 成本。** 这次没有 Resource 加载阶段的 CPU 分项 profile，不能断言加载期到底是 meshopt、页元数据准备还是完整性检查最重。

UE 正常 Nanite 使用自己的 packed 页及 GPU 转码，不以 meshopt 作为原生 codec。本项目互操作原型 `NativeSharedProbe.cpp` 加的外层 meshopt 仍由 CPU C++ `meshopt_decode…` 解开，再交 UE GPU 原生转码。这个原型不等于历史 311/309 FPS 所测的原生 UE 资产路径。

## 3. 旧 Web 实现的参考价值与兼容边界

旧根目录：`C:/gitcode/web/cesium_webgpu/cesium-1.142`，以下文件位于 `packages/engine/Source/Scene/Model/Extensions/Npvg/`。

| 实际实现 | 可借鉴内容 | 当前不能直接照搬的部分 |
| --- | --- | --- |
| `NpvgMeshoptGpuDecoder.js` | 真实 WGSL meshopt；多独立流一次 dispatch | vertex 只支持 stride 4/8、header 0xa0/0xa1；triangle 支持 0xe1，**没有 stride 12 或 indexSequence** |
| `NpvgV3PageProvider.js` | `deferGpuMeshoptDecode` 保留压缩流；有 CPU fallback | 旧外层 Zstandard 仍在 CPU；当前加载协议、完整性边界和原生页不同 |
| `NpvgGpuPageResidencyManager.js` ＋ `NpvgSemanticGpuPageAssembler.js` | 按独立语义流批量解码后在 GPU 组装 | 必须适配当前统一 Manager/BANK、安装交接、引用和提交锁 |
| `NpvgGpuHierarchySelector.js` | GPU 层级选择、多视图、Hi-Z 和双输出槽结构 | 旧层级资产／LOD 契约存在历史问题，应继续使用当前已验证的 UE 目录和覆盖规则 |
| `NpvgGpuClusterPullingRenderer.js`、`NpvgSceneBatchRenderer.js` | 正常绘制的间接参数与共享场景数据 | 不直接搬旧 backend 的提交、等待和大 buffer 假设 |

旧 decoder 每个独立流使用一个 `@workgroup_size(1)` 的串行解码线程，多条流并行。它不是一条任意大 meshopt 流可以自动分给成千线程的通用解码器；应保留独立小块和有界批量。

旧 GPU 解码有逐字节正确性记录，且 9 月九段配置实际启用过语义 meshopt。7 月整页编码体积 2.68 倍 Draco 的实验是不同编码布局，不能据此否定后来的语义方案；该实验的 16.256ms 是提交到完成的事务 wall，不是纯 GPU shader 时间。本轮未重跑旧 decoder，不将历史记录当作当前原生页已经兼容。

### GPU meshopt 不能只替换一个函数

当前 CPU 需要解压后的原生页头、引用地址图和 SHA/CRC 校验。仅把 `decodeVertexBuffer` 改成 GPU 调用，后续 CPU 消费者并不会自动消失。

首个可验证对象应是当前 native stride-4 字节流，但仍需解决：

1. 精确对照现有实际编码版本、填充、长度和输出字节；支持相同 header 不代表当前资产 GPU 验收已过。
2. 将必要页元数据放进已验证的独立目录，或在 GPU 准备元数据／引用关系；不能 GPU 解压后全量读回 CPU 再上传来冒充完整 GPU 加载路径。
3. 保留网络输入完整性和损坏输入拒绝语义，明确新的校验位置。不能为了省 CPU 悄悄删掉 SHA/CRC。
4. 玻璃 stride 12 与 indexSequence 需要扩展 codec 或单独调整编码。不能用 triangle codec 直接替代 indexSequence 并默认索引顺序等价。
5. 继续由唯一 Scene Worker 编码 GPU 工作，经现有有界安装及退休路径处理；不新增 GPU owner、无界队列或每帧 completion 等待。

## 4. 下一步的实施顺序

1. **先减少已证实的每帧重复 CPU 工作。** 共享 View 参数与视锥，静态模型变换／high-low 锚点保留为实例数据；按实际 bindings/版本只做必要的 uniform 打包和批量上传。保留 shader 精度和真实提交语义，以单因素比较具体上传数、字节数、选择结果和像素。
2. **再把持续的层级／簇选择迁为 GPU-driven。** 复用当前已验证的目录、父覆盖、原子 cut、BANK 代际与锁；参考旧 GPU selector 及 UE 的任务分工。请求反馈应有界且异步，不以逐帧同步读回或 CPU/GPU 重复遍历作为最终路径。这是独立功能迁移，需要单独的验收切片。
3. **独立验证 GPU meshopt 加载链。** 先做原生 stride-4 的真实字节一致性和元数据依赖闭环，再扩玻璃；同时比较加载 CPU、传输字节、安装延迟、暂存峰值及恢复，而不是只看完全驻留 FPS。

这三项不应混成一次候选，否则无法区分每帧组织、GPU LOD 和加载解码各自的收益。本轮只完成调用对照与证据归档，没有实施以上迁移或追加 GPU 验收。

## 源码与证据索引

- 当前每帧入口：[FramePipeline](../src/render/pipeline/FramePipeline.ts)、[NativeModelCollection](../src/render/features/virtualGeometry/NativeModelCollection.ts)、[NativeGeometrySet](../src/render/features/virtualGeometry/NativeGeometrySet.ts)、[NativeLodState](../src/render/features/virtualGeometry/NativeLodState.ts)。
- 当前 uniform：[NativeRootPrimitive](../src/render/features/virtualGeometry/NativeRootPrimitive.ts)、[WebGPUBackend](../src/render/gpu/WebGPUBackend.ts)、[DrawBindingCompiler](../src/render/gpu/shaders/DrawBindingCompiler.ts)、[staticModelVertex.wgsl](../src/render/features/model/shaders/staticModelVertex.wgsl)。
- 当前加载：[loadMeshoptBlock](../src/resource/codecs/meshopt/loadMeshoptBlock.ts)、[NativePageStore](../src/resource/loaders/nanite/NativePageStore.ts)、[NativeGeometryBank](../src/render/features/virtualGeometry/NativeGeometryBank.ts)。
- UE 源码：`D:/ue_code/UE_5.9-preview-source`，HEAD `726c6b8ecaf688541ecab4dac2c4829a86afec84`。关键符号为 `FRenderer::AddPass_NodeAndClusterCull`、`NodeAndClusterCull`、`FViewInfo::CreateViewUniformBuffers`、`FGPUScene::AddPrimitiveToUpdate`、`FTranscodePageToGPU_CS`。
- [sourceReferences.json](../artifacts/migration/naniteInvocationComparison/sourceReferences.json)：33 个实际源码定位、行号和 SHA、profile 分类、零新增加载和 197 上传/帧复核。
- [imageEvidence.json](../artifacts/migration/naniteInvocationComparison/imageEvidence.json)：原图身份及相机限制。
- 文档修改前快照和 SHA：`.ai/subagents_tasks/2026-11-16/nanite-invocation-comparison/baseline-docs/` 与 `document-baselines.json`。本轮没有修改 TS/WGSL、UE、旧 Web、模型或正式 dist。
