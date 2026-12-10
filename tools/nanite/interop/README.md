# 原生共享包互操作工具

最新：[v3独立块验收](../../../docs/naniteIndependentChunks.md)通过。2,771细节块和10,371依赖可Range寻址，真实loopback测试及一次UE候选出图通过；该轮预算结束。参考HTTP读取器尚未接入浏览器/Worker，UE适配器仍完整重建CPU流。

最新进展：[完整03回读通过](../../../docs/naniteFull03Interop.md)，173Nanite＋24玻璃、449根引用、6材质及两视角均正确；2次原生预算结束。当前尚无Web消费者或按页网络流送，以下各轮记录按自身范围理解。

这是固定 UE5.9 提交的隔离诊断工具，不是产品格式加载器。实际结果和限制见[本轮报告](../../../docs/naniteSharedPackagePrototype.md)。本轮 3 次原生预算已经结束，**不得直接重跑保存的配置或追加原生轮次**。

后续独立[热身配对复核](../../../docs/naniteSharedPackageWarmupPair.md)已通过，两视角像素差均为 0；该轮仅 2 次原生运行，预算亦已结束。旧三次失败记录保持原样。以下默认命令用于旧数据，配对数据使用显式 `--paired-capture`。

最新[稳定根引用验收](../../../docs/naniteCanonicalReferences.md)已通过：两份真实导出规范化后均得到相同包；一次 UE 候选完成四条引用安装，双视角像素差 0。该轮明确复用前轮源基线，1 次原生预算结束。v2 只规范化根引用，仍依赖固定 UE 原生布局。

## 文件

| 文件 | 职责 |
| --- | --- |
| `ue/NativeSharedProbe.h/.cpp` | 选中源网格导出；候选 C++ meshopt 解码；从空图构建 transient 资源；固定视角采样和真实路由记录 |
| `ue/InteropModule.cpp` | 仅在隔离工程的 `InteropMode` 启动探针 |
| `packNativeInterop.mjs` | 实际 meshopt 编码、精确回解和新目录发布；不重排索引 |
| `packNativeStreaming.mjs` | 从接受的v2输入构造独立detail meshopt单元、共享details.bin及资源内依赖目录 |
| `createNativePageReader.mjs` | 有界Node HTTP Range依赖闭包读取、内容校验、取消，无默认解码缓存 |
| `packNativeStreaming.test.mjs` | 全2,771块精确重建、原uint16依赖对照和真实loopback传输/错误/取消/重访测试 |
| `canonicalizeNativeInterop.mjs` | 从 v1 中间导出的真实 root fixup 提取资源内引用，写出稳定 v2 副本及逐块 SHA256；原数据只读 |
| `canonicalizeNativeInterop.test.mjs` | 两份真实导出生成同一包、真实 codec 往返及损坏/越界反例 |
| `packNativeInterop.test.mjs` | 真实 codec 的补齐、位置、索引、CRC 和输出不可覆盖测试 |
| `runInteropNative.ps1` | 继承冻结原生参数、检查物理分辨率/GPU 入口并调用有界进程脚本 |
| `verifyNativeInterop.py` | 检查像素、路由和原输入 SHA；配对模式还检查实际采样帧数及进程完成，跨进程原生字节差异只作诊断；不启动 UE，门禁失败退出 1 |

## 依赖和版本

- UE5.9 Preview：`D:/ue_code/UE_5.9-preview-source`，提交 `726c6b8ecaf688541ecab4dac2c4829a86afec84`。原生结构布局不跨提交保证。
- Node v24.15.0，本轮使用 `node:zlib.crc32`；堆上限 2048 MiB。
- 参考 npm 模块：`C:/gitcode/web/cesium_webgpu/cesium-1.142/node_modules/meshoptimizer/index.js`，实际版本 1.1.1。这里只读使用已安装参考 codec，不依赖旧渲染构建产物，也未修改旧项目。
- C++ decoder：官方 meshoptimizer tag `v1.1` 的 `meshoptimizer.h`、`vertexcodec.cpp`、`indexcodec.cpp`、MIT `LICENSE.md`。来源副本与 hash 位于证据 `vendor/meshoptimizer/`、`vendor-identity.json`；隔离模块的 `thirdParty/meshoptimizer/` 编译这些文件。
- Python：NumPy、Pillow，供保存图片的独立比较使用。

## 配置字段

配置示例保存在本轮证据的 `config.json` / `config-corrected.json`。新轮次必须先冻结范围和预算，改用独立的新包、截图及运行目录，不能覆盖旧证据。

| 字段 | 含义 |
| --- | --- |
| `sourceMeshes` | 精确源资产路径；本轮为同空间 1 个 Nanite 与 2 个普通玻璃 |
| `sourceCapture` / `candidateCapture` | 各自固定 front/side PNG 和完成记录的输出目录 |
| `rawDirectory` | 导出 manifest 和原始有效字节 |
| `encodedDirectory` | meshopt 块与候选 manifest；Node 要求目录尚不存在 |
| `meshoptModule` | 显式参考 codec 模块文件路径 |
| `project` | 隔离 `.uproject`；不能指向原工程 |
| `baselineRunRecord` | 记录原生可执行文件、冻结渲染参数的 `run.json`；不是新性能采样指令 |

单块入口上限为 32 MiB，stride 是 4 的倍数、最大 256；原生字节 stride=4，位置 stride=12，索引为 32 位保序序列。清单同时保存有效长度、补齐长度、编码长度及 CRC32。CRC 用于本轮损坏检测，不能作为产品内容身份或安全认证。

## 编译和原生采集边界

仅修改隔离副本：

`D:/aitmp/mapzeta-nanite/.tmp/.build/streamingInterop/ueProject59`。

将维护的 probe `.h/.cpp` 放入该项目模块，`InteropModule.cpp` 对应隔离版主模块 `.cpp`。模块依赖 Core/CoreUObject/Engine/Json/RenderCore/RHI，将 `thirdParty/meshoptimizer` 加入私有 include 路径，禁用 unity 构建。本轮隔离版 `NaniteBenchmarkDriver::BeginPlay` 检测到 `InteropMode` 即禁用自身 Tick 并返回，防止原性能窗口与探针同时运行；不能对原工程作该改动。

完整 UBT 命令及内存/超时见证据 `build-warmup-run/run.json`，使用引擎自带 dotnet、`MapZetaNaniteBenchEditor Win64 Development`、`-MaxParallelActions=2 -NoEngineChanges -NoHotReloadFromIDE`，不用引擎重编译掩盖适配错误。最新热身修正只编译，未运行。

获独立新预算后，原生入口为 `runInteropNative.ps1 -Configuration <新配置> -Mode export|import -RunDirectory <新目录>`。导出从冻结九段地图隐藏其他组件；回读从 `/Engine/Maps/Entry` 启动。原生每次最多 180 秒、private/working 各 12 GiB、入口空闲 RAM ≥16 GiB、运行 ≥8 GiB、整卡 GPU 入口 <60%，保持 2560×1440。脚本不自动决定或续加测试预算。

Node 编码入口：`node --max-old-space-size=2048 <本目录>/packNativeInterop.mjs <新配置>`。编码前后不改变材质、量化、LOD 或三角顺序。

## 已运行检查与复查

原 codec 自检实际执行命令如下，原输出已存在，不能原路径重复：

```powershell
$env:NATIVE_INTEROP_TEST_ROOT='D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-streaming-format-small/codec-selfcheck'
$env:NATIVE_INTEROP_MESHOPT_MODULE='C:/gitcode/web/cesium_webgpu/cesium-1.142/node_modules/meshoptimizer/index.js'
node --max-old-space-size=2048 --test C:/gitcode/web/mapzeta/tools/nanite/interop/packNativeInterop.test.mjs
```

只复查保存证据（写回派生 `verification.json`，不改变原始截图或包）：

```powershell
python C:/gitcode/web/mapzeta/tools/nanite/interop/verifyNativeInterop.py D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-streaming-format-small
```

当前预期退出 **1**，因为 front 未过。比较阈值仍是所有通道最大差 ≤2，两视角都须非黑像素 >1000。`completion.json` 的“采集完成”与原生进程退出 0 不替代独立视觉门禁。

后续配对证据的复查命令（预期退出 **0**）：

```powershell
python C:/gitcode/web/mapzeta/tools/nanite/interop/verifyNativeInterop.py D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-streaming-format-warmup-pair --paired-capture
```

该模式读取四份真实 `*-capture-state.json`，要求切换后至少 64 帧、实际热身至少 8 秒；源包到候选的严格比较不变。UE 注册会重定位原生 CPU 层级中的 GPU 地址，跨进程原生导出并非规范化内容身份；完整差异和 fixup 证明随报告保留，不能据此省略正式资源内引用设计。

## 稳定引用 v2

`canonicalizeNativeInterop.mjs` 的配置包含 `sourceRawDirectory`（v1 中间导出）和 `rawDirectory`（尚不存在的 v2 输出）。运行入口为 `node --max-old-space-size=2048 <本目录>/canonicalizeNativeInterop.mjs <配置>`；随后将 v2 raw 传给现有 packer。当前只验收所选静态小样，引用规则与记录布局见[规范](../../../docs/naniteCanonicalReferences.md)。

针对性测试需要显式设置 `NATIVE_INTEROP_TEST_ROOT` 为独立新目录，`NATIVE_INTEROP_REFERENCE_ROOT` 为两份已保存导出的父目录，以及 `NATIVE_INTEROP_MESHOPT_MODULE` 为已固定真实 codec 模块。既有 `codec-tests-attempt1` 不得覆盖。

单次 canonical 候选的保存证据复查（预期退出 0）：

```powershell
python C:/gitcode/web/mapzeta/tools/nanite/interop/verifyNativeInterop.py D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-streaming-format-canonical --canonical-capture
```

该模式按 `config.sourceCapture` 读取明确复用的接受基线，验证 SHA 绑定、稳定包、采样边界和实际引用安装数量；不把复用基线称为新执行的 source run。

## 完整03模式

完整段配置的 `sourceMeshes` 来自冻结inventory，另含 `expectedNanite=173`、`expectedOrdinary=24`、`expectedMaterials=6`。导出使用 `export-config.json` 将v1中间包写入 `source-raw`；常规config将其规范化到 `raw`、编码到 `encoded`。所有目录必须为本轮独立新目录，不重用旧采集。

读取器按源材质身份和Nanite/普通用法复用材质，只在加载入口核对冲突；实际创建数在候选completion记录。完整段验证检查源/候选组件身份、原始字节、规范化例外、所有根引用安装、材质数量和两次新采样。

保存数据复查（预期退出0，不运行UE）：

```powershell
python C:/gitcode/web/mapzeta/tools/nanite/interop/verifyNativeInterop.py D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-streaming-format-full03 --full-segment
```

## 原型限制与回滚

v3验证入口为 `verifyNativeInterop.py <2026-11-12-streaming-format-chunks证据目录> --streaming-capture`。配置额外需要 `baselineEncodedDirectory`；`rawDirectory`指接受的规范化源，`encodedDirectory`必须是新的输出。运行packer使用 `node --max-old-space-size=2048 <本目录>/packNativeStreaming.mjs <配置>`。测试设置 `NATIVE_STREAMING_EVIDENCE` 指向这份已准备的独立证据目录；结果文件使用wx，不得覆盖原测试输出。

原生适配器支持已审计的常量Unlit材质和当前固定资产集，仍非通用材质或任意不可信包读取器。UE适配器先完整回解CPU stream；v3的Node参考读取器另已验证HTTP范围按需读取，浏览器WebGPU消费者尚未实现。原生布局依赖固定引擎ABI，跨版本规范仍未完成。

正式 Worker、引擎和源工程没有使用候选，无产品回滚动作。停止使用隔离工程即可退出原型；保留原包、三次运行和失败截图。需要恢复本轮最后实际运行的工具时，使用证据 `Source-material-corrected/` 对照，而不是把已编译、未运行的热身版本当成该次运行源码。不得删除证据或覆盖原项目。
## 默认离线预制 Nanite 根页

新生成的 GPU Meshopt 紧凑元数据包，以及合并后的完整 GPU Meshopt 目录，由工具默认产出 `preparedRoots`。`createCompactGpuMetadataAssets.mjs` 和 `combineSegmentCatalogs.mjs` 会一并生成启动文件。已有包可以用 `node tools/nanite/interop/prepareNativeStartupAssets.mjs <config.json>` 转换，配置指定 `catalogFile` 和独立的 `outputDirectory`。生成的 `catalog.json` 中，`transport` 同时列出预制启动对象和当前视角流送用的载荷。

资源服务器按目录提供二进制对象和原有细节页 Range。Scene 调用 `NativeModelCollection.create` 时把目录的 `preparedRoots` 传入同名选项。Scene Worker 最多预取三批根包，每包至多 32 份几何、8 MiB。新版根包包含二进制 LOD 目录、已解码根页、安装参数与选择拓扑，普通玻璃另有预制包。资源传输的 SHA-256 在 Resource Worker 校验，运行时使用各实例的放置矩阵、实际相机和显存地址。

使用 `lodReady` 时，把同一段的组件和玻璃设为相同 `loadingGroup`，通过 `publishStartup` 把加载中的集合接入已有帧提供方。回调收到 `undefined` 时撤销该接入。Scene 按段建立 GPU 选择并读取所需细节，随后在正常帧提交中呈现已就绪整段。旧根包和缺少 `preparedRoots` 的目录仍可读取。两种打包配置都可显式设 `preparedRoots: false` 生成旧格式的对照包。

UE 导出清单的 `meshes` 每份网格只列一次。可选的 `instances` 保留其他组件的来源、变换和材质。最终目录的 `resources` 按几何目录 SHA-256 合并，`glass` 按位置和索引的 SHA-256 合并。入口的首个放置仍读 `id` 和 `mesh`，附加放置使用 `instances[].id`、`mesh` 和可选的 `segment`。调用集合时，把每个附加放置转为 `NativeModelPlacement` 放进对应输入的 `instances`。

共享 Nanite 几何使用 GPU LOD。每个实例按自己的世界坐标剔除和选簇，集合将同一几何的所有实例请求合并后再读页。资源目录、已安装的源顶点和索引、关闭动作均以几何为单位。压缩后的绘制索引按实例计入容量，避免多个实例令同一个输出缓冲区溢出。普通玻璃共用位置和索引缓冲，按各自的变换参加原有排序。当前发布规约只将已验证恒通过的 MASK 送入不透明 Nanite 路径。

## Viewer 清单

运行 `prepareNativeStartupAssets.mjs` 会生成 `viewer.json`，可直接传给 `viewer.scene.models.add({ type: 'nanite', url })`。已有预制包可用 `node tools/nanite/interop/writeNativeViewerManifest.mjs <catalog.json> <viewer.json>` 生成入口。发布时用同一源站提供清单、预制根页与玻璃包、二进制索引以及索引引用的原始 Range 路径。

