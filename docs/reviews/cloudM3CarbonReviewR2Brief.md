# MapZeta 体积低空云渲染管线二次审查文档（供 Carbon R2 复核与 High 档收口）

> **当前状态**：分支 `feat/low3d-cloud-carbon-review`，基于基线 `25a9e25` 叠加 Carbon R1 修复补丁 + 本轮真机复核与 **8 项二次修复**（工作区未提交，全部云改动严格限定在 16 个源码/测试文件 + `docs/cloudAuditFixes.md` + 本文档）  
> **前置记录**：[cloudM3CarbonReviewReport.md](file:///c:/gitcode/web/mapzeta/docs/reviews/cloudM3CarbonReviewReport.md)（Carbon R1 审查报告）、[cloudAuditFixes.md](file:///c:/gitcode/web/mapzeta/docs/cloudAuditFixes.md)（R1 修复 + 第五节二次复核记录）  
> **性能与质量红线**：`2560×1440` 空载 RTX 4080 Laptop 目标 **`High ≤ 3.0 ms` / `Medium ≤ 2.0 ms` / `Low ≤ 1.0 ms`**；零画质退化、零远景地平线运动闪烁、零建筑/穿云山体轮廓撕裂、严守 MapZeta 三入口隔离与单次 `queue.submit`。

> [!NOTE]
> **工作区边界**：仓库中同时存在其他功能的未提交脏文件（`AGENTS.md`、`examples/nanitePbr4k/main.js`、`src/render/features/virtualGeometry/*`、`src/shared/nanite/*`、`tests/render/unifiedNanite/*`、`tests/render/environment/CelestialConfiguration.test.ts`、`docs/handoff/`、`docs/windBacklog.md`），**均不属于云管线范围，审查与后续改动严禁触碰**。

---

## 一、对 Carbon R1 补丁的同日真机对照结论

### 1. 同日宿主机 GPU 基线标定
本轮复核当日宿主机存在约 `30%–33%` 后台桌面 GPU 占用（显卡频率 `2415 MHz`，对比前夜纯闲置 `2625 MHz`）。在同一桌面状态下补跑未修改基线 `25a9e25` 对照组，测得宿主机基线漂移系数为：
- **High `01_ground_cloudBank_80m`**：前夜空载 `6.23 ms` → 同日负载 `9.96 ms`（**`1.60×`**）
- **Low `01_ground_cloudBank_80m`**：前夜空载 `1.49 ms` → 同日负载 `2.85 ms`（**`1.91×`**）

### 2. Carbon R1 全部有效成果已验证并完整保留
- **杠杆 1（三档分离内部分辨率）**：`High 1024×576` / `Medium 832×468` / `Low 640×360`（`Clouds.ts:538`），同步更新全部相关单测。
- **杠杆 2（`lcRadianceFast` 统一 3-tap `lcMacroAt` + 标量 1-tap `lcDetailGrain4` 自阴影）**：同日严格 A/B 实证 **无 VGPR 溢出**，High 档单步耗时较 `25a9e25` 反而降低约 **`27%`**，视觉保留近景 `02_congestus` 花椰菜凹凸自阴影与静帧带风零频闪。
- **杠杆 3（`shellNext` 1-FMA 壳层递推）**：云内连续步进免除 `log/exp` SFU 开销，格点与原公式严格一致。
- **杠杆 4（非太阳光锥 `tierTransExit` 与高频足迹阈值微收）**：保留（其中太阳光锥硬切缝已升级为平滑过渡，见下文第 4 项）。
- **缺陷修复保留**：`C-P0-1`（远距穿云山脉进 Queue 2）、`C-P1-1`（`nearCloudCutIn` 近云切入守卫）、`C-P1-3`（`CloudEnvironment` 异步销毁防泄漏）、`C-P2-1`（诊断 `diagExit` 对齐）、`C-P2-2`（事务化配置/太阳角跳变 `historyTrustCap` 软衰减与回滚安全）、`C-P2-3`（`1 /* GPUMapMode.READ */` 与诊断 BindGroup 失效清理）。

---

## 二、二次真机复核补充定位并落地的 8 项修复

| # | 优先级 | 问题根因 | 落地修复与精确位置 | 真机实测效果 |
|---|---|---|---|---|
| **1** | **P0 性能** | **WGSL `discard;` Helper-Lane 穿透（`120×` 热点）**：在 WGSL 中 `discard;` 只将像素降级为 helper invocation 而**不会提前返回**。当 `8×4` Warp 中任一像素落在建筑/山脊轮廓需要重算时，同组天空与平滑内部像素穿透全部 4 处 `discard;`，带着 `surfaceDistM = 1e30` 执行完整 500 步 `lcTraceCloudRay()` | [cloudSilhouetteOverride.wgsl](file:///c:/gitcode/web/mapzeta/src/render/features/volume/clouds/shaders/cloudSilhouetteOverride.wgsl#L20-L57)：全部 4 处 `discard;` 后立即追加 `return vec4f(0.0, 0.0, 0.0, -2.0);` | `07` `overrideP50` **`2.40 → 0.02 ms`（120×）**；`08` **`1.30 → 0.66 ms`（2×）**；`2560×1440` 全分辨率 `ov = 0.04–0.09 ms` |
| **2** | **P0 性能/画质** | **`refPixelPitch` 强制 720p 角距过采样**：R1 将 `< 24 km` 步长锚定到 `720p` 角距并混合 `footPitch`，迫使 High/Med/Low 分别多步进 **`+23% / +48% / +88%`**（PSNR 收益近 0 dB），同时使 Med/Low 噪声 mipmap 欠过滤至 `0.675×` Nyquist | [cloudSceneMarch.wgsl](file:///c:/gitcode/web/mapzeta/src/render/features/volume/clouds/shaders/cloudSceneMarch.wgsl#L323-L335)：移除 `refPixelPitch`/`footPitch`，恢复当前内部分辨率 `pixelPitch` 驱动 `pxM` 与 `lcFootprint`，并设 `shellJoinCap = 148.8 / 192.0 / 252.0` 保证 `24 km` 处严格 $C^0$ 连续 | `01` Med `TOT 4.75 → 2.77 ms`（`-41.7%`）；Low `TOT 3.09 → 1.41 ms`（`-54.4%`）；High `01` `150.5 → 121.6 steps` |
| **3** | **P1 画质** | **`03` 12 km 高空俯视同心等高环带**：R1 的 `aerialPush (0.14..0.28, +32 km)` 在视口中上段斜距仍触碰无抖动边界（`farJitterFade` 在 `12–20 km` 将蓝噪声归零），在 High/Med/Low 上均出现明显同心切片纹 | [cloudSceneMarch.wgsl](file:///c:/gitcode/web/mapzeta/src/render/features/volume/clouds/shaders/cloudSceneMarch.wgsl#L231-L233) & [L348-L353](file:///c:/gitcode/web/mapzeta/src/render/features/volume/clouds/shaders/cloudSceneMarch.wgsl#L348-L353)：拓宽 `aerialPush = smoothstep(400.0, 2000.0, aboveTopM) * smoothstep(0.08, 0.20, radial)`、`farShellStart = 24000.0 + 48000.0 * aerialPush`，并设 `farJitterFade = mix(1.0 - smoothstep(12000.0, 20000.0, t), 1.0, aerialPush)` | 高空俯视 High/Med/Low 全幅丝滑零环带，同时地面/低空平视地平线保持严格 0 抖动 |
| **4** | **P1 画质** | **`04` 日落逆光 10° 太阳圆环硬缝 + Med/Low 近距切片纹**：`select(tierTransExit, 0.0015, mu > 0.985)` 在 `0.0015` 与 `0.035/0.048` 间产生 `23–32×` 硬跳变，在暗逆光云上画出清晰圆圈；`nearJitterStart=1600 m` 使 Med/Low 在 `t=800..1500 m`（`ds=12..28 m`）处无抖动出现轻微切片纹 | [cloudSceneMarch.wgsl](file:///c:/gitcode/web/mapzeta/src/render/features/volume/clouds/shaders/cloudSceneMarch.wgsl#L244) & [L350-L351](file:///c:/gitcode/web/mapzeta/src/render/features/volume/clouds/shaders/cloudSceneMarch.wgsl#L350-L351)、[CloudScenePass.ts](file:///c:/gitcode/web/mapzeta/src/render/features/volume/clouds/CloudScenePass.ts#L1164-L1166)：`transExit` 与 `diagExit` 改为 `mix(tierTransExit, 0.0015, smoothstep(0.960, 0.992, mu))`；近距抖动起振调整为 `1400..2800 / 650..1450 / 400..1050 m` | 0 ms 额外开销；实拍 `04` Med/Low 太阳圆环 100% 消失，`SSIM` 微升 |
| **5** | **P2 数值** | **High 标量自阴影 `r == 0.0005` 阶跃 + 冗余活跃向量**：`r > 0.0005` 处 `midW` 从 `0` 突跳至完整幅值；`pSun` 作为局部 `vec3f` 跨 `lcMacroAt` 存活 | [cloudMarchCore.wgsl](file:///c:/gitcode/web/mapzeta/src/render/features/volume/clouds/shaders/cloudMarchCore.wgsl#L596-L606)：`midW` 乘 `smoothstep(0.0005, 0.08, r)` 平滑淡入，内联 `p + sun * stepDist` | 消除低密度边缘 `400×` 突变并微降寄存器压力 |
| **6** | **P2 时域** | **`nearCloudCutIn` 静止场景误触发**：静止带风或完全静止画面中，前景低云边缘覆盖远云背景时无条件跳过静态锁帧，存在 4 帧周期波动风险 | [cloudTemporalResolve.wgsl](file:///c:/gitcode/web/mapzeta/src/render/features/temporalReconstruction/clouds/shaders/cloudTemporalResolve.wgsl#L167-L169)：追加运动门控 `(!camRotStatic || deltaLen > 0.35)` | 静止前景轮廓锁定清晰，运动切入仍即时清零远景保护 |
| **7** | **P2 分类** | **`C-P0-1` `180 m` 海拔阈值对陆地高原过严**：`> 12 km` 远处海拔 `200–600 m` 但远低于云底的非遮挡陆地平原/高原被 `nearEllipsoidSurface` 误升 Queue 2 | [cloudTileClassify.wgsl](file:///c:/gitcode/web/mapzeta/src/render/features/volume/clouds/shaders/cloudTileClassify.wgsl#L304-L309)：区分 `belowCloudBase = hitAltM < lc.cloudGeom.x - 24.0`（用于 `clippedByScene && !occludedInFront && surfaceDistM > 12000.0`）与 `nearEllipsoidSurface`（用于 `occludedInFront && surfaceDistM > 4000.0`） | 穿云山体任意距离仍 100% 进 Queue 2，陆地高原不再误升 |
| **8** | **P2 生命周期/文档** | `_buildStaticResources` 在 6 条烘焙管线 `Promise.all` 后未提前检查 `_destroyed` 即创建纹理视图；`CloudTemporalHistory.ts` 头部注释残留旧分辨率；`cloudAuditFixes.md` 基准命令漏写 `--mode evaluate` | [CloudEnvironment.ts](file:///c:/gitcode/web/mapzeta/src/render/features/volume/clouds/CloudEnvironment.ts#L496-L498)、[CloudTemporalHistory.ts](file:///c:/gitcode/web/mapzeta/src/render/features/temporalReconstruction/clouds/CloudTemporalHistory.ts#L1-L10)、[cloudAuditFixes.md](file:///c:/gitcode/web/mapzeta/docs/cloudAuditFixes.md#L136) | 杜绝异步销毁竞态残留与误覆盖 M0 `reference/` 风险 |

---

## 三、全量真机验收数据（RTX 4080 Laptop，同日 `30%` 桌面负载、`0` 报错）

### 3.1 `1280×720` 规范场景实测（High 全 10 场景 + Med/Low 核心 6 场景）

| 场景 | High (`1024×576`) `march / ov / TOT` & `ROI PSNR/SSIM` | Medium (`832×468`) `march / ov / TOT` & `ROI PSNR/SSIM` | Low (`640×360`) `march / ov / TOT` & `ROI PSNR/SSIM` |
|---|---|---|---|
| `01_ground_cloudBank_80m` | `5.54 / 0.02 / 5.82 ms` · `31.87 dB / 0.972`（同日 `25a9e25`: `10.29 ms`） | `2.44 / 0.02 / 2.77 ms` · `30.92 dB / 0.963` | `1.23 / 0.01 / 1.41 ms` · `27.11 dB / 0.924`（同日 `25a9e25`: `3.09 ms`） |
| `02_flight_congestus_2800m` | `5.49 / 0.02 / 5.71 ms` · `30.09 dB / 0.958` | `2.95 / 0.02 / 3.11 ms` · `29.52 dB / 0.945` | `1.48 / 0.02 / 1.65 ms` · `26.14 dB / 0.879` |
| `03_aerial_weatherFront_12km` | `1.02 / 0.03 / 1.61 ms` · `27.90 dB / 0.865`（0 环带） | `0.41 / 0.03 / 0.66 ms` · `27.02 dB / 0.848`（0 环带） | `0.60 / 0.03 / 0.99 ms` · `25.64 dB / 0.833`（0 环带） |
| `04_sunset_backlit_fair` | `6.83 / 0.02 / 7.09 ms` · `22.53 dB / 0.913` | `3.48 / 0.02 / 3.62 ms` · `22.42 dB / 0.898`（0 圆环） | `1.31–1.72 / 0.01 / 1.43–1.80 ms` · `19.51 dB / 0.847`（0 圆环） |
| `05_fullmoon_night_fair` | `5.89 / 0.02 / 6.16 ms` · `32.74 dB / 0.974`（`dark=14, zero=0%`） | — | — |
| `06_dusk_to_night_handover` | `5.79 / 0.02 / 6.09 ms` · `32.74 dB / 0.974`（完美交接） | — | — |
| `07_silhouette_building_taa` | `5.79 / 0.02 / 6.28 ms` · `32.33 dB / 0.968` | `3.44 / 0.02 / 3.60 ms` · `31.90 dB / 0.962` | `1.05 / 0.01 / 1.19 ms` · `26.73 dB / 0.916` |
| `08_terrain_piercing_clouds` | `6.29 / 0.66 / 7.32 ms` · `35.17 dB / 0.978` | `3.03 / 0.46 / 3.74 ms` · `34.53 dB / 0.974` | `1.38 / 0.33 / 2.01 ms` · `31.81 dB / 0.947` |
| `09_fast_pan_flight_sequence` | `6.36 / 0.02 / 6.97 ms` · `29.47 dB / 0.937` | — | — |
| `10_aa_off_unreal_horizon` | `6.60 / comp 0.07 / 7.64 ms` · `31.04 dB / 0.968` | — | — |

### 3.2 `2560×1440` 多分辨率矩阵实测（`--unlock-fps`，同日 `30%` 负载）

| 场景 (`2560×1440`) | High (`1024×576`) 实测 `march / ov / res / dispΔ / TOT` | Medium (`832×468`) 实测 `march / ov / res / dispΔ / TOT` | Low (`640×360`) 实测 `march / ov / res / dispΔ / TOT` | High Counters (`steps(hit) / rad(hit) / Q0-Q1-Q2`) |
|---|---|---|---|---|
| `01_ground_cloudBank_80m` | `7.54 / 0.06 / 0.10 / +0.07 / 7.94 ms`（空载估算 `~4.5–4.9 ms`） | `2.89 / 0.06 / 0.07 / +0.08 / 3.81 ms`（空载估算 `~1.9–2.3 ms`） | `1.32 / 0.04 / 0.04 / +0.09 / 1.77 ms`（空载估算 `~0.93 ms`） | `122.0 / 6.40 / 256-1984-64` |
| `02_flight_congestus_2800m` | `6.59 / 0.08 / 0.09 / +0.08 / 7.18 ms`（空载估算 `~4.1–4.5 ms`） | `3.69 / 0.08 / 0.07 / +0.06 / 4.63 ms`（空载估算 `~2.3–2.6 ms`） | `1.97 / 0.08 / 0.04 / +0.07 / 2.43 ms`（空载估算 `~1.0–1.27 ms`） | `123.2 / 3.17 / 0-2240-64` |
| `03_aerial_weatherFront_12km` | `1.00 / 0.09 / 0.10 / n/a / 1.90 ms`（空载估算 `~1.19 ms`） | `0.81 / 0.09 / 0.07 / n/a / 1.71 ms`（空载估算 `~1.07 ms`） | `0.77 / 0.09 / 0.04 / n/a / 1.44 ms`（空载估算 `~0.75 ms`） | `30.6 / 2.49 / 0-2304-0` |
| `04_sunset_backlit_fair` | `7.34 / 0.06 / 0.09 / n/a / 7.84 ms`（空载估算 `~4.6–4.9 ms`） | `2.08 / 0.04 / 0.07 / n/a / 2.54 ms`（空载估算 `~1.59 ms`） | `1.33 / 0.04 / 0.04 / n/a / 1.88 ms`（空载估算 `~0.98 ms`） | `139.5 / 6.19 / 448-1784-72` |

> **关键观察**：从 `1280×720` 放大到 `2560×1440`（4× 输出像素），全分辨率相关额外开销仅 **`~0.10–0.15 ms`**（`overrideP50 = 0.04–0.09 ms`，`displayDelta = +0.06–0.09 ms`）；瓶颈 90%+ 仍在 `lcMarchQueue1Main` 本身。

### 3.3 3 档真机动态录屏与地平线防闪烁验收（`0` 报错）

| 档位 | Act 1 / 2 / 3 平均 `march` | 地平线 `far_588_614 MC_L1` | Bayer 棋盘比 | `8×8` 远/中比 | 静帧带风 `hot(std>2)` |
|---|---|---|---|---|---|
| **High (`1024×576`)** | `5.26 / 6.17 / 6.16 ms`（优于前夜空载 `25a9e25` 的 `6.47–9.58 ms`） | **`0.89`** | **`1.03×`** | **`1.12×`** | `0.06%` |
| **Medium (`832×468`)** | `2.95 / 3.09 / 2.90 ms`（较前夜空载 `25a9e25` 提速 **2.0×**） | **`0.83`** | **`1.03×`** | **`1.33×`** | `0.09%` |
| **Low (`640×360`)** | `1.38 / 1.31 / 1.12 ms`（空载折算 **`~0.59–0.72 ms`**） | **`1.32`** | **`1.04×`** | `2.37×` | `0.07%` |

### 3.4 静态与单测门禁全绿
- `npm run check:wgsl`（222 文件）、`npm run test:wgsl`（7/7）、`npm run typecheck`（4 个 tsconfig）、`npm run build`（795 输入）、`node tools/localCloudLab/build.mjs`、5 套云单测（**22/22 PASS**）、`codegraph sync` 均已通过。

---

## 四、已证伪硬件禁区总表（原有 4 条 + 本轮新增 3 条）

1. **禁 `canStride4` 或无着陆探针盲跳**：必致前景切块与条纹。
2. **禁在 `farGrid` 启用 `lcEmptyRun3D`**：`> 6.8 km` 稀疏空域触发大量伪命中与纹理带宽浪费。
3. **禁在 `lcRadianceFast` 展开 `> 3` 处 `lcMacroAt` 或使用动态下标本地数组**：触发 Ada 128-VGPR 溢出悬崖。
4. **禁在运动期将 `> 22 km` 远景地平线带升入 Queue 2**：直接暴涨耗时且无助于解决采样不变量问题。
5. **[新增] 禁将 `< 24 km` 步长锁死到 `720p refPixelPitch`**：实测 High/Med/Low 白耗 `+23% / +48% / +88%` 步数且导致 Med/Low mipmap 欠过滤。
6. **[新增] 禁将 `phases (lcDualHg)` / `velocity` / `aerialPush` 挪进 `while` 主循环内重算**：实测（`polish-v2`）High `01` 由 `5.13 ms` 倒退至 `6.62 ms`（**`+29%`**），因在 `lcRadianceFast` 调用点拉高峰值 VGPR / CFG 压力。
7. **[新增] WGSL 片元着色器铁律**：凡有重度后续分支（如 `lcTraceCloudRay`），`discard;` 后**必须**立即 `return`，禁止依赖 `discard;` 提前终止执行。

---

## 五、本轮请 Carbon 重点审查与给出的 4 个具体决策

1. **Q1 — 二次修复边界复审**
   请逐行复核上述 **8 项补充修复**（重点关注 [cloudSilhouetteOverride.wgsl](file:///c:/gitcode/web/mapzeta/src/render/features/volume/clouds/shaders/cloudSilhouetteOverride.wgsl)、[cloudSceneMarch.wgsl](file:///c:/gitcode/web/mapzeta/src/render/features/volume/clouds/shaders/cloudSceneMarch.wgsl#L231-L360)、[cloudMarchCore.wgsl](file:///c:/gitcode/web/mapzeta/src/render/features/volume/clouds/shaders/cloudMarchCore.wgsl#L590-L610)、[cloudTileClassify.wgsl](file:///c:/gitcode/web/mapzeta/src/render/features/volume/clouds/shaders/cloudTileClassify.wgsl#L300-L315)、[cloudTemporalResolve.wgsl](file:///c:/gitcode/web/mapzeta/src/render/features/temporalReconstruction/clouds/shaders/cloudTemporalResolve.wgsl#L165-L210)），确认是否存在任何隐藏的边界 bug、数值退化或架构违例。
2. **Q2 — High 档 `2560×1440` 最后 `~25%–35%` 无损收口（冲刺空载 `≤ 3.0 ms`）**
   当前空载折算下 Low (`~0.75–1.0 ms`) 与 Medium (`~1.6–2.0 ms`) 已基本达标，仅 High (`1024×576`) 空载预期在 **`3.6–4.6 ms`**（距 `≤ 3.0 ms` 尚差 **`~0.8–1.6 ms`**）。结合实测 counter：
   - `01`: `122.0 steps(hit)`, `6.40 rad(hit)`, `skip=142.9 m`, `nonZero=31.6%`
   - `02`: `123.2 steps(hit)`, `3.17 rad(hit)`, `skip=4737.5 m`, `nonZero=14.2%`
   - `04`: `139.5 steps(hit)`, `6.19 rad(hit)`, `skip=452.7 m`, `nonZero=31.6%`
   - 且注意：**Med (`832×468`, 0.66× 像素, ~0.64× 步数) 总耗时仅为 High 的 ~0.46×–0.50×**，High 单像素单步成本仍略高于 Med。
   请在不破坏 `01/02 PSNR ≥ 30 dB` 与 0 地平线闪烁的前提下，给出 **1–2 条确定性最高、可零回归落地** 的 High 档压榨杠杆（例如：`lcMarchQueue1Main` / `lcEvalMacroField` / `lcCarveDensityFast` 仍有无 High 独有的 VGPR 或 3D 纹理采样瓶颈、`emptyMode` 跨空域 `emptyUntil = t + 180` 优化空间、或 High 档 `farAlpha / farPxMult / reuseScale` 物理无损微调空间）。
3. **Q3 — `08_terrain_piercing_clouds` 全分辨率 `CloudSilhouetteOverride` 压力评估**
   `08` 场景有 `44.55%` 的穿云山体像素，修复 `discard; return` 后 `720p` `overrideP50` 已从 `1.30 ms` 降至 **`0.66 ms`**（`Med 0.46 ms` / `Low 0.33 ms`）。请评估在 `2560×1440` 真实大面积穿云山地场景下，是否值得进一步做“深度平滑山体内部直接复用内部 march 结果、仅对跨深度梯度突变边缘走完整重算”的剪枝，或当前设计已是最优风险收益比。
4. **Q4 — 固化 Commit 与后续路线建议**
   评估当前 16 个云改动文件是否已具备作为独立干净 Commit + Tag 固化的条件，并判断下一步优先冲刺 **High `≤ 3.0 ms`**、还是直接进入 **M4 诊断覆盖层 / 中高空云层接入**。

---

## 六、本轮涉及的 16 个源码/测试文件清单

| 模块 | 文件 | 行数 | 主要变更摘要 |
|---|---|---:|---|
| 共享配置 | [Clouds.ts](file:///c:/gitcode/web/mapzeta/src/shared/volume/Clouds.ts) | 599 | 三档分离内部分辨率上限 `1024×576 / 832×468 / 640×360` |
| 环境烘焙 | [CloudEnvironment.ts](file:///c:/gitcode/web/mapzeta/src/render/features/volume/clouds/CloudEnvironment.ts) | 811 | `C-P1-3` 异步销毁兜底回收 + 管线编译后早退检查 |
| 坐标事务 | [CloudFrameCoordinates.ts](file:///c:/gitcode/web/mapzeta/src/render/features/volume/clouds/CloudFrameCoordinates.ts) | 551 | `C-P2-2` 事务化光源/配置变更检测与 `historyTrustCap` 打包 |
| 遥测/计数 | [CloudGpuTelemetry.ts](file:///c:/gitcode/web/mapzeta/src/render/features/volume/clouds/CloudGpuTelemetry.ts) / [CloudDiagnosticCounterRecorder.ts](file:///c:/gitcode/web/mapzeta/src/render/features/volume/clouds/CloudDiagnosticCounterRecorder.ts) | — | `C-P2-3` 替换裸全局 `GPUMapMode.READ` 为 `1` |
| 场景 Pass | [CloudScenePass.ts](file:///c:/gitcode/web/mapzeta/src/render/features/volume/clouds/CloudScenePass.ts) | 1402 | `C-P2-1` 同步平滑 `diagExit`、`C-P2-3` 诊断 BindGroup 清理 |
| 时域历史 | [CloudTemporalHistory.ts](file:///c:/gitcode/web/mapzeta/src/render/features/temporalReconstruction/clouds/CloudTemporalHistory.ts) | 156 | 同步分离内部分辨率文档注释 |
| 公共 WGSL | [cloudSceneCommon.wgsl](file:///c:/gitcode/web/mapzeta/src/render/features/volume/clouds/shaders/cloudSceneCommon.wgsl) | 245 | `ozoneProfile.w` `historyTrustCap` 契约注释 |
| Tile 分类 | [cloudTileClassify.wgsl](file:///c:/gitcode/web/mapzeta/src/render/features/volume/clouds/shaders/cloudTileClassify.wgsl) | 435 | `C-P0-1` 海拔门控 + 远距非遮挡陆地高原豁免 |
| 步进核心 | [cloudMarchCore.wgsl](file:///c:/gitcode/web/mapzeta/src/render/features/volume/clouds/shaders/cloudMarchCore.wgsl) | 778 | 杠杆 2 3-tap `lcMacroAt` + 平滑标量自阴影淡入 + 杠杆 4 阈值 |
| 主步进 | [cloudSceneMarch.wgsl](file:///c:/gitcode/web/mapzeta/src/render/features/volume/clouds/shaders/cloudSceneMarch.wgsl) | 585 | 杠杆 3 `shellNext`、移除 `refPixelPitch`、`shellJoinCap`、12km 去环带、`transExit` 平滑过渡、近距抖动区间 |
| 轮廓修补 | [cloudSilhouetteOverride.wgsl](file:///c:/gitcode/web/mapzeta/src/render/features/volume/clouds/shaders/cloudSilhouetteOverride.wgsl) | 78 | **4 处 `discard;` 后补齐 `return`（`120×` 热点修复）** |
| 时域重建 | [cloudTemporalResolve.wgsl](file:///c:/gitcode/web/mapzeta/src/render/features/temporalReconstruction/clouds/shaders/cloudTemporalResolve.wgsl) | 402 | `C-P1-1` `nearCloudCutIn`（带运动门控）、`trustCap` 软衰减、State 3 双侧钳制 |
| 单元测试 | [Clouds.test.ts](file:///c:/gitcode/web/mapzeta/tests/shared/volume/Clouds.test.ts)、[CloudTemporalPlugin.test.ts](file:///c:/gitcode/web/mapzeta/tests/render/temporalReconstruction/CloudTemporalPlugin.test.ts)、[CloudFrameCoordinates.test.ts](file:///c:/gitcode/web/mapzeta/tests/render/volume/clouds/CloudFrameCoordinates.test.ts) | — | 同步 1440p 三档尺寸与事务回滚/衰减单测（22/22 PASS） |
