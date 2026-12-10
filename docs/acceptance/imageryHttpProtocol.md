# 20层加载的实际HTTP协议与连接证据

2026-10-31。有限诊断两次全部完成：一次单层校准、一次20层加载；没有修改产品、网络配置、帧预算或画质。不能将本项诊断记为加载性能达标或首版完成。

## 实际执行链与测量边界

当前完整来源为`imageryPressureRecovery/checkpoint/sourceSnapshot/manifest.json`。前后555个产品/core文件SHA一致，普通main/Scene/Resource三个正式构建入口身份有效。页面实际使用`dist/workers/sceneWorker.js`和`resourceWorker.js`，没有GPU工厂/rAF包装或逐帧数字数组。

只对自有浏览器页面及其真实Dedicated Worker启用被动CDP Network事件；没有Debugger、暂停、请求拦截/重写或缓存策略变化。请求协议、连接ID、复用、对端和计时来自真实ResourceWorker session；每轮原生请求数量与原Playwright HTTP记录逐项计数相等。HTTP记录最大4096条，两轮均未溢出，无采集错误。

固定Esri源URL、独立`mapzetaLayer`来源、18级上限、10000km起始视角、SSE2、UE HDR/TAA、standard大气、主屏2560×1440@240Hz和原1GiB数组池。每轮使用新浏览器profile。入口GPU<60%；180秒仅诊断就绪截止，原25秒加载参考未改。两轮没有统计重复，远程延迟不同，不能计算图层数的纯性能比例。

## 原生结果

| 指标 | 1层校准 | 20层 |
| --- | ---: | ---: |
| 原生HTTP请求 | 96 | 1746 |
| 成功200响应 | 90 | 1744 |
| 取消 | 6 | 2 |
| 成功响应协议 | 全部http/1.1 | 全部http/1.1 |
| 原生HTTP跨度 | 7.309s | 102.489s |
| 主机观察公开就绪 | 7.907s | 105.903s |
| 成功请求预发送等待均值 | 878.066ms | 698.829ms |
| 等响应均值 | 375.101ms | 348.713ms |
| 下载均值 | 0.597ms | 1.255ms |
| 观察到的未完成请求峰值 | 18 | 18 |
| 成功请求发送—响应区间并发峰值 | 6 | 6 |

20层实际使用6个原生connectionId：115、127、139、145、133、121，分别完成317、309、278、274、295、271个请求。每条连接观察到的发送—响应并发峰值均为1。单层出现7个ID但同时峰值仍为6，不能把历史连接总数当作同时连接数。全部记录的对端都是`127.0.0.1:7890`。

20层成功请求的预发送p95/p99为1039.215/1209.592ms，响应等待p95/p99为799.495/1264.414ms；最慢响应等待9349.327ms。下载p95/p99为0.570/6.707ms，最大411.831ms，保留这个不利样本，没有仅报告均值。原生计时没有负下载时长。

成功HTTP级别分布：1级78、2级159、3级607、4级900。该远景不应强制请求18级；18是来源允许上限。最后成功HTTP结束到公开就绪观察还有约2.813秒，仍有应用资源准备/就绪观察尾部，不能说全部耗时只发生在网络。

## 能确认和不能确认的结论

- 应用侧18个未完成请求不等于18个正在发送：本次实际HTTP路径为6个串行连接，另外的工作在发送前等待。以本次约350ms发送/响应/下载均值估算，6连接约17个请求/秒，与1744成功请求跨102.5秒的观察相符。
- 这为70–105秒初始化中的大段等待提供实际协议、连接及请求计时证据。继续提高应用每帧上传/发布额度，不能让已观察到的6连接HTTP等待直接消失。
- 对端证实请求经过本机7890路径，但未观察远端上游ALPN，不能据此断言代理单独造成协议降级，或声称源站不支持HTTP/2。
- 本轮未采NetLog socket-pool等待事件/栈，因此不把并发峰值直接称为已定位到某个Chromium等待函数。没有绕过用户当前网络路径来制造达标样本，也没有针对Esri硬编码6个并发或修改正式调度器。
- 未出现图层/页面/WebGPU错误，20层公开就绪并正常关闭两个实际Worker；未包装GPU owner账本，不能把Worker关闭写成逐项GPU计数0。颜色/曝光画质、GC/呈现和正式帧性能不在本项验收范围。

## 文件与复现

- 新测试辅助：`tools/performance/NetworkProtocolObserver.mjs`；原加载诊断`tools/runGlobeRippleDiagnostic.mjs`增加可选协议捕获及完整基线核验，默认不启用协议观察。
- 配置：`tools/imageryHttpProtocolSingleConfig.json`、`tools/imageryHttpProtocolTwentyConfig.json`。`node --check`通过，真实单层校准和20层均完成。产品不变，本轮未重跑1595 CPU或历史功能门禁。
- 证据根目录：`artifacts/migration/imageryHttpProtocol/`，包含冻结计划、旧工具、单层校准、全部原生/Playwright记录、来源快照、公开就绪采样、截图、汇总及前后来源核验。
- 单层结果：`single/2026-10-31T06-28-48-725Z/results.json`。
- 20层结果：`twenty/2026-10-31T06-33-57-165Z/results.json`。
- `summary.json`保留请求级分位数、连接和级别明细；`qualification.json`说明没有产品修改及未采集项。

复现命令分别为`node tools/runGlobeRippleDiagnostic.mjs tools/imageryHttpProtocolSingleConfig.json`和`node tools/runGlobeRippleDiagnostic.mjs tools/imageryHttpProtocolTwentyConfig.json`；本轮两次预算已用完，不追加执行。

完整迁移仍需：当前网络条件下的原生Cesium加载对照、应用就绪尾部、原生清扫/呈现纹理生命周期及GC长尾、完整当前20层性能与14模块总审计。129层保持停止，无代理、旧工程改动或Git操作。
