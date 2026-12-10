# 当前正式渲染链：20/100层完整性能验收

日期：2026-11-02。状态：当前20/100层指标已完整采集，M14.3数据缺口关闭；**M14.5综合性能仍未通过**。不是首版完成声明。

## 实际范围

独立分发检查点492产品/core输入完全保持；只在测试工具补阶段日志和两个真实Worker的关闭事件。`runCurrentPerformanceAcceptance.mjs`按冻结计划仅启动20、100各一次，实际全屏2560×1440@240Hz，各60秒完全就绪静止＋600秒原种子20261024随机轨迹，再恢复、正常销毁。两项预算均终止，不追加样本。

20层保持原Esri不同URL、Mercator18、UE HDR/TAA、standard大气/光照/Bloom；100层保持原10服务×10、Mercator8、alpha1/.08、HDR/AA/天气/光照关闭，没有预先显隐重建、降低LOD或换小画布。

命令：

`node tools/runCurrentPerformanceAcceptance.mjs tools/currentRendererPerformanceAcceptanceConfig.json`

`node tools/analyzeCurrentPerformanceAcceptance.mjs tools/currentRendererPerformanceAnalysisConfig.json`

冻结计划、源/工具SHA、progress、逐帧samples、完整native trace及汇总位于`artifacts/migration/currentRendererPerformance/`。报告为[结果表](../../artifacts/migration/currentRendererPerformance/report.md)，完整三端内存/GC/对象/每分钟/运动分组/长尾上下文为`summary.json`。

## 结果

| 场景 | 加载s | 静止FPS / GPU% | 移动FPS / GPU% | 移动p95/p99 ms | 移动最大ms | 移动≥25/50次数 |
| --- | ---: | --- | --- | --- | ---: | --- |
| 20层UE HDR/TAA | 76.316 | 239.22 / 73.39 | 237.12 / 82.55 | 4.9/6.7 | 67.5 | 23/4 |
| 原100层 | 23.034 | 239.73 / 57.58 | 166.75 / 99.17 | 12.2/14.2 | 56.2 | 32/1 |

静止最大分别17.0、13.7ms，均无≥25ms。移动帧wall均值分别1.479、1.028ms，submit同步wall均值0.021、0.021ms；这些不是GPU执行时间。浏览器所有进程CPU的32逻辑线程归一化均值分别4.30%、4.21%（1.377、1.349个逻辑核），不是Scene线程CPU占用。

Scene移动GC事件频率分别1.497/s、0.635/s，GC暂停并集分别2365.6、768.1ms/约600秒；main/Resource分端数据另存。20与100的实际URL数量、LOD、HDR/TAA和吞吐均不同，不能把层数直接当GC频率决定因素。

移动末Scene JS usedSize分别33.85、56.53MiB，backingStorage约42.93、43.02MiB；完整原始值以summary为准。固定数字观察器占用单独列出并可从backing中扣除，不能把used/reserved/embedder/backing简单相加。整卡显存移动均值约8.77、6.42GiB，包含其他应用，不等于引擎独占显存。

两组恢复、最终textures/buffers/registry/requests0、页面/WebGPU错误0、两真实Worker先于browser.close正常关闭、trace无丢失均通过。Scene Worker仍独占Scene/Camera/LOD/GPU/Shader/HDR/TAA/rAF/submit，Resource专用端口直连。

## 未通过项与现有证据

1. **20层加载**：76.316秒未达原25秒参照/60秒原截止。实际Network记录1794个独立URL、1789次200和5次正常取消，HTTP/1.1、本机127.0.0.1:7890代理、6连接，网络活动跨度75.736秒；平均before-send504ms、send-to-headers250ms。记录支持先核对连接路径和请求数，不证明所有逐请求依赖，也不能把差值580ms冒充纯引擎CPU耗时。原URL区分仍保留，不为通过改成共享本地源。
2. **20层移动长尾**：最大67.5ms超过<60ms参照；同线程GC/sweep在该间隔重叠62.408ms，多个约5–6ms的CppGC清扫scope实际消耗线程CPU。邻近五帧显式Texture destroy均为正常的1，没有本轮数组压力回收（pressureRecoveryCount=0）；不支持“此次由瞬时481纹理压力清空直接触发”的猜测。回收对象类型、全部原生执行栈和帧优先级因果尚未证明。
3. **100层高GPU负载**：移动GPU均值99.17%、FPS166.75，帧wall均值约1ms。GPU繁忙是实际边界，不能单据占用率认定具体Shader、带宽或驱动等待点。
4. 20层11个、100层21个≥25ms间隔没有同线程GC/sweep重叠，不能把本轮所有长尾统一归因GC或沿用旧项目Dawn注销结论。

另从当前代码和计数确认，TAA静止场景仍每帧有一个大气compute pass。`AtmosphereViewRenderer`接收抖动后的FrameView，AP Shader实际使用inverseProjection生成射线；这是真实数值依赖，不能只删掉投影比较或直接缓存未抖动结果。下一项只在保持深度重建/查表坐标正确并取得证据后考虑优化，不据此宣称发现缓存功能错误。

## 留存、回滚与后续

产品源码和已验收私有SDK/core未变；测试工具原文保存在`beforeToolPatch/runRandomMotionPerformance.mjs`，可在保护后续修改后只回滚主机阶段/Worker关闭记录。未回滚、删除、提交、推送或公开发布。

当前两项新预算与所有旧20/native/uniform96/100长测、影像probe/大纹理基线/候选均终止；129层继续停止。后续先分析已有trace、实际对象创建/持有/退休和大气TAA依赖，只有确认可修应用行为才提交最小补丁，保留所有原颜色/数值/生命周期断言。M14.5保持开放，ROG ALLY/iPhone16e60FPS仍需实机验证。

### 源码核对补充

- `largestTwentyTailEvidence.json`按不嵌套、完整落在67.5ms间隔内的12个CppGC sweep scope统计，wall62.482ms、线程CPU61.719ms、CPU字段无缺失；原GC/sweep并集62.408ms口径不同，不能把两者相加。实际发生在pan-zoom段，不是随机静止段。
- 已冻结正式Cesium mipmap实现的`_getMipView`也由parent registry持有所有view，64项只是查找索引；MapZeta的parent-owned view与零引用临时BindGroup退役并未漏迁该所有权。不能把“与原版不同”当成已经证实的问题。
- 原100层raw Fragment中，`textureSample`发生在矩形mask之前；区域外的像素仍先取样，最后sourceAlpha才乘0。这是确定存在的无用纹理取样路径，但尚未证明其GPU耗时占比。下一候选优先只验证该点：在非分歧控制流中先求原UV的显式梯度，覆盖有效时使用textureSampleGrad，继续保留原逐层alpha/denominator混合运算。必须先保留当前基线，并通过原边缘/mip/透明/有序跨批及实际GPU对照后才宣称收益；不重复改mipmap滤波或删除AP投影依赖。
