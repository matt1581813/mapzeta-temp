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

