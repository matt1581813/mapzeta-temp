# Web Mercator 影像重投影验收

日期：2026-10-29，北京时间。模块 10 的重投影资源准备切片通过，普通影像链和完整首版迁移继续。

## 实现

- `src/shared/imagery/createImageryReprojectionMesh.ts` 使用固定 `@cesium/core` 的 WebMercatorProjection/lerp，生成原 2×64 positions、128 个 T 和 378 个 uint16 indices。允许跨日期线；保留 native root 单 ULP 端点与不可表示纬度跨度的拒绝语义。边界只在计算入口检查，不在行循环重复验证已经证明的有限范围。
- 返回数组改为每结果独立所有权，避免后续 CPU Worker transfer 分离另一个任务的 index cache。原 TerrainProvider indices 的对象身份断言改为独立原代码生成的全部索引数值一致，不声称旧共享引用身份仍相同。
- `src/render/globe/imagery/ImageryReprojection.ts` 消费现有 Backend 和显式共享 TextureMipmapGenerator。构造时验证同 Backend；mipmap 服务公开 readonly backend 身份供此边界使用，未增加设备、registry、帧循环或限帧逻辑。
- `prepare({sourceTexture,outputTexture,rectangle,signal?})` 在入口接收同 owner、不同 native texture、匹配尺寸/格式、2D/单层/单采样、合法 mip/usage。rectangle 在任何 await 前转为数值 mesh；后续只检查真实取消、parent 退休和设备代际。
- 每个 profile 共享静态 position/index buffer、sampler、Shader/管线和布局。并发任务各持 512 字节 Mercator T buffer，不会覆盖另一任务的数据；有活跃需求的调用者共同准备静态资源，第一调用者取消不取消第二调用者，全部取消才停止共享初始化。
- `encode(prepared,encoder)` 单次编码一个 mip0 重投影 pass，再编码共享输出 mip 链；不创建/finish/submit encoder，不标记 Imagery ready。部分编码失败也消耗收据，调用者必须丢弃该 encoder。
- 临时行 buffer、绑定和 mip 租约在 `release` 退出；source/output 保持 caller-owned。视图使用 Backend parent/mip cache，不扫描无关纹理，不创建第二份强引用 view 索引。实际帧内编码后可立即 release，物理 buffer/texture 退休等同一帧 submit/abort；外部裸 encoder 需要先提交再 release。
- 两份静态 WGSL 位于 `src/render/globe/imagery/shaders/reprojectionLegacy.wgsl` 与 `reprojectionLinear.wgsl`。body 与冻结 artifact 的两种构造逐字相同，只增加来源注释，没有在运行时拼 Shader。

此 pass 属于影像资源准备，新增输入时执行一次；没有给稳定渲染帧增加全屏 pass。没有逐帧配置复查、JSON 视角 key、主线程 RPC、补帧 timer 或产品 GPU-idle 等待。

## 颜色语义

| profile | 输入/输出 | 行为 |
| --- | --- | --- |
| `legacy` | rgba8unorm | 原 Cesium 网格 T 和原生线性采样，不增加 gamma 转换 |
| `linear-lighting` | rgba8unorm-srgb | 原 artifact 的 fragment row interpolation 与四次 textureLoad；native sRGB 解码/编码，alpha 线性处理 |

profile 在 owner 构造时固定，不能隐式跨格式转换；未来普通影像消费者按其真实颜色配置创建/替换 owner。

## 原测试与适配

正式重投影、边界 helper、CPU mesh 和 Shader artifact 四份原源码，以及 mesh/reprojection CPU、hardware 三份原规格，均在实现前冻结于 `artifacts/migration/imageryReprojection/reference/`。CPU 转换和原浏览器页/Worker 转换先保存缺模块失败，再迁入生产实现。

- **4 项原 mesh 行为**：独立执行未改的原 helper 得到五组数值；另实际运行原 WebMercatorTilingScheme 获取 root tile。全部 positions/T/indices 与 MapZeta 逐项精确一致；非法/高纬/不可表示跨度继续拒绝。生成器核对关键原源码的正式 SHA，不用新算法生成期望，不把该核对称为完整 import 闭包审计。
- **27 项原重投影行为组适配**：class-backed owner、六种共享冷启动、两个异步准备阶段、artifact 取消、部分编码、防 replay、pass 顺序、并发 T、非法配对、owner 不匹配、取消/失败/销毁/失效、重复资源/view 稳定和不扫描无关纹理。运行真实 Backend、registry、缓存、管线、mipmap 与 reprojection；mock 仅为外部 native device/context/encoder。
- **3 项补充 CPU**：linear-lighting row binding、实际帧内延迟退休、真实 output mip 绑定等待期间取消；两位冷启动调用者都取消后也可重新准备。
- **原 3 个硬件测试体保持不变**：256² 非对称图案的全部 mip、纬度/日期线与 100 次并发/循环，保留独立 bilinear/64-row oracle、≤2/255 误差、日期线完全一致、资源/cache 回到基线的断言。仅调整 import、native owner 创建和 wrapper API；新测试中的图像上传 fixture 使用真实 queue 与实际 mipmap 服务，不据此宣称普通影像上传链已经迁入。
- **2 项补充硬件**：高对比 native sRGB 全链像素；实际 frame 编码后立即释放 prepared、source/output 和 reprojection，读回最后一级 mip，验证真实提交/退休。

显式内部差异：旧 DrawCommandCompiler 的每任务准备映射为一次共享 native pipeline；旧 artifact 异步阶段映射为现有 immutable ShaderSource 准备；信号使用真实 AbortSignal；非法新接口使用 TypeError，不承诺旧 DeveloperError 类兼容；不模拟旧 ShaderSystem/资源 ID/viewKey 内部表示。原有 native 纹理维度由实际工厂保证，不重复复制其元数据。小 buffer 的 queue.writeBuffer 在准备期执行；没有声称延续旧“prepare 无上传”的抽象层描述，但 prepare 仍不创建 encoder 或提交。

原 hardware 私有 fallback 字段不再可读；实际 adapterInfo 为 NVIDIA Lovelace，并拒绝匿名/软件适配器，不声称私有字段检查相同。原 hardware 中的 queue completion waits 只用于有界 readback，产品实现没有新增此等待。

## 实际结果

| 项目 | 结果 |
| --- | --- |
| 全套 Node | **1132/1132**，无跳过；新增 34 = mesh 4 +原行为适配 27 +补充 3 |
| strict | main/render/resource/tests 四环境通过 |
| 普通构建 | 三入口、**118 产品输入**，Scene **v11** / Resource **v9** |
| 重投影真实 GPU | **5/5**：3 原测试体、2 补充集成；无非预期 page/Worker/GPU 错误 |
| 原 legacy 图像 | Mercator 与线性纬度替代的最大差异 200；mip 对原 box reference 最大差异 0.5/255 |
| linear-lighting | base 最大误差 **0.6401/255**；mip 最大误差 **0.7649/255**；与错误的原色空间滤波相差 **73.2064/255** |
| 实际提前退休 | 读回 `[17,83,211,255]`，Scene submit serial=1，退出后 registry 归零 |
| 本轮执行门禁 | imageryReprojection、textureMipmaps、imageryArrayPool、terrainFillGlobe、quadtreeLifecycle 五组通过 |
| 其余证据 | 20 组既有通过结果按源码/输出 SHA 重新核对后复用；共 25 组有效证据，不声称本轮重新运行了全部 25 组 |

主结果：`artifacts/migration/imageryReprojection/browser/2026-10-28T21-03-52-406Z/results.json`。包含 profile 误差和原控制图案 console 数值。console 中默认 favicon 404 为页面图标请求，无 pageerror、Worker 或 GPU 错误。

命令/日志：`npm test` → `unit-complete.log`；`npm run typecheck` → `typecheck-complete.log`；`npm run build` → `build.log`；`npm run test:imageryReprojection`。单独 CPU 为 `node tools/runUnitTests.mjs artifacts/migration/imageryReprojection/reprojectionTestConfig.json`。本轮执行记录见 `executedRegressions.json`；合并证据见 `regressionResults.json`；原测试体、Shader、数值 oracle 和每个构建身份及回退方案见 `checkpoint/`。

## 保留失败

- CPU/浏览器缺实现的 import 失败。
- 首轮转换误以为拆出的数学包包含 WebMercatorTilingScheme；它实际不导出此类型。改用真正原 tiling 生成的独立 root fixture，未放宽端点或数值断言。
- 首轮补充 sRGB 测试的粗色带只能产生 1.49/255 的 profile 差异，虽然像素误差已经 <1/255，辨别断言仍失败。改为高对比交替行后差异 73.21/255；Shader、滤波与 ≤2/255 阈值未改，完整失败 JSON/日志保留。
- 首次检查点核对发现两项旧功能门禁另外保留了 `artifacts/framework/buildMetadata.json` 的原始 SHA；普通源码/输出相同，但该 JSON 的 builtAt 变化，无法逐字复用。没有放宽 verifier；记录 `identityPreflight.json` 并仅重跑 terrainFillGlobe、quadtreeLifecycle，两项均通过，因此最终为本轮 5 组执行、20 组相同来源复用。

## 未完成

该 helper 只在独立真实 GPU 消费者运行，普通 Viewer 的影像来源、layer、资源上传/重投影/数组发布与地球绘制仍未接通，不能称普通底图完成。多层层序/显隐/移除/跨页 Consumer、完整高度/深度、大气、双 HDR、TAA 和完整 14 模块继续迁移。

本轮未运行实际主屏完整分辨率 20 层初始化、完全就绪静止/移动加载的性能/GC/长尾，未验手机/掌机实机 60 FPS；129 层测试继续停止。旧工程只读，未删除/移动、初始化 Git、提交/推送或替换旧正式 Worker。
