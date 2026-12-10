# 轨道视角大气波纹与画质切换修正

> 后续修正：下面“物理光柱随Sky发布”的历史实现会在夜侧产生圆斑，现已改为AP屏幕坐标/角色；Low输出色带也已另修正。当前身份、存储成本、用户认可的128×128隔离参数与未完成性能边界见[地表大气采样验收](atmosphereGroundSampling.md)。本文件保留原试验历史，不将早期结果冒充当前总验收。

2026-10-31。轨道视角的规则波纹已定位到空气透视的积分和地面边界重建，现有产品补丁及真实 GPU 验证。另修复切换高中低质量时旧候选退休后不再推进的生命周期错误。Reverse-Z、GPU 高低位坐标和真实 Worker 出帧路径保持原合同。

## 根因证据

初始固定相机在实际 2560×1440 drawingBuffer、普通 Scene/Resource Worker、20 个真实 Esri 图层、Cesium HDR、TAA Off 下复现：

| 状态 | 原版结果 |
| --- | --- |
| 大气开启、地球受光开启 | 规则波纹清楚可见 |
| 大气关闭 | 波纹消失 |
| 恢复大气 | 波纹恢复，完整 PNG 与初始逐字节相同 |
| 大气开启，仅关闭地球受光 | 波纹仍在 |
| 恢复地球受光 | 完整 PNG 再次与初始逐字节相同 |

使用解析射线/球体地面距离代替采样深度，保留原空气透视采样，波纹仍在。这一隔离试验没有使用 Reverse-Z 深度重建，因此本次波纹不能归咎于倒转深度；原共享重建和旧工程 AP 深度坐标也逐项核对一致。完整试验源码/构建闭包保存在 `artifacts/migration/visualRipple/2026-10-31T01-53-10-602Z/`，该目录含临时解析距离替代，不能直接覆盖为正式版本。

实际问题有两部分：

1. 轨道视角的深度单元覆盖大量真空和薄大气。等距中点积分对近地高密度端产生随单元位置变化的偏差。
2. AP 相邻视线在同一视深度平面采样，地面截断发生在不同位置；直接插值不能稳定重建当前像素的真实地面光学边界。

曾尝试地面邻域过滤和地平线根式调整；前者出现轮廓块状伪影，后者未解决问题，均未采用。未关闭大气、降低画质、改限帧器或修改深度格式。

## 实施与成本

源码均位于 `src/` 下：

| 文件 | 实际职责 |
| --- | --- |
| `render/features/environment/atmosphere/shaders/volumeQuadrature.wgsl` | 在管线准备期专门化 4/8 节点 Gauss-Legendre 积分。AP 保持原 4/8 次采样，Sky 保持 12/24/40 次总采样。 |
| `render/features/environment/atmosphere/shaders/skyView.wgsl` | 同一次 Sky dispatch 同时输出艺术天空和不含艺术太阳辉光的物理光柱输运。 |
| `render/features/environment/atmosphere/AtmosphereViewRenderer.ts` | 在原双目标旁持有两个物理光柱纹理，跟随真实已接受的 Sky 角色发布/退休，保留四组实际组合。 |
| `render/features/environment/atmosphere/shaders/groundBoundarySampling.wgsl` | 地面像素取物理光柱端点；地面前最后一个有限 AP 单元按剩余光学深度连续趋近端点，其余沿用原采样。 |
| `render/features/postProcess/hdr/AtmosphereComposite.ts` 与六个合成 WGSL | 准备期组装共享边界函数，绑定物理光柱；兼容、Cesium HDR 和内部 UE HDR 使用同一物理边界。 |

新增固定纹理存储：low 64 KiB、standard 256 KiB、high 576 KiB；没有新增 pass 或 dispatch。最后一个有限单元内的非地面像素增加两段各 8 节点消光积分，实际地面截断像素在此前直接返回。不是零成本改动，本轮未完成整场景性能长测。

原 `aerialSampling.wgsl` 及 `atm_aerialResolved` 继续作为基础采样实现。真空、强消光下溢和 FP16 端点相等分支对应实际数值退化，注释标明依据；没有增加逐帧配置校验或字符串比较。

## 质量切换的独立生命周期错误

扣留真实旧质量计算管线，随后请求新质量。旧候选完成后被 scheduler 正确丢弃，但没有改变 active generation；外层只监听 active generation，最新质量便永远不再准备。失败现场有 `staleMedium=1`、`needsCandidate=true`、`preparing=false`，即使继续提交约 4800 帧也不推进：`artifacts/migration/atmosphereQuality/2026-10-31T02-44-52-631Z/`。

- `AtmosphereMedium.endFrame()` 返回真实已接受的 stale 候选退休事件。
- `NaturalEnvironment.endFrame()` 在该事件或 active generation 改变时请求准备最新质量。

只消费已有状态转换；没有新增轮询、定时器、RPC 或 GPU 等待。新门禁扣留真正的 native compute 管线而非制造替代画面。standard→low、low→high、high→standard 均收敛，正常销毁后纹理、buffer、registry 与请求为 0。

## 验证与证据

以下目录均位于 `artifacts/migration/` 下，各自保留 `results.json` 和实际构建身份：

| 验证 | 有效目录 |
| --- | --- |
| 原固定视角五状态复现 | `visualRipple/2026-10-31T00-48-39-941Z/` |
| 修正后 low 全屏五状态 | `visualRipple/2026-10-31T02-57-52-262Z/` |
| 修正后 standard 全屏五状态 | `visualRipple/2026-10-31T02-58-10-812Z/` |
| 修正后 high 全屏五状态 | `visualRipple/2026-10-31T02-58-28-676Z/` |
| low 独立物理数值/辉光隔离 | `atmosphereOrbital/2026-10-31T02-56-04-058Z/` |
| standard 独立物理数值/辉光隔离 | `atmosphereOrbital/2026-10-31T02-58-59-662Z/` |
| high 独立物理数值/辉光隔离 | `atmosphereOrbital/2026-10-31T02-56-15-609Z/` |
| 三组真实质量候选替换 | `atmosphereQuality/2026-10-31T02-58-45-566Z/` |
| 原 medium/view 门禁 | `atmosphereMedium/browser/2026-10-31T02-59-06-606Z/`、`atmosphereView/browser/2026-10-31T02-59-14-099Z/` |
| 原合成 768 项数值 | `atmosphereComposite/browser/2026-10-31T02-59-21-992Z/` |
| 两 HDR 及地球受光 | `atmosphereHdrComposition/browser/2026-10-31T03-00-03-913Z/`、`ordinaryCesiumHdr/browser/2026-10-31T03-00-32-713Z/`、`ordinaryUnrealHdr/browser/2026-10-31T03-00-55-629Z/`、`globeLighting/browser/2026-10-31T03-01-14-368Z/` |
| 最新候选 TAA/双 HDR/动态 Clock 组合 | `temporalEnvironment/browser/2026-10-31T03-32-09-530Z/` |

三档全屏截图中原规则波纹和试验产生的轮廓块状伪影已消除；固定视角和五状态完整 PNG 恢复均通过。**这些全屏三档图仍使用当时的影像 maximumLevel=2，不能称为新的 18 级全屏三档验收。** 最新单图层、18 级、50 m 近地诊断及其 LOD 补丁见 [调度修正](lod18Scheduling.md)。

独立 Beer-Lambert 参考保留 0.0015 门限，覆盖五个轨道高度及地面前后 100 m/1 m；真实消费者区分艺术 Sky 辉光与物理端点。standard 五高度透射率最大误差约 4.69e-5，端点和近地断言通过。原 768 项断言未放宽。

最终 `npm test` 为 1586/1586，四套 strict 类型检查、三个普通入口构建通过（456 个产品输入）。上述 standard 全屏目录的 `sourceSnapshot.json`/`sourceStore` 保存修正后大气源码；它是较早的候选快照，LOD 当前身份另以单图层 manifest 为准。

保留的夹具失败及更正：

- 首次全屏相机改变及误用 CameraController 入口的两次失败保留，不能作固定视角差分。
- high HDR 准备等待原本按 1200 次 rAF 计时，在 240 FPS 下实际只有约 5 秒。测试改为同一 60 Hz 基准的固定 20 秒截止；原像素/数值断言未变，不属于产品画质补丁。
- 最新 TAA 组合的首次 UE 完整 PNG 比较期间相机 revision 从 67 变成 112。夹具改为禁用 DOM 相机输入并恢复初始位姿；原 32 帧真实移动和动态 Clock 检查保留，不作为产品 TAA 故障归因。

命令：`npm run test:atmosphereOrbital`、`npm run test:atmosphereQuality` 及原有各受影响门禁。全屏诊断工具为 `node tools/runGlobeRippleDiagnostic.mjs tools/globeRippleDiagnosticConfig.json`；复现历史场景应使用各结果目录保存的配置字节，当前在线配置已改成 18 级。

本轮没有完成原种子十分钟性能、GC/堆/呈现长尾及 14 模块总审计。129 层测试保持停止，完整迁移/首版仍未总验收。
