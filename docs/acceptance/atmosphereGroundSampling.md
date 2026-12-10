# 地表大气圆斑与 Low 暗部色带

2026-10-31。本项功能修正通过，完整迁移与20/100层性能验收仍未通过。当前源码、原件、五文件diff及回滚身份见 `artifacts/migration/lowAtmosphereTerminator/checkpoint/`。旧工程只读，core仍为0.1.0-mapzeta.3，Scene23/Resource9。

## 已修正：圆形亮斑

用户20层长测截图中，地球明暗交界附近的圆斑来自上一轮地面边界修正：物理光柱借用了球面Sky LUT。正下方极点的所有方位折叠为同一点，第一圈在轨道视角覆盖6.524179度，亮极点向夜侧插值扩散成圆斑。原生128×64读回第0行所有方位辐射相同0.003361747，第1圈暗侧仅约2.032e-6；按真实投影得到253.546像素半径，与异常斑吻合。原件及量化记录：`visualHalo/nativeColumnRows.json`、`visualHalo/physicalColumnFix/baseline.json`。

四个产品文件：

- `src/render/features/environment/atmosphere/AtmosphereViewRenderer.ts`：物理光柱改随AP的相机/投影依赖与已接受角色发布、退休，仍双目标/四组合。
- `shaders/aerialPerspective.wgsl`：在既有AP dispatch输出屏幕光柱，保留独立完整柱积分预算与L/65536单位，不借用不够精确的单个有限深度端点。
- `shaders/skyView.wgsl`：只生产原艺术Sky，保留球面坐标及原采样预算。
- `shaders/groundBoundarySampling.wgsl`：按实际屏幕坐标及每列地平线扭曲重建物理边界；保留近地有限物体连续性。

没有新增pass/dispatch、帧校验、RPC或GPU-idle等待。当前二维光柱low64×32、standard128×128、high192×128；双纹理存储分别64/512/768KiB。standard比旧球面物理表增加256KiB，high增加192KiB。视角变化时增加独立光柱积分，不能称为零GPU成本；稳定视角不增加dispatch或GPU对象。

受控同视角确认TAA/Bloom/艺术Sky关闭均无法消除原圆斑；只增加积分密度无效；绕过地面边界会消圆斑但恢复旧波纹，均未采用。修正后的两HDR、三质量与TAA Off/On截图原件保存在 `visualHalo/physicalColumnFix/visual/2026-10-31T11-32-25-893Z/`、`visualCesium/2026-10-31T11-34-37-793Z/`。原地面波纹未回归。

## 已修正：UE输出暗部量化色带

用户另指Low明暗交界处的台阶。仅加密二维光柱、仅加密T/MS、仅增加完整柱积分及仅绕过有限AP边界，均未解决，所有隔离变体保留于 `lowAtmosphereTerminator/`，没有采纳这些预算/语义改动。

真实FP32 common颜色和真实RGB10A2 LUT读回证明：y=800附近17个连续像素的未量化蓝色从0.578上升至1.516个8位码，最终PNG均为1。其他行也有7/13像素同值带。按原LUT数学计算的显示值与原生PNG最大差0.562码，符合最终UNORM8量化的机制；不把此结论泛化为所有Low近似误差。证据：`lowAtmosphereTerminator/nativeQuantizationAnalysis.json` 及其引用的原始读回。

产品只增加 `src/render/features/postProcess/hdr/unreal/shaders/lutOutput.wgsl` 的输出抖动：在原UE显示变换之后，以[-0.5,0.5)个8位码的静态屏幕噪声打散量化带，然后按原alpha预乘。噪声不进入HDR/TAA历史，不改变alpha，不使用帧计数、额外纹理、pass或CPU工作。这一处理位于UE输出通道，适用于其三种大气质量；Cesium原显示公式继续保留。

正式三质量/AA切换截图：`lowAtmosphereTerminator/adopted/2026-10-31T13-20-12-905Z/`。固定ROI内暗部>=10像素同值段268→25，最长22→13像素。全场景与基线RGB最多差1码、alpha差0；静止重复、质量返回Low、TAA关回Off后场景像素逐字节相同。截图测试文字会随阶段变化，比较明确排除了左上700×220文字区域，不能称整张带文字PNG相同。见 `adoptedImageChecks.json`。

## 用户认可的另一组 Low 参数

用户最后指出的缩略图明确对应 **第一组128×128二维物理光柱隔离版**，不是上述输出抖动版。已记录 `lowAtmosphereTerminator/userPreferredReference.json`。该图参数：

| 项目 | 数值 |
| --- | --- |
| 大气 | low / standardEarth |
| 二维物理光柱 | 128×128，12个源积分节点 |
| 透射表T | 128×32，32步 |
| 多次散射MS | 16×16，12步/2方向 |
| Sky | 64×32，12节点 |
| AP体积 | 16×24×32，每单元4节点 |
| 显示 | UE HDR，AA Off，场景EV100=14 |
| 背景/Bloom | sky=false，sunBloom=false；物理大气与地表受光开启 |
| 场景 | 2560×1440，1个不透明Esri源，影像上限18 |

该版本尚未设为正式Low默认；二维光柱尺寸目前是内部准备参数，没有杜撰新的公开config字段。相对当前64×32，双纹理多448KiB、网格点数8倍；真实整帧成本尚未针对该128版本验证。下述性能数字不能套用到此图。

## 实际验证

- 1617/1617 CPU、四套strict、三个普通入口457输入通过。
- 三质量独立Beer-Lambert、地面前后端点、艺术辉光隔离均沿用0.0015等原门限；standard：`atmosphereOrbital/2026-10-31T11-31-56-701Z/`，low/high：`visualHalo/physicalColumnFix/orbital/`。
- 原view：`atmosphereView/browser/2026-10-31T11-51-46-912Z/`，包括物理柱随AP旋转、Sky-only修改不改变其身份/像素，稳定24新提交无结构对象增长，最终资源0。
- 原768项合成、原大气HDR、三质量候选替换：`atmosphereComposite/browser/2026-10-31T11-35-40-425Z/`、`atmosphereHdrComposition/browser/2026-10-31T11-51-54-389Z/`、`atmosphereQuality/2026-10-31T11-55-58-491Z/`。
- 原UE33160数值/32768LUT/54输出及资源0：`unrealSdr/browser/2026-10-31T13-17-25-560Z/`；原普通UE：`ordinaryUnrealHdr/browser/2026-10-31T13-26-27-223Z/`。
- 原TAA光度/动态环境：`temporalPhotometry/browser/2026-10-31T13-24-54-479Z/`、`temporalEnvironment/browser/2026-10-31T13-25-00-424Z/`。原断言/门限未放宽。

路径除产品源码外，均相对 `artifacts/migration/`。测试工具命令及字节身份在各结果目录；5个产品文件的具体diff与原件在当前checkpoint。

## 输出抖动的短时成对性能

普通真实Worker、主屏2560×1440、1层真实Esri、low64×32光柱、AA Off；每版20秒静止+20秒实际60Hz相机移动。基线只通过隔离构建撤掉输出抖动，其余物理源码相同。原生trace无丢失，没有逐帧GPU工厂计数器。证据：`lowAtmosphereTerminator/outputPerformance/summary.json`。

| 版本/窗口 | Scene实际计数FPS | Worker rAF p95/p99/最大 ms | >=25/50ms | 整卡GPU均值 |
| --- | ---: | --- | --- | ---: |
| 基线静止 | 239.601 | 4.235/4.361/11.464 | 0/0 | 33.45% |
| 候选静止 | 239.353 | 4.250/4.932/12.535 | 0/0 | 35.85% |
| 基线移动 | 238.558 | 4.245/5.612/16.516 | 0/0 | 34.10% |
| 候选移动 | 239.451 | 4.234/4.495/11.062 | 0/0 | 35.95% |

计数FPS、Worker原生rAF间隔与GPU提交/物理扫描输出是不同指标。一个配对不证明零开销或罕见长尾修复，整卡GPU含其他程序；仍有自然GC，不能归因该Shader。没有在普通控制中收集CPU每帧wall或最终GPU所有权计数，另由真实功能门禁验证资源0。

## 原20/100层与大GC仍待完成的边界

并发恢复修正后的20层完整600秒已结束：初始化61.648秒、静止210.795FPS/最大57.4ms/GPU70.93%、移动230.560FPS/最大207.1ms/GPU65.41%，错误与最终资源0。性能未通过；207.1ms同线程GC重叠0，原生等待点未归因。详见 `imageryScaleGcAcceptance/twentyLayer/summary.json`。该轮早于本项大气/输出修正。

原100层已按10真实服务×10副本、首层1/其余0.08、8级、105E30N18Mm启动。旧5ms回放文件缺失，本次使用实时下载。初始化22.612秒，静止60秒238.648FPS/最大25ms，>=25/50ms为1/0。移动24.185秒因World_Imagery具体瓦片连接关闭而终止，10个共享该源图层失败；前缀204.632FPS/最大29.2ms不是完整600秒通过。证据：`imageryScaleGcAcceptance/hundredLayer/failedRunSummary.json`；保留完整失败trace，不自动重跑。网络失败与整卡GPU达到100%的观察分别记录，不凭重叠归因。

专用20/100层普通Worker大GC及对象归因仍待执行；本项一层短测不能替代。129层停止，14模块迁移未总验收。
