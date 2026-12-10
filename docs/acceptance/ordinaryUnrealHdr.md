# 普通公开内部 UE HDR 场景集成验收

2026-10-30。普通公开 UE 手动 SDR Film/LUT 集成已通过功能验收；完整首版仍在迁移。67组浏览器证据：60组本候选执行，7组按完整同SHA复用。全部来源与回滚清单见 `artifacts/migration/ordinaryUnrealHdr/checkpoint/provenance.json`。

## 实际功能与文件职责

| 文件 | 实际职责 |
| --- | --- |
| `main/Viewer.ts`、`main/SceneHandle.ts` | 同一公开 `hdrConfiguration` 初始化及按发起顺序合并的 patch，Cesium/UE/关闭三种实际采用状态 |
| `render/features/environment/NaturalEnvironment.ts` | 当前/候选颜色合同、共同 HDR/独立显示、迟到消费者、取消/失败/resize 的完整所有权 |
| `render/pipeline/SurfaceColorState.ts` | 预备并原子采用模型、native/fill 地球及影像的实际颜色解释与浮点附件 |
| `GlobeSurface.ts`、`ellipsoidSurfaceUnrealFragment.wgsl` | 地球底色 sRGB 解码一次；专用预备管线，不在每帧创建程序 |
| `ImagerySurfaceDraw.ts`、`imagerySurfaceUnrealFragment.wgsl` | 每层影像采样后先执行原 sRGB EOTF，再按原层序混合；复用源纹理/mips/数组驻留/材质 |
| `HdrScenePasses.ts` | 同一 Scene encoder 内的共同 FP32 HDR 和独立 Cesium/UE 显示，仍由 Backend 单次提交 |
| `hdr/unreal/UnrealSdrSettings.ts` 与三个 native 消费者 | 已验收内部 UE5.7.4 手动曝光、Film、白平衡、调色、gamut、输出和有界 RGB10 LUT；稳定帧只输出 |

内部 UE 派生代码保留 Epic 版权及现有内部项目展示/团队使用范围；本阶段未扩为自动曝光、HDR10、GI 或完整 UE 渲染器。

Cesium 保留每样本 `pow(rgb,gamma)` 和原 tone/exposure/gamma；UE 保留每样本 sRGB 解码和独立物理相机曝光。glTF 的 baseColor 因子本来就是线性，不再次解码。三种路径的参数不串用，关闭后恢复原始画面。

## 存储与曝光

UE 普通不受光表面在 RGBA16float 内保存单位线性辐射度，避免先乘固定 `1/65536` 导致暗色落入 half 次正规区域。共同 RGBA32float 合成时再乘 `E = SCENE_COLOR_SCALE * SceneExposure`，日月和物理天空仍通过各自真实存储补偿转换到共同格；UE 输出除去 E，再施加独立 UE 相机曝光。送入原 Film/LUT 的辐射度和 alpha 不变。Scene EV0/15/30 的真实像素对照验证了补偿相消。

Scene 和 HDR 单独字段合法，不表示组合后的源/输出倍率能用 f32 表示。组合准入发生在真正接收配置的所有者、权威状态修改之前；已有当前/候选 UE 记录也参与 Scene 曝光准入。encode 不再做这些验证。拒绝的两个方向均保持原 revision、requested/active 与真实像素。

## 验收结果

| 检查 | 实际结果 |
| --- | --- |
| Node/类型/构建 | 1461 项 Node，四环境 strict，三普通入口229个产品输入；Scene18/Resource9 |
| 原独立 UE 参考 | 33160 原 HLSL 样本保持 absolute0.00012+relative0.0002；32768 RGB10节点差≤1code，54显示组合差≤1byte |
| 普通20层影像 | 原 alpha0.2，8组原相机曝光 × Geographic/WebMercator/混合，共24数值组合；最大差1byte，原2byte门限未放宽 |
| 颜色隔离/关闭 | Cesium 参数在 UE 下不改变完整图像；三种投影的关闭和重新采用恢复完整图像 |
| 五组 LUT 控制 | 白平衡/Film/调色/gamut/output 各实际编辑只生成一次；无新资源或计划，曝光单独编辑生成0次 |
| 稳定新帧 | 每投影和日月场景至少24个真实新submit；纹理/view/group/buffer/pipeline/不变上传/LUT生成无增长 |
| 故障/取消 | 真 native 输出绑定失败保持旧 Cesium 像素和资源；扣留已存在 native 资源的候选期间仍出新帧，取消后回到原图 |
| 迟到消费者 | 真实 Resource 地形扣留、fill/native替换、新静态 glTF 与镜像 CW、模式交替仍使用当前完整合同 |
| 日月/大气/Bloom | 真实 Scene Clock 历表；隔离天空后的太阳+Bloom/月亮可见差异均>100RGB像素；完整 hide/mode 恢复；稳定每帧9/5个物理 pass |
| resize/投影 | 两次真实 resize 重叠，旧候选取消、最终140×100采用，再恢复128×128全图相同；正交模式切回也恢复 |
| 底色/背景 | 移除全部真实影像后更新 Globe 底色，UE `[14,103,199,255]` 与独立参考完全一致；关闭 `[46,102,204,255]`；第二个无Globe Viewer背景相同 |
| 退出 | 两个真实 Viewer 的 GPU texture/buffer/registry 和请求/共享账本均0，非预期错误0 |

全部浏览器记录按每份普通及测试构建来源/输出 SHA 核对。与当前字节不同的证据重新执行；精确执行/复用分组在 checkpoint 中记录，未把复用组说成本轮重跑。

## 找到并修复的实际问题

1. **曝光编辑错误重建 LUT。** HDR 配置采用又克隆了已经归一化的改变分组，控制器与权威配置持有不同对象。修为无内部替换需求时保留归一化候选身份，只在需要复用旧子树时延迟复制；新 Node 回归先失败，随后通过。
2. **拒绝组合曝光却已修改 Scene 状态。** 极高合法 UE 曝光和 Scene EV40 的组合在底层拒绝时，环境 revision 已先推进。联合准入前移到接收配置、状态赋值之前；环境改动和 HDR 改动两个方向均有真实 Worker 拒绝/旧图保留验证。
3. **更新地球底色仍输出旧黑色。** PreparedUniformWriter 捕获稳定向量身份，配置/瓦片发布却替换 `values.color`，导致仍读旧向量。每个 publication 现在持有一个私有颜色数组，配置或 commit 只更新其4个分量；fill替换继续共享相同 uniform/绑定。没有逐帧新数组或额外绑定。

所有原始失败、截图和 strict 失败均保留。反向曝光测试还捕获一次观察时序问题：合法环境配置收到确认时还未提交，比较期间activeRevision自然前进。先等待真实新提交后再比较整个状态，保持全部断言，没有产品补帧。没有改限帧器、增加RPC/补帧计时器/独立submit/GPU-idle等待，也未替换旧工程正式 Worker。

## Pass、天体历表与剩余范围

保留原31个语义 pass 的 ID/输入输出。共同合成属于 `post.hdrComposite`，显示和仅在参数变化时生成的 LUT 属于 `post.displayOutput`。原兼容路径仍可物理融合；独立 HDR 路径不再被文档错误标成同一个物理 pass。

Cesium Simon1994 日月位置、IAU2000 月面姿态和 TEME pseudo-fixed 已迁入 `shared/astronomy`，真实 Scene Clock 使用复用容器。EOP/XYS 精密数据加载尚未接入。

原测试核对：`sceneWebGPUPostProcessScene.js` 的八状态实际为 forward-off-20-layers、hdr-lighting、exposure16、solar-disk、solar-bloom、atmosphere、resized-atmosphere、atmosphere-color-controls。它由名为 mrtHardwareWorker 的通用运行器承载，但没有调用 MRT stage；此前文档把两套门禁混在一起，现更正。独立 MRT 规格在 `testSceneMrt.js`。

下一功能：先补地表实际受光并恢复原后处理八状态，再做独立 MRT、motion/reactive，然后迁入 TAA，最后按当前主屏物理分辨率、20影像层验收初始化/完全就绪静止/移动加载性能。本阶段的小画布是功能证据，不给出整场景 FPS、CPU/GPU、GC 或长尾结论。129层测试保持停止。

## 复现与回滚

```text
npm test
npm run typecheck
npm run build
npm run test:ordinaryUnrealHdr
node artifacts/migration/imageryPersistentCache/runRegressions.mjs artifacts/migration/ordinaryUnrealHdr/regressionConfig.json
node artifacts/migration/ordinaryUnrealHdr/captureCheckpoint.mjs artifacts/migration/ordinaryUnrealHdr/captureConfig.json
```

源快照和相对上一独立 UE 消费者的 delta、完整来源、失败样本与未执行范围见本功能 checkpoint。回滚前保留后续更改并核对SHA，按清单恢复旧字节；新增文件仅按用户同盘安全回收规则处理。没有执行回滚、删除、Git提交或旧工程替换。
