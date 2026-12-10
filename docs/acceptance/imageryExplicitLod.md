# 显式 mip 级别的区域外跳过：候选未保留

2026-11-03。状态：画质与生命周期通过；预设的 GPU 收益门槛未通过，原 Shader 已恢复并重建三入口。M14.5 仍未完成。

## 做了什么

唯一因素：`imagerySurfaceFragment.wgsl` 中，循环前在统一控制流里求一次插值坐标导数、每页取一次尺寸；每个影像关联先按原 inclusive 矩形判断覆盖，不覆盖直接跳过，覆盖时按 `0.5*log2(max(|dx|²,|dy|²))` 求 mip 级别并 `textureSampleLevel`。区域内顺序、alpha 和混合表达式不变。它与已拒绝的 imageryZeroContribution 的区别只是不再每个关联求一次导数、改用显式级别取样。

计划与基线：`artifacts/migration/imageryExplicitLod/plan.md`、`baseline/manifest.json`（561 个当前产品/core 文件 SHA）。测试工具只把固定的 492 产品文件数改成配置项 `productFileCount`（默认仍 492）。执行前 typecheck、三入口构建和 imagerySurfaceDraw 原生门禁通过；入口整卡 GPU 6%。

## 结果

`runs/2026-11-02T17-55-24-521Z/`，一个 browser、B/V/V/B 四个 Scene，每 case 两个 Scene 共 128 帧。

| 主要 512 case | 基线均值 ms | 候选均值 ms | 降低 |
| --- | ---: | ---: | ---: |
| 2 批（整块一次画完） | 0.6523 | 0.7665 | -17.5% |
| 101 批（拆成很多小批） | 0.7122 | 0.5432 | 23.7% |

画质：两个候选 Scene 512 reference 各 9 像素差 1，其余 case 0；基线首尾、查询前后一致；资源/请求清零、两个真实 Worker 正常关闭、错误 0。

基线首尾漂移明显（2 批 0.559→0.746 ms），但候选在 2 批时两个 Scene 都高于相邻基线，结论方向稳定。

## 解读与限制

- 与 imageryZeroContribution（2 批 -1.8%、101 批 39.4%）同一规律：逐像素跳过在长循环（一个 draw 里约 300 个关联）中更慢，在短循环（拆成很多小批）中更快。显式级别没有比逐关联求导数更好。
- 实景 100 层的影像批数取决于两页数组分批：初始约 73 批/瓦片、恢复后约 15 批/瓦片，更接近 101 批 case；但按冻结规则不能据此保留。
- 这是 quad 组件成本，不是完整 100 层 FPS。

候选全文：`artifacts/migration/imageryExplicitLod/candidateShader.wgsl`；预算已终止，不自动重跑。
