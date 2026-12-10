# 云独立信号与时域重建进度

> **重点兼容性限制（2026-11-15）：AMD RDNA2的高低位云几何数值验收失败，当前按用户决定优先推进NVIDIA。问题未修复，详见[GPU兼容性记录](cloudGpuCompatibility.md)。**

## 2026-11-16：稳定云阴影视锥（源码机制通过，画质与性能目标仍未通过）

源码候选将真实base阴影视角与raster云射线/深度分开，仅阴影消费稳定base。记录实际adoption按物理extent准备全8phase半像素包络，异步prepare不改共享generation；仅temporal模式约束snapped center的合法覆盖区间，AAoff原算术不变。低resolution既有snapping越界反例保留，真实CPU共96case/73,728角点覆盖通过，默认512无需命中中心约束；极小extent/低res只属CPU几何证明。26项相关CPU全新执行、正式typecheck/四strict与隔离三入口通过，云颜色/variance/repair WGSL、正式dist/Worker/metadata未改。

主审签署的一次27.854秒原生组，真实NVIDIA Lovelace、可见2560×1440/240Hz：精确3秒静止721帧shadow重建由631降至0；同300m/s时间轨迹移动721帧由634降至10，真实路径误差0、终点均900m。8个实际raster/cloud uniform一致、resize/light/density更新和脏submit拒绝/恢复/accepted observer结算通过，两版最终资源0、4Worker关闭。主审最终裁定仍见[本轮交付](../.ai/subagents_tasks/2026-11-16/cloud-shadow-stability/delivery.md)。

内部整卡滚动采样静止90%→81%、移动99/100%→83/86%，**仍未达到用户GPU<60%目标**。Cesium约240仅为提交FPS；候选移动max gap由5.3增至6.2ms，UE1秒烟测约199.4提交FPS，不能称两HDR240或最终呈现性能通过。每窗先稳定1.5秒再量，全部遥测与低收益样本保留。异步state包围的native计数可能多含边缘帧，精确shadow机制使用window自身统计。

**粗颗粒仍明显，整体画质未通过，也未实现新时域去噪。** 两张同pose浓云原图的4→8px亮度细节RMS为7.458/6.114，但无匹配STBN/jitter/dither phase或收敛真值，不能据此断言去噪收益或阴影是块噪根因。原Viewer截断/far0、AMD及正式发布等缺口仍保留。本轮总磁盘在2GiB内，但profile分项增长约14.56MiB高于估计8MiB，PNG更小使总新增仍低于总预留，具体账本及失败见交付。

## 2026-11-16：普通Viewer云 + 场景TAA（源码功能门槛通过，整体画质未通过）

源码已接记录级独立云history，保留融合TAA/display；场景history不含云，最终显示用同raster四tap的相关合成保留前景遮挡关联。仅clouds+taa使用该路径，AA off仍full云；曝光只在显示组合乘一次。实际配置/内容/光照/cut失效，云阴影改变通过既有flags4拒绝地表历史，未编码/被拒绝不发布前态。

65项相关CPU覆盖（41项至少一次新执行，24项编译字节复用），四strict/隔离三入口、主审正式typecheck及无云两HDR程序字节兼容核验通过。前两次原生尝试分别因可见内容区不足、测试输入未登记到Backend失败；旧证据与terminal预算全部保留。经主审明确签署的第三个独立预算42.367秒完成：真实NVIDIA Lovelace、visible/focused 2560×1440/240Hz，10个生产组合控制、8个真实jitter、3份同raster物理参考、真实GlobeLighting阴影变化、两HDR/AA/resize/拒绝/恢复及最终资源/Worker归零通过。正式Worker未替换，源码候选待主审最终裁定。

**整体画质未通过。** 静止同pose浓云原图中，候选明显粗颗粒/块状噪声；相同区域4→8px亮度细节RMS为full/off的5.405倍（Cesium）/6.363倍（UE），1→2px仅.240/.224倍。3份160×90参考的cloud RGB MAE约.0200–.0211，最大Alpha误差.8707；truncatedPixels全0，因此本轮真实Viewer前景后截断/far0仍无覆盖，旧独立组件证据不能替代。

约3秒静止窗口的提交间隔FPS为full/off约72、temporal/taa约240；这不是呈现或GPU完成FPS。整卡TAA约85–94%、未满足用户<60%目标；720/721个静止帧仍触发shadow compute630/631次，Off静止0。移动probe每提交固定走4m，使同3秒Off约864–876m、TAA约2884m，只能各自短测，不能报告同轨迹加速。full/off与temporal/sceneTAA工作量亦不同。没有追加浏览器、放宽画质门槛或发布Worker。数值、原图、失败与性能限制见[本轮交付](../.ai/subagents_tasks/2026-11-16/cloud-viewer-temporal/delivery.md)。

主审真实坐标类CPU复现确认：同固定相机32帧，base projection阴影dirty为0，仅改raster jitter projection为28，8相位周期与GPU静止630/720对应。说明抖动投影触发静止云阴影重建，尚未测得其独立GPU耗时，也不能据此解释粗颗粒。该批诊断未改算法；后续稳定阴影视锥/覆盖已由以上独立源码切片实施验证，证据仍保留为该批`reviewShadowJitter.mjs/json`。

## 2026-11-16：当前颜色与重投影前沿分离（已接受独立组件）

**本轮冻结的局部空间质量门槛经主审复核通过；整体云时域画质、普通Viewer云/TAA共存和主屏性能仍未验收。**

当前完整low中心射线提供RGBA，完整空中心也有效；中心partial时，在同3×3内按真实clamped Bayer采样位置到目标的平方距离选择最近完整支持，同距保留原y/x先遇顺序。最小有效front单独作为重投影/历史前沿引导，不再决定当前颜色。无完整支持输出0/front-1/complete0；完整空邻域仍complete1。非fresh空中心有合法guide时保留原history/clip，fresh空仍权威复制。

四轴颜色统计仅排除partial，包含完整空射线，取消代表front筛选。Alpha九样本矩、历史valid处理、frozen RGB helper、精确截断repair及416B ABI保持。仍为9次3×3取样及最多16次轴向tap，每tap原3次load；没有新增pass、submit、wait、纹理或稳定资源。

| 16静止相位组，全部未截断目标 | 前批通过版RGB MAE | 当前RGB MAE | 前批Alpha MAE | 当前Alpha MAE |
| --- | ---: | ---: | ---: | ---: |
| untruncated | .0048290761 | .0024088582 | .1018272450 | .0477189702 |
| thin-inside | .0229120437 | .0119588683 | .0217521675 | .0152648784 |

RGB平均误差分别降低约50.1%/47.8%，两组最坏帧RGB/Alpha MAE也下降；四个512×288视觉帧的RGB/Alpha MAE均下降。没有排除无支持输出：shell-end+ULP中的4个未知像素保留complete0并计入误差。4012次截断与693次小尺寸fresh观察的RGBA/front对same-slice full差0；48帧前批Alpha基线及full/输入逐平面replay最大差0。

保留的不利结果：orthographic-covered-far-zero的RGB最大单点误差由.0144395381升至.0148348063，当前最坏点(11,4)/R；该场景RGB/Alpha MAE下降。空间重建仍有残差，例如above-earth-complete-history Alpha MAE为.0878937666；当前全部场景最大RGB/Alpha绝对误差为.0739298984/.4565928876。逐帧数值、最坏点与全部原始二进制保留，不据局部通过宣称最终画质完成。

一次NVIDIA Lovelace原生组12.112秒完成44数值+4视觉帧、16空间生产fragment控制、10 Alpha控制、6既有fragment控制及10数学控制。64稳定帧全fixture共512 renderpass/64submit，资源创建与completion wait增量0；candidate实际repair身份故障使两history均43不推进，恢复各44，最终台账0、真实Worker关闭。产品自身仍3个云pass。CPU12项新执行，其余17项按编译字节复用；并行model shader变更后重做strict4/隔离三入口，29项CPU入口字节均可复用。正式473产物+metadata保持；未发布Worker。

图像来自512×288 GPU附件，canvas仍16×16，2560×1440只记录主屏身份。实际查看三策略图及边缘放大，薄遮挡线保留，相对full仍有细节平滑差异；不是主屏或时间稳定性验收。证据：[交付](../.ai/subagents_tasks/2026-11-16/cloud-spatial-current/delivery.md)、[定量](../.ai/subagents_tasks/2026-11-16/cloud-spatial-current/runs/2026-11-16T07-23-50-838Z-native/quantitative.json)、[图像](../.ai/subagents_tasks/2026-11-16/cloud-spatial-current/runs/2026-11-16T07-23-50-838Z-native/visual-comparison.png)。

## 2026-11-16：Alpha历史后续修正（上一阶段）

**本批已知Alpha硬回退回归的局部门禁通过；整体云时域画质和性能仍未验收。正式dist/Worker未替换，普通Viewer云/TAA共存未接入。**

当前策略取消“Alpha越界则丢弃整RGBA”。在原3×3低分辨率取样中，累计所有未截断完整射线的Alpha sum/square/count，完整空射线Alpha0也计入，不按代表front相近筛选。有效历史Alpha独立约束到现有gamma=2的moment区间与物理[0,1]；RGB始终保留原frozen helper，包括历史拒绝后的current fallback。历史取样返回显式valid，只有Alpha在invalid时直接保持current.a。没有增加参数、纹理读取、pass、submit、wait、全尺寸目标或稳定资源分配；416B参数ABI不变。

48帧真实GPU对照中，候选RGB与匹配exact repair的“无独立Alpha约束”基线逐位差0；原基线仍保留旧helper的四通道输出，并非Alpha从不参与原四通道裁剪。4012次截断目标RGB/Alpha/front仍对same-slice冻结full精确差0，693次数值fresh观察同样保持。44个数值帧及4个512×288附件帧、10个新Alpha生产fragment控制、10个helper控制、6个既有fragment控制和64个稳定accepted帧通过原冻结门槛。

| 已知回归场景/未截断区域 | 无独立Alpha约束 | 上轮硬拒绝 | 当前候选 |
| --- | ---: | ---: | ---: |
| thin-inside-phase-4 RGB MAE | .0235278511 | .0286428367 | .0235278511 |
| 同帧Alpha MAE | .0226460862 | .0258058903 | .0207579310 |
| thin-inside-phase-13 RGB MAE | .0188235466 | .0215341738 | .0188235466 |
| 同帧Alpha MAE | .0223841382 | .0203201527 | .0194694224 |

### 仍保留的不利值

Alpha并非全相位单调改善。以下7个场景的未截断Alpha MAE仍高于无独立Alpha约束基线：

| 场景 | 基线 | 当前候选 |
| --- | ---: | ---: |
| untruncated-phase-3 | .1515589936 | .1515607645 |
| untruncated-phase-4 | .1065529913 | .1116219305（约+4.76%） |
| untruncated-phase-12 | .1452888453 | .1453044324 |
| untruncated-phase-13 | .0798161682 | .0798708741 |
| thin-inside-phase-2 | .0267549172 | .0272363628 |
| thin-inside-phase-6 | .0166190823 | .0192869062（约+16.05%） |
| thin-inside-phase-7 | .0229310599 | .0233540498 |

主审对同一保存序列的离线描述性分析也未支持整体降噪结论：含冷首帧的inside组Alpha平均时间std，full约.0043997，候选.0590456，原基线.0586115；16个full相位均值不是收敛真值，不能用它替换原门槛。thin组有有限局部改善，不能反推所有单帧MAE上升都是降噪。above-earth-complete-history Alpha MAE仍.17154839，空间重建偏差明显。

### 验证与范围

首组48帧捕获完成，但整RGBA历史拒绝早退绕过旧RGB fallback clip，7个RGB比较失败、最大.0002475083，原报告与budget保留。小方差FP32下原RGB helper未必保持current恒等，因此修正为RGB始终原helper、valid只控制scalar Alpha裁剪。主审另签独立修正预算，12.487秒完成48帧，原门槛全部通过，没有清零旧预算或放宽判据。没有启动额外诊断GPU。

真实outlier控制中，一个Alpha1+八个0：有效历史受.73965043上界约束；complete0或front失配则Alpha1保持。空云/front=-1、内容reset、透明度变化、截断tap排除及恢复通过。三策略故障phase43/43/43不推进，恢复44/44/44；稳定64帧全fixture704 renderpasses/64 submits（含三策略各3云pass、opaque与Backend），资源创建与completion wait增量0，最终资源台账0、真实Worker关闭。候选自身仍3云pass，不将fixture总数当产品成本或FPS。

图像为512×288 GPU附件读回及16×16原样数值图的明确放大，Backend canvas仍16×16，主屏物理尺寸2560×1440仅记录身份。full参考为冻结原积分核并对齐STBN slice。并行模型uniform优化的公共依赖经过重验，所有策略共用同一共同版本，未回退他人修改。

后续仍须独立处理current颜色与closest代表front混用：冻结fork的currentColor取目标low坐标，closest只指导重投影；MapZeta目前还把closest颜色作为current。本批没有顺带改RGB空间取样，也不宣称全云、普通Viewer/HDR、主屏长期性能、AMD或正式发布通过。

证据：[本轮交付](../.ai/subagents_tasks/2026-11-16/cloud-alpha-history/delivery.md)、[主审记录](../.ai/subagents_tasks/2026-11-16/cloud-alpha-history/review.md)、[逐场景指标](../.ai/subagents_tasks/2026-11-16/cloud-alpha-history/runs/2026-11-16T04-47-32-611Z-native/quantitative.json)、[四策略图像](../.ai/subagents_tasks/2026-11-16/cloud-alpha-history/runs/2026-11-16T04-47-32-611Z-native/visual-comparison.png)。

## 2026-11-16首批历史：独立云质量修复候选

以下记录冻结旧硬拒绝策略及其失败，当前策略以上述后续修正为准。

**本批截断目标射线修复通过；Alpha历史admission功能通过，但整体画质收益不单调，云整体画质和性能仍未通过。源码候选保留，正式dist/Worker未发布，普通Viewer的cloud/AA限制保持。**

以下不利结果与改进一并保留，不能只看全图平均：

| 未截断区域 | 冻结旧版 | 当前候选 | 说明 |
| --- | ---: | ---: | --- |
| thin-inside-phase-4 RGB MAE | 0.02352785 | 0.02864284 | 恶化约21.74% |
| 同一帧Alpha MAE | 0.02264609 | 0.02580589 | 恶化约13.95% |
| thin-inside-phase-13 RGB MAE | 0.01882355 | 0.02153417 | 局部回归保留 |
| visual-stopped-thin RGB MAE | 0.00146154 | 0.00150331 | 512×288附件未截断区域恶化约2.86% |
| above-earth-complete-history Alpha MAE | 0.17439138 | 0.17114294 | 仍有明显重建误差，最大0.46572027 |

### 实际改动

- 原low Bayer march → resolve后，增加同encoder的选择性repair raster pass。仅非fresh且当前`cloudSceneRay`判定截断的目标重新调用原`cloudEvaluateLayerForRay`，沿用原密度、光照、空气积分和当帧STBN slice。其余片元discard，load/store保留resolve；截断complete继续0。新增1个pass、0个submit、0次completion wait、0张全尺寸纹理。最坏截断覆盖接近全分辨率march，不能推断16倍收益。
- Alpha使用五个有效重建current样本（无有效邻居时回退current）的[min,max]做历史admission；越界返回current整RGBA，接纳时RGB保留frozen moment clip、Alpha保留原history.a。不独立clamp后遗留旧辐射，不按Alpha比例缩放已积分RGB；合成仍为`L + background*(1-alpha)`。
- 旧frozen数学helper保留，8个真实GPU控制与frozen oracle最大差0；同RGB/异Alpha红例由旧Alpha1变为候选current Alpha0。该规则验证了信号选择功能，不能作为Alpha整体画质改善的证明。

### 本批实测

NVIDIA Lovelace独立修正组14.173秒完成44个小尺寸数值帧、4个512×288视觉附件帧、6个生产resolve片元控制及64个稳定accepted提交。4012次截断像素观察的RGB/Alpha/front对same-slice冻结full参考均精确差0；693次小尺寸fresh像素观察同样精确差0。原本完全遮挡的零信号、shell end±ULP及covered orthographic far depth0保留。实际`resolveTarget`与生产`cloudSceneRay`分类逐像素一致，截断GPU合成的显示PNG差0。

视觉来源为真实GPU附件二进制读回，附件512×288，Backend canvas drawingBuffer始终16×16；主屏物理尺寸2560×1440只记录身份。三变体图和局部放大可辨薄边错色修复，不能称主屏画质、呈现分辨率或性能验收。

64帧稳定窗同时执行旧版2个云pass及候选3个云pass；加opaque与Backend pass合计448个render pass/64次submit。纹理、view、bind group、buffer、render pipeline创建与completion wait增量均0。第三repair draw失败不推进，恢复后推进一次，真实提交后的observer异常仍推进；取消替换和最终资源台账0，真实Worker关闭，非预期GPU错误0。29项受影响CPU、四strict、隔离三入口构建通过。

候选9张history/低分辨率目标在2560×1440的理论数据量仍152.93MiB；repair token新增160B view与16B phase uniform buffer、两个cache bind group及一个empty bind group。稳定帧参数有效载荷按416B resolve+两份16B phase推导为448B；本原生组未单独统计queue写入总字节，不能将该推导值称为实际驱动上传量。设备实际授予4 groups、16 sampled textures/stage、12 uniforms/stage、8 MRT及32B/sample；repair使用4 groups、12 sampled textures、7 uniforms、3 MRT/21B。

首次组因新夹具给旧几何探针接错拆分文件而在采集前失败，11.354秒后关闭，0图像，预算保留failed-terminal；离线改为冻结`cloudGeometryMath`并验证唯一目标函数后，主审批准独立修正预算，最终completed。未清零或覆盖首次预算，未修改产品来绕过该失败。

证据：[本任务交付](../.ai/subagents_tasks/2026-11-16/cloud-temporal-quality/delivery.md)、[定量结果](../.ai/subagents_tasks/2026-11-16/cloud-temporal-quality/runs/2026-11-16T03-40-14-877Z-native/quantitative.json)、[视觉对照](../.ai/subagents_tasks/2026-11-16/cloud-temporal-quality/runs/2026-11-16T03-40-14-877Z-native/visual-comparison.png)。未完成：未截断空间重建整体质量、主屏/长期/移动设备性能、普通Viewer云与场景TAA共存、B组合和正式发布；不进入性能优化。

## 2026-11-15及之前历史记录

2026-11-15当前状态：**冻结NVIDIA云时域组件的22回归/42时域场景/6片元控制/64稳定提交功能门禁已通过**；普通Viewer与场景TAA共存、最终画质和主屏性能仍未验收。恢复过程中先修复fixture向冻结错误对象写evidence的遮蔽，再拿到真实WGSL保留字target编译错误；生产resolve及测试probe仅局部改名targetSurface。该WGSL在11月14日冻结版本、TS规范化之前、本次修复之前SHA相同，因此不是TS规范化回归。AMD前置精度失败仍保留。正式dist/Worker未替换。详见[本次根因与验收](../.ai/subagents_tasks/2026-11-15/cloud-nvidia-temporal-acceptance/runs/20261115-wgsl-keyword-fix/result.md)。

2026-11-13历史阶段：**独立云信号及全分辨率重合成组件验收通过，当时云时域重建仍未实现。**

## 历史完成度与指标（2026-11-15）

此处只描述体积云及其时域优化，不把原有无云场景的帧率当作开启云之后的结果。

| 项目 | 实际状态 |
| --- | --- |
| 普通Viewer基础云、地面云影、Cesium/UE HDR | 保存的NVIDIA版本已通过功能验收；不是稳态性能或最终画质通过 |
| 独立云颜色/opacity/front与全分辨率重合成 | NVIDIA 22案例通过，22,912颜色分量与5,728前沿逐值差0 |
| Bayer低分辨率步进与云专用history/resolve | NV冻结组件42场景/6片元控制/64稳定提交通过；当前生产类与夹具相关CPU20项通过，普通Viewer未接入 |
| 云时域和现有场景TAA共存 | 未接入普通Viewer，入口仍要求云使用AA off |
| 有限空气段查询归属到大气模块 | 方案明确，尚未完成迁移；当前64步积分保留 |
| 主屏时域画质、性能与正式Worker固化 | 未验收、未固化 |
| AMD高低位兼容候选 | 单独保存，按用户要求暂缓；不影响当前NV优先顺序 |

### 效果方面

现有验收证明基础物理颜色、云影、深度遮挡、全分辨率拆分/重合成正确；不能证明时域输出已经改善噪声、拖影或闪烁。原完整路径仍是固定STBN、AA off。新候选的薄遮挡处理借用邻居积分，有高估或低估目标光程的可能，须保留移动、反遮挡、云内地物与细小遮挡物的真实图像验收。

### 性能方面

下表是2026-11-13保存的2560×1440全分辨率云Pass诊断，**不是新时域版本实测**：

| 指标 | 云下 | 云上 |
| --- | ---: | ---: |
| 完整云色彩Pass平均GPU时间 | 27.537ms | 38.079ms |
| 首/末基线p95 | 29.819/29.295ms | 39.191/39.256ms |
| 去空气段的条件差值 | 7.556ms（27.44%） | 8.787ms（23.08%） |
| 去次级光照组的条件差值 | 16.010ms（58.14%） | 16.424ms（43.13%） |
| 仅留主步进的诊断变体GPU时间 | 2.528ms | 10.295ms |

消融变体改变画质，仅解释成本；条件差值不是可直接相加的互斥分项。主机窗口GPU样本多数100%，短窗口/硬件查询不构成长期负载统计。普通Viewer曾有8帧短窗46.78提交FPS，场景/测量方式不同，不能与本表互相代换或当作当前稳定FPS。

新候选只把步进像素降到约1/16，最终重建仍完整分辨率；不能直接推断16倍FPS。240FPS整帧时间预算约4.17ms，云上仅主步进诊断仍超过此值，因此时域方案的总收益必须实测。

候选在2560×1440下自有9张信号/history纹理的理论数据量为152.93MiB；稳定新增参数上传432B/2次每帧，均为当前实现/描述符台账。它们不是驱动物理显存、整场景内存、CPU占用或GPU占用实测。新候选当前没有可报告的FPS、p95/p99、长尾、GC和稳定GPU利用率。

### 2026-11-15执行顺序

最新成功证据为 `artifacts/migration/cloudNvidiaTemporal/run-2026-11-15T12-42-37-866Z/`。此前两组失败保持，三个独立授权组均已消耗，停止追加。接下来推进[时域信号分类](temporalSignalClassification.md)中的独立history/HDR组合和画质验证；不重跑已完成的小尺寸组件门禁。稳定64帧窗口仅3×2，不能当主屏性能；保留alphaMAE最大约0.2043与单RGB分量最大差约0.1492的质量观察，未设置或宣布画质通过线。下面的pending/未运行条目是前次执行计划和历史范围，以上述最新实测为准。

2026-11-15恢复组证据：`artifacts/migration/cloudNvidiaTemporal/run-2026-11-15T11-58-32-119Z/`；修复与下一组边界见 `.ai/subagents_tasks/2026-11-15/cloud-nvidia-temporal-acceptance/runs/20261115-native-resume/outcome.md`。用户已批准累计磁盘2GiB；上一组一次启动额度已消耗，修复候选的下一组仍pending，不能自动重跑。候选保留原901项依赖，仅修fixture错误消息；本次不是普通Viewer/新公共Buffer Backend的验收。以下原计划的门槛保持，不能将准备完成与GPU通过混同。

先完成NVIDIA专用测试入口，初始化核对实际适配器并绑定对应负载监测；之后以新明确额度运行22案例回归、42时域场景、6片元控制和64稳定新提交。通过后再接普通Viewer两种HDR×Off/TAA组合，最后在主屏2560×1440测静止/移动画质与性能。测试使用冻结候选，不混入暂缓的cloudPrecision算术候选。新NV入口任务位于`.ai/subagents_tasks/2026-11-15/cloud-nvidia-temporal-acceptance/`，本轮准备阶段没有GPU启动额度。

以下章节保留第一阶段实现与验收的详细历史。

## 已实现的私有渲染接口

`src/render/features/volume/clouds/CloudViewPass.ts` 的 `CloudViewOptions.output` 可在准备时选择 `composite`（默认）或 `layer`。它不是Viewer公开配置，普通云入口的行为不变。

默认模式仍以原单个云Pass输出完整HDR颜色。layer模式使用同一生产求值函数，通过MRT输出：

| 附件 | 格式 | 含义 |
| --- | --- | --- |
| color | rgba32float | RGB为`(Lc*Tair + Lair*opacity)*preparedColorScale`，A为原opacity；不含背景 |
| front | r32float | 相机射线起点到云加权代表前沿的mapped米；不是raw depth、view-Z或第一个非零密度点 |

无可见云贡献输出color全0、front=-1；合法0米前沿不作为无效值。颜色不是再乘一次opacity的普通直通颜色，组合时应保持`cloudRGB + backgroundRGB*(1-opacity)`，alpha同样按原over公式组合。

调用者创建并持有匹配extent的输出纹理，`CloudScenePass.encode(encoder, token, colorView, frontView)`沿用原Scene事务。CloudView只在本次encode借用附件；成功/异常/退休均清空引用。默认模式没有新增原生Pass或目标纹理；新layer模式布局和fragment入口在准备期确定，稳定帧不重新创建资源或检查配置。

本阶段保留全分辨率、固定STBN slice0、原密度/主次级步进/光照/BSM/64步空气积分与曝光。WGSL共同函数为`cloudEvaluateLayer`，两个真实入口分别做完整合成和独立层输出。未来云history将消费这一信号，但目前没有历史累积或低分辨率能力。

## 验收结果与边界

CPU27/27、四strict、隔离三入口构建通过；主审另跑8项相关CPU测试通过。实际原生22个组件场景覆盖云下/内/上/轨道、遮挡、零云、月光、BSM、背景alpha、曝光/lux、正交far0与生命周期。

22,912个颜色分量：修改后的默认完整输出、layer重合成都与修改前冻结原版逐值相同；5,728个前沿值与冻结GPU求值的代表距离逐值相同。非零云像素3,760个，空贡献像素1,968个。32个稳定帧真实draw/submit继续，无新增纹理/view/group/uniform上传。最终纹理/buffer/registry台账归零、真实Worker关闭、非预期GPU错误0，三张组件呈现对照PNG差0。

数值fixture为16×16及24×12，组件canvas为16×16（CSS展示512×512）。它验证实际GPU组件，**不是主屏最终云画质或性能结果**。未采集性能FPS、pass时长、长尾和GC，不能把此重构称为性能提升。

首轮因新增测试夹具非法复用auto pipeline布局失败，未绘制云；只修新夹具为各pipeline使用自身绑定组，CPU红→绿，再用总两次中的剩余一次完成原生验收。失败与原门限均保留。普通三入口存在外部Nanite/资源代码并行修改，验收绑定保存的执行版本，不声称当前全部工程已回归通过。

证据：`artifacts/migration/cloudTemporal/native/2026-11-13T05-52-51-988Z/`。主审：[review.md](../.ai/subagents_tasks/2026-11-13/cloud-temporal-reconstruction/review.md)。失败：同native目录下`2026-11-13T05-00-34-725Z/`。

## 2026-11-13当时待完成

1. 4×4 Bayer交错采样、1/16像素march与STBN时间轮换。
2. 云专用历史/重投影/拒绝与完整输出重建；云历史与场景TAA历史分离。
3. MapZeta大气有限段RGB亮度/透射查询归属调整，先不改变积分算法。
4. 普通Viewer的Cesium/UE与云时域/场景TAA集成，主屏短性能与移动/反遮挡画质验收。

新的原生测试需另行确定有界预算，当前2/2已关闭。公开云配置仍遵循[当前云接入限制](cloudSceneIntegration.md)，不要仅移除AA入口限制：现有全场景TAA绑定commonHDR，会绕过当前独立cloudHDR输出。既定方向是在保留无云场景history的同时，把独立重建云层在线性HDR下组合后送入显示变换。
