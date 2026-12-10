# MapZeta 开发约定

- 本项目已建立 CodeGraph 索引；理解或定位代码时先用 `codegraph explore` / `codegraph node`，再按需定向搜索。命令、索引范围和 WGSL 限制见 [CodeGraph 使用说明](docs/codeGraph.md)。源码变化后用 `codegraph sync` 更新，排除规则统一维护于根目录 `codegraph.json`。
- 先读 [项目开发技能](.skill/mapzeta-dev/SKILL.md)。该目录是技能的唯一维护源。
- TypeScript/JavaScript 排版、命名、函数、注释、类型、测试和静态检查遵守 [TypeScript 编码规范](docs/typescriptCodingStandards.md)。本次按用户授权整理全部项目自有 TS，不拆文件；既有 JS 不批量格式化。格式化和静态检查不得改变架构、GPU 生命周期、热路径分配或已验收行为。
- 本项目 TS/JS 注释采用该规范第 8 节，覆盖通用 Node/JS 技能中的全函数注释模板和机械修改信息要求；公共参数、所有权、ABI、许可和错误语义仍须清楚说明。
- 首版范围以 [firstRelease.md](docs/firstRelease.md) 为准：重建用户已验收功能，禁止擅自将 HDR、TAA、GBuffer 管理等改为首版之后。最小运行链只是实施起点。
- 迁移按 [migrationPlan.md](docs/migrationPlan.md) 执行：每个模块先迁原测试代码、测试页和必要夹具，再迁实现；完成后运行该模块和受影响模块测试。未满足原核心断言不能靠删断言、放宽期望或假实现算通过。
- 设计参照 CesiumJS 1.146.0；计算依赖以官方 @cesium/core 0.1.0 为基础，按用户决定维护 packages/cesiumCore 本地派生包 0.1.0-mapzeta.3。独立数学、时间、坐标、天体历表及EOP/XYS运算放入计算包，下载/执行端调度/GPU编码留在MapZeta；不直接补丁node_modules，不宣称派生版是官方发布。版本事实见 [versionBaseline.json](docs/versionBaseline.json) 与 [计算包说明](docs/corePackage.md)。不要把上游能力、旧工程通过或设计文档当成 MapZeta 已实现。
- 采用 TypeScript + WGSL，按 main/render/resource/shared 四个执行与共享边界组织；不沿用 Cesium 目录。TypeScript strict，公共接口与协议显式类型化；类型不能替代外部输入的运行时验证。
- 用户指定的 DOM 控件目录为 `widgets/Source/`，Timeline 位于 `widgets/Source/Timeline/`。它属于主线程界面边界；Scene/Resource Worker 禁止导入 widgets。普通构建同时记录其源码身份，并生成根公共声明入口。
- 必须保持 Worker 渲染为主：Scene Worker 独占权威 Scene、Camera、LOD、GPU、Shader、HDR/TAA、原生 Worker rAF 和 queue.submit；main 只负责公共 API、DOM、输入、配置和生命周期，不承接渲染循环或 GPU 工作。Resource Worker 执行资源/CPU 工作，通过专用 MessagePort 直连 Scene Worker；shared 不反向依赖执行端。同一 Scene Worker 内普通函数直接调用。后续迁移、兼容层和性能修改均须核对正式三入口的依赖隔离；本约束由用户于 2026-11-02 再次明确。
- 功能专用 Shader 放在对应功能的 shaders 子目录，真实共用代码进入 render/gpu/shaderLibrary；由 ShaderSystem 统一准备/缓存，不逐帧拼接稳定源码。
- WGSL 修改先通过 `npm run check:wgsl`；build/typecheck/test 入口已接入同一保留字检查。随后验证相关最终组装源码的真实原生 module/pipeline 编译，再开展画面或性能验收。离线词法检查、TS/CPU 测试均不证明 WGSL 可编译；内联/动态生成源码不在文件扫描范围，不能漏掉其原生验证。具体边界见 [WGSL 开发检查](docs/wgslValidation.md)。检查只在开发工具中运行，禁止搬进渲染帧循环。
- 后续 WASM 以批量计算和明确数值布局为边界，不为潜在替换增加逐向量转发包装、空双后端或同步体系。现阶段不把改用 TS 声称为 GC/性能优化。
- 旧 Cesium/Nanite 工程只读借鉴。不得整库复制、依赖其构建目录或以旧 HEAD 覆盖含未提交成果的正式源码来源。复用代码需记录来源和保留版权声明。
- 公共接口设计见 [publicApi.md](docs/publicApi.md)，线程和资源所有权见 [architecture.md](docs/architecture.md)。接口变化同步设计与真实测试；不手改生成物。
- 新增渲染功能先判断是否归入已有语义 pass。新增物理 pass 必须说明真实输入输出、附件/顺序、副作用和每帧成本；不为占位能力创建空执行器。
- 参数在负责接收外部数据的边界验证，内部使用已验证表示。帧管理及逐帧/逐 draw 路径不重复归一化、校验、克隆或序列化稳定配置。
- 入口以外新增防御逻辑前，回答实际可达的风险、执行频率及分配/同步成本、是否可以由所有权或状态契约避免；确需保留时先说明依据。不得删去必要的提交/取消、资源释放和设备代际判断。
- 正常可见页面静止也持续提交真实新帧。保持 OffscreenCanvas、Worker rAF、WebGPU 提交和呈现；不以旧帧回放、定时器补帧、逐帧 GPU-idle 等待或无界资源保留掩盖问题。
- 稳定 GPU 资源/视图/绑定和 CPU 容器按身份与生命周期复用；已经结束的 pass encoder 和已提交 command buffer 不作为可重用对象。
- 性能测试查询当时主显示器物理分辨率，核对实际 drawingBuffer；保留初始化、静止、移动加载、CPU/GPU/内存和长尾。129 层测试保持停止；移动设备 60 FPS 须实机验证。
- 未经用户明确要求不创建代理或其他会话。提交、推送及正式产物替换按具体授权执行。
- 删除遵守用户的同盘安全回收规则，使用 `C:/AI/tools/safe-delete.ps1`；不使用永久删除或系统回收站。

- 坐标与深度遵守[坐标精度约定](docs/coordinatePrecision.md)：CPU ECEF/轨道/时间/矩阵维持Cesium双精度；GPU位置与相机high/low分别相减再相加，不以RTC/MVP代替；统一Reverse-Z，禁止log深度。卫星惯性/地固/TEME及历元必须明确，缺少EOP/XYS精密变换时不得用自然天体近似回退冒充卫星精密定位。
- 思考与排障思路直接用中文输出：内部思考使用中文；由于系统折叠栏的 Thought 摘要固定由平台生成英文，每次动手修改代码或执行关键排障步骤前，须先在对话正文用 2–3 句简明中文说明问题判断与改动思路，方便用户直接查看。
