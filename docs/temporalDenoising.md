# 信号时序去噪：云作为首个消费者

2026-11-17。状态：阴影抖动依赖已修复，云去噪及代表深度的投影有效性判断已实现并通过本机GPU功能验证。首次失败及修正证据均保留。**静止噪声明显降低；后续[固定区块噪声偏移](cloudNoiseSampling.md)已通过限定的128像素去重复与接缝门禁，但GPU负载和整体云画质/正式Worker发布仍未全部通过。** GI尚未实现。现有公共时域框架和历史提交边界继续使用。

## 当前重建缺少什么

实际入口是`temporalReconstruction/clouds/shaders/cloudTemporalResolve.wgsl`：

- 每个4×4块每帧只真正积分一个Bayer像素。
- fresh分支直接输出该新射线的颜色/前沿，没有与该像素的有效历史平均。
- 非fresh分支用完整空间样本补齐；前沿用于重投影和历史拒绝，再做RGB/Alpha裁剪。
- 没有逐像素有效采样次数、持续噪声矩、样本年龄或显式新旧样本累积权重。

这已经能重建完整尺寸图像，但不等于随机积分噪声会持续收敛。新鲜样本、空间补值与重投影历史不能被当成三份独立观测。当前主屏块噪仍需分辨：历史拒绝比例、空间补值比例、裁剪偏差、采样序列和光照变化分别贡献多少；不能凭缺少平均就认定全部根因。

用真实CloudTemporalHistory、TemporalJitter与CloudViewPass.setTemporalPhase做CPU核对：一个64次accepted提交周期内，每个固定raster像素有4次新射线，使用4种STBN切片，并总落在同一场景抖动相位。原因是Bayer周期16、场景jitter周期8、云noise相位周期64相互整除。该事实限制固定raster新射线的采样组合；其他像素的历史重投影仍可能带来额外观测，不能据此断言最终历史只有4样本。证据：`.ai/subagents_tasks/2026-11-16/cloud-shadow-stability/samplingPhases.json`。

## 在渲染链中的位置

```mermaid
flowchart LR
  Ray[云原始积分 L/A + 前沿 + 完整性 + 真采样标记] --> Cloud[云重建与专用时序去噪]
  Cloud --> Compose[线性 HDR 合成]
  GI[未来 GI 原始光照信号] -.-> GIDenoise[未来 GI 专用去噪]
  GIDenoise -.-> Lighting[场景表面着色]
  Lighting --> SceneTAA[场景 TAA / 未来 TSR]
  SceneTAA --> Compose
  Compose --> Display[Cesium / UE 显示变换]
```

降噪发生在对应物理信号域，显示变换之前。GI先向表面着色提供光照，云在独立体积重建后参与场景合成。不能把最终合成图像再统一平均，当作云、GI或水体各自的去噪器。

GI接入时，深度/法线/运动等表面输入由实际消费者声明并由几何生产者提供，不能为了获得它们而强制打开场景TAA。当前TemporalSurfaceRequirements仍是首版TAA的完整需求合同；第一个真实GI消费者到来时再把表面存储与场景颜色历史解耦，不能把这个TODO当成已经实现。

云的降噪开关最终应与场景AA独立：AA Off不应禁止信号去噪。现源码候选仍仅在clouds+taa启用云独立重建；本轮阴影修复不先扩大公共API，实施去噪时再补真实AA Off消费路径和入口测试。

## 共用能力与各自所有权

| 可以共用的基础能力 | 云负责的特例 | 未来GI负责的特例 |
| --- | --- | --- |
| 已接受提交、历史失效和资源退休合同 | 独立云history及积分L/A | 独立漫反射/镜面或命中距离history |
| 重投影有效性和置信度的表达 | 体积代表前沿、完整射线、遮挡截断 | 表面深度、法线、材质/粗糙度、运动和命中距离 |
| 数值稳定的均值/方差更新、历史权重与样本年龄 | 只有真实新射线增加独立样本数 | 按实际GI样本数/重用方式定义有效观测 |
| 历史裁剪的基本数值辅助函数 | 云边缘的opacity与radiance语义 | 光照突变、反遮挡和高光保留 |
| 准备期声明输入/输出与资源成本 | 使用自己的纹理/前沿及reset理由 | 使用自己的几何信号和reset理由 |

共享的是合同和实际可复用的小算法，**不共享历史纹理、有效样本计数或一个万能深度值**。不新建全局HistoryManager，不逐帧按字符串查插件，不预建没有GI消费者的Pass、资源或空实现。

## 首个云去噪切片

1. 先诊断真实GPU每个像素走的是fresh、有效历史、front拒绝、UV拒绝、完整性拒绝、空间fallback还是repair；保留少量二进制ROI，诊断在测试构建中，不加入普通帧消息。
2. 对有效、完整的新射线进行历史重投影和统计累积；首次观测/失效只用当前样本。新fresh不再无条件绕过统计，但必须保留反遮挡后当前值优先。
3. 非fresh的空间补值不能增加独立样本计数；重投影后的置信度不得因四个插值tap被虚增。初期保留截断repair的准确当前射线与不完整标记，禁止让部分射线污染完整云历史。
4. 颜色仍为已积分辐亮度L与opacity A，未曝光固定SCENE_COLOR_SCALE存储；不重复乘Alpha或把显示曝光累积进去。
5. 先复用原云resolve物理Pass，新增统计输出前检查真实MRT带宽和附件上限。需要空间去噪时再依据真实残差增加边缘感知过滤，不能先用模糊掩盖前沿/拒绝错误。
6. 用有效样本数和真实时间定义收敛/响应，避免简单按240显示帧累计成240份真实云观测。60Hz设备的交错真采样频率更低，须单独评估响应延迟。
7. 采样相位耦合单独做对照；不能同时改采样序列、拒绝阈值、历史平均和阴影更新后，再声称某一项修复块噪。

## 文件组织与成本边界

共用去噪数值代码建议放`src/render/features/denoising/`，首个真实消费者仍由`src/render/features/temporalReconstruction/clouds/`持有和调用；场景AA继续在原目录。只在云验证实际需要时创建统计/权重模块，GI接入后沿相同信号合同添加自己的策略。

一个可验证的统计布局候选是保留RGBA32F颜色/R32F前沿，完整性与有效样本数使用RG8元数据，另加RG32F均值/方差。按当前RenderAttachmentLayout顺序，四个输出占32B/sample；双历史比当前额外18B/像素，在2560×1440约63.28MiB。这只是预算候选：有效样本计数编码、方差精度、读写带宽与手机限制仍须验证。现PostProcessColorPass只有三个输出，实际采用此布局需明确扩展第四附件并测试，不能只凭WebGPU支持就声称代码已支持。

GPU纹理可以复用，但已结束的encoder不能复用；统计只随原提交推进，失败/丢弃不更新历史相位。不会增加逐帧GPU等待、主线程RPC、定时器补帧或无界资源保留。

## 验收要求

- 首先单独确认阴影修复不影响当前raster深度/射线及覆盖；保存同视角块噪变化，未采数据不先认定它解决噪声。
- 云去噪按固定时间轨迹、冻结随机序列做前后对照，至少覆盖浓云内、云边缘、稀薄云、真实前景截断、首次启用、静止收敛、移动停止和反遮挡。
- 同时测时间方差、相对多样本参考的偏差/误差、边缘清晰度、拖影和响应时间；单张图变平滑或FPS提高都不足以通过。
- 保留两HDR语义、RGBA/Alpha范围处理前残差、历史隔离、提交失败恢复和资源归零。
- 主屏性能按同一时间函数移动，记录实际camera路径、每个窗口GPU/显存/CPU/长尾；短测不外推长期GC或移动设备表现。

当前没有据此开放任何去噪公共参数，没有GI实现或完整去噪验收结论。

## 首次真实实现与修正结果

最初原1m+2%历史front门槛拒绝了大部分真实云观测，加入统计后仍不能收敛。front实际是随机射线的透射率加权代表距离，不能当作硬表面深度：同视角/同jitter只换STBN，浓云样本95.64%的距离变化超过旧线。现私有配置改为maxReprojectionErrorPixels=1，按代表点回投后的完整分辨率像素偏差判断；原米级参数已移除，当前投影矩阵使uniform变480B，动态槽仍512B。透视和正交（含front0）各自正确处理，UV、负front、完整性和截断repair保留。

第二次有限配对35.097秒完成，7统计及42生产GPU控制、36CPU、类型检查及三入口构建通过。浓云静止ROI时间方差下降78.0%、有限参考RMSE下降43.8%；云底ROI下降63.3%/27.3%；停止后的固定视角阶段方差下降96.1%、有限参考RMSE下降58.5%。六组真实模型遮挡序列中截断积分对当帧完整kernel误差0；配对输入/实际相位、位置、方向一致。

实际云N为0/1/2，不能把上限8的单像素控制说成实际8份独立样本。主屏Cesium提交约239–240FPS，静止整卡GPU95%、移动81–84%；未做长期或移动端验收。整体画质仍有128px采样噪声重复，下一步独立处理该问题，不把样本平滑等同于全部画质通过。证据见`.ai/subagents_tasks/2026-11-16/cloud-temporal-denoising/`。

## 已确定的首版实施合同

先接入当前云+场景TAA路径，保留两者独立历史。与AA Off解耦是后续明确工作；本批不增加公共CloudOptions参数，不宣称关掉TAA也已能使用去噪。

每份历史使用RGBA32F颜色、R32F前沿、RG8完整性/量化权重和RG32F亮度均值/总体方差。四个MRT按当前顺序占32B/sample；双历史和现有低分辨率输入总计226,713,600B（2560×1440），比原160,358,400B增加66,355,200B，约63.28MiB。纹理在准备期创建，统计随历史角色一起接受或丢弃，不增加物理pass。

首版权重上限8，R/G通道分别表示完整性与N/255；N为重投影后的有限、整数化置信度，不声称是独立随机样本的严格个数。首版对通过几何和完整性检查、且N>0的历史tap取最小N；支持权重W为有效双线性权重之和。2026-11-17 已复现该最小值传播和整数截断使真实16相位积累停滞，当前候选调整见下文，不能继续将首版规则当成视觉已验收合同。

fresh接入时使用原空间clip；clip改变颜色后，相应降低旧权重、同步亮度均值并增加位移造成的不确定性。以当前亮度与历史均值的差d、历史和当前邻域方差的较大值σ²确定创新置信度：d²不超过gamma²σ²时保留，否则按gamma²σ²/d²衰减。最多使用7份旧权重与1份新射线，实际方差参与输出的响应权重，避免只占显存而不发挥作用。σ²=0和d=0的数学分支显式处理，不做逐帧参数防御检查。

不额外存储显示帧年龄，先依赖已有的真实失效事件、几何拒绝及有限观测记忆。此选择必须通过实际运动、停止和反遮挡检验；低帧率下的新射线更稀疏，尚不能宣称移动设备响应已达标。原Bayer/STBN/jitter序列、front容差及已修复的阴影更新不同时改动。

## 2026-11-17：视觉否决后的在研候选

整体云视觉尚未通过，正式 Worker 不替换。实际 NVIDIA 16×16 生产 resolve 从 N=1 起步、运行128帧后，首版 fresh 始终 N=2、nonfresh N=1；此前1×1增长控制和预置N=8的保持控制遗漏了这个空间传播问题。

候选保持原 RG8 存储，G 编码为 N*31/255，精度1/31、上限8；历史足迹使用加权调和置信度，不把空间tap当独立观测相加；仅真实fresh加入新权重。重投影部分覆盖仍削弱置信度，完整已有观测保留最低1。裁剪后的信号已被约束，不再因为任何一次clamp变化都无条件减半；以亮度裁剪位移相对于实际方差计算置信度，保留均值/方差同步。

第一候选虽通过49个GPU控制且128帧冷启动达到约8，但真实云时间波动增加，已明确不通过。第二候选真实浓云内部时间方差下降约40%，有限参考误差上升，仍不通过。二者完整输入、失败和序列见 `.ai/subagents_tasks/2026-11-17/cloud-history-convergence/`。小分辨率同jitter参考每组仅有限相位样本，不是精确无噪声真值，也不能替代动态视觉验收。

当前继续验证完整空射线：fresh未命中是零辐亮度/零opacity的有效观测，附近完整射线只提供运动引导；全邻域空时仍立即清空。完整透明历史仅在透视相机眼点未平移时可按方向重投影，移动/正交仍要求有效深度引导。真实遮挡截断、partial repair、历史完整性和设备生命周期不放宽。该部分尚未完成原生、连续动态和视觉验收，不宣称已修复用户反馈。

### 历史坐标候选与用户动态否决（2026-11-17）

新增候选把实际 jittered raster 积分/深度裁剪与稳定历史像素网格分开。CloudTemporalCamera 保存实际接受帧的 current/previous jitter；历史搬运抵消纯投影抖动，深度重建仍使用原 jittered inverseProjection。uniform 为496B，动态槽仍512B，不增加纹理或物理 pass。普通预览 `/grid/` 使用 `ordinaryHistoryGrid/candidateBuild.json` 冻结的六个修改输入；它保留旧64相位采样，不等同于包含另一项采样调度试验的当前 Source。不得把这些候选混为一版或发布到正式 Worker。

`historyGridComparison.json` 的128帧静止配对证实相机、jitter、相位一致，完整原始 kernel 输出最大差0。全云RGBA时间方差0.000210805→0.000009987，有限参考RMSE0.058148→0.028478；边缘方差0.000875929→0.000039016；浓云RMSE0.021860→0.007446。RGBA方差不能写成纯亮度方差，小分辨率局部门禁不能替代视觉验收。7个CPU入口及类型检查此前已通过；本轮原生序列真实编译执行通过。

普通候选实际2549×1191画面和12秒连续录制已保存到 `visualCaptures/grid-1794877502169-*`。使用真实普通 Worker、固定曝光与光照、原生出帧，拍摄包含静止/移动/恢复，结束释放 Viewer。录制开销包含在内，不能当无干扰性能基准。画面仍有黑色平底、水平分层、地面条带和颗粒，明确未通过；不发布正式 Worker。

用户补充 `QQ20261117-090625.mp4`（4.33秒）与 `QQ20261117-090911.mp4`（4.95秒）指出移动明暗变化、云上闪烁和远处疑似截断。源文件SHA及连续帧联系图保留于 `userMotion/`。录屏是有损显示空间数据，光流/亮度残差仅定位时间位置，不能独自证明着色器根因。

一次云上真实kernel/resolve分层采集：160×90，96×48 ROI，128帧；48帧静止、32帧每帧平移2米、48帧停止。全部结果位于 `sequenceAboveMotion/2026-11-17T01-14-36.059Z` 与 `aboveMotionAnalysis.json`。该ROI部分射线repair比例为0；历史拒绝比例由6.70%升至10.93%（包括透明像素），只看本帧有云像素由0.83%升至1.70%。这排除了该ROI的partial repair分支，但不是用户整个画面或所有高度的排除结论。原始积分是单次含噪采样；用本帧有云mask统计会有选择偏差，不能把raw与resolve均值差直接称为变暗缺陷。

仍需完成的动态归因：

- 4×4交错采样每帧只产生1/16当前射线。平移后完整透明历史缺少深度guide时拒绝，空间替代值N=0；须检查拒绝→替代→积累是否产生肉眼明暗跳变。不能简单放宽所有拒绝。
- 现创新/裁剪置信度以亮度为依据，opacity做空间裁剪但无独立时间创新置信度。需按真实云边界对照确认是否产生遮挡比例滞后，再决定修改。
- 200000映射米的距离界限只在云下分支应用；云内/云上采用云壳交点，积分另受步数/透射率终止控制。这是现有明确行为且保留上游分支语义，不自动等于bug；须定位录屏远处边界对应的原始积分、几何范围与重建结果。
- 最新官方npm已核对 three-clouds0.7.6、three-atmosphere0.19.1、three-geospatial0.9.1，包完整性已验证。匹配机位/云量/光照/分辨率的官方静态、动态、性能比较仍未完成，不能宣称达到或超过参考项目。

本轮所有产品修正均保持候选状态。正式 Worker 未替换。不要用录制成功、局部统计改善、更多模糊或提亮结束验收。

### three-geospatial / UE 源码复查（2026-11-17）

本次对照固定官方 `three-clouds 0.7.6`、已归档 WebGPU fork `55e36d6f5649c3d110300ec28d5824f8e72a2a78`，以及本地 `D:/ue_code/UE_5.9-preview-source`（Build.version 为5.9.0，preview，不称最新稳定版）。仅审阅实际源码，没有运行UE或完成与上游同画面的视觉对照。

- 官方 `src/shaders/cloudsResolve.frag` 与 fork `src/webgpu/CloudsResolveNode.ts` 的 upscale 分支都是4×4交错：fresh直接用当前，nonfresh由3×3最近前沿样本的velocity找历史，再作空间方差裁剪。关闭 temporalUpscale 后是另一条云TAA分支，默认当前权重0.1，仍有history；不能称为无时域。两种分支在此resolve中是二选一，不是固定串联两遍云TAA。
- 官方 `clouds.frag` 和 fork `CloudsMarchNode.ts` 在无云命中时仍用场景深度或cameraFar生成背景重投影速度。MapZeta目前完整空射线front=-1，眼点平移就拒绝相关历史。这是明确差异；适配必须区分空云信号与实际云深度，不能把伪造远深度当真实云命中。
- UE `VolumetricRenderTarget.cpp` 当前默认Mode0：宽高1/4积分→宽高1/2重建→深度双边上采样到全分辨率；重建网格为2×2轮换（4相位）。Mode2才是宽高1/4积分→全分辨率4×4/16相位重建，并有不支持与opaque meshes相交的模式限制。不能直接把Mode2当完整场景默认或删掉MapZeta真实遮挡支持。
- UE `VolumetricRenderTarget.usf:369` 的Mode2历史失效分支，按CurrentTracingPixelOffset补偿低分辨率UV；注释明确用于避免快速转动时云位置偏移。MapZeta失效时返回当前low单元颜色，其统计lowPosition也尚未显式扣掉Bayer offset。下一步应先以解析梯度/真实云验证采样位置一致性，不以无依据的额外模糊替代。
- UE重投影使用云front，深度数据还保存scene depth、在相应compute permutation保存近/远场景深度范围；历史颜色与相应历史DepthData一起保留。MapZeta nonfresh当前返回history.color与current.front组合，是值得单独检查的语义差异，不在没有动态反例前宣称已证实根因。
- UE源码明确单一front近距离穿云时会失准；MinimumDistanceKmToEnableReprojection可以抑制近距离历史，但默认0，注释说明代价是近云更噪。ReprojectionBoxConstraint也是可选且默认0。不能把可选质量取舍说成默认万能修复，也不照搬其热路径检查。
- UE常规先云重建、合成SceneColor，再主TAA/TSR；MapZeta当前在主场景纯history之后合成云，是项目的独立路线。恢复UE顺序需处理混合像素运动和遮挡，不能直接再叠一层TAA掩盖问题。
- UE `VolumetricCloud.usf:671` 明确区分从云入口累计的最大积分长度与从相机计算的最大距离，并按区间长度评估采样数。官方three的getRayNearFar同样只在云下分支应用maxRayDistance；MapZeta的云上行为继承该分支，不能称移植遗漏。远处异常仍要按raw积分与重建分层确定。

补充纠正：此前“opacity缺少独立时间创新置信度”是MapZeta待验证的设计方向，不是从UE/three直接照搬的已证实修复。three的clipAABB判定主轴为RGB，alpha在该裁剪中随向量变化；所读UE云路径也不是一律启用独立opacity响应纹理。优先闭合坐标、空射线运动和深度配对合同，再比较alpha响应策略。

### 移动重建三个独立候选（2026-11-17，实施完成、待审核）

本批产品修改限于 `cloudTemporalResolve.wgsl`，没有新增纹理、物理pass或uniform；保持496B/512B动态槽。三候选均从普通 `/grid/` 的精确六份归档输入增量构建，其他558份产品输入保持原冻结来源；没有带入当前Source的1024相位采样试验。三份构建各564输入、6输出，正式Worker未替换。

1. **空间坐标**：失效/首次的nonfresh不再把 `pixel/4` 的单个低分辨率射线赋给整个4×4块。统计和补值共同反解实际Bayer采样位置；非4整除extent的最后一个采样区间按真实clamp后长度处理。当前样本与目标共用同一jittered raster，故空间反解中jitter相消，历史搬运仍使用稳定网格。空间补值N保持0，fresh保留真实当前射线。
2. **nonfresh配对**：原逻辑返回历史颜色及本帧随机空间guide的front，可能将1000m历史观测改写成2000m并影响后续重投影。新候选按各历史tap自己的像素射线将代表点变换到当前相机，再输出当前眼点的映射米距离。几何误差比较该tap的历史代表点和已变换到前帧射线参数的guide点，扣除双线性tap固有偏移，不放宽1px门槛。多个tap按其opacity及插值权重得到可见贡献的代表点；这是重建用近似，不是精确合并原march的T权重分母。零opacity不会产生front。fresh继续原当帧front合同，未采用新的fresh opacity/front混合策略。
3. **方向背景**：完整zero-opacity历史在透视相机平移后可按无穷远方向通过原1px误差门；不再仅因眼点平移而全部拒绝。没有把假远距离写成云front。非零opacity负front、完整性、UV和真实partial repair仍拒绝；全空当前邻域仍立即清空。正交相机缺少真实背景距离时继续拒绝该方向策略，未宣称实现真实背景距离历史。

空间候选、叠加nonfresh配对候选、再叠加方向背景候选分别冻结于 `.ai/subagents_tasks/2026-11-17/cloud-motion-reconstruction/factors/`。默认 `motionReconstructionReviewConfig.json` 只选择前两项；当前Source另保留第三项候选，不能混称一版。

本批CPU实际39用例/7入口与4个strict项目通过，原生GPU和视觉尚未执行。已准备17×13全部16个Bayer相位、两种真实raster jitter、首次/UV拒绝梯度与脉冲；物理点运输覆盖沿视线及斜向平移、旋转；另有方向透明历史、新云显露、实际thin前景的完整kernel/repair相等与前景移除控制。GPU组需主审执行，不能把离线组装或解析expected-fail推导写成原生通过。

opacity独立时间响应和积分器未改。200000映射米仅限制云下壳区间，云内/云上仍使用壳交点；本批没有新的raw证据证明该分支导致用户远处异常，故没有扩大距离或改积分器。动态闪烁、拖伸、明暗脉冲、停止恢复及最新版three-geospatial画面对照仍由主审验收。详见本批 `delivery.md` 和 `gpuRunbook.md`。

### 本批R3最终实施与原生范围（2026-11-17）

上述是首交记录。后续主审确认旧grid空间梯度真实red；修正fixture的ECEF/mapped单位后，paired在NVIDIA/Lovelace通过原7统计/42控制、128feedback及71项空间/物理运输控制。单位修正没有放宽0.05m：轴向100m ECEF对应100.05109033 mapped m，native与独立物理点oracle误差约0.00006494m。

真实云上96帧发现19个负variance，最低-2.379195729e-9；云下96帧为0。R3仅把首个有效history tap的moments直接初始化，避免GPU近似`w/(0+w)`可能超过1一个ULP时合并虚构零prior；后续merge保持原样，没有泛化clamp。Source现为paired加此修正，SHA `a12cc905e44cdcf8de34ff477bdc4829685280a9b8ac9d19ddc15dfcd553a369`，方向背景已移出Source并独立保留，未被批准合入。普通新候选使用 `motionRevision3ReviewConfig.json`，与仍指向R2的旧默认配置区分。

R3一次整合原生通过：原7统计/42控制/128feedback、71空间/运输、4个小support首tap（variance严格0）、2个真实几何partial合同。reference完整layer在事务外明确使用未曝光SCENE_COLOR_SCALE=1/65536，产品CloudView防御未改。实际partial为**空积分**与完整kernel相等；移除后拒绝partial历史并使用当前解析输入。没有观测非零实际云部分积分，不能扩大结论。

主审又补一条相同above轨迹96帧：camera/direction/up/jitter/phase/sampling一致，本ROI raw颜色/front/limit及surface逐bit相同；负variance19→0。resolve RGB最大变化1.12e-8、alpha2.38e-7；完整性/置信度及route/support/historyCount逐bit相同。该对照证明本次数值修正及raw未变，不是全画面质量验收。

两真实场景序列均161×91/64×32 ROI、96帧，每条15,728,640B，实际平移/转动32次，共64m/0.096rad，停止姿态固定，所有plane无NaN/Inf。诊断页面Saved128为旧文案，已在原生结束后改用metadata.frames.length；不能把这些96帧写成128或rAF/FPS测试。无TS变化，R3按主审要求没有重跑39CPU/typecheck；旧CPU结果与最新原生身份分别保留。

整体视觉、非零部分积分、正交真实背景深度、独立opacity响应、远处raw异常与最新版three-geospatial画面对照仍未通过或未确认。保留独立BG严格RGB相等断言的失败，不把其1.1921e-7裁剪epsilon残差叫作视觉delay，也不据此接受背景策略。正式Worker未替换，实施状态仍为完成、待审核。

### R4：只验证参与统计的完整历史tap（2026-11-17）

R3视觉被用户否决后，先在独立诊断pass记录GPU firstbad tap的原因、权重与N；产品R3字节和8个非diagnostic plane保持一致。相同above轨迹真实移动帧25..56出现10,137次route6，全部为负front在平移下拒绝，其中9,002个firstbad N=0，未出现正front超1px。原诊断没有这些字段，不能由旧plane或CPU重投影猜测此归因。

R4仅把完整N0 tap的已有跳过分支移到front检查之前。完整性仍先判断；不完整tap、真正参与的N>0 tap仍保留原几何/透明门禁；全N0仍回退、部分support仍衰减。该tap既不贡献radiance也不贡献population，其临时空间补值front不应单独否决保留的真实统计。未改1px、背景策略、采样周期、ABI或合成顺序。

主审NVIDIA/Lovelace通过原7统计/42控制/128feedback及14项真实R3/candidate控制。匹配96帧候选中raw四plane和pose/raster/phase一致；旧route6中7,778次实际保留历史（7,382 nonfresh、396 fresh且oldWeight均>0），1,496次仍全N0 fallback，863次仍由N>0透明tap拒绝，没有新route6。所有finite/variance/metadata检查无异常。最后24帧像素亮度std约降7.2%、alpha std约降7.7%，仅代表该ROI数值；保留大alpha差异事件供视觉审核。

产品SHA现为 `a2f7c8110943fe65624f63b7fb0a5d70bbd43fb8a6208771c1f82f144bcee7e1`；普通 `motionRevision4ReviewConfig.json` 离线构建564输入/6输出，与R3仅此WGSL不同。针对CPU13、strict4和WGSL117检查通过；没有把本轮写为71项空间/运输或真实partial重新执行。原尺寸两视角视觉、below-R4、非零实际部分积分、剩余透明背景与three-geospatial等效仍待确认，正式Worker未替换。完整证据见本任务 `runs/revision4IndependentAudit.json` 与 `delivery.md`。

### R5全分辨率诊断限制（2026-11-17）

R4普通移动预览仍有明显内部颗粒，视觉不通过。小extent上的1px误差门不能直接外推2560×1440；本轮产品未改，只使测试参考/独立diagnostic在全extent附件上按64×32 ROI scissor绘制，生产pass不裁剪，仍保存96帧的15,728,640B读回。

实际96帧canvas/presentation及9附件尺寸均为2560×1440、raster投影误差0，但ROI `(1248,900,64,32)` 全部raw/resolved为空，route全9，没有dense或edge样本。参考front/limit=-1确认shader执行了完整空射线。该结果仅证明全尺寸诊断执行与空区行为，未达到云区覆盖目标，不能判断真实分辨率的正front拒绝或颗粒原因。证据 `runs/revision5IndependentAudit.json` 明确标记覆盖失败；没有据此修改阈值、叠加产品因素、自动追加运行或替换正式Worker。

主审依据旧raw密度另准入一次ROI修正后，浓云序列 `aboveRevision5DenseSequence/2026-11-17T07-25-23.573Z` 的57,564个moving浓云像素帧没有route6，mean N约2.993；3,605次fresh均接受history且support1，旧权重并未持续坍塌。因此该ROI不支持用空背景或放宽1px解释内部颗粒。21个极小负variance（最低-3.7467e-10）保留，不当作明显噪点主因。

静止持续浓云像素的显示变化主要发生在fresh：中位2.82%、P99 13.60%，51,553次nonfresh最大仅0.0175%。部分大跳变route18同时保留较大oldWeight，须直接记录GPU历史裁剪前/后值再分解贡献。原始单射线同姿态/jitter亮度CV约16%，resolve约2%，当前每像素每16显示帧仅一次实际fresh。旧1024周期原生试验只覆盖旧resolve/160×90/400m/128静止帧，未提高fresh密度且没有证明视觉通过。R6仅准备额外诊断，产品a2f7保持不变；详见本任务R5两个独立审计及R6准备记录。

R6确已采集GPU pre/post/current亮度，NVIDIA/Lovelace且native全尺寸正确，但实际起始camera与R5配置机位不符，8个非diagnostic plane仅limit逐bit相同，不能绑定R5权重或认定复现原大跳变。当前字段与fresh full-kernel L一致至7.05e-9，可独立分解实际clip和混合贡献；新机位的少量浓云样本主要是当前样本注入，不能外推原场景。身份与贡献审计均保留，产品未改，原场景裁剪归因未完成。采集入口此前借用准备完成后的可交互camera，后续若继续应显式固定并核对测试初态；未查明的准备期输入来源不猜测。
