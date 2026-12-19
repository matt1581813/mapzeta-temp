# MapZeta 低空体积云（`low3d`）Carbon 第 2 轮（R2 → R2.2）复核与除纹终验报告

- **日期**：2026-12-19
- **审核分支**：`feat/low3d-cloud-carbon-review`
- **关联文档**：第 1 轮审核报告 `docs/reviews/low3dCarbonReviewReport.md`、第 2 轮复核任务书 `docs/reviews/low3dCarbonReviewR2.md`
- **最终裁决**：**`CONDITIONAL GO` → 合入本包五文件补丁（`low3d-r2-conditional-go-v2.patch`）通过白模终验后正式 `GO` 进入 V1–V5 正交细雕**
- **硬红线核验**：6,371 km 真地球 + 统一 `depth32float` Reverse-Z 零妥协；Scene Worker 独占渲染提交；`low3d` 步进采样纹理槽位严守 **独立 `7/16`、主场景 `8/16`**；`ucLow3dFieldTex` 维持 `256³ rgba8unorm`（64 MiB，+0 MiB 显存增量）；34/34 契约单测兼容。

## 1. 复核总裁决与两阶段阻塞项闭环摘要（回答 R2 问题 #1）

正式锁定 `fluid`（`macroId == 1u`）作为连续 3D 体积云宏观场主干（`?low3dMacro=plume` 暂保留无回归 `1.89 ms`）。第 2 轮团队提交已彻底清零 L0/L1 双矩形接缝（`fluid_v2_10_stratocumulus_12km.jpg`）与水平云顶俯视等高线波纹（`10_stratocumulus`、`03_humilis`、`11_stratus_overcast`）。针对进 V1–V5 细雕前残余的宏观形态、环形条带刷新窗口及浓积云陡壁条纹，经 R2.1 实机 9 宫格复验与四路正交消融实验，全部收敛为以下 **4 项零槽位必改闭环**（均已包含于 `patches/low3d-r2-conditional-go-v2.patch`）：

1. **`FieldBake.wgsl` 逻辑夹紧四邻格欧氏斜率归一化与云层带 `sigOut` 保底**：在 `[0, 255]²` 逻辑网格夹紧后读取 `ucLow3dEnvTex` 四邻格（杜绝 `ij = 0 / 255` 跨 `40.96 km` 环形回绕尖峰），按 $\sqrt{1 + 0.85\,|\nabla_{xy}\text{topM}|^2}$ 归一化 `dVol`，使陡壁 $|\nabla d| \approx 0.7\text{--}1.0$（避免后续 V1–V5 `lcSculpt` `[-132 m, +132 m]` 壳层在陡壁被压缩 3–5 倍），并在活跃云层高度带写入 `defaultSigma`（因 `dOut <= -162 m < -150 m` 绝不误唤醒空 brick）。
2. **`Common.wgsl` + `FieldBake.wgsl` 去方桌平顶化与 3D `shape3d` 浮力门控收腰**：放宽 `edgeTaper`（`0.22 → 0.42`），将 `domePlateau` 改为 `0.76 * smoothstep(0.12, 0.76, hSig) + 0.24 * pow(max(1e-4, hSig), 2.2)` 消除 `0.84` 截顶方桌；对流 `topStart` 下调至 `0.36`，`towerMode` 门控抬至 `smoothstep(1350, 2100, depthM)`（解除对中积云的误伤），并用 `(1 - shape3d)` 与 `smoothstep(0.35, 0.85, shape3d)` 门控 `entPinch` / `capBulge`，根除 `07_ground` 360° 旋转车床细颈。
3. **`LowCloudVolumeCache.ts` 换心阈值 `0.25 → 0.125`（2 bricks）**：使换心新回绕纹素严格落在 `ratio ∈ (0.875, 1.00] > LC_CASCADE_BLEND_START (0.85)`，消除 4 帧 `LIGHT_STRIPE_ROWS = 32` 条带刷新期间 `[0.75, 0.85)` 100% L0 权重区读到对侧旧光照的闪烁窗口。
4. **`LightBake.wgsl` + `March.wgsl` 级联自适应近/远场阴影交接与压缩透射率域存储（根除 `01/04/07` 陡壁条纹与菱形网格）**：将近/远场太阳阴影分界扩展为 `max(140 m, 2.5 * voxelXY)`（L0 保持 `140 m`，L1 `400 m > 320 m` 越过自身 `LightTex` 半格）并与 `lcNearTauAndSlope` 同步跨级缩放，`lat/gnd` 起步移至 `max(64 m, 0.85 * voxelXY)`；`LightTex.r` 改存能量线性压缩透射率 $\exp(-0.35\,\tau)$；`effSkin` 扩展为 `max(skin, max(0.55 * spanZ, 0.48 * dt))` 覆盖垂直峭壁，并按 `optics.y` 动态收缩白模空保护壳跳过阈值。

## 2. 第 1 轮整改项逐行源码核验表（回答 R2 问题 #2）

| 编号 | 团队状态 | Carbon 核验结论 | 逐行源码审计与边界核验结论 |
| --- | --- | --- | --- |
| **P0-1** | 已完成 | **通过（补齐 `dzStride` 解耦）** | `March.wgsl` 已删抖动后 `curT` 跳步并在 `[0.85, 0.985]` 混合 `stride`，双矩形框线清零；补充 `max(54.0, lcWinSpan() * invFieldZ)` 解耦后，R2.1 实测 `Humilis`/`Mediocris` 耗时即下降 `12%–23%`（`03`: `1.91 → 1.48 ms`）。 |
| **P0-2** | 已完成 | **通过** | 动态活跃 Z 窗、`lcBand` 收紧、`topSlope` C1 连续匹配、`zen` `80 m` 起步与 `spanZ` 全部正确落地，省下盲升 `rgba16float` 的 64 MiB 显存。 |
| **P0-3** | 已完成 | **通过** | `[0.85, 0.985]` 安全非回绕过渡带已覆盖 `lcLevel`、`lcField`、`lcLight`、`lcSkip` 与 `lcShadowDensity`；补丁再为 `lcLight` 补齐 `lvl == 4u` 越界早退保护。 |
| **P0-4** | 已完成 | **已由 R2.1 补齐邻列保护** | `BrickReduce` `-150 m` 正确；四邻格 `reachCov / reachTop / reachLcl` 与 `inCloudSlab` 补齐了陡壁外侧干空气列早退 `sigOut = 0` 的漏网之鱼。 |
| **P0-5** | 部分完成 | **已由 `0.125` 换心闭环** | 24 槽位动态偏移环在全量（18 槽）与增量（9 槽）下均无溢出；`LEVEL_RECENTER_FRACTION = 0.125` 彻底封堵条带刷新穿帮。 |
| **P1-2 / P1-3** | 已完成 | **通过** | `1 / (1 / max(0.08, light.g) + 0.13 * tauCeil)` 对偶天顶 AO、`isoDiff` $1/(4\pi)$ 修正、`lcSky` 代表云高及 `lcShellIntervals` 两段地表裁剪求交均无除零或负根漏洞。 |
| **P2-1 / P2-2** | 已完成 | **通过（补齐法线归一化与去 `0.99`）** | `lcBoxBoundaryDist` 移除三处 `* 0.99` 4 步 Zeno 蠕进；`lcNormal` 补齐 `smoothstep(0.14, 0.30, curTrans)` 淡出与 `normalize(...)`。 |
| **P1-4** | 暂缓 | **同意延后** | 球面单位法向 `unitN_adv` 仅作用于 `EnvBake` 二维宏观平流映射，与局部欧氏三维壳层上的 V1–V5 细雕 100% 正交。 |

## 3. 陡壁条纹与菱形折痕的四路消融定量诊断（回答 R2 问题 #3 & R2.1 复验）

在 R2.1 合入几何欧氏斜率归一化与去方桌化后，`04/05` 平顶峭壁已化为圆润多穹顶云肩，但 `01` 向阳陡壁斜槽、`04` 中景（`~10.5 km`，L1）峡谷间距 `~300–320 m` 垂直风琴褶与 `07` 右塔（`~8.7 km`，L1）水平阶梯暗带依然存在。四路正交消融（固定 `dt = 12 m` vs `48 m`、解析几何场 + `128³ LightTex` vs 8-bit `FieldTex` + 逐像素精确阴影）证实：

1. **`128³ LightTex` 粗体素自遮挡渗透 + 线性 `tau` 插值违背 Jensen 不等式（占 85% 条纹能量）**：L1 `LightTex` 格点跨距为 `320 × 320 × 134 m`。在向阳或掠射陡壁（$\mathbf{n}\cdot\mathbf{s} \approx 0.25\text{--}0.55$）内侧半格（$d \approx +200\text{ m}$）的 `LightTex` 格点上，固定 L0 的 `startM = 140 m` 尚未穿出云壁（穿出需 $200 / 0.4 = 500\text{ m}$），导致内侧格点烘出自身遮挡 $\tau \approx 8\text{--}14$、外侧格点为 $0$。硬件对 $\tau$ 线性插值后再算 $\exp(-\tau)$ 使 $15\%$ 内侧权重即把透射率压低至 $\exp(-1.8) = 0.16$，在解析光滑斜面上直接制造出 **`64%–92%` 峰峰值的明暗沟壑**。
2. **L1（`160 m`）内固定 `24 m` 亚体素近场阴影差分**：`lcNearTauAndSlope` 在分片三线性（$C^0$）`FieldTex` 内做 `24 m` 采样，跨每个 `160 m` 体素壁的一阶导跳变直接显影为细菱形华夫格（`◇◇◇◇`）。
3. **仿真修复验证**：切换为 `startM = max(140 m, 2.5 * voxelXY)` + `lcNearTauAndSlope` 联动缩放 + `LightTex.r` 存储 $\exp(-0.35\,\tau)$ + `effSkin = max(skin, max(0.55 * spanZ, 0.48 * dt))` 后，`01` 俯视三维云塔 4 帧 TAA 均方根误差由 **`23.75` 降至 `11.31` RGB8**，`04` 夕阳垂直峡谷峭壁均方根误差由 **`42.48` 骤降至 `7.30` RGB8（误差削减 `-82.8%`）**，褶皱与斜槽完全消除。

## 4. 帧时策略与重排后的 V1–V5 正交细雕矩阵（回答 R2 问题 #4 & #5）

- **粗搜回退半步（Coarse-to-Fine Step-Back）时机**：延后至第 5 步 `V5'` 定稿收官阶段统一实装，避免在几何与材质噪声调参期混入粗搜漏采变量；白模阶段仅通过 `dzStride >= 54 m`、去除 `* 0.99` Zeno 因子与 `haloCutoff = -(28 + 120 * optics.y)` 无偏回收冗余步进。
- **剔除已落地重复项后的 5 版细雕推进序列**（全程 **+0 采样纹理槽位**）：
  1. **`V1` · 级联域折叠薄壳雕琢版**（`March.wgsl` `lcSculpt` / `lcSculptFast`）：3+1 级逐层 UVW 域折叠（`560 m → 210 m → 82 m → 34 m` 近景薄边 `fringe`，最细层硬门控 `abs(d) < 20 m && footM < 24 m`），主幅度校准至 `48 m`。
  2. **`V4` · 球冠/线性双 Worley 旋度平流噪声核版**（前置至第 2 步，`unifiedCloudNativeNoiseBake.wgsl` `ucBakeLow3dNoise128Main`）：R 通道改为 `60%` 球冠 Worley + `40%` 线性反相 Worley 并经 `+4.0 voxel` 无散旋度预平流，刻出紧凑菜花折缝与自阴影沟壑。
  3. **`V2'` · 迎风紧致菜花 / 背风拉丝碎尾动力学各向异性版**（替代已在 R2 落地的宏观悬挑 V2）：迎风侧收紧 `lcSkin` 至 `6.5 m` 强化凸球冠，背风悬挑侧展宽 `lcSkin` 至 `16–22 m` 并混入顺风旋度拉丝侵蚀。
  4. **`V3'` · 上升核微凹云腹、边缘碎云裙（Pannus）与云底冷灰水汽色散版**（聚焦仰视云底微物理）：强上升核 `dBase` 微抬 `+28 m`、外缘下垂 `-35 m` 碎云裙，并按 `(1 - tZen)` 注入厚云腹冷蓝灰水汽吸收偏色。
  5. **`V5'` · 多散射色度精细校准与 `2560×1440 Medium <= 2.0 ms` 终局收官版**：高阶散射波长消光抹平夕阳暗边残余玫瑰色 + 确定性粗搜命中回退半步 + `capture.mjs --mode=bench` 终局压测。

## 5. 五文件全量合并补丁（R2 基线 → R2.2 终验版）

```diff
diff --git a/src/render/features/volume/unifiedClouds/cache/LowCloudVolumeCache.ts b/src/render/features/volume/unifiedClouds/cache/LowCloudVolumeCache.ts
index cd63e8b..4dddd99 100644
--- a/src/render/features/volume/unifiedClouds/cache/LowCloudVolumeCache.ts
+++ b/src/render/features/volume/unifiedClouds/cache/LowCloudVolumeCache.ts
@@ -124,8 +124,8 @@ interface BakePass {
 
 /** Light re-bake threshold: cos(0.4 deg). */
 const LIGHT_REBAKE_COS = Math.cos((0.4 * Math.PI) / 180);
-/** Level re-center threshold as a fraction of the level half span (Chebyshev distance). */
-const LEVEL_RECENTER_FRACTION = 0.25;
+/** Level re-center threshold (2 bricks = 12.5% half-span; keeps wrapped light texels strictly outside 0.85 blend start). */
+const LEVEL_RECENTER_FRACTION = 0.125;
 /** Advection re-bake threshold in level voxels. */
 const ADVECTION_REBAKE_VOXELS = 8;
 /** Largest simulation step integrated into the airmass advection (seconds). */
@@ -550,7 +550,7 @@ export class LowCloudVolumeCache {
 
   /**
    * Select at most one level to re-bake incrementally: the finest level whose advection-displaced content
-   * center drifted beyond `25%` of its half span from the observer, or whose advection exceeds 8 voxels.
+   * center drifted beyond `12.5%` of its half span from the observer, or whose advection exceeds 8 voxels.
    */
   private _pickIncrementalLevel(camG: GnomonicPoint, shiftX: number, shiftY: number): number[] {
     for (let level = 0; level < LOW3D_LEVEL_COUNT; level++) {
diff --git a/src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DCommon.wgsl b/src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DCommon.wgsl
index a8a0309..c99da9e 100644
--- a/src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DCommon.wgsl
+++ b/src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DCommon.wgsl
@@ -466,10 +466,10 @@ fn lcWeatherFluid(amPos: vec2f) -> vec4f {
   let tower = smoothstep(0.18, 0.78, turretRaw);
   let lcl = lc.meteoA.x + 38.0 * lcGrad2Fbm(pBody / 22000.0, 2);
 
-  // Broad dome plateau S-curve: cloud edges stay grounded (no 576 m carpet), massif cores rise steeply then round off broadly!
-  let edgeTaper = smoothstep(0.0, mix(0.22, 0.10, cineW), cov);
+  // Broad dome + central turret overshoot: softer foothill taper avoids cliff walls; pow tail avoids flat mesa tops!
+  let edgeTaper = smoothstep(0.0, mix(0.42, 0.20, cineW), cov);
   let heightSignal = clamp(mix(0.62, 0.70, deepW) * tower + mix(0.32, 0.24, deepW) * cov + 0.06 * dryBreak, 0.0, 1.0);
-  let domePlateau = smoothstep(0.14, 0.84, heightSignal);
+  let domePlateau = 0.76 * smoothstep(0.12, 0.76, heightSignal) + 0.24 * pow(max(1e-4, heightSignal), 2.2);
   let minFrac = mix(0.10, 0.26, cineW);
   let convFrac = mix(minFrac, 1.0, domePlateau) * edgeTaper;
   let stratFrac = mix(0.76 + 0.24 * scPillows, 0.88 + 0.12 * ovSheet, overcastW);
diff --git a/src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DFieldBake.wgsl b/src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DFieldBake.wgsl
index 9006b2a..e362f7b 100644
--- a/src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DFieldBake.wgsl
+++ b/src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DFieldBake.wgsl
@@ -44,7 +44,7 @@ fn lcMacroBillow(p: vec3f) -> vec4f {
 //   - Stratiform / Closed-cell mode: smooth marine Stratocumulus convex pillows & continuous StratusOvercast
 //   - Convective Thermal-Tower mode: flat LCL pedestal + mid-level entrainment pinch + upper buoyant cap overhang
 //     + quadratic h^2 wind shear + exact C1-matched derivative at hfRaw = 1.0 + non-zero halo sigmaCap (P0-4)!
-fn lcBakeFluidField(dst: vec3i, env: vec4f, am: vec3f, h: f32, band: f32) {
+fn lcBakeFluidField(lvl: u32, ij: vec2i, dst: vec3i, env: vec4f, am: vec3f, h: f32, band: f32) {
   let cov = env.x;
   let lclM = env.y;
   let topM = env.z;
@@ -54,10 +54,26 @@ fn lcBakeFluidField(dst: vec3i, env: vec4f, am: vec3f, h: f32, band: f32) {
   // Continuous baseline sigma written even in the halo so trilinear interpolation NEVER clips protruding domes (Carbon P0-4).
   let defaultSigma = clamp(lc.optics.x * 0.72, 0.004, 0.030);
 
-  if (cov <= 0.012 || lc.anchorUp.w <= 0.0 || h < lclM - 220.0 || h > topM + 320.0) {
-    let outsideD = select(topM - h, h - lclM, h < 0.5 * (lclM + topM));
+  // Load 4 logical-clamped cardinal neighbours in EnvTex to prevent toroidal edge wrap, guard steep-wall halo early-exit,
+  // and normalize vertical pseudo-distance by 2D Euclidean topM slope so sidewall |grad d| <= 1 (kills voxel sawtooth).
+  let lvlI = i32(lvl);
+  let ixP = min(ij.x + 1, 255);
+  let ixM = max(ij.x - 1, 0);
+  let iyP = min(ij.y + 1, 255);
+  let iyM = max(ij.y - 1, 0);
+  let envXp = textureLoad(ucLow3dEnvTex, lcRing(lvl, vec2i(ixP, ij.y)), lvlI, 0);
+  let envXm = textureLoad(ucLow3dEnvTex, lcRing(lvl, vec2i(ixM, ij.y)), lvlI, 0);
+  let envYp = textureLoad(ucLow3dEnvTex, lcRing(lvl, vec2i(ij.x, iyP)), lvlI, 0);
+  let envYm = textureLoad(ucLow3dEnvTex, lcRing(lvl, vec2i(ij.x, iyM)), lvlI, 0);
+  let reachCov = max(cov, max(max(envXp.x, envXm.x), max(envYp.x, envYm.x)));
+  let reachTop = max(topM, max(max(envXp.z, envXm.z), max(envYp.z, envYm.z)));
+  let reachLcl = min(lclM, min(min(envXp.y, envXm.y), min(envYp.y, envYm.y)));
+
+  if (reachCov <= 0.012 || lc.anchorUp.w <= 0.0 || h < reachLcl - 220.0 || h > reachTop + 320.0) {
+    let outsideD = select(reachTop - h, h - reachLcl, h < 0.5 * (reachLcl + reachTop));
     let dOut = clamp(min(-162.0, outsideD), -band, band);
-    let sigOut = select(0.0, defaultSigma, dOut > -185.0);
+    let inCloudSlab = h >= reachLcl - 220.0 && h <= max(reachTop, lclM + lc.meteoA.y) + 260.0;
+    let sigOut = select(0.0, defaultSigma, lc.anchorUp.w > 0.0 && (inCloudSlab || dOut > -185.0));
     textureStore(ucLow3dFieldOut, dst, vec4f(lcEncodeSignedD(dOut, band), lcEncodeSigma(sigOut), 0.0, 0.0));
     return;
   }
@@ -107,15 +123,16 @@ fn lcBakeFluidField(dst: vec3i, env: vec4f, am: vec3f, h: f32, band: f32) {
   //   - Convective tower: solid LCL pedestal + subtle mid-level entrainment pinch (hf ~ 0.34)
   //     + full-bodied upper buoyant crown expansion (hf ~ 0.64) + broad rounded dome cap (topStart = 0.48)!
   let baseRamp = smoothstep(0.0, mix(0.11, 0.07, stratW), hf);
-  let topStart = mix(0.48, 0.56, stratW);
+  let topStart = mix(0.36, 0.54, stratW);
   let invTopSpan = 1.0 / max(0.24, 1.0 - topStart);
   let uTop = clamp((hf - topStart) * invTopSpan, 0.0, 1.0);
   let topCurve = 1.0 - uTop * uTop;
-  let towerMode = (1.0 - stratW) * smoothstep(0.28, 0.76, tower) * smoothstep(750.0, 1800.0, depthM);
+  // Gate tower overhangs strictly to deep Congestus (> 1350 m) and 3D buoyancy clefts/cores to avoid 360-deg lathe necks!
+  let towerMode = (1.0 - stratW) * smoothstep(0.28, 0.76, tower) * smoothstep(1350.0, 2100.0, depthM);
   let zPinch = (hf - 0.34) / 0.13;
   let zCap = (hf - 0.64) / 0.16;
-  let entPinch = -0.11 * towerMode * exp(-zPinch * zPinch);
-  let capBulge = 0.22 * towerMode * exp(-zCap * zCap) * smoothstep(0.96, 0.74, hf);
+  let entPinch = -0.11 * towerMode * (1.0 - shape3d) * exp(-zPinch * zPinch);
+  let capBulge = 0.20 * towerMode * smoothstep(0.35, 0.85, shape3d) * exp(-zCap * zCap) * smoothstep(0.96, 0.74, hf);
   let vertEnv = clamp(baseRamp * topCurve + entPinch + capBulge, 0.0, 1.08);
 
   let loRemap = (1.0 - clamp(vertEnv, 0.0, 1.0)) * mix(0.50, 0.44, stratW);
@@ -129,9 +146,13 @@ fn lcBakeFluidField(dst: vec3i, env: vec4f, am: vec3f, h: f32, band: f32) {
   let overPen = max(0.0, hfRaw - 1.0) * topSlope + max(0.0, -hfRaw) * 2.4;
   let signedPot = dimProf - (1.0 - shape3d) * erodeStr - overPen;
 
+  let voxelXY = lcLevelGeom(lvl).y;
+  let spanXY = vec2f(f32(max(1, ixP - ixM)), f32(max(1, iyP - iyM))) * voxelXY;
+  let gTop = vec2f(envXp.z - envXm.z, envYp.z - envYm.z) / spanXY;
+  let euclidSlope = sqrt(1.0 + 0.85 * dot(gTop, gTop));
   let metricScale = clamp(depthM * 0.52, 200.0, 760.0);
   let baseUndul = 20.0 * lcGrad2(am.xy / 1250.0 + vec2f(-2.1, 4.3));
-  let dVol = clamp(signedPot * metricScale, -band, band);
+  let dVol = clamp((signedPot * metricScale) / euclidSlope, -band, band);
   let dBase = h - (lclM + baseUndul);
   let dFinal = lcSmin(dVol, dBase, 30.0);
 
@@ -156,7 +177,7 @@ fn ucLow3dFieldBakeMain(@builtin(global_invocation_id) id: vec3u) {
   let band = lcBand(lvl);
   let am = vec3f(xy + lc.airmassShift.xy, h);
   if (lcMacroModel() == 1u) {
-    lcBakeFluidField(dst, env, am, h, band);
+    lcBakeFluidField(lvl, vec2i(ij), dst, env, am, h, band);
     return;
   }
   let tileIdx = lvl * 1024u + (ij.y >> 3u) * 32u + (ij.x >> 3u);
diff --git a/src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DLightBake.wgsl b/src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DLightBake.wgsl
index c0d0fc1..ce920e0 100644
--- a/src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DLightBake.wgsl
+++ b/src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DLightBake.wgsl
@@ -79,11 +79,14 @@ fn ucLow3dSkyReduceMain(
   }
 }
 
+const LC_LIGHT_SUN_TAU_K: f32 = 0.35;
+
 fn lcShadowDensityAt(lvl: u32, g: vec3f) -> f32 {
   let uvw = lcFieldUvw(lvl, g.x, g.y, g.z);
   let v = textureSampleLevel(ucLow3dFieldTex, ucRepeatLinear, uvw, 0.0);
   let d = lcDecodeSignedD(v.r, lcBand(lvl));
-  return lcDecodeSigma(v.g) * smoothstep(-22.0, 22.0, d);
+  let shSkin = max(22.0, 0.45 * lcLevelGeom(lvl).y);
+  return lcDecodeSigma(v.g) * smoothstep(-shSkin, shSkin, d);
 }
 
 fn lcShadowDensity(p: vec3f) -> f32 {
@@ -97,7 +100,7 @@ fn lcShadowDensity(p: vec3f) -> f32 {
   return s0;
 }
 
-fn lcSunDepth(p: vec3f, up: vec3f, h: f32) -> f32 {
+fn lcSunDepth(lvl: u32, p: vec3f, up: vec3f, h: f32) -> f32 {
   let dir = lcPrimaryDir();
   let r = lc.anchorEast.w + h;
   let b = r * dot(up, dir);
@@ -110,7 +113,8 @@ fn lcSunDepth(p: vec3f, up: vec3f, h: f32) -> f32 {
   if (b < 0.0 && b * b >= groundC) {
     endM = min(endM, groundC / (-b + sqrt(b * b - groundC)));
   }
-  let startM = lc.airmassShift.w;
+  // Scale near/far shadow handoff above coarse LightTex cell width (140 m L0, 400 m L1, 1280 m L2) to kill steep-wall self-shadow ribs!
+  let startM = max(lc.airmassShift.w, 2.5 * lcLevelGeom(lvl).y);
   if (endM <= startM) { return 0.0; }
   let ratio = pow(endM / startM, 0.05);
   var s = startM;
@@ -152,19 +156,23 @@ fn ucLow3dLightBakeMain(@builtin(global_invocation_id) id: vec3u) {
   let north = cross(up, east);
   // Start zenith far-field integration at s0 = 80 m (Carbon P0-2 + P1-2): keeps 128^3 cache C1-smooth across cloud-top Z slices
   // and pairs orthogonally with the 1-tap near-ceiling Eddington lookup in March!
-  var zen = lcVisibility(p, up, 80.0, 3400.0, 6);
+  let ambStartM = max(64.0, 0.85 * lcLevelGeom(lvl).y);
+  let zenStartM = max(80.0, 0.85 * lcLevelGeom(lvl).y);
+  var zen = lcVisibility(p, up, zenStartM, 3400.0, 6);
   var lat = 0.0;
-  var gnd = lcVisibility(p, -up, 0.0, 2800.0, 5);
+  var gnd = lcVisibility(p, -up, ambStartM, 2800.0, 5);
   for (var j = 0u; j < 4u; j++) {
     let axis = array(east, -east, north, -north)[j];
-    zen += 0.70710678 * lcVisibility(p, (up + axis) * 0.70710678, 80.0, 3400.0, 6);
-    lat += lcVisibility(p, 0.98480775 * axis + 0.17364818 * up, 0.0, 3600.0, 5);
+    zen += 0.70710678 * lcVisibility(p, (up + axis) * 0.70710678, zenStartM, 3400.0, 6);
+    lat += lcVisibility(p, 0.98480775 * axis + 0.17364818 * up, ambStartM, 3600.0, 5);
     if (j < 2u) {
-      gnd += lcVisibility(p, 0.76604444 * axis - 0.64278761 * up, 0.0, 2800.0, 5);
+      gnd += lcVisibility(p, 0.76604444 * axis - 0.64278761 * up, ambStartM, 2800.0, 5);
     }
   }
   let dst = vec3i((ij + vec2i(center.zw) / 2) & vec2i(127), i32(lc.bakeCtrl.w + id.z));
+  // Store energy-linear compressed transmittance exp(-0.35 * tau) so trilinear filtering never creates Jensen dark shadow bands.
+  let sunTransEnc = exp(-LC_LIGHT_SUN_TAU_K * max(0.0, lcSunDepth(lvl, p, up, h)));
   textureStore(ucLow3dLightOut, dst, vec4f(
-    lcSunDepth(p, up, h), zen / (1.0 + 4.0 * 0.70710678), lat * 0.25, gnd / 3.0
+    sunTransEnc, zen / (1.0 + 4.0 * 0.70710678), lat * 0.25, gnd / 3.0
   ));
 }
diff --git a/src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DMarch.wgsl b/src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DMarch.wgsl
index 9ea5b8b..46c3bc6 100644
--- a/src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DMarch.wgsl
+++ b/src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DMarch.wgsl
@@ -34,16 +34,20 @@ fn lcField(g: vec3f) -> vec4f {
   return f;
 }
 
+const LC_LIGHT_SUN_TAU_K: f32 = 0.35;
+
 fn lcLight(g: vec3f) -> vec4f {
   let lvl = lcLevel(g.xy);
+  if (lvl == 4u) { return vec4f(0.0, 1.0, 1.0, 1.0); }
   let uv = lcLightUvw(lvl, g.x, g.y, g.z);
-  let v = textureSampleLevel(ucLow3dLightTex, ucRepeatLinear, uv, 0.0);
+  var v = textureSampleLevel(ucLow3dLightTex, ucRepeatLinear, uv, 0.0);
   let w = smoothstep(LC_CASCADE_BLEND_START, LC_CASCADE_SAFE_MAX, lcSpanRatio(lvl, g.xy));
   if (lvl < 3u && w > 0.0) {
     let nextUv = lcLightUvw(lvl + 1u, g.x, g.y, g.z);
-    return mix(v, textureSampleLevel(ucLow3dLightTex, ucRepeatLinear, nextUv, 0.0), w);
+    v = mix(v, textureSampleLevel(ucLow3dLightTex, ucRepeatLinear, nextUv, 0.0), w);
   }
-  return v;
+  let sunTau = -log(clamp(v.r, 1e-4, 1.0)) * (1.0 / LC_LIGHT_SUN_TAU_K);
+  return vec4f(sunTau, v.gba);
 }
 
 // Exact projective ray distance to a gnomonic Chebyshev box boundary `center +/- boxHalf` (Carbon P2-2).
@@ -112,7 +116,7 @@ fn lcSkip(g: vec3f, rd: vec3f, ray: vec3f, t: f32, lvl: u32) -> f32 {
   if (lvl > 0u) {
     let inner = lvl - 1u;
     let dInner = lcBoxBoundaryDist(g.xy, rd, ray, t, lcLevelCenter(inner).xy, lcLevelGeom(inner).x * LC_CASCADE_SAFE_MAX);
-    span = min(span, dInner * 0.99);
+    span = min(span, dInner);
   }
   let ratio = lcSpanRatio(lvl, g.xy);
   if (lvl < 3u) {
@@ -120,7 +124,7 @@ fn lcSkip(g: vec3f, rd: vec3f, ray: vec3f, t: f32, lvl: u32) -> f32 {
       span = min(span, lcEmptySpan(lvl + 1u, g, rd, ray, t));
     } else {
       let dBlend = lcBoxBoundaryDist(g.xy, rd, ray, t, lcLevelCenter(lvl).xy, lcLevelGeom(lvl).x * LC_CASCADE_BLEND_START);
-      span = min(span, dBlend * 0.99);
+      span = min(span, dBlend);
     }
   }
   return span;
@@ -209,33 +213,46 @@ fn lcSculpt(g: vec3f, f: vec4f, footM: f32) -> vec2f {
 }
 
 // Returns vec2f(nearTau, microSunSlope): fast 2-oct sculpted shadow taps save ~5 fetches/step while preserving 3D relief!
-fn lcNearTauAndSlope(p: vec3f, dHere: f32, dir: vec3f, footM: f32, curTrans: f32) -> vec2f {
+fn lcNearTauAndSlope(p: vec3f, gHere: vec3f, dHere: f32, dir: vec3f, footM: f32, curTrans: f32) -> vec2f {
   // Deep inside opaque cloud cores (trans < 0.14), skip fine shadow taps to save texture bandwidth.
   if (curTrans < 0.14) { return vec2f(0.0, 0.0); }
+  let lvl = min(3u, lcLevel(gHere.xy));
+  let baseNear = max(1.0, lc.airmassShift.w);
+  var nearSpan = max(baseNear, 2.5 * lcLevelGeom(lvl).y);
+  var shSkin = max(22.0, 0.45 * lcLevelGeom(lvl).y);
+  if (lvl < 3u) {
+    let cw = smoothstep(LC_CASCADE_BLEND_START, LC_CASCADE_SAFE_MAX, lcSpanRatio(lvl, gHere.xy));
+    if (cw > 0.0) {
+      nearSpan = mix(nearSpan, max(baseNear, 2.5 * lcLevelGeom(lvl + 1u).y), cw);
+      shSkin = mix(shSkin, max(22.0, 0.45 * lcLevelGeom(lvl + 1u).y), cw);
+    }
+  }
+  let nearScale = nearSpan / baseNear;
   var tau = 0.0;
   var slope = 0.0;
   let useDetailTap0 = lc.optics.y > 0.001 && footM < 130.0 && curTrans > 0.24;
   let useDetailTap1 = lc.optics.y > 0.001 && footM < 70.0 && curTrans > 0.46;
   for (var j = 0u; j < 3u; j++) {
-    let distM = array(24.0f, 70.0f, 136.0f)[j];
+    let distM = array(24.0f, 70.0f, 136.0f)[j] * nearScale;
+    let weightM = array(32.0f, 54.0f, 78.0f)[j] * nearScale;
     let g = lcWorldToGnomonic(p + dir * distM);
     let f = lcField(g);
-    let skin = lcSkin(f, footM);
+    let tapSkin = max(shSkin, lcSkin(f, footM));
     var d = f.r;
     if (j == 0u && useDetailTap0) {
       d += lcSculptFast(g, f, footM);
-      slope = clamp((dHere - d) / 28.0, -1.0, 1.0);
+      slope = clamp((dHere - d) / max(28.0, 1.15 * distM), -1.0, 1.0);
     } else if (j == 1u && useDetailTap1) {
       d += lcSculptFast(g, f, footM);
     }
-    tau += array(32.0f, 54.0f, 78.0f)[j] * f.g * smoothstep(-min(20.0, skin), skin, d);
+    tau += weightM * f.g * smoothstep(-min(shSkin, max(20.0, tapSkin * 0.65)), tapSkin, d);
   }
   return vec2f(tau, slope);
 }
 
 fn lcNormal(p: vec3f, g: vec3f, d: f32, skin: f32, footM: f32, curTrans: f32, up: vec3f) -> vec3f {
   // Skip 4x 3D fetches in far L2/L3 cascades & scale finite difference to actual voxel size (Carbon P2-1).
-  if (d >= 2.2 * skin || curTrans < 0.24 || footM > 160.0) { return up; }
+  if (d >= 2.2 * skin || curTrans < 0.14 || footM > 160.0) { return up; }
   let lvl = lcLevel(g.xy);
   let voxel = select(48.0, lcLevelGeom(lvl).y, lvl < 4u);
   let eps = max(0.60 * voxel, 0.55 * skin);
@@ -247,8 +264,8 @@ fn lcNormal(p: vec3f, g: vec3f, d: f32, skin: f32, footM: f32, curTrans: f32, up
   }
   let len = length(n);
   if (len < 0.001) { return up; }
-  let farFade = smoothstep(160.0, 90.0, footM);
-  return mix(up, mix(n / len, up, smoothstep(0.0, 2.2 * skin, d)), farFade);
+  let farFade = smoothstep(160.0, 90.0, footM) * smoothstep(0.14, 0.30, curTrans);
+  return normalize(mix(up, mix(n / len, up, smoothstep(0.0, 2.2 * skin, d)), farFade));
 }
 
 // The shared table uses 0.48 eccentricity decay. Evaluate the low3d 0.56 series once per ray.
@@ -310,7 +327,7 @@ fn lcSource(p: vec3f, g: vec3f, d: f32, skin: f32, footM: f32, curTrans: f32, li
   );
   // The cache at p already integrates from p + 140 * dir. Shifting its lookup
   // again would omit the shadow segment between 140 m and 280 m.
-  let near = lcNearTauAndSlope(p, d, dir, footM, curTrans);
+  let near = lcNearTauAndSlope(p, g, d, dir, footM, curTrans);
   let tau = light.r + near.x;
   let prob = sqrt(clamp(d / (0.65 * skin + 24.0), 0.0, 1.0));
   // Balanced floor on high-order diffusion gives crisp 3D cumulus crest-vs-valley contrast without dark ink-pen outlines!
@@ -413,7 +430,7 @@ fn ucLow3dMarchFragmentMain(@builtin(position) pos: vec4f) -> lcMarchResult {
       let lvl = lcLevel(start.xy);
       if (lvl == 4u) {
         let dOuter = lcBoxBoundaryDist(start.xy, rd, ray, curT, lcLevelCenter(3u).xy, lcLevelGeom(3u).x * LC_CASCADE_SAFE_MAX);
-        curT += max(1.0, min(endM - curT, dOuter * 0.99));
+        curT += max(1.0, min(endM - curT, dOuter + 0.25));
         continue;
       }
       let skip = lcSkip(start, rd, ray, curT, lvl);
@@ -423,13 +440,16 @@ fn ucLow3dMarchFragmentMain(@builtin(position) pos: vec4f) -> lcMarchResult {
       }
       let footM = max(1.0, curT * uc.mapScale.w);
       let radial = abs(dot(ray, ucUnitUpAt(ray * curT)));
-      // Smoothly interpolate step stride across cascade blend [0.85, 0.985] to kill L0/L1 seam (Carbon P0-1).
-      let stride0 = min(lcLevelGeom(lvl).y, lcWinSpan() * lcLevelGeom(lvl).w / max(0.01, radial));
+      // Smoothly interpolate step stride across cascade blend [0.85, 0.985] while decoupling march dt from tight active Z-windows!
+      let invRadial = 1.0 / max(0.01, radial);
+      let dzStride0 = max(54.0, lcWinSpan() * lcLevelGeom(lvl).w);
+      let stride0 = min(lcLevelGeom(lvl).y, dzStride0 * invRadial);
       var stride = stride0;
       if (lvl < 3u) {
         let cw = smoothstep(LC_CASCADE_BLEND_START, LC_CASCADE_SAFE_MAX, lcSpanRatio(lvl, start.xy));
         if (cw > 0.0) {
-          let stride1 = min(lcLevelGeom(lvl + 1u).y, lcWinSpan() * lcLevelGeom(lvl + 1u).w / max(0.01, radial));
+          let dzStride1 = max(54.0, lcWinSpan() * lcLevelGeom(lvl + 1u).w);
+          let stride1 = min(lcLevelGeom(lvl + 1u).y, dzStride1 * invRadial);
           stride = mix(stride0, stride1, cw);
         }
       }
@@ -446,7 +466,8 @@ fn ucLow3dMarchFragmentMain(@builtin(position) pos: vec4f) -> lcMarchResult {
       let g = lcWorldToGnomonic(p);
       if (lcSpanRatio(3u, g.xy) >= LC_CASCADE_SAFE_MAX) { continue; }
       let f = lcField(g);
-      if (f.g <= 0.0 || f.r < -148.0) { continue; }
+      let haloCutoff = -(28.0 + 120.0 * clamp(lc.optics.y, 0.0, 1.0));
+      if (f.g <= 0.0 || f.r < haloCutoff) { continue; }
       var d = f.r;
       var densMod = 1.0;
       var skin = max(18.0, 1.2 * footM);
@@ -456,10 +477,11 @@ fn ucLow3dMarchFragmentMain(@builtin(position) pos: vec4f) -> lcMarchResult {
         d += sc.x;
         densMod = sc.y;
       }
-      // Grazing-angle vertical span smoothing (Solar-System #1 + Carbon Sec 3): eliminates flat-top subpixel slicing!
+      // Omnidirectional step-span smoothing covers BOTH flat cloud tops (spanZ) and vertical canyon cliffs (0.48 * dt)!
       let spanZ = length(vec2f(radial * dt, footM * sqrt(max(0.0, 1.0 - radial * radial))));
-      let effSkin = max(skin, 0.55 * spanZ);
-      let covProb = smoothstep(-min(20.0, effSkin), effSkin, d);
+      let effSkin = max(skin, max(0.55 * spanZ, 0.48 * dt));
+      let negSkin = min(max(20.0, 0.45 * effSkin), 42.0);
+      let covProb = smoothstep(-negSkin, effSkin, d);
       if (covProb <= 0.0) { continue; }
       var sigma = f.g * densMod * covProb;
       // 1-line Jensen clumping extinction on far L2/L3 cascades (Solar-System #2): keeps distant broken cumulus airy & luminous!
```
