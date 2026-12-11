# 天气系统待办

## 黄昏云内闪：补足亮区的云层遮挡细节

状态：待办。2026-12-05 记录，暂不调参。

黄昏云内闪在实时档形成一片平滑的亮区；Teacher 的相同机位可以看到前景云块遮住部分闪光。后续在固定机位、曝光、种子和峰值相位下，对照实时档、参考档和 Teacher 的 1:1 裁切，检查暗部轮廓与细碎受光结构。同时复核闪光结束后的 TAA 残差和 1440p GPU 预算。

[现有对照和验收数据](../.ai/phase3-lightning-verify/cg-shape/weather-phase3-cg-delivery.md)

## Cloud Shadow Map 与大尺度体积雾 / 丁达尔光柱 / 雨幕协同

状态：待办。2026-12-11 记录，待后续进入体积雾与降水阶段再设计具体 pass 与预算。

### 架构落位结论

- **丁达尔光柱（crepuscular rays）与雨幕（virga / rain shaft）均不并入 `cloudMarch`**：二者位于云底之下贯通地表、山谷与建筑的空气空间，并入云步进会放大 3D 采样成本且难以与地形/建筑 Reverse-Z 深度自然截断。
- **不以屏幕空间径向模糊作为丁达尔主方案**（仅可考虑极低档兜底）：太阳出屏、侧逆光或背光（反云隙光）会失效/闪烁，且无法区分直射破云洞与厚雨层云底的漫射薄云槽（纯漫射透光槽物理上不会产生锐利光束）。

### 共享数据与一图四用

云系统后续按需输出一张轻量太阳视角 **Cloud Shadow Map**（如 `512²–1024²`，覆盖相机周边切面区域），存储**准直直射太阳透射率** `exp(-tau_direct)`（而非漫射亮度），并保持 Scene Worker 独占 GPU 编码：

1. **大尺度体积雾与丁达尔光柱**：仅在低空（例如 `< 18 km`）激活，高空与轨道平滑归零。近中景采用 Froxel 体积雾或 1/4 屏时域复用受影 Mie 单散射，沿 Reverse-Z 场景深度截断地形与 3D Tiles / Nanite 遮挡；降水边缘与高 `LWP` 区域适度提升湿气溶胶前向散射系数，同时厚云漫射槽因 `exp(-tau_direct) ≈ 0` 不会误出假光柱。
2. **受影空中透视（Shadowed Aerial Perspective）**：用真实云影积分替代 `src/render/features/volume/unifiedClouds/shaders/unifiedCloudMarch.wgsl` 中当前的 `overcastHaze` 经验压暗。
3. **地表 / 海面 / 建筑云影**：解决低仰角视角下强暴雨核正下方海面与底层大气仍按晴天直射光照亮的问题。
4. **雨幕 / 雨幡与暴雨能见度消光**：读取 `ucGlobalCloudTex` Layer 1 的 `precip` / `windU` / `windV` 与同一张 Cloud Shadow Map（阴影内呈暗铅灰、被云缝直射光击中时呈亮银灰），按 Reverse-Z 深度截断，并与后续近景雨丝粒子、地表湿滑/积水共用同一气象状态；暴雨核内高降水能见度消光同步消除低仰角透视至 140+ km 外云缘的违和感。

### 届时顺带复核的小项

- 暴雨核薄云槽的漫射亮度上限：评估 `unifiedCloudLighting.wgsl` 中 `skyBase` 的 `overDeck * 0.38` 与 `stormRelief` 上限（`1.85`），在极端强降雨核下核对是否需要压低局部最亮槽峰值（2026-12-11 `57.7 mm/h` 样片峰值约 `150–155`）。
- 远程中云遮蔽与完整三层验证：在主场景验证页挂载 `highCloudPacks` 复核 `CM = 1.00` 远处地平线衔接及 `midOverTrans = 0.22` 在 `180–240 km` 迎侧阳面云缘上的表现。
