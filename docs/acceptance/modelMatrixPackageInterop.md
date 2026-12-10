# 独立计算包 Matrix4 与普通 SDK 模型入口验收

2026-11-01。本项功能通过；独立安装包、类型和完整资产交付仍未验收。

## 实际问题与最小修正

SDK 构建内联了一份计算代码，用户也可以直接使用独立的 `@cesium/core@0.1.0-mapzeta.3`。两份真实 `Matrix4` 构造函数不同。原模型入口以 `instanceof Matrix4` 或普通数组判别，导致符合公开类型、包含正确 16 个 double 的独立计算包矩阵被拒绝。

修改仅位于 `src/shared/protocol/ModelProtocol.ts` 的 `_matrix` 接收边界：按 16 个数的表示准入，继续逐值检查有限数、检查原仿射行，并捕获为原不可变数值 DTO。未改变坐标算法、椭球高度、GPU high/low、Reverse-Z、协议版本、渲染/调度/Shader 或每帧路径。没有增加全局构造器注册或帧检查。

数学值的构造器身份不能作为跨打包副本的数值契约；GPU 资源、DOM 本地对象及设备所有权的身份检查不属于本次放宽范围。

## 测试与真实 Viewer

- 独立两项 Node 测试先运行：实际 core 控制通过，实际 SDK 数学副本被真实生产 schema 拒绝，1 过 1 失败。修正后 2 项通过。未复制业务校验或伪造矩阵类。
- 全量 CPU **1760/1760**、main/render/resource/tests 四套 strict、普通三入口构建重新执行通过。
- 5 组相关原生门禁全新执行：minimalModel、highLowPosition、modelGlobe、temporalQuality、temporalUnrealQuality；原断言和阈值保留。
- minimalModel 在实际普通 SDK/Viewer 中独立加载另编译的计算包，确认两个构造函数不同、输入不满足 SDK 的 instanceof；使用该真实矩阵创建和 configure 模型均成功，16 个 double 回执一致。
- 外部矩阵更新前后的完整 PNG SHA 相同：`ead58ac5ea877d46ce2d2cee381163e7a902923d7443d6b85e04b186e1283578`。原深度、镜像、显隐、缩放、取消、拒绝不支持资产、暂停/恢复和资源释放检查仍通过。
- 真实地理高低位及两 HDR/Off-TAA 模型组合回归通过；独立数学计算发生在 main，场景、模型/GPU、rAF 和 submit 仍由唯一 Scene Worker 拥有。

## 来源、限制与回滚

输入和失败在 `artifacts/migration/modelMatrixPackageInterop/beforePatch/`、`red.log`、`red/execution.json`；绿测及普通构建在该目录的 `green.log/allCpu.log/typecheck.log/build.log`。真实门禁和像素身份入口为 `nativeResultSummary.json`，完整结果由 `functional/progress.json` 链接。

修改前完整 113 组功能基线已验证 68249 项来源身份，保存于 `artifacts/migration/finalReleaseAudit/checkpoint/`。一份共享临时 Worker 被后续测试覆写，归档第一次正确失败；只从已验证的执行快照还原对应临时产物，并保留 100 层另一编译版本，没有改旧测试 metadata 或重跑 113 组。

100 层两次有限长测发生在本项入口修正之前，结果见 `artifacts/migration/optimizedCesiumHundredComparison/report.md`；不把它们计作当前源码重测或性能通过。两次预算已结束，未追加长测。

本项独立计算代码来自真实包源码的独立构建，尚不等于 npm 安装后的 SDK/core/声明/默认 Worker 与资产路径都通过；该交付门禁继续执行。

回滚只需从 beforePatch 恢复单一 ModelProtocol 文件，但会重新引入独立矩阵拒绝问题；执行前检查当前 SHA 和后续修改。未执行回滚或文件删除，旧 Cesium 工程及其正式 Worker 未写入。
