# 原生命令对象与呈现背压的短诊断

2026-11-08。详见[实际结果与完整证据](../../artifacts/migration/performance/nativeRetirementShort/results.md)。产品未改，综合性能仍开放。

确定结果：静止721帧没有创建普通纹理/view/bind group/buffer或新bundle；四个render pass实际对应地表、公共HDR、TAA解析和UE最终输出，compute来自大气。UE色调映射/sRGB/抖动已合为一个输出，未发现可直接删除的重复pass。

当前正式Worker的一次15.42ms native rAF间隔中，同一display_trace_id对应了交换排队19.996ms、GPU线程WebGPU命令处理、pending=limit=1、ACK后7微秒Source恢复及94微秒Worker rAF恢复；与准确Chrome156.0.8078.80源码一致。该次没有原生析构栈或精确Scene submit身份，不能与此前注销热点合并成所有长尾的统一证明。

快速移动普查量化出峰值：同一记录间隔228次已监控GPU工厂调用；另外的间隔分别有92个render pass、12次submit、66个bundle、245次显式texture destroy，不能将不同间隔峰值相加。pressureRecoveryCount为0，额外pass具体来源仍缺逐调用栈。

两Scene预算终止：普查功能/恢复/归零通过；正式Worker静止trace完整，239.45FPS、p95/p99=4.234/4.434ms、最大15.42ms、≥25/50均0；移动trace丢事件，保留failed，不能据此声称原83.4/70.5ms解决或所有移动长尾达标。570产品/core文件及469输入/40输出与基线字节相同。
