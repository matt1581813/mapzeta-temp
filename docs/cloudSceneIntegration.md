# 云场景接入合同与状态

> **重点（2026-11-15）：当前主线优先NVIDIA；AMD RDNA2已暴露高低位算术精度差异，尚未修复。下述历史验收不能外推成跨GPU兼容通过。详见[GPU兼容性记录](cloudGpuCompatibility.md)。**

2026-11-13，task revision7。**普通Viewer体积云首版功能已独立审核通过；性能、时域画质和完整天气系统尚未验收。** 已接入真实Scene/Resource Worker、地面太阳云影和Cesium/UE双HDR，正式dist未替换。参考固定SHA 55e36d6f5649c3d110300ec28d5824f8e72a2a78。下文旧阶段记录保留其当时范围，当前状态以本节为准。

## 本版建筑与地形的云遮挡（2026-11-21）

建筑物和地形共用当前帧的不透明场景深度。对有有效深度的像素，沿该像素的观察射线重建最近表面距离，换算到云壳的距离单位。表面在云层入口之前时，云贡献为零；表面在云层内时，只积分到表面，保留表面前的云；表面在云层之后或像素没有有效深度时，按原云段积分。[云射线实现](../src/render/features/volume/clouds/shaders/cloudView.wgsl)

本版只用上述深度截断处理几何遮挡。建筑 SDF、室内排云体积、独立遮挡 pass 和仅为建筑或地形遮挡追加的补射线均在本版范围之外。云自身的时域重建仍可使用现有深度判断历史是否可用。冻结的第四版实验含有针对部分截断像素的补算，保留其原始数据作为对照。[历史实验记录](../.ai/subagents_tasks/2026-11-18/cloud-visual-quality/visual/reported/fixes/motionLineage/strictEmptyRepair/review.md)

## 普通入口

```ts
const viewer = await Viewer.create('viewer', {
  globe: { enableLighting: true }, // 地面太阳直射及其云影；不会被clouds暗中开启
  environment: {
    atmosphere: { enabled: true },
    clouds: { enabled: true, coverage: 0.3 },
  },
  hdrConfiguration: { enabled: true, pipeline: 'cesium' },
  antiAliasingConfiguration: { mode: 'off' },
});
```

也可通过 `viewer.scene.configureEnvironment({...})` 完整替换。省略字段恢复默认，因此修改clouds时应同时保留所需的大气/光照配置。`pipeline:'unreal'` 使用原UE手动摄影曝光，不能假定它的默认曝光等于环境EV；日光比较采用fStop16/shutterSpeed128/iso100/lensAttenuation0.65/compensation0。不在云物理核重复烘曝光。

| clouds字段 | 含义 |
|---|---|
| enabled | 默认false；开启需要大气/HDR开启、AA off且无homogeneous volumes |
| coverage | 默认0.3，范围[0,1]；天气密度覆盖控制，不是最终画面alpha |
| layers | 最多4个天气RGBA通道层；省略使用原默认层，空数组表示没有有效云层 |
| assets | 可选完整五URL：weather/turbulence/shape/detail/stbn；提供时不可缺项 |

每层支持 channel（r/g/b/a）、altitude/height（全局mapped壳高度/厚度，米；不是离真实地面的高度）、densityScale（密度倍率）、shapeAmount/shapeDetailAmount（形状与细节侵蚀）、weatherExponent（天气密度幂）、shapeAlteringBias（形状偏移）、coverageFilterWidth（覆盖过渡宽度）、shadow（是否参与BSM）。densityProfile的expTerm/exponent/linearTerm/constantTerm定义归一化层高h上的 `expTerm*exp(exponent*h)+linearTerm*h+constantTerm`。默认值及各层打包见 `CloudParameters.ts`；公开层顶限定不超过1000000 mapped米，profile指数上限80且派生结果须可表示，非法输入只在接收边界拒绝。

默认素材随构建复制到 `assets/clouds/`，URL从实际Scene Worker入口派生。显式相对URL沿原Resource环境解析；blob/data Worker需要完整assets。raw shape=128³、detail=32³、STBN=128×128×64，均uint8；这不是任意3D纹理/VDB加载器。素材来源/SHA和许可记录随产品资产一起打包，STBN独立许可出处缺口仍保留。

覆盖率/层参数变化只更新必要数值与BSM失效；缩放/HDR切换保留素材、sky和atlas。current/pending及View分层持有，取消/失败保留旧可绘制记录；资源读者先于父级退休。Scene协议29；main仍只负责API/DOM/输入，GPU/Shader/原生rAF/submit均在Scene Worker。

## 全球云图

开启 `clouds.enabled` 后默认使用随包发布的 NASA Visible Earth 蓝色弹珠 4K 云图。设置 `globalMap.enabled: false` 可切回原天气纹理。blob/data Scene Worker 提供了完整 `assets` 且没有 `globalMap.url` 时，沿用 `assets.weather`。

自定义图采用 2:1 等距经纬投影，北极在顶边，南极在底边，零度经线在中间，东西方向按经度从 −180° 到 +180°。URL 走既有 Resource Worker 图像请求，跨域服务需允许页面来源。以下配置适用于已拼合为该投影的卫星红外图。

```ts
await viewer.scene.configureEnvironment({
  atmosphere: { enabled: true },
  clouds: {
    enabled: true,
    coverage: 0.44,
    globalMap: {
      url: '/weather/global-infrared.jpg',
      channel: 'luminance',
      threshold: 0.28,
      contrast: 1.35,
      polarFadeStartDegrees: 58,
      polarFadeStrength: 0.85,
    },
  },
});
```

| 字段 | 默认值和范围 |
|---|---|
| `globalMap.enabled` | `true` |
| `globalMap.channel` | `luminance`，可选 `alpha`、`r`、`g`、`b` 或 `rgba` |
| `globalMap.longitudeOffsetDegrees` | 0，范围 [−360, 360]，正数向东旋转图案 |
| `globalMap.threshold` | 0，范围 [0, 0.95]，先去掉底值再归一化 |
| `globalMap.contrast` | 1，范围 [0.2, 4]，对归一化强度取幂 |
| `globalMap.polarFadeStartDegrees` 和 `polarFadeStrength` | 90° 和 0，范围分别为 [50, 90] 和 [0, 1] |
| `globalMap.detailBreakup` | 1，范围 [0, 1]，调节近距离三维云形侵蚀 |
| `globalMap.reliefShadowStrength` | 1，范围 [0, 2]，调节轨道视角的定向云顶阴影和高光 |
| `globalMap.crownProfile` | 普通标量全球云的近中景云顶形态。默认 `original`，也可选 `lowDeck`（低缓层云）、`rolling`（成片起伏）、`isolatedPeaks`（零星高顶）。只重映射 1150 米以上的云形，切换时沿用同一张覆盖图。 |
| `globalMap.surfaceShadowStrength` | 0.65，范围 [0, 1]，调节地面太阳直射的云影 |

标量通道在省略 `layers` 时生成低层云、对流塔和高层卷云。 `rgba` 分别驱动层 0–3。自定义 `layers` 可设置各层的高度及密度，`coverage: 0` 清除全球云场。保持图像 URL 不变时，更新全球图参数只改写已有 GPU 参数缓冲并使相关历史失效。更换合成图时可给出新 URL，包含随图时间变动的 URL 也可触发更新。

## 当前验收与限制

主审四strict、47/47 CPU和第二轮40/40原生断言通过；主屏PNG全部2560×1440。稳定33帧仍真实draw/submit，纹理/buffer/view/group/sky/shadow新增0；Cloud上传0，但原UE display帧抖动参数仍有每帧上传。真实地面太阳tau非零、月光不被压暗，新旧BSM公共核在同一真实atlas上差0；最终owned资源归零，非预期WebGPU错误0。

完整证据：`artifacts/migration/cloudViewer/native/2026-11-12T16-21-37-485Z/`；主审记录：`.ai/subagents_tasks/2026-11-12/cloud-scene-integration/review.md`。原生预算2/3已关闭，不再追加；首轮测试钩子错误及默认UE过曝图保留。

**功能通过不等于性能或最终画质通过。** 第二轮仅8帧短窗46.78提交FPS、最大54.5ms，整卡瞬时GPU100%、2065MiB显存；第一轮37.91FPS同样保留。不能外推稳态/60或240FPS，未做长窗GC归因。固定STBN、AA off仍有可见噪声。云历史/TAA/TSR/去噪、haze/light shafts、天气动态、UE多风格、VDB/稀疏体积及homogeneous共存都留待后续；低端GPU未测。

本次验收绑定冻结三入口及SHA。当前另有不属于本任务的Nanite源码变化，未覆盖；不能声称所有当前工作区文件与GPU执行版本相同。

## C2 实际组件与结果

CloudScenePass拥有固定数值/BSM/native资源；CloudViewPass按source/coverage/depth/extent独立准备、独立prepared colorScale和退休。beginFrame/encodeShadows/encode/endFrame沿唯一Backend事务，currentShadowSampling仅暴露本帧已encode或accepted的有效内容。resize不重建CloudTextureSet/相同sky，consumer先于外部输入退休。

级联由真实FrameView驱动：Reverse-Z near1、明确有限EC shadow range、原practical split/fade/texel snapping、mapped角点包围。sampling depthRow使用完整inverse(B)，near/far是Camera view-Z EC米，BSM距离仍mapped米。顶壳外全局光源平面保证producer/consumer距离起点一致；1040B producer保留normalized plane pair及宽矩阵xy轴残差。producer不同时sample/storage绑定同一atlas，dirty光源/级联共一compute，稳定0compute。GPU texel及顶壳入口已由真实uniform/函数读取和Float64解析核对。

云射线来自实际Camera投影及rasterized opaque depth/coverage；正交far0由独立coverage判定。paired壳交点和裁剪保留小于大entry高位ULP的正长度。rev6修正只在已移至cloud entry后以[0,length]调用不变C1核，front加回entry；原200000mapped米cap只用于below-cloud分支。单真实HDR pass合成cloud.L×RGB Tair + air.L×opacity及背景余量，已准备scale乘一次。

唯一native：artifacts/migration/cloudPass/native/2026-11-12T14-51-48-869Z/。17个16²/24×12功能case，合成13344 RGB分量最大差4.36e-8，Camera origin1.83mm，paired entry1.54µm/length7.30mm，实际BSM texel2.33e-8m/壳入口1.77e-8m。GEO252像素原0样本变为非零；128个真实covered正交far0像素正确裁剪。BSM/moon/曝光/半lux、空云、遮挡、View replacement、真实失败/取消/提交与discard/accepted异常、最终owned0均过。稳定32帧0compute/0shadow/32cloud/32submit且资源/write0。

CloudAtmosphereInputs只增加coordinate identity缓存键：不同workspace相同revision1在两个独立真实frame读得不同正确GPU observer。仍一帧一实际Camera/light地址，不声称同encoder多相机版本。C1其余18文件及实际GPU库前缀不变。

原results.json比较失败保留：只有比较器误要求resize-new基准帧0shadow，合理Camera extent变化本应重烘；实际exposure/半lux变化帧均0shadow。离线修正未改产品/bundle/门限，comparisonOffline.json记录两份comparator SHA及0失败。主审四strict/5CPU、302 sourceStore及独立raw重放通过。C2预算1/4关闭，无第2轮；B/C1旧预算继续关闭。27产品及保护身份见任务runs/stageC2Seal.json，C2证据/build约26.67MB。

ordinary Viewer、Resource资产入口、地面direct云影、Cesium/UE普通显示和主屏画面对照仍待D。haze/shafts/history/TAA/TSR、homogeneous共存不在本组件范围。

## C1 实际合同与结果（已主审验收）

产品提供未曝光RGB primary/secondary积分、phase/8级多散射、ground bounce/powder、sun/moon独立方向与BSM光学厚度；opacity保留原remap，frontDistance是相对ray起点mapped m，空样本-1。CloudPosition保留mapped high/low，所有主/次级采样及SVS均消费B固定世界field。cached light基于实际Camera observer。BSM RGBA为frontDistance、meanExtinction、tau、额外tauTail；RGBA32与层内manual textureLoad/PCF不依赖float32-filterable，不把大距离存half。

私有ABI：group1 cloud384B/atmosphere512B/radiance144B；group2原cloud sampler+5纹理、T/MS/sky及BSM；group3坐标144B/shadow640B。shadow的cascade count、sun/moon slice bases、8矩阵分别明确；C1实际16×16×6 atlas。源码仅准备期搬4条owned绑定，不逐帧改函数体/组装源码。相对B新增7产品文件，仅重构cloudWorldSampling；B其他11文件不变。

真实原TSL和候选device串行：原函数只在大气import边界使用B真实T/sky像素与MapZeta参数化，不能宣称Bruneton画面相同。candidate重新执行accepted producer，T/MS/sky三个表与B逐值差0。17批×11ray、phase、真实BSM/PCF/cascade、paired机制、world近地/GEO/旋转、根/SVS、失败/取消/lease/稳定32draw均通过。原TSL RGBA32线性过滤要求实际float32Filterable=true；产品候选无该依赖。

通过证据：artifacts/migration/cloudRadiance/native/2026-11-12T11-01-13-802Z/，失败0、371项逐轮SHA/sourceStore。561 RGB最大相对差约0.0493%，moon-only最大绝对1.087785e-6；opacity187值差0，front183值最大0.000244m；phase差1.49e-8；BSM每通道13056值front差0.013672m，其余mean/tau/tail差0；PCF差0.012859。B field1086有限值差0/66非有限分类一致。RGB门限仍为3e-7×incident lux+3%，moon同比例，3%为移植数值门限而非画质标准。

revision4允许的front修正已实测：首段exp下溢时原BSM返回front100000（并非NaN），候选正确front0，mean/tau/tail同值；primary原opacity1/front-1改为opacity1/front0。通过消除首个T公共因子实现，不用epsilon/fallback，不改真实T或光学厚度。近壳顶稳定根及14个正负世界SVS控制均在0.001m内。

32实际draw/submit/query compute各+32，texture/view/group/write增量0，无稳定sky空pass，最终owned0。6/6 CPU与render strict通过，未运行全量回归/普通Viewer。C1预算3/4首次完整通过后closed；失败轮均保留：第1轮WGSL保留字和错误证据包装，第2轮测试adapter链式mix及mat4构造；没有更改原fork或放宽误差。当前source闭包与通过轮一致，fork118文件/B286 sourceStore/正式dist368文件不变，C证据/build约89.45MB。

待主审后继续同一task的C2真实Shadow/Cloud owner/pass及真实深度合成，再接D普通Viewer与双HDR。haze/light shafts/history/TAA及homogeneous volume共存仍未支持。

## B实际合同与结果

已接真实world height/weather/media：144B ABI分离原始ECEF pair、mapped径向量和B残差；世界field锚独立于Camera，先归一化65536编码pair再补偿乘B。光照owner持有accepted T/MS lease；新增真实32×16 rgba16float天空照度（16×32方向×48段），沿原预算每accepted帧最多1行，16行后发布；空气段固定64步返回RGB L/T，曝光未进入物理输入。LUT存余弦irradiance/入射lux；额外2π仅为显式fork ambient近似。

原生通过：`artifacts/migration/cloudSceneIntegration/native/2026-11-12T08-56-38-983Z/`。低云height误差≤0.00220703125m，世界phase最大1.138e-5；6原sampler控制点weather差≤2.385e-6、extinction差≤4.360e-5；天空4点最大绝对差5.109e-4，参考路径96→192变化≤7.467e-6；RGB T差≤1.365e-4。夜间约1e-9单位响应低于FP16精度，只验绝对误差，未声称夜间相对精度或完整画面验收。

33次真实稳定capture链、32 Backend.draw提交：资源/view/group/write增量0；预算拒绝、submit重试、未完成不发布、准确材质取消、lease跨replacement/producer销毁及最终owned计数0均有原始证据。B预算3/4首次完整通过后封闭，剩余额度不使用。仅新增cloud目录产品及授权CloudKernel改点；普通Viewer/API/协议/旧大气/dist仍未改。详情、误差符号及失败轮见`.ai/subagents_tasks/2026-11-12/cloud-scene-integration/stageB.md`。

主审已独立复核四strict、3CPU、286项源身份和全部raw断言通过；最终结论见任务review.md。后续C1实际交付见上节，C2/D仍待实施。

## A历史：源码合同调查

## 坐标选择

| 方案 | 实际行为、成本与判断 |
|---|---|
| fork osculating | CPU Float64求椭球面p、法线n、球心`C=p−R·n`；GPU `q=ECEF−C`（m），平移不改方向/米步长，h=`|q|−R`。weather/globeUV、height、noise均收q，随Camera的C变；纯旋转不改C。 |
| osculating壳＋固定世界采样 | 只固定shape phase仍会因height/weather变化而漂。真正静止必须另定义全球height/weather，局部壳仅作包围；需证明保守边界不漏采样，增加复杂度。 |
| **推荐：MapZeta全局scaled-shell** | `B=diag(Rmeters/radiiMeters)`、`P=B·ECEF`（mapped m）；大气恰为P/1000 km。h=`|P|−R`，不是geodetic。density/weather/noise/GI查询固定世界，无新增纹理成本。原planet-space算法对照独立保留。 |

生产光线`dP=normalize(B·dECEF)`，cloud距离`s=|B·dECEF|·tECEFMeters`；消光明确为mapped m⁻¹，大气用s/1000 km。若要真实米消光需另乘ds/|B·d|，不能混用。CPU保存Float64 observer/height/重复phase；GPU用high/low差分及camera-relative delta，禁止合成planet大f32再求精细高度/相位。借FrameView真实positionWC/逆投影，适配无限透视与有限正交Reverse-Z，不照搬fork finite near/far。

## 真实光照输入

| 信号 | fork实际合同 → MapZeta可复用边界 |
|---|---|
| T / MS | fork T256×64、MS64²；MapZeta lease已有2D rgba16float T/MS。复用同物理信号须走现有UV；MS不是3D scattering。fork TtoSun有太阳圆盘地平线smoothstep，现有lightT为硬地平线，不能声称逐值等价。 |
| 太阳/天空照度 | `createMarchClouds`读T＋真实2D irradiance（r、μsun线性，64×16）。太阳scalar无cos、地面带cos；天空scalar额外×2π、地面有法向修正；各乘真实radianceToLuminance RGB及luminanceScale。MapZeta light有toward-source ECEF方向、RGB tint、lux/moon，无曝光；**缺irradiance**，不能用MS/常数替代。 |
| 有限空气段 | fork默认`raymarchScattering=true`，`getIndirectLuminanceToPoint`用T/MS积分，返回RGB L/T/ground；关闭才走3D lookup。样本公式`4+10·distanceKm/100`，未clamp。MapZeta AP为`L/storageLux,mean(T.rgb)`，physicalColumn为`L/65536,mean(T)`，不能冒充RGB T/任意点照度。 |

## 建议冻结的接口

1. 新`volume/clouds/CloudFrameCoordinates.ts`：`captureCloudFrame(view,ellipsoid,R,previous)`→CPU Float64 P/height/B，GPU camera high/low、radial normal/height、重复phase。sample输入为相机相对deltaECEFMeters再乘B；相机/配置实际变化才更新。不能把rebased delta归一化当planet normal。
2. 新`CloudAtmosphereInputs.ts`：`prepare(backend,medium,signal)`持有accepted `AtmosphereMediumLease`；`capture(coordinates,light)`准备无曝光uniform。补真实2D天空照度单位lux响应，建议32×16 rgba16float，以现有density/extinction/T/MS/source做8×16半球方向×24段：1,572,864次source求值/generation、4KiB。查询返回`cloudSunRGBLux/cloudSkyRGBLux/groundSunRGBLux/groundSkyRGBLux`，保留源2π/ground bounce近似。
3. 新`cloudAtmosphere.wgsl`：`sampleCloudLighting(pointDelta,normal)`及`integrateCloudAir(frontDistanceMeters,shadowSegmentMeters)`→`{luminanceRGB,transmittanceRGB,intersectsGround}`；mapped-ray裁剪积分，默认shadow只遮直接散射、保留MS。预算创建时专化；不以AP灰度alpha代替RGB T。
4. 后续`CloudScenePass.ts`：`prepare/beginFrame/encode/endFrame/destroy`；同Scene Backend/encoder，借FrameView/light，持有资源/lease。BSM与radiance共用P/phase；输出premultiplied L、opacity、frontDepth、BSM。BSM RGBA=`frontDepth m,meanExtinction m⁻¹,opticalDepth,opticalDepthTail`；末项为经验追加光学厚度，非几何距离。按cascade slice采样；无history时固定STBN slice。

沿NaturalEnvironment.Record发布：保留当前可绘制记录；候选失败/取消先释放consumer后释放lease；仅实际encode且原submit serial前进才发布activeRevision。无未完成LUT、黑纹理或旧像素补位，无第二GPU/submit owner。

原样fork LUT备选需T256×64、MS64²、irradiance64×16及两张256×128×32 RGBA 3D（ν8×μsun32、μ128、r32）：FP16共16.164MiB，FP32共32.328MiB，未计history。格式依float32-filterable，非保证FP16。T501节点、MS64方向×20步/texel、3D步数`14+16·distanceKm/100`、irradiance1024方向/texel；仍只能作为物理输入producer，不重复呈现。

## 入口与验收

最小配置`environment.clouds?:{enabled?:boolean;coverage?:number;layers?:readonly CloudLayerOptions[]}`，默认关；R由accepted atmosphere派生，先要求大气/HDR开、AA off；固定真实素材，不新增任意URL。

准确既有改点（均相对src）：`shared/environment/EnvironmentConfiguration.ts`（types/closed fields/normalize/effectEnabled）、`shared/protocol/SceneProtocol.ts`（28→29）、`index.ts`（导出）、`render/features/environment/NaturalEnvironment.ts`（Record/prepare/resize/accepted/failure）、`render/features/postProcess/hdr/HdrScenePasses.ts`（commonHDR后、display前）。Viewer.create/SceneHandle已共用normalize。地面BSM还涉及`render/features/environment/lighting/GlobeLightingUniforms.ts`、`shaders/globeLightingAtmosphere.wgsl`及其实际引入者`render/features/globe/GlobeSurface.ts`、`render/globe/imagery/ImagerySurfaceDraw.ts`；在太阳direct项乘真实云透射，不能整幅压暗天空/空气。

云前修正`Lc·Tair+Lair·opacity`后与背景余量合成；现有1/65536及prepared exposure只应用一次，交原Cesium/UE display。

| 阶段 | 真实验收 |
|---|---|
| B 坐标/输入 | 赤道/中纬/两极、低空/云内/轨道、正交/透视、cm平移/纯旋转/负repeat边界；固定ECEF点随Camera仍同density。独立解析高度/光程/phase，真实积分核天空照度/RGB T，日出/夜晚/lux0及曝光无关性。 |
| C radiance/BSM | 原fork注入同一真实信号，核相位/8级多散射/ground bounce/powder、BSM四分量/PCF；非零density→非零tau、改光→改亮度、关BSM→阴影差、空云退化。GPU批次另授，不复用旧预算。 |
| D Viewer/双HDR | 候选普通Viewer真深度/云内外/日落，Cesium/UE截图与像素统计；resize/失败/切换/销毁、稳定draw资源增量0、accepted revision。homogeneous volumes共存另验。 |

fork默认还开haze/lightShafts/accurateSunSkyLight。若首版限无时域cloud+BSM，haze/shafts须列未完成；不称完整默认画面或TAA/history支持，不改变全局AA默认。STBN授权状态沿用原记录。

