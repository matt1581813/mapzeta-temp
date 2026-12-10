# WGSL 源码与原生编译器验收

日期：2026-10-28，北京时间。模块 5 的独立功能切片通过；完整模块仍未通过。

## 功能和接口

- `ShaderSource.ts`：捕获单个 WGSL stage、entryPoints、revision、原始行映射、CPU 诊断和设备要求，冻结后计算 SHA。调用者在异步期间修改输入不会改变已捕获内容。来源身份不能由对象复制伪造。
- `ShaderCompiler.ts`：使用同一个 `WebGPUBackend` 和 `shaderModules`，等待真实 `getCompilationInfo()` 和 validation scope 结果后发布。label 不参与缓存身份；entryPointSet 必须来自声明，实际 WGSL 的 stage/entry-point 一致性仍由原生 pipeline 检查。
- 四组 frame/pass/material/draw 合同要求实际设备至少支持四组。功能/limit 不足在 native create 前失败。具体纹理视图兼容性尚未验证时保留 warning，不冒充完整 binding 验收。
- 设备代次改变、显式失效、销毁和迟到结果均不可恢复旧 owner；没有增加 device-loss listener、GPU owner 或第二份 module cache。
- layout/source 共同使用准备期 `computeShaderDigest`。普通帧路径没有新增字符串化、哈希、参数校验、RPC 或 GPU-idle 等待。

新 API 接收已准备的 WGSL source，替换旧 Recipe/Artifact 入口。**未把旧 GLSL 预处理、完整 interface/packing、管线和绑定套件算作通过。**

## 测试先行及结果

原来源、SHA、逐项适配和产物身份见 [provenance](../../artifacts/migration/shaderCompiler/provenance.json)。先保存缺实现时的 CPU/浏览器失败，再迁实现。保留初次 stage 类型失败，以及补充测试发现的 null 声明被当作缺省值的问题；已在输入入口修正，没有放宽断言。

| 命令 | 实际结果 |
| --- | --- |
| `npm test` | 273/273；本项为原 12 项编译行为 + 8 项 source/并发/生命周期补充 |
| `npm run typecheck` | main/render/resource/tests 四种 strict 环境通过 |
| `npm run build` | 三个隔离入口，41 份可达产品源码 |
| `npm run test:shaderCompiler` | NVIDIA/lovelace 真实 Worker WebGPU 通过 |
| `test:shaderModules`、`test:shaderLayouts`、`test:frameTransaction`、`test:browser` | 受影响硬件与框架回归通过 |

实际硬件证据：[results.json](../../artifacts/migration/shaderCompiler/browser/2026-10-27T19-36-08-906Z/results.json)。两个不同 label 的并发请求只创建一个 native module；compute 输出 `[17,31,59,127]`。错误 WGSL 两请求只创建一次，失败报告保留 `webgpu-compilation-error`，generated line 3 对应原始 line 102，未编造原始列号。缺 feature/limit 共两类请求的 native 创建数为零。最终 module cache entries 为零，非预期 WebGPU/页面错误为零。

## 范围与后续

本页是 8×8 的原生功能检查，没有完整场景性能结论。普通场景仍清屏。下一项为 compute/render pipeline 编译和真实绑定；之后恢复资源流送、模型、地球、大气、双 HDR 与 TAA。没有启动 129 层测试、创建 Git、提交或替换旧正式 Worker。

本项旧文件备份在 `artifacts/migration/shaderCompiler/baseline/`，具体回退步骤见 provenance。所有证据和不利结果保留；旧工程始终只读。
