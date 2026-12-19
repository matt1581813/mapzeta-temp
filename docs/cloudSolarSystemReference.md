# 3merillon/Solar-System 体积云工程思路参考笔记

2026-12-19。基于只读审查 [3merillon/Solar-System](https://github.com/3merillon/Solar-System)（Rust + WebAssembly + WebGPU 真实尺度地球与太阳系引擎）的 WGSL 着色器与技术文档，整理对 MapZeta `low3d` 低空体积云及后续“地表 → 轨道”全球一体化云系有明确工程价值的 6 项思路，同时记录明确**不借鉴**的部分。

审阅源码与文档：`shaders/clouds.wgsl`、`shaders/sun_clouds.wgsl`、`crates/solar-explorer/src/clouds.rs`、`docs/CLOUD-SHELL-CONTINUITY.md`、`docs/CLOUD-TERMINATOR.md`、`docs/SURFACE-DETAIL-CLOUDS.md`，以及仓库实机截图 `docs/images/earth-orbit.jpg`、`earth-matterhorn.jpg`、`flight-rendering-2026-11-30.jpg`。

与 [cloudAllWeatherReference.md](cloudAllWeatherReference.md) 互补：本文聚焦真实地球尺度的轨道—地表一致性、缓存去条带与全弦长日照数学；近景云壳雕刻、风切变与戏剧化光影技巧见 `AllWeatherJS` 笔记。

---

## 一、明确不借鉴的部分（云形与气象造型）

- **不采用其程序云形与天气场**（`cloud_weather` / `cloud_body` + `48³` 单张周期纹理 `cloud_shape`）：
  - 其全地球云体仅靠一张 `48³` 周期 3D 纹理（RGB 平滑值噪声 + A 通道 Worley）在 5 个尺度（131 km → 256 m）叠加，并以单个 `kind` 参数在层云与积云间线性混合。
  - 从其自身轨道与近地截图可见：轨道视角呈规则散落的棉球点群，缺少真实锋面、气旋、ITCZ 与 WMO 分层结构；近景云偏绵软雾团，缺乏饱满菜花立体雕刻和独立对流塔层次。
- **取舍原则**：低云宏观骨架与近景雕琢坚持 MapZeta 自己的 `low3d`（`plume` 边界层热对流积云群 + `fluid` 锋面与海洋连续云带），**只吸收对方的行星尺度积分数学、精度与多尺度一致性工程设计**。

---

## 二、值得吸收的 6 项核心思路

### 1. 解耦缓存垂直包络 + 解析区间积分，消除云顶等高线与切片伪影
- **参考出处**：`docs/SURFACE-DETAIL-CLOUDS.md`、`shaders/clouds.wgsl`（`cloud_profile_integral`、`cloud_profile`、`cloud_interval_radiance`）。
- **解决的问题**：将薄云边界或已做垂直平均的密度直接压入粗 Z 网格（尤其 8-bit `rgba8unorm`）时，俯视平缓云顶或掠射视角会出现明显的等高线/木纹层切条纹（与 MapZeta `fluid` 在 `low3dDetail=0` 俯视白模下暴露的现象同源）。
- **核心做法**：
  1. 局部体积缓存改用更高精度（`rgba16float`）且仅存平滑形状及局部云底/云顶高度，不在缓存里把薄垂直边界烤死。
  2. 射线步进时计算当前采样步的实际竖向覆盖宽度（同时纳入射线纵深与掠射像素横截面在竖向上的投影）：
     $$\text{span} = \sqrt{(|\mathbf{n}\cdot\mathbf{d}|\,\Delta s)^2 + (p_{\text{px}}\sqrt{1-(\mathbf{n}\cdot\mathbf{d})^2})^2} + \frac{\Delta s^2}{4 R_{\oplus}}$$
  3. 用垂直包络的解析原函数 $F(h)$ 在 $[h - \tfrac{1}{2}\text{span},\, h + \tfrac{1}{2}\text{span}]$ 上求精确均值 $\big(F(h+\Delta)-F(h-\Delta)\big)/(2\Delta)$，避免掠射角切出亚像素水平条带。
- **MapZeta 落点**：`src/render/features/volume/unifiedClouds/cache/LowCloudVolumeCache.ts`、`shaders/unifiedCloudLow3DFieldBake.wgsl`、`shaders/unifiedCloudLow3DMarch.wgsl`。

### 2. 未解析远景细节的 Jensen 团簇有效消光修正（保证近地 → 高空 → 轨道通透一致）
- **参考出处**：`shaders/clouds.wgsl`（`cloud_body` 计算 `ell`、`cloud_extinction`）。
- **解决的问题**：相机拉远到 15 km / 100 km / 轨道时，高频碎云八度被低通滤掉变成平均覆盖率 $p$。若直接套用均匀介质 Beer-Lambert $\exp(-p\,\sigma\,\Delta s)$，因 Jensen 不等式会把“一半厚云、一半蓝天”高估成不透明暗灰云毯。
- **核心公式**：根据被滤除的高频八度幅值加权估算特征弦长 $\ell$（未滤除时 $\ell = 0$ 退回原公式），有效消光系数改写为：
  $$\sigma_{\text{eff}} = -\frac{\ln\!\big(1 - p\,(1 - e^{-\sigma\,\ell})\big)}{\ell}$$
- **MapZeta 落点**：`shaders/unifiedCloudLow3DMarch.wgsl` 远级联（L2/L3）及全局轨道过渡路径（与现有 `v2` Jensen 契约思路一致，但单行解析式零额外开销）。

### 3. 单一连续对数预算的两段壳层积分（消除穿越云底时地平线远云跳变）
- **参考出处**：`docs/CLOUD-SHELL-CONTINUITY.md`、`shaders/clouds.wgsl`（`integrate_cloud_range`）。
- **解决的问题**：相机升入云层内部或上方后，斜向下视线会先穿出内壳（LCL 云底球面）、经过下方无云大气而不碰地表，再于地平线远端二次进入云壳。若在首次撞击内壳处截断或单独切换近/远两套整数步数，越过 LCL 瞬间远端地平线云层会突然消失或跳变。
- **核心做法**：
  1. 先求外壳相交区间 $[t_{\text{start}}, t_{\text{shellEnd}}]$，以真实地形/水体深度裁剪，再减去内壳空隙区间 $[q_{\text{gapStart}}, q_{\text{gapEnd}}]$。
  2. 将**同一套连续对数步长预算**映射到“有效占用长度” $q_{\text{occ}} = q_{\text{extent}} - q_{\text{gap}}$，仅将跨越空隙的那 **1 个 bin** 拆成两段（总求值次数最多 $N+1$），避免穿壳时离散步数重分配。
  3. 长步长 bin 平滑展开为 2 点 Gauss 求积（`spread = smoothstep(192, 768, ds)`），两个采样点从区间中点连续张开，跨阈值无突变。
- **MapZeta 落点**：未来穿云飞行与全球球壳步进（`unifiedCloudLow3DMarch.wgsl` / `unifiedCloudMarch.wgsl`）。

### 4. 近景全分辨率 + 远景低分辨率分频步进（带深度轮廓回退）
- **参考出处**：`shaders/clouds.wgsl`（`cloud_far_pass`、`cloud_pass`、`cloud_guide_matches`、`cloud_split_distance`）。
- **解决的问题**：2560×1440 / 4K 下超长地平线射线耗时高；直接全图降分辨率又会在山脊/建筑边缘产生光晕。
- **核心做法**：
  1. 将超过动态切分距离 `split`（随相机高度升高平滑推远）的远段云放入低分辨率 `cloud_far_pass`，同时写入包含 `(firstHit, terrainLimit, shellEnd, depthMoment)` 的 `guide` 纹理。
  2. 主 `cloud_pass` 只步进近段 `[0, split]`，双线性采样远段结果并按透射率合成到近段之后。
  3. 仅在前景地形/物体深度突变、邻域 `guide` 校验失配的轮廓像素上，主 pass 才对缺失的远段权重补跑全分辨率步进，兼顾性能与零边缘光晕。
- **MapZeta 落点**：后续 2560×1440 高帧率性能压测阶段（`UnifiedCloudRenderer.ts` + `unifiedCloudLow3DMarch.wgsl`）。

### 5. 16 节点全弦长日照光学厚度剖面图（晨昏线无拖影 + 云/地形/水面共用阴影）
- **参考出处**：`docs/CLOUD-TERMINATOR.md`、`shaders/sun_clouds.wgsl`（`sun_cloud_knot`、`sun_cloud_local_address`、`sun_global_radius`、`sun_cloud_lookup`）。
- **解决的问题**：全地球渲染下，正交光照图在晨昏线附近沿太阳方向会拉伸 4 倍以上形成条纹；逐采样点朝太阳步进开销过大。
- **核心做法**：
  1. 维护 3 级世界锚定环形局部日照图（`256 m / 1024 m / 4096 m`，移动相机只补刷边缘新进入列）+ 1 张全球日照图（径向按地面太阳高度角均匀映射，外环留给掠过地面上空的切线射线）。
  2. 每列按**整条太阳弦**记录 16 个累计光学厚度节点（向地心下降 8 段 + 过切点上升 8 段，跳过空心内壳），按**弧长**做 Fritsch–Carlson 保单调三次插值，保证过切点两侧平滑连续、无水平折痕。
  3. 云体自阴影、地形云影、水面反射与建筑全部复用同一次查表，不重复步进。
- **MapZeta 落点**：中后期接入全地球晨昏线渲染与地表/海面统一云影阶段（当前阶段低云继续使用轻量的 `128³` Eddington 漫散射缓存）。

### 6. 同介质轨道云图 + 球面刚体旋转平流 + 相机相对稳健径向高度
- **参考出处**：`shaders/clouds.wgsl`（`cloud_far_map`、`cloud_advect`、`sc_radial_height`）、`docs/CLOUD-SHELL-CONTINUITY.md`。
- **解决的问题**：从地球轨道俯冲进入局部低空时，静态全球云贴图与局部程序云容易断层；笛卡尔/经纬度平移风场在高纬度会拉伸变形；地球半径尺度直接 `length(worldPos) - R` 在 `f32` 下会产生 0.5–1.0 m 高度量化阶梯。
- **核心做法**：
  1. 轨道层全球云图不靠独立静态纹理，而是每帧分摊刷新若干行，按轨道像素足迹对**同一套云体密度与 Jensen 消光函数**做 8 步垂直列积分，确保太空所见与近地所见同源。
  2. 云场平流用**球面刚体 Rodrigues 旋转**替代平面位移，全球尺度保持米制各向同性。
  3. 采样高度统一由相机相对位移与高精度 `eye_hi / eye_lo` 推算稳健径向差（与 MapZeta [coordinatePrecision.md](coordinatePrecision.md) 的高精度约定完全契合）。
- **MapZeta 落点**：全球宏观云层与 `low3d` 衔接阶段（`unifiedCloudGlobalPlanet.wgsl`、`unifiedCloudGlobalWeather.wgsl`）。

---

## 三、分阶段吸收排期建议

| 阶段 | 优先吸收项 | 说明 |
| --- | --- | --- |
| **近期（低云细雕前/中）** | **#1 去等高线缓存/解析包络**、**#2 Jensen 远景消光** | 改动局限在 `low3d` 缓存与步进，直接抹掉 `fluid` 俯视等高线并稳住远级联亮度，不扩范围。 |
| **中期（高分辨率性能压测）** | **#4 远近双分频 + 深度轮廓回退**、**#3 两段壳层穿云积分** | 解决 2K/4K 视距开销与穿越云底（LCL）的无缝过渡。 |
| **中后期（全地球与场景集成）** | **#5 16-knot 全弦长日照图**、**#6 同介质轨道云图与球面旋转平流** | 打通地球轨道 → 局部低云同源过渡、晨昏线低太阳角阴影以及云对地形/水体统一投影。 |
