# WGSL 开发检查

2026-11-16。影像探针、云时序和 Nanite 选择器曾重复使用 WGSL 保留字 `target`。此前仅逐处改名；现有 esbuild `.wgsl: text` loader、TypeScript 和 CPU 测试不验证 WGSL 语言合法性。因此新增开发入口检查，提前拦住这类重复错误。

## 已实现

`tools/shaders/findWgslReservedWords.mjs` 只做词法检查。保留字表固定为 W3C 2026-11-06 WGSL 规范第 16.2 节的 146 个词；来源、revision 和下载文件 SHA256 记录在同目录 `wgslReservedWords.json`。

检查按完整 Unicode 标识符匹配、区分大小写，识别行注释、嵌套块注释及 WGSL 的八种换行形式。`targetSurface`、`passData`、Unicode 标识符中的子串和注释不会被误报；错误输出包含文件、行、UTF-16 列和具体词。

`tools/shaders/checkWgsl.mjs` 按 `wgslConfig.json` 顺序扫描 `src` 和 `tests/browser` 下的实际 `.wgsl` 文件，包括尚未被正式入口引用的新原型和共享片段。历史证据、构建输出、依赖、`tests/fixtures` 等冻结参考不进入扫描。

下列原有入口在编译或输出之前调用同一检查：

- `tools/build.mjs`
- `tools/typecheck.mjs`
- `tools/runUnitTests.mjs`

独立命令：

```powershell
npm run check:wgsl
npm run test:wgsl
```

没有改动 ShaderCompiler、ShaderSource、帧管理、GPU 资源所有权或产品 Shader。检查只在开发工具里运行，三入口构建图中没有引入 `tools/shaders`。

## 必须保留的原生验证

词法检查不是完整 WGSL parser，不能验证类型、控制流一致性、绑定布局、entry point 或 GPU 特性。它也不提取 TS/JS 字符串中的内联/动态 WGSL。不要把检查通过标成 Shader 可编译。

Shader 修改后的顺序为：

1. 先运行离线检查；自定义直接调用 esbuild 的验收脚本也需要显式执行此步骤。
2. 对本次涉及的最终组装源码及实际 entry point/layout 执行原生 module/pipeline 编译。内联及动态源码同样必须覆盖。
3. 编译通过后，再进行相关画面、生命周期及有界性能验收。

不需要为本检查增加新的每帧参数检查、浏览器常驻检查器或另一套 GPU 提交路径。已有真实设备编译和错误传播继续由原 ShaderCompiler 负责。

## 本次验证

- 7 项定向测试通过，且已通过真实 `tools/runUnitTests.mjs` 的 esbuild/Node 测试链运行。测试覆盖三种既往错误词、嵌套注释、合法子串/Unicode、换行、实际 CLI 非零退出及修正后恢复。
- 当前 112 个实际 WGSL 文件检查通过。
- 读取上一组失败时冻结的完整 `nativeGpuLodSelect.wgsl`，实际检出 5 处 `target`；当前已修复源码检出 0 处。没有改写历史源码。
- 四个 strict 配置通过。
- 三入口隔离构建通过，记录 550 个产品源码输入；构建输出写入 `.tmp/.build/wgslValidation/distribution`，没有替换正式 `dist` / Worker。
- 本次没有新增浏览器/GPU 测试，没有重跑已结束的 Nanite 验收或宣称正交尺度覆盖缺口已修复。

计划前源码副本、规范原始文件、历史错误定位、测试日志和隔离构建 manifest 位于 `.ai/subagents_tasks/2026-11-16/wgslValidation/`。
