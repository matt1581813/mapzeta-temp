# MapZeta 开发约定

- **索引与定位**：理解或定位代码优先用 `codegraph explore` / `codegraph node`，改动后 `codegraph sync`（见 [codeGraph.md](docs/codeGraph.md)）。开发前按需查阅 [项目开发技能](.skill/mapzeta-dev/SKILL.md)、[firstRelease.md](docs/firstRelease.md)、[migrationPlan.md](docs/migrationPlan.md)、[publicApi.md](docs/publicApi.md) 与 [architecture.md](docs/architecture.md)。
- **三入口与线程隔离**：按 `main / render / resource / shared` 组织。**Scene Worker 独占** Scene、Camera、LOD、GPU、Shader、HDR/TAA、原生 Worker rAF 和 `queue.submit`；`main` 仅负责公共 API、DOM 控件（`widgets/Source/`）、输入、配置和生命周期；`Resource Worker` 执行资源/CPU 工作并经专用 `MessagePort` 直连 Scene Worker；Worker 禁止导入 `widgets`，`shared` 不反向依赖执行端。
- **计算包与迁移基线**：参照 CesiumJS 1.146.0；独立数学、时间、坐标、历表及 EOP/XYS 归入本地派生包 `packages/cesiumCore`（见 [corePackage.md](docs/corePackage.md)、[versionBaseline.json](docs/versionBaseline.json)），不补丁 `node_modules`。旧 Cesium/Nanite 工程只读借鉴。迁移先迁测试与夹具再迁实现，不得删断言、放宽期望或假实现过关。
- **坐标与深度精度**：遵守 [coordinatePrecision.md](docs/coordinatePrecision.md)——CPU 维持双精度；GPU 位置与相机 high/low 分别相减再相加（不以 RTC/MVP 代替）；统一 Reverse-Z，禁止 log 深度；缺少 EOP/XYS 精密变换时不得用自然天体近似冒充卫星精密定位。
- **Shader 与 WGSL**：专用 Shader 放对应功能 `shaders/`，真实共用进入 `render/gpu/shaderLibrary`，由 `ShaderSystem` 缓存。WGSL 改动先通过 `npm run check:wgsl`，再做真实原生 module/pipeline 编译验证（见 [wgslValidation.md](docs/wgslValidation.md)）。
- **持续渲染与代码规范**：可见页面持续通过 OffscreenCanvas + Worker rAF 提交真实 WebGPU 新帧，不以旧帧回放、定时器补帧或逐帧 GPU-idle 等待掩盖问题。TS/JS 遵循 [typescriptCodingStandards.md](docs/typescriptCodingStandards.md)（注释按第 8 节，覆盖通用 Node/JS 技能的全函数注释模板）。
- **语言与沟通**：使用中文回复与讨论；保持客观、克制、实事求是，只陈述事实、数据、风险与取舍，严禁吹捧、奉承、情绪化夸赞或浮夸措辞。
