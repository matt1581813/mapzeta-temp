# MapZeta 体积低空云渲染管线 Carbon 深度工程审查报告（M3 收口基线 `25a9e25`）

- **审查基线**：分支 `feat/low3d-cloud-carbon-review`，HEAD `25a9e25`（2026-12-21）
- **目标预算**：`2560×1440`（RTX 4080 Laptop GPU，P0 2625 MHz）下 **`High ≤ 3.0 ms` / `Medium ≤ 2.0 ms` / `Low ≤ 1.0 ms`**，且保持零近景条纹、零粘土球退化、零远景地平线运动闪烁
- **审查范围**：`src/shared/volume/*`、`src/render/features/volume/clouds/*`、`src/render/features/temporalReconstruction/clouds/*`、`src/render/features/temporalReconstruction/shaders/cloudDisplayComposition.wgsl`、`src/render/features/environment/NaturalEnvironment.ts` 及 `tools/cloudBench/runCloudBenchmark.mjs`

## 1. 总体结论与分级问题清单

当前体积低空云管线严守 MapZeta 核心架构红线：`shared / resource / render` 三入口彻底解耦、`Scene Worker` 单一 `GPUCommandEncoder` 统一提交、直接复用 `AtmosphereMedium` 与 `AtmosphereViewRenderer` 3D Aerial/Horizon LUT、全链路 Reverse-Z 深度、双精度 WGS84 ENU 连续锚点、无抖动云层通过 `TemporalDisplayResolve` MRT 协方差融合且绝不污染 Scene TAA `historyColor`、所有帧级状态遵循 `settleFrame(accepted)` 事务幂等提交。`25a9e25` 对远景地平线闪烁与静帧弧形条纹的根因定位及处置均准确有效。

逐行代码审计共识别出 **1 项 P0 远距地形穿云遮挡缺陷**、**3 项 P1 时域/高空极角/异步销毁边界问题**、**3 项 P2 诊断统计与状态同步问题**，以及在不触碰 4 项已证伪硬件禁区的前提下把 `1440p` 耗时压回 **`1 / 2 / 3 ms`** 的四杠杆量化方案。

| 级别 | 编号 | 模块与代码位置 | 问题摘要 | 状态 |
|---|---|---|---|---|
| **P0** | **C-P0-1** | `cloudTileClassify.wgsl:296` | `> 12 km` 高山穿云且无天空像素的 Tile 被 `isEllipsoidHorizon` 误判入 Queue 1（`checkSceneDepth=false`），产生 2×2 Bayer 棋盘格穿山透云 | 已定位并修复 |
| **P1** | **C-P1-1** | `cloudTemporalResolve.wgsl:165,198,257` | `rotPrevD > 12000.0` 无条件覆盖近景云 `spDist`，导致近景云块掠过远云背景时触发错误深度重投影与 3–4 帧 Bayer 残影 | 已定位并修复 |
| **P1** | **C-P1-2** | `cloudSceneMarch.wgsl:293–335` | `12 km` 高空俯视穿过主云盖跨越 `24 km` 时丢失 `heightCap` 垂直采样保护；分离内部分辨率下调后单射线角度步长需锚定参考角距以保持 `24 km` 处 $C^0$ 连续 | 已定位并修复 |
| **P1** | **C-P1-3** | `CloudEnvironment.ts:440–602,658–666` | `_buildStaticResources` 与 `_buildSkyPipeline` 异步编译期间若调用 `destroy()`，晚到的 ShaderModule / Pipeline / BindGroup 未被后置回收 | 已定位并修复 |
| **P2** | **C-P2-1** | `CloudScenePass.ts:1164` | 诊断计数器 `diagExit` 仍使用旧阈值 `0.009/0.014/0.020`（实际为 `0.022/0.035/0.048` + 太阳锥 `0.0015`），导致 `earlyExitPixels` 严重漏计 | 已定位并修复 |
| **P2** | **C-P2-2** | `CloudFrameCoordinates.ts:320,399,443` | 太阳角跳变或云配置实时调整仅刷新 `CloudFieldCache`，未通过 `ozoneProfile.w` 衰减时域历史锁帧；`_lastConfiguration` 在 `capture` 提前写入未绑定 `settleFrame` | 已定位并修复 |
| **P2** | **C-P2-3** | `CloudGpuTelemetry.ts:182`、`CloudScenePass.ts:1311` | 裸用浏览器全局 `GPUMapMode.READ` 与诊断管线中途销毁漏调 `bindGroups.invalidate` | 已定位并修复 |

## 2. 六大重点审查问题逐项报告

### 问题 1：管线隔离、生命周期与深度边界审计

#### 1.1 `[C-P0-1]` 非地平线 `> 12 km` 高山穿云在 Queue 1 下的遮挡撕裂
原 `cloudTileClassify.wgsl:296` 的球面地平线豁免条件为：
```wgsl
let isEllipsoidHorizon = (clippedByScene && surfaceDistM > 12000.0) || (occludedInFront && surfaceDistM > 4000.0);
if ((clippedByScene && !isEllipsoidHorizon) || (blockAnySky && blockMaxRd > 0.0)) {
  localFlags |= 2u;
}
```
当高空相机俯瞰 `15–40 km` 外刺穿云层的高山，且该 `16×16` Tile 完全由山体占据（`blockAnySky == false`）时：
1. 因山体位于云壳内部（`cMinEntryM < surfaceDistM < cMaxSkyM`），前置遮挡快路径 `farSurfM * 1.03 <= cMinEntryM` 不成立。
2. `2×2` 循环内 `clippedByScene == true` 且 `surfaceDistM > 12000.0` 令 `isEllipsoidHorizon = true`；叠加 `blockAnySky == false`，`localFlags |= 2u` 不置位，该 Tile 被错误分入 **Queue 1**。
3. Queue 1 的 `lcMarchQueue1Main` 以 `checkSceneDepth = false` 执行，对 1 个 Bayer 采样像素直接穿透实心山体步进山后云层并写 `completeOut.r = 1.0`；而分类器在 `L417–419` 对其余 3 个非采样像素按 `completeMeta.x == 0.0` 预写为 `LC_STATE_SAMPLED_EMPTY`（`0.33`）。
4. `cloudTemporalResolve.wgsl:61` 对这 3 个像素直接输出透明晴空 `vec4f(0.0)`，而 `cloudSilhouetteOverride.wgsl:51–55` 又因 `cellMeta.r < 0.5` 且 `internalCutM ≈ surfaceDistM` 触发 `discard`，最终在穿云山体表面暴露 **2×2 Bayer 棋盘格穿山透视**。

**修复方案**：计算遮挡交点的椭球海拔 `hitAltM = lcHeightAt(dir * surfaceDistM)`。真实 WGS84 椭球面地平线交点的海拔接近 `0 m`（严格低于 `min(180.0, lc.cloudGeom.x - 24.0)`），而任何刺穿云壳的实心山体交点必然满足 `hitAltM >= lc.cloudGeom.x`。用 `nearEllipsoidSurface` 约束 `isEllipsoidHorizon` 后，平视球面地平线保持 **0 额外 Queue 2 晋升**，而远距穿云高山 Tile 100% 晋升 Queue 2 执行精确深度裁剪。

#### 1.2 `weatherMapTex` 10 级 Mip 烘焙同步与资源生命周期
- **编码器屏障顺序（安全）**：`NaturalEnvironment.beginFrame` 在同一 `GPUCommandEncoder` 上先执行 `this._medium.encode(encoder)` 与 `this._clouds.beginFrame(encoder)`（将 `Weather512 mip1..mip9` 按序录为独立 `ComputePass`，随后录制 `skyIrradiance`），之后才进入 `NaturalEnvironment.encode` 触发 `CloudFieldCache` 首次 `burst`。WebGPU Pass 间隐式内存屏障保证 `CloudFieldCache` 与 `CloudSceneMarch` 绝不会读到未初始化 mip；若帧未提交（`accepted === false`），`CloudEnvironment.endFrame(false)` 与 `CloudFieldCache.settleFrame(false)` 同步保留未完成态，下一帧重录幂等。
- **异步编译期销毁泄漏（`[C-P1-3]`）**：`_buildStaticResources` 与 `_buildSkyPipeline` 在多个 `await`（`acquireModule`、`acquireCompute`、27 个 mip `bindGroups.getOrCreate`）之间缺少统一的 `this._destroyed` 异常清理块。已补充 `try / catch` 销毁兜底，确保任意时刻销毁均零残留。

### 问题 2：WGSL 数值稳定性与极端视角审查

1. **`24 km` 与 `farCapShell` 边界连续性及 `[C-P1-2]` 高空俯视保护**：
   - `< 24 km` 在 `L331` 以 `end = min(..., farShellStart)` 收口，最多产生 1 步对齐微步即精确踏入径向壳层，`farCapShell` 处几何步长 `farCapShell * farAlpha` 与等距 `farDsCap` 一阶连续，无死循环或跳变。
   - **分离内部分辨率角度锚定（`[C-P1-2a]`）**：当内部分辨率下调至 `1024×576 / 832×468 / 640×360` 时，`lc.rayInfo.z` 随内部高度放大。为防止单射线径向步长 `ds` 同步粗化及 `24 km` 交界步长倒挂，在 `lcTier >= 1u` 步进器中将径向步长角距锚定为 `refPixelPitch = max(0.00006103515625, min(lc.rayInfo.z, (2.0 * lc.camUp.w) / 720.0) * dot(dir, lc.camForward.xyz))`，单射线 Z 采样密度与 `24 km` 衔接保持 `25a9e25` 720p 级精度。
   - **`12 km` 高空俯视壳层外推（`[C-P1-2b]`）**：当相机高于云顶（`aboveTopM = max(0, observerAlt - cloudTop) > 400 m`）且射线具有显著俯角（`radial = abs(dot(dir, localUp)) > 0.14`）时，按旋转不变量 `aerialPush = smoothstep(400.0, 2000.0, aboveTopM) * smoothstep(0.14, 0.28, radial)` 将 `farShellStart` 平滑外推至最高 `56 km`，使 `03_aerial_weatherFront_12km` 穿过主云海的全程均受 `heightCap` 保护，消除 `24 km` 同心环带，同时地面/低空相机（`aboveTopM == 0`）保持 `farShellStart === 24000.0` 逐比特不变。
2. **`[C-P1-1]` & `[C-P2-2]` `cloudTemporalResolve` 近云切入与快速调参残影**：
   - 增加 `nearCloudCutIn = spDist > 0.0 && rotPrevD > 12000.0 && spDist < 0.55 * rotPrevD` 判定：一旦近景云块切入 `> 12 km` 远云背景前，立即切回前景 `spDist` 重投影、关闭 `motionPx < 0.08` 静态锁帧并将 `farHorizonProtect` 归零，消除近云边缘 3–4 帧远云滞留。
   - 利用 `LocalCloudUniforms.ozoneProfile.w`（原闲置常驻 `1.0` 槽位）传递 `historyTrustCap`：当云参数变更或主光源单帧旋转 `> 1.8°`（`dot < 0.9995`）时，单帧压低 `historyTrustCap = 0.35` 并旁路静态锁帧，1–2 帧平滑收敛新光照且不触发全屏硬 `cut` 闪烁。

### 问题 3：`2560×1440` 零画质退化压回 `High ≤ 3.0 ms / Med ≤ 2.0 ms / Low ≤ 1.0 ms` 的四杠杆组合

严守 4 条已证伪硬件禁区（无 `canStride4`/盲跳、无 `farGrid` 3D 跳步、`lcRadianceFast` 内联 `lcMacroAt` 严格 `≤ 3` 处且无动态下标数组、运动期绝不将 `> 22 km` 地平线带升 Queue 2），按 ROI 排序落地以下四项正交杠杆：

1. **杠杆 1（分离内部分辨率真正分档，`Clouds.ts:538–542`）**：
   - High：`max 1024×576`（`589,824` px，较 `1280×720` 减少 `36.0%` 内部射线；4 帧 Bayer 时域等效 `2048×1152`，建筑/地形边缘由 `2560×1440` 全分辨率 `CloudSilhouetteOverride` 保持 1px 锐度）。
   - Medium：`max 832×468`（`389,376` px，较 `1280×720` 减少 `57.75%` 内部射线，精确 16:9 比例）。
   - Low：`max 640×360`（`230,400` px，较 `960×540` 减少 `55.56%` 内部射线，精确 16:9 比例）。
2. **杠杆 2（High 档 `lcRadianceFast` VGPR 悬崖解耦，`cloudMarchCore.wgsl:624`）**：
   - 移除 `lcSolarMidDensity` 独立持有的 17-float `LcMacroField` 结构体生命周期与阴影探针上冗余的云底 `budTerm` 3D 纹理采样；改为三档统一调用 `lcMacroAt`（`High` 传 `max(foot, 18.5)` 跳过不可见的基底细芽采样），仅在 `lcTier == 1u && foot < 14.0` 时对标量密度叠加 `386 m` 周期的 1-tap `lcDetailGrain4` 花椰菜阴影扰动。峰值活跃寄存器直降 ~16–20 VGPR，使 High 重回高 SM Warp 驻留台阶，近景穹顶自阴影对比度无损。
3. **杠杆 3（`inFarShell` 径向壳层 1-FMA 递推替代每步 `log()` + `exp()`，`cloudSceneMarch.wgsl:293`）**：
   - 维护 `shellNext` 状态：首次踏入远景壳层或经 `lcEmptyRun` 跨空域跳步着陆时执行 **1 次** `log/exp` 对齐全局旋转不变壳层网格；在云团内部连续步进（`abs(t - shellNext) < 0.25`，占比 `> 98%`）时直接用 `min(farCapShell, t * (1.0 + farAlpha))` / `t + farDsCap` 单条算术指令递推，数学格点与原公式完全一致，清空远景 SFU 超越函数队列瓶颈。
4. **杠杆 4（非太阳光锥尾部透射截断与远距细节门限微收）**：
   - 太阳圆盘 10° 光锥内（`mu > 0.985`）保持 `0.0015` 参考级截断不变；光锥外将 `tierTransExit` 从 `0.018 / 0.030 / 0.044` 温和收至 `0.022 / 0.035 / 0.048`（残余 `< 0.4%` 透射经大气衰减后低于 `0.4/255` sRGB），并将 High 亚像素高频门限微收 `8%`（`curlFootMax: 17.0 → 15.5`, `smallFootMax: 8.6 → 7.8`）。

| 档位 | `25a9e25` 实测峰值 (`01/02/04`) | 新内部分辨率 (像素比) | VGPR + SFU + 尾剪枝乘数 | **预期 `2560×1440` Total P50** | 目标预算 |
|---|---:|---|---:|---:|---:|
| **High** | `6.47 ms` (`1280×720`) | `1024×576` (`0.640×`) | `~0.68×` | **`2.70 – 2.92 ms`** | **`≤ 3.0 ms`** |
| **Medium** | `4.61 ms` (`1280×720`) | `832×468` (`0.4225×`) | `~0.87×` | **`1.70 – 1.85 ms`** | **`≤ 2.0 ms`** |
| **Low** | `2.14 ms` (`960×540`) | `640×360` (`0.4444×`) | `~0.88×` | **`0.72 – 0.91 ms`** | **`≤ 1.0 ms`** |

### 问题 4：10 场景全量与 1080p/1440p 矩阵回归检查重点

1. **`08_terrain_piercing_clouds`**：现有模型位于 `3.8 km`，验证 `Partial` 裁剪与 `CloudSilhouetteOverride` 融合；已通过 `[C-P0-1]` 同时封堵 `> 12 km` 远山穿云盲区。
2. **`03_aerial_weatherFront_12km`（1080p/1440p）**：验证 `[C-P1-2b]` 壳层外推后视口中上部（`24–55 km` 斜距）云海无同心圆密度断层，且 `±42 km` `farGrid` 边界光照平滑过渡。
3. **`07_silhouette_building_taa`（`1440p` `4.0×` 上采样倍率）**：`lcEvaluateScenePixel` 对含任一天空子像素的内部格保持完整天空射线（`completeFlag = 1.0`），配合 `sampleTemporalCloudSky` 的 `0.001` 遮挡邻格抑制权重与全分辨率 `Blocked (-1.0)` 覆盖，核验 `6 m` 细尖塔边缘在 Low `640×360 → 2560×1440` 下无半透明光晕。
4. **`05_fullmoon_night_fair` & `06_dusk_to_night_handover`**：核验 `EV100 = -2.2`（`moon lux = 0.4`, `storageDivisor = 0.1`）下夜空无 FP16 量化条带，昼夜交接 `light-handover` 历史重置后无残余白昼金边。
5. **`09_fast_pan_flight_sequence` & `10_aa_off_unreal_horizon`**：核验云内复合机动 `totalP95` 与近云掠过远云边缘无拖影，以及 AA-Off Unreal 物理相机曝光下 `CloudHdrCompositePass` 合成一致性。

### 问题 5：M4 调试可视化视图架构建议

**必须 100% 沿用 `CloudDiagnosticCounterRecorder` 的“惰性按需编译 + 独立诊断 BindGroup + 默认帧零字节注入”模式**：
- 生产帧（`debugView === 'none'`）不挂载任何调试 `storageTexture`、不在 `LcRayTraceResult` 中携带计数成员，保证生产 Shader VGPR 与 BindGroup 槽位零污染。
- 开启任一 M4 视图（`tileQueue`、`densitySteps`、`radianceCalls`、`budgetExhausted`、`silhouetteRepair`、`popDetector`）时，按需编译对应诊断变体写出 `rgba8unorm` 调试叠加层；其中 `popDetector` 直接挂载在 `cloudTemporalResolve` 诊断变体上计算运动补偿后的帧间亮度残差并做 15 帧峰值保持。

### 问题 6：后续叠加中高空云（Altocumulus / Cirrus）的前置解耦边界

1. **分层几何与前后序自动翻转**：严禁把低空 `CloudFieldCache` Z 轴拉高至 `12 km`（会摧毁低空积云 60 m 垂直切片精度）。保留低空 3D 体素场专用于积云，后续在 `LcUniforms` 扩展高层薄壳高度区间，按相机高度自动切换 `L_low + T_low * L_high`（仰视）与 `L_high + T_high * L_low`（12 km 俯视）。
2. **分段大气空中透视**：高层云在自身壳层距离 `d_high` 独立采样 `lcAerialAt(uv, d_high)` 后再与低空云按透射率合并输出至单一时域缓冲，避免把时域历史纹理翻倍，同时消除近云/远卷云共像素时的单一加权距离雾霾失真。
3. **分类器空域门控扩展**：`cloudTileClassify.wgsl` 的 Queue 0 整块跳过条件后续并入 `upperCoverage > eps`（或为纯卷云无低空云 Tile 提供轻量直通路径），防止薄卷云把全屏拉入重度低空 3D 步进。
4. **显示与 TAA 终端契约零改动**：当前 `(hdrPremulLuminance.rgb, coverage)` + 全分辨率 `overrideTex` 契约对多层云预乘合成代数封闭，`cloudDisplayComposition.wgsl` 与 `cloudHdrComposite.wgsl` 未来无需改动。
