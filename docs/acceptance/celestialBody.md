# 日月视图与原生绘制生产者验收

2026-10-30，北京时间。范围：日月CPU视图/裁剪、真实GPU圆面与月面贴图、参数地址和资源生命周期。**普通环境中的日月合成、透射、solarBloom、独立双HDR/TAA仍未迁完。**

## 实现

- `render/features/environment/celestial/SolarViewState.ts`保留真实太阳半径、观察者距离、独立盘面亮度及112字节数值；`LunarViewState.ts`保留真实月球椭球、IAU月面姿态、太阳相位、可选Scene光源、0lux及192字节数值。
- `CelestialViewRays.ts`复用相机原inverseViewMatrix和权威ECEF位置。普通`updateFrame`重写固定向量，不捕获临时快照、不逆算相机、不JSON；显式`capture`才返回可保留的独立冻结值，并保留原投影/存储/销毁错误语义。
- `isCelestialBodyOutsideView.ts`保留原f32射线锥与保守误差包络。太阳完整边缘、月球不透明暗面、非等轴基与接触点不能误裁；这是真实几何界限，不是新增参数防御。
- `CelestialBodyResources.ts`使用原Backend的ShaderCompiler、PipelineCompiler、BindGroups、UniformPageSet。每个真实body draw是现有celestialDraw语义下的一个物理pass，独立color附件与原只读共享深度，Reverse-Z greater-equal、不写深度；透明黑清色可合进该draw pass。当前未把它接成普通Scene的可执行日月pass。
- 固定shader采用原太阳实体圆盘、月球纹理/椭球/相位公式。等价vertex_index三角形替代一次性静态顶点buffer；原fragment表达式不变。原生程序实际验证112/192字节布局及真实两项月面采样绑定。
- `LunarTexture.ts`走实际Resource Worker的IMAGE/发布/取消路径，Scene上传原`rgba8unorm-srgb`月面图，保留原flipY、非预乘、repeat-U/clamp-V线性采样与bitmap关闭。

不同的同帧A/B/A视图持有不同的uniform地址，不能在submit前反复覆盖同一个地址。稳定普通消费者可以复用一个固定view binding；真实数值变化才markChanged。所有GPU工作仍进入原Scene encoder/FrameTransaction，无额外submit、GPU-idle等待或出帧循环。

## 测试先行与原断言

实现前冻结33份正式sourceStore/原规格/硬件测试，见`artifacts/migration/celestial/reference/manifest.json`。先迁14项原CPU断言并保留缺实现时的失败，再迁实现；类型明确，无any/checkJs绕过。GPU门禁使用真实生产者、普通Runtime/Resource Worker和原像素参考。

| 原测试 | 对应结果与适配 |
| --- | --- |
| SunRendererSpec四项 | 真实半径/距离、off-center、parallax、不改参数身份、原storage/lifetime错误保留 |
| MoonRendererSpec四项CPU | 原full/new方向、IAU、非球形/0lux、存储/生命周期保留；原program/binding一项由真实native门禁覆盖 |
| CelestialViewCullingSpec六项 | 四边/后方、边缘、off-center、f32亚像素、接触/非等轴、原独立射线交点网格全部保留 |
| 新四项CPU | 240次真FrameView重用、移动/IAU变化、Camera权威位置、显式快照隔离 |
| 原太阳四mask | 每组4096像素；可见812、0、406、0；保留每通道1byte容差和1e-6边界排除 |
| 原太阳真实角径 | 半径0.00464914709rad，904可见、24边缘、4072检查像素；原0.003边缘带与最多2%排除不变 |
| 原月面七视图 | 原始半浮点字逐一比较A/B/A；满月/新月各872不透明像素，暗面RGB为0，地球/前景完全遮挡 |
| 原月面视差 | 中心31.5→21.9813，原大于5像素要求真实通过 |
| 提交前销毁 | 真实已编码页/纹理经原事务安全退休；仍仅一次原submit |
| 异步pipeline/group取消 | 扣留真正原生结果后销毁，迟到清理；已销毁owner再次prepare同步拒绝 |
| 外部月纹理尺寸 | 8193×1真实PNG经Resource Worker解码；设备上限8192时在首次上传边界拒绝，零GPU分配，后续正常月面仍可加载 |
| 迟到bitmap取消 | 实际Resource Worker已送达图像被扣留，销毁后宽高归0，零GPU纹理上传 |
| 稳定24帧 | 真实Worker rAF出新帧；纹理/view/group/buffer/writeBuffer不增加；每帧原surface+fixture深度种子+body共3个真实pass，仍一次submit |
| 最终退出 | 整个测试textures/buffers/registry为0；请求、远程/本地任务、共享owner/订阅、发布额度均归0；非预期错误0 |

原私有BaseMaterial的身份断言改为实际不可变parameters身份；没有建立无用的兼容材质壳。数值、接触/边缘、范围及错误断言没有放宽。默认Moon真实原贴图保留于`tests/browser/celestial/fixtures/moonSmall.jpg`，原路径、字节与SHA在`pixelTestAdaptations.json`。

发现原月面硬件oracle在统计opaque前计算`originalX/opaque`，分母仍为0。现将原5像素比较移至实际统计之后，修复了原来失效的有限比较；不能把原夹具的除零通过当作视差证据。

## 验证与证据

- `npm test`：1400/1400；其中wrapper内另含46项原大气、14项照明、6项天文与14项日月视图断言。
- `npm run typecheck`：main/render/resource/tests四环境strict。
- `npm run test:celestialBody`：真实转交canvas、普通Scene Worker rAF、单queue.submit与普通Resource Worker；64×64独立目标读回原像素。
- 普通三入口仍179个产品输入，源码与产物保持前一完整检查点身份；新生产者尚未从普通入口调用，不能将独立目标读回称作普通场景日月截图。
- 56组有效浏览器证据：本候选重跑15组、41组按完整相同SHA复用。新门禁与身份见`artifacts/migration/celestial/regressionResults.json`。

修正实际入口缺陷：超过真实设备上限的已解码图片曾被当作prepare成功并进入createTexture。现在只在解码结果进入首次GPU上传的边界检查宽高，不进入帧循环；原失败`native-oversized-before.log`及结果保留，修复后零GPU分配并正常恢复。

初次缺实现、源冻结时误写旧深度模块名以及首次TypeScript索引/字段错误均保留；没有通过降低质量、删除核心assert或换假画面消除失败。

## 边界与下一步

本切片未改默认环境配置、公开API或协议（Scene15/Resource9）；没有启用普通日月显示或改变现有默认单surface/大气融合路径。接下来接真实日月层到普通环境，保留清空/裁剪提交语义，再迁透射/太阳Bloom、独立双HDR及TAA。原清空、裁剪硬件和透射/Bloom测试已冻结，但其普通场景门禁仍待执行，不计整个模块11完成。

没有测试FPS、p95/p99、CPU/GPU/显存/GC或主屏20层性能。独立64×64目标只是功能门禁；129层继续停止。旧工程只读、旧正式Worker未替换。完整快照与未执行回滚步骤保存在本切片`checkpoint/`。
