# 当前单图层 LOD 复核

2026-10-31，按用户要求只用一个 Esri 图层测试。产品基于呈现纹理功能检查点，测试前后555个产品/计算包文件SHA全部一致，没有继续修改LOD、加载预算、画质或出帧器。当前主屏2560×1440@240Hz、standard大气、UE HDR/TAA、SSE2、影像上限18级保留。

## 固定近地：确实请求到18级

105°E/25°N、椭球高度50m，真实正式Scene/Resource Worker、OffscreenCanvas与原生提交：

- 从fixture开始到三次不同真实提交确认全部就绪2405ms；实际开始观察就绪后等待1962ms。
- 影像请求最高18级，18级两次HTTP200，没有超18级请求；地形独立绘制到21级，28块实际绘制。地形级别与影像源级别不是同一上限。
- 地形加载/排队0，影像pending0、1层可见，二者tilesLoaded均true。
- 地形累计取消21次；被动HTTP观察32次请求，17成功、15次`ERR_ABORTED`，不是数千次持续重启。所有取消与失败原始记录保留，不计入成功。
- 成功响应均HTTP/1.1、6个连接，对端127.0.0.1:7890，磁盘缓存命中0。预发送等待均值843.44ms、响应等待194.50ms、下载1.35ms；本轮HTTP跨度1.663s，最后成功HTTP到公开就绪另有约309ms。预发送时间含连接建立与排队，不据此宣称具体socket等待函数已定位。
- 页面/图层错误0，实际Worker正常关闭；这个普通入口未包装GPU owner计数，不能宣称已逐项观察销毁资源0。

该视角在50m高度放大18级影像，且继承alpha0.5/UE曝光参数；已检查实际PNG，但不作为源分辨率、颜色或曝光的视觉验收。成功请求18级和地形高LOD分别有原始证据，不能把地形21级表述成影像21级。

## 相同随机轨迹：移动后恢复

从10000km开始，固定种子20261024的60000ms完整缩放/平移/停顿前缀，与之前单层及20层失败前缀的motion-plan SHA一致：`e875f64328cd8c9792112375ab8ca91af9cb74c283bbc618ff27b69916ea2a6e`。默认性能测试入口没有安装旧呈现纹理原型，实际产品采用只执行一次。

初始化5443ms；充分就绪后静止2000ms，再执行60000ms轨迹。表内均为**成功原生queue.submit入口时间**，不是rAF参数，也不是显示器扫描完成时间。

| 指标 | 就绪静止2秒 | 随机轨迹60秒 |
| --- | ---: | ---: |
| 实际新帧数 | 479 | 14368 |
| FPS | 239.084 | 239.447 |
| 间隔p95 / p99 | 4.6 / 5.1ms | 4.6 / 4.9ms |
| 最大间隔 | 9.9ms | 13.2ms |
| ≥25 / ≥50ms | 0 / 0 | 0 / 0 |
| 帧CPU wall均值 / 最大 | 0.974 / 2.1ms | 0.963 / 8.5ms |
| submit调用wall均值 / 最大 | 0.016 / 0.1ms | 0.018 / 0.2ms |
| 整卡GPU均值 / 最大 | 40.5 / 41%（2样本） | 47.633 / 56%（60样本） |

移动期被测浏览器所有进程CPU合计约87.79%单核等价，32逻辑核整机归一约2.74%；整卡显存均值3413.6MiB、最大3466MiB，包含其他进程，不是引擎独占。Scene已用JS堆约12.28→23.71MiB，另外固定数字探针38880312字节单列，不能把探针内存当纯产品开销。未强制GC，不由单次堆增长宣称泄漏。

移动期Scene minor97、major17，V8暂停并集88.231ms；按实际阶段裁剪后的GC/清扫区间并集126.476ms。trace无丢失，没有≥25ms间隔，不代表GC停止发生，也不证明所有稀有长尾已修好。

恢复后地形35块、最高4级、加载/排队0，地形取消10→20次、退休41块；影像1层可见/pending0。该轨迹保持轨道高度，18是允许的源上限，不强求本段绘制18级。数组2页、约128MiB，驻留180→350，容量失败0。37条HTTP失败均`ERR_ABORTED`，原始样本保留。页面/图层/WebGPU错误0，最终texture/buffer/registry/request全部0。

## 结论与未完成项

两个当前单层工作负载都没有重现LOD不收敛或取消风暴；不能从中外推所有LOD正确，也不能比较不同时段/视角的单层与20层加载倍数。此前20层的HTTP/1.1六连接等待证据仍保留，见[协议诊断](imageryHttpProtocol.md)。当前证据不支持继续猜测性修改LOD或提高每帧加载额度。

本轮有限两次已完成，没有追加129层、多层长测或重新采样挑结果。20层完整600秒、同环境原生Cesium加载比较、其余GC/非GC长尾和14模块逐项总审计仍未完成，整体迁移目标保持进行中。

## 命令、证据与回滚

1. `node tools/runGlobeRippleDiagnostic.mjs tools/imagerySingleLayerLodCurrentConfig.json`
2. `node tools/runRandomMotionPerformance.mjs tools/imagerySingleLayerCurrentMotionConfig.json`
3. `node artifacts/migration/imagerySingleLayerCurrent/analyze.mjs artifacts/migration/imagerySingleLayerCurrent/analysisConfig.json`

独立输出在 `artifacts/migration/imagerySingleLayerCurrent/`，含冻结计划、原始results/samples/trace、PNG、全部构建来源与`summary.json`。离线分析第一次因相对import多退一级失败，已保留`analysisFailure.json`并修正，只重做汇总，没有重跑渲染。原1598CPU/strict4/104组功能门禁的当前源码身份在`presentationTextureAdoption/checkpoint/`；本轮没有声称又执行了一次104组。

没有新产品补丁需要回滚；若撤回本轮测试配置或文档，保留原始证据。呈现纹理生命周期的独立回滚见[功能验收](presentationTextureLifetime.md)。
