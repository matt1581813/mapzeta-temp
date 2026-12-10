# 原生 Cesium 对照控制页验收

2026-11-01。独立参考控制页通过；冻结的3次长测均已终止，MapZeta20和原生20完成，原生100恢复失败并出现约1Hz异常，排除正常性能比较。产品源码与官方库未修改。

- 官方 Cesium 1.146.0 已按官方 SHA512 校验，原旧原生工具/20与100配置以原文和 SHA 留存于 reference/legacy。
- 实际控制页使用 CesiumWidget、默认连续 rAF、requestRenderMode=false；不接管帧驱动，不设置 targetFrameRate。
- 硬件 WebGL2 为 NVIDIA RTX 4080 Laptop GPU / ANGLE D3D11，不是软件后端。
- 128×128 功能夹具：真实不透明 PNG 在实际地球上呈现为 [32,160,224,255]，不是视觉替身。先前 [9,43,60,255] 来自测试标签覆盖画布，现仅数值截图临时隐藏标签，全页截图/实际窗口仍带标签。
- 实际 shown=drawn=1、tilesLoaded=true；静止121个成功新帧，移动361个成功新帧且相机确实改变；运动后再次严格就绪。销毁后 serial 610 保持不变，无控制页/请求错误。
- 完整 trace 419992 字节、无事件丢失；实际主渲染线程标识及三窗口时钟残差绝对值最多0.001ms。三次早期失败原件均保留。
- 两项统计测试通过并注册到全量CPU入口：完成渲染返回时钟不能误用进入时钟；缺行与overflow拒绝。小夹具数据不能当主屏性能样本。

实际结果：artifacts/migration/nativeCesiumComparison/functional/2026-11-01T00-44-20-703Z/results.json。

## 已完成的有限对照

三次各60s静止+600s固定轨迹均已执行，不追加/自动重跑。当前100层MapZeta引用同489产品输入的此前完整运行，两对运动计划JSON的SHA均相同。

| 场景 | 初始化 s | 静止FPS | 移动FPS / p95/p99 ms | 移动最大 / ≥25/50 ms |
| --- | ---: | ---: | --- | --- |
| MapZeta20，兼容直出/无大气受光/AA Off | 68.596 | 239.40 | 238.87 / 4.7/5.1 | 45.8 / 11/0 |
| 官方Cesium1.146 Unminified20，相同相机/来源/LOD18 | 90.810 | 225.07 | 216.89 / 7.3/10.4 | 256.7 / 29/1 |
| MapZeta原100，10服务×10副本/LOD8 | 16.694 | 237.50 | 167.69 / 11.8/13.6 | 75.4 / 20/5 |
| 官方原生100 | 35.341 | 96.57 | **异常约1Hz，不作正常性能比较** | 完整不利数据保留 |

20层原生/MapZeta都实际选择35个地表瓦片，20个图层参与当前绘制；源为真实Esri，各层查询URL相同规则。MapZeta1722次成功HTTP/1.1跨约68.03秒，原生1960次成功HTTP/1.1跨约89.65秒，均观测到127.0.0.1:7890对端。不是加载<25秒通过，也没有证明代理独自导致协议选择。两版请求数不同，网络时延和引擎行为均不能从一次对照分离为单一比例。

20层移动主渲染线程V8回收：MapZeta541次/600s（约0.902/s），原生2715次/600s（约4.525/s）。MapZeta最大45.8ms与GC/清扫重叠42.704ms，仍有3个≥25ms无重叠间隔；原生256.7ms无同线程GC重叠。频率、累计暂停和最大暂停分开，不据此声称已解决全部GC/非GC原因。

### 原生100的异常边界

移动窗口实际600.0925秒、8436个新渲染返回，未溢出；第120110.8ms起480个间隔约1秒。进入Scene.render的相邻间隔也约1秒，函数本身常为10–22ms。原始14.06FPS/最大1012.6ms/≥25和50为927/485保留在JSON，**不能计算MapZeta相对它的正常速度提升**。

GC-only trace没有native rAF、外层CesiumWidget任务或窗口可见性转换历史，不能区分回调节流与帧外工作/等待。移动后180s仍shown=drawn=100但tilesLoaded=false，流程失败，没有Widget正常销毁断言；工具关闭自有浏览器。加载Network达到4096前缀上限，记录不完整。198185286字节trace无丢失，停止后离线分析不改写failed结果。

修正后的正式分析入口为 artifacts/migration/nativeCesiumComparison/reviewed/summary.json 和 report.md；初版报告及相对import路径失败日志保留。原始3次results/trace/samples/sourceStore不改写。全量CPU1706项通过；JS工具经过语法检查并由实际流程验证。四套strict沿用同产品源码的既有证据，本次未重新执行；不把本轮算成新全局GPU回归。

用户新增要求：还要与旧优化并固化的Cesium WebGPU Worker对照。已核实1864输入/6个现行正式产物并归档13份旧成果，见 docs/acceptance/optimizedCesiumComparison.md。其旧Geographic2/共享URL/本地影像/standard场景不能直接与新WebMercator18/分层URL/实时Esri场景计算移植损益；全匹配新对照仍待执行。

指标边界：原生 Scene.render 返回与 MapZeta queue.submit 返回不同，均非物理呈现。WebGL delete调用不等于Dawn注销；GC重叠不等于对象或原生热点因果。纯参考控制页关闭log深度只是旧原生对照契约；MapZeta产品继续Reverse-Z、高低位坐标。

未完成：旧优化Worker与MapZeta的全匹配性能对照、原生100约1Hz异常边界、综合性能与具体原生原因、36项Backend合同、14模块总审计和最终交付；129层测试停止，Low128未采用。
