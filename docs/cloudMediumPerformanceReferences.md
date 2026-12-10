# Medium 档体积云与大气的 2 ms 预算

2026-11-21。MapZeta 的目标是在本机物理分辨率 2560 × 1440 下，将体积云与大气合计控制在每帧 2.0 ms GPU 时间内。240 Hz 的整帧时间为 4.167 ms。下列公开数据各有硬件、视角与计时范围，页码均为 PDF 阅读器从 1 开始的页序。

图库保留了云下和云上两组匹配视角，也收录了作者公开画面及本机渲染截图，均可放大查看。[体积云效果对照图库](../artifacts/migration/cloudVisualComparison/2026-11-21/index.html)

## Medium 必须保留的画质

**已知画质问题 · 云下迎日时高云出现过于平行的长条纹（2026-11-22，待修）。** 复现使用太阳高度约 6° 的云下轨迹第 31 次提交。左侧亮带在原始云不透明度和叠上天空的最终画面里都可见。该区 13,653 个有云采样的代表高度都在 7.5–8.0 km 高云层内，投影到画面的天气纹理 B 通道与原始不透明度相关系数为 0.963。后续云形调整优先单独检验高云覆盖纹理的方向性，保留此机位、金边和原始贴图作对照。优化主积分期间沿用相同材质。[用户标注原图](../.ai/subagents_tasks/2026-11-22/cloud-ground-one-sample/runs/audit/reported-sunward.png) · [同帧云色、不透明度和天空](../.ai/subagents_tasks/2026-11-22/cloud-ground-one-sample/runs/audit/reported-parts.png) · [投影和取样证据](../.ai/subagents_tasks/2026-11-22/cloud-ground-one-sample/diagnostic/weatherReview.md)

四个箭头尖端在两种 Bayer 采样相位都没有云贡献，完整场景显示天空，所有箭头附近的原始深度记录均无地表截断。右中窄口上侧所见云的代表高度约 1.03 km，下侧约 7.64 km。最右开口的两侧则都落在低云内。后续评审同时检查云隙两侧的形状和层次，结合完整场景判断自然度。[逐点读数及纵向剖面](../.ai/subagents_tasks/2026-11-22/cloud-ground-one-sample/runs/audit/reported-parts.json)

**夕照金边。** 以本机太阳高度约 6° 的云下迎日截图为基线。薄云边缘透出暖金色，云体越厚，透过的直射光越弱。优化时固定太阳方向和曝光，对照慢移、连续滚轮缩放及停手的原速画面。若仍在受光的同一片薄云边反复明灭，或缩放时金边拖离云体，视为画质退步。整体云色与大气的调色留到性能优化之后。[本机夕照基线原图](../artifacts/migration/cloudVisualComparison/2026-11-21/frames/mapzeta-sunset.png) · [太阳、曝光及薄云透光记录](../.ai/subagents_tasks/2026-11-21/cloud-solar-light-volume/review.md)

**首个云形候选选初代 Nubis（《地平线：零之曙光》）。** 在同一片天空中，大团、小团和疏开的云带都有自己的轮廓，云隙能显出远近关系。第一版用 MapZeta 现有的天气图、基础三维形状纹理和垂直密度曲线表达这些特征，沿用当前采样预算。[初代 Nubis 实机图](../artifacts/migration/cloudVisualComparison/2026-11-21/frames/nubis-ps4.png)

单团积云的造型可对照 Frostbite。日常积云看图 46 的厚薄变化与开口，浓云看图 49 的中部堆高、两侧薄云和前后遮挡。减少采样后，复核这些轮廓是否仍清楚，以及云底是否出现等距横纹或糊成整片。[普通积云，图 46](../artifacts/migration/cloudVisualComparison/2026-11-21/frames/frostbite-cumulus.png) · [积雨云，图 49](../artifacts/migration/cloudVisualComparison/2026-11-21/frames/frostbite-storm.png)

**高空云场分布参考 three-geospatial 官方富士山场景。** 俯看时保留大小不同的云团和能看见地形的云隙，近处能辨认独立轮廓，远处随空气透视逐渐融在一起。[富士山原图](../artifacts/migration/cloudVisualComparison/2026-11-21/frames/takram-fuji.jpg)

图库中早期迎日原图使用 Low 大气。首组 Medium 实测使用项目档位 `standard`、相同相机轨迹、真实太阳、HDR 和 TAA。初代 Nubis 风格候选保留了夕照暖边，云上云隙更开，山脊前的低云更密。山脊移动实际呈现由 10.25 降至 7.80 FPS，回程 6 帧的补射线中位数由 47.51 增至 111.38 ms。两端各 197 个诊断帧，仅主积分就全部超过 2.0 ms。该造型留作隔离美术候选。[本机四机位实测](../.ai/subagents_tasks/2026-11-21/cloud-nubis-shape/review.md) · [云形与夕照并排图](../.ai/subagents_tasks/2026-11-21/cloud-nubis-shape/visuals/comparison.jpg)

### 后续云形与帧率对照

现有 MapZeta 云形作基线。先比较初代 Nubis 造型，随后把图库里的 Frostbite 积云与积雨云、three-geospatial 云场、Nubis³ 近景浓云、Unity HDRP、UE 默认云和 weBIGeo 层云逐一放到同一 MapZeta 渲染路径下比较。每次只换一套云形资产及其密度参数，各参考项目公布的耗时单独保留。[候选云形与出处](../artifacts/migration/cloudVisualComparison/2026-11-21/index.html)

使用本机 2560 × 1440，固定 Medium、纹理规格、采样预算、名义云量、太阳方向、曝光和 HDR/TAA，在云下、云上和近地山脊重放相同的静止、移动及缩放片段。同步记录屏幕中实际有云的像素占比，同一云量设置在不同造型下可能覆盖不同面积。

以浏览器实际呈现的 FPS 和 p95/p99 帧间隔判断是否掉帧，Worker 提交速率单列。用 GPU 时间戳比较云主积分、补射线和云与大气的合计耗时，记录超过 2.0 ms 的帧数。若两版都跑满 240 Hz，GPU 耗时仍能显示哪种造型留下了更多余量。每组保留同机位画面，复核夕照金边和运动中的轮廓。

## Medium 每帧预算建议

以下是本机 2560 × 1440 的初始分配，单位是每帧 GPU 毫秒。各项可以根据实测调剂，云与大气合计上限为 2.0 ms。

| 环节 | 建议预算 | 包含的工作 |
| --- | ---: | --- |
| 云主积分 | 1.0 ms | 沿视线求密度、太阳自阴影与散射，在主射线内求值的云前空气 |
| 云历史重建与升采样 | 0.3 ms | 重投影、深度与历史有效性判断、邻域重建、标记需要补算的区域 |
| 当帧补射线 | 0.2 ms | 对缺少可靠观测的像素重新积分，包含这些射线各自的光照与空气求值 |
| 天空、大气与最终合成 | 0.3 ms | 大气 LUT 的当帧更新、天空、空气透视和共用显示通道中云与大气增加的成本 |
| 地表云影 | 0.1 ms | 当帧云影图更新及地形、模型读取云影增加的成本 |
| 余量 | 0.1 ms | 吸收相机运动或资源刷新带来的波动 |
| **合计** | **2.0 ms** | |

看整帧联合成本时，建议把 1.8 ms 作为预警线，超过 2.0 ms 的帧计入超预算次数，刷新帧也计入。下方的云下固定实测说明主积分需要单独提速，山脊回程实测说明移动时还要限制昂贵补算的工作量。这些分项用于设计和定位；画质验收仍覆盖薄云、山脊遮挡和连续缩放。

## Guerrilla 在 PS4 上如何做到 2 ms

2017 年讲义给出了标准 PS4 同一游戏画面的逐项计时。相机朝向地平线，地形遮住一部分云，云约占半屏。作者在 2022 年回顾初代 Nubis 时还给出工作缓冲 480 × 270、输出 1920 × 1080，每个 4 × 4 块每帧更新一个位置。[2017 讲义第 95–98 页](https://d3d3g8mu99pzk9.cloudfront.net/AndrewSchneider/Nubis-Authoring-Realtime-Volumetric-Cloudscapes-with-the-Decima-Engine-Final.pdf#page=95) · [GDC 2022 第 40–41 页](https://media.gdcvault.com/GDC+2022/Speaker+Slides/TheReal-timeVolumetricSuperstormsOfHorizonForbiddenWest_Schneider_Andrew.pdf#page=40)

| 同一画面，依次启用 | 云 GPU 时间 | 具体省去的工作 |
| --- | ---: | --- |
| 已启用时域重投影 | 22.00 ms | 用稀疏的当前采样和上一帧结果重建画面 |
| 自适应步长与噪声 LOD | 8.10 ms | 空域以大步长、低频密度搜索，进入云体才恢复小步长和高频细节 |
| 仅在密度非零时求光照 | 3.34 ms | 空采样不再发射朝向太阳的次级采样 |
| 裁掉云壳地平线以下的不可见区域 | 1.81 ms | 在开始步进前剔除该镜头看不到的云壳 |
| 再按场景深度保守剔除遮挡区域 | 1.20 ms | 以较粗的场景深度保留可能新露出的天空，减少前景后方的整条射线 |

2017 版还披露了采样如何分配。视线预算随仰角从 54 到 96 个位置。高频噪声只侵蚀基础形状，因此可以先采低频形状。连续 10 次细采样为空就返回粗搜。只有有密度的细样本才沿太阳方向取 5 个锥形密度样本，沿途调整 LOD。高频细节能否在基础形状以外凭空增加密度，是将此法用于自定义云材质前要核对的条件。[带讲者注释的第 95 页](https://d3d3g8mu99pzk9.cloudfront.net/AndrewSchneider/Nubis-Authoring-Realtime-Volumetric-Cloudscapes-with-the-Decima-Engine-Final.pdf#page=95)

2022 年讲义还列出未优化超过 60 ms，最终随云型和覆盖率在 1.2–2.0 ms 之间。2017 年官方摘要将早期低于 2 ms 的结果归于云原型，并将生产环境的大气整合列为后续工作。公开计时未分列贴图更新、重建、合成及整套大气每项的成本。2015 年讲义还提到重投影越出画面时用当帧低分辨率结果补上。这给出了控制边缘工作量的实际先例。[2017 官方说明](https://www.guerrilla-games.com/read/nubis-authoring-real-time-volumetric-cloudscapes-with-the-decima-engine) · [2015 讲义第 93–95 页](https://advances.realtimerendering.com/s2015/The%20Real-time%20Volumetric%20Cloudscapes%20of%20Horizon%20-%20Zero%20Dawn%20-%20ARTR.pdf#page=93)

云下满屏和飞入云层要单独看。后一代超级风暴特效在全屏仰视时允许到 4 ms，半屏允许 2–3 ms。PS5 的 Nubis³ 在另一张飞行画面上，以 200 m 划分近远段，近处用 480 × 270，远处用 960 × 540 保住细轮廓，同一帧从 4.0 降到 2.1 ms。作者也展示了代价，近处尖锐、致密的特征会有更多像素感。两种方案的场景、分辨率与数据结构均已变更。[GDC 2022 第 108–111 页](https://media.gdcvault.com/GDC+2022/Speaker+Slides/TheReal-timeVolumetricSuperstormsOfHorizonForbiddenWest_Schneider_Andrew.pdf#page=108) · [Nubis³ 第 182–185 页](https://d3d3g8mu99pzk9.cloudfront.net/AndrewSchneider/Nubis%20Cubed.pdf#page=182)

## 可以交叉核对的计时和源码

| 资料 | 作者实测或源码入口 | 对 MapZeta 的用途 |
| --- | --- | --- |
| Frostbite 课程讲义，§5.10 表 4 | Xbox One 朝地平线，云覆盖屏幕 3/5，每 pass 16 个样本，多次散射近似取 N=2。云主视图以半分辨率渲染，720p 输出耗时 0.91 ms，1080p 输出耗时 1.60 ms，平面反射另计 | 作为第二套引擎的独立依据。对照时同时记输出分辨率、内部尺寸、有效覆盖及光照设置。[EA 原文第 45 页](https://media.contentapi.ea.com/content/dam/eacom/frostbite/files/s2016-pbs-frostbite-sky-clouds-new.pdf#page=45) |
| Hillaire 的大气论文与作者示例 | NVIDIA GTX 1080、1280 × 720、白天地面视角。天空及空气透视最后的屏幕绘制 0.14 ms，计入文中 LUT 工作的合计 0.31 ms。从太空看行星的示例合计 0.50 ms | 核对透射率、多次散射、天空视图和空气透视各自的更新成本。单独计算本机大气预算，避免把别的硬件上的天空与云耗时直接相加。[论文第 7 节及表 2](https://diglib.eg.org/server/api/core/bitstreams/f17c98cb-60c8-4a58-b459-181dd009ef4e/content#page=8) · [作者可运行示例](https://github.com/sebh/UnrealEngineSkyAtmosphere) |
| TU Wien 的 weBIGeo 地理云 | RTX 5070 Ti，输出 2560 × 1440，云 pass 为 1280 × 720。论文正文报告高覆盖场景**开启云时的平均 GPU 帧时间**为 2.25 ms。实验使用原生 Dawn、瓦片已驻留。其气象密度来自预处理的 ICON-D2 数据 | 与本机输出尺寸相同，有实际 WGSL。可直接读 `step_coarse`、`step_fine`、`sample_light_energy` 及升采样历史约束。论文也记录了细小云团和积云表面细节损失。[论文第 35、37–38 页](https://www.cg.tuwien.ac.at/research/publications/2026/muth-2026-clouds/muth-2026-clouds-thesis.pdf#page=35) · [固定版本积分着色器](https://github.com/Qendolin/webigeo-clouds/blob/087400333bcfbc04c4ce306578b7b4a6b1403dce/webgpu_engine/wgsl_shaders/render_clouds.wgsl#L370) · [升采样着色器](https://github.com/Qendolin/webigeo-clouds/blob/087400333bcfbc04c4ce306578b7b4a6b1403dce/webgpu_engine/wgsl_shaders/upscale_clouds.wgsl#L64) |
| Unity HDRP 的积分源码 | `TraceVolumetricRay` 中连续空采样触发粗搜，粗搜索命中后回退一步。昂贵光照受有效密度控制，朝光采样另有简化的密度求值 | 可以沿函数逐条对照 MapZeta 的八子段循环，判断哪里已经跳过、哪里仍会重复算。Unity 的密度阈值需要用我们的薄云见证验证。[粗细步进](https://github.com/Unity-Technologies/Graphics/blob/0efc28ea742b1966b9dd9cc4489e58b986a13faf/Packages/com.unity.render-pipelines.high-definition/Runtime/Lighting/VolumetricClouds/VolumetricCloudsUtilities.hlsl#L530) · [朝光的密度查询](https://github.com/Unity-Technologies/Graphics/blob/0efc28ea742b1966b9dd9cc4489e58b986a13faf/Packages/com.unity.render-pipelines.high-definition/Runtime/Lighting/VolumetricClouds/VolumetricCloudsUtilities.hlsl#L421) |
| Unreal Engine 的云渲染模式 | 文档按射线跟踪、重建、最终升采样三个尺寸说明模式 0。另给出级联 Beer 阴影图与现场光线积分在速度和云体自阴影上的取舍 | 对照固定成本的重建和建筑交界。MapZeta 已经出现过整段查二维阴影图造成云上大片假暗的反例。[Epic 文档](https://dev.epicgames.com/documentation/en-us/unreal-engine/volumetric-cloud-component-in-unreal-engine) · [本机阴影图对照](../.ai/subagents_tasks/2026-11-21/cloud-shared-sun/review.md) |

继续找资料可从作者的演讲目录按用途选取，2015/2017 讲解天空云，2022 有云运动向量和覆盖率，2023 有飞入云层的近远分辨率、体素光照与 SDF。官方 2017 页面还提供噪声生成器。用户提供的资料已覆盖 Takram 两支、Unity 去噪、保守密度、STBN、SparseLeap、NanoVDB 和 weBIGeo。本次补上了原始计时表、weBIGeo 实际运行后端和两份可逐行阅读的积分代码。[Schneider 作者资料目录](https://www.schneidervfx.com/) · [Guerrilla 讲义和噪声工具](https://www.guerrilla-games.com/read/nubis-authoring-real-time-volumetric-cloudscapes-with-the-decima-engine) · [已有资料](C:/Users/matt/Downloads/WebGPU体积云优化资料与验收方案.docx)

## 本机与 2 ms 的差距

本次从三份已保存的 `frames.bin` 解压并校验了原始数据 SHA-256，按真实太阳原积分版本逐帧读取 64 位 GPU 时间戳。硬件为 RTX 4080 Laptop，Edge 全屏、2560 × 1440、HDR 与 TAA 开启，历史测量用 **Low 大气**。下列均为各窗口中位数，单位 ms。四通道小计是逐帧相加后取中位数，包括主积分、云历史重建、修补瓦片选择和目标像素补积分。[完整机位及测试配置](../.ai/subagents_tasks/2026-11-21/cloud-solar-light-volume/review.md) · [逐窗口步号](../.ai/subagents_tasks/2026-11-21/cloud-solar-light-volume/audit/motionWindows.json) · [原始时间戳读取方法](../.ai/subagents_tasks/2026-11-21/cloud-shared-sun/audit/reviewSun.py)

| 真实太阳与原积分 | 帧数 | 主积分 | 云历史重建 | 目标像素补积分 | 四个云通道小计 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 云下日间，固定 | 8 | 20.91 | 0.98 | 0.46 | **22.41** |
| 山脊日间，回程 | 6 | 13.60 | 0.72 | 47.64 | **61.96** |
| 云上夕照，连续滚轮 | 21 | 24.71 | 0.98 | 39.98 | **65.86** |

这三个 Low 窗口内，`MapZeta atmosphere current view` 的中位数均为 0.0655 ms，接近一次时间戳量化间隔。`Atmospheric common HDR composition` 的中位数依次为 0.20、0.33、0.20 ms。云内附带的大气求值已算在主积分或补积分里。地表着色中的云影、按需生成的级联云影和最后共用的 TAA/HDR 绘制还有各自的计时边界。Medium 在后续云形对照中已确认超出联合预算，共享通道中可单独归于云和大气的净增量仍待测量。[云下原始记录](../.ai/subagents_tasks/2026-11-21/cloud-solar-light-volume/runs/2026-11-21T12-09-41.835Z/belowDayRealSun/result.json) · [山脊原始记录](../.ai/subagents_tasks/2026-11-21/cloud-solar-light-volume/runs/2026-11-21T12-12-11.501Z/ridgeDayRealSun/result.json) · [云上原始记录](../.ai/subagents_tasks/2026-11-21/cloud-solar-light-volume/runs/2026-11-21T12-16-06.590Z/aboveLowRealSun/result.json) · [Medium 逐帧耗时](../.ai/subagents_tasks/2026-11-21/cloud-nubis-shape/runs/diagnostic-summary/frames.csv)

两处差异直接影响方案选择。

- **积分分辨率和画面覆盖。** 本机已经按 4 × 4 轮换，每帧 640 × 360 个主采样位置，是初代 Nubis 的 480 × 270 的 1.78 倍。云量配置都是 0.4，但第 11 次提交的云下日间画面中，3,686,400 个输出像素有 3,681,175 个云存在位为真，占 99.86%。山脊日间同一序号只有 1,417,015 个，约 38.44%。这是重建后是否有云的标志；各像素实际走过的空域、在云内停留的长度和次级采样数还需要分别计数。[云下存在位](../.ai/subagents_tasks/2026-11-21/cloud-solar-light-volume/audit/belowDay-source.json) · [山脊存在位](../.ai/subagents_tasks/2026-11-21/cloud-solar-light-volume/audit/ridgeDay-source.json)
- **昂贵采样的触发位置。** 本机已做云壳裁剪、天气预筛、有效消光才求光照及透射率早退。为保住移动薄云，基线在每个大步内部仍遍历八个子段，正贡献子段还会采样次级光照。运动时，标记为需要新观测的输出像素还会重新调用积分。以前只跳过一次材质细节采样未获得收益，只用场景深度估计薄云又只保住了 67 个见证中的 27 个。三维光照候选虽把云下日间主积分从 20.91 降到 17.40 ms，却在夕照产生了假遮光。单个空点不能证明前方整段为空，地形深度也只能截掉地形以后的云。[冻结积分实现](../.ai/subagents_tasks/2026-11-18/cloud-visual-quality/implementation/variants/eightStrataLateral/cloudRadiance.wgsl) · [材质跳过对照](../.ai/subagents_tasks/2026-11-21/cloud-detail-zero-bound/review.md) · [场景深度对照](../.ai/subagents_tasks/2026-11-21/cloud-opaque-depth/review.md) · [三维光照复核](../.ai/subagents_tasks/2026-11-21/cloud-solar-light-volume/review.md)

## 下一项最值得取得的数据

建议复用上面三段相机和真实太阳，在本机原生分辨率固定 Medium、同一曝光、同一云场和相位。先用原积分记录每帧联合成本，包含所有当帧 LUT、云影刷新、积分、补算、重建及合成的增量。共用的不透明和 TAA/HDR 通道可用同轨迹开关对照估算增量，同时报告基线波动，避免重复计费。逐窗给出中位数、p95、最大值、超过 2 ms 的帧数及刷新帧。独立呈现反馈用来判断整机 240 FPS。

在同组固定输入上独立回放一小批空间分布固定的主射线与补射线，记录每条射线的空段长度、昂贵密度求值数、实际点亮的子段数、次级太阳密度查询数及提前退出位置。将计数与干净 GPU 时间分开采集。若大量昂贵密度调用落在空域，首个候选只改变空域搜索，保留有云位置的八子段和原光照。若调用集中在有云子段的太阳支路，先缩减该支路的重复查询。若主要开销随历史拒绝面积增长，单独验证用当帧低分辨率观测重建新露区域的误差和成本。每个候选都需守住近地薄云、山脊前后关系和夕照连续缩放。这样可以判断在哪一类观测上值得花钱，也能及时淘汰无法进入 2 ms 的设计。
