# 全球云状态场与气象数据接入契约（Phase B）

本文记录 MapZeta 统一云系统（`src/render/features/volume/unifiedClouds/`）的全球天气状态场数据格式、分层语义、交互优先级，以及后续直接接入真实全球气象数据（如 ERA5、GFS、GPM IMERG 或静止卫星多通道反演）的零破坏扩展路线。

> 边界约束：`ucCompositeMaterialLayout` 在 WebGPU 默认限制下已使用 `13 + 3 = 16` 个 sampled/texture 绑定槽，因此全球状态场必须复用 `@group(1) @binding(13)`（`ucGlobalCloudTex`），不得随意新增独立纹理绑定。

## 1. 当前实现契约：Layer 0（4 通道 `RGBA8`）

- **投影与布局**：`2:1` 等距经纬投影（推荐 `4096 × 2048`，支持任意 `2:1` 尺寸），北极位于顶边（`v = 0`），南极位于底边（`v = 1`），经度沿 U 轴从 `-180°` 到 `+180°` 硬件周期环绕（U-repeat、V-clamp），全链路保持 **非预乘线性数值**（`premultiplyAlpha: 'none'`、`colorSpaceConversion: 'none'`、`rgba8unorm`、`ucMipBlitMain` 四通道直通下采样）。
- **通道语义**：

| 通道 | 名称 | 范围 | 物理语义 |
| --- | --- | --- | --- |
| `R` | `clCov` | `[0, 1]` | 低云族（CL）有效覆盖度（边界层淡积云、信风积云、副热带海洋层积云、锋面云座，代表海拔 `~1.8–2.0 km`） |
| `G` | `cmCov` | `[0, 1]` | 中云族（CM）有效覆盖度（斜压暖锋高层云、高积云幕、深对流过渡云裙，代表海拔 `~5.0–5.4 km`） |
| `B` | `chCov` | `[0, 1]` | 高云族（CH）有效覆盖度（急流卷云、卷层云幕、顺热成风外溢的深对流冰晶砧，代表海拔 `~8.6–9.6 km`） |
| `A` | `convIndex` | `[0, 1]` | 对流/层状云态指数（`0` = 稳定层状/副高海洋层积云，`0.5` = 斜压混合锋面，`1` = 强对流/ITCZ 积雨云核）。晴空区仍应保留平滑的区域气候背景先验，避免覆盖偏置调高时云态跳变。 |

- **极点连续性要求**：不得在 4K 状态图或运行时着色器中对高纬整圈做 `zonal_mean` / `ringMean` 均值涂抹（否则在深蓝晴海上会显出圆形灰垫）。等距投影极点若在原始源图中存在局部放射状捏合（如 NASA 源图南极 `< -84°`），应在离线/转码阶段通过正交极平面无捏合修补解决；运行时直接 U-repeat、V-half-texel-clamp 采样。
- **当前已实现的离线/程序化数据源（共享同一 `RGBA8` 契约，运行时通过 `registerGlobalCloudMap` 热切换）**：
  1. **NASA 卫星掩码分解（`--mode nasa`，已落盘于 `tools/unifiedCloudLab/generateGlobalCloudState.py`）**：基于随仓 NASA Visible Earth Blue Marble `global_clouds_4k.jpg`（公有领域），北极原生保留至 `90°N`、南极正交极平面无缝修补中心捏合，按感知光学厚度曲线、多尺度球面滤波、结构张量各向异性与三圈环流先验启发式拆解 `CL / CM / CH / convIndex`。**注意：单通道可见光掩码分解仅用于视觉级地球渲染，不能冒充真实降雨或云顶高度反演真值。**
  2. **程序化全球环流合成（`--mode procedural`，已落盘于 `tools/unifiedCloudLab/generateGlobalCloudState.py`）**：基于纯 3D 球面无接缝噪声合成赤道 ITCZ 对流团、副热带海洋层积云海与 6 个尺度/手性错落的温带斜压气旋锋面。

## 2. 后续扩展契约：直接接入真实全球气象数据（用户需求备忘）

用户于 2026-12-10 明确要求：**后续需支持直接接入真实全球气象数据，以真实区分干阴天、层状连阴雨（雨层云）与强对流雷暴，并驱动全球风场与降水视觉效果。**

实施时遵循“零新增 binding、零破坏语义”的扩展方案——将 `@group(1) @binding(13)` 从 `texture_2d<f32>` 升级为 **2 层 `texture_2d_array<f32>`**（暂不提前创建空占位纹理或空执行器，待真实消费端落地时同步升级）：

- **Layer 0 (`RGBA8`)**：沿用上表 `clCov`（如 ERA5 `lcc`）、`cmCov`（`mcc`）、`chCov`（`hcc`）、`convIndex`（由 `CAPE`、500 hPa 垂直速度 `ω` 或红外云顶亮温 `CTT` 归一化映射）。
- **Layer 1 (`RGBA8`)**：真实水文与动力场（真实气象直接导入；程序化模式按锋面/眼墙动力学同步写出；单图旧输入由默认常量回退）：
  - `R` — `precipRate`：对数映射归一化降水率（如 ERA5 `tp` / GPM IMERG `mm/h`），真实区分干阴天、小到中雨与强对流暴雨，供雨层云垂幕、地表湿润与粒子降水复用。
  - `G` — `liquidWaterPath`：归一化柱液态水路径（如 `tclw` / `cwp`），控制同覆盖率下薄层云（亮灰白）与厚雨层云（暗灰压城）的消光密度与云底透光暗度。
  - `B` — `windU`：低/中对流层代表纬向风分量（线性映射，如 `[-60, +60] m/s → [0, 1]`）。
  - `A` — `windV`：低/中对流层代表经向风分量（`[-60, +60] m/s → [0, 1]`）。
- **统一中间格式与分级策略（`mapzeta.globalWeatherState.v1`，2026-12-11 用户确认：全球 `0.1°` + 局部 `1–3 km` 嵌套）**：
  - **单一权威契约、渲染零分支**：真实 NetCDF（`.nc`，多为 NetCDF-4/HDF5）后台转码、卫星反演分解、以及无数据时的按 `seed` 随机程序化生成，全部输出同一套**无预乘无损 PNG（或无损 WebP）+ 轻量 `manifest.json`**（禁用有损 JPEG/WebP，防止通道串色与 `A` 通道失真）。
  - **不做全球 20 级 XYZ 瓦片金字塔**（避免散瓦片时序撕裂、跨块阴影 gutter 与海量小文件），改用与气象嵌套网格一致的两级组织：
    1. **全球底图（`global`）**：单张 `2:1` 整球无损图 + GPU 全链硬件 mipmap（`ERA5 0.25°` 原生 `1440 × 720`，`ECMWF 0.1°` 原生 `3600 × 1800`，卫星/程序化 `2048 × 1024` ~ `4096 × 2048`；不强制低分辨率 `.nc` 放大到 4K）。可选附 `1` 张 `preview` 粗图（如 `900 × 450`）实现秒开后再热替换高清图。
    2. **局部加密嵌套域（可选 `regions[]`，`1–3 km` WRF / 台风 / 雷达拼图）**：按经纬框 `boundsDeg: [west, south, east, north]`、边界平滑羽化 `featherDeg`、分辨率优先级 `priority` 描述（超大区域如全国 `1 km` ≈ `6000 × 4500` 可直接拆成若干带 4 px gutter 的 `2048²` `region` 条目复用同一 schema）。仅在相机视域逼近且高度进入高分需求段时由 **Resource Worker** 懒加载并通过 `MessagePort` transfer 给 **Scene Worker**，远离即释放。
    3. **（仅极端扩展）**：若未来接入全球 `≥ 8K–16K` 实时静止卫星拼接流，再在同一 `manifest` 下扩展 `4–5` 级粗金字塔 `tiled` 模式。
  - **Binding 预算演进（暂不提前加空纹理或空占位）**：启用 `layer1` 时将 `@group(1) @binding(13)` 升级为 2-layer `texture_2d_array<f32>`；未来同步挂载局部 `region` 嵌套纹理时，通过合并静态采样器腾出槽位或放入独立 bind group，继续守住 WebGPU 默认绑定上限。
  - **`.nc` 转码归一化要点**：经度 `0°..360°` 滚动半宽对齐至 `[-180°, +180°)` 并规整偶尺寸 `2:1`（如 `721 → 720`）；`NaN` / `_FillValue` 必须在入图前清洗（禁止污染 GPU mipmap）；3D 气压层云场先按低/中/高气压段做最大-随机重叠合成至 2D-Array（仅局部台风/强风暴特写再考虑独立局地 3D 体栅格）。若后续需支持网页直拖本地单个 `.nc`，仅在 **Resource Worker** 挂薄解码适配器（NetCDF-3 轻解析 / NetCDF-4 懒加载 `h5wasm`）转出同一内存栅格缓冲。
  - **最小 `manifest.json` 形态（未实现加载器，仅冻结目标契约）**：
    ```json
    {
      "schema": "mapzeta.globalWeatherState.v1",
      "sourceKind": "real-nwp",
      "sourceLabel": "ECMWF 0.1deg + Regional 1-3km",
      "seed": null,
      "width": 3600,
      "height": 1800,
      "layer1Scale": null,
      "frames": [
        {
          "timeIso": "2026-06-21T12:00:00Z",
          "preview": "20260621T1200Z_p.png",
          "layer0": "20260621T1200Z_l0.png",
          "regions": [
            {
              "id": "east-asia-3km",
              "boundsDeg": [72, 14, 138, 56],
              "featherDeg": 1.2,
              "priority": 10,
              "width": 2200,
              "height": 1400,
              "layer0": "20260621T1200Z_ea3km_l0.png"
            }
          ]
        }
      ]
    }
    ```
  - **来源诚实标识**：`sourceKind`（`"real-nwp" | "satellite-derived" | "procedural"`）**不改变渲染分支**，仅用于 UI 与文档明确标注来源，缺乏真实气象水文数据时不得宣称为实时实况降水。
  - **多时次演进**：预报/历史回放采用双缓冲整球（及激活 `region`）帧权值插值或沿 `windU/windV` 半拉格朗日平流过渡。

## 3. 交互与覆写优先级（兼顾全球漫游与局地预设）

1. **全球状态场（权威底图）**：当 `globalClimateDrive = true`（地球漫游 / 主场景全球云默认定位）时，轨道至近地统一读取全球 4 通道状态场，避免俯冲过程“变脸”。
2. **用户现有滑块（相对微调，不锁死）**：`globalClimateDrive = true` 时，`Coverage`、`Density`、云高、`Shape/Detail`、`Curl/Wisp`、光照与风切变仍可实时调节，语义为相对全球状态场的平滑偏置/倍率。
3. **局地固定模式 / 局部覆写**：
   - `globalClimateDrive = false`：由手动参数与局地 5 套气象预设直接控制（确保任意经纬度可 100% 稳定复现指定构图）。
   - 后续按需可扩展**局地羽化覆写圈**（中心经纬度、半径、过渡羽化带宽及目标 `(cl, cm, ch, conv, precip)`），在保持全球其余区域为真实气象的同时，于指定城市/空域平滑过渡至目标天气。
