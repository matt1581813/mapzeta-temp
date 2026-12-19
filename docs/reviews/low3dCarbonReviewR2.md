# MapZeta 低空体积云（`low3d`）第 2 轮复核任务书 — Carbon P0 整改与 `fluid` 宏观重构验收

- **日期**：2026-12-19
- **审核分支**：`feat/low3d-cloud-carbon-review`（含第 1 轮基线 + 第 2 轮 P0 整改提交）
- **上一轮报告**：[low3dCarbonReviewReport.md](low3dCarbonReviewReport.md)（已原样归档于本仓库）
- **本轮目标**：核验我们是否**完整、无回归地关闭了 Carbon 第 1 轮全部 P0 与关键 P1 阻塞项**，审验重构后的 `fluid v2` 粗云大形（`low3dDetail=0`）是否达到 **GO（放行进入 V1–V5 正交细雕）** 标准。

---

## 0. 给 Carbon 的第 2 轮复核指令（可直接作为 Prompt）

> 请对照你第 1 轮出具的审核报告 `docs/reviews/low3dCarbonReviewReport.md`，对本分支最新代码与 `docs/reviews/low3dCarbonReviewR2/` 下的 7 张 `low3dDetail=0` 实机白模新图（并与第 1 轮 `docs/reviews/low3dCarbonReview/` 原图做前后对比）进行**苛刻、独立、逐行源码核对的复核**。
>
> **复核要求**：
> 1. 逐项核对第 1 节“整改闭环清单”中声称已修复的 `P0-1 ~ P0-5`、`P1-2`、`P1-3`、`P2-1`、`P2-2` 及 `fluid` 三个宏观坑，**揪出任何偷工减料、边界条件遗漏、引入的新 bug 或帧时退化**。
> 2. 重点解剖本轮自曝的残留画面问题（`fluid_v2_01_aerial_15km_congestus.jpg` 陡峭侧壁上的斜向步进/阴影条纹、`fluid_v2_04_flight_4200m_congestus.jpg` 远景陡塔边缘的微弱光缓存块感，以及 `fluid_v2_07_ground_congestus.jpg` 地面仰视粗云比例是否自然）。
> 3. 回答第 3 节的 **5 个复核裁决问题**，并在报告开头给出明确结论：**`GO`（可立刻进 V1–V5 细雕） / `CONDITIONAL GO`（带具体必改清单） / `NO-GO`**。

---

## 1. 第 1 轮审核问题逐项整改闭环清单（如实标注已完成 / 部分完成 / 暂缓）

| 第 1 轮编号 | 问题摘要 | 状态 | 本轮代码改动位置与实现细节 |
| --- | --- | --- | --- |
| **P0-1** | 抖动后 SDF 跳步破坏无偏性 + 级联 `stride` 硬切 → L0/L1 双矩形接缝（8.55 灰阶） | **已完成** | `unifiedCloudLow3DMarch.wgsl` (`ucLow3dMarchFragmentMain`)：删除抖动后的 `curT += ...` SDF 跳步；级联过渡带 `[0.85, 0.985]` 内按混合权重 `cw` 平滑插值 `mix(stride0, stride1, cw)`。实机对照 `fluid_v2_10_stratocumulus_12km.jpg` vs 第 1 轮 `fluid_stratocumulus_12km.jpg`：双矩形框线已完全消失。 |
| **P0-2** | 静态 `[0, 6000 m]` Z 轴浪费体素 + 云顶导数折角 + `LightBake` `s=0` 起始 → 俯视等高线波纹 | **已完成** | **+0 MiB 显存、1.0× 带宽**（采纳方案 D，未升 `rgba16float`）：① `LowCloudContracts.ts` 新增 `computeLow3DActiveAltitudeWindow(regime)`（`[lcl-300, lcl+depth+420]` 32 m 对齐，最小跨度 `1200 m`），经 `reserved.zw` 传入（缺省仍保持 `1,1` 兼容全部旧契约测试）；② `Common.wgsl` 新增 `lcWinLo/Hi/Span/Band`（L0–L3 `sdfBandM` 收紧至 `192/256/384/512 m`）；③ `FieldBake.wgsl` 匹配 `hfRaw = 1.0` 上侧导数 `topSlope = 2 * invTopSpan * max(0.35, covDrive)`；④ `LightBake.wgsl` `zen` 从 `s0 = 80 m` 起步；⑤ `March.wgsl` 引入 Solar-System #1 掠射步宽 `effSkin = max(skin, 0.55 * spanZ)`。实机 `10_stratocumulus` / `03_humilis` / `11_stratus_overcast` 等高线波纹肉眼清零。 |
| **P0-3** | 环形缓存外边界半体素回绕污染 + `lcShadowDensity` 跨级硬切 | **已完成** | `Common.wgsl` 锁定 `LC_CASCADE_BLEND_START = 0.85`、`LC_CASCADE_SAFE_MAX = 0.985`（`< 127/128 = 0.9922`），同步应用于 `lcLevel`、`lcField`、`lcLight`、`lcSkip` 与 `LightBake.wgsl` 的 `lcShadowDensity` 跨级混合。 |
| **P0-4** | `-115 m` 保护带被细雕击穿 + 云外 `sigmaCap = 0` 硬清零 | **已完成** | `BrickReduce.wgsl` 保护带扩至 `-150.0 m`（按 `lcBand(lvl)` 编码）；`FieldBake.wgsl` 在 `fluid` 外侧近保护带（`dOut > -185 m`）写入连续 `defaultSigma`，仅用负 `dFinal` 判空砖；`March.wgsl` 空壳跳过门控同步放宽至 `-148.0 m`。 |
| **P0-5** | 单帧同步重烘全 4 级 `128³` 光照（1.78 亿次采样） | **部分完成** | `LowCloudVolumeCache.ts` 已实装：① 仅 `fullRebuild \|\| timeCut` 全量同步烘焙；② 增量平移仅重烘受影响层级（通常仅 L0，48 层而非 128 层）并按 `LIGHT_STRIPE_ROWS = 32` 拆成 4 帧条带刷新；③ 太阳缓转同样走 4 帧条带刷新。**未做部分（如实说明）**：Core WebGPU `rgba16float` 存储纹理仅支持 `write`、不支持 `read_write`，未增加双缓冲/独立 `r32float` 太阳通道，因此太阳缓转条带仍重写 4 通道；`28 km` 换锚双代预热留待中期性能压测。 |
| **Pit A/B/C & P1-1** | `fluid` 滑雪坡、零悬挑、`Humilis` 10× 过宽、`Sc` vs `Overcast` 同质化 | **核心已完成，1 项测试暂缓** | ① `LowCloudContracts.ts` 放宽 `Congestus` `maxDepthM` 至 `3600 m`（保留 `minDepthM = 1950 m` 不破现有测试）；② `lcWeatherFluid` 撤掉 24% 强制假底座，改用 `4400 / 2200 m` 圆穹台地 S 曲线（消除先尝试 `pow(1.65)` 时一度出现的尖顶女巫帽！），`Humilis` 收到 ~1 km 实心棉团（无蜂窝孔），`StratusOvercast` 在 `dryStrength == 0` 下完全封合无晴空湾；③ `Stratocumulus` 先试了 Voronoi `d2-d1` 闭合胞元但呈现硬鹅卵石瓷砖（用户历史否决项），改为有机流体起伏 `lcSmoothPillows2 + scSwell`；④ `lcBakeFluidField` 实装中腰夹卷收腰（`hf ≈ 0.34`）+ 上部浮力外扩（`hf ≈ 0.64`）+ 宽顶圆穹（`topStart = 0.48`）+ $h^2$ 二次方风切变（见 `04` / `07` 真悬挑）。**暂缓**：TS 镜像 `fluid` 悬挑契约断言待粗云形态定稿后补齐；`?low3dMacro=plume` 按用户先前要求暂保留（已实测无回归 `1.89 ms`）。 |
| **P1-2** | `isoDiff` 漏除 $4\pi$、高空 `lcSky` 用相机高度、Eddington 与 `ceiling` AO 双重压暗 | **已完成** | `March.wgsl` 修正 `isoDiff` 系数、一阶核芯门控 `order0W`（`07_ground` 夕阳品红削波消失）、实装 `80 m` 正交对偶 Eddington 1-tap `ceiling` AO `1 / (1/light.g + 0.13 * tauCeil)`；`LightBake.wgsl` `lcSky` 改用代表云高 `clamp(lcl + 0.5 * depth, 200, 5500)`。 |
| **P1-3** | `lcSphereShellRoots` 负海拔穿地心 + 抬升 `hMin` 丢远端地平线云 | **已完成** | `Common.wgsl` 新增地表裁剪两段壳层求交 `lcShellIntervals(rayDir, lcWinLo(), lcWinHi())`，`March.wgsl` 连续步进两段区间并贯通透射率与大气透视。 |
| **Solar-System #2** | L2/L3 远景未解析碎云发乌 | **已完成** | `March.wgsl` 在 `footM > 80 m` 实装单行 Jensen 团簇有效消光 `sigma = -log(1 - p*(1 - exp(-sigma0 * ell))) / ell`。 |
| **P2-1 / P2-2** | `lcNormal` 固定 14 m 差分 + `lcSkip` 粗切平面限幅 | **已完成** | `March.wgsl`：`lcNormal` 改用 `max(0.60 * voxel, 0.55 * skin)` 并在 `footM > 160 m` 跳过 4 次 3D 采样；`lcSkip` 改用精确投影切平面求交函数 `lcBoxBoundaryDist`。 |
| **P1-4** | `airmassShift` 球面和乐漂移 / 大航程 `f32` 精度 / 接 `ucGlobalCloudTex` | **暂缓至细雕后** | 拟在低云造型定稿、进入全球轨道衔接阶段统一改造（见第 3 节问题 #4 请 Carbon 裁决是否必须前置）。 |

---

## 2. 本轮实机白模对比图（1920×1080，`low3dDetail=0`，全 12 视角 0 报错）

| 视角 / 天气 | 第 1 轮（整改前） | 第 2 轮（整改后） | 实测步进耗时（第 2 轮） |
| --- | --- | --- | ---: |
| **9 视角全景** | [fluid_9pack.jpg](low3dCarbonReview/fluid_9pack.jpg) | [fluid_v2_9pack.jpg](low3dCarbonReviewR2/fluid_v2_9pack.jpg) | `1.80–3.60 ms` |
| **15 km 俯视 · 浓积云** | — | [fluid_v2_01_aerial_15km_congestus.jpg](low3dCarbonReviewR2/fluid_v2_01_aerial_15km_congestus.jpg) | `2.42 ms` |
| **12 km 俯视 · 淡积云** | — | [fluid_v2_03_aerial_12km_humilis.jpg](low3dCarbonReviewR2/fluid_v2_03_aerial_12km_humilis.jpg) | `1.80 ms` |
| **4.2 km 夕阳平飞 · 浓积云** | [fluid_flight_4200m_congestus.jpg](low3dCarbonReview/fluid_flight_4200m_congestus.jpg) | [fluid_v2_04_flight_4200m_congestus.jpg](low3dCarbonReviewR2/fluid_v2_04_flight_4200m_congestus.jpg) | `2.93 ms` |
| **地面夕阳仰视 · 浓积云** | — | [fluid_v2_07_ground_congestus.jpg](low3dCarbonReviewR2/fluid_v2_07_ground_congestus.jpg) | `3.60 ms` |
| **12 km 俯视 · 海洋层积云** | [fluid_stratocumulus_12km.jpg](low3dCarbonReview/fluid_stratocumulus_12km.jpg) | [fluid_v2_10_stratocumulus_12km.jpg](low3dCarbonReviewR2/fluid_v2_10_stratocumulus_12km.jpg) | `1.72 ms` |
| **12 km 俯视 · 阴天层云** | — | [fluid_v2_11_stratus_overcast_12km.jpg](low3dCarbonReviewR2/fluid_v2_11_stratus_overcast_12km.jpg) | `1.07 ms` |

**本轮主动自曝的残留瑕疵与帧时变化（请 Carbon 重点排查）**：
1. **步进耗时小幅上升**：对比第 1 轮（`1.07–2.70 ms`），第 2 轮粗云白模耗时变为 `1.72–3.60 ms`（`01` 由 `1.27 → 2.42 ms`、`04` 由 `2.42 → 2.93 ms`、`07` 由 `2.47 → 3.60 ms`）。主因应为：① 删除了有偏 SDF 跳步（P0-1）+ 空砖保护带由 `-115 m` 扩至 `-150 m`（P0-4）；② 动态 Z 窗口收窄使步长 `lcWinSpan() * invFieldZ` 变密；③ `lcSource` 新增了 1-tap `ceiling` 3D 场查询。需要 Carbon 评估该代价是否合理、能否通过你提的 **HDRP/weBIGeo 粗搜回退半步** 抢回耗时。
2. **`01_aerial_15km_congestus.jpg` 陡峭背光侧壁的斜向条纹**：在浓积云中下部陡壁上可见明显的斜向条带波纹（平缓层积云/淡积云完全没有）。怀疑是 `Congestus` 活跃 Z 窗仍达 `3.5 km` 导致 L1 `FieldTex` Z 步距与步进 `dt` 干涉，或是 `capBulge / entPinch` 在陡壁上放大了 `|∇dVol|`，请核查根因。
3. **`04_flight_4200m_congestus.jpg` 中远景垂直陡壁质感**：虽然彻底消灭了缓坡雪丘和尖顶女巫帽、出现了真实的右侧悬挑云头，但纯白模下中景有些云团呈现偏块状/平顶峭壁感（类似冰川/豆腐块悬崖），需确认这是 `low3dDetail=0` 白模正常表现（开 V1/V4 细雕即化为饱满菜花），还是 `topStart = 0.48` + `domePlateau` 平台化过头了需要略微柔化云肩。

### 已通过门禁
- `npm run check:wgsl`（288 文件）、`npm run test:wgsl`（7/7）、`npm run typecheck`（4 tsconfig）、ESLint（0 告警）、`unifiedClouds` 单元与契约测试（**34/34**，含新增动态 Z 窗口与 `reserved.zw` 契约断言）、`codegraph sync`、`node tools/unifiedCloudLab/build.mjs`、CloudLab WebGPU 12 视角实机渲染全部 **0 报错通过**。

---

## 3. 请 Carbon 裁决的 5 个第 2 轮复核问题

1. **GO / NO-GO 放行裁决**：基于本轮源码改动与 7 张实机图，当前 `fluid v2` 粗云底座是否已满足**放行进入 V1–V5 正交细雕**的标准？若为 `CONDITIONAL GO` 或 `NO-GO`，请只列必须在细雕前修掉的硬阻塞项（不超过 3 条）。
2. **代码审计挑刺**：逐行核对本轮改动的 `lcShellIntervals`、`lcBoxBoundaryDist`、`lcBakeFluidField`（特别是 `topSlope`、`sigOut`、`entPinch/capBulge`）、`lcSource`（`tZen` 1-tap 对偶公式与 `isoDiff`）及 `LowCloudVolumeCache.ts` 条带刷新逻辑——有没有隐藏的除零、越界、帧间条带撕裂或边界回绕漏洞？
3. **诊断两个本轮现象**：
   - `fluid_v2_01_aerial_15km_congestus.jpg` 浓积云陡壁斜向条纹的精确根因是什么？是否需要调 `Congestus` 侧壁梯度归一化 / `dt`？
   - `fluid_v2_04_flight_4200m_congestus.jpg` 的云肩偏“方/峭壁”是白模正常状态，还是应该在进细雕前把 `topStart` / `domePlateau` 稍微调圆润？
4. **帧时回压与接口前置权衡**：
   - 本轮白模耗时从 `1.1–2.7 ms` 升到 `1.7–3.6 ms`，应该**现在**加无偏确定性粗搜回退半步，还是等 V1–V5 定出最终造型后再统一压帧？
   - `P1-4`（`lcWeatherFluid` 改球面单位法向 `unitN_adv`）是否必须赶在 V1–V5 细雕之前改，还是 V1–V5 完全正交于天气坐标系、可以放心留在细雕之后？
5. **V1–V5 细雕顺序微调**：结合当前 `fluid v2` 实机白模的现状（等高线和接缝已清零、悬挑已初现、但白模偏方/无菜花肌理），你第 1 轮给出的 V1–V5 矩阵需要做哪些参数或优先级微调，才能让接下来 5 版对照一击即中？
