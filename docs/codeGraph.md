# CodeGraph

MapZeta 使用 CodeGraph 1.6.2 索引源码符号及调用关系。索引位于项目根目录 `.codegraph/`，不进入源码交付包。

## 使用

在 `C:/gitcode/web/mapzeta` 中运行：

```powershell
codegraph explore 'NativeGpuLodSelector'
codegraph node 'src/render/features/virtualGeometry/NativeGpuLodSelector.ts'
codegraph status --json
codegraph sync
```

已将 `C:/Users/matt/AppData/Local/codegraph/current/bin` 加入用户 PATH。尚未刷新环境的终端可使用完整命令路径：

```powershell
& 'C:/Users/matt/AppData/Local/codegraph/current/bin/codegraph.cmd' status --json
```

理解或定位代码时先查询 CodeGraph，结合真实源码核实结果；索引关系不替代编译、类型检查和运行验收。源码变动后执行 `sync`；完整重建使用 `index`。

## 索引范围

根目录 `codegraph.json` 排除依赖、构建产物、历史验收产物、临时目录、代理记录和计算包上游副本。保留 `src`、`tests`、`tools`、`widgets`、`examples` 以及 `packages/cesiumCore/src`；计算包源码降低搜索排序优先级，但仍可查询。

当前版本不支持 WGSL 符号解析。Shader 的 TypeScript 调用端可查询；WGSL 函数及绑定需要直接阅读原文件并由真实 GPU 编译验收，不能将其映射成其他语言来伪造索引支持。

## 本机集成

安装程序位于 `C:/Users/matt/AppData/Local/codegraph/current`。沿用现有 Codex MCP 配置中的同一路径，遥测和自动更新检查保持关闭。CLI 和当前聊天的 `codegraph_explore` MCP 工具均已用真实 Nanite 选择器源码查询验证；MCP 调用传入 `projectPath: "C:/gitcode/web/mapzeta"`。

首次索引采用 2 个解析 Worker，Node 堆上限约 2000 MiB。后续在资源受限时可使用相同限制：

```powershell
$env:CODEGRAPH_TELEMETRY = '0'
$env:CODEGRAPH_NO_UPDATE_CHECK = '1'
$env:CODEGRAPH_PARSE_WORKERS = '2'
$env:NODE_OPTIONS = '--max-old-space-size=2000 --max-semi-space-size=16'
codegraph sync
```

安装包、SHA256、初始化及查询日志保留在 `.ai/subagents_tasks/2026-11-16/codegraphSetup/`。安装时没有初始化 Git，也没有改动渲染实现或正式 Worker。
