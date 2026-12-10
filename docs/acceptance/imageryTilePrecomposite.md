# 影像按瓦片预合成（保留，2026-11-04）

把每个地形瓦片上叠加的所有影像层，在 GPU 上一次画到该瓦片自己的一张合成纹理里（含 mip），屏幕上每个瓦片只画一次。原多批次绘制保留，用于合成失败回退以及 HDR 色彩档、UE/物理光照、TAA 路径。

改动：src/render/globe/imagery/ImagerySurfaceDraw.ts，新增 shaders/imageryTileCompositeVertex.wgsl、imageryTileCompositeFragment.wgsl；单测 tests/render/globe/ImagerySurfaceDraw.test.ts（新增合成、透明度重合成、失败回退、HDR/TAA 保留批次测试）。回退文件在 artifacts/migration/imageryTilePrecomposite/before/。

100 层四机位：地表 GPU 2.87/6.19/7.34/5.66 → 0.13/0.25/0.15/0.31 ms，每帧绘制 2468/1787/3109/2989 → 72/70/98/158，全部 240Hz，CPU 每帧下降，画面 PSNR 40.8–43.6 dB，合成显存峰值 46 MB。

20 层四机位复测通过：每帧绘制 72/70/98/158（=瓦片×2），地表 GPU 0.14/0.32/0.81/0.37 ms，全部 240Hz，合成失败 0、错误 0，合成显存 ≤46 MB，整卡 GPU 均值 31%；首次合成延迟 20.6 ms。见 [20 层结果](../../artifacts/migration/imageryTilePrecomposite/twenty/results.md)。

100 层加载/静止/移动复测：移动 110.6→239.5 FPS、最大间隔 142→55.4 ms、≥25 ms 230→13 次、每帧 CPU 5.85→0.38 ms、整卡 GPU 67%→34%；静止 240 FPS、最大 10.9 ms。加载 56.2 s 未达 25 s，原因是代理/服务器响应慢 3.5 倍（请求数、字节、连接数与上轮相同，最后瓦片到就绪仅 0.6 s）。剩余：停顿主要与回收重叠，主要回收 32→114 次，需按来源拆分对象创建。见 [100 层移动结果](../../artifacts/migration/imageryTilePrecomposite/hundredMotion/results.md)。

未达项：HDR/UE/TAA 路径未受益。M14.5 仍开放。（首次合成延迟 707.6 ms 已于 2026-11-05 通过并行编译降到 28.2 ms，见 [延迟结果](../../artifacts/migration/imageryCompositeLatency/results.md)。）

详见 [结果](../../artifacts/migration/imageryTilePrecomposite/candidate/results.md)。

HDR/UE/光照/TAA 扩展（2026-11-05，部分通过）：常规/Cesium HDR/UE HDR 均为每瓦片 1 次绘制，地表 GPU 0.30/0.23/0.22 ms，240Hz，0 失败；自然光照、TAA、回到常规三个阶段因测试脚本错误未完成浏览器验证。见 [结果](../../artifacts/migration/imageryCompositeColorPaths/results.md)。


**2026-11-05 颜色路径补跑（remaining）：** 自然光照通过（每瓦片1次绘制，GPU合计0.91ms，240Hz，0失败）。TAA因测试计时钩子复用过期的通道描述副本（单颜色附件）而中断，产品未改；钩子已修正，TAA与回到常规待重跑。见artifacts/migration/imageryCompositeColorPaths/remaining/results.md。

**2026-11-05 TAA补跑（taaRerun）：** TAA每瓦片1次绘制、0错误、240Hz，GPU合计1.36ms；收尾快照比较因TAA抖动矩阵误报，脚本已修正；切回常规与资源释放未测。见artifacts/migration/imageryCompositeColorPaths/taaRerun/results.md。

**2026-11-05 颜色路径最终补跑（normalRerun，通过）：** TAA→切回常规全程完成，两阶段每瓦片1次、0失败、0错误、240Hz；切回后8位合成重建（40.1MB），Worker正常关闭、资源全部归零。预合成在常规/Cesium HDR/UE HDR/自然光照/TAA/切回常规六种状态均通过。
