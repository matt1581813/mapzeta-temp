# 影像材质容量分档：未通过 GPU 回退线，已恢复

2026-11-02。对应源码比较的第一项缺口。旧版有此机制，并不保证它适用于当前渲染器。该候选没有进入正式 Worker、普通 dist 或已验收 SDK 包。

## 单因素与结果

仅将影像每批固定 256 项的 Shader/材质容量改为 2/4/8/…/256 分档。没有改变来源、层序、透明度、两页分批、采样、颜色、画质或出帧。计划及冻结回退线见 `artifacts/migration/imageryMaterialCapacity/plan.md`。

原生组件为同一真实 30 源、9 mip、300 关联回放，主屏 drawingBuffer 2560×1440，四个独立 Scene 按基线/候选/候选/基线执行。512 尺度主指标：

| 情况 | 基线 GPU 均值 | 候选 GPU 均值 | 变化 |
| --- | ---: | ---: | ---: |
| 101 个小批次 | 0.639488 ms | 0.736768 ms | 增加 15.21% |
| 256+44 两批参考 | 0.557568 ms | 0.660992 ms | 增加 18.55% |

两项均超过预先规定的“同时增加 5% 和 0.03 ms”回退线。候选两个 Scene 的参考耗时也有明显波动；这些数据支持按冻结规则拒绝，不能唯一归因每一段耗时，更不能声称统计充分或已经测出完整 100 层 FPS 影响。预算已终止，没有追加有利样本。

101 批材质原生 buffer 声明字节从 1,244,320 降为 21,472（减少 98.2744%），但整个夹具 buffer 数仍为 238；pipeline 创建 5→11，module 创建 6→11。声明字节节省没有转化为已验证的 GPU 收益，也没有减少对象数。

## 质量、生命周期和检查

- 候选与基线全图最大像素差 0，基线首尾及 query 前后差 0。
- 每个计时窗口无新增产品 buffer/texture/view/group/pipeline/module；每帧仍为 2 pass、1 encoder、1 submit、1 canvas borrow，没有逐帧 completion wait。
- 四个 Scene 正常结束，GPU/request 账本最终为 0，两 Worker 均关闭，非预期错误 0。
- 整卡 33 个样本 GPU 均值 29.27%、范围 1–57%；显存均值 3440.58 MiB、范围 2603–3972。它们不是引擎独占占用。
- 候选针对性 CPU 46 项、完整 CPU 1773 项、四环境 strict 和隔离三入口构建通过。红测试、适配前失败和编译失败均保留。
- 原生回归 9 组通过、1 组失败。失败 GlobeLighting 仍要求 HDR Off 不存在 current，实际为已接受的 raw RGBA16float；相关产品文件与原基线 SHA 相同。这里只完成静态既有夹具不兼容核验，没有重跑基线证明，更没有把未执行的后续光照阶段算通过。
- imageryLayers 原组已实际通过，控制器误读构建元数据文件名的归档失败另存；离线修正归档契约，没有重跑浏览器。

## 恢复与可追溯性

产品 `ImagerySurfaceDraw.ts`、原测试、根配置均恢复原字节。新增 helper 和试验源码按原逻辑路径同盘归档至 `artifacts/migration/imageryMaterialCapacity/candidateSource/`，未永久删除。

恢复后 1763 项 CPU、四环境 strict 通过；492 个产品/core 输入、460 个普通构建输入、40 个输出、两份已验收私有包全部与原基线相符。5426 个归档来源引用已核验。仅保留隔离 staged 服务与兼容材质身份的测试工具改进。

关键证据：

- `artifacts/migration/imageryMaterialCapacity/component/2026-11-02T03-21-36-300Z/results.json`
- `artifacts/migration/imageryMaterialCapacity/componentBudget.json`
- `artifacts/migration/imageryMaterialCapacity/regressionProgress.json`
- `artifacts/migration/imageryMaterialCapacity/candidateArchiveManifest.json`
- `artifacts/migration/imageryMaterialCapacity/finalIntegrity.json`

结论：候选拒绝、原产品恢复。**M14.5 仍未通过，整体迁移目标 active。** 下一因素是实际 GPU preparation 调用链的即时唤醒；几何/材质复用和 CPU 关联扫描分开处理。所有已终止预算保持终止。
