# MapZeta 统一单层体积云设计方案（隔离预览 · Phase A）

日期：2026-12-07。状态：需求已与用户对齐，开始 M1 隔离预览实施。

> 本方案全程在独立隔离目录与隔离构建（端口 `41878`）中验证。**不删除现有 4 套云实现（`planet-parcel` / `legacy` / `regionalSea` / `weather`），不覆盖正式 `dist/` 与 `41874` 演示。**

## 1. 对齐后的核心需求

1. **分阶段推进**
   - **Phase A（当前）**：先打磨**普通单层全球云**的近景造型、穿云细节、全时段昼夜光照与运动稳定性，验收满意后冻结基线。
   - **Phase B（后续）**：将全球卫星云图作为宏观分布概率/水汽场接入同一接口，打通 400 km 轨道 → 近景连续过渡。
   - 暂不混入 8 种天气预设、台风、雨幕与闪电；保留既有公共接口不变。
2. **视觉目标：three-geospatial 布局 + Nubis / Nubis³ 细节**
   - **宏观布局与空气感**：厚云底能连片，浅积云与云带边缘自然露出蓝天，薄云具备空气感，远景云带平滑融进地平线大气霾（消除平直硬切浮空白带）。
   - **近景与穿云细节**：强体块、锐利菜花云头（cauliflower billows）、强明暗对比（受光亮脊 + 凹腔暗缝 + 云底厚实起伏），横移时前云移开能看清后云；**禁止全局单向固定倾斜**（消除原 `localLift` 中 `crownShear = 0.70` 导致的云脊齐倒问题）与固定轴向拉伸（`0.85:1.20`）。
   - **全时段昼夜**：正午不偏灰、厚云底不死蓝发平；晨昏保留约 6° 低太阳**夕照金边**与日出太阳盘；夜间月光合理、无异常橙斑。
3. **高级云内透光与反复反射（Teacher → Student 小模型，不计入实时耗时）**
   - 同一份密度场解耦三种可切换光照后端：
     - **`teacher`（不计入 1/3/5 ms 预算）**：真实多阶物理路径追踪（Woodcock delta / ratio tracking + 多重散射 NEE + 天空半球 + 地表-云底多次互反射），既作为画面上限真值参照，也作为小模型训练样本导出器。
     - **`student`（计入实时预算）**：沿用仓库 `blocked mat4x4f` MLP + **2×`rgba16float` 3D 滚动光照缓存**（默认 8 维，预留第 3 通道给方向性云间互反射 A/B 对照）+ 主射线 1～2 次近距高频微阴影探针保住菜花暗缝锐度。
     - **`analytic`（计入实时预算）**：HG + Draine 多重散射 + 抖动锥形光步进 + Beer-Powder + 天光/地面反弹，用于实时调形与无权重基线。
   - Teacher 导出 **12 维目标**：`sunOrders`（4 阶直射与深层透光）+ `skyVis`（3 阶天空半球可见度）+ `groundBounce`（1 维地表-云底互反射）+ `directionalBounce`（4 维方向性云壁间互反射）。
   - 输入特征 **32 维（`array<vec4f, 8>`）**全部采用纯几何与密度统计量，不绑定天气预设编号或硬编码世界噪声，确保 Phase B 接入全球卫星云图概率场后无需推倒重训。
4. **GPU 预算（不含大气）**
   - **低（移动真机）**：≤ **1 ms**
   - **中**：≤ **3 ms**
   - **高（RTX 4080 Laptop，2560×1440）**：≤ **5 ms**，完整场景目标 **60 FPS**（16.67 ms/帧）
   - 大气采用 **`standard`（中等）**档（不启用高档 `horizonPerspective`），目标约 **~1 ms**，单独记录、不计入云预算。
   - `teacher` 路径追踪与样本导出**单独标记，不计入实时预算**。
5. **硬性工程边界**
   - Scene Worker 独占 GPU、Shader、原生 Worker rAF 和单次 `queue.submit`；main 仅负责 DOM/输入/参数/生命周期。
   - CPU Float64 ECEF 坐标；GPU 严格 high/low 相对相机相减 + 精确二次球面高度，3D 噪声周期相位在 CPU 双精度取模（禁止塌缩成 Earth-scale 单 `f32`）。
   - 统一 Reverse-Z 深度截断；独立精简全屏三角形顶点着色器；优先 NVIDIA 实机验证（显式核对 `adapterInfo.vendor === 'nvidia'`）。

## 2. 资产复用与来源记录

### 2.1 仓库现有资产（M1 直接复用）
- `src/render/features/volume/clouds/assets/local_weather.png`（512×512 RGBA8，Takram `three-geospatial`，MIT）
- `src/render/features/volume/clouds/assets/turbulence.png`（128×128 RGBA8，Takram `three-geospatial`，MIT）
- `src/render/features/volume/clouds/assets/shape.bin`（128³ R8，Perlin-Worley 基础体块，MIT）
- `src/render/features/volume/clouds/assets/shape_detail.bin`（32³ R8，高频 Worley 细节，MIT）
- `src/render/features/volume/clouds/assets/stbn.bin`（128×128×64 R8，时空蓝噪声；沿用既有 `sources.json` 许可备注）
- `.ai/phase1-weather-dist/assets/clouds/weather/weather_noise_64.rgba8`（64³ RGBA8，MapZeta 四通道三维湍流/卷曲噪声）

### 2.2 `D:\embergen` 现有流体 VDB 资产（M2 英雄云头融合）
- `D:\embergen\UE云资源\JangaFX-CloudPack`：10 个 EmberGen 流体模拟积云 VDB + `cloud_generator.ember`，**CC0 公有领域协议**（`JangaFX LLC`）。
- 备用库：`bnine-VDB-Clouds`（20 个）、`Chaos-Phoenix`（8 个大型积云/散云/砧云）、`CGHEVEN-Congestus-50`（1 个）、`Russ-Cloud-VDB`（5 个）、`Brandon-Cirrus`（300 个，留作后续高云层）；必要时可使用本机 `D:\embergen\EmberGen.exe` 补充生成。

## 3. 代码组织（隔离模块）

- `src/shared/volume/UnifiedClouds.ts`：纯数据配置、质量档位、光照后端枚举、Teacher/Student 特征与目标维数契约、边界参数校验。
- `src/render/features/volume/unifiedClouds/shaders/`（纳入 `npm run check:wgsl` 扫描）：
  - `unifiedCloudVertex.wgsl`：独立 4 行全屏三角形顶点入口。
  - `unifiedCloudCommon.wgsl`：Uniform 布局、相对相机高精度球面几何、硬件半像素插值大气 LUT 采样、等比无倾斜宏观气象场接口。
  - `unifiedCloudField.wgsl`：Nubis² 维度剖面 + 多 3D 纹理（`shape` + `weather_noise_64` 3D curl + `shape_detail` billow/wisp + `turbulence` + M2 VDB 图集槽位）密度场。
  - `unifiedCloudFeatures.wgsl`：32 维纯几何/密度特征提取契约（供 M3 Teacher 导出与 Student MLP 推理共用）。
  - `unifiedCloudLighting.wgsl`：HG+Draine 多重散射相位、白天次光源裁剪、`analytic` 锥形光步进 + Beer-Powder + 天光/地面反弹、`teacher` 渐进 Monte Carlo 路径追踪多重散射。
  - `unifiedCloudMarch.wgsl`：粗/细步进跳空主积分（支持 `low`/`medium` 4×4 Bayer、`high` 2×2 Bayer、`reference` 1×1 无历史）与 `teacher` 渐进累积入口。
  - `unifiedCloudResolve.wgsl`：按有效 tap 加权的云时域重建（修复晴空边缘 `front < 0` 整块拒收导致的闪噪与糊边）。
  - `unifiedCloudAtmosphereView.wgsl`：`standard` 档 `skyView` 与 `aerialPerspective`（硬件过滤 T/MS + 白天跳过微弱月光）。
  - `unifiedCloudComposite.wgsl`：地表（含云投影阴影）、`standard` 大气、日月盘、云层线性合成、色调映射（AgX / Cesium ACES / UE Filmic）与蓝噪声抖动。
- `src/render/features/volume/unifiedClouds/UnifiedCloudRenderer.ts`：与 Scene Worker 绑定的渲染器类，管理稳定 GPU 资源、单编码器编码、提交后历史翻转、原生 `timestampWrites` 计时与完整销毁归零。
- `tools/unifiedCloudLab/`：隔离构建脚本 `build.mjs`、本机预览服务 `serve.py`（`http://127.0.0.1:41878`）、Worker 入口 `sceneWorker.ts`、交互页 `index.html` / `lab.css` / `main.ts`、NVIDIA 1440p 自动验收截图脚本 `capture.mjs`。

## 4. 里程碑

- **M1**：隔离预览 + `standard` 大气 + 仓库现有多 3D 纹理连续单层云 + `analytic` 实时光照 + **`teacher` 渐进 Monte Carlo 多重散射真值** + 改进时域重建 + NVIDIA 2560×1440 原生截图与 GPU 时间戳验收。
- **M2**：打包 `JangaFX-CloudPack`（CC0）精选 VDB 为 3D 图集（含 AO 与保守 SDF），接入 `vdbAtlas` 槽位与连片云底融合，打磨单层云与昼夜光影至用户满意。
- **M3**：冻结 32 维特征契约、批量导出 Teacher 12 维训练样本、接入 `student` MLP（blocked `mat4x4f`）+ 3D 滚动光照缓存 + 高频近距微阴影混合路径。
- **M4**：横移/急停/缩放时域稳定性精修与三档预算收敛（高 ≤ 5 ms / 中 ≤ 3 ms / 低 ≤ 1 ms），冻结 Phase A 基线后进入 Phase B 轨道云图概率对接。

## 5. 进展与调研补充记录（2026-12-07）

### 5.1 M2 当前状态（已构建并运行于 `http://127.0.0.1:41878/`）
- 英雄云方案已从全层低分辨率 `JangaFX` 替换升级为 **Plan A 稀疏高耸独立英雄塔云**（`256×256×96` `rg8unorm`，`12.0 MB`，`2×2` 瓦片 `128×128×96`，`R` 为线性密度、`G` 为 18 方向半球 AO），采用无跨格裁切的 **1-cell 查找**（`VDB_CELL_M = 6600 m`），仅按世界距离（`60–92 km`）平滑淡出，近景叠加 `shape2 + detail + micro` 亚体素细节。
- 默认 `cinema` 图集（可通过 `tools/unifiedCloudLab/packVdbAtlas.py --pack=cinema|anvil|bnine` 切换）：
  - `T0`：`Disney_WDAS_Cloud`（`wdas_cloud_quarter.vdb`，**CC BY-SA 3.0**；注：原资产一侧背面存在艺术家裁切平面，远景侧逆光偶可见）。
  - `T1–T3`：`Chaos-Phoenix` `Cumulus_A / B / C`（`Smoke_phx` 网格；仅作本地隔离预览评估，正式发布前须核验商业许可）。
- `Renders/ue59-cloud-overview.png`（`D:/embergen/ue-cloud-lab-ue59/Renders/ue59-cloud-overview.png`）作为后续层积云连片起伏参考。

### 5.2 `D:/embergen/ue-cloud-lab-ue59` 高空/薄云资产调研（备选后续高云层）
已核查该目录 `README.md`、三份 `provenance.json`、`.npy` 原始场与重光照对照图：全部采用**纯物理标量光学厚度 `τ(x, y)` × 归一化三维垂直剖面 `p(x, y, z)`**（`σ = τ·p / H`，柱积分误差 `< 1e-6`，`source_RGB_used_as_shader_color: false`，可全时段物理重光照）：

| 数据集 | 云型 | 高度范围 / 厚度 | `optical-depth.npy` (`float32`) | `normalized-profile.npy` (`float16`) |
| --- | --- | --- | --- | --- |
| `PhotoPairFeatherVeil` | 丝缕薄云（卷云/卷层云） | `5,944–6,056 m`（`112 m`，`depth_sigma = 2.7–6.5 m`） | `(1168, 1272)`，`τ ∈ [0, 1.76]`（`p50=0.32, p99=1.23`） | `(96, 472, 512)` |
| `PhotoPairWaveBank` | 波状云层（高积/层积波状云） | `2,930–3,070 m`（`140 m`，`depth_sigma = 3.5–8.5 m`） | `(1368, 1272)`，`τ ∈ [0, 2.28]`（`p50=0.55, p99=2.17`） | `(96, 552, 512)` |
| `ReferenceCloudVertical` | 高空云带 | `2,904–3,096 m`（`192 m`，`height_sigma = 20–38 m`） | `(440, 772)`，`τ ∈ [0, 1.65]`（`p50=0.12`） | — |

- **推荐接入方式（估算 `~0.06–0.10 ms` @ `2560×1440`，禁止塞进 40 m 积云步进器）**：
  1. 按 `observation-mask.npy` 裁去未观测边缘，做无缝化/去重复（stochastic hex 或双旋转混合 + 宏观晴空掩膜）。
  2. 离线打包为 `1024×1024` `rg8unorm` / `rgba8unorm`（可选将 `D:\embergen\UE云资源\Brandon-Cirrus` 投影 VDB 放入 `B` 通道）。
  3. 在 `unifiedCloudComposite.wgsl` 内做 1 次解析球壳求交（`6–8 km` 卷云 / 可选 `~5 km` 波状层）+ 2 次 2D 采样（中心 `τ` + 向阳偏移梯度 `τ_sun`）；仅当相机贴近该层（`|h - h_high| < 400 m`）时平滑升级为 4 步解析高斯垂直积分。
- **注意事项**：三套数据均为单张照片反演的静态非平铺局部片（须裁边与无缝化处理）；参考照片版权随本地 `reference-original.jpg`，正式发布前须核验许可。
