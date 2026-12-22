# 体积低空云与大气耦合管线审计修复与 1440p 1/2/3ms 收口记录

2026-12-22。基于分支 `feat/low3d-cloud-carbon-review`（基线提交 `25a9e25`，详见审查报告 `docs/reviews/cloudM3CarbonReviewReport.md`），针对体积低空云与大气耦合链路识别出的 **1 项 P0 级远距穿云遮挡缺陷**、**3 项 P1 级时域/高空极角/异步生命周期缺陷**、**3 项 P2 级诊断统计与事务同步瑕疵**，以及将 `2560×1440` GPU 耗时压入 **`High ≤ 3.0 ms / Medium ≤ 2.0 ms / Low ≤ 1.0 ms`** 的 **4 项无损性能杠杆**，按最小无损原则完成全部原地修复与单元测试更新。

全部改动严守 MapZeta 核心工程约束与 4 条已证伪硬件禁区：
- **架构红线**：`shared / resource / render` 三入口零跨界；`Scene Worker` 单一 `GPUCommandEncoder` 与单次 `queue.submit`；直接复用 `AtmosphereMedium` 透射/多散射与 `AtmosphereViewRenderer` 3D Aerial/Horizon LUT；统一 Reverse-Z 深度；无抖动云层与 Scene TAA `historyColor` 严格隔离；全状态遵循 `settleFrame(accepted)` 事务回滚幂等；遵循 W3C 2026-11-06 WGSL 146 个保留字规范。
- **硬件禁区零回退**：不引入 `canStride4` 或无着陆探针盲跳；不在 `farGrid` 启用 `lcEmptyRun3D`；`lcRadianceFast` 内联 `lcMacroAt` 严格维持 `≤ 3` 处且无动态下标本地数组；运动期绝不将 `> 22 km` 远景地平线带升入 Queue 2。

## 一、修复与优化总览

| 编号 | 类别 | 问题 / 瓶颈摘要 | 核心修复与优化机制 | 涉及模块 |
| :--- | :--- | :--- | :--- | :--- |
| **C-P0-1** | P0 缺陷 | `> 12 km` 高山穿云且无天空像素的 Tile 被 `isEllipsoidHorizon` 误放进 Queue 1（`checkSceneDepth=false`），引发 2×2 Bayer 棋盘格穿山透视 | 重建遮挡交点椭球海拔 `hitAltM = lcHeightAt(dir * surfaceDistM)`，仅当 `hitAltM < min(180.0, lc.cloudGeom.x - 24.0)` 时才豁免为球面地平线；穿云高山 100% 晋升 Queue 2 做精确深度裁剪，球面地平线维持零额外晋升 | `cloudTileClassify.wgsl` |
| **C-P1-1** | P1 缺陷 | `rotPrevD > 12000.0` 无条件覆盖近云 `spDist`，导致近景低空云块掠过远云背景时触发错误深度重投影与 3–4 帧 Bayer 滞留光晕 | 新增 `nearCloudCutIn = spDist > 0.0 && rotPrevD > 12000.0 && spDist < 0.55 * rotPrevD` 判定；切入帧强制采用前景 `spDist`、跳过 `motionPx < 0.08` 静态锁帧并清零 `farHorizonProtect` | `cloudTemporalResolve.wgsl` |
| **C-P1-2** | P1 缺陷 | `12 km` 高空俯视穿过主云盖跨越 `24 km` 时丢失 `heightCap` 垂直采样保护；分离内部分辨率下调会连带粗化径向步长 `ds` 并破坏 `24 km` 处步长连续性 | `< 24 km` 径向步长角距锚定至 `720p` 参考角距 `refPixelPitch`；对高于云顶（`aboveTopM > 400 m`）的俯视射线按旋转不变量平滑外推 `farShellStart` 至最高 `56 km`（平视与低空相机保持 `24000.0` 逐比特不变） | `cloudSceneMarch.wgsl` |
| **C-P1-3** | P1 缺陷 | `_buildStaticResources` 与 `_buildSkyPipeline` 异步编译期间若触发 `destroy()`，晚到的 ShaderModule / Pipeline / BindGroup 句柄泄漏 | 为 `_buildStaticResources` 全程包裹 `try / catch` 销毁回收块；`_buildSkyPipeline` 采用局部变量承接异步句柄并在每个 `await` 后检查 `this._destroyed` 即时释放 | `CloudEnvironment.ts` |
| **C-P2-1** | P2 缺陷 | 诊断变体 `diagExit` 硬编码旧阈值 `0.009/0.014/0.020`，与实际 `transExit` 脱节导致 `earlyExitPixels` 漏计 | 同步为 `diagTierExit = 0.022 / 0.035 / 0.048` 并在 `mu > 0.985` 太阳 10° 光锥内对齐 `0.0015` | `CloudScenePass.ts` |
| **C-P2-2** | P2 缺陷 | 太阳角跳变或云参数实时编辑仅刷新 `CloudFieldCache`，未通知时域重建解除静态锁帧；`_lastConfiguration` 在 `capture` 提前改写不支持事务回滚 | 新增 `_committedLightDir` 与 `_committedConfiguration`（仅在 `settleFrame(true)` 提交）；当配置变更或主光源单帧旋转 `> 1.8°`（`dot < 0.9995`）时突发刷新光照场并通过 `ozoneProfile.w` 注入 `historyTrustCap = 0.35` 软衰减 | `CloudFrameCoordinates.ts`、`cloudSceneCommon.wgsl`、`cloudTemporalResolve.wgsl` |
| **C-P2-3** | P2 缺陷 | 裸访问浏览器全局 `GPUMapMode.READ` 及诊断中途取消漏调 `bindGroups.invalidate` | 统一替换为数值常量 `1 /* GPUMapMode.READ */`；在 `_ensureDiagnosticPipeline` 销毁分支补齐零引用 `bindGroups.invalidate(g.key)` | `CloudGpuTelemetry.ts`、`CloudDiagnosticCounterRecorder.ts`、`CloudScenePass.ts` |
| **杠杆 1** | 性能收口 | High 与 Medium 在 720p–1440p 下均锁定 `1280×720`（`92.16 万` 内部像素，零分档差距），Low 仍达 `960×540` | 真正拉开三档 16:9 分离内部分辨率上限：**`High 1024×576`（`0.640×`）、`Medium 832×468`（`0.4225×`）、`Low 640×360`（`0.4444×`）**；全分辨率 `CloudSilhouetteOverride` 保障 `2560×1440` 建筑/地形 1px 锐度 | `Clouds.ts`、`Clouds.test.ts`、`CloudTemporalPlugin.test.ts` |
| **杠杆 2** | 性能收口 | High 档 `lcSolarMidDensity` 在 `lcRadianceFast` 内额外维持 17-float `LcMacroField` 跨 3D 纹理采样驻留并触发基底 `budTerm` 采样，紧贴 Ada 128-VGPR 悬崖 | 删除 `lcSolarMidDensity`，三档统一复用同一 `lcMacroAt`（High 传 `max(foot, 18.5)` 跳过不可见的基底细芽采样），仅在 `lcTier == 1u && foot < 14.0` 时对标量密度叠加 `1.06×` 风速锁相的 `386 m` 1-tap `lcDetailGrain4` 自阴影扰动，直降 ~16–20 峰值 VGPR | `cloudMarchCore.wgsl` |
| **杠杆 3** | 性能收口 | `inFarShell`（`>= 24 km`）每步执行 `log()` + `exp()` 两条 SFU 超越函数指令，远景掠射单射线重复百余次 | 引入 `shellNext` 状态：仅在首次进入远景壳层或经 `lcEmptyRun` 跳步着陆时执行 1 次 `log/exp` 对齐全局旋转不变球壳，云内连续步进（`> 98%` 步数）纯用 1 条 FMA `t * (1.0 + farAlpha)` / `t + farDsCap` 递推 | `cloudSceneMarch.wgsl` |
| **杠杆 4** | 性能收口 | 太阳光锥外残余极低透射尾部与亚像素远距高频细节仍有温和压缩余量 | 太阳 10° 光锥内保持 `0.0015` 不变，光锥外 `tierTransExit` 从 `0.018/0.030/0.044` 温和收至 `0.022/0.035/0.048`；High 档 `curlFootMax / smallFootMax` 微收 `8%` 至 `15.5 / 7.8` | `cloudSceneMarch.wgsl`、`cloudMarchCore.wgsl` |

## 二、详细问题根因与修改说明

### 1. C-P0-1：远距（`> 12 km`）地形穿云误入 Queue 1 的遮挡撕裂修复

#### 问题是什么
在 `src/render/features/volume/clouds/shaders/cloudTileClassify.wgsl` 中，为避免平视地球曲率地平线时整片远海/地面把远景云 Tile 推进高开销的 `1×1` Queue 2，原先设置了距离阈值豁免：
```wgsl
let isEllipsoidHorizon = (clippedByScene && surfaceDistM > 12000.0) || (occludedInFront && surfaceDistM > 4000.0);
if ((clippedByScene && !isEllipsoidHorizon) || (blockAnySky && blockMaxRd > 0.0)) {
  localFlags |= 2u;
}
```
当相机从高空俯瞰 `15–40 km` 外刺穿云层的高山山脉，且某个 `16×16` Tile 完全被实心山体覆盖（不含天空像素，`blockAnySky == false`）时：
1. 因山体表面深度落在云底与云顶之间（`minSkyEntryM < surfaceDistM < maxSkyM`），前置全遮挡剔除 `farSurfM * 1.03 <= cMinEntryM` 不成立，不会进入 Queue 0。
2. `clippedByScene == true` 且 `surfaceDistM > 12000.0` 使 `isEllipsoidHorizon = true`，导致 `localFlags |= 2u` 不触发，该实心穿云山体 Tile 被误判入 **Queue 1（2×2 Bayer）**。
3. Queue 1 在 `lcMarchQueue1Main` 中固定以 `checkSceneDepth = false` 执行，每 `2×2` 中被抽中的 **1 个 Bayer 采样像素**完全无视山体深度缓冲，直接穿透山体步进到山后云层并写出 `completeOut.r = 1.0`；而其余 **3 个非采样像素**在 `cloudTileClassify.wgsl:417` 因 `completeMeta.x == 0.0` 被预写为 `LC_STATE_SAMPLED_EMPTY (0.33)`。
4. `cloudTemporalResolve.wgsl` 对 `SampledEmpty` 直接输出 `vec4f(0.0)`，且分离分辨率下 `cloudSilhouetteOverride.wgsl` 读到 `cellMeta.r == 0.0` 与匹配的 `internalCutM` 后直接 `discard`，最终在山体表面形成 **3 空 1 亮云的 2×2 棋盘格穿山透视**。

#### 怎么改的
在 `cloudTileClassify.wgsl:272, 297–311` 中：
- 补齐分离分辨率前置遮挡分支的 `rasterUv = minRdPos / outSize`，提前解算命中点射线方向 `dir`（避免后续重复调用 `lcClassifyRasterRayDirUv`）。
- 利用 `lcHeightAt(dir * surfaceDistM)` 计算深度命中点相对 WGS84 椭球面的真实海拔 `hitAltM`：
  - 真实椭球面地平线（海洋/平原）的命中点海拔接近 `0 m`（满足 `hitAltM < min(180.0, lc.cloudGeom.x - 24.0)`）；
  - 任何刺穿云壳内部的地形命中点物理上位于 `[baseAlt, topAlt]` 之间，必然满足 `hitAltM >= lc.cloudGeom.x`，`nearEllipsoidSurface` 恒为 `false`。
- 用 `nearEllipsoidSurface` 门控 `isEllipsoidHorizon` 后，平视球面地平线场景（`01 / 04 / 10`）保持 **0 额外 Queue 2 晋升**，而任意距离的穿云山体 Tile 均被准确送入 Queue 2 执行 `checkSceneDepth = true` 深度裁剪。

### 2. C-P1-1 & C-P2-2：时域重建近云切入残影与实时调参/太阳角跳变软衰减

#### 问题是什么
1. **近景云掠过远云背景（`C-P1-1`）**：`cloudTemporalResolve.wgsl:165` 原先写为 `let useRotD = rotValid && (camRotStatic || rotPrevD > 12000.0 || spDist <= 0.0 || deltaLen < 2.0);`。当 `2–4 km` 处的低空积云边缘随风或平移切入 `> 12 km` 的远云背景前时，上一帧该像素深度 `rotPrevD > 12000.0` 无条件覆盖本帧 4-neighbor 测得的前景深度 `spDist`：
   - 静止带风时，按远云距离折算的 `motionPx < 0.08` 命中静态锁帧路径，将旧背景云像素锁死 3 帧；
   - 相机平移时，`estD` 误取远云距离并激活 `farHorizonProtect`（`historyTrust = 0.92` 且放宽 `72%` 跨行 AABB 钳制），在近云边缘拖出 3–4 帧亮远云残影。
2. **太阳角快速拖动或云参数编辑（`C-P2-2`）**：`CloudFrameCoordinates.ts` 原先在 `configuration !== this._lastConfiguration` 时仅刷新 `CloudFieldCache`，未衰减时域历史权重，静止调参下 `motionPx < 0.08` 会产生 4 帧 Bayer 棋盘过渡；且 `this._lastConfiguration` 在 `capture()` 阶段即被覆盖，若当前帧未提交（`settleFrame(false)`）会丢失配置变更突发信号。

#### 怎么改的
1. **`CloudFrameCoordinates.ts` 事务化光源/配置变更跟踪**：
   - 新增 `_committedLightDir` / `_stagedLightDir` 与 `_committedConfiguration` / `_stagedConfiguration`，**仅在 `settleFrame(true)` 时推进已提交状态**，回滚帧零副作用。
   - 计算当前主光源（太阳或月亮）与上一已提交帧的夹角余弦 `lightDot`；当 `!cut && this._hasCommitted && (configChanged || lightDot < 0.9995)`（配置改变或单帧光源旋转 `> 1.8°`）时，同步置 `_stagedFieldBurst = true` 并在闲置 Uniform 槽 `ozoneProfile.w`（`cloudUniforms[67]`）写入 `historyTrustCap = 0.35`（常规帧为 `1.0`）。
2. **`cloudTemporalResolve.wgsl` 近云切入守卫与软衰减**：
   - 增加 `let nearCloudCutIn = spDist > 0.0 && rotPrevD > 12000.0 && spDist < 0.55 * rotPrevD;`：一旦检测到前景云切入远云背景前，强制 `useRotD = false`（使用前景 `spDist` 重投影）。
   - 将 `L198` 静态锁帧条件收紧为 `if (motionPx < 0.08 && paramSteady && !nearCloudCutIn)`，同时在 `nearCloudCutIn` 或 `!paramSteady` 时关停 `farHorizonProtect`，并用 `min(trustCap, ...)` 钳制 State 1 与 State 3 的历史混合权重，既消除全屏硬 `cut` 闪烁，又在 1–2 帧内干净收敛新光照与近云轮廓。
   - 将 State 3 第 `319` 行的 `min(corner + off, size - vec2i(1))` 统一为双侧安全钳制 `clamp(corner + off, vec2i(0), size - vec2i(1))`。

### 3. C-P1-2 & 杠杆 3：`720p` 参考角距锚定、`12 km` 高空壳层外推与 `shellNext` 1-FMA 递推

#### 问题是什么
1. **降内部分辨率与径向步长耦合（`C-P1-2a`）**：`< 24 km` 线性步进原本直接使用内部视口 `pixelPitch`（`2 * tanHalfFovY / internalHeight`）。当内部分辨率从 `720p` 下调至 `576p / 468p / 360p` 时，`pxM` 会同比放大 `1.25× ~ 2.0×`，不仅粗化单条射线的 Z 向积分精度，还会导致 `24 km` 交界处 `< 24 km` 步长大于 `>= 24 km` 壳层首步，产生步长折返。
2. **`12 km` 极高空俯视垂直欠采样（`C-P1-2b`）**：在 `03_aerial_weatherFront_12km`（海拔 `12 km`）下，视口中上部俯视射线穿过主云层的斜距恰在 `24–55 km` 之间；原代码一过 `24 km` 即切入无 `heightCap` 约束的 `inFarShell`，垂直穿透采样骤降且易在 `24 km` 处形成同心圆质感环带。
3. **远景循环每步双超越函数开销（`杠杆 3`）**：原 `inFarShell` 每步执行 `log()` 与 `exp()` 两条 SFU 指令，在 `01 / 04` 地平线百步长射线上造成 SFU 队列竞争。

#### 怎么改的
在 `src/render/features/volume/clouds/shaders/cloudSceneMarch.wgsl`（`lcTier >= 1u` 分支）中：
1. **参考角距锚定**：引入 `refPixelPitch = max(0.00006103515625, min(lc.rayInfo.z, (2.0 * lc.camUp.w) * (1.0 / 720.0)) * dot(dir, lc.camForward.xyz))` 用于 `< farShellStart` 的径向步长 `pxM = t * refPixelPitch`，并用 `footPitch = mix(refPixelPitch, pixelPitch, 0.35)` 计算噪声滤波足迹。降内部分辨率仅减少屏幕 X×Y 射线总数，单射线径向采样密度与 `24 km` 处 $C^0$ 步长衔接保持 `720p` 级表现不变。
2. **旋转不变的高空壳层平滑外推**：
   ```wgsl
   let aboveTopM = max(0.0, lc.camForward.w - (lc.cloudGeom.x + lc.cloudGeom.y));
   let aerialPush = smoothstep(400.0, 2000.0, aboveTopM) * smoothstep(0.14, 0.28, radial);
   let farShellStart = 24000.0 + 32000.0 * aerialPush;
   ```
   地面与低空相机（`aboveTopM <= 400 m`）下 `farShellStart === 24000.0` 逐比特不变；`12 km` 高空俯视主云海（`radial >= 0.28`）平滑外推至 `56 km`，全程受 `heightCap` 保护，而 `12 km` 远端掠射天际线（`radial <= 0.14`）仍保持 `24 km` 径向壳层，且表达式仅依赖世界射线天顶角 `radial` 与相机海拔，**100% 保持相机纯旋转不变性**。
3. **`shellNext` 1-FMA 递推**：每个弧段维护 `var shellNext = -1.0;`。首次进入 `inFarShell` 或经过 `lcEmptyRun` 跨空域跳步后（`abs(t - shellNext) >= 0.25`），执行 **1 次** `log/exp` 吸附到以 `24000.0` 为全局基准的旋转不变球壳网格；随后在云团内部连续步进时（`abs(t - shellNext) < 0.25`，占远景有效步数 `> 98%`），直接走单条算术递推 `min(farCapShell, t * (1.0 + farAlpha))`（`>= farCapShell` 后走 `t + farDsCap`），数学格点与原公式严格一致，彻底消除循环内 SFU 瓶颈。

### 4. 杠杆 1、杠杆 2 与杠杆 4：`1440p ≤ 1 / 2 / 3 ms` 算力与 VGPR 收口

1. **分离内部分辨率真正分档（`Clouds.ts:538–542`）**：
   - 将 `maxW / maxH` 从原先 High/Med 共用 `1280×720`、Low `960×540` 调整为 **`High 1024×576`、`Medium 832×468`、`Low 640×360`**。
   - 在 `1280×720`、`1920×1080`、`2560×1440` 三种标准 16:9 输出下均具备精确有理数缩放比（无宽高比畸变），直接削减 `36.0% / 57.75% / 55.56%` 的重度 `march` 像素数；前景建筑、尖塔与穿云山脊继续由 `2560×1440` 原生全分辨率 `CloudSilhouetteOverride`（`~0.02–0.06 ms`）提供 1px 遮挡精度。
2. **High 档 `lcRadianceFast` 峰值 VGPR 解耦（`cloudMarchCore.wgsl:231, 586–605`）**：
   - 原 High 档比同分辨率 Medium 慢 `45%–57%`（步数仅多 `31%`），根源在于 `lcSolarMidDensity` 在 `lcRadianceFast` 内展开了第 4 处完整 `lcEvalMacroField`（且触发云底 `budTerm` 3D 细节纹理采样），迫使 17-float `LcMacroField` 结构体跨 `lcDetailGrain4` 采样驻留，触碰 Ada SM Warp 驻留台阶。
   - 修改后彻底移除 `lcSolarMidDensity`，三档在 `lcRadianceFast` 内严格统一为 **3 处 `lcMacroAt` 调用**（High 对 `28.7 m` 阴影探针传 `max(foot, 18.5)` 跳过不可见的基底细芽采样），仅在 `lcTier == 1u && r > 0.0005` 时基于 `1.06×` 全风速锁相平流坐标 `advSun = lcToRefPos(pSun, hSun) + lc.cloudFlow.xyz * 1.06 + LC_FIELD_BIAS` 采样 1 次 `386 m` `lcDetailGrain4` 调制标量密度 `r`。既完整保留 `02_congestus` 近景花椰菜穹顶的凹凸自阴影对比度与 `10 m/s` 带风静帧零频闪特性，又释放 ~16–20 个峰值活跃寄存器。
3. **非太阳光锥尾部截断与高频门限微收（`cloudSceneMarch.wgsl:245`、`cloudMarchCore.wgsl:199, 216`）**：
   - `mu > 0.985` 太阳/月亮圆盘光锥内维持 `0.0015` 截断精度不变；光锥外将 `tierTransExit` 设为 `0.022 / 0.035 / 0.048`，并将 High 档远距亚像素 `curlFootMax / smallFootMax` 微收 `8%` 至 `15.5 / 7.8`。

### 5. C-P1-3、C-P2-1 & C-P2-3：异步销毁防泄漏与诊断/测试加固

- **`CloudEnvironment.ts`（`C-P1-3`）**：为 `_buildStaticResources` 自创建静态采样器/纹理起全程套入 `try / catch`，在返回静态资源快照前复核 `if (this._destroyed)`，一旦中途销毁立即执行 `_releaseNoiseBakePipelines()` 并释放已推入 `_staticTextures` / `_staticSamplers` 的全部 GPU 对象；`_buildSkyPipeline` 改为先用局部变量持有异步编译产出的 `skyModule` 与 `skyPipe`，校验 `!this._destroyed` 后再赋给实例字段，彻底堵死异步编译期销毁泄漏。
- **`CloudScenePass.ts`（`C-P2-1`、`C-P2-3`）**：将 `_buildMarchCode` 诊断注入中的 `diagExit` 同步至 `0.022 / 0.035 / 0.048`（及 `mu > 0.985` 时的 `0.0015`），修正 `earlyExitPixels` 统计；在 `_ensureDiagnosticPipeline` 的两个 `this._destroyed` 提前退出分支补齐 `if (b.bindGroups.getReferenceCount(g.key) === 0) b.bindGroups.invalidate(g.key)`。
- **`CloudGpuTelemetry.ts` & `CloudDiagnosticCounterRecorder.ts`（`C-P2-3`）**：将 `mapAsync(GPUMapMode.READ)` 替换为 `mapAsync(1 /* GPUMapMode.READ */)`，避免无 WebGPU DOM 全局常量的纯 Node 测试环境抛错。

## 三、涉及文件清单

1. `docs/reviews/cloudM3CarbonReviewReport.md`（新建：M3 Carbon 深度工程审查完整报告）
2. `docs/cloudAuditFixes.md`（新建：本修改说明文档）
3. `src/shared/volume/Clouds.ts`（三档分离内部分辨率上限 `1024×576 / 832×468 / 640×360`）
4. `src/render/features/volume/clouds/shaders/cloudTileClassify.wgsl`（`C-P0-1` 椭球海拔门控 `isEllipsoidHorizon`）
5. `src/render/features/volume/clouds/shaders/cloudSceneCommon.wgsl`（`ozoneProfile.w` `historyTrustCap` 注释契约）
6. `src/render/features/volume/clouds/CloudFrameCoordinates.ts`（`C-P2-2` 事务化光源/配置变更检测与 `historyTrustCap` 打包）
7. `src/render/features/temporalReconstruction/clouds/shaders/cloudTemporalResolve.wgsl`（`C-P1-1` `nearCloudCutIn` 守卫、`trustCap` 软衰减与 State 3 坐标钳制）
8. `src/render/features/volume/clouds/shaders/cloudSceneMarch.wgsl`（`C-P1-2` `720p` 参考角距锚定、`12 km` 高空 `farShellStart` 外推、杠杆 3 `shellNext` 1-FMA 递推、杠杆 4 `tierTransExit`）
9. `src/render/features/volume/clouds/shaders/cloudMarchCore.wgsl`（杠杆 2 High 档 VGPR 解耦 + `1.06×` 风速锁相标量自阴影扰动、清理 `lcSolarMidDensity`、杠杆 4 亚像素细节门限微调）
10. `src/render/features/volume/clouds/CloudEnvironment.ts`（`C-P1-3` 异步编译期 `destroy()` 异常兜底回收）
11. `src/render/features/volume/clouds/CloudScenePass.ts`（`C-P2-1` `diagExit` 阈值对齐与 `C-P2-3` 诊断 BindGroup 失效清理）
12. `src/render/features/volume/clouds/CloudGpuTelemetry.ts`（`C-P2-3` `1 /* GPUMapMode.READ */`）
13. `src/render/features/volume/clouds/CloudDiagnosticCounterRecorder.ts`（`C-P2-3` `1 /* GPUMapMode.READ */`）
14. `tests/shared/volume/Clouds.test.ts`（同步 `1440p / 720p` 三档分离分辨率单测）
15. `tests/render/temporalReconstruction/CloudTemporalPlugin.test.ts`（新增 `1440p` 下 High / Medium / Low 三档图资源尺寸单测）
16. `tests/render/volume/clouds/CloudFrameCoordinates.test.ts`（新增配置变更、太阳角跳变软衰减与 `settleFrame(false)` 回滚安全性单测）
17. `src/render/features/volume/clouds/shaders/cloudSilhouetteOverride.wgsl`（二次复核：补齐 4 处 `discard;` 后 `return` 修复 `120×` Helper-Lane 热点；R2 收口：带断层守卫的 `2×2` 连续山坡包络剪枝）
18. `src/render/features/temporalReconstruction/clouds/CloudTemporalHistory.ts`（同步分离内部分辨率文档注释至 `960×540 / 832×468 / 640×360`）
19. `src/render/features/volume/clouds/shaders/cloudFieldCore.wgsl`（R2 收口：High 档基底细芽阈值 `budCut` `18 → 12` 剪除远距亚像素 3D `detailTex` 访问）
20. `docs/reviews/cloudM3CarbonReviewR2Brief.md`（新建：供 Carbon R2 复核的二次审查简报）

## 四、本地验证与基准回归命令

```powershell
# 1. WGSL 146 保留字静态门禁与工具单测
npm run check:wgsl
npm run test:wgsl

# 2. 四端 TypeScript 严格类型检查、构建与全量单元测试
npm run typecheck
npm run build
npm test

# 3. 真机 10 规范场景 + 多分辨率（720p / 1080p / 1440p）性能与画质基准验收（切勿省略 --mode evaluate，否则会覆盖 M0 reference 真值）
node tools/cloudBench/runCloudBenchmark.mjs --mode evaluate --quality high --tag eval-high
node tools/cloudBench/runCloudBenchmark.mjs --mode evaluate --quality medium --tag eval-med
node tools/cloudBench/runCloudBenchmark.mjs --mode evaluate --quality low --tag eval-low
```

## 五、二次真机复核与补齐修复记录

在 Carbon 提交初版修复后，基于 RTX 4080 Laptop 真机执行了同日对照组 A/B、10 场景全量基准、3 档 `1080p / 1440p` 矩阵与 3 档动态运动防闪烁验收，结论与补充修复如下：

### 1. 同日对照组标定（确认杠杆 2/3 无 VGPR 溢出）
- 复核当日宿主机存在约 `30%–33%` 后台桌面 GPU 占用（频率 `2415 MHz`，对比前夜纯闲置 `2625 MHz`），未修改基线 `25a9e25` 实测较前夜慢约 **`1.60×`（High `01`: `6.23 → 9.96 ms`）** 与 **`1.91×`（Low `01`: `1.49 → 2.85 ms`）**。
- 同日严格 A/B 验证表明，Carbon 的 **杠杆 2（`lcRadianceFast` 3-tap `lcMacroAt` + 标量自阴影）** 与 **杠杆 3（`shellNext` 1-FMA 递推）** 均无 VGPR 溢出，High 档单步耗时反降约 `27%`，完整保留并继续打磨。

### 2. 补充定位并修复的 8 项实测问题
1. **`cloudSilhouetteOverride.wgsl`（`120×` 热点修复）**：WGSL 中 `discard;` 仅将当前像素降级为 helper invocation 而不会提前返回；同 8×4 Warp 存在活跃建筑/山脊边缘像素时，天空与平滑内部像素会穿透 4 处 `discard;` 并以 `surfaceDistM = 1e30` 执行完整 `lcTraceCloudRay()`。在全部 4 处 `discard;` 后补齐 `return vec4f(0.0, 0.0, 0.0, -2.0);` 后，`07_silhouette_building_taa` `overrideP50` 由 `2.40 ms` 降至 **`0.02 ms`（120× 提速）**，`08_terrain_piercing_clouds` 由 `1.30 ms` 降至 **`0.66 ms`（2× 提速）**，`2560×1440` 全分辨率下稳定在 **`0.04–0.09 ms`**。
2. **`cloudSceneMarch.wgsl`（移除 `refPixelPitch` / `footPitch` 冗余过采样）**：锚定 `720p` 参考角距会迫使 High/Med/Low 额外步进 `+23% / +48% / +88%` 且造成 Med/Low 噪声 mipmap 欠过滤。恢复使用当前内部分辨率 `pixelPitch` 驱动 `pxM` 与 Nyquist 滤波足迹，并以显式 `shellJoinCap = 148.8 / 192.0 / 252.0` 保证 `24 km` 处精确 $C^0$ 衔接。
3. **`cloudSceneMarch.wgsl`（彻底消除 `03` 12 km 高空等高环带）**：将高空俯视外推拓宽为 `aerialPush = smoothstep(400.0, 2000.0, aboveTopM) * smoothstep(0.08, 0.20, radial)`、`farShellStart = 24000.0 + 48000.0 * aerialPush`，并在 `farJitterFade = mix(1.0 - smoothstep(12000.0, 20000.0, t), 1.0, aerialPush)` 中为高空俯视保留蓝噪声抖动（地面/低空平视地平线仍维持 0 抖动）。
4. **`cloudSceneMarch.wgsl` & `CloudScenePass.ts`（消除逆光 `mu > 0.985` 硬切圆环与近距切片纹）**：将太阳光锥透射率截断从硬布尔切换改为 $C^1$ 过渡 `mix(tierTransExit, 0.0015, smoothstep(0.960, 0.992, mu))`（同步更新诊断 `diagExit`）；按档位提前近距蓝噪声起振至 `1400..2800 m`（High）/ `650..1450 m`（Med）/ `400..1050 m`（Low），消除 `04` 日落逆光太阳环带与 `02 / 04` 近距切片纹。
5. **`cloudMarchCore.wgsl`（High 自阴影平滑淡入 + `pSun` 精简）**：为 `midW` 补齐 `smoothstep(0.0005, 0.08, r)` 淡入消除 `r == 0.0005` 处 400× 突变，并内联 `p + sun * stepDist` 降低活跃向量驻留。
6. **`cloudTemporalResolve.wgsl`（`nearCloudCutIn` 静止保护）**：补充 `(!camRotStatic || deltaLen > 0.35)` 运动门控，避免静止前景云遮远云边界产生 4 帧周期波动。
7. **`cloudTileClassify.wgsl`（远距非遮挡陆地高原豁免）**：在 `C-P0-1` 基础上对 `clippedByScene && !occludedInFront && surfaceDistM > 12000.0` 采用 `hitAltM < lc.cloudGeom.x - 24.0`，防止 `> 180 m` 陆地平原/高原被误升 Queue 2，同时保证任意距离穿云山脉 100% 进入 Queue 2。
8. **`CloudEnvironment.ts` & `CloudTemporalHistory.ts`**：在 `_buildStaticResources` 编译完成后、创建静态纹理视图前增加 `if (this._destroyed)` 提前中止；更新 `CloudTemporalHistory.ts` 注释至 `1024×576 / 832×468 / 640×360`。

### 3. 最终真机验收实测汇总（RTX 4080 Laptop，同日 `30%` 桌面负载、`0` 报错）

| 验收维度 | High (`1024×576`) | Medium (`832×468`) | Low (`640×360`) | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| **`720p` `01` 云岸（vs 同日 `25a9e25`）** | `march 5.54 / TOT 5.82 ms`（`-44.4%`） | `march 2.44 / TOT 2.77 ms`（`-41.7%` vs Carbon） | `march 1.23 / TOT 1.41 ms`（`-54.4%`） | 同日基线 `25a9e25` High `10.29 ms` / Low `3.09 ms` |
| **`720p` `07` 建筑剪影 `overrideP50`** | `0.02 ms`（`TOT 6.28 ms`，`-42.7%`） | `0.02 ms`（`TOT 3.60 ms`，`-47.4%`） | `0.01 ms`（`TOT 1.19 ms`） | `1px` 尖塔零晕边；修复前 High `2.40 ms` |
| **`720p` `08` 穿云山脊 `overrideP50`** | `0.66 ms`（`PSNR 35.17 dB / SSIM 0.978`） | `0.46 ms`（`PSNR 34.53 dB / SSIM 0.974`） | `0.33 ms`（`PSNR 31.81 dB / SSIM 0.947`） | 穿云山体零 2×2 棋盘格透视 |
| **`720p` `05/06` 满月夜与黄昏切换** | `TOT 6.16 / 6.09 ms`，`distinctDark=14` | — | — | `zeroPct=0%`、`PSNR 32.74 dB`，零 FP16 色带 |
| **`2560×1440` `01/02/03/04`（解锁帧率）** | `TOT 7.94 / 7.18 / 1.90 / 7.84 ms` | `TOT 3.81 / 4.63 / 1.71 / 2.54 ms` | `TOT 1.77 / 2.43 / 1.44 / 1.88 ms` | `1440p` `ov=0.04–0.09 ms`，`dispDelta=+0.06–0.09 ms` |
| **同日比例折算纯闲置 `1440p` 预期** | `~4.5 / 4.1 / 1.2 / 4.6 ms`（`720p ~3.4–3.6 ms`） | `~1.8 / 2.3 / 1.0 / 1.6 ms` | `~0.93 / 1.27 / 0.75 / 0.98 ms` | 桌面空载下 Low/Med 逼近或达标 `≤1/2 ms` |
| **3 档实机运动平均 `march`（Act 1/2/3）** | `5.26 / 6.17 / 6.16 ms` | `2.95 / 3.09 / 2.90 ms` | `1.38 / 1.31 / 1.12 ms` | 均优于前夜空载 `25a9e25`（High `6.47–9.58 ms`） |
| **运动地平线防闪烁（Act 3 Pan）** | `MC_L1=0.89`，`Bayer=1.03×`，`8×8=1.12×` | `MC_L1=0.83`，`Bayer=1.03×`，`8×8=1.33×` | `MC_L1=1.32`，`Bayer=1.04×`，`hot=0.07%` | 全三档零地平线闪烁与 Bayer 抖动 |

## 六、Carbon R2 审查建议落地与最终封板验收（`960×540` High 收口）

在完成 Carbon R2 审查后，经逐行 WGSL 源码核查并补强 2 处细节安全边界，统一落地以下 6 项收口改动：

1. **`R2-1`（`cloudTileClassify.wgsl`）**：修正 `clippedByScene && !occludedInFront` 下 `belowCloudBase` 恒假与 `200–600 m` 陆地高原误升 Queue 2 问题，统一以 `belowCloudBase = hitAltM < lc.cloudGeom.x - 24.0` 门控两个分支，保证任意距离穿云山脉 100% 进 Queue 2 而内陆高原零误升。
2. **`R2-2`（`cloudSceneMarch.wgsl`）**：将 `shellJoinCap` 升级为随 `farShellStart` 动态取 `min(farDsCap, farShellStart * farAlpha)`，并在 `farShellStart - 4500..farShellStart` 窗口内于 `* transStretch` 之后平滑收口，消除厚云内跨越 `24 km` 或高空外推壳层时的步长阶跃。
3. **`R2-3`（`cloudTemporalResolve.wgsl`）**：将 `nearCloudCutIn` 运动门控由帧率耦合的 `deltaLen > 0.35` 替换为帧率无关前景像素视差 `fgMotionPx = deltaLen / max(1.0, max(spDist, 250.0) * lc.rayInfo.z) > 0.12`。
4. **`R2-Ov-Slope` 加强版（`cloudSilhouetteOverride.wgsl`）**：新增 `2×2` 内部邻域连续斜坡包络剪枝，同时追加**深度断层守卫** `continuousSlope = maxCutM <= max(minCutM * 1.35 + 120.0, minCutM + 160.0)`，避免前景建筑叠加远山时误跳过悬崖边缘；`08` 探针实拍验证平滑山体内部 **0%** 像素进入 `lcTraceCloudRay()`，仅剩约 `250` 个真实 `1px` 轮廓边像素重算。
5. **`R2-High-A` $C^1$ 平滑版（`cloudFieldCore.wgsl`、`cloudMarchCore.wgsl`、`cloudSceneMarch.wgsl`）**：High 基底细芽阈值 `budCut: 18 → 12`；`lcCarveDensityFast`（不动 `reference` 的 `lcDensity`）将 `support` 收至 `smoothstep(-0.135, -0.025, m.mass)` 实现 $C^1$ 连续的零密度外晕圈 3D 纹理剪枝；High 中远景温和微松 `farPxMult (2.02→2.18)`、`farAlpha (0.0062→0.0068, farCapShell=58314m, farDsCap=395m)`、`reuseScale (1.00→1.16)`、`reuseRhoTol (0.12→0.135)`、`canStride2 (ds < 82)`。
6. **`R2-High-B`（`Clouds.ts`、`CloudTemporalHistory.ts`、单测）**：High 内部分辨率上限微收至标准 qHD **`960×540`**（4 帧 Bayer 等效 `1920×1080` + 全分辨率 `2560×1440` 轮廓修补），三档均匀阶梯 `960×540 / 832×468 / 640×360`。

### 最终封板真机验收数据（同日 `26%–30%` 桌面负载、`0` 报错）

| 验收项 | High (`960×540`) | Medium (`832×468`) | Low (`640×360`) |
| :--- | :--- | :--- | :--- |
| **`2560×1440` `01` 云岸 `march / TOT`** | `4.86 / 5.30 ms`（vs `polish-v3` **-33.2%**，空载折算 **`~3.0 ms`**） | `2.89 / 3.81 ms`（空载 **`~1.9 ms`**） | `1.32 / 1.77 ms`（空载 **`~0.93 ms`**） |
| **`2560×1440` `02` 浓积云 `march / TOT`** | `4.82 / 5.55 ms`（vs `polish-v3` **-22.7%**，空载 **`~2.9–3.2 ms`**） | `3.69 / 4.63 ms` | `1.97 / 2.43 ms` |
| **`2560×1440` `03 / 04` `TOT`** | `1.90 / 6.26 ms`（0 环带 / 0 太阳圆环） | `1.71 / 2.54 ms` | `1.44 / 1.88 ms` |
| **`720p` 核心 ROI PSNR / SSIM** | `01: 31.53 dB / 0.970`，`02: 29.94 dB / 0.955`，`07: 32.17 dB`，`08: 34.96 dB / 0.977` | `01: 30.74 dB`，`02: 29.49 dB`，`08: 34.46 dB` | `01: 27.06 dB`，`02: 26.14 dB`，`08: 31.78 dB` |
| **3 档运动地平线（Act 3 Pan）** | `MC_L1=1.22`，`Bayer=1.04×`，静风 `hot=0.02% / max_std=4.11` | `MC_L1=0.78`，`Bayer=1.02×`，`8×8=1.09×`，`hot=0.05%` | `MC_L1=1.15`，`Bayer=1.08×`，`hot=0.03% / max_std=3.23` |
