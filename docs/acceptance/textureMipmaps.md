# 通用颜色纹理 mipmap 验收

日期：2026-10-29，北京时间。模块 5/10 的本功能切片通过，完整首版迁移继续。

## 已实现与所有权

- `src/render/gpu/textures/TextureMipmapGenerator.ts` 使用现有 Scene Backend、设备、资源登记和 Shader/管线/绑定缓存；消费者显式创建并在 Backend 之前销毁，不创建第二套设备、帧循环或 eager 全局服务。
- `prepare({texture, signal?})` 准备同 Backend 的活纹理；只接受 2D、单层、单采样和原四种 RGBA/BGRA UNORM/sRGB 格式。格式、usage 和 mip 数在准备入口检查，不在普通帧里重复检查。
- `encode(prepared, encoder)` 将已准备工作编码到现有 encoder，一次性使用，不负责 finish/submit。每个目标 mip 需要一个真实 render pass，属于纹理资源准备；没有给每个稳定渲染帧添加全屏 pass。
- `generate(options)` 是帧外便捷提交，返回 mip 数、pass 数及是否提交；不等待 GPU 空闲。活跃 Scene 帧内使用 prepare/encode，避免辅助提交打断该帧的所有权。一次性 pass encoder/command buffer 不池化。
- Shader 放在 `src/render/gpu/textures/shaders/mipmap.wgsl`，保留原 fullscreen triangle、原采样算法和原生 sRGB 解码/编码，alpha 线性平均；没有更换滤波算法或添加手动 gamma。
- 同格式共享管线、静态布局、sampler 和 vertex buffer。Backend 用原生 parent texture 与整数 mip 索引保存 view，重复准备同一 parent 不再创建等价 view；parent 退休、设备失效或销毁时清除。没有逐帧字符串 key、全局陈旧项扫描或固定 64 项索引淘汰。
- 临时 BindGroup 在 prepared 释放且引用归零时退出缓存。generator 不销毁 caller texture；实际帧事务保证编码后立即退休的 caller 资源存活到提交边界。取消、destroy、设备代际和 await 后的迟到结果按真实生命周期处理。

## 原测试与适配差异

原实现、Shader artifact、20 项 CPU 规格和 6 项硬件规格在实现前冻结，SHA 与来源见 `artifacts/migration/textureMipmaps/reference/manifest.json`，来源为正式 sourceStore 或独立记录的原规格。

迁移清单补录本轮 Shader artifact 与 CPU 规格；按模块条目核对为 84 条源码、79 条测试参考，共享路径允许分属多个模块。原测试参考统计字段为 77，但补录前实际已有 78 条，本轮同时纠正该既有漏计；这些数量不是已完成模块数。

Node 的 20 项行为测试运行实际 Backend、registry、缓存和 generator；只模拟外部 WebGPU 宿主，不用 CPU mock 证明像素。它们是原行为的 API 适配，不是原测试逐字执行：

- 原第 10 项 command compiler 异步取消映射为当前 native 管线准备边界；新引擎没有旧 DrawCommandCompiler。
- 原第 16 项固定 64 项 lookup-index 改为 parent-owned mip view。验证超过 64 个活 view 仍稳定复用，以及 parent 全部释放后计数归零；未声称原 64 内部计数断言原样通过。
- 6 项原硬件测试体及像素、NPOT、sRGB、100 轮断言保留，只适配 import、真实 owner 和 API 名称。原 fallback-adapter 私有字段不再可读，改记录实际 adapterInfo 并拒绝软件适配器，不声称私有字段验证相同。
- 新增第 7 项真实帧事务：在 Backend.beginFrame 的实际 encoder 内生成 mip 并读回；提交前释放 prepared 和 caller texture，最终读回 `[17,83,211,255]`，registry 归零、Scene submit serial=1、无 GPU 错误。

## 实际结果

| 项目 | 结果 |
| --- | --- |
| Node 全套 | **1082/1082**，无跳过；比触摸检查点新增 20 项 |
| strict TS | main/render/resource/tests 四环境通过 |
| 普通构建 | 三入口、**118 产品输入**；Scene **v11** / Resource **v9** |
| 原行为适配 | 20/20，通过准备、并发、取消、失败、失效、迟到释放、稳定资源及 parent view 所有权检查 |
| 真实 GPU | **7/7**：原 6 项硬件规格及新增实际帧退休；NVIDIA Lovelace，非软件适配器 |
| 受影响浏览器门禁 | **23/23**，完整列表与日志见 `artifacts/migration/textureMipmaps/regressionResults.json` |
| 错误 | 最终无非预期页面、Worker 或 WebGPU 错误 |

23 组为 textureMipmaps、gpuResources、bindGroups、drawBindings、frameTransaction、gBuffer、cameraTouch、cameraTilt、cameraMouse、cameraDrag、cameraInput、cameraNavigation、terrainFillGlobe、camera、depthState、quadtree、quadtreeLifecycle、globeStartup、ellipsoidTerrain、minimalModel、frameTasks、frameCadence、browser。

主硬件结果：`artifacts/migration/textureMipmaps/browser/2026-10-28T20-02-57-977Z/results.json`。最终单元与类型日志分别为 `unit-final-complete.log`、`typecheck-final-complete.log`；普通构建日志为 `build.log`，均在该切片 artifacts 目录。源码、普通构建和每个独立功能 Worker 的 SHA、与触摸基线的差异及未执行回滚方案见 `artifacts/migration/textureMipmaps/checkpoint/`。

复现命令：`npm test`、`npm run typecheck`、`npm run build`、`npm run test:textureMipmaps`。单独 CPU：`node tools/runUnitTests.mjs artifacts/migration/textureMipmaps/mipmapTestConfig.json`。原始冻结工具为该目录的 `freezeReference.mjs`。

## 保留失败与修正

先保存生产模块缺失导致的 import 失败，再实现。初次 strict 检查发现 native mock 的 opaque GPUShaderModule 类型转换错误，只在测试外部 native 边界修正转换，没有放宽产品类型。

首轮真实 GPU 测试发现绑定 visibility 被错误写为数值 4（COMPUTE）；修正为具名 `GPUShaderStage.FRAGMENT` 后原 6 项通过，再加入实际帧退休验证，最终 7 项通过。首轮硬件失败 JSON、日志和类型失败全部保留；没有修改像素期望以消除失败。

## 当前边界与未完成

- 本类已在独立真实 GPU 消费者执行，**尚未接入普通 Viewer 影像链**；普通构建仍为 118 输入，不把该 helper 通过当成普通地球已显示影像。
- 纹理数组池、重投影、imagery source/layer、普通地球影像消费者及对应配置/层序/显隐仍须迁移。
- 普通深度消费者、大气/天体、双 HDR、TAA 和最终完整 14 模块验收继续。
- 本轮未运行实际主屏完整分辨率 20 层初始化、完全就绪静止、移动加载；未采 FPS、CPU/GPU、内存、GC 或长尾，未验收掌机/手机实机 60 FPS。129 层测试继续停止。

旧工程只读；本轮没有删除/移动文件、初始化 Git、提交、推送或替换旧正式 Worker。
