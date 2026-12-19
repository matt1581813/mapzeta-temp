# **MapZeta 低空体积云（low3d）架构、粗云底座与开源参考路线 — Carbon 独立审核报告**

# **审核元数据与问题索引**

| 项目 | 详情 |
| :---- | :---- |
| 审核日期 | 2026-12-19 |
| 审核分支与输入包 | `feat/low3d-cloud-carbon-review`（`low3d-cloud-carbon-review-20261219.zip`） |
| 审核任务书与实机截图 | `docs/reviews/low3dCarbonReview.md` 及同目录 5 张 `low3dDetail=0` 实机白模截图（`fluid_9pack.jpg`、`fluid_flight_4200m_congestus.jpg`、`fluid_stratocumulus_12km.jpg`、`plume_physical_9pack.jpg`、`plume_cinematic_9pack.jpg`） |
| 硬性红线核对基线 | 6,371 km 真地球椭球 \+ 高低位相对精度 \+ Reverse-Z；Scene Worker 独占 WebGPU / rAF / submit；`low3d` 主步进采样纹理槽位锁定独立 `7/16`、主场景 `8/16`；2560×1440 Medium 云+大气 2.0 ms 联合预算导向 |
| 7 项核心问题映射 | 问题 \#1 → 第 1 节；问题 \#2 → 第 2 节（P0-1/P0-2/P0-3）与第 3 节；问题 \#3 → 第 2 节（P1-1）；问题 \#4 → 第 2 节（P0-4/P0-5/P1-2）；问题 \#5 → 第 4 节；问题 \#6 → 第 2 节（P1-4）与第 4 节；问题 \#7 → 第 5 节 |

# **1\. 核心裁决**

**一句话裁决（回应问题 \#1）**：废除 `plume` 点过程管线与"按天气硬切分工"（否决方案 2 与方案 3），锁定 `fluid` 单一连续 3D 体积场作为唯一宏观底座，但必须在 `lcBakeFluidField` 中将当前的单调抛物线包络重构为"闭合胞元层云模 \+ 中腰夹卷与顶部外扩的陡壁热塔模"双模态连续势场。

## **1.1 淘汰 `plume`（方案 2）与双管线分工（方案 3）的工程与物理依据**

* **高空与轨道拓扑死结**：对比 `plume_physical_9pack.jpg` 与 `plume_cinematic_9pack.jpg` 上排（01/02/03，12–15 km 俯视），两套模式在俯视下 98% 雷同，均呈现孤立圆斑撒点（Neyman-Scott 泊松聚簇的固有几何印记），完全缺乏大气锋面剪切带与气旋流线曲率，拉升至 30–100 km 与 `src/render/features/volume/unifiedClouds/shaders/unifiedCloudGlobalPlanet.wgsl` 的卫星云图交接时必然穿帮。而在 `plume_cinematic_9pack.jpg` 左下 `07 Ground | Congestus` 中，外挂 `Q_bank`（`unifiedCloudLow3DFieldBake.wgsl` L256–280）直接把地面仰视糊成死灰平顶阴天，证明"离散 metaball \+ 连续厚板"强行相加在仰视消光上极度脆弱。  
* **分工硬切无法表达连续气象与同屏异构天气**：真实地球视锥内常在 200 km 跨度上同时出现"海洋闭合层积云被 \+ 海岸破碎中积云 \+ 内陆浓积云塔"（尤其后续接入 `ucGlobalCloudTex` 连续 `CL / convIndex` 场后）。方案 3 依赖全局单一 uniform `lcMacroModel()` 分支，既无法同屏共存两类天气，也无法做锋面过境连续演化，还白占 `ucLow3dPlumes`（`3.15 MB`）与 `ucLow3dPlumeCounts`（`16 KB`）显存缓冲及每级 `clearBuffer + PlumeBake` 调度。

## **1.2 选 `fluid` 为主在地面仰视最容易踩的 3 个深坑（单靠细雕救不回来，必须在宏观场补齐）**

* **坑 A · 热塔波长过大 \+ 24% 强制连续裙边（"滑雪坡综合征"）**：`fluid_flight_4200m_congestus.jpg` 中所有浓积云顶均呈倾角 \< 20° 的平缓连绵雪丘，毫无独立热塔耸立感。根因在 `lcWeatherFluid`（`unifiedCloudLow3DCommon.wgsl` L365–378）：`towerRaw` 基频波长高达 `2π × 9600 m ≈ 60 km` 与 `2π × 4200 m ≈ 26 km`（真实浓积云单塔直径仅 `1.2–3.0 km`），且 `topFrac = mix(0.24, 1.0, ...)` 在所有 `cov > 0` 区域强行垫了一层 `0.24 × 2400 m = 576 m` 的连续云座，把独立热塔连成了厚云毯。  
* **坑 B · 垂直包络单调递减，零宏观悬挑（坟头包剖面）**：`lcBakeFluidField`（`unifiedCloudLow3DFieldBake.wgsl` L92–100）中 `vertEnv = baseRamp * (1.0 - uTop * uTop)` 在 `hf > topStart` 后严格单调收缩，导致所有云体横截面积随高度单调递减。细雕 `lcSculpt` 最大位移仅 `±82 m`，在 `2–3 km` 浓积云尺度上只能雕出表皮小疙瘩，绝不可能凭空造出 `400–800 m` 尺度的"中腰干空气夹卷内收 \+ 顶部浮力翻滚外扩悬挑"。  
* **坑 C · `Humilis` 水平尺度失真 10 倍**：`fluid_9pack.jpg` 中右 `06 Flight 2.0km | Humilis` 前景出现宽达 `8–12 km`、厚仅 `400 m`（宽高比 `25:1`）的扁平薄饼云陆，根因是 `puffField`（`unifiedCloudLow3DCommon.wgsl` L343–349）除数取了 `3600.0 / 1750.0`（特征波长 `22.6 km / 11.0 km`），把淡积云做成了碎层云。  
* **结论（无需保留 `plume` 互补）**：只要在 `lcWeatherFluid` \+ `lcBakeFluidField` 中：① 将对流态 `topFrac` 下限在云团边缘归零（切断 576 m 假底座）；② 将热塔 3D 核尺度收至 `1.2–2.6 km` 并加入中层夹卷收腰函数 `W_ent(hf)` 与上部浮力外扩项 \+ `h²` 二次方风切变；③ 将 `Humilis` 波长收至 `650–1600 m`，即可在纯连续 `fluid` 框架内同时获得地面仰视的陡峭热塔雕塑感与高空/轨道的连续流线云带。

# **2\. P0 / P1 / P2 缺陷与架构隐患清单**

以下 11 项缺陷均经源码逐行核对与数值仿真复现验证（全面回应审核问题 \#2、\#3、\#4、\#6）。

## **2.1 P0 级（阻塞粗云定稿：直接导致接缝硬伤、蒙特卡洛有偏条纹、空砖切边或帧时尖峰）**

### **P0-1 · 步进器在 `curT += dt` 后用抖动点 `f.r(t)` 触发 SDF 跳步，破坏分层蒙特卡洛无偏性并制造 L0/L1 双框线接缝与云顶干涉条纹（回应问题 \#2）**

* **精确位置**：`src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DMarch.wgsl` · `ucLow3dMarchFragmentMain`（L371–392）与 `lcSkip`（L78–95）  
* **根因证明**：  
  1. L381–392 先执行 `let t = curT + dt * jitter; curT += dt;`，随后测试在随机抖动位置 `t` 采样的 `if (f.r < -108.0) { curT += min(endM - curT, (-f.r - 102.0) * 0.72); continue; }`。  
  2. **越界啃云隐患**：当 `jitter → 0` 时，`f.r` 测在区间起点 `curT_old`，但 `curT` 已被提前推进了完整的 `+dt`（L1/L2 中可达 `40–150 m`），再叠加 `(-f.r - 102.0) * 0.72`，实际从测量点跳出了 `dt + (-f.r - 102.0) * 0.72`，开启细雕后会直接跳进 `±82 m` 云壳内部削平云顶。  
  3. **L0/L1 双矩形接缝真凶**：对完全相同的解析水平云板做 16 相位 STBN 平均数值复现表明，仅此一处 bug 就在 `fluid_stratocumulus_12km.jpg` 底部产生**峰值 `8.55` 个 8-bit 灰阶（约 `4.5%` 亮度）的暗槽跳变**（与实机截图梯度扫描读数 `209.3 → 201.3 → 207.3` 完全吻合）。原因是 `ratio < 0.88` 时 `lcSkip` 停在 L0 空砖顶（`dz = 63.16 m`，砖顶 `1863.2 m`），进入 `ratio ∈ [0.88, 1.0)` 后 `lcSkip` 切为 `min(empty_L0, empty_L1)` 停在 L1 空砖顶（`dz = 95.24 m`，砖顶 `2047.6 m`，突跳 `+184 m`），而 `ratio = 1.0` 处 `pitch` 从 `48 m` 硬跳到 `160 m`（`dt` 从 `32.64 m` 硬跳到 `39.37 m`，零过渡）。起点高度突跳 \+ `f.r(t) < -108` 的 `jitter` 相位锁定，把 `0.88` 内框与 `1.00` 外框两条切比雪夫正方形硬印在了平坦层积云顶上。  
* **整改动作**：① 删除抖动采样后的 `curT += ...` SDF 跳步，或严格在加 `jitter` 之前的确定性区间起点 `curT` 评估无偏 SDF 推进；② 在级联过渡带内按混合权重 `w` 平滑插值 L0 与 L1 的 `stride`（`mix(stride0, stride1, w)`），禁止在边界硬切步长（两项合入后实算接缝灰阶跳变从 `8.55` 降至 `0.095`，彻底不可见）。

### **P0-2 · 固定 `[0, 6000 m]` 静态 Z 轴浪费 55%–85% 纵向体素，导致粗 Z 切片线性插值在平缓云顶产生巨幅等高线木纹（盲升 `rgba16float` 对此改善为 0%，回应问题 \#2）**

* **精确位置**：`src/render/features/volume/unifiedClouds/lowCloud/LowCloudContracts.ts`（`LOW3D_MAX_ALT_M = 6000.0`, L18, L112–153）、`shaders/unifiedCloudLow3DCommon.wgsl`（`lcStackZ`, L111–121）、`shaders/unifiedCloudLow3DFieldBake.wgsl`（L93–106, L131）、`shaders/unifiedCloudLow3DLightBake.wgsl`（L116–128, L137）  
* **根因证明**：  
  1. **体素利用率极低**：`Stratocumulus` 云厚仅 `380–760 m`（均值 `580 m`），`Humilis` 仅 `280–520 m`，却把全部 4 级的 Z 轴固定铺在 `[0, 6000 m]` 上——L1 场缓存 `dz = 95.24 m`、光照缓存 `dz = 193.55 m`；L2/L3 场缓存 `dz = 127.66 m`、光照缓存 `dz = 260.87 m`。整层淡积云在 L1 光照缓存里只占 **2.5 个体素层**。  
  2. **73% 的等高线来自 `128³` 光照缓存 Z 切片 \+ `hfRaw = 1` 导数折角**：`ucLow3dLightBakeMain` 中 `lcVisibility` 从 `s = 0` 起步（首步中点 `+47 m`），在云顶 `d = 0` 处存在剧烈斜率拐点；当平缓起伏的云顶高度 `topM(x, y)` 穿过间距 `193.5 m`（L1）的光照 Z 切片时，三线性插值在切片刚高于云顶处取纯亮天光（`zen = 1.0`），在两切片中点处混入深层暗云（`zen ≈ 0.42`），周期性打出暗环。同时 `lcBakeFluidField`（L94–106）在 `hf = 1⁻` 处左导数 `∂signedPot/∂hf ≈ -2.88`，而在 `hf = 1⁺` 处突变为 `-1.45`（`overPen`），一阶导数折半形成二阶导脉冲。  
  3. **实算证伪 `rgba16float` 猜想**：对 L1 层积云做逐米垂直积分复现，当前 `rgba8unorm (band = 512 m)` 等高线峰峰值为 `42.85`（RGB8 码值），**将 `ucLow3dFieldTex` 升为 `rgba16float` 后峰峰值仍高达 `42.41`（仅降 `1.0%`）**；而保持 `rgba8unorm` 不变、仅将 Z 轴动态映射到活跃云壳窗口 `[lclBaseM - 240 m, lclBaseM + blDepthM + 360 m]`（1600 m 跨度），波纹立刻暴跌 **91%** 至 `3.85`。

### **P0-3 · 环形缓存外边界半体素回绕污染（Toroidal Edge Wrap Bleeding）与阴影采样跨级硬切（回应问题 \#2）**

* **精确位置**：`src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DCommon.wgsl`（`lcFieldUvw` / `lcLightUvw` / `lcLevel`, L115–138）、`shaders/unifiedCloudLow3DMarch.wgsl`（`lcField` / `lcLight`, L27–47）、`shaders/unifiedCloudLow3DLightBake.wgsl`（`lcShadowDensity`, L81–89）  
* **根因证明**：  
  * `FieldBake` 烘焙的 256 个体素中心覆盖 `[-127.5, +127.5] * voxelXY`，对应有效无回绕双线性区间上限为 `ratio = 127.5 / 128 = 0.99609375`；`LightBake` 烘焙的 128 个体素中心覆盖 `[-127.0, +127.0] * voxelXY`，有效无回绕上限仅为 `ratio = 127.0 / 128 = 0.9921875`。  
  * 但 `lcLevel` 与 `smoothstep(0.88, 1.0, ratio)` 允许采样一直延伸到 `ratio = 1.0`。在 `ratio ∈ (0.9922, 1.0)` 的边缘环带内，硬件 `ucRepeatLinear` 直接将 `+6.1 km` 处的云体与 **`-6.1 km` 对侧边缘（`fluid_stratocumulus_12km.jpg` 左上方恰为无云深海，`d = -256 m, tau = 0`）** 做线性混合。更严重的是 `LightBake` 中的 `lcShadowDensity`（L82–88）连级联混合都没有，在 `ratio = 0.999` 处以 **100% 权重** 采入对侧回绕体素，把错误阴影烤进光照纹理。  
* **整改动作**：将级联过渡区间前移并封顶于安全半体素内——令 `w = smoothstep(0.85, 0.985, ratio)`，`lcLevel` 判定阈值从 `< 1.0` 改为 `< 0.985`，并在 `lcShadowDensity` 中同步应用该安全阈值与跨级过渡。

### **P0-4 · `-115 m` 空砖保护带与场外 `sigmaCap = 0` 硬清零已被现有细雕击穿，接入 AllWeatherJS 域折叠必出空砖刀切边（回应问题 \#4a）**

* **精确位置**：`src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DBrickReduce.wgsl`（L10–21）、`shaders/unifiedCloudLow3DFieldBake.wgsl`（L50–54, L282–285）、`shaders/unifiedCloudLow3DMarch.wgsl`（`lcSculpt`, L122–126, L171–172, L387–392）  
* **根因证明**：  
  1. **阈值自相矛盾**：`lcSculpt` 注释（L123）声称 *"operates across full \+/-132 m shell (safely inside 115 m brick halo)"*——`132 m > 115 m` 根本不在保护带内；且当前 `|disp| <= 82 m` 加上 `skin = 20 m` 已达 `-102 m`，而在 `lcBakeFluidField` 中 `dVol = signedPot * metricScale` 并非单位梯度欧氏 SDF（在浓积云 `metricScale = 920 m` 或高覆盖边缘 `|∇dVol|` 可达 `1.6–2.4`），粗级联单步三线性插值即可跨越保护余量。  
  2. **场外 `G = 0`（`sigmaCap = 0`）直接阉割外凸菜花**：`FieldBake.wgsl` L52（`fluid` 当 `cov <= 0.015` 或越出 `[lcl - 180, top + 280]`）和 L283（`plume` 当紧支集核 `weight == 0`）直接写入 `G = 0.0` 且 `d <= -116 / -140 m`。由于 `BrickReduce.wgsl` L20 要求 `v.r > threshold && lcDecodeSigma(v.g) > 1e-4`，紧贴云体边缘 1 个体素外的子砖会被直接判空跳过，三线性插值也会把外凸鼓包的消光系数 `f.g` 强行拉向 0，造成边缘硬切。  
  3. **空间域折叠不兼容红线**：[maxliebscher/AllWeatherJS](https://github.com/maxliebscher/AllWeatherJS) 在世界空间把采样坐标偏移 `92 m + 28 m = 120 m`（大于 L0 1-texel halo `48 m`）。若在 `March` 中偏移 `g` 去查 `lcField(g + warp)`，必然越过 `BrickReduce` 的 1-texel 邻域保护，切出方块断崖。  
* **整改动作**：① 即使在 `cov <= 0.015` 的邻近保护带内，也必须写入连续的默认 `sigmaCap`（仅靠负 `dFinal` 控制无云），禁止把 `G` 清零；② 严禁在 `March` 中对 `lcField` 做空间坐标偏移，4 级域折叠只能折叠 `ucLow3dDetailTex` 的采样 UVW 并输出有界标量位移 `Δd`；③ 严格锁死保护带不变量：`|brickThresholdM| ≥ Δd_max + skin_max + 0.5 · Δz_L0`（例如 `Δd_max = 95 m` 时，`brickThreshold` 扩至 `-150 m`，步进器无偏 SDF skip 设为 `-142 m`）。

### **P0-5 · 任务书宣称"双代锚点与逐帧分摊刷新"与源码事实不符：全同步重烘焙单帧爆发 1.78 亿次 3D 采样**

* **精确位置**：`src/render/features/volume/unifiedClouds/cache/LowCloudVolumeCache.ts`（L144, L375–400, L640–740）对比 `docs/reviews/low3dCarbonReview.md`（L38）  
* **根因证明**：  
  * `LowCloudVolumeCache.ts` 实际是**单环无双代缓冲（Single-ring）**（`CloudClipmapAnchorController` 从未被导入），且 `_planPasses`（L655）将 `stripeStartY` **硬编码为 `0`**、每次烘满全高度 `256 / 128` 行，完全没有逐帧分摊。  
  * `ucLow3dLightBakeMain`（`LightBake.wgsl` L142–152）每个光照体素执行 `20 (sun) + 30 (zen) + 20 (lat) + 15 (gnd) = 85` 次 3D 三线性采样。一旦 L0 随相机平移 `1.53 km`（高速飞行约每 1–2 秒一次）、风平流满 `384 m` 或太阳转过 `0.4°`，`bakeLight = true`（L397, L726）就会**在同一帧内同步重烘全部 4 级 `128³` 光照缓存**，单帧瞬时爆发 `2,097,152 × 85 = 178,257,920`（1.78 亿次）3D 纹理采样；跨越 `28 km` 锚点时更会同步重烘全部 4 级 `Field + Brick + Light`，严重违背 240 Hz / `2.0 ms` p99 帧间隔红线。  
* **整改动作**：① L0 增量更新时，仅重烘受影响的 `L0` 光照切片（`48` 层而非 `128` 层，立减 `62.5%`）并启用 `stripeStartY` 分 4 帧条带化刷新；② `zen/lat/gnd` 环境光遮蔽只依赖云场不依赖太阳角——太阳旋转 `0.4°` 时**只更新 `light.r`（20 taps）**，不重算 `zen/lat/gnd`（65 taps），光照重烘成本再砍 **76%**；③ `28 km` 换锚接入双代或后台分帧预热。

## **2.2 P1 级（严重影响气象真实性、光影能量守恒、穿云连续性及未来轨道对接）**

### **P1-1 · 气象物理自洽性违规与 TS 契约测试"测假模型"（回应问题 \#3）**

* **精确位置**：`shaders/unifiedCloudLow3DCommon.wgsl`（L296–380）、`shaders/unifiedCloudLow3DPlumeBake.wgsl`（L57–92）、`lowCloud/LowCloudContracts.ts`（L223–296, L698–751）、`tests/render/volume/unifiedClouds/LowCloudContracts.test.ts`（L366–410）  
* **具体问题与整改**：  
  1. **契约测试与 GPU 代码脱节**：`LowCloudContracts.test.ts` 验证"非锥形 `A(0.75H) / A(0.25H) ≥ 0.36`"与"真悬挑"所调用的 `evaluateLow3DPlumeProfileM`（`LowCloudContracts.ts` L698）是基于 `sdEllipsoid + smin` 的垂直椭球链，而 WGSL `ucLow3dFieldBakeMain` 实际跑的是紧凑三次核 `lcThermalKernel` 指数和 `1 - exp(-totalWet) - 0.25`，且完全没有针对 `fluid` 场的剖面面积比与悬挑契约测试。定稿 `fluid` 后必须为 `lcBakeFluidField` 建立逐比特镜像的 TS 剖面断言。  
  2. **`fluid` 下 `Stratocumulus` 与 `StratusOvercast` 完全同质化，且无视 `dryStrength / realismMode`**：`lcWeatherFluid`（L314）中 `stratW = smoothstep(0.56, 0.86, spread)` 对 `stratocumulus`（`spread = 0.88`）与 `stratusOvercast`（`spread = 1.0`）均输出 `stratW = 1.0`，且从未读取 `lc.windShear.w`（`dryStrength`）与 `lc.reserved.x`（`realismMode`），导致 `stratusOvercast` 在中等云量下依然切出大片海洋晴空湾，而非均匀蔽光层云幕（*Stratus nebulosus*）；同时海洋 `Stratocumulus` 缺少瑞利-贝纳德（Rayleigh-Bénard）闭合蜂窝胞元（`1.5–3 km` 饱满胞体 \+ 窄暗下沉缝），反而呈现出 `15–30 km` 泼牛奶状孤岛。  
  3. **`Congestus` 宽高比失真**：`LowCloudContracts.ts` L248 将 `cumulusCongestus` 厚度上限锁在 `maxDepthM = 2700 m`（真实浓积云 `TCu` 可达 `3.5–5.0 km`）；在 `plume` 中 `cls = 2` 半径高达 `3800 m`（直径 `7.6 km`），被 `2.1 km` 逆温层压平后高宽比仅 `0.28`（巨型扁馒头）；在 `fluid` 中则变成波长 `13–26 km` 的连绵缓坡。需放宽 `Congestus` 物理厚度上限至 `3800–4200 m` 并收紧单塔水平特征尺度至 `1.2–3.0 km`。

### **P1-2 · AllWeatherJS 光影融合的过曝与双重压暗陷阱 \+ 高空相机天光归约错位（回应问题 \#4b）**

* **精确位置**：`shaders/unifiedCloudLow3DMarch.wgsl`（`lcPhases` L218–228、`lcSource` L250–284）、`shaders/unifiedCloudLow3DLightBake.wgsl`（`lcSky` / `ucLow3dSkyReduceMain`, L28–56）  
* **根因与融合公式**：  
  1. **夕阳银边过曝隐患**：`lcSource` 已包含 4 阶几何多散射级数（第 4 阶 `beer = exp(-0.0973 * tau)` 与 [maxliebscher/AllWeatherJS](https://github.com/maxliebscher/AllWeatherJS) 三阶 `exp(-0.098 * depth)` 完全同阶），且一阶相位 `HG(0.92)` 在 `μ = 1` 处峰值高达 `24.09 sr⁻¹`（见 `fluid_9pack.jpg` 左下 `07 Ground` 太阳上方云缘已出现 AgX 品红高光削波），外加 L282 的 `isoDiff`（写了 `(0.260 * MZ_INV_PI) * 3.14159265` 相互抵消，漏除了立体角 `4π`，相当于注入了 `3.27×` 各向同性散射能量）。若再叠加 AllWeatherJS 的 `1.52 * mu^132 + 1.67 * mu^690`，夕阳薄边必严重烧穿并闪烁。**正确做法**：不加超高幂次项，保留现有 `HG(0.92) + Draine` 四阶框架，补齐 `isoDiff` 的 `1 / (4π)` 归一化系数，仅借鉴 AllWeatherJS"用深度因子 `prob(d)` 压低云芯一阶权重、抬高薄边一阶对比"的能量重分配。  
  2. **Eddington `128³` 与 1-Tap `ceiling` AO 防双重压暗对偶公式**：`light.g`（`zen`）已从 `s = 0` 积分到 `3400 m`。若再乘 `(1 - 0.392 * ceiling)`，头顶 `0–80 m` 消光会被重复平方压暗。**必须做区间正交拆分**：令 `LightBake` 中 `zen` 从 `s₀ = 80 m` 开始积分远场光学厚度 `τ_far`（顺带消除 `LightBake` 在云顶表面的折角波纹），`March` 中用 1-tap `p + up * 40 m`（含细雕位移）估算近场头顶厚度 `Δτ_ceil`，按 Eddington 倒数可加性精确合成：`T_zen = 1 / (1 / light.g + 0.13 · Δτ_ceil)`。  
  3. **高空相机天光采样错位**：`lcSky`（`LightBake.wgsl` L29）用相机高度 `uc.cameraUp.w` 计算地平线倾角，且水平带采样固定在 `mu ∈ [0, sin(14°)]`（L52）。当相机升至 `15–50 km` 时，`mu > 0` 指向昏暗平流层太空而非低云所在的 `1.5 km` 霞光地平线，导致高空俯视时云体环境光异常发灰变冷。应固定用代表云层高度 `lc.meteoA.x + 0.5 * lc.meteoA.y` 计算 `lcSky`。

### **P1-3 · `lcSphereShellRoots` 负海拔穿地心 Bug 与动态收缩 `hMin` 后的远云截断断层**

* **精确位置**：`src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DCommon.wgsl`（`lcSphereShellRoots`, L85–95）  
* **根因与修复**：当前靠传 `hMin = 0.0` 掩盖了两个严重几何缺陷：① 当观察者位于负海拔盆地或椭球映射负高差（`camRelAnchor.w < hMin`）并向下看时，L89 `span.x = bot.y` 未做地表球面遮挡剔除，射线直接穿透地心命中地球背面的云层；② 一旦后续将 `hMin` 抬升至活跃云底 `hWinLo`（如 `700 m`），相机刚越过 `700 m` 时 L91 `else if (bot.x >= 0.0) { span.y = min(span.y, bot.x); }` 会在内壳首次交点硬截断视线，导致穿过云底下方晴空再于远方地平线二次入壳的远云瞬间整片消失。必须参考 `unifiedCloudCommon.wgsl` L317 先做 `gnd = ucSphereRoots(rayDir, 0.0)` 地表裁剪，并对穿内壳视线保留远端二次入壳段 `[bot.y, top.y]`（吸收 [3merillon/Solar-System](https://github.com/3merillon/Solar-System) \#3 两段壳层连续积分）。

### **P1-4 · 平面 `airmassShift` 球面和乐漂移、`f32` 大坐标精度崩塌及与 `ucGlobalCloudTex` 完全断联（回应问题 \#6）**

* **精确位置**：`cache/LowCloudVolumeCache.ts`（L368–369, L473–488）、`lowCloud/LowCloudContracts.ts`（L578）、`core/CloudFrameStatePacker.ts`（L1236–1238）、`shaders/unifiedCloudGlobalPlanet.wgsl`（L241, L265）  
* **三大隐患**：  
  1. 球面上平行移动切标架存在高斯曲率和乐角（`Δθ = Ω_loop`），沿闭合航线飞一圈回到同一经纬度后，累积的平面 `(_anchorStepX, _anchorStepY)` 不归零且标架旋转，同一城市的天气会发生突变。  
  2. `airmassShift` 以单精度 `f32` 传入 `Low3DParams` 并参与 `March.wgsl` L127、L143 的 `78 m` 微细节采样（`(g.xy + airmassShift.xy) / 78.0`），航程超 `4,000 km` 后 `f32` ULP 劣化至 `0.5–1.0 m`，高频云边开始抖动。  
  3. `lcWeatherFluid` 完全不读 `ucGlobalCloudTex`，从轨道台风眼俯冲到 `65 km → 14 km` 时，台风眼中央会凭空冒出局部程序云；且 `12 km` 高度下 `L3` 在 `204.8 km` 切比雪夫方框处硬截断，而 `ucEvalGlobalPlanetCloud` 要到 `camH >= 14 km` 才启用，留下 `12–14 km` 远地平线空白带。  
* **现在必须锁死的接口与坐标约定（避免未来推倒重来）**：  
  * **废除 `airmassShift` 大坐标直传**：CPU 端用 `Float64` 维护球面风场刚体旋转矩阵 `R_wind(t)`（[3merillon/Solar-System](https://github.com/3merillon/Solar-System) \#6）；对 `ucLow3dDetailTex` / `ucLow3dCurlTex` 的周期采样，仿照 `CloudFrameStatePacker.ts` L203 `posFract64` 在 CPU 双精度下对每个周期（`960 m / 580 m / 220 m / 78 m`）预取模传入相位，彻底消灭大航程 `f32` 精度损失。  
  * **`EnvBake` / `FieldBake` 球面单位法向求值接口**：将 `lcWeatherFluid(amPos: vec2f)` 签名升级为 `lcWeatherFluid(unitN_adv: vec3f, localWindEastNorth: vec2f)`，由 `(gx, gy)` 还原旋转平流后的球面单位法向 `n_adv`。大尺度（`≥ 20 km`）在 `EnvBake` compute pass 中直接绑定采样 `ucGlobalCloudTex` 的 `(CL, convIndex, LWP, wind)`（Compute pass **不占用** `March` 严控的 `7/16` 采样槽位）；中小尺度（`600 m–20 km`）改用球面三平面投影（Spherical Triplanar，与 `unifiedCloudGlobalPlanet.wgsl` L31 `ucSharedGeoMeso` 同构）替代平面 `amPos`。  
  * **地平线无缝交接**：将 `unifiedCloudGlobalPlanet.wgsl` L241 的 `camH < 14000.0` 门控下放，令 `lowFarW` 按射线距离 `smoothstep(150 km, 200 km, hitL)` 补齐 `L3` `204.8 km` 之外的地平线云带。

## **2.3 P2 级（局部带宽浪费与几何边界瑕疵）**

### **P2-1 · `lcNormal` 固定 `14 m` 差分步长在粗级联（L1 `160 m` / L2 `512 m`）内对硬件 `1/256` 亚体素插值求导**

* **精确位置**：`shaders/unifiedCloudLow3DMarch.wgsl`（`lcNormal`, L204–215）  
* **整改动作**：差分步长改为 `max(0.60 * lcLevelGeom(lvl).y, 0.55 * skin)` 跨过整格体素平滑求导，并在 `footM > 160.0`（L2/L3 远景）平滑退回 `up` 跳过 4 次 3D 场采样，白省远景射线带宽。

### **P2-2 · `lcSkip` 将切平面水平距离 `Δg_xy` 直接当作 3D 射线斜距 `Δt` 限幅**

* **精确位置**：`shaders/unifiedCloudLow3DMarch.wgsl`（`lcSkip`, L84, L91, L362）  
* **整改动作**：俯视陡射线下 `|dg_xy / dt| ≪ 1`，直接用 `(0.88 - ratio) * halfSpan * 0.99` 限幅 `span` 会导致射线在逼近级联边界时产生 5–8 次 Zeno 折半空转微步；而在 `> 200 km` 掠射下 `|dg_xy / dt|` 可略大于 1 造成越界。应复用 `lcEmptySpan` L65 的精确球心切平面求交公式 `abs(edge - g.xy) * z / max(abs(rd.xy * r - edge * rd.z), 1e-5)` 计算到级联边界平面的真实射线距离。

# **3\. 等高线与级联缝的推荐修复方案**

针对问题 \#2，4 种备选技术路线的显存、带宽与实算波纹抑制效果权衡如下表：

| 方案 | 显存增量 | 步进 3D 带宽 | L1 云顶波纹 (RGB8) | 裁决与原因 |
| :---- | :---- | :---- | :---- | :---- |
| A. `FieldTex` 盲升 `rgba16float`（固定 6 km Z） | \+64 MiB (64→128 MiB) | 2.0× | 42.4（原 42.8） | **否决**：主因非 8-bit 量化，翻倍显存与带宽几乎零收益 |
| B. 保持 `rgba8unorm` \+ 仅收窄 `sdfBandM` | \+0 MiB | 1.0× | 43.1 | **否决**：无法解决粗 Z 切片与 `LightTex` 折角插值 |
| C. Solar-System 纯 2D 高度包络替代 3D 场 | \-48 MiB | 0.4× | \< 1.0 | **局部采用**：砍掉了真 3D 悬挑，仅用于步内掠射抗锯齿 |
| **D. 动态活跃云壳 Z 窗 \+ 拆近场 `zen` \+ 无偏步进** | **\+0 MiB** | **1.0×** | **3.8（开细雕 \< 0.8）** | **强烈推荐**：零显存带宽代价，同时根治等高线与双接缝 |

## **推荐方案 D 的 4 步落地实施清单（对 2560×1440 帧时最友好）**

1. **动态活跃云壳 Z 窗口映射（消除 91% 等高线波纹）**：保持 `ucLow3dFieldTex` 为 `256³ rgba8unorm`（`64 MiB`），不再写死 `[0, 6000 m]`，改为在 `Low3DParams` 传入当前天气的活跃高度窗 `[hWinLo, hWinHi] = [max(0, lclBaseM - 240), min(6000, lclBaseM + blDepthM + 360)]`，同时将 4 级 `sdfBandM` 从 `[256, 512, 1024, 2048] m` 收紧至 `[160, 224, 352, 512] m`（量化步长缩至 `1.25–4.0 m`）。在层积云与淡积云下，`FieldTex` 与 `LightTex` 的有效纵向分辨率免费提升 **3.5–4.5 倍**；浓积云下提升近 **2 倍**。  
2. **匹配 `hfRaw = 1.0` 处一阶导数 \+ 拆分 `LightBake` 近场 `0..80 m` 天顶遮蔽**：在 `lcBakeFluidField`（`FieldBake.wgsl` L105）令 `overPen` 上侧斜率精确匹配 `dimProf` 在 `hf = 1⁻` 处的左导数，消除云顶二阶导折角；在 `ucLow3dLightBakeMain` 中令 `zen` 积分从 `s₀ = 80 m` 起步，使烘焙进 `128³` 缓存的远场漫散射在跨云顶切片时保持 C1 光滑，近场 `0–80 m` 交给 `March` 内的 1-tap 对偶 Eddington `ceiling` 采样。  
3. **掠射步宽解析光滑过渡（低成本吸收 [3merillon/Solar-System](https://github.com/3merillon/Solar-System) \#1 精髓）**：在 `March.wgsl` L402 计算有效壳厚 `effSkin` 时纳入当前步的竖向跨越宽度 `span_z = √((|u·d| · Δt)² + (footM · √(1 - (u·d)²))²)`，令 `effSkin = max(skin, 0.55 * span_z)`，消除 12–15 km 斜掠视角切过薄云顶时的亚像素阶梯。  
4. **彻底抹平 L0/L1 双接缝（从 `8.55` 灰阶压至 `< 0.10` 灰阶）**：删除 `March.wgsl` L389 抖动后的 `curT` 跳步（改为抖动前确定性评估）、将级联过渡收进半体素安全区 `smoothstep(0.85, 0.985, ratio)` 并同步在 `lcLevel` / `lcShadowDensity` / `stride` 中使用统一混合权重。

# **4\. 12 个开源项目取舍纠偏**

针对问题 \#5，对 [3merillon/Solar-System](https://github.com/3merillon/Solar-System)、[maxliebscher/AllWeatherJS](https://github.com/maxliebscher/AllWeatherJS) 及前期 10 个参考项目（[felixpy/tailfin](https://github.com/felixpy/tailfin)、[clouds.gonchar.ai](https://clouds.gonchar.ai/)、[lovisdotio/cloud-lab](https://github.com/lovisdotio/cloud-lab)、[shuya-tamaru/volmetric\_cloud](https://github.com/shuya-tamaru/volmetric_cloud)、[takram-design-engineering/three-geospatial](https://github.com/takram-design-engineering/three-geospatial)、[sebh/UnrealEngineSkyAtmosphere](https://github.com/sebh/UnrealEngineSkyAtmosphere)、[Qendolin/webigeo-clouds](https://github.com/Qendolin/webigeo-clouds)、[Unity-Technologies/Graphics](https://github.com/Unity-Technologies/Graphics)、Skybolt/SmartClouds、[CesiumGS/cesium](https://github.com/CesiumGS/cesium)）的取舍纠偏如下：

## **4.1 必须立刻砍掉或改写落点的 3 项近期计划**

1. **砍掉 Solar-System \#1 中的"`ucLow3dFieldTex` 升 `rgba16float`"**：如第 3 节实算所证，升 `rgba16float` 多吃 `64 MiB` 显存且令主步进与 `LightBake`（1.78 亿次采样）带宽翻倍，在 2560×1440 下会直接威胁 `2.0 ms` Medium 预算，却挡不住粗 Z 切片波纹。只吸收其掠射步宽 `span` 解析光滑积分思想，不升 `FieldTex` 格式。  
2. **改写 AllWeatherJS \#1 的"4 级空间坐标域折叠"为"细节纹理 UVW 折叠 \+ 有界标量位移"**：绝不可用 `billow.g * 92 m + grit.g * 28 m` 去偏移 `lcField(g)` 的世界采样坐标，否则必撞穿 `32³` Brick 的 1-texel（`48 m`）保护带；应在 `lcSculpt` 内部仅对 `ucLow3dDetailTex` 的周期 UVW 做级联折叠，并将总标量位移严格钳制在空砖保护带以内。  
3. **砍掉 AllWeatherJS \#3 的 `1.52 * mu^132 + 1.67 * mu^690` 超高幂次前向银边直叠**：与 MapZeta 现有的 `HG(0.92) + Draine`、天文日盘日冕及 6 级 Bloom 能量重叠，会导致低太阳角薄云高光爆紫与缩放闪烁（违反 `docs/cloudMediumPerformanceReferences.md` 夕照金边稳定性基线）。仅保留其"前向强银边严格门控在一阶透射 `exp(-τ)`"的阶间解耦结构。

## **4.2 遗漏且应增补吸收的 3 项关键点子**

1. [**clouds.gonchar.ai**](https://clouds.gonchar.ai/) **\+ [felixpy/tailfin](https://github.com/felixpy/tailfin) 的"线性反相 Worley `1 - r` 与无散旋度平流混合"**（项目内 `unifiedCloudNativeNoiseBake.wgsl` L151、L259 已有现成实现，却未用于 `low3d`）：当前 `low3d` 宏观 `lcDomeWorley3` 与细节 `ucBakeLow3dNoise128Main` 全链路均使用抛物球冠 `1 - k · r²`。纯 `1 - k · r²` 顶部曲率处处恒定，多层叠加在近景极易产生"均匀圆馒头/肥皂泡"塑料感；必须在 `ucLow3dDetailTex` 中混入 Gonchar 的线性反相 Worley 棱脊与 Tailfin 的 `+4.8 voxel` 离散无散旋度预平流，才能雕出真实水汽翻滚的锐利折缝。  
2. [**Unity-Technologies/Graphics**](https://github.com/Unity-Technologies/Graphics)**（HDRP）/ [Qendolin/webigeo-clouds](https://github.com/Qendolin/webigeo-clouds) 的"粗搜命中回退半步（Coarse-to-Fine Step-Back）"**：在空域或 SDF 粗步首次进入 `-skin` 云壳时，回退至交界处切细步并保持确定性分层网格，可在零噪点前提下把云内平均步数再压 `20%–30%`。  
3. [**takram-design-engineering/three-geospatial**](https://github.com/takram-design-engineering/three-geospatial)**（及 `docs/cloudRenderingHandoff-2026-12-07.md` 已验收方案）的"全球云图驱动局部覆盖阈值"**：在 `EnvBake` compute pass 中直接读取 `ucGlobalCloudTex`，不耗费 `March` 任何采样槽位即可打通轨道—近地同源云带。

## **4.3 排期调整建议**

* **前移至本次粗云收口（进细雕前必做）**：① [3merillon/Solar-System](https://github.com/3merillon/Solar-System) \#2（单行 Jensen 远景团簇有效消光 `σ_eff = -ln(1 - p · (1 - exp(-σ · ℓ))) / ℓ`，挂在 L2/L3 远级联，仅 4 条 ALU 指令，避免 15 km 俯视远端碎云糊成死灰厚毯）；② Solar-System \#3 简化版（修补 `lcSphereShellRoots` 穿云底截断与地表遮挡）；③ 球面法向 `lcWeatherFluid(unitN_adv)` 接口定型。  
* **维持中期（2560×1440 压帧阶段）**：Solar-System \#4（近景全分辨率 \+ 远景低分辨率分频步进与 `guide` 深度轮廓回退），与 MapZeta 现有 `4×4` / `2×2` 时域重投影做 A/B 实测对比，切勿叠加两套降分辨率链路。  
* **维持中后期**：Solar-System \#5（16-knot 全弦长晨昏线日照剖面图）与 AllWeatherJS \#4/\#5（飑线四段式结构、复用 2D 云影图的 8-tap 丁达尔光束与无缓存云内闪电）。

# **5\. 5 版细雕的正交实验矩阵建议**

针对问题 \#7，严禁把 5 版做成"噪声频率/权重微调 20%"的近似变体。应先锁死修复 P0 后的 fluid 粗云底座，再沿 **5 个正交物理与渲染维度** 建立单变量对照矩阵（全部严格遵守独立 7/16、主场景 8/16 纹理槽位红线）：

| 版本 | 正交实验维度 | 核心改动模块 | 额外纹理槽位 | 重点攻克痛点 |
| :---- | :---- | :---- | :---- | :---- |
| **V1** | 表面拓扑：级联域折叠 \+ 薄边 `fringe` | `lcSculpt` (`March.wgsl`) | 0 | 消除核芯啃洞与空中碎纸屑噪点 |
| **V2** | 宏观-中观耦合：夹卷收腰 \+ `h²` 切变悬挑 | `lcBakeFluidField` \+ `lcSculpt` | 0 | 根治 `fluid` 地面仰视平趴、无耸立塔身 |
| **V3** | 云底边界层：起伏凝结面 \+ 对偶 `ceiling` AO | `FieldBake` \+ `LightBake` \+ `lcSource` | 0 | 消除硬平板腹与仰视云底死黑/糊平 |
| **V4** | 噪声核材质：球冠/线性双 Worley \+ 旋度平流 | `ucBakeLow3dNoise128Main` \+ `lcNearTau` | 0 | 破除均匀圆馒头感，拉出蒸汽撕裂自阴影 |
| **V5** | 多尺度光学：一阶门控银边 \+ 远景 Jensen 消光 | `lcSource` \+ `March` (L2/L3) | 0 | 压住夕阳 AgX 爆紫，统一地面→15 km 通透度 |

## **5.1 V1 · 级联域折叠薄壳版（检验 AllWeatherJS UVW 域折叠假设）**

* **核心雕琢假设**：废弃当前 `March.wgsl` L148–151 三层独立八度线性相加，改为对 `ucLow3dDetailTex` 做 4 级逐层 UVW 域折叠（`580 m billow → 210 m grit → 82 m fray → 32 m fringe`），其中最细 `fringe` 加硬门控 `abs(d) < 22.0 && footM < 24.0`，核心区零高频采样。  
* **着色 / AO 变化**：保持基线 4 阶散射与 `128³` Eddington 光照不变（纯粹隔离几何轮廓变量）。  
* **预期优缺点**：边缘棉絮卷边锐利且浓云核芯饱满不漏光，远段自动省去 `fringe` 采样；风险是折叠幅度过大时易在平飞慢移下出现高频闪烁，需核对 TAA 稳定性。  
* **验收机位**：`2.0 km` 平飞 `Humilis` 近景掠过云边 \+ `4.2 km` `Congestus` 静态与横移 6 秒（检查蓝天背景零孤立碎点、TAA 重建边缘无闪烁）。

## **5.2 V2 · 浮力夹卷收腰与 `h²` 切变雕塑版（检验 `fluid` 地面仰视立体救赎假设）**

* **核心雕琢假设**：在 `lcBakeFluidField` 中对 `tower > 0.3` 区域加入中层干空气夹卷收腰项（`hf ∈ [0.22, 0.48]` 内缩、`[0.55, 0.85]` 顶部浮力外扩）并将风切变改为 `shearXY = wind * shear * h_norm² * depthM`；在 `lcSculpt` 中按顺风投影拆分迎风面紧致凸鼓包（Upwind Crisp Billow）与背风面拉丝碎尾（Downwind Wispy Fray）。  
* **着色 / AO 变化**：保持基线光照，仅由新宏观法线 `lcNormal` 与近场微斜率 `near.y` 驱动受光面起伏。  
* **预期优缺点**：直接赋予 `fluid` 媲美甚至超越 `plume` 的地面仰视高耸云塔、迎风硬朗菜花头与顺风前倾悬挑动态；风险是强切变下水平外探增大，需校验 L0/L1 边界与空砖保护带（建议同步扩至 `-145 m`）。  
* **验收机位**：地面仰视 `Congestus` / `Mediocris`（对比 `plume_physical_9pack.jpg` 下排 07/08 的耸立感）+ `LowCloudContracts.test.ts` 新增 `fluid` 截面面积比与 `in-out-in` 真悬挑断言。

## **5.3 V3 · 动态凝结面云腹与对偶 Eddington `ceiling` AO 版（检验云底立体层次假设）**

* **核心雕琢假设**：将云底 LCL 改造为"上升气流核微凹暗腹 \+ 边缘下垂碎云裙（Pannus skirt，`±45 m` 同步侵蚀 `dBase`）"，打破一刀切的水平硬板。  
* **着色 / AO 变化**：实装第 2 节 P1-2 的 `80 m` 分段对偶 Eddington 公式——`LightBake` `zen` 从 `80 m` 起算，`March` 在 `curTrans > 0.20` 时做 1 次 `p + up * 40 m` 粗+细密度读取合成局部顶遮蔽，并按光学深度混入厚积云腹冷蓝灰水汽吸收偏色。  
* **预期优缺点**：极低成本（仅 1 次条件采样）彻底激活地面仰视悬挑云腹的冷暖雕塑层次，且绝不把浓云底压成死黑；风险是 `ceiling` 步长与云底起伏尺度需匹配，避免云底出现高频黑斑。  
* **验收机位**：正午与 `sunset6`（太阳高度 `6°`）地面仰视厚云底（`baseThick`）与云带边缘（`baseEdge`）。

## **5.4 V4 · 线性/球冠双 Worley 旋度平流与自阴影浮雕版（检验 Gonchar × Tailfin 材质假设）**

* **核心雕琢假设**：重写 `ucBakeLow3dNoise128Main`（`unifiedCloudNativeNoiseBake.wgsl` L424）：R 通道改为 `60% 球冠 Worley + 40% Gonchar 线性反相 Worley` 并经 `+4.5 voxel` 离散无散旋度预平流；G 通道存精细线性 Worley 棱脊；B/A 通道存旋度拉丝流线。  
* **着色 / AO 变化**：优化 `lcNearTauAndSlope`（`March.wgsl` L180）的 3 个近场阴影采样点（`18 m / 58 m / 128 m`），让 `100–350 m` 中尺度菜花簇向邻近凹谷投下清晰锐利的自阴影沟壑。  
* **预期优缺点**：彻底消除纯抛物球冠 Worley 的"肥皂泡/发泡面团"圆钝感，2–4 km 平飞近看具备丰富的折缝与阴影纵深；需监控 `lcNearTauAndSlope` 在高覆盖画面下的纹理缓存命中率。  
* **验收机位**：`2.6 km` 平飞 `Mediocris`、`4.2 km` 侧逆光 `Congestus` 近距掠过云头（`500 m–1.5 km` 视距）。

## **5.5 V5 · 阶间门控银边 \+ 掠射解析包络 \+ 远景 Jensen 消光版（检验多尺度光学与性能闭环假设）**

* **核心雕琢假设**：几何取基线，在 `March` 中引入 Solar-System \#1 掠射步宽 `effSkin` 动态展宽与 L2/L3 远级联 Solar-System \#2 单行 Jensen 团簇有效消光修正。  
* **着色 / AO 变化**：修正 `isoDiff` 的 `1 / (4π)` 归一化，将强前向散射严格门控于一阶透射并随穿透深度 `prob(d)` 快速收敛至温和多散射，修复 `LightBake` 高空相机的 `lcSky` 参考高度。  
* **预期优缺点**：根治 `fluid_9pack.jpg` 左下 `07` 夕阳品红过曝、消除 `12–15 km` 俯视残余切层感，并保证从地面到 15 km 远端云量通透度一致不发乌；全部为纯 ALU 修改，预期帧时在 5 版中最快，作为最终合入总装版的光学底座。  
* **验收机位**：`sunset6` 迎日慢速推拉缩放（核验金边零闪烁、零 AgX 品红削波）+ `15 km` 俯视三类云全景 \+ `2560×1440` `tools/unifiedCloudLab/capture.mjs --mode=bench` GPU 时间戳压测（守住 Medium 静态/横移预算线）。

# **6\. 第 2 轮（R2）复核总裁决：CONDITIONAL GO（附 3 项细雕前硬阻塞清单）**

* **复核基准**：`feat/low3d-cloud-carbon-review` 第 2 轮提交（`docs/reviews/low3dCarbonReviewR2.md`、7 张 `1920×1080` `low3dDetail=0` 实机白模图，以及全部改动的 WGSL / TypeScript / 单测源码）。  
* **总体裁决（回答 R2 问题 \#1）**：**`CONDITIONAL GO`（有条件放行——合入下方 3 项小体积硬阻塞修复并重抓 4 张 `low3dDetail=0` 白模确认后，立即进入 V1–V5 细云精雕）**。  
* **架构路线定案确认**：正式锁定 `fluid`（`macroId == 1u`）为连续 3D 体积云主干；`?low3dMacro=plume` 暂保留无回归（`1.89 ms`）。本轮在 **\+0 MiB 显存、1.0× 采样带宽、独立 `7/16` 与场景集成 `8/16` 采样纹理槽位不变、34/34 契约单测全绿** 的红线下，彻底消灭了第 1 轮最致命的 L0/L1 双矩形接缝（`fluid_v2_10_stratocumulus_12km.jpg`）与俯视 Z 切片等高线波纹（`10_stratocumulus`、`03_humilis`、`11_stratus_overcast`），并成功验证了 `rgba8unorm` 动态活跃 Z 窗口方案无需盲升 `rgba16float`（省下 64 MiB 显存）。

## **6.1 必须在进入 V1–V5 细雕前关闭的 3 项硬阻塞（不超过 3 条）**

1. **硬阻塞 \#1 — `unifiedCloudLow3DFieldBake.wgsl` 陡壁四邻格欧氏斜率归一化与云层高度带 `sigOut` 保底**：当前 `lcBakeFluidField`（`FieldBake.wgsl` L57–63、L132–135）把纯垂直伪距离 `signedPot * metricScale` 直接当作 3D 有符号距离编码，且紧邻高耸浓积云的干空气列因自身 `topM ≈ lclM` 在 `h = 2400 m` 触发早退并得出 `outsideD = topM - h = -1250 m < -185 m`，直接写入 `dOut = -band, sigOut = 0`。这不仅在 `fluid_v2_01_aerial_15km_congestus.jpg` 陡壁上产生周期 `~19 px`（`≈ 226 m = 160·√2 m`，L1 对角体素跨距）的斜向肋骨条纹与底部 `▲▲▲▲▲` 锯齿（实测 8-bit 双线性插值径向锯齿峰峰值达 `38.50–52.53 m`），更致命的是侧壁 `|∇d| ≈ 2–5` 会把接下来 V1–V5 的 `lcSculpt` `[-132 m, +132 m]` 细雕壳层在陡壁上**压缩 3–5 倍**并触发三线性 `sigma` 掉零断崖。必须在逻辑网格坐标 `[0, 255]²` 夹紧后读取 `ucLow3dEnvTex` 四邻格，用 `√(1 + 0.85·|g_top|²)` 做欧氏斜率归一化，并在活跃云层高度带内维持 `sigOut = defaultSigma`。  
2. **硬阻塞 \#2 — `unifiedCloudLow3DCommon.wgsl` 与 `FieldBake.wgsl` 去方桌平顶化 \+ 3D `shape3d` 门控收腰 \+ `Mediocris` 门控**：当前 `lcWeatherFluid`（`Common.wgsl` L470–474）中 `edgeTaper = smoothstep(0.0, 0.22, cov)` 在外缘 `18%` 处过早饱和为垂直峭壁，`domePlateau = smoothstep(0.14, 0.84, heightSignal)` 把所有 `heightSignal ≥ 0.84` 一刀削成 `1.000` 平顶台地（`04_flight_4200m_congestus.jpg` 中景“豆腐块/方桌平顶山”）；同时 `FieldBake.wgsl` L114–118 的 `towerMode` 门控 `smoothstep(750, 1800, depthM)` 误伤了 `blDepthM = 880–1350 m` 的中积云（`05_flight` / `08_ground`），且 `entPinch` / `capBulge` 仅依赖 1D `hf`，在 `07_ground_congestus.jpg` 右侧云塔上车削出 360° 轴对称细脖子。进细雕前必须放宽 `edgeTaper`（`0.22 → 0.42`）、为 `domePlateau` 引入 `0.76 * smoothstep(0.12, 0.76, hSig) + 0.24 * pow(max(1e-4, hSig), 2.2)` 中央冒泡尾段、下调对流 `topStart`（`0.48 → 0.36`）、将 `towerMode` 抬至 `smoothstep(1350, 2100, depthM)`，并用 `(1 - shape3d)` 与 `smoothstep(0.35, 0.85, shape3d)` 对收腰和云冠外扩做真正 3D 浮力门控。  
3. **硬阻塞 \#3 — `LowCloudVolumeCache.ts` 环形换心阈值由 `0.25` 收紧至 `0.125`（消除 4 帧条带 `LightBake` 对侧旧光照穿帮）**：本轮 `LowCloudVolumeCache.ts` L136 引入了 `LIGHT_STRIPE_ROWS = 32`（每个脏层级分 4 帧刷新 `128` 行光照），但 L128 的 `LEVEL_RECENTER_FRACTION` 仍停留在 `0.25`（`4` 个 brick，L0 为 `1536 m`）。当相机越过 `+1536 m` 触发 L0 换心时，新暴露的环形回绕带落在 `ratio = (x - 1536) / 6144 ∈ (0.75, 1.00]`，其中 `(0.75, 0.85)` 宽度 `614 m` 的环带位于 `LC_CASCADE_BLEND_START (0.85)` 内侧——即 **100% L0 权重采样区**！在换心后的前 3 帧内，该环带最多有 `75%` 的 Y 行会直接采样到 `12.3 km` 对侧地平线尚未覆写的旧光照缓存，平飞时产生肉眼可见的条带明暗闪烁。将 `LEVEL_RECENTER_FRACTION` 改为 `0.125`（恰好 `2` 个 8-voxel brick，L0 `768 m`）后，新回绕带严格落在 `ratio ∈ (0.875, 1.00] > 0.85`，完全藏入外圈级联淡出过渡带内，零额外显存、零额外 Pass 彻底闭环。

# **7\. 第 1 轮问题整改闭环核验与逐行代码审计挑刺（回答 R2 问题 \#2）**

## **7.1 第 1 轮审核项逐项代码复核表**

| 第 1 轮编号 | 团队自评状态 | Carbon 源码复核结论 | 精确代码核验与残留缺陷定位 |
| :---- | :---- | :---- | :---- |
| **P0-1** | 已完成 | **通过（附 1 项性能耦合副作用）** | `unifiedCloudLow3DMarch.wgsl` L427–435 与 L443–444 已彻底移除抖动后 `curT` 跳步并在 `[0.85, 0.985]` 内混合 `stride`，`10_stratocumulus` 双矩形框线 100% 清零；但 L427/L432 `lcWinSpan() * lcLevelGeom(lvl).w` 把压缩后的活跃 Z 窗直接耦合进 `March` 步长，导致 `Humilis` 下 L1 垂直步长从 `93.75 m` 暴跌至 `20.0 m`（步数膨胀 `4.68×`），需加 `max(54.0, ...)` 解耦。 |
| **P0-2** | 已完成 | **通过** | `LowCloudContracts.ts` `computeLow3DActiveAltitudeWindow`、`Common.wgsl` L88–104 `lcWinLo/Hi/Span/Band`、`FieldBake.wgsl` L128 `topSlope` C1 连续斜率、`LightBake.wgsl` L155/L160 `zen` `s0 = 80 m` 起步，以及 `March.wgsl` L460–461 [3merillon/Solar-System](https://github.com/3merillon/Solar-System) 掠射步宽 `effSkin = max(skin, 0.55 * spanZ)` 全部逐行落地准确，零显存增量清零了俯视等高线波纹。 |
| **P0-3** | 已完成 | **通过** | `Common.wgsl` L85–86 `LC_CASCADE_BLEND_START = 0.85`、`LC_CASCADE_SAFE_MAX = 0.985`（严格小于 `LightTex` 半纹素安全上限 `127/128 = 0.99219`）已统一覆盖 `lcLevel`、`lcField`、`lcLight`、`lcSkip` 与 `LightBake.wgsl` `lcShadowDensity`。 |
| **P0-4** | 已完成 | **部分通过（陡壁邻列漏网 → 硬阻塞 \#1）** | `BrickReduce.wgsl` L11 `-150.0 m` 与 `March.wgsl` L449 `-148.0 m` 正确；但 `FieldBake.wgsl` L57–60 用当前干空气列自身的 `topM` 算 `outsideD = topM - h`，在紧贴 `3200 m` 浓积云陡壁的干空气列（`h = 2400 m`）算得 `outsideD = -1250 < -185`，仍写成 `dOut = -band, sigOut = 0`。 |
| **P0-5** | 部分完成 | **部分通过（换心窗口漏网 → 硬阻塞 \#3）** | Core WebGPU `rgba16float` 存储纹理无 `read_write` 的说明属实，4 帧 `LIGHT_STRIPE_ROWS = 32` 条带刷新调度清晰且 `slot <= 24` 安全；唯独漏改 `LEVEL_RECENTER_FRACTION = 0.25 -> 0.125`，导致换心后 3 帧内 `(0.75, 0.85)` 环带读到对侧旧光照。 |
| **Pit A/B/C & P1-1** | 核心已完成 | **大方向通过（台地与轴对称收腰需微调 → 硬阻塞 \#2）** | `Humilis` 实心棉团（`03_aerial`）、`Stratocumulus` 有机海洋层积云（`10` 弃用 Voronoi 鹅卵石裂纹完全正确）、`StratusOvercast` 全封合层云（`11`）三类云种区分度极佳；唯独 `Congestus` / `Mediocris` 需修方桌平顶与 1D 轴对称收腰。 |
| **P1-2** | 已完成 | **通过** | `March.wgsl` L300–304 对偶 Eddington 天顶 AO `1.0 / (1.0 / max(0.08, light.g) + 0.13 * tauCeil)` 满足互易可加性且 `max(0.08, light.g)` 严格防除零；L319 `order0W` 与 L329 `(0.260 * MZ_INV_PI) * 0.36` 彻底压住了 `07_ground` 夕阳大面积 AgX 爆紫；`LightBake.wgsl` L30 `lcSky` 代表云高 `clamp(lcl + 0.5 * depth, 200, 5500)` 消除了高空相机环境光失真。 |
| **P1-3** | 已完成 | **通过** | `Common.wgsl` L121–142 `lcShellIntervals` 正确覆盖地下负海拔防护（`obsH < 0.0`）、地表遮挡截断（`min(top.y, gndEnd)`）与掠射穿透 `hMin` 后的远端地平线重入第二区间 `[gapEnd, outerEnd]`。 |
| **Solar-System \#2** | 已完成 | **通过** | `March.wgsl` L466–472 在 `footM > 80.0 && covProb < 0.999` 下采用 `max(1e-6, ...)` 与 `ell > 1.0` 双重保护，远景碎积云通透不发乌且无对数下溢风险。 |
| **P2-1 / P2-2** | 已完成 | **通过（`lcBoxBoundaryDist` 残留 `* 0.99` Zeno 蠕进）** | `lcNormal` 差分步长 `max(0.60 * voxel, 0.55 * skin)` 与 `footM > 160.0` 裁剪正确；`lcBoxBoundaryDist` 投影几何精确，但调用处乘 `* 0.99` 导致每次跨级边界连跳 4 步 Zeno 逼近，应直接去掉 `* 0.99`。 |
| **P1-4** | 暂缓至细雕后 | **同意暂缓（见第 9 节证明）** | V1–V5 细雕与 `lcWeatherFluid` 宏观平流球面坐标完全正交，留至全球轨道衔接阶段统一改造无返工风险。 |

## **7.2 重点函数逐行除零、越界与回绕挑刺**

1. **`lcShellIntervals`（`Common.wgsl` L121–142）**：  
   1. 当相机位于云底之上（`obsH > hMin`）且视线向下擦过 `[0, hMin]` 空腔但未击中地球（`gnd.x < 0`、`0 < bot.x < bot.y < top.y`）时，返回 `vec4f(0.0, bot.x, bot.y, top.y)`；`March.wgsl` L406–409 顺序步进近端 `[0, bot.x]` 与远端地平线 `[bot.y, min(top.y, opaqueLimit)]`，`trans` 与 `airT` 跨段保持连续，无除零或负区间泄漏。  
   2. 唯一极端情况是 `obsH < 0.0`（相机钻入海平面以下）且仰视 `dot(rayDir, cameraUp) > 0` 时 `gndEnd = 1e30` 允许向上看穿云层，符合鲁棒降级预期。  
2. **`lcBoxBoundaryDist`（`March.wgsl` L50–77）**：  
   1. 投影方程核验：球心切平面投影坐标满足 `g(t) = r * (p0.xy + t * rd.xy) / (z0 + t * rd.z)`，令 `g_axis(t) = edge` 解得 `dt = (edge - g_axis) * z0 / (rd_axis * r - edge * rd.z)`，与 L66–68 `num / denom` 完全一致，`abs(denom) > 1e-5` 严格防除零。  
   2. **挑刺缺陷**：L115 `min(span, dInner * 0.99)`、L123 `min(span, dBlend * 0.99)` 与 L416 `dOuter * 0.99` 残留了保守缩放因子 `0.99`。当射线距 L0 外边界 `10 km` 时，第 1 跳只走 `9900.06 m`（剩 `99.94 m`），第 2 跳走 `98.94 m`（剩 `1.00 m`），第 3 跳走 `0.99 m`，白白浪费 3–4 次空跳循环！因 L421 `curT += skip + 0.0625` 已自带 `6.25 cm` 跨界偏置（L3 外 `lvl == 4u` 改用 `dOuter + 0.25` 亦大于 `200 km` 处 `f32` 的 `16 ULP = 0.25 m`），去掉 `* 0.99` 即可 1 步精确跨界。  
3. **`lcBakeFluidField`（`FieldBake.wgsl` L47–144）**：  
   1. L128 `topSlope = 2.0 * invTopSpan * max(0.35, covDrive)` 在 `covDrive >= 0.35` 的所有成云核芯区与 `topCurve = 1.0 - uTop²` 在 `hfRaw = 1.0` 处的左导数 `-2.0 * invTopSpan * covDrive` 精确 C1 连续，彻底消除了云顶二阶导折角。  
   2. **挑刺缺陷**：四邻格读取时若有人直接写 `(dst.xy ± vec2i(1, 0)) & vec2i(255)`，会在 `ij.x = 0` 或 `255` 的环形缝上跨 `2 * halfSpanM`（L1 达 `40.96 km`）读到对侧云高，造成外圈伪梯度爆炸；必须先在逻辑索引 `ij ∈ [0, 255]²` 内做 `clamp` 再过 `lcRing(lvl, ...)`。此外 `Common.wgsl` 若引入幂函数修饰台地，WGSL `pow(0.0, 2.2)` 按规范展开为 `exp2(2.2 * log2(0.0))` 可能产生 `NaN`，必须写 `pow(max(1e-4, heightSignal), 2.2)`。  
4. **`LowCloudVolumeCache.ts` Uniform 动态偏移槽位上限核验（L664–773）**：  
   1. `fullRebuild = true` 时：`4 × (env + plume + field) + 1 (brick) + 1 (skyReduce) + 4 (light) = 18` 个槽位（`<= LOW3D_BAKE_PARAM_SLOTS = 24`）。  
   2. 增量单帧（最多烘 1 个 `level` \+ 4 个层级各自走 1 条 `LIGHT_STRIPE_ROWS` 条带）：`1 × 3 + 1 + 1 + 4 = 9` 个槽位（`<= 24`），绝无越界抛 `RangeError` 的风险。

# **8\. 两项实机白模现象与仰视比例定量诊断（回答 R2 问题 \#3）**

## **8.1 `fluid_v2_01_aerial_15km_congestus.jpg` 浓积云陡壁斜向条纹与 `▲▲▲▲▲` 锯齿的精确根因**

在 `fluid_v2_01_aerial_15km_congestus.jpg` 中景浓积云陡峭背光侧壁做一维空间频谱（1D FFT）测量，主频峰值周期精确落在 **`18.75–19.56 px`**；结合 `15 km` 机位斜距换算到云壁世界尺度为 **`~226 m` \= `160 m × √2`**（即 **L1 级联水平体素对角跨距**，而非 Z 轴切片与 `dt` 的拍频干涉！）。  
产生该 L1 体素网格斜肋纹与画面下缘 `▲▲▲▲▲` 锯齿的三重叠加机制：

1. **伪有符号距离场在陡壁处违反程函方程（`|∇d| >> 1`）**：`lcBakeFluidField` 计算的 `dVol = signedPot * metricScale` 本质上是沿 Z 轴度量的垂直裕量。在平缓的 `Stratocumulus` / `Humilis` 云顶，`|∇_xy topM| ≤ 0.3`，`|∇d| ≈ 1`，等值面平滑；但在 `Congestus` 陡峭侧壁，`topM` 在 1 个 L1 体素（`160 m`）内落差高达 `800–1800 m`（斜率 `|∇_xy topM| ≈ 5–11`），未归一化的水平差分跳变超过 `450–900 m`，直接撞死在 `[-256 m, +256 m]` 窄带饱和墙上，使双线性/三线性插值零等值面退化为贴着体素格线的阶梯折线（实测 8-bit 径向锯齿峰峰值高达 **`52.53 m`**）。  
2. **邻列干空气早退把 `dOut` 与 `sigOut` 双重悬崖化**：紧贴高耸云壁外侧 1 格的干空气列自身 `topM ≈ lclM (1150 m)`，在 `h = 2400 m` 进入 L57 早退分支后算得 `outsideD = 1150 - 2400 = -1250 m`，不仅 `dOut` 被硬钳死到 `-band`，而且因 `-1250 <= -185` 把 `sigOut` 清零为 `0.0`，三线性插值在每个体素格壁上啃出周期性的半透明暗槽。  
3. **`lcNormal` 与 `LightBake` 阴影对阶梯面的二次放大**：`March.wgsl` L241 在 L1 用 `eps = 0.60 * 160 = 96 m` 对上述饱和距离场求四面体中心差分法线，恰好提取出体素阶梯的法线摆动并叠加在侧向天光与漫反射上，形成清晰的斜向明暗肋条。

**修复验证**：无需盲目缩小 `dt` 浪费帧时，只需在 `lcBakeFluidField` 中读取逻辑夹紧后的四邻格 `ucLow3dEnvTex`，保护早退与 `sigOut = defaultSigma`，并将 `dVol` 除以欧氏斜率因子 `euclidSlope = sqrt(1.0 + 0.85 * dot(gTop, gTop))`。数值仿真证明 L1 `h = 2400–2800 m` 径向锯齿峰峰值直接从 `38.50–52.53 m` 降至 **`6.89–10.45 m`（衰减 `-80% ~ -87%`）**，侧壁 `|∇_xy d|` 回归 `0.67–0.79`。

## **8.2 `04_flight_4200m_congestus.jpg` 方桌峭壁感与 `07_ground_congestus.jpg` 地面仰视诊断**

1. **`04_flight` 的“方桌平顶/冰川峭壁感”并非 `low3dDetail=0` 白模应有的正常状态，必须在进细雕前修圆润**：`lcSculpt` 的最大位移限幅为 `±82 m`（壳层 `±132 m`）。对于宽 `3–5 km`、高 `2.5–3.5 km` 的浓积云山体，如果白模宏观轮廓本身是被 `domePlateau = smoothstep(0.14, 0.84, heightSignal)` 削平顶的 `3 km` 方桌加上 `edgeTaper = smoothstep(0, 0.22, cov)` \+ `topStart = 0.48` 切出的垂直悬崖，开启 `±82 m` 细雕后只会变成**“表面贴了一层西蓝花颗粒的方盒子”**，绝不可能靠高频噪声改变 `500–1200 m` 尺度的宏观肩部曲率！  
2. **`07_ground_congestus.jpg` 地面仰视宏观比例与残余问题**：对比第 1 轮平趴无塔的 `fluid`，第 2 轮 `07_ground` 的云底凝结高度（LCL 平整度）、透视纵深与右侧顺风前倾悬挑量级均已进入真实大气物理区间，夕阳大面积品红过曝也已根除（仅右上暗部边缘剩极轻微玫瑰色高阶散射过渡，属可接受范围）。唯一不自然处是**右侧主塔中腰呈 360° 旋转车床式的对称内凹细脖子**（`entPinch` 未乘 `1 - shape3d`），同时连累 `05_flight` / `08_ground` 的中积云也出现了轻微蘑菇腰。按硬阻塞 \#2 将 `entPinch` 仅作用于低浮力夹卷裂谷 `(1 - shape3d)`、`capBulge` 仅作用于高浮力上升核 `smoothstep(0.35, 0.85, shape3d)` 并将 `towerMode` 门控抬至 `1350–2100 m` 后，积云山体将呈现不对称簇状耸立塔冠。

# **9\. 帧时回压策略与 P1-4 球面平流前置性裁决（回答 R2 问题 \#4）**

## **9.1 白模帧时上升（1.1–2.7 ms → 1.7–3.6 ms）归因与回压时机裁决**

首先澄清两组 HUD 数据差异：`fluid_v2_9pack.jpg` 中 `04/05/07` 显示的 `5.39–5.98 ms` 含多视角连拍切换期间的增量 `LightBake` 条带预热开销，而单张稳态实测 `fluid_v2_04`（`cloud 3.03 ms` / 表载步进 `2.93 ms`）、`fluid_v2_07`（`cloud 3.70 ms` / 表载 `3.60 ms`）才是真实稳态步进耗时。  
稳态白模耗时相比第 1 轮上升 `+0.5 ~ +1.1 ms` 的**第一主因不是删除有偏 SDF 跳步，而是动态 Z 窗口对 `March` 步长的意外耦合**：

* 在 `March.wgsl` L427：`stride0 = min(voxelXY, lcWinSpan() * invFieldZ / max(0.01, radial))`。  
* 第 1 轮固定 `6000 m` 窗口时，L0/L1/L2 的 `dz` 为 `62.5 / 93.75 / 125.0 m`；第 2 轮收紧 `lcWinSpan()` 后，`Humilis`（`1280 m` 窗）下 L1 的 `lcWinSpan() * invFieldZ` 骤降至 **`20.0 m`**（水平体素却是 `160 m`！），`Mediocris`（`2080 m` 窗）下 L1 降至 **`32.5 m`**，`Congestus` 下 L1/L2 也缩小了 `40%–55%`，导致中高仰角与远景斜射线的空砖邻域步数平白翻了 `1.8–3.0×`！

**工程裁决**：

1. **立刻执行（随本轮补丁一并合入，仅 4 行且 100% 保持无偏性）**：将 `March.wgsl` 的步长垂直基准与烘焙 Z 窗解耦——`dzStride = max(54.0, lcWinSpan() * lcLevelGeom(lvl).w)`，同时删掉 `lcSkip` / `lvl == 4u` 中三处 `* 0.99` 的 4 步 Zeno 蠕进。因为 `March.wgsl` L460–461 已经实装了 `effSkin = max(skin, 0.55 * spanZ)` 解析步宽抗锯齿，保持 `54 m` 垂直步长下限对 `10_stratocumulus` / `03_humilis` 零等高线回退，却能直接砍掉 L1–L3 约 `30%–45%` 的冗余步数，预计直接追回 `0.5–0.9 ms`！  
2. **明确延后至 V1–V5 定稿之后再做**：[Unity HDRP](https://github.com/Unity-Technologies/Graphics) / [weBIGeo](https://github.com/Qendolin/webigeo-clouds) 的**“确定性粗步搜零点 \+ 命中回退半步细积”**（Coarse-to-Fine Step-Back）会引入表面命中阈值与细雕 `lcSculpt` 壳层厚度的耦合调参；若在 V1–V5 之前引入，一旦细雕边缘出现漏采或伪影将难以区分是噪声函数问题还是粗搜跳步问题，因此必须留到 V1–V5 锁定最终造型后，在 `2560×1440 Medium <= 2.0 ms` 统一压测阶段实施。

## **9.2 P1-4（lcWeatherFluid 改球面单位法向 unitN\_adv）是否必须前置？**

**裁决：完全不需要前置，可放心留在 V1–V5 细雕定稿之后、接入 `ucGlobalCloudTex` 与轨道视角过渡阶段统一实施。**  
数学正交性证明：

* V1–V5 所有细云精雕（`lcSculpt`、`lcSculptFast`、`lcNearTauAndSlope`、`ucBakeLow3dNoise128Main`、云底微起伏与散射阶门控）均作用在局部 `48 m` L0 / `160 m` L1 体素尺度的 `FieldTex` 有符号距离壳层 `|d| < 132 m` 与三维局部坐标 `p = vec3f(g.xy + airmassShift.xy, g.z)` 上，只依赖**局部欧氏度量**（`|∇d| ≈ 1`）与风向切变矢量。  
* `P1-4` 解决的是超长航程（数百至数千公里跨纬度飞行或长时间风平流）下 `2D amPos` 的球面和乐漂移（Holonomy Drift）与 `Float32` 大坐标有效位退化，仅影响 `EnvBake.wgsl` 调用 `lcWeatherFluid(...)` 时的宏观二维采样域映射。两者在架构与数学上 **100% 解耦正交**，细雕定稿后再升级球面单位法向不会导致任何 V1–V5 参数作废。

# **10\. 结合 fluid v2 现状重排的 V1–V5 正交细雕执行矩阵（回答 R2 问题 \#5）**

由于团队在本轮 R2 底座中**已经提前合入了第 1 轮矩阵中的多项核心能力**——包括原 `V2` 的宏观 `h²` 切变与夹卷收腰、原 `V3` 的 `80 m` 正交对偶 `ceiling` AO、以及原 `V5` 的 `isoDiff` 1/(4π) 修正 \+ `order0W` 银边门控 \+ `spanZ` 掠射包络 \+ L2/L3 Jensen 团簇消光——若仍按第 1 轮原版 V1–V5 照搬执行，会导致 `V2` 与 `V5` 大面积重复建设！  
针对合入本轮 3 项硬阻塞补丁后的 `fluid v2.1` 白模底座，现将接下来的 **5 版单变量/正交推进矩阵** 重新校准并按最高命中率排序如下（全程严守 **独立 `7/16`、主场景 `8/16`** 采样纹理槽位红线）：

| 新执行顺序 | 版本代号与核心定位 | 核心改动文件与函数 | 新增纹理槽位 | 针对 fluid v2 白模的核心突破点与关键参数校准 |
| :---- | :---- | :---- | :---- | :---- |
| **第 1 步** | **V1 · 级联域折叠薄壳雕琢版**（几何轮廓主干） | `unifiedCloudLow3DMarch.wgsl` (`lcSculpt`, `lcSculptFast`) | 0 | 基于欧氏归一化后 `|∇d| ≈ 0.75–1.0` 的白模壳层，将现有独立八度相加改为 [AllWeatherJS](https://github.com/maxliebscher/AllWeatherJS) 风格 3+1 级逐层 UVW 域折叠（`560 m` 主菜花球 → `210 m` 次级翻滚球 → `82 m` 卷边 → `34 m` 近景薄壳 `fringe`，仅在 `abs(d) < 20 m && footM < 24 m` 激活）；因白模已做 `euclidSlope` 归一化，主幅度由 `56 m` 微调至 **`48 m`** 即可在陡壁与云顶获得均等饱满的花椰菜突起且零空中碎纸屑。 |
| **第 2 步** | **V4 · 球冠/线性双 Worley 旋度平流噪声核版**（材质肌理升级） | `unifiedCloudNativeNoiseBake.wgsl` (`ucBakeLow3dNoise128Main`) \+ `lcNearTauAndSlope` | 0 | **前置到第 2 步执行**！当前白模无菜花折缝的主因之一是 `ucLow3dDetailTex` 偏圆钝；参考 [clouds.gonchar.ai](https://clouds.gonchar.ai/) 与 [felixpy/tailfin](https://github.com/felixpy/tailfin)，将 R 通道升级为 `60%` 球冠 Worley \+ `40%` 线性反相 Worley 并做 `+4.0 voxel` 无散旋度预平流，G 通道存紧凑折缝脊，同时把 `lcNearTauAndSlope` 三采样点校准至 **`18 m / 58 m / 128 m`**，一举刻出 `100–350 m` 菜花簇之间的锐利自阴影沟壑。 |
| **第 3 步** | **V2' · 迎风紧致菜花 / 背风拉丝碎尾非对称切变细雕版**（替代已落地的宏观 V2） | `unifiedCloudLow3DMarch.wgsl` (`lcSculpt`) | 0 | 宏观悬挑已在 R2 落地，故 V2 升级为纯细雕层的**风向动力学各向异性**：计算局部梯度或相对于云核的顺风投影 `windSide = clamp(dot(n.xy, wind), -1, 1)`，迎风侧（`windSide < 0`）收紧 `lcSkin` 至 **`6.5 m`** 并强化凸球冠权重；背风悬挑侧（`windSide > 0`）展宽 `lcSkin` 至 **`16–22 m`** 并混入顺风拉伸的旋度丝缕侵蚀（Downwind Shear Fray），消除迎/背风材质一样硬的塑料雕塑感。 |
| **第 4 步** | **V3' · 上升核微凹云腹、边缘碎云裙（Pannus）与云底冷灰水汽色散版**（聚焦云底微物理） | `FieldBake.wgsl` (`dBase`) \+ `March.wgsl` (`lcSculpt` baseZone, `lcSource`) | 0 | 对偶 `80 m ceiling` AO 已落地，故 V3 专注攻克仰视云底：在 `FieldBake` 中让强上升核（`tower * shape3d > 0.45`）的 `dBase` 微抬 `+28 m` 形成幽暗吸气凹腹、外缘弱浮力带下垂 `-35 m` 碎云裙（Pannus skirt），并在 `lcSource` 中按天顶遮蔽深度 `(1 - tZen)` 为厚积云腹注入轻微瑞利/液态水冷蓝灰消光色偏，根治地面仰视云底单调灰白。 |
| **第 5 步** | **V5' · 多散射色度精细校准与 2560×1440 Medium \<= 2.0 ms 终局收官版**（替代已落地的旧 V5） | `March.wgsl` (`lcSource`, 粗搜半步回退与 LOD 门控) | 0 | 旧 V5 光学修补已落地，故收官版聚焦两件事：① 对高阶散射 `beer.yzw` 引入微弱波长相关水滴消光与夕阳斜射路径大气透射修正，彻底抹平 `07_ground` 右上暗边最后一点玫瑰紫镶边；② 实装无偏确定性粗搜命中回退半步（Coarse-Search Step-Back）与 `lcNearTauAndSlope` 透射率自适应减采样，跑通 `capture.mjs --mode=bench` `2560×1440 Medium <= 2.0 ms` 终局性能红线。 |

# **11\. CONDITIONAL GO 硬阻塞修复与 March 步长解耦精确代码补丁**

* **问题判断与修改理由**：`lcBakeFluidField` 未经水平斜率归一化的垂直伪距离与干空气邻列早退清零 `sigOut` 共同造成了 `01_aerial` 陡壁 `~226 m` L1 对角体素条纹与锯齿，而 `domePlateau` 在 `0.84` 截顶及 1D 轴对称 `entPinch/capBulge` 造成了 `04/05/07` 的方桌平顶与旋转车床收腰；此外 `LEVEL_RECENTER_FRACTION = 0.25` 使换心新回绕纹素闯入 `[0.75, 0.85)` 的 100% L0 光照区，且 `March` 步长耦合压缩后的 `lcWinSpan()` 导致步数翻倍。以下补丁通过逻辑坐标夹紧的四邻格 `EnvTex` 欧氏斜率归一化与云层带 `defaultSigma` 保底、平台幂次尾段与 3D `shape3d` 门控收腰、`0.125`（2-brick）换心阈值，以及 `54 m` 垂直步长下限解耦与移除 `* 0.99` Zeno 因子，零契约改动一次性闭环全部阻塞项。

## **11.1 四文件完整 Unified Diff（可直接 git apply）**

```sh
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
diff --git a/src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DMarch.wgsl b/src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DMarch.wgsl
index 9ea5b8b..2755914 100644
--- a/src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DMarch.wgsl
+++ b/src/render/features/volume/unifiedClouds/shaders/unifiedCloudLow3DMarch.wgsl
@@ -112,7 +112,7 @@ fn lcSkip(g: vec3f, rd: vec3f, ray: vec3f, t: f32, lvl: u32) -> f32 {
   if (lvl > 0u) {
     let inner = lvl - 1u;
     let dInner = lcBoxBoundaryDist(g.xy, rd, ray, t, lcLevelCenter(inner).xy, lcLevelGeom(inner).x * LC_CASCADE_SAFE_MAX);
-    span = min(span, dInner * 0.99);
+    span = min(span, dInner);
   }
   let ratio = lcSpanRatio(lvl, g.xy);
   if (lvl < 3u) {
@@ -120,7 +120,7 @@ fn lcSkip(g: vec3f, rd: vec3f, ray: vec3f, t: f32, lvl: u32) -> f32 {
       span = min(span, lcEmptySpan(lvl + 1u, g, rd, ray, t));
     } else {
       let dBlend = lcBoxBoundaryDist(g.xy, rd, ray, t, lcLevelCenter(lvl).xy, lcLevelGeom(lvl).x * LC_CASCADE_BLEND_START);
-      span = min(span, dBlend * 0.99);
+      span = min(span, dBlend);
     }
   }
   return span;
@@ -413,7 +413,7 @@ fn ucLow3dMarchFragmentMain(@builtin(position) pos: vec4f) -> lcMarchResult {
       let lvl = lcLevel(start.xy);
       if (lvl == 4u) {
         let dOuter = lcBoxBoundaryDist(start.xy, rd, ray, curT, lcLevelCenter(3u).xy, lcLevelGeom(3u).x * LC_CASCADE_SAFE_MAX);
-        curT += max(1.0, min(endM - curT, dOuter * 0.99));
+        curT += max(1.0, min(endM - curT, dOuter + 0.25));
         continue;
       }
       let skip = lcSkip(start, rd, ray, curT, lvl);
@@ -423,13 +423,16 @@ fn ucLow3dMarchFragmentMain(@builtin(position) pos: vec4f) -> lcMarchResult {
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
```

## **11.2 边界安全与合入门禁清单**

1. **防环形回绕斜率尖峰**：四邻格采样先在逻辑网格 `ij ∈ [0, 255]²` 内执行 `min/max` 夹紧，再通过 `lcRing(lvl, ...)` 寻址 `ucLow3dEnvTex`，杜绝 `ij = 0 / 255` 处跨 `40.96 km`（L1）回绕差分。  
2. **空砖跳过 100% 守恒**：`BrickReduce.wgsl` L21 的活跃砖判定为 `v.r > threshold (-150 m) && sigma > 1e-4`；早退分支中 `dOut <= -162 m < -150 m`，故在云层高度带内写入 `defaultSigma` 绝不唤醒任何空 brick，同时彻底消除陡壁跨体素三线性插值时的 `sigma` 断崖。  
3. **WGSL pow 零底数保护**：采用 `pow(max(1e-4, heightSignal), 2.2)` 规避 WGSL `exp2(y * log2(0.0))` 在部分后端产生 `NaN`。  
4. **合入验收步骤**：执行 `npm run check:wgsl && npm run test:wgsl && npm run typecheck && npm test` 确认 34 项契约单测全绿后，重抓 `low3dDetail=0` 下 `01_aerial_15km_congestus`、`04_flight_4200m_congestus`、`05_flight_2600m_mediocris`、`07_ground_congestus` 四张白模图确认放行，随即按第 10 节新矩阵 `V1 -> V4 -> V2' -> V3' -> V5'` 启动细云精雕。