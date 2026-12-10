# 8位SDR上的浮点Canvas试验

2026-11-07，预算1/1 completed，真实同Scene四阶段切换/恢复、原生presentation ROI、零错误和最终GPU账本0通过。详见[结果](../../artifacts/migration/canvasOutputPrecision/results.md)。

Chromium实际报告8bpc、BGRA_8888、SDR；页面dynamic-range:high=false。rgba16float Canvas可正常呈现，内部暗部蓝值57→3960，但最终截图仍57值，与8位Canvas关闭抖动的画面基本相同。该结果不支持把浮点Canvas设为8位客户的默认画质修复；不能从截图推断面板物理/FRC能力。

同一20层standard/UE/TAA、2560×1440，四个10秒阶段均239.6～240.0提交FPS、整卡GPU约39%。没有独立GPU耗时/长尾/GC结论。只有隔离测试Worker接管最后输出格式，普通Source/dist没有修改，也未交付公开格式切换API。

8位色阶与颗粒的取舍仍待解决，高位深显示器单独验证。先前蓝噪声视觉不通过、UE更强颗粒及读回工具失败均保留，不因本轮技术通过改写。
