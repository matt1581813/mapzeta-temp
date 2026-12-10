# MapZeta 体积云接手记录

更新于 2026-12-07。当前要解决的是近景云面的形状。用户已认可轨道上的云带和晴隙，希望厚云底能连片，浅积云和云带边缘能露出蓝天，横移时前云移开能看清后云。最新反馈是连续云片已经连起来，但一批小云脊看起来全都往同一边倒，同时担心 GPU 开销。

## 从哪个版本接手

| 版本 | 入口和用途 |
| --- | --- |
| 当前演示的默认效果 | 41874 的“局部云覆盖”默认选“原版云团”，云顶默认“局部起伏”。用这个入口和试版比较，只有局部覆盖方式不同。[原版云团，固定曝光](http://127.0.0.1:41874/?mode=cloud&route=shallow&flight=lateral&crown=localLift&exposure=fixed) |
| 最新连续云片试版 | 同页选择“连续云片（试版）”，或用 `localCoverage=weather` 直开。可在同一相机位置来回切换。默认云量 0.30、密度 1.00×。[连续云片，固定曝光](http://127.0.0.1:41874/?mode=cloud&route=shallow&flight=lateral&crown=localLift&localCoverage=weather&exposure=fixed) |
| 12 月 6 日固化版及薄边试验 | 固化包里分别保存了可独立运行的原密度曲线和 SmartClouds 薄边试验。它们适合复查春分 23 点那次取舍。和今天的连续云片做对照，应使用上面两个 41874 入口。[快照、启动命令和画面对照](../artifacts/releases/mapzeta/2026-12-06-cloud-density-baseline/README.md) |

41874 的页面、时间轴和航线在 `.ai/phase3-lightning-verify/orbit-weather/first-iteration/`。它把 `/dist` 映射到 `.ai/phase1-weather-dist/`。交接时已核实页面和控制脚本能返回，页面含两个覆盖选项。服务停了可在项目根目录运行 `python .ai/phase3-lightning-verify/orbit-weather/first-iteration/serve.py`。[服务入口](../.ai/phase3-lightning-verify/orbit-weather/first-iteration/serve.py) · [时间及场景配置](../.ai/phase3-lightning-verify/orbit-weather/first-iteration/review.mjs) · [航线机位](../.ai/phase3-lightning-verify/orbit-weather/first-iteration/survey.mjs)

## 最近做过哪些尝试

| 问题 | 尝试、结果和取舍 |
| --- | --- |
| 远看云带合适，靠近后云头等高、重复 | 按 Skybolt 的宏观分布思路保留卫星云带和晴隙，近处以《地平线：西之绝境》的云头和暗面为视觉参照。实际运行的是 MapZeta 自己的体积积分。先对局部采样坐标做扰动，再比较低缓层云、成片起伏、零星高顶和局部起伏。当前演示默认“局部起伏”，只在 1150 米以上按所在云柱的抬升量改变云顶。用户认可宏观分布后，试验重点转向云片内部的形状。[云顶与机位对照目录](../artifacts/clouds/cloud-shape-light-clock-20261207/) |
| 横移时蓝天前的云缘闪，后方云头偏软 | 在原生 1440p 读回同一帧的主采样、云时域重建、云缘补算和最终画面。9～11 秒的散点在主采样的透明度里已经出现。7.25 秒的一段后云轮廓，透明度从 80% 降到 20% 的宽度由采样时约 68 像素增至重建后约 82 像素。云缘颗粒和轮廓变软涉及不同阶段。[逐阶段原图与测量方法](../.ai/phase3-lightning-verify/orbit-weather/shallowCumulus/lateral/native1440/stages/review.md) |
| 缩放时云顶有圆弧亮纹，云影也占用帧时间 | 云顶比较了每段算一次光照、逐采样点算光照、按亮度变化局部加密三档。旧测试里云侧横移的云通道中位数依次为 4.18、5.46、6.34 ms，加密有可测成本。地表云影另做了近中远分层更新和无受影地表时跳过更新，保存了横移录像与地表对照。这批数据来自当时的零星高顶航线。[云顶画质和计时](../artifacts/clouds/crown-light-gpu.md) · [地表云影对照](../.ai/phase3-lightning-verify/orbit-weather/shallowCumulus/lateral/shadowLayers/) |
| 正午偏灰、晨昏背光面泛红、夜间下半幅近黑 | 用 Cloud Surfing 分开看云上、云底、日月方向、测光和显示曲线。试过固定与自动曝光，用直射光保留受光面的暖色，把云内补光单独处理。春分 23 点比色时固定参考月光方向和强度，普通时间轴用场景历表。正午或月夜的复查都要同时记下曝光模式、太阳或月亮高度、相机高度。局部遮光以真实密度积分作对照，小模型留作后续试验。[曝光对照](../.ai/cloud-auto-exposure/) · [光照颜色对照](../.ai/cloud-color-alignment/) · [当前光照实现](../src/render/features/volume/clouds/shaders/planetCloudTransport.wgsl) |
| 后云轮廓能否靠“薄边、厚核”改善 | SmartClouds 思路的试验让后云多露出约 0.50 个百分点。原航线主视线云积分均值从 4.94 升至 6.22 ms，每条主射线的平均密度采样从 63.05 增至 76.41 次。6 秒附近，射线从进入云层到退出的平均距离从 3.72 增至 4.32 km。正式版已回退，试验和射线计数留在固化包。[画面对照与逐射线计数](../artifacts/releases/mapzeta/2026-12-06-cloud-density-baseline/thin-edge-comparison/evidence/gpu-study/index.html) |
| 启动慢，六套大气合成着色器重复 | 先把只创建、从未绘制的旧云和备用地表管线改为按需准备，再并行发起大气 HDR、云主采样和云缘补算的编译。六组配对的首个含云帧提交中位数为串行 11.44 秒、并行 5.74 秒。随后抽取六个大气变体中的公共投影、地平线、空气透视和全屏入口。已并行构建在整轮抽取前后分别为 5.39 和 5.42 秒，四组配对两快两慢。并行编译带来的收益和代码去重带来的收益应分别记录。[管线清单](../artifacts/clouds/shader-inventory-2026-12-06/index.html) · [并行试验](../artifacts/clouds/startup-pipelines-2026-12-06/compile-overlap/README.md) · [公共化复测](../artifacts/clouds/cloud-startup-check-2026-12-06T15-55-56-637Z/README.md) |
| 切换时间后亮度跳变，晴空大气出现异常 | 分别检查了轨道亮边、邯郸深夜橙斑和日出太阳盘。轨道亮边在公共函数抽取前也能复现。邯郸 01:51 时太阳高度 −26.7°，单关太阳仍有橙斑，单关月亮后橙色像素归零；05:14 时太阳高度 +0.54°，原演示关闭了太阳盘。演示已调整轨道测光和大气质量、夜间月晕和曝光上限、太阳盘显示。时间轴使用北京时间，同时显示相机位置、当地太阳时与太阳高度；跳时会更新曝光并重置旧时刻的时域历史。邯郸 05:14 直开和拖到同刻的画面亮度中位数为 137.36 和 137.46（0～255）。[轨道前后版本核对](../artifacts/clouds/orbital-limb-function-comparison-20261207/result.json) · [深夜光源开关](../artifacts/clouds/handan-night-atmosphere-20261207/) · [日出太阳盘](../artifacts/clouds/handan-sunrise-0514-20261207/) · [跳时对照](../artifacts/clouds/cloud-shape-light-clock-20261207/clock-dawn-drag.json) |

## 最新一轮，局部覆盖从云团改为连续云片

先在 three-geospatial 社区 WebGPU 分支用同机位实跑云量 0.30、0.45、0.60，再把它的**天气纹理决定局部覆盖、覆盖随云层高度变化、三维噪声侵蚀边缘**这一部分接入 MapZeta。试版读取天气图的 R、G 两个通道组织上下云层，先滤掉会切碎云片的小尺度变化，再用三维形状和细节纹理刻出云头。全球范围仍由 NASA 静态云图约束。近远切换依据射线采样足迹，42～170 米间过渡，足迹达到 170 米时使用原卫星云柱。[WebGPU 参考样本](../artifacts/clouds/three-geospatial-coverage-study/) · [参考来源与素材](cloudForkReference.md) · [密度场实现](../src/render/features/volume/clouds/shaders/planetCloudField.wgsl)

中间保存了六轮原生对照，每轮都看横移 4.5 秒、6 秒，下降 22 秒、27 秒，以及轨道厚云带和晴隙。第六轮厚云区有云格达到 99.0%，浅积云区达到 40.3%。交接试版把两处分别收回到 86.0% 和 35.4%，厚云区仍有 99.9% 的有云格属于同一片。这次取舍是让云片保持连通，同时给局部开口留空间。[中间帧与六轮记录](../.tmp/local-coverage-preview/iterations/) · [第六轮云柱测量](../.tmp/local-coverage-preview/iterations/sheet6-columns.json)

用六个区域的 64×64 云柱网格检查连片程度。下表取其中三个位置。“有云”指垂直光学厚度大于 1，“最大连片占比”的分母是有云格数。两项都衡量云柱分布，相机画面里能看到多少蓝天还取决于视线方向和遮挡。[六区原始测量及切回原版的复核](../artifacts/clouds/local-weather-sheets-20261207/sheets-columns.json)

| 区域 | 有云格占比，原版 → 试版 | 最大连片占有云格，原版 → 试版 |
| --- | ---: | ---: |
| 厚云区 | 45.0% → 86.0% | 7.6% → 99.9% |
| 浅积云区 | 20.0% → 35.4% | 12.8% → 89.5% |
| 云带边缘 | 13.9% → 22.0% | 7.5% → 32.7% |

**画面与性能。** 400 km 的厚云带和晴隙两个固定机位，原版与试版的 RGB 每通道最大差为 1 个 8 位码值。1560 米横移用原生 2560×1440、固定曝光、TAA、相同相机轨迹和时域相位。每版三轮，各保留 64 帧。云主采样的 GPU 中位数为 **9.04 → 8.74 ms**，云相关通道合计为 **9.77 → 9.54 ms**。两项都取逐帧中位数。这个窗口里两版成本接近；用户最后截图上的 **73.5 FPS** 是整场景提交帧率，那个手动视角的云 GPU 成本仍待测。[原版逐帧计时](../artifacts/clouds/local-weather-sheets-20261207/before-run.json) · [试版逐帧计时](../artifacts/clouds/local-weather-sheets-20261207/sheets-run.json)

下列文件的路径可直接复制。录像时长约 28 秒，画面内显示实时提交 FPS，视频编码为 24 fps。[录像记录](../artifacts/clouds/local-weather-sheets-20261207/sheet-flight.json)

| 看什么 | 文件 |
| --- | --- |
| 云上 4200 米的片状分布与云侧遮挡 | [C:/gitcode/web/mapzeta/artifacts/clouds/local-weather-sheets-20261207/coverage-comparison.jpg](<C:/gitcode/web/mapzeta/artifacts/clouds/local-weather-sheets-20261207/coverage-comparison.jpg>) |
| 横移 4.5 秒、6 秒和下降到云底的 27 秒 | [C:/gitcode/web/mapzeta/artifacts/clouds/local-weather-sheets-20261207/lateral-comparison.jpg](<C:/gitcode/web/mapzeta/artifacts/clouds/local-weather-sheets-20261207/lateral-comparison.jpg>) |
| 厚云底和云带边缘分别露出多少天空 | [C:/gitcode/web/mapzeta/artifacts/clouds/local-weather-sheets-20261207/cloud-base-comparison.jpg](<C:/gitcode/web/mapzeta/artifacts/clouds/local-weather-sheets-20261207/cloud-base-comparison.jpg>) |
| 400 km 轨道上的厚云带和晴隙 | [C:/gitcode/web/mapzeta/artifacts/clouds/local-weather-sheets-20261207/orbit-comparison.jpg](<C:/gitcode/web/mapzeta/artifacts/clouds/local-weather-sheets-20261207/orbit-comparison.jpg>) |
| 原生横移再降到云底，带 FPS | [C:/gitcode/web/mapzeta/artifacts/clouds/local-weather-sheets-20261207/sheet-lateral-1440p.mp4](<C:/gitcode/web/mapzeta/artifacts/clouds/local-weather-sheets-20261207/sheet-lateral-1440p.mp4>) |

## 下一位接手时先查什么

**还悬着的是小云脊的朝向。** 用户截图选的是“连续云片（试版）＋局部起伏”，北京时间 2025-06-21 19:00，相机下方约 3.2°N、26.6°E，当地太阳时 12:46、太阳高度 66.9°。此演示冻结了云的运动。源码里有三个可独立检验的因素，这张图里各自的贡献仍待确认。

1. **云头是否真的倾斜。** `planetCrownColumn` 对 1150 米以上的抬升云头施加固定剪切，沿当地东向加 0.35 倍北向偏移上层采样坐标。单独把剪切量置零，对照同一团云的外轮廓。
2. **云面是否沿纹理轴拉长。** `planetWeatherSheet` 在各投影面用固定的 `(0.85, 1.20)` 缩放天气图。以目标云头为中心保留纹理相位，只把缩放改成等比例。原版云团用的 `planetParcelUv` 扭曲属于另一条分支。[覆盖与剪切代码](../src/render/features/volume/clouds/shaders/planetCloudField.wgsl)
3. **同侧阴影是否强化了方向感。** 在诊断帧里只转动云光照的方位，保持太阳高度和密度场固定。对照密度轮廓和最终画面，看亮脊是否跟随光照移动。各版本同时记录云主采样、云缘补算、时域重建、云影和云 GPU 合计。这样能判断引入局部方向变化是否值得、成本落在哪一步。[云内遮光与积分](../src/render/features/volume/clouds/shaders/planetCloudTransport.wgsl)

以上三项是待执行的对照。手动截图的精确相机高度、朝向和俯仰尚未录入这组测试；复现时先保存完整机位，所有对照跟随同一机位。横移回归继续用航线 4.5 秒和 6 秒看前后云团，轨道回归用厚云带与晴隙两处。
