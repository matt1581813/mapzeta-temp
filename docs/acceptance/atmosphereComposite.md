# 普通大气合成与真实天体历表验收

2026-10-29，北京时间。功能门禁、1395项Node与55组浏览器证据已通过；完整模块11、双HDR/TAA和首版综合性能尚未完成。

## 迁入的实际功能

- `shared/astronomy`迁入Cesium原Simon1994日月惯性位置、IAU2000月面姿态、原TEME到pseudo-fixed矩阵。计算继续使用固定`@cesium/core 0.1.0`的JulianDate/Matrix3/Cartesian3；该包没有天体历表导出，未编造替代轨迹。
- `NaturalCelestialState`在Scene Worker读取真实Scene Clock，复用日期、向量和矩阵；冻结时间不重复求日月位置，月面姿态按消费者需要懒算。旋转提供者可以在时间不变时更新。**尚未接入EOP/XYS精度数据加载，不能宣称完整高精度ICRF转换已实现。**
- `EnvironmentConfiguration`接入普通Viewer初始化、运行时完整替换、显式快照和低频状态通知。Scene协议v15，Resource协议v9，三个入口成套构建。
- `NaturalEnvironment`拥有真实介质、当前/候选view和SceneColorTarget；天空、地球、两种投影的影像数组与静态模型共同使用原Backend和同帧深度。
- `AtmosphereComposite`恢复原兼容大气/显示的融合消费者。现有表面输入是sRGB编码的premultiplied颜色，解码一次后进入原线性兼容公式；物理Sky/AP不再解码。保留inverse-Reinhard、Reinhard及原saturation/contrast、天空/AP/高质量地平线采样。

这是**兼容大气显示**，不是Cesium原生HDR或内部UE Film/LUT已迁完；也不是太阳/月亮圆面绘制、透射或Bloom已完成。

## 帧与资源所有权

默认/禁用仍直接一个surface pass。启用后按真实需求在同一encoder生成T/MS、Sky/AP/horizon，再执行surface→中间颜色和一个融合composite→真实canvas；仍由原FrameTransaction单次submit。

四种surface结构在Backend构造时准备；稳定帧不编译、不查询绑定缓存、不解析配置、不创建稳定GPU对象或重复上传大气参数。正常静止仍提交真实新帧；没有新rAF owner、补帧计时器、逐帧RPC、GPU-idle等待或无界保留。

resize先创建候选depth/color和完整原生绑定，再同步发布Camera、Backend及环境。失败保留旧尺寸；连续请求串行准备，旧请求取消不释放新token。禁用时释放当前/候选，迟到native结果只能清理。准备失败通过`environmenterror`报告并保持输入，真正设备/传输错误仍走fatal路径。

## 原测试与适配

正式来源为`candidate-K993vT/manifest.json`的sourceStore，本切片冻结18份源/规格/硬件测试，见`artifacts/migration/atmosphereComposite/reference/manifest.json`。

- 6项原天文规格保留STK日月位置、日出和IAU月面数值及原容差；另6项补充覆盖结果容器、真实闰秒、冻结时间、日期变更、旋转提供者和懒算。TEME有6个原函数golden样本，包含2016闰秒。
- 原AP采样门禁保留12种视角、60个查询点、48坐标+48过滤+96扭转+576细网格/边界比较，共768项；容差仍为绝对误差`1e-4`，两个错误映射反例仍须显著偏离。
- 夹具的rgba32float/rgba16float控制场来自独立原CPU参考；GPU直接提取**产品合成shader中的同一采样函数**，在下一次真实Scene帧的原encoder执行/复制，没有另建提交。FP16场使用原精确二进制分数，不用低精度假radiance放宽门限。
- 新配置/协议6项测试实际实现，验证外部捕获、getter不执行、0lux、完整替换、原子失败及owner-scoped状态。
- Pass词汇只改变当前融合兼容路径的两个physicalGroup，并保留原ID、label、kind、参考状态与读写声明；原无group的预期与新融合group的映射在测试中明确说明。普通native计数验证其物理执行。

## 真实浏览器证据

最近完整功能样本：`artifacts/migration/atmosphereComposite/browser/2026-10-29T14-01-36-514Z/results.json`。诊断worker使用真实生产Runtime，Resource Worker为普通入口；测试探针、故障和数值夹具不进入正式Worker。

| 场景 | 实际结果 |
| --- | --- |
| 原768项数值比较 | 全通过；各组最大误差约8.54e-8、5.93e-5、5.93e-5、2.01e-6；额外submit为0 |
| 两个错误映射反例 | 最大差约0.32347和0.49617，仍能识别错误实现 |
| 稳定视角 | 至少24真实帧，每帧2个render pass、1次submit；texture/view/group/buffer/compute pass/writeBuffer不增长 |
| 模型与同帧深度 | 实际Box贡献1024像素；真空及曝光变化均保持兼容原色，全图RGB最大差0 |
| 正交/standard/high | 实际新画面与dispatch；high生成真实horizon，不以低质量替代 |
| 普通地球与混合影像 | Geographic与WebMercator数组路径同时加载，中心原色为[0,166,89,255]；真空全图差0 |
| 移动/停止 | 移动触发必要AP，停止24帧无新增资源、compute pass或大气参数上传 |
| 真实时间/日月光照 | Clock前进6小时改变真实太阳方向和24569像素；0太阳lux仍保留实际月光，本样本约0.21016lux |
| 提交前失败后返回A | serial/front不推进，帧借用清空；A恢复全图RGB精确相同 |
| 提交后observer故障 | native serial与view接受计数正确推进，不把已接受工作当作未提交 |
| 分配失败/迟到绑定 | 旧画面继续出至少12新帧；失败释放部分资源，只报告预期environmenterror |
| 环境失败后DOM滚轮 | 相机确实移动，渲染继续，普通fatal errors为0 |
| 连续resize | 首个被替代请求失败，最新352×198真实发布；等待期间旧尺寸持续出帧 |
| resize中禁用 | 旧请求失败，尺寸保持352×198；同设备重新启用成功 |
| 环境资源与退出 | 标准环境9纹理/3缓冲在resize/恢复后保持；最终整场景textures/buffers/registry均0 |

这些256×144至384×192画布是功能测试，不是主屏性能测试。未采集整机FPS、p95/p99、CPU/GPU、显存、GC或长尾，不将其写为性能通过。

## 保留的失败

保留缺实现时的API/编译失败、测试页初始化尚未就绪、模型误用`source`字段和未等待`readyPromise`的失败。

本轮扩展夹具曾错误要求滚轮/resize后的**全部地形影像缓存数**与此前相等；视口和LOD需求实际改变，且质量切换中的等价旧view可以继续显示。现已在功能等待中确认真实medium/view均完成，并独立核对大气实际原生资源；最终整场景全零检查保留。原失败`native-globe.log`未覆盖。单元曾漏记新融合group，以及对未知协议类型误设异常类别；修正夹具后1395/1395通过，原失败`unit-expanded.log`保留。

## 尚未完成

太阳/月亮绘制、体积透射、solarBloom、Cesium原生HDR与内部UE手动SDR Film/LUT、独立HDR/display与TAA、完整MRT/motion组合，以及主屏20层初始化/完全就绪静止/移动加载性能仍在迁移。129层测试继续停止。旧正式Worker未替换，旧工程未修改；新工程尚未初始化Git。

当前构建为三入口/179产品输入、Scene15/Resource9，四环境strict通过。55组浏览器证据中52组重新执行、3组按全部现存源码和产物SHA复用，具体见`artifacts/migration/atmosphereComposite/regressionResults.json`。完整源码快照、差异、来源和未执行的安全回滚步骤保存在本切片`checkpoint/`；功能切片通过不等于整个模块或首版通过。
