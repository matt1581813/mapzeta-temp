# 独立 SDK 与计算包交付验收

**2026-11-07当前版本：** 已按用户授权对固化大气修正后的正式源码重新构建、pack、独立离线install，并通过公开类型、实际包内双Worker/XYS/模型/resize/正常关闭。SDK122文件、core259文件，无遗漏/错误；当前归档为`artifacts/releases/mapzeta/2026-11-07T12-43-39-656Z/`，SHA和安装说明见[当前交付](../../artifacts/migration/finalMigrationClosure/delivery.md)。本项交付已关闭，综合性能仍未全过；没有公开发布，以下旧归档继续保留为历史。

**2026-11-02当前版本续接：** raw FP16/管线引用/纯影像消费者修正后的492产品/core已完成一次新的独立pack/offline install/types/default Workers/XYS/model/lifecycle验收，见[当前验收](imageryRestoreDistribution.md)及`artifacts/migration/imageryRestoreDistribution/releaseManifest.json`。M14.4当前分发缺口关闭，M14.3/M14.5性能仍开放。下文及本目录原releaseManifest保留为修复前历史，不冒充当前源码包。

日期：2026-11-01。仅为已有内部项目/团队范围准备私有离线安装包，没有执行公开发布。首版整体性能仍未通过。

## 修复与边界

首次真实 `npm pack` 漏掉全部 119 个必需构建文件：根包没有 `files`，而 `.gitignore` 排除了 `dist/`。失败保存在 `artifacts/migration/distributionAcceptance/2026-11-01T13-43-28-565Z/`。它对应的归档是被拒绝的证据，不能交付安装。

唯一交付配置修正是根 `package.json` 增加 `files: ["dist"]`。另增加 `test:distribution` 验收命令与真实消费者夹具。没有修改 `src/` 或计算包；492 份产品/core 来源逐项与 Matrix4 修正后的检查点匹配。没有修改旧 Cesium 工程或正式 Worker。

安装包仍保持以下真实构建图：

| 执行入口 | main 模块 | render 模块 | resource 模块 |
| --- | ---: | ---: | ---: |
| main | 19 | 0 | 0 |
| Scene Worker | 0 | 194 | 0 |
| Resource Worker | 0 | 0 | 8 |

Scene Worker 独占 Scene、Camera、LOD、GPU、Shader、HDR/TAA、原生 Worker rAF 和 submit。main 管 API、DOM、输入与生命周期；Resource Worker 通过专用 MessagePort 向 Scene 交付资源。构建及交付验收检查依赖图；后续功能继续保持这一边界。

默认月球图像是已嵌入 Scene Worker 的原始 JPEG data URL，包内字节身份已额外核对，见 `artifacts/migration/distributionAcceptance/moonDelivery.json`；不是需要另部署的图片 URL，也不在 main 入口中。此项为分发字节核验，不冒充本轮安装包页面重新执行了月面像素组合测试。

## 实际流程

运行 `npm run test:distribution`。配置在 `tools/distributionAcceptanceConfig.json`，实现为 `tools/runDistributionAcceptance.mjs`。

1. 在全新 `.tmp/.build/distributionStaging/<时间>/sdk` 构建普通三个入口、chunks、声明、28 个 XYS JSON 和许可证；不用已有 `dist` 中可能遗留的 chunks。
2. 对 SDK 和本地派生 `@cesium/core 0.1.0-mapzeta.3` 运行真实 npm pack。最终归档位于 `artifacts/releases/mapzeta/<时间>/`，各次失败和成功不覆盖。
3. 在全新消费目录实际离线安装两个 tgz，禁用安装脚本；核对锁文件 integrity/version、实际安装位置和所有打包文件 SHA。Node 依赖及独立浏览器数学包必须全部解析到消费目录，禁止父 workspace 兜底。
4. 用安装包声明进行 strict NodeNext/DOM 消费者检查，`skipLibCheck=false`；再从实际包导入 Viewer、Matrix4 和地理运算。
5. HTTP 只提供安装包与明确测试夹具。默认 Worker URL 必须来自安装包，XYS 必须实际从包内资产请求。
6. 192×192 真实 OffscreenCanvas/WebGPU 模型验收：独立 core 的 Matrix4 构造器与 SDK 不同，创建和更新矩阵均正确；5 米平移改变红色像素位置，恢复后完整 PNG 相同。静止真实提交序号继续增长，160×128 resize 后仍正确呈现。
7. XYS 状态为 ready/zero-eop，明确不是观测 EOP 或轨道传播验收。模型销毁后模型相关 buffers/textures/models/draws 账本为 0；Viewer 销毁后的两个实际 Worker close 必须发生在浏览器关闭之前。账本不冒充所有原生 GPU 对象数。

首次候选通过记录：`artifacts/migration/distributionAcceptance/2026-11-01T13-44-33-927Z/results.json`。该轮静止提交 73→104，两个真实 Worker 正常退出，页面/WebGPU/资源错误为 0，原始及恢复 PNG 均为 `b515bc487375305067d513ff1f92c6d7d865ed969c7009ace4931cd3c312e365`。最终复核与可交付包身份以本切片 `checkpoint/provenance.json` 和 `releaseManifest.json` 为准。

## 使用交付包

从 `artifacts/migration/distributionAcceptance/releaseManifest.json` 选择状态通过的 SDK/core 配对，在新的项目中同时安装这两个 tgz。保留包内 `dist/mapzeta.js`、`dist/chunks/`、`dist/workers/`、`dist/assets/` 的相对关系并通过 HTTP 提供；禁止仅复制主入口。若上层打包器改变部署位置，使用已有 `workerBaseUrl` 和 `earthOrientation.xysFileUrlTemplate` 显式提供实际地址，不假定任意打包器自动重定位 Worker 和数据。

归档包含 `dist/THIRD_PARTY_NOTICES.md` 及各来源许可证，计算包另有原始许可和 provenance。本切片不改变已授权使用范围。

## 结果与未完成项

本次是小尺寸功能和交付验收，没有采集 FPS/GC/整卡 GPU，也不替代双 HDR/TAA 及大气的既有功能回归。1760 CPU 项是之前 Matrix4 检查点的实际运行结果，本切片没有重跑全部 CPU 或 113 组功能门禁。后续四环境 strict 与最终分发复核单独留日志。

20/100 层长测预算保持终止；100 层移动 166.10 FPS、GPU 98.70%、最大 92.4 ms 仍未记作性能通过，整体首版尚未完成。没有新增 129 层、限帧器、逐帧校验、主线程渲染回退或 GPU 完成等待。

## 回滚与复现

每轮 `inputSnapshot/` 保存当时包配置、锁、构建工具、测试源码及配置；`buildMetadata.json`、打包清单、消费者锁、独立 math、请求字节 SHA、PNG、错误及 Worker 关闭记录均持久保存。被接受 tgz 的 SHA256 和 npm integrity 见 releaseManifest。

回滚时先保护后续修改，只撤销 `package.json` 的 `files` 和新增验收命令；撤销 `files` 会恢复已复现的漏包缺陷。测试工具和证据按同盘安全回收规则处理，不执行永久删除。产品/数学源码和旧正式 Worker 无需回滚。本轮未删除或回滚文件。
