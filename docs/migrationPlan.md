# 已验收功能迁移计划

**2026-11-08 原生命令对象/短呈现链定位：** 固定两Scene已结束，产品未改。静止721帧实际四个render pass为地表/公共HDR/TAA解析/UE最终输出，另一个compute为大气；普通纹理/view/bind group/buffer和新bundle均0/帧，未查到稳定重复录制。完整正式Worker静止20秒239.45FPS、native rAF p95/p99=4.234/4.434ms、最大15.42ms、≥25/50均0。同一display_trace_id验证了GPU线程WebGPU命令CPU工作阻挡交换约20ms、pending=limit=1、ACK后Source/Worker恢复，与准确Chromium源码一致；不是原83.4/70.5ms的同次归因。移动40秒trace丢事件，整轮仍failed，未追加采样；3秒快速移动普查保存了单记录间隔228次工厂调用及不同间隔的92pass/12submit/66bundle/245destroy峰值，尚不能称为冗余或原大停顿根因。见[具体结果及边界](acceptance/nativeRetirementShort.md)。综合性能M14.5仍开放。

**2026-11-07 收尾最新结算：功能迁移和当前SDK独立交付已完成，综合性能未全过。** 当前包经真实pack/独立离线安装/types/默认Worker/XYS/模型/resize/正常关闭通过，见[交付说明](../artifacts/migration/finalMigrationClosure/delivery.md)。当前20层UE HDR＋TAA＋standard/LOD18，主屏2560×1440：加载126.885s未达25s；就绪静止239.55FPS、最大49.4ms、≥25/50为2/0；600秒移动238.96FPS、最大83.4ms、11/2，未达移动最大<60ms。恢复/资源0/两Worker关闭/0错误通过。83.4ms内14段CppGC清扫wall78.388ms、thread CPU74.819ms；紧随的70.5ms没有同线程GC，GC-only证据不能判GPU/Viz因果。1360成功HTTP/1.1请求经6连接、最后传输至观察结束207ms，加载等待主要在当前传输链路。一次补充正式Worker原生诊断就绪超时，未取得trace，保留失败且不自动重跑。所有预算终止，产品未改；具体结果和剩余证据边界见[收尾报告](../artifacts/migration/finalMigrationClosure/results.md)。100层既有完整长测复用，不追加；M14.5仍开放。下文为按各自时间/源码记录的历史，不能用旧待办覆盖本段当前状态。

**2026-11-05 当前版本性能结算（部分通过）：** 20/100 层各一次，不重跑。20 层（Esri LOD18、UE HDR/TAA/大气）：加载 118.5 s 未达标，原因是网络比 11-03 慢约 2.1 倍（代理 HTTP/1.1、6～8 条连接、服务器响应 p50 446 ms），加载期渲染仍 239.5 FPS；静止 239.59 FPS 通过；移动 238.96 FPS 通过，最大 97.3 ms（≥25/50 为 27/10）未达 <60 ms，帧 CPU 1.00 ms、GPU 均 41.7%（11-03 为 186.3 FPS、最大 283 ms、75/21、3.43 ms、59%）。100 层：加载 29.1 s（11-04 为 56.2 s）未达 <25 s；静止 239.96 FPS、最大 10.6 ms 通过；移动到 446 s 时一张瓦片遇到代理连接关闭，产品把单瓦片失败升级为整层失败（ImageryLayerCollection._collectMaterial→_fail），测试终止，失败前 239.47 FPS、最大 60.5 ms、≥25/50 为 10/2、GPU 均 36.3%。新发现缺陷：单瓦片网络失败不应使整层失效（Cesium 只标记该瓦片并上报，可重试），待批准修复。见 artifacts/migration/currentPerformanceSettlement/twentyResults.md、hundredResults.md。M14.5仍开放。

**2026-11-05 影像数组 Page→Bank 改名（通过）：** 只改名、不改行为，避免与 WebGPU 纹理数组层数概念混淆。ImageryTextureArrayPool.ts 中 ImageryArrayPage/pages/page/_createPage/pageTargetBytes 等统一改为 Bank（ImageryArrayBank、statistics.banks、residency.bank、bankTargetBytes），错误文案改为“Imagery bank budget”；四个 imagerySurface*Fragment.wgsl 的 imageryPage0/1 改为 imageryBank0/1；ImagerySurfaceDraw、ImageryMaterialSlots、ImageryTextureLoader、SceneCacheProtocol、NaturalEnvironment 同步注释与标识符。UniformPageSet 是另一概念，未改。冻结的参考着色器和历史产物未改，单测比对前把 imageryPage0/1 映射为 imageryBank0/1 并注明原因。相关单测、浏览器测试工作线程与 4 个验收工具同步改名，publicApi.md 补充“一个 Bank = 一张原生 2d-array 纹理及其视图和采样器”。类型检查通过、构建通过（3 入口、467 源文件）、单测 1821/1821 通过；纯改名未跑浏览器门禁。M14.5仍开放。

**2026-11-05 预合成扩展到HDR/UE/光照/TAA（通过）：** 最终补跑（normalRerun）TAA→切回常规全程完成：TAA每瓦片1次、GPU合计1.34ms、240Hz；切回常规仍每瓦片1次、GPU 0.29ms，FP16合成释放并重建8位（80.3→40.1MB）；两个Worker正常关闭，纹理/缓冲/登记/请求全部归零，0错误。六种颜色状态全部通过。见artifacts/migration/imageryCompositeColorPaths/normalRerun/results.md。以下为过程记录—— 每种颜色模式绘制自己的瓦片合成图（gamma/UE/光照用FP16，gamma变化原地重合成，光照在显示阶段计算，TAA复用原始合成图）。100层down3000一次运行：常规/Cesium HDR/UE HDR每瓦片1次绘制，地表GPU 0.30/0.23/0.22ms，240Hz，合成失败0、错误0；切HDR后8位合成图释放、FP16显存80MB。自然光照阶段因测试脚本等待状态写错（应为ready）超时；补跑一次（remaining）自然光照通过：每瓦片1次绘制，GPU合计0.91ms（前向0.24/HDR合成0.54/显示0.13），240Hz，合成失败0、错误0。TAA阶段截图正常、状态ready，但GPU计时钩子只复制一次通道描述，TAA把颜色附件换成3个后旧副本不匹配而报错（测试工具缺陷，产品未改），已修正两个计时钩子；TAA与回到常规待批准后重跑一次。再补跑一次（taaRerun）：TAA每瓦片1次绘制、0错误、240Hz，GPU合计1.36ms（TAA解析0.59）；收尾检查因TAA抖动投影矩阵与快照严格相等不符误报（其余完全一致），脚本已改为TAA阶段排除抖动矩阵；切回常规与资源释放仍未测。单测1821通过；测试内存超限原因（断言差异展开渲染对象图+31进程并行）已修复并加限制。见artifacts/migration/imageryCompositeColorPaths/results.md。M14.5仍开放。

**2026-11-05 首次合成延迟（通过）：** 合成管线各容量并行编译，瓦片发布时合成与原批次管线也并行准备（只改ImagerySurfaceDraw.ts）。100层四机位一次运行：首次合成请求→提交最大707.6→28.2ms（门槛100ms），绘制数72/70/98/158不变，240Hz，合成失败0、错误0，1821测试通过。地表GPU旁证两升两降、本改动不涉及稳定绘制，未判定。见artifacts/migration/imageryCompositeLatency/results.md。预合成剩余未达项：HDR色彩档/UE/TAA仍走原批次。M14.5仍开放。

**2026-11-05 影像合成目标复用池（保留）：** 预合成的瓦片纹理连同视图、绑定组和mip命令一起按尺寸放进空闲池（空闲上限32MiB），瓦片退场后被新瓦片复用，不再每次新建再销毁。1821测试通过。100层同时段配对（按用户要求只跑一对）：移动期每秒新建纹理/视图/绑定组 16.8/158/149→9.5/85/83，最大间隔83.6→21.8ms，≥25/≥50ms 10/1→0/0，场景线程每帧CPU 0.49→0.39ms，浏览器CPU 72%→60%，FPS均约239.7，0错误。合成目标新建约8.3/s→0.9/s；剩余约9.5/s纹理来自影像数组和下载纹理，不属本项；放大空闲上限最多再省约0.9/s，不做。单对样本，属方向性证据。第二轮因浏览器被关闭失败、未重跑。见artifacts/migration/imageryCompositeTargets/pairedAblation/results.md。M14.5仍开放。

**2026-11-04 影像按瓦片预合成（保留）：** 每瓦片所有影像层在GPU上一次合成到该瓦片纹理，屏幕每瓦片只画1次。100层四机位地表GPU 2.87/6.19/7.34/5.66→0.13/0.25/0.15/0.31ms，每帧绘制→72/70/98/158，全部240Hz，CPU下降，PSNR≥40.8dB，合成显存46MB，1817测试通过。未达：首次合成延迟707.6ms（门槛100ms）；HDR色彩档/UE/TAA仍走原批次。20层复测通过（绘制=瓦片×2，地表GPU≤0.81ms，240Hz，0失败）。100层移动110.6→239.5FPS、最大55.4ms、≥25ms 230→13；加载56.2s因网络响应慢3.5倍未达标；剩余停顿多与回收重叠。见[结果](acceptance/imageryTilePrecomposite.md)。M14.5仍开放。

**2026-11-04 100层全部不透明（用户要求，非验收）：** 产品不变，四机位地表GPU 0.62/0.89/0.80/0.75ms（半透明2.92/6.24/7.39/5.72），每帧绘制712/70/118/163，均240Hz、整卡GPU均值36%。开销主因是每瓦片多层叠加绘制，不是透明度计算或纹理创建。见artifacts/migration/imageryAllOpaque/results.md。M14.5仍开放。

**2026-11-04 100层最上层恢复半透明复测（用户要求，非验收）：** 当前代码（与561文件基线一致）四机位地表GPU 2.92/6.24/7.39/5.72ms，每帧绘制2468/1787/3109/2989，与回滚前基线差≤6%；三个近景超240Hz预算，实测约134–160FPS，整卡GPU均值81%。顶层不透明时的0.33–0.85ms仅来自遮挡跳过。见artifacts/migration/imageryTransparentTopRecheck/results.md。M14.5仍开放。

**2026-11-03 影像队列按瓦片预留候选：** 100层四机位实测每帧批数2507/1643/3334/3023→48/35/449/870，但地表GPU 3.09/6.24/7.73/5.81→2.83/6.54/7.46/5.82ms，3000/1000km未达各降10%门槛，且队列增至10个；按冻结计划回滚，产品与561文件基线一致、1814测试通过。结论：合批把整瓦片重画换成了逐像素循环约200条目，总工作量不变；降GPU需减少每像素条目（按瓦片预合成）。见[结果](acceptance/imageryQueuePlacement.md)。M14.5仍开放。

**2026-11-03 最上层不透明的100层诊断（用户要求，非验收）：** 产品代码不变，只把第100层改为不透明卫星影像。近景每帧绘制1678–3383次降到70–158次，GPU地表pass 5.9–7.8ms降到0.33–0.85ms，四视角均240Hz；远景极区瓦片因墨卡托不覆盖仍画全部层。首次运行出现2层失败未复现，原因待查。见artifacts/migration/imageryTopOpaque/results.md。原场景仍需纹理页按层分段；M14.5仍未通过。

**2026-11-03 遮挡跳过为0排查（非缺陷）：** 100层场景仅最底层不透明、其余alpha0.08，精确证明下无可跳层，开1/510近似也只跳约10%；GPU主因仍是同瓦片相邻图层交错分布于4–7个纹理页导致每瓦片约45次绘制。用户否决每批绑定4页；下一步待定纹理页按图层分配方案。见artifacts/migration/imageryGpuBreakdown/results.md。M14.5仍未通过。

**2026-11-03 100 层影像 GPU 拆分（非验收）：** 着色器消融显示主因是每个瓦片被拆成约 30–65 次整瓦片绘制（每批仅 2 个纹理页），纹理采样仅占 10%–15%；遮挡跳过为 0。结果见 artifacts/migration/imageryGpuBreakdown/results.md。M14.5 仍未通过。

**2026-11-03 渲染性能复测第二轮（未通过）：** 收敛修复后按冻结预算各跑一次 20/100 层，均完成、0 错误。100 层移动整卡 GPU 99.2%→67.4%，瓶颈转为 CPU：每帧 CPU 1.03→5.85 ms，移动 110.6 FPS（上轮 166.75），≥25 ms 230 次；20 层初始化 56.2 s（上轮 76.3 s，主要因请求变少），移动 186.3 FPS、最大间隔 283 ms。测试期间外部程序平均占 3 个以上核，但静止期 CPU 只小幅上升，主要归因仍指向产品代码；具体热点待场景线程 CPU 采样确认。记录：docs/acceptance/rendererPerformanceRound2.md。M14.5 仍未通过。

**2026-11-03 区域外跳过真实四机位复测已拒绝：** 收敛修复后重测，四机位全部收敛、错误0；GPU均值orbit18000/down3000/down1000/oblique300 为 2.87/6.01/6.67/5.87ms（基线2.52/6.18/7.31/5.84），两个关键机位只降2.7%/8.7%，未达≥10%预设线，原Shader已恢复，561文件与修复基线一致，1814/1814。见[结果](acceptance/imageryViewSkip.md)。M14.5仍开放。

**2026-11-03 影像收敛卡死修复：** 根因是绑定组逐个校验往返（加载期 p95 1.68 s）叠加影像发布全局单飞，导致 down3000 间歇性不收敛；createBindGroup 改为直接创建，四机位全部收敛，npm test 1814/1814，原生影像绘制门禁通过。见[收敛修复](acceptance/imageryConvergence.md)。M14.5仍开放。

**2026-11-03 100层四机位GPU诊断与页亲和候选：** 真实主屏四机位只测量：GPU几乎全部在地表影像pass，18000/3000/1000km与300km斜视分别2.87/6.02/7.28/5.71ms（240Hz预算4.17ms）；每瓦片150–233个关联但只有约20个唯一来源，批多为2–5条，主因是逐像素循环乘整瓦片重复混合而非批数。首次运行因诊断断言过时在测量前失败，已修断言换新预算。见[四机位诊断](acceptance/imageryViewWorkload.md)。随后的页亲和放置候选批数未降（2355→2454）且3000km未收敛，已拒绝并回滚，产品与561文件基线一致、1814测试通过，见[亲和结果](acceptance/imageryPageAffinity.md)。M14.5仍开放，整体目标active。

**2026-11-03显式mip级别区域外跳过已拒绝并恢复：** 只改主影像Shader：不覆盖像素的关联直接跳过，覆盖时用循环前一次导数求mip级别取样。画质通过（最大差1），但512quad 2批慢17.5%、101批快23.7%，未达两case均≥10%的预设线，原Shader已恢复、三入口重建、561产品文件与冻结基线一致。与此前imageryZeroContribution规律相同：长循环中逐像素跳过更慢、拆成多小批时更快。见[结果](acceptance/imageryExplicitLod.md)。M14.5仍开放，整体目标active。

**2026-11-03逐瓦片不透明证明与按层覆盖（用户要求）：** 不再把所有影像瓦片都当半透明：只有同一图层在该瓦片内的全部连续关联都已就绪、显示，并由声明或图片编码头（JPEG、无alpha/tRNS的PNG、可证明的WebP）证明不透明，且并集到达原严格外边界、面积和≥1−1e-9时，该层才算完全覆盖；透射率逐层相乘，跳过点总在图层边界。Scene v24/Resource v10新增快照字段，透射截断`imageryTransmittanceCutoff`默认0（行为不变，需显式开启）。1814CPU/typecheck/三入口构建/imageryOcclusion门禁通过；外边界放宽的首版曾破坏原严格边界夹具，已改回。主屏100层（顶层alpha1、其余0.08）开1/510：8400贴片跳过864，静止154/161→172/178FPS、移动162/182→173/184FPS，GPU44–56%，开/关像素最大差1/255；20层无跳过、约239FPS不变。只跳过约10%是因World_Boundaries_and_Places为带alpha PNG且墨卡托极区无上层覆盖。见[遮挡验收](acceptance/imageryOcclusion.md)与`artifacts/migration/imageryTransmittanceCutoff/runs/`。这是诊断对比，不是完整性能验收；M14.5仍开放，整体目标active。

**2026-11-02执行顺序更新（用户指定）：** 先补齐源码审计确认的旧优化机制，逐项做功能、兼容性和生命周期验收；全部迁完再统一对比20/100层性能。容量分档、即时唤醒此前试验结果及失败保持不变，旧预算不重开，本阶段不因功能通过宣称性能通过。范围、源码基线和五个切片见 `artifacts/migration/legacyOptimizationMigration/plan.md`。M14.5仍开放，普通分发与开发候选分开保留，Scene Worker权威不变。

**2026-11-02驻留诊断/几何覆盖离线核对：** 单Scene100层诊断在就绪后因探针误拒合法presentation记录失败，529次事件/529来源的聚合计数保留，完整事件流及GPU窗口未取得；预算终止、工具已修但未重跑。单纯页亲和在旧页已满且无空洞时不能改善放置。另用真实Resource生产器＋保存矩形做离线索引计数，保留一圈相邻三角形仍可少14.24%、该tile仅2个部分索引形状/4620字节；不是GPU收益或产品通过。见[全部证据与缺口](acceptance/imageryResidencyAllocation.md)。产品492/普通460源40输出/私有包不变，M14.5继续；下一因素先冻结原色几何覆盖方案与真实质量/生命周期验证，保持完整Scene Worker权威。

**2026-11-02影像预乘算术候选已结算：** 原surface断言及全图两级质量门槛通过，但512quad两批/101批GPU均值降低2.85%/-29.53%，未达原预设线，唯一Shader修改已撤回并重建。492产品/core、460源/40普通输出和私有包一致，只有M14.5开放。见[完整结果及实际取样复用边界](acceptance/imageryPremultiplied.md)：保存的单瓦片300关联虽只有30取样身份，但分布于120draw且draw内重复为0，不能盲加fragment缓存。下一项先查页面驻留/二页分批成本；未开启新预算或改产品所有权。

**2026-11-02八相位大气缓存已拒绝并回滚：** [功能与GPU成本结果](acceptance/atmospherePhaseCache.md)显示原相位像素完全相同，但标准档额外130MiB未换来预设收益：Cesium/UE静止GPU均值降低-9.73%/1.70%。恢复492产品/core，1763CPU/strict4/普通三入口新执行通过，460源/40普通输出及已验收私有SDK/core身份一致。候选与依赖夹具同盘归档，保留所有原失败；全部本轮预算终止。Scene Worker独占Scene/Camera/LOD/GPU/Shader/HDR/TAA/原生rAF/submit及资源直连的边界保持，只有M14.5综合性能未通过。

**2026-11-02 TAA大气投影对照已结算：** 真实四Scene确认四组合静止AP32→0、移动8→8，但重置历史首帧输出仍超原两级门槛（UE正交最大253），11个候选产品文件已全部撤回，三入口重建/strict4/完整1763CPU通过。见[结果、干扰边界与原始失败](acceptance/atmosphereTemporalSampling.md)。当前492产品/core与已验收私有包一致，未启用新缓存、未重跑旧预算；只有M14.5综合性能仍开放，Scene Worker权威边界保持。

**2026-11-02区域外求值候选结算：** 两次独立组件对照均已终止。只省取样未支持收益；跳过整个零覆盖求值块虽使101批GPU均值下降39.39%，2批未达线，按预设双case门槛也未保留。原两级质量门槛、真实双Worker/提交/清理全部保持；原Shader已恢复并重建三入口。见[实际数据与限制](acceptance/imageryCoverageEvaluation.md)。当前492产品/core及已验收私有包一致，只有M14.5综合性能仍开放；不追加旧预算，Scene Worker继续独占完整渲染。

**2026-11-02当前20/100完整指标完成、性能未通过：** 保持当前492产品/core不变，新冻结的两项各60秒完全就绪静止＋600秒原种子移动均完成/恢复/资源0/真实双Worker正常关闭/trace无丢失。主屏2560×1440@240Hz；20层UE/TAA加载76.316秒、静止239.22FPS、移动237.12FPS/GPU82.55%/最大67.5ms/≥25和50为23和4；原100层加载23.034秒、静止239.73FPS、移动166.75FPS/GPU99.17%/最大56.2ms/32和1。见[完整范围、GC/内存及未通过项](acceptance/currentRendererPerformance.md)。M14.3当前数据缺口关闭，M14.5性能仍开放，整体目标active；所有本轮及旧结束预算不重跑，保持Scene Worker独占渲染。

**2026-11-02当前独立分发通过：** 在原100恢复检查点492产品/core不变的前提下，新一组真实staged三入口/SDK-core npm pack/离线安装/119输出与259core文件SHA/strict消费者/默认双Worker/XYS/独立Matrix4模型及正常关闭通过。见[当前包、实际结果与限制](acceptance/imageryRestoreDistribution.md)。M14.4当前版本分发缺口关闭；仅M14.3/M14.5综合性能仍开放。旧包和旧测试结果保留，当前包不冒充完整性能通过，Worker渲染边界不变。

**2026-11-02 原100层恢复通过：** 修复后原100→20→1→100、主屏2560×1440实际通过。选中tile真实影像121→2批、整Scene2644→526draw，并有native source身份变化；36tile/8400逻辑关联及几何/CPU MVP一致。实际30源/30数组层/每源9mip/UBO/绑定一致，完整恢复最大差1、probe前后0，资源/request0、两真实Worker先正常关闭。见[验收范围与限制](acceptance/imageryCompositionRestore.md)。M10.4/M10.5恢复缺口关闭；M14.3/M14.4/M14.5仍开放，没有FPS/GC或全14完成声明。Scene Worker独占渲染链不变，不追加已终止预算。

**2026-11-02 纯影像消费者调度通过：** raw FP16保持启用时，纯影像已不再每帧运行无消费者的历表/光照/body。真实Clock四阶段各32成功提交帧：raw前后五类调用由32降0，真实光照及等待raw替换时的保留光照仍各32；完整PNG精确恢复、资源/request0、双Worker正常关闭。仅NaturalEnvironment工作派发变化，当前1761CPU/strict4/普通三入口/四受影响fresh native通过，见[验收与剩余项](acceptance/pureImageryClock.md)。原100恢复及M14仍待验收；用户再次确认Scene Worker独占渲染，main不承接GPU/帧循环，后续继续保持。

**2026-11-02 分批精度缺陷修复：** 固定已保存的真实30源/300关联，正式consumer仅改101/15批即复现最大差11，101恢复精确；影像接入要求raw FP16并复用原compatibility输出后，实际Viewer/双Worker候选最大差降1、resize/恢复0、资源0，两pass/单encoder/单submit，HDR仍disabled。回归另发现raw浮点管线过早释放，新增有效红测后固定一条program引用；当前3产品文件、core不变、1761CPU/strict4/三入口及Cesium HDR/UE HDR/TAA公开/大气HDR四组fresh native通过，原2级数值/像素门槛和完整恢复断言保留。见[因果证据、失败、成本和未完成项](acceptance/imageryCompositionPrecision.md)。当前原四阶段100恢复、纯影像无关历表工作、最终性能和更新后独立分发仍待处理；全14目标继续，不重跑终止预算。

**2026-11-02 当前续接：** 保持唯一Scene Worker场景/相机/LOD/GPU/Shader/HDR-TAA/原生rAF/submit，main仅API/DOM/输入/配置，Resource专用端口直连。真实GPU输入探针已自检通过；四环境strict及唯一2560×1440选中tile的100→全隐藏→100采集完成：30源/30实际数组层/全mip/真实native绑定和UBO一致、四PNG相同、资源0/两真实Worker关闭。492产品/core和普通三入口不变。但本轮源/数组身份及2350整帧draw均未变，**未复现旧重建/分批改变/最大差11条件，不能算修复**。见[输入指纹、原始失败和限制](acceptance/imagerySourceIdentity.md)。两项M10及两项M14继续开放，所有已用完预算/129层停止，不追加本轮或旧测试。

**2026-11-01 当前续接：** 113组完整功能基线已逐来源校验68249项，84条展开要求保留；随后独立core/SDK的Matrix4入口真实红测得到最小修正，1760CPU/strict4/三入口和5组相关native通过，见[矩阵验收](acceptance/modelMatrixPackageInterop.md)。原100层两槽已结束：旧恢复失败；新恢复/资源0通过，但移动166.10FPS/GPU98.70%/最大92.4ms仍未达性能验收。当前继续独立SDK/core/类型/默认Worker资产/许可证交付及最终性能范围，不重跑旧预算。Scene Worker仍独占完整渲染链。

**2026-11-01 CPU诊断/Backend范围映射闭合：** 原90–92按独立工具迁移，1760全CPU/strict4和真实Viewer32帧/失败/接受后异常/恢复、原observer停止门禁两组native通过；两固定记录/嵌套字典复用、pending累计/source冲突保留，0queue completion。1864正式源码SHA审计证明79–83无业务启用者，84外部NPVG/透明排序模式沿用首版外范围，六项后置不计通过。见[验收、失败和范围证据](acceptance/cpuFrameDiagnostics.md)。原93项现3等价/60API适配/30后置非通过/0待核对，**不是93旧测试通过或首版总验收**。492产品输入/普通三入口不变；继续完整14要求、旧优化100层匹配对照与最终交付。

**2026-11-01 有界GPU timestamp诊断通过：** 独立测试工具迁移原67/68/69/85–89，正式492产品输入/普通3入口不变。1754全CPU/strict4、两组相关native通过；121实际Scene提交取得真实render/compute查询，窗外1次copy/map、0queue completion，额外失败提交/source17重试与实际storage输出正确。四lane token/描述符在入口预建，GPU上界、溢出、取消和清理保留；浏览器量化产生的0不当作GPU无工作。见[范围、失败与回滚](acceptance/gpuTimestampDiagnostics.md)。原93项现3等价/57API适配/24后置非通过/9待核对，完整14模块/最终性能继续；不把夹具计时算作普通场景总GPU耗时或FPS改善。

**2026-11-01 动态状态与显式清屏通过功能验收：** 原Backend12/17/51–53按native pass所有权适配；仅测试/映射更新，492产品/core输入和普通三入口不变。六个实际Worker帧各1encoder/finish/submit，动态八像素、0.375深度范围、clear/load/discard/只读与先前draw顺序通过；同draw缓存1记录/3命中/4重放，最终资源账本0。strict4和SceneFrameGraph/MRT两组全新门禁通过；1746CPU为397输入/143执行脚本身份验证复用，非本轮重跑。见[验收与证据缺口](acceptance/gpuPassState.md)。原93项现3等价/49API适配/24后置非通过/17待核对，继续完整14模块/最终性能；Scene Worker仍唯一拥有渲染链，不算FPS/GC/长尾验收。

**2026-11-01 Viewer初始化取消通过：** 原Backend62按异步工厂适配为main-local AbortSignal；7项有效红测转绿，全CPU1746/strict4/三入口460源码、5组相关native通过。真实预热保留点/回执发布窗口可取消且两Worker各终止1次，正常创建后旧signal无效、新帧继续、整PNG相同，共6个nativeWorker实际关闭；来源/失败见[验收](acceptance/viewerInitialization.md)。仅3main文件、492产品输入，两个Worker执行输出图7项与父版字节相同，渲染核心保持Scene Worker。原93项3等价/44API适配/24后置/22待核对，继续完整14模块和最终性能，不算长尾或GPU对象总数0证明。

**2026-11-01 外部图片首次复制预热通过：** 先迁8项红测再实现一次1×1 rgba8初始化预热；补两项设备丢失红测后，冷工厂拒绝已观察到失效的设备并解除上下文。最终Backend44/全CPU1739/strict4/三隔离入口460源码、7组相关native全新执行通过。真实13新帧只发生1次初始化完成等待、图片像素正确；原生设备丢失时纹理/bitmap清理、context解除、Scene提交0。见[源码、两轮红测、限制和回滚](acceptance/externalImageWarmup.md)。492产品/core输入、仅2产品路径/core不变；原93项3等价/43API适配/24后置/23待核对，原62未计通过。不是新的FPS/GC/长尾验收；唯一Scene Worker渲染边界保持，继续完整迁移。

**2026-11-01 多附件与viewport隔离通过功能验收：** 原Backend13/22按当前native消费接口适配，新增CPU与真实GPU验证五MRT只读深度→单色无深度→重排格式，22份有效附件共942080字节0差异；discard未定义内容明确排除。Backend34/全CPU1729/strict4、扩展MRT22项和三显示分支完整恢复/资源0通过，491产品/core输入保持不变。见[验收、夹具失败和回滚](acceptance/gpuPassAttachments.md)。原93项现3等价/37API适配/24后置非通过/29待核对；继续剩余契约、完整14模块及独立旧优化100层对照，不算新性能验收。唯一Scene Worker渲染边界保持。

**2026-11-01 RenderBundle缓存本项功能验收通过：** 新增当前工作集缓存并接入唯一Scene Worker的原opaque pass；同瓦片连续batch只记录1个有序bundle，资源/绑定/格式变化失效。原23Backend保持、新3业务红测转绿，最终Backend33/全CPU1728、strict4/三入口459源码、7组相关原生门禁通过。真实模型1次记录后32个新提交零新增bundle；5MRT只读及两draw范围与直接路径字节相同；双HDR×Off/TAA四个同帧原代码对照共5529600字节0差异、资源0。见[验收、跨运行截图差异与回滚](acceptance/renderBundleCache.md)。491产品/core输入、仅4产品路径/core不变；原93项现3等价/35API适配/24后置/31待审计。不是FPS/GC/长尾验收，继续31项Backend及全14模块、独立旧优化100层对照；旧20层预算不追加。

**2026-11-01稀疏地表uniform上传合并通过：** 真实主屏两视角每帧7/13次调用定位到不连续dirty槽；只在地形/影像矩阵两类有完整CPU镜像的页面启用跨度合并。实际96帧成对诊断移动7→5、13→5次/帧，draw保持110/76、三PNG SHA相同；多传1248/10880字节/帧的代价保留。原33CPU＋新增4红转绿、1718全CPU/strict4/三隔离入口、原3073槽及新增稀疏GPU字节/丢弃重试、4组相关原生门禁通过、资源0。见[验收、范围与回滚](acceptance/uniformUploadRanges.md)。只有3产品文件/core不变，Scene Worker渲染边界保留；不是历史45.16次或非GC长尾全归因/新性能验收。下一项原RenderBundle契约及剩余36Backend/全14模块/单独旧优化100层对照。

**2026-11-01性能观察器停止边界修复通过：** 停止后counter继续增长的红测已复现并修复；停止时仅复制固定104字节，三条真实停止路径在Scene继续提交新帧时保持完整数字记录不变。四套strict通过，490产品/core输入和普通三入口保持不变。见[工具验收与原始失败](acceptance/performanceObserverStop.md)。不是新的FPS/GC长测或全CPU回归；下一项核对uniform上传来源和RenderBundle，唯一Scene Worker继续拥有场景/GPU/真实出帧。

**2026-11-01呈现附件简写本项完成：** 按旧4项选择器断言先验、真实Backend红测后最小实现，1714CPU/strict4/三入口、6组相关原生回归、新20层功能与16太阳/Bloom及18MRT＋3显示基线逐像素通过。121稳定新帧显式呈现view由1/帧降0，不增加逐帧检查/提交或pass；Scene Worker所有权不变。见[本项记录](acceptance/presentationAttachment.md)。原匹配性能属于修改前489输入，本项当前490输入不能沿用其FPS/GC验收；未追加长测。下一步核对观察器停止counter、uniform上传和RenderBundle，再完成36Backend/全14模块及旧优化100层对照。

**2026-11-01旧优化版匹配功能与有限性能完成：** 共同20层本地Geographic2/standard/HDR Off/AA Off的真实功能及主屏各60秒静止＋600秒移动均完成、恢复和资源0、trace无丢失，489产品/core与392冻结测试输入相同。旧/新移动238.69/239.42FPS，平均帧CPU1.31/0.84ms，最大47.0/47.7ms各1次且无同线程GC重叠；移动GC335/333次基本相当，静止新58次高于旧26次。见[完整对照、缺项和已用完预算](acceptance/optimizedCesiumComparison.md)。下一项先迁GPUTexture附件简写/RenderBundle原断言，并核对新45.16对旧7.92次/帧的上传；不能把对官方原生更快当作旧优化全部保留。Scene Worker渲染权威边界按用户再次确认持续保留。本轮无产品修改，36Backend/旧优化100层/14模块总审计继续；不追加这对样本。

**2026-11-01原生有限对照完成并补旧优化基线：** 1706CPU通过；MapZeta20兼容场景600秒238.87FPS/最大45.8ms/≥25和50为11/0，原生20为216.89FPS/最大256.7ms。原生100在120秒后近1Hz并恢复失败，排除正常性能比较、不自动重跑，见[对照与证据缺口](acceptance/nativeCesiumComparison.md)。旧正式优化Worker的1864输入/6现行产物已核验，13份历史成果已归档；Geographic2共享URL本地场景与新18级Esri不同，[全匹配新对照仍待执行](acceptance/optimizedCesiumComparison.md)。产品源码未改，36Backend与14模块总验收/性能仍未完成。

**2026-11-01影像profile按实际读者驻留：** 3个产品文件修正无用原色备用及冷恢复，1703CPU/strict4/三入口/27组全新native通过。随后主屏20层完整600秒、加载恢复和最终资源0通过，容量失败0、初始原色备用1400→0/数组960→512MiB；但初始化70.164秒、移动232.257FPS/最大86.4ms、≥25/50为30/11、GPU均值71.56%，综合性能仍未通过。见[功能及完整性能证据](acceptance/imageryProfileResidency.md)。上一候选235.858秒容量失败保留；当前9个无GC重叠长间隔不能归因为已证实Dawn问题。未改预算/LOD/帧调度，Low128未采用，129层停止。

**本项补充结算：** 当前源码原100层（10服务×10副本、原LOD8、兼容直出/AAoff）也完成600秒、恢复/最终0、容量失败0；初始化16.694秒，静止237.495FPS，移动167.694FPS/GPU95.51%/最大75.4ms、≥25/50为20/5，仍不算性能通过。补充真实重叠容量拒绝/旧图保留测试后35针对性/1704全量CPU与strict4通过，生产源码未变；旧Surface同最终35项为31通过/4预期失败。原生Cesium1.146.0参考包已校验官方完整性并隔离保存，对照尚未执行；本地旧1.141目录不冒充1.146。剩余Backend36项及14模块总审计/最终交付继续。

**2026-11-01修正影像材质并发预占：** 全功能基线后的20层仍有真实容量失败，6槽/两笔替换已确定复现；单Collection文件修正dirty材质事务准入，另修正离线汇总的submit时钟列，1700CPU/strict4/三入口/19组相关原生回归通过。见[验收与未完成项](acceptance/imageryMaterialAdmission.md)。候选600秒和完整20/100性能未通过，不以功能门禁代替；129层保持停止。

**2026-11-01当前全功能回归与模型地球组合验收：** 冻结清单108组全部重新执行通过，新增原glTF椭球遮挡及双HDR/TAA门禁也通过；1696CPU/strict4/三入口、297src与497普通输入产物身份不变。见[实际断言](acceptance/modelGlobe.md)和[14模块证据核对](acceptance/firstReleaseRequirementAudit.md)。本轮只补验收与纠正过期状态，36项Backend范围和当前20/100性能仍未完成，不改变首版范围；129层停止。

**2026-11-01清屏/附件/失败像素切片通过：** 新8个真实rAF尝试/7提交验证FP32颜色、原生记录后修改对象不影响本帧、拒绝submit保留旧读回、重试与目标失败/resize恢复、退出effect后清除残留depth；普通Viewer初始颜色经调用者数组修改仍正确呈现。1696CPU/strict4、SceneFrameGraph/MRT/时序owner/普通Viewer共4组新硬件门禁通过。产品297src/普通497SHA不变，夹具双重释放首败留存，仅修夹具所有权。见[验收与接口边界](acceptance/gpuSurfaceContent.md)。Backend93现3等价/30API适配、24首版外后置非通过、36待核对；完整14模块及20/100性能未完成，129层停止。


**2026-11-01同帧计算/丢弃重试切片通过：** 新7个真实单帧观测将surface、计算pass、finish、command buffer和submit身份闭合；T两块及高档Sky/AP/horizon共用原帧encoder，失败保持游标/front，重试后才发布，稳定期无计算但仍出新帧。1696CPU/strict4、两大气与帧事务共3组新硬件门禁通过；adapter确认NVIDIA/Lovelace，产品297src/普通497SHA不变。见[验收与NPVG范围](acceptance/gpuComputeSubmission.md)。Backend93现3等价/22API适配、24首版外后置非通过、44待核对；完整14模块及20/100性能未完成，129层停止。


**2026-11-01映射上传/直绘执行切片通过：** 真实Resource Worker/ModelCollection验证偏移前缀排除、36字节顶点及6→8索引补齐；精确32新提交无新buffer/管线/绑定组/RenderBundle，Reverse-Z管线与clear=0正确。1696CPU/strict4、模型像素/HDR合成/五MRT及新增原生门禁共4组通过，产品与497普通SHA不变；三次测试探针/期望失败完整保留。见[验收与明确API差异](acceptance/gpuDrawExecution.md)。Backend93现3等价/21API适配、18后置非通过、51待核对，缓存策略性能仍待验收；完整14模块及20/100性能未完成，128Low仍隔离参考，129层停止。


**2026-11-01辅助纹理/正常帧隔离通过：** 新6项真实产品CPU断言、1694CPU/strict4和原6＋补充2共8项GPU硬件通过；活动帧拒绝辅助提交但原帧可结束，实际queue边界失败后新encoder重试，mip2精确19/73/181/255，最终资源0。原采样/压力断言未改，产品无新修改，497普通SHA不变。首次favicon404失败与HTML-only定位留存，见[验收及API差异](acceptance/gpuTextureWork.md)。Backend93现3等价/14API适配、18后置非通过、58待核对；整体迁移/20和100性能未完成，129层停止。

**2026-11-01真实GPU故障/重建切片通过：** actual device.lost与uncapturederror经真实SceneWorkerRuntime/协议/Viewer报告，各1次用户fault，随后停止新submit、registry3→0、ResourceClient关闭；两次故障/两次新Viewer重建像素正确，8Worker关闭。1688CPU/strict4，新增可用性入口三测试，无产品变化，普通497SHA与父label检查点一致。见[证据与资源边界](acceptance/gpuFaultLifecycle.md)。不是驱动复位/TDR或已测原生对象总数0；Backend93现3等价+8API适配/18后置不计通过/64待核对，整体14模块和20/100性能仍未完成，129层停止。

**2026-11-01 Backend工厂/生命周期切片通过并修正原生Pass名称遗漏：** 新14项测试实际Backend/DrawBinding/FrameTransaction，logical label先红后绿，产品仅稳定descriptor补既有语义名称。1685CPU/strict4/普通三入口457输入、4组相关native/Viewer回归通过，实际GPU四帧四submit四pass、一个描述符，4个native label正确，资源退出0。见[范围、基线及回滚](acceptance/gpuBackendLifetime.md)。旧Backend93项现3等价+5API适配、18首版外后置不计通过、67待核对；不把本次视作全部Backend或14模块完成。20/100性能未完成，129层停止。

**2026-11-01原Shader接口100项逐项映射完成：** 最后23项visibility/location/semantic/scope/key/getter已验收，合计50等价行为+50明确API适配，原Jasmine体仍未执行，不称100旧格式通过。1671CPU/strict4、15项正式native及DrawBinding/Pipeline两组相关门禁通过；27scope对/真实RGBA51/255/64/255/1submit/资源0。保留新增UNORM夹具失败及getter类型失败，普通497项SHA不变；见[边界与差异](acceptance/shaderInterfaceBoundaries.md)。继续模块5其余原要求及14模块总审计，完整迁移/20和100层性能未完成，129层停止。

**2026-11-01原23项storage格式完成本项验收：** 17种元数据捕获/冻结/clone保留原断言；默认设备16种真实1×1写入及固定字节读回通过，bgra元数据与可选设备支持分开。6种旧拒绝明确适配到native入口，未增加格式白名单或feature请求。1659CPU/strict4、最终格式验证及两组相关native通过，497普通SHA不变；见[格式验收](acceptance/shaderStorageFormats.md)。100项现44等价+33API适配/23待验收，原Jasmine体未执行；继续visibility/location/semantic/scope。完整14模块及20/100性能未完成，129层停止。

**2026-11-01原17项非法资源布局完成边界适配验收：** 仅补测试，1642CPU/strict4及真实硬件GPU通过；9native布局/3Schema/2实际pipeline拒绝，3项WebGPU默认/转换/额外字段差异明确接受。实际storage读回11/23/47/89、scope31/31与资源0；保留初次类型失败及console采集补齐记录。见[资源边界验收](acceptance/shaderResourceBoundaries.md)。100原catalog现27等价+27明确API适配、46待验收，旧Jasmine体未执行；接着格式/location/visibility。497项普通源码/产物身份不变；完整14模块/20和100层性能尚未完成，129层停止。

**2026-11-01六类Shader资源/引用分离完成本项验收：** 仅补真实测试，无新产品代码。六类layout均经实际GPU工厂，CPU原数据在await前变化不影响已准备metadata；隐式/显式uniform引用分别正确上传两个80字节slot，storage混用引用在准备入口拒绝且getter不执行。1640CPU/strict4、两组新native通过，普通497输入/产物SHA不变，见[资源合同验收](acceptance/shaderResourceMetadata.md)。原100项累计27等价+10明确API调整有当前证据，63项仍待逐项验收；模块5/全部14模块与20/100性能未完成，129层停止。

**2026-11-01模块5原合同继续验收：** 已用真实失败测试修正80字节uniform接受79字节显式minimum的准备入口缺口，0/80继续真实打包上传，96元数据与80固定slot限制明确分开；没有逐帧检查。7组相关native通过。随后三类descriptor14项完成适配验证，最终1631CPU/strict4与新ShaderLayout/ShaderCompiler原生门禁通过、普通497项输入产物身份一致。原100项现22等价+8明确API调整有新实现证据，**70项仍待审计**；见[合同验收与回滚](acceptance/shaderContractAudit.md)。模块5、完整14模块/20和100层性能仍未总完成，129层停止。

**2026-11-01两处分配冗余修正完成本项验收：** 只改冻结uniform列表遍历和时序multiply已有Float64结果目标，最终1617CPU/strict4/普通三入口457输入、6组受影响原生TAA/双HDR通过，前一遍历阶段另有10组相关native通过。真实20层三阶段分配诊断约372426→306436→285428字节/submit，两目标调用路径未再捕获分配；不外推Node矩阵88.53%为整帧收益。保留major/累计暂停反增等不利结果，见[范围、证据及回滚](acceptance/uniformAllocation.md)。没有宣称FPS/GC/长尾总修复；原20层非GC207.1ms、原100层600秒失败与14模块总审计未完成，129层停止。

**2026-10-31普通20/100层自然GC定位：** 两场景GC-only完整且trace无丢失；20层移动确认29.109ms CppGC清扫/28.692ms线程CPU。独立分配采样已定位uniform写入/冻结数组迭代和时序矩阵计算大头，见[真实采集与限制](acceptance/ordinaryImageryGc.md)。已归档497项采样时实际源码/JS/maps；当前只改uniform列表遍历的候选正在单因素验证，未将采样FPS或GC-only缺失帧间隔计作性能通过。原20层207.1ms非GC尾部、原100层网络失败及14模块总审计仍未完成，129层停止。

**2026-10-31地表大气/输出修正通过本项功能验收：** 见[圆斑、Low色带及用户所选试验参数](acceptance/atmosphereGroundSampling.md)。原大气/UE/TAA断言保留，1617CPU、strict4、普通三入口通过。用户所选128×128光柱仍为隔离版，不是当前Low默认。20层600秒流程已完成但性能未通过；100层原10×10来源场景移动因具体HTTP连接关闭结束，保留失败不自动重试。继续专用大GC/对象归因和全14模块审计，不计首版总完成；129层停止。

**2026-10-31并发发布容量恢复判定完成本项功能验收：** 原20层兼容存储候选361.895秒容量失败，最后两次恢复同帧3072→2447→2447；旧代码把第二次新增释放0当成无法准入，未做已有的一次真实重试。确定性双任务红测复现后，仅修正Collection这一条件；真正超容量仍有界失败，旧可见命令不变。1617CPU、四套strict、普通3入口457输入、12组相关native全新执行通过，见[本项验收及不利样本](acceptance/imageryConcurrentCapacityRecovery.md)。此轮长测不含后续补丁，未正常恢复/销毁；修正后20层600秒、长尾/负载、全14模块和原生Cesium同环境对照仍待验收，不自动重跑已失败轮次；129层停止。

**2026-10-31RGBA8兼容存储准入修正完成本项功能验收：** raw/sRGB各保留独立层与完整mip，共享物理数组页/预算、使用各自缓存view；修复raw池满而linear有空槽仍无法准入的真实分池边界。1615CPU/strict4/普通三入口/18组相关native检查通过（17新执行+本次12项array硬件精确核验），产品仅Pool一文件、core不变。见[兼容存储验收](acceptance/imageryCompatibleStorage.md)。当前只算功能验收，继续一次原20层600秒候选长测；上一207秒失败与新诊断228秒网络失败均保留，完整迁移/性能尚未通过，129层停止。

**2026-10-31当前20层完整性能仍失败：** 初始化89.658秒，静止60秒194.554FPS/最大46.7ms；原600秒移动在207.19秒触发数组容量错误，失败前225.071FPS/最大61.1ms、≥25/50ms为23/6。首发原色1536槽满、线性仍空673槽，非活动缓存驻留0；此前回收实际执行10次。见[失败与下一步](acceptance/imageryTwentyLayerCurrentPerformance.md)。停止这次有限测试，不自动重跑。优先核对已发布线性记录仍保留的原色备用batch及逐页空闲，修正真实准入失败；不改LOD/限帧/画质/预算。整体迁移、20层600秒和14模块总审计仍未通过，129层停止。

**2026-10-31地球uniform消费者所有权原三项完成适配验收：** 当前产品已满足，补真实组件测试而未改实现。100packet独立/旧尾清理、同mesh双消费者独立uniform及选择性退休、外来/退休receipt入口拒绝通过；实际左右红/绿→背景蓝/绿，稳定116新帧无GPU资源创建，最终460帧/460submit、GPU注册资源0。1610CPU/strict4、普通三入口和556产品/core SHA一致、3组相关native检查通过，见[所有权验收](acceptance/uniformConsumerOwnership.md)。原37项现36项有适配覆盖，旧双owner构造另记接口适配；module5完整schema、14模块总审计和20层600秒仍未完成，129层停止。

**2026-10-31Render管线预热迁移完成本项验收：** 先迁原3项测试再实现，并补6项取消/优先级/设备失效/并发2断言；1607CPU/四环境strict/普通三入口457源输入、11组相关新执行门禁及1组同源码native pipeline精确核验通过。Compiler按需拥有队列，queued立即归还模块，running取消仍占真实名额至原生settlement，迟到结果release1次；没有新增逐帧动作。见[预热验收](acceptance/pipelineWarmup.md)。模块5其他完整断言、14模块总审计及20层600秒仍未完成；上一104组不是本次全局重跑，129层停止。

**2026-10-31当前单层LOD再次复核完成：** 当前正式代码的50m固定视角2405ms就绪，实际影像HTTP成功到18级、地形绘制21级、加载排队0；原种子单层60秒前缀239.447FPS、最大13.2ms、≥25/50ms均0、整卡GPU平均47.633%，恢复与最终GPU/请求0。测试前后555个产品/core SHA一致。见[本轮单层证据](acceptance/imagerySingleLayerCurrent.md)。两个有限工作负载没有复现LOD不收敛，不算20层600秒或所有LOD/视觉/长尾通过；保留之前20层实际网络等待边界，整体迁移与14模块审计仍在继续。

**2026-10-31当前呈现纹理功能验收：** Backend只保留一个借用纹理，在真实新身份/resize/unconfigure后退休，1598CPU/四环境strict/普通三入口及104组当前浏览器门禁全部新执行通过。见[生命周期验收](acceptance/presentationTextureLifetime.md)。有限单层B/V/B降低了样本中的清扫暂停总时长，但V8 GC频率未降且仍有25.9ms非GC间隔，不算所有长尾修复。遵循用户最新要求先复核当前单层近地18级LOD与相同移动前缀，再恢复多层性能主线；14模块总审计和20层600秒尚未完成，129层停止。

**2026-10-31加载等待证据：** 当前正式Worker、相同20源/18级场景实际1744个200响应均为HTTP/1.1，经127.0.0.1:7890，6连接各并发1；应用最多18个未完成请求。预发送699ms/响应349ms/下载1.25ms，HTTP跨度102.5秒，公开就绪105.9秒。见[被动协议诊断](acceptance/imageryHttpProtocol.md)。产品未改，不能靠提高帧加载额度宣称解决该等待；原生Cesium同环境对照、GC/呈现和14模块总审计仍未完成，129层停止。

**2026-10-31容量压力生命周期阶段：** Pool/SurfaceDraw/LayerCollection补齐非活动影像退休、无引用槽位回收和一次有界重试；源缓存同步释放计入真实腾出容量。1595CPU/strict4/三入口/11组相关native门禁通过；原20层同种子60秒前缀完成并恢复，容量触发1次、57记录退休、1324槽位腾出、20层与最终GPU/请求0。见[本项验收](acceptance/imageryPressureRecovery.md)。初始化94.4秒、GC重叠55.5ms最大间隔和高GPU负载仍未通过整体性能；首版14模块总审计/600秒仍未完成，129层停止。

**2026-10-31单层移动复核：** 用户要求先用1层检查LOD；产品不变，主屏/18级源上限/UE-TAA/相同种子60秒完整并恢复，初始化5.099秒、真实submit239.231FPS、最大27.4ms、≥25/50ms为1/0。20层原长测移动27.8194秒仍有数组容量失败，首发3071驻留中1544仅由非活动缓存保留，待补实际压力下的缓存退休。见[单层复核](acceptance/lodSingleMotion.md)。不算20层或600秒总验收，129层停止，迁移目标未完成。

**20层源就绪/数组驻留修正（2026-10-31）：最终只保留Loader一处提前占位删除，1587项Node/四环境strict/三入口构建和104组当前功能门禁新执行全部通过。** 20层真实收敛约69.7秒、正常资源/请求0；额外三文件容量回收候选没有实际触发，已按SHA撤回并保留完整试验，见[驻留修正/消融记录](acceptance/imageryResidencyPressure.md)。约70秒加载仍未达到原25秒参照及60秒初始化截止，不能算完整性能通过；继续网络排队、长测和14模块总审计。下文各旧阶段保留历史范围。

**单图层 18 级 LOD 调度修正（2026-10-31）通过：1586/1586 Node、四套 strict、普通三入口构建和五组相关地形/影像回归。** 同一 2560×1440、50 m 固定视角、一个真实 Esri 图层中，旧版 CPU-ready 提前细分使父瓦片 GPU 发布反复取消：成功下载 18 级影像但仍绘制根瓦片，取消 4559 次。现只在真实 DONE 发布后细分，约 2.755 s 收敛、地形绘制到 21 级、影像仍受 18 级上限约束，取消 19 次。见[单图层证据与回滚](acceptance/lod18Scheduling.md)。未完成同等工作的旧版不计算加载加速倍数，本轮不是新的性能长测。

**轨道大气波纹及高中低切换（2026-10-31）已修正并验证。** 解析地面距离隔离仍复现波纹，实际缺陷在薄大气积分与 AP 地面边界；新增随原 Sky dispatch 生成的物理光柱，保留原采样预算和 768 项断言。三档主屏画质、独立物理端点、真实旧质量候选退休、双 HDR/TAA/动态 Clock 组合通过，见[大气验收与成本](acceptance/atmosphereOrbitalRipple.md)。三档全屏图仍属原 2 级影像配置；不等同于新 18 级三档重测。继续原性能长尾/十分钟样本和 14 模块总审计，首版仍未总验收，129 层停止。下文各阶段保留其历史范围。

**主线程任务异常恢复（2026-10-31）：真实普通/观察构建的Clock/main四场景通过。** 已复现本地回调异常错误地走fatal bridge清理，导致DOM输入失效和待加载模型readyPromise误拒绝；现仅两文件分开内部错误通道，公开Viewer.error不变。真实滚轮、原HTTP模型Promise/绘制、后续任务和正常销毁归零通过；1572Node/strict4/普通三入口通过，受影响回归见[恢复验收](acceptance/mainTaskRecovery.md)。继续完整20层GC/堆/呈现/观察开销、静止3buffer来源及14模块审计，129层停止。

**真实影像准入/重排修正（2026-10-31）：1572Node、core+四环境strict、普通三入口构建与11组相关浏览器回归通过。** 主屏20独立Esri来源暴露默认20等待名额耗尽被误当永久图层错误；现只在可等待/立即执行时启动实际请求，忙host有界轮转，真实淘汰复用lease与已准备URL重排。默认容量/优先级算法/出帧不改，HTTP错误不吞。原2560×1440场景恢复为20层完整就绪，加载10.096s；10s静止/移动各约239FPS、GPU39.2/40.1%、最大12.5ms、≥25/50ms为0，销毁归零。见[准入修正验收](acceptance/imageryAdmission.md)。这不是完整性能验收；继续GC/堆/呈现/观察开销、静止偶发3buffer来源、任务异常后DOM输入恢复检查及14模块审计。129层停止。

**公开loadTimeRatio（2026-10-31）通过：1565Node、core+四环境strict、普通三入口468个esbuild输入/454个保留源码、Scene23/Resource9；6组有效浏览器门禁（5重新执行、1完整同SHA复核）。** 创建默认0.5，更新省略保留实际值，入口拒绝超出[0,1]值；真实预算截止时刻随.25/.75/0变化，不重置限帧信用、不改8个GPU准备额度。暂停恢复、0时真实新帧、原加载/影像/Clock/双HDR-TAA组合及资源0通过。见[比例配置验收](acceptance/loadTimeRatio.md)。下一步主屏20层初始化/完全就绪静止/移动加载性能与14模块逐项总审计；首版仍未总验收，129层停止。

**主线程Clock反馈/回调重入（2026-10-31）通过：1562Node、core+四环境strict、普通三入口468个esbuild输入（454个保留源码）、Scene22/Resource9；11组受影响浏览器门禁有效，其中10组重新执行、1组完整同SHA复核。** 原生Clock保留，main沿已有默认12Hz任务队列，监听合并/移除、同值零RPC、回调隐藏图层/确认/完整PNG恢复、独立Camera事实、暂停手动tick/多次stop、抛错恢复及回调销毁归零通过。旧私有registry gate无直接等价，已记录typed异步API映射，不创造假gate。见[事件验收](acceptance/clockFeedback.md)。下一项公开loadTimeRatio，然后主屏20层完整性能和14模块逐项总审计；首版未总验收，129层停止。

**20层地球/standard大气/双HDR TAA与动态Clock组合（2026-10-31）通过：1553Node/core+四环境strict/普通三入口467输入/99浏览器门禁（98本候选执行、1完整同SHA复用）。** 修复旧影像批次取消误伤颜色候选、候选准备与新瓦片发布之间遗漏绑定两处真实问题。两条HDR各32移动帧大气捕获误差0、32时钟帧历表推进且无重复ground-rejection，完整Off PNG恢复/资源0通过。见[组合验收](acceptance/temporalEnvironment.md)。下一项Clock主线程反馈/回调重入和公开loadTimeRatio，再做主屏20层完整性能及14模块总审计。首版仍未完成，129层停止。

**TAA/内部UE原生曝光集成（2026-10-31）通过，产品源码未改。** 原2%门限内：存储EV一档原始HDR比值0.49787、辐射度比值0.99574；显示曝光不重置历史/不重做LUT，Film仅重做LUT，双profile复用历史并正确重置。见[曝光集成验收](acceptance/temporalPhotometry.md)。下一项原20层受光地球/大气/TAA组合与移动相机/Clock集成，再做全局及主屏20层性能；完整首版仍未完成。

**原TAA画质切片（2026-10-31）：真实320×240/4倍Off参考/60FPS，Cesium5场景与内部UE7场景通过，1548Node/四环境strict通过。** 原3项独立指标函数与14核心断言逐字保留，静态边缘MSE下降约63%，快速模型/相机/切镜/全反遮挡ghost=0；UE双模型RGB/部分反遮挡原门限与资源归零通过，未改产品源码。见[画质验收](acceptance/temporalQuality.md)。**继续核对原UE存储/显示曝光、Film/LUT与历史连续性原生集成断言，然后主屏20层性能及全局14模块审计；完整TAA/首版仍未总验收，129层停止。**

**普通主线程TAA公开接口（2026-10-31）：1548/1548 Node、core+四环境strict、普通三入口467输入、Scene21/Resource9；公开入口及六组受影响浏览器门禁通过。** 初始化/连续patch/旧回执/非默认Off修订/失败重试、两HDR、显式切镜、resize/完整Off恢复通过；周期与无关回执不重复带AA。见[公开入口验收](acceptance/temporalFacade.md)。**下一项完整原静态/运动/反遮挡/双刚体画质，再做主屏20层性能与全局14模块审计；完整TAA/首版未完成，129层保持停止。** 下文各旧段落保留当时范围。

**普通场景内部TAA/HDR集成（2026-10-31）：1541/1541 Node、core+四环境strict、ordinary3/451输入；六组受影响浏览器门禁通过。** 原配置/时间权重/光度与正交天空规则、两个真实HDR的common→TAA→display、共享scratch/UE LUT、普通glTF的准备/采用、同尺寸历史复用、原子resize、提交丢弃/接受后异常、失败重试与完整Off恢复通过。修复HDR请求早于首个模型程序而漏准备HDR管线的真实帧错误。见[内部集成验收](acceptance/temporalIntegration.md)。**公开主线程入口/状态协议、完整原画质、主屏20层性能和全局总审计仍未完成，完整TAA/首版不计完成；129层停止。**


**独立TAA颜色融合验收（2026-10-31）：1532/1532 Node、core构建与四环境strict、普通三入口440输入（Scene20/Resource9），九组受影响浏览器门禁在本候选重跑通过。** 原22GPU颜色期望/门限与新增12项显式覆盖/曝光通过，最大误差1.67e-8；一个pass双输出、两角色稳定24真实submit无所属GPU结构创建，原生失败/取消/资源0通过。真实影像远平面证明rawDepth0不能当背景，已用原附件内显式标记修正。见[独立融合验收](acceptance/temporalResolve.md)。**下一项普通HDR管线中的TAA owner/API/原子resize与完整原画质，之后主屏20层性能及14模块总审计。完整TAA/首版未完成；上一阶段75全回归是历史检查点，129层仍停止。**


**真实几何时间输入验收（2026-10-31）：1530/1530 Node、core构建及四环境strict、普通三入口439输入、Scene20/Resource9、75组浏览器门禁通过。** 原motion/reactive的6项规格、独立GPU数值、两刚体/相机/GEO厘米运动、20层实际末层移除、LOD4晚发布、两HDR消费者、拒绝/接受提交、取消模型加载与完整PNG恢复/资源归零通过。输入仍在原地表物理pass输出三个附件，默认Off不创建历史资源。见[输入验收](acceptance/temporalSurface.md)。**下一项真实颜色resolve、普通Off/TAA入口、完整原画质/两HDR/resize门禁，再做主屏20层性能与14模块总审计；完整TAA和首版尚未完成，129层停止。**


**八相位计算/帧装配前置（2026-10-30）：1518/1518 Node、core及四环境strict、普通三入口433输入、Scene20/Resource9，74组浏览器门禁在当前候选全部重跑通过。** 纯Halton/clip/inverse数学进入私有core0.1.0-mapzeta.3，Scene只装配借用FrameView和成功提交相位。原4项+7补充、双投影1e-12、原8相位精确、真实main/Worker、fresh npm ci/strict消费和原188文件SHA通过。见[抖动验收](acceptance/temporalJitter.md)。**普通TAA仍未接通，继续真实地形/模型motion/reactive、resolve/两HDR/原质量门禁和主屏20层性能；129层停止。**


**TAA固定目标/提交历史前置（2026-10-30）：1507/1507 Node、core构建及四环境strict、普通三入口432输入/输出保持相同、Scene20/Resource9，73组浏览器证据（1本轮执行、72完整同SHA复用）。** 原3项History规格及6补充、7项native存储/submit/discard/observer/部分失败/帧内退休通过，20真实稳定submit无所属资源创建或上传，最终GPU0。见[历史所有者验收](acceptance/temporalHistory.md)。**仅独立真实GPU资源与历史前置，普通motion/reactive、抖动、resolve和完整TAA未接通；继续原完整范围及主屏20层性能，129层停止。**


**前向/MRT材质检查（2026-10-30）：1498/1498 Node、core构建及四环境strict、普通三入口432输入、Scene20/Resource9、72组浏览器门禁通过（69本轮执行、3完整同SHA复用）。** 原五附件/材质/motion/正交/切换/resize/独立blend与真实bundle断言、迟到native取消和提交前后故障通过；24稳定新submit无新增GPU结构或writeBuffer，20层完整覆盖及兼容/Cesium/内部UE三显示撤销后的全PNG恢复、最终GPU/请求0通过。见[材质检查验收](acceptance/mrtInspection.md)。**继续真实场景motion/reactive、TAA及主屏20层性能；原后处理八状态已由globeLighting独立验收，129层保持停止，完整14模块仍未完成。**


**普通Scene精密参考系集成（2026-10-30）：1492/1492 Node、core独立strict与四环境、普通三入口432输入、Scene20/Resource9；71组浏览器门禁通过（70集中重跑，新门禁同候选先行实测后SHA复核）。** 公开earthOrientation配置/状态、原Resource Worker加载、Scene共享日月/光照、冻结时刻实际太阳像素、暂停/恢复、失败保留/取消/资源0通过；本地core版本0.1.0-mapzeta.2，独立安装/strict消费通过。修复原EOP末样本缓存、native编码模板及本轮等待EOP时重复preload/暂停改Clock旧覆盖。见[Scene参考系验收](acceptance/sceneEarthOrientation.md)。**下一项独立MRT及原八状态、motion/reactive、TAA，再做主屏20层性能；129层停止，SGP4/TLE未实现。历史段落保留其阶段边界。**

**最新普通公开内部 UE HDR 验收（2026-10-30）：1461/1461 Node、四环境 strict、普通三入口229输入、Scene18/Resource9；67组浏览器证据（60本候选执行、7完整同SHA复用）。** 已连接真实单位线性表面、共同FP32及独立UE曝光/Film/LUT；原20层三投影24曝光数值最大差1byte，五组LUT控制、曝光不重算、日月/大气/Bloom、迟到地形/模型、原子resize/模式恢复和最终GPU/请求0通过。修正配置身份导致多算LUT、组合曝光拒绝后的状态污染、底色替换数组失效。见 [普通UE验收](acceptance/ordinaryUnrealHdr.md)。**核对原测试后，下一项先补地表实际受光并恢复原后处理八状态；MRT有独立门禁，再做motion/reactive、TAA及主屏20层性能。Cesium日月历表已迁；EOP/XYS精密数据尚未接入。完整首版继续，129层测试停止。**

**最新内部UE Film/LUT独立消费者验收（2026-10-30）：1460/1460 Node、strict4、普通三入口220输入、Scene18/Resource9；66组浏览器证据（15本候选执行、51完整同SHA复用）。** 原33160独立HLSL样本、32768真实RGB10节点和54显示组合保持原容差；实际LUT提交/丢弃、same-frame A/B/A、曝光不重算、稳定24新submit、故障/取消/资源0通过。见 [内部UE消费者验收](acceptance/unrealSdr.md)。**下一项普通UE场景输入解释、共同辐射度和真实HDR owner采用/切换，再做完整MRT/motion、原8恢复、TAA及主屏20层性能；完整首版继续，公开UE启用仍待接通。**

**最新普通公开Cesium HDR验收（2026-10-30）：1455/1455 Node、strict4、普通三入口220输入、Scene18/Resource9；65组浏览器证据（54本候选执行、11完整同SHA复用）。** 原三投影60数值组合最大误差1byte（门限2）、完整关闭恢复、顺序patch、真实准备/采用/失败/取消/连续resize及新模型/native/fill通过；6组真实日月/透射/Bloom与稳定新submit/退出归零通过。修复移除太阳后错误更新旧太阳storage。见 [普通HDR验收](acceptance/ordinaryCesiumHdr.md)。**Cesium日月历表已迁并复核；继续内部UE手动SDR Film/LUT，随后完整MRT/motion及原MRT/forward8恢复、TAA与主屏20层性能。EOP/XYS数据未接，首版仍进行中。**

**最新独立大气HDR验收（2026-10-30）：1452/1452 Node、strict4、普通三入口205输入、Scene17/Resource9；64组浏览器证据（53当前执行、11完整同SHA复用）。** 原standard/high分离、36组原Shader逐字节一致、6组UNORM独立输入oracle、24稳定帧及故障/取消归零通过。见 [大气HDR验收](acceptance/atmosphereHdrComposition.md)。**继续普通HDR owner/API/协议、原子采用/resize和原8恢复状态，随后内部UE Film/LUT、MRT/motion、TAA与主屏20层性能；首版仍进行中。**

**最新几何格式/影像profile验收（2026-10-30）：1450/1450 Node、strict4、普通三入口201输入、Scene17/Resource9；63组浏览器证据（53当前执行、10完整同SHA复用）。** 原20层三投影共60组合最大误差1byte、原2byte门限；三种完整关闭恢复、资源/命令身份保持、真实等待地形/fill、新模型/镜像和迟到取消归零通过。见 [格式与profile验收](acceptance/surfaceColorProfiles.md)。**下一项普通HDR owner/API/协议、大气HDR与原8恢复状态，随后内部UE、完整MRT/motion、TAA和主屏20层性能；首版未完成。**

**最新共同线性HDR生产者验收（2026-10-30）：1447/1447 Node、strict4、普通三入口199输入、Scene17/Resource9；62组浏览器证据（15当前执行、47完整同SHA复用）。** 原4项FP32/alpha、4组非零日月独立原Shader逐byte、单FP32 scratch的真实后处理计划、24稳定帧与故障像素恢复通过；光度派生只在配置边界。见 [合成验收](acceptance/hdrComposition.md)。**普通几何附件格式/影像profile、大气HDR与公开配置仍待原子接入；随后UE/完整MRT motion/TAA与主屏20层性能，完整首版未完成。**

**最新独立Cesium HDR显示验收（2026-10-30）：1443/1443 Node、strict4、普通三入口199输入、Scene17/Resource9；61组浏览器证据（15组当前执行、46组完整同SHA复用）。** 原540GPU数值最大误差1byte，原64字节/1gamma、4组独立原Shader兼容对照、同帧A/B/A、稳定24帧与native生命周期通过；故障像素门禁捕获并修复失败B参数被恢复A错误复用。见 [显示消费者验收](acceptance/cesiumHdrDisplay.md)。**普通共同HDR合成/影像profile/公开API仍未接通，下一项继续这些原门禁，再接内部UE/完整MRT motion/TAA与主屏20层性能；完整首版未完成。**

**最新双HDR配置基础验收（2026-10-30）：1442/1442 Node、strict4、普通三入口199输入、Scene17/Resource9；60组浏览器证据（14组当前执行、46组完整同SHA复用）。** 完整具名默认/范围、替换/patch/不可变分组共享和五种Cesium稳定设置已迁；25组原纯数据实现独立对照全部相同。见 [HDR配置验收](acceptance/hdrConfiguration.md)。**配置尚未接普通HDR消费者，接下来为实际Cesium/内部UE GPU显示、公开配置/恢复，再做完整MRT/motion、TAA和主屏20层性能；首版仍未完成。**

**最新独立后处理基础验收（2026-10-30）：1431/1431 Node、strict4、普通三入口199输入、Scene17/Resource9；60组浏览器证据（15组当前执行、45组完整同SHA复用）。** 原7项管线/2项目标规格与5补充通过；真实转交画布24稳定帧、2张scratch复用3逻辑颜色、一次submit、故障/resize与资源0通过。见 [后处理基础验收](acceptance/postProcessPipeline.md)。**该helper尚未接普通环境独立HDR，下一项为真实Cesium/内部UE HDR/display，随后完整MRT/motion、TAA及主屏20层性能；完整首版未完成。**

**最新太阳专用Bloom验收（2026-10-30）：1417/1417 Node、strict4、普通三入口199输入、Scene17/Resource9；59组浏览器证据（52组当前执行、7组完整同SHA复用）。** 原5数值/2链路、16状态、8场景四段FP16逐half一致、故障/迟到取消/稳定复用与最终GPU/请求归零通过；修复disabled大气quality变更后永远preparing。见 [太阳Bloom验收](acceptance/solarBloom.md)。**日月历表已迁自Cesium；EOP/XYS精密数据尚未接入。下一项为独立后处理/双HDR，随后完整MRT/motion、TAA与主屏20层性能；完整首版仍未完成。**

日期：2026-10-27，北京时间。状态：完整迁移计划，业务功能尚未迁移完成。

**最新日月透射验收（2026-10-30）：1409/1409 Node、strict4、普通三入口195输入、Scene16/Resource9；58组浏览器证据（51组本候选执行、7组完整同SHA复用）。** 产品1个真实MRT pass对照原2个独立输出pass，全294912个FP16 half字相同，每场景73728个alpha half逐bit保持；标准衰减/真空/大气外、零内容提交证明、编码/部分创建失败、原生group迟到取消、稳定复用和最终GPU/请求归零通过。Pass词汇同步实际medium/view/celestial/透射状态，未增加语义类别。见 [日月透射验收](acceptance/celestialTransmission.md)。**下一项为原solarBloom，随后独立双HDR、完整MRT/motion与TAA、主屏20层综合性能；模块11及完整首版仍未完成。** 下文旧检查点保留当时边界。
**最新普通日月集成验收（2026-10-30）：1409/1409 Node、strict4、普通三入口193输入、Scene16/Resource9；57组浏览器证据（54组本候选执行、3组完整同SHA复用）。** 有/无大气真实日/月、四种显隐、提交丢弃/部分clear失败、正交启动与恢复、模型/地球遮挡、resize与月图迟到取消、0lux和独立曝光、失败后DOM输入及同设备重建通过，最终GPU/请求账本为0。修正已移除Globe残留分析遮挡及本轮太阳预曝光平方错误。见 [普通日月验收](acceptance/celestialIntegration.md)。**下一项为日月透射、原solarBloom，随后独立双HDR、完整MRT/motion与TAA、主屏20层性能；模块11与完整首版未完成。** 下文旧检查点保留当时边界。
**最新日月生产者验收：1400/1400 Node（wrapper内另含14项原日月视图/裁剪）、strict4；普通三入口/179输入及产物保持前一检查点相同，Scene15/Resource9。** 原太阳四mask与真实角径、真实原月面贴图、满月/新月不透明轮廓、同帧A/B/A、地球/前景遮挡、9.52像素视差、原生/bitmap迟到取消和24稳定帧通过；56组浏览器证据（15组本候选执行、41组同SHA复用）。修正外部超尺寸月图入口及原视差oracle除零顺序；最终GPU/请求账本归零。见 [日月生产者验收](acceptance/celestialBody.md)。**普通日月合成/清空/裁剪提交、透射与solarBloom仍待接入**，不计模块11或首版完成。

**最新普通环境合成验收：1395/1395 Node（wrapper内46项大气、14项照明、6项天文原规格）、strict4、ordinary3/179产品输入，Scene15/Resource9；55组浏览器证据（52组本候选执行，3组按完整相同SHA复用）。** Cesium真实日月历表、普通环境配置/通知、同帧地球/双投影影像/模型与兼容大气显示、768项原采样比较、失败后交互、连续resize与迟到取消均通过，最终资源归零。见 [合成与天文验收](acceptance/atmosphereComposite.md)。接下来继续日月绘制、透射/solarBloom、双HDR/TAA与实际主屏20层性能；完整模块和首版尚未完成。

最新大气介质检查点（2026-10-29）：1359 Node（46项原规格在wrapper内）、strict4、ordinary3/147输入；53组浏览器证据（46本候选、7同SHA复用）。真实T/MS、原数值门限、三档质量及预算/submit/取消/退休已验收，见 [介质验收](acceptance/atmosphereMedium.md)。普通Sky/AP、天体、完整HDR/TAA和性能继续，模块11仍partial。

最新同帧输入检查点（2026-10-29）：真实当前深度/view借用和原共享重建已验收，1349 Node、strict4、ordinary3/147输入、Scene14/Resource9，52组有效浏览器证据（50本候选、2同SHA复用）。实际Box在同encoder采样重建9→7m，空场景清深度、DPR/失败恢复/失效借用及零资源退出通过。见 [同帧输入验收](acceptance/sceneDepthInputs.md)。完整环境、双HDR、TAA与全分辨率性能继续。

最新实际Scene检查点（2026-10-29）：普通Backend保留Pass执行及颜色目标GPU所有权验收，1342 Node、strict4、ordinary3/147输入、Scene14/Resource9，51组浏览器证据（48本候选、3同SHA复用）。默认每帧仍1个native surface pass，四格式实际读回、失败恢复与资源归零通过。见 [真实帧图/颜色目标验收](acceptance/sceneFrameGraph.md)。完整环境、双HDR、TAA、MRT/motion和性能仍在迁移中。

最新坐标入口检查点（2026-10-29）：经纬度与Web Mercator米制输入现可通过公共core原计算器生成同一ECEF/ENU摆放；1327 Node、strict4、ordinary3/143输入、Scene14/Resource9，50组有效浏览器证据（39本候选、11同SHA复用），实际模型完整截图相同。见 [坐标入口验收](acceptance/coordinateInputs.md)。完整迁移仍进行中。

最新CPU准备检查点（2026-10-29）：Pass词汇与帧图依赖/生存区间已验收，1322 Node、strict4；普通三入口143输入及输出与前一检查点字节相同。50组浏览器证据按全部身份复核，本纯CPU切片不重跑GPU；普通Scene附件/执行尚待接入。见 [帧图准备验收](acceptance/frameGraphPlan.md)。

最新功能检查点（2026-10-29）：缺失影像策略、最近有效父图与空覆盖已在经纬度/Web Mercator验收；1276 Node、strict4、三入口143输入、Scene v14/Resource v9、50组有效浏览器证据（本候选39、SHA复用11）。见 [缺图策略验收](acceptance/imageryDiscard.md)。完整14模块仍进行中，以下实施历史按当时阶段身份保留。

## 1. 范围与计数

按可单独验收的职责，划分为 **14 个模块：1 个测试基础模块、12 个功能/运行模块、1 个跨模块性能与交付模块**。这是交付单元数量，不是目录数、Worker 数或 GPU Pass 数。全部模块共同覆盖 [首版功能清单](firstRelease.md)，不得以清屏框架或单个模型样例代替首版完成。

优先保持已经验收的功能行为、画质、参数默认值和性能/资源约束。目录与文件可调整为 main/render/resource/shared；原用法映射到 MapZeta API 的差异逐项记录，完整 Cesium shell 仍后置。基本数学以上游@cesium/core 0.1.0为基础，按用户2026-10-30选择维护本地packages/cesiumCore派生版，当前版本0.1.0-mapzeta.3；独立天文计算归core，IO/Worker/GPU留在MapZeta。Cesium 1.146是参照版本，不把整个上游引擎当作运行依赖。

用户要求的固定执行顺序：**先迁原测试代码、测试页和必要夹具 → 确认原断言与来源 → 迁实现 → 跑该模块测试 → 跑受影响模块回归 → 更新状态**。

测试尚无法运行时必须写明缺少的产品能力，不能增加空实现、跳过核心断言或用视觉替身制造通过。旧测试还需真实 Cesium 场景时，先拆清断言和适配边界，不能把旧引擎作为 MapZeta 测试的隐藏执行后端。

## 2. 14 个模块

下表“先迁测试”列是入口，完整起始文件清单及来源校验见 [migrationInventory.json](migrationInventory.json)。它是当前确认的重点入口，不是所有间接依赖的闭包；每个模块实施前补齐必要依赖和测试输入，不能机械复制目录。

| 编号 | 模块与必须保留内容 | 新位置 | 先迁测试/测试页 | 主要依赖 |
| --- | --- | --- | --- | --- |
| 1 | 测试基础与验收页面：原 CPU 规格、真实 Worker/GPU 页面、数值/图像比较、固定输入及结果保存 | tests、examples、tools | 原部署门禁、最小 glTF、MRT、HDR、TAA 的页面/运行器和比较辅助代码；先按后续模块逐项接入 | 当前框架 |
| 2 | 主线程 API 与 Worker 协议：对象句柄、配置、事件/快照、取消/销毁、消息压缩与来源身份 | main、shared/protocol、render/runtime | SceneWorkerBridge/Protocol/FacadeGraph/ObjectHandle/配置与实际 Viewer 生命周期规格 | 1 |
| 3 | 坐标、相机与交互：ENU/ECEF、精度、原缩放行为、透视/正交、未抖动 View | shared/geo、render/scene、main/input | Transforms、Camera、ScreenSpaceCameraController、Reverse-Z 规格和真实相机页面 | 1、2 |
| 4 | 时钟与三档 CMD 队列：逐帧私有任务、60 Hz Worker 用户任务、约 12 Hz 主线程任务、无补跑 | shared/scheduling、main、render/runtime | FrameTaskQueue、FrameScheduler、FrameTaskBinding、Clock/重入规格及 cadence 页面 | 1、2；完整交互依赖 3 |
| 5 | 通用 GPU、Shader、uniform、绑定和资源复用：准备/缓存/退休、失败传播、GPU 所有者 | render/gpu | Backend、uniform 页/快照、mipmap 公共资源与实际 GPU 生命周期规格 | 1、2 |
| 6 | 资源流送、CPU 缓存与加载调度：请求/取消/重试、解码/准备、共享、不再需要的工作舍弃、预算 | resource、shared/data/protocol、render | ResourceStreamingBackpressure/Dedupe、缓存、发布队列、取消/过期需求规格 | 1、2、5 |
| 7 | 帧事务、Pass 与 MRT/GBuffer：submit/discard、布局/尺寸、五 MRT 管理、motion 基础和调试对照 | render/pipeline、render/gpu/GBufferManager | FrameTransaction CPU/硬件、PassDefinitions、GBufferTarget、AttachmentLayout、MRT 真实页面 | 1、3、5 |
| 8 | 基础 glTF：原静态不透明无贴图切片、地理矩阵、刚体/显隐、包围体与释放 | resource/loaders、render/features/model | minimalGltf 页面/Worker/模型参数夹具；保留原资产准入和像素/变换检查 | 1、3、5、6、7 |
| 9 | 地球表面与椭球地形：瓦片生成/选择、LOD、祖先回退、填充瓦片、可见性和加载收敛 | render/features/globe | Quadtree、GlobeSurface 准备/回退/发布/回收规格，原公开地球页面 | 1、3、4、5、6、7 |
| 10 | 多图层影像与纹理数组：原来源、Geographic/WebMercator、重投影、mipmap、层序/混合、跨页有界批次 | render/features/imagery、resource | 纹理数组 CPU/硬件、投影/mipmap、图层变化与回收；原地球/天地图验收页 | 1、5、6、9 |
| 11 | 大气与天体：LUT、视角更新、日月、透射、太阳 Bloom 和已经接受的裁剪/复用行为 | render/features/environment、postProcess/bloom | Atmosphere 参数/调度/资源/硬件、Celestial 像素/覆盖/生命周期及 standard 页面 | 1、3、5、7、9、10 |
| 12 | 后处理与双 HDR：原兼容显示、Cesium HDR、内部 UE 手动 SDR Film/LUT、参数/config 与切换恢复 | render/features/postProcess、main | HDR 入口配置、Cesium 数值/恢复、UE 独立数值参考、原多模式/resize 恢复门禁 | 1、2、5、7、11 |
| 13 | TAA：Off/TAA、真实深度/motion/reactive、历史、两条 HDR、失败恢复和已接受的画质边界 | render/features/temporalReconstruction、pipeline、model/globe | 原 22 组 WGSL 数值、8 jitter 相位、真实双模型/部分反遮挡、切镜/显隐/曝光/profile/resize | 1、3、7、8、10、11、12 |
| 14 | 跨模块性能与正式交付：CPU/GPU 对象复用、通信/GC、完整功能回归、构建身份、成套发布/回滚 | tools、artifacts、各真实所有者 | 原短测/固定随机轨迹/长测、加载/静止/移动指标、实际产物门禁；先迁测量方法和输出合同 | 每个模块同步执行，整体验收在 2—13 后 |

第 5 和第 14 项不是把性能放到最后再做：每次迁移都检查分配、消息量、资源生命周期和相关指标；第 14 项负责最终综合对照。模块内部允许按依赖分小步，但模块通过要覆盖其全部约定能力。

## 3. 实施批次

1. **测试入口与运行约束**：模块 1，随后模块 2、4；先建立可追溯测试账本和页面。帧任务队列是可先迁的独立 CPU 切片，但不能据此声称整个时钟/调度模块完成。
2. **计算与绘制基础**：模块 3、5、6、7。保留相机语义、资源事务和真实 MRT 验证。
3. **模型与地球内容**：模块 8、9、10，先最小 glTF/地理矩阵，再恢复多层地球加载与数组。共同基础复用，不能为两个内容体系创建两套 GPU owner。
4. **完整画面链**：模块 11、12、13，先大气/天体/显示语义，再在真实输入上接回 TAA。
5. **首版综合验收**：模块 14。逐项审计所有功能、参数、页面、画质和性能；仍有缺口则继续保留未完成状态。

这些批次不要求同时创建多个会话/代理。未获用户明确要求不派生代理。

## 4. 测试先行的具体交付

每个模块至少保留以下记录：原测试/页面路径和 SHA、原断言及所覆盖能力、MapZeta 测试入口、必要夹具、真实产品导入路径、命令与结果、未覆盖项。迁移过程中可先出现“实现缺失导致失败”的明确结果，不能用修改期望或删除断言消除它。

测试适配可以调整导入、TypeScript 类型和执行框架；数值期望、图像参照、资源上界、错误/恢复与取消语义的改变需要单独说明依据。Node 规格测试实际实现，浏览器验证使用实际构建的 Worker/GPU；mock 只限外部依赖等必要边界。

原型页面属于验收代码，同样先迁并标记其前置能力。页面在前置功能未齐时明确显示缺口，不加载旧正式 Worker 伪装新实现。诊断探针不进入普通产品 bundle。

单模块通过后运行受影响模块回归；完整长测集中在适合的集成节点，不能每个小文件都跑一次十分钟。性能保持初始化、完全就绪静止和移动加载三个窗口；默认 20 层，按当前主显示器物理分辨率。历史 100 层能力/证据保留，129 层场景继续停止。

## 5. 源码与验收身份

主要实现来源是旧工程 2026-10-27 TAA 正式 manifest 的 sourceStore，共 1864 个构建输入；它包含尚未提交成果，不能仅从 HEAD 重建。未采用的工作区候选不能混入迁移。

MRT/GBuffer 的四份独立基础源码未进入该正式 Worker 依赖图，但与 2026-10-26 已通过硬件门禁的提交清单 SHA 一致，另列为独立已验收来源。Pass 定义文件的工作区内容与较早提交清单不同，采用当前正式 manifest 的版本，不能混用两个时代的状态表。

测试文件也要核对版本。清单会区分“与原已验收提交一致”和“当前测试参考，仍需核对对应验收”，后者不能仅凭文件存在宣称已通过。旧实验中不属于已验收能力的测试/优化不自动纳入产品。

## 6. 当前状态

已完成的是新框架：TypeScript 工具链、@cesium/core 引入、三个独立入口、Worker 直连握手、真实 WebGPU 清屏、显式状态查询、resize/销毁/失败清理，以及框架自身的 11 项单元与 7 组浏览器功能检查。结果见 [框架记录](frameworkStatus.md)。

已开始第 4 模块的独立 CPU 切片：先迁原 FrameTaskQueue 的 12 项规格，保留缺实现时的失败，再迁 TypeScript 队列实现，12 项全部通过；框架与迁移测试合计 23 项通过。详见 [队列迁移记录](../artifacts/migration/frameTasks/provenance.json)。

随后完成三档队列真实绑定：Worker 声明式模块、60 Hz 任务、逐帧私有 Scene 准备、约 12 Hz 主线程本地任务、once/取消/销毁、异常传播和低频已提交状态。35 项单元、6 组绑定浏览器检查及原 7 组框架回归通过，见 [切片验收](acceptance/frameTasks.md)。

又完成原生调度/限帧切片：保留 57 项原量化测试和 4 项调度测试，新增 3 项真实帧运行链验证；单元累计 99 项通过，原生浏览器 4 组及已有绑定/框架回归通过。见 [调度验收](acceptance/frameCadence.md)。

又完成原生 Clock 基础切片：直接使用 core Clock，接入逐准入帧 tick、显式配置和手动推进；9 项原生行为、5 组真实 Worker 时钟检查通过，累计单元 108 项。见 [时钟验收](acceptance/clock.md)。

这些结果不等于原测试已经迁完，也不等于 14 个模块中的完整模块通过。当前未迁地球、影像、模型、大气、HDR、TAA、五 MRT；主线程 Clock 事件反馈/重入、资源加载预算/完整 cadence 诊断和多对象协议仍待迁移；全局目标保持未完成。

模块 3 已验收固定参考系数学：直接采用 core 的 FixedFrameTransforms（同时名为 Transforms），保留 22 项原局部坐标/HPR 行为断言及 2 项身份/地理精度检查。累计单元 132 项，真实浏览器数学和原框架回归通过。见 [地理计算切片](acceptance/geographic.md)。Camera/输入/Reverse-Z/GPU 精度仍未迁入。

又完成独立深度准备组件：原 11 项投影/逆投影/精度/发布规格及 9 个真实 WebGPU 数值样本通过，累计单元 143 项。见 [深度准备切片](acceptance/depthState.md)。该类尚未接入普通 Scene 的 Camera/绘制链，不据此声称完整 Reverse-Z 通过。

随后接入 Worker Camera/FrameView 基础：7 项原三维 Camera 行为与 4 项矩阵/失败保留验证通过，累计单元 154 项；真实相机 4 组及任务/调度/时钟/框架回归通过。见 [相机基础切片](acceptance/camera.md)。ViewDepthState 已进入正常 Worker 图，输入/严格原缩放、原 home/flyTo、glTF/globe 画面与完整 Reverse-Z 仍待迁移。

模块 5 已通过 uniform 页基础：17 项原基础页规格、3073 槽位/四页/三次真实 GPU 提交和活动帧退休通过；累计单元 171 项，受影响浏览器回归均通过。见 [uniform 页切片](acceptance/uniformPages.md)。原合并规格中的 consumer/scope/mesh、完整 Shader 和真实绘制仍待迁入。

随后通过 uniform 值历史与认证 scope：保留原 16 项历史/撤销/取消断言，真实 GPU 验证 A/B/A、跨帧 B/A/B 和取消后新值、稳定地址、零第二轮上传与活动帧退休。累计单元 187 项，原 uniform 页及框架回归通过。见 [值历史切片](acceptance/uniformValueHistory.md)。地球 mesh/Scene、完整 Shader 和普通绘制消费者仍待迁移。

模块 7 通过独立五 MRT/GBuffer 管理基础：原布局 5 项、目标 5 项及真实六纹理光栅化/读回、稳定视图、原子 resize、分配失败回滚与活动编码后退休通过，累计单元 197 项。见 [GBuffer 管理切片](acceptance/gBuffer.md)。原完整 Scene 前向/MRT 与相机 motion 门禁仍未迁入，不以固定值硬件夹具计作场景能力通过。

原生提交/资源帧事务随后通过：9 项原核心提交/失败/结算行为加 1 项生命周期，真实 GPU 原硬件数据、活动帧取消、上传失败重试和提交后异常通过；正常 Worker 清屏已接入统一事务。累计单元 207 项，相关正常 Worker 和 GPU 回归通过。见 [帧事务基础](acceptance/frameTransaction.md)。AA/后处理/影像/TAA 的专用参与者仍待迁入，不声称原完整套件通过。

模块 5 的准备期 group/pipeline layout 缓存随后通过：原 8 项缓存行为与 8 项捕获/清除/失效等检查、真实四组 GPU 执行、稳定布局和 native validation 失败缓存通过；补查修正 joined pending 请求在设备失效后返回旧句柄的问题。累计单元 223 项，受影响资源/事务/框架回归通过。见 [Shader 布局缓存](acceptance/shaderLayouts.md)。完整 interface/packing/Shader 编译/draw binding 仍待迁入。

Shader 编译诊断基础随后通过原 8 项数据契约及 5 项 mapper/report CPU 断言，累计单元 236 项。见 [诊断数据验收](acceptance/shaderDiagnostics.md)。原生编译生产者和完整 Shader 仍未迁入，未以 CPU 报告代替 GPU 成功证据。

Shader 模块 handle/cache 随后通过原 13 项生命周期与 4 项补充、真实 native 编译/执行/失败/最终释放/迟到隔离，累计单元 253 项。见 [模块缓存验收](acceptance/shaderModuleCache.md)。CompilerRuntime 的能力/entry-point/Artifact 准入仍未计通过。

WGSL source/Compiler 切片随后通过原 12 项行为（按单 Backend 适配 listener 所有权）与 8 项补充，累计 273 项；真实 GPU 编译、源码行映射、失败缓存与 capability 阻断通过。见 [编译器验收](acceptance/shaderCompiler.md)。此处采用显式不可变 WGSL source API，完整旧 Recipe/Artifact/interface/packing 和 pipeline/binding 尚未验收。

Compute/render 管线切片随后通过原 21 项行为与 5 项补充，累计 299 项；真实 native async 编译、并发复用、GPU 计算/光栅输出和失败/失效通过。见 [管线验收](acceptance/pipelines.md)。原 warmup、完整 interface/packing、绑定及普通内容仍待迁入。

GPU 资源身份/退休基础随后通过 10 项检查，累计 309 项；真实 uniform 使用、纹理/view/sampler 退休、逻辑设备失效后的物理清理和受影响回归通过。见 [资源基础验收](acceptance/gpuResources.md)。这是 BindGroup cache 的前置所有权证明，不等于完整原绑定套件通过。

BindGroup 缓存随后通过 35 项 MapZeta 测试，累计 344 项；原 35 项均记录保留或结构替代的对应，不声称逐字执行。真实动态 uniform、native view/sampler、失败缓存和编码后退休通过，补充修正 clear 不能绕过实际 hash/native in-flight 容量。见 [绑定缓存验收](acceptance/bindGroups.md)。完整数值 packing/DrawBindingCompiler 和内容仍待迁入。

原生 uniform 布局/打包随后通过原 66 项（128 条断言）与 8 项补充，累计 418 项；真实 WGSL 独立结构验证 192 字节数据、两次矩阵/bool 更新与 integer 位保持。见 [打包验收](acceptance/uniformPacking.md)。private prepared writer 不重复检查稳定 source/target，输出视图复用；layout reference/DrawBindingCompiler 和普通内容接入仍待迁入。

Uniform 布局引用随后通过原 13 项与 4 项补充，累计 435 项；真实 GPU 验证 80/112/128 字节块、五字段跨线程复制和零资源遗留。见 [布局引用验收](acceptance/uniformLayoutReference.md)。完整绘制绑定与普通内容仍待迁移。

绘制绑定准备随后通过原 16 项行为适配与 6 项补充，累计 457 项；真实 GPU 验证动态 uniform/storage 地址、固定命令存储、两帧零 BindGroup 创建和编码后退休。见 [绘制绑定验收](acceptance/drawBindings.md)。旧任意 uniformMap/AutomaticUniformRegistry 由显式稳定数值源替代，完整 Cesium shell 未迁移；普通内容仍未接入。

模块 6 的独立资源结果发布队列随后通过原 24 项与 3 项补充，累计 484 项；真实 Worker rAF/submit 验证四次完成帧的 FIFO 保证、默认 timer 和 bitmap 取消。见 [发布队列验收](acceptance/publicationQueue.md)。原 2 项 Bridge 集成未运行，真实资源协议/请求/共享/背压仍待迁移。

原生 Fetch/XML 传输随后通过原 12 项和 5 项补充，累计 501 项；真实 Worker HTTP 验证 binary/Blob/JSON/XML、字符集、metadata、HTTP/断连/取消。见 [Fetch 传输验收](acceptance/fetchTransport.md)。资源请求/取消调度客户端与完整背压仍待接入。

资源双 Worker 直连切片随后通过原 11 项背压/本地解码与 2 项发布集成对应，加 15 项补充，累计 529 项；真实独立 Scene/Resource Worker、MessagePort、HTTP/原生图像/取消和 GPU 帧发布通过，8 项受影响回归通过。见 [资源客户端验收](acceptance/resourceClient.md)。普通图已接入实际资源服务，53 份可达产品源码；共享/缓存、完整需求调度和普通 cadence deadline 接入尚未完成，模块 6 仍为部分完成。

在途 Blob 下载共享随后逐项验收：原 2 项共享/独立取消 + 10 项补充，累计 541 项；真实双 Worker 网络计数、独立 Blob/metadata、最后订阅者取消及实际 native credit、GPU 持续提交通过，相关三项回归通过。见 [Blob 共享验收](acceptance/resourceSharing.md)。原图像克隆/操作与 flags 分离、实际事务缓存仍未计通过。

图像 canonical/独立克隆随后逐项验收：补齐原 Dedupe 图像克隆与 key/操作/flags 两组，15 项图像测试及 1 项 Blob 配额回归通过，累计 557 项。真实 PNG、双 Worker、原生独立 clone/取消/源生命周期和五项回归通过，见 [图像共享验收](acceptance/imageSharing.md)。修正 raw record 重复计费，但保留实际网络、local/pub 和逻辑请求上界；原事务缓存 Dedupe 最后一项仍未计通过。

普通帧加载预算/发布窗口随后验收：原 7 项时间窗/队列片/准备配额行为和 9 项补充，累计 573 项；54 份普通可达输入，真实 Worker/GPU 启动关闭、完成帧 cutoff、暂停/恢复和八项受影响回归通过，见 [加载预算验收](acceptance/loadBudget.md)。固定九样本存储，不迁逐帧参数检查；帧准入算法保持原样。实际 globe/GPU staging 消费者、公开加载 ratio、缓存与完整调度仍待迁。

原生 IndexedDB Blob 存储随后验收：两个原规格 23 组仅改生产 import，真实 Worker/IndexedDB 全部通过；补 1 组既有 schema-1 policyEpoch 默认值恢复后 24/24 通过，包含原 32 MiB/2048 项容量场景。Node 单元仍 573 项、四环境类型、54 输入普通构建和 Viewer/Worker 回归通过。见 [存储验收](acceptance/indexedBlobStore.md)。Jasmine Core 7.0.2 仅作为测试依赖，正常产品图不包含；底层尚未接入普通缓存服务/协议，整体缓存仍待完成。

资源侧 HTTP Blob 缓存随后验收：原 8 项策略 + 10 项代际共享、4 项真实 HTTP 与 2 项实际准入/退休，共 24/24 通过；Node 单元 573 项、四环境类型、54 输入正常构建和 Fetch/Viewer 回归通过。见 [HTTP 缓存验收](acceptance/resourceBlobCache.md)。修正最后订阅取消早于 native 结束、接受写入排队无 bytes/entries 上界的两个已复现问题；直连缓存控制/lease 与 Scene 绑定仍未完成。

资源 Worker 直连缓存控制随后验收：585/585 Node、9/9 真实 Worker/IDB、四环境类型与 60 输入普通构建通过；六项受影响回归通过。见 [缓存控制验收](acceptance/cacheControl.md)。初始化真正打开 IDB，注册/失效/clear/CAS、旧连接隔离和 native 失败释放通过；Blob lease、one-way notices 与 Scene/provider 仍未计通过。

缓存 Blob 字节租约随后验收：598/598 Node、11/11 真实 Worker/HTTP/IDB/WebP、四环境类型和 61 输入构建通过，七项受影响回归通过。见 [字节租约验收](acceptance/cacheLeases.md)。真实 current、共享独立 Blob、一次性单向 ACCEPT/RELEASE、取消/迟到结果、跨连接失效和 100 轮零 ledger 已通过；协议 v4 明确拒绝控制专用 v3，旧 v3 快照保留。Scene/provider 绑定与完整调度仍未完成。

页面环境/资源相对地址随后验收：605/605 Node、真实双资源连接与实际 Viewer HTTP/图像/cache 路径通过，四环境类型和 62 输入普通构建通过。见 [地址验收](acceptance/resourceAddress.md)。保留原 URL facts/默认端口/相对 server-key；全局环境改为连接内不可变所有权，帧内无解析。scheduler 限额/priority/retry 与内容舍弃仍未计通过。

每服务器准入随后验收：614/614 Node、四环境类型与 63 输入构建通过，真实双 HTTP 每源限 1/总 native 2 的独立服务端并发检查通过，八项受影响回归通过。见 [服务器验收](acceptance/serverAdmission.md)。保留默认 18、自定义 23、batch 查询/配置更新；取消额度等真实 native 完成，ready host list 不扫描阻塞请求。忙时返回有界等待操作的 API 差异有记录；原 scheduler priority/heap、retry 和需求舍弃未计通过。

等待请求优先级随后验收：628/628 Node、四环境 strict 与 64 输入构建通过；实际 HTTP 四阶段普通排序、更新、缓存/图像共享订阅取消顺序正确，九项回归通过。见 [优先级验收](acceptance/requestPriority.md)。原 20 项升序/反向有新 API 对应，未逐帧轮询函数；共享 canonical 使用最好 live demand，系统控制不受业务数值饿死。queue=20 的容量/淘汰与 retry/需求舍弃仍未计通过。

等待队列容量随后验收：636/636 Node、四环境 strict 和 65 产品输入构建通过；真实 HTTP 排序、低优先级本地淘汰、原 1→3→2 缩容和十项回归通过，见 [容量验收](acceptance/requestQueueCapacity.md)。1000 个图像淘汰/补位迭代退出、账本全零。保持原特殊缩容断言，未将手动重新请求算自动 retry；retry/内容需求舍弃与完整模块仍待迁。

Scene 本地 Fetch/图片有限重试随后验收：650/650 Node、四环境 strict、65 产品输入构建通过；真实 HTTP 失败/拒绝/次数/恢复、原生图片解码三条重试路径、共享及十一项回归通过。见 [重试验收](acceptance/requestRetry.md)。保留逻辑 owner 上界，每次 native 尝试独立 id，取消后的迟到决策不能重启。每操作不可变策略是新 API，完整可变 Resource、cache retry、Scene/provider/需求舍弃与内容预算仍待迁。

模块 8 的静态 glTF 资产准备随后验收：665/665 Node、四环境 strict、独立 native Worker JSON/GLB/外部 buffer 与原 Box/triangle/BLEND 对应通过，见 [资产验收](acceptance/gltfAsset.md)。普通仍为 65 产品输入，CPU helper 未接进正式运行图；主线程模型句柄/地理矩阵、真实资源加载所有者、GPU consumer 与原像素/遮挡/HDR/取消门禁未完成。

正式资源通道模型来源随后验收：681/681 Node、四环境 strict、67 产品输入构建、实际 Scene/Resource Worker/HTTP/WebGPU 和十三项回归通过，见 [模型来源验收](acceptance/modelSource.md)。协议 v5 同步端点，model CPU work 复用 native/publication 上界；metadata 不停放 native 状态，Scene 正常调度外部文件。复现并修复未引用 buffer 的无关 404 失败，原生发送端数值分配实际分离。GPU consumer/上传预算、主线程模型句柄/地理矩阵、普通 Scene 模型绘制与原像素/HDR/遮挡门禁仍未完成。

普通 Viewer 模型绘制随后接入并验收：690/690 Node、四环境 strict、81 产品输入，正式双 Worker/HTTP/GPU 真实像素及八项回归通过，见 [最小模型绘制](acceptance/minimalModel.md)。主线程地理矩阵、模型句柄/显隐/缩放/变换、受预算约束的上传、Reverse-Z 深度、取消/暂停恢复和稳定帧资源复用已通过；普通 Viewer 已能绘制模型。Scene 协议 v2、Resource v5；原地球遮挡/HDR/TAA 门禁仍待依赖，14 个完整模块仍未整项通过。

椭球根表面随后接入并验收：713/713 Node、四环境 strict、90 产品输入，正式 Viewer 地球/模型共深度像素和十三项受影响回归通过，见 [椭球绘制基础](acceptance/ellipsoidTerrain.md)。16×16/裙边/UV/索引与旧固化 CPU 参考对照，正式 Resource Worker 真 transfer，稳定资源和两方向独立退休通过。当前 Scene v3、Resource v6。显式 globe 选项仅开启原两根，完整四叉树选择、LOD/祖先回退/填充、默认启动地球、影像与后续画面链仍未迁完，不以根表面替代整个模块 9。

四叉树 CPU 基础先推进到 745/745 Node，通过原 Tile/WebMercator/LRU 41 条切片、21 阶段原选择队列和包围体数值对照；当时普通页面仍是两根。此阶段身份保留在 quadtree/cpuFoundation.json。

随后普通 Viewer 的四叉树选择、SSE/DPR、原网格地平线裁剪、祖先覆盖、真实资源加载/取消、LRU 与收敛接入通过：763/763 Node、四环境 strict、三入口/97 产品输入。普通页面远景到 1 级、近景到 7 级，迟到/销毁/同设备恢复与 native/publication/logical 均为 1 的进度验证通过；修正了额外派发任务自占唯一额度、三轴椭球与中心相机适配问题。见 [四叉树验收](acceptance/quadtree.md)。当前 Scene v4、Resource v7；原 fill 生产、默认地球异步启动及交互/高度/影像关联仍待完成，不计模块 9 整项或完整 14 模块通过。

默认地球与异步启动随后通过：省略 globe 创建 WGS84 椭球、false 关闭、初始隐藏后显示恢复；首个真实地形结果尚未交付时，Viewer/表面创建已完成且实际帧持续提交。763/763 Node、四环境 strict、三入口/97 输入及 11 项相关浏览器门禁通过，见 [启动验收](acceptance/globeStartup.md)。Scene v5 明确区分新初始化确认语义，Resource 仍 v7。填充瓦片 frozen 来源及完整原 specs 已保存但尚未实现；完整迁移继续。

填充瓦片 CPU 几何随后通过：788/788 Node、四环境 strict、三入口/99 输入；22 组冻结原版数值覆盖 fan/9×9 曲率网格、粗细邻边/角点、跨日期线和 dirty source，另验证所有权与三轴输入。共用 16×16 网格/包围体抽取后，五项真实普通 Worker/场景回归通过，见 [填充几何切片](acceptance/terrainFillGeometry.md)。原同步 Heightmap 表面计数 NaN 与新显式 81 的差异单独记录，几何和拓扑完整比较；本轮未迁法线/材质。Scene v5 / Resource v7 不变，邻接传播、CPU mesh 有界保留和普通 Scene 填充准备/发布仍待迁入，模块 9 和完整迁移均未整项通过。

邻接传播随后通过：803/803 Node、四环境 strict，新增七组原 BFS/粗细/高度关系与八组准备等待/身份/版本/退休测试；复现并修正旧 mesh record 必须读取当前 tile.fill 状态的迁移差异。三入口/99 源码及 12 个构建输出与几何检查点 SHA 完全相同，传播器尚未接普通 Scene。见 [邻接传播切片](acceptance/terrainFillPropagation.md)。实际 Resource CPU 请求、有界数据保留、普通 GPU 发布和真实场景填充门禁仍须完成，不将纯算法验收算作模块 9 完成。

填充真实资源通道随后通过：829/829 Node、四环境 strict、三入口/101 输入；22 组原数值在正式 Resource Worker 计算并真实 transfer，单 native/publication/logical 额度下继续出帧、取消/恢复、GPU 上传/退休和销毁通过，18 项相关浏览器门禁通过。修正连接关闭后 remote owner map 已清空但计数仍为 1 的账本错误；普通取消的真实额度等待保留。见 [资源通道验收](acceptance/terrainFillResource.md)。Scene v5 / Resource v8；普通地球的填充需求、CPU 数据有界保存和发布/绘制仍待接入，完整迁移继续。

普通地形 CPU 来源与跨帧传播随后通过：834/834 Node、四环境 strict、三入口/102 输入、19 项相关浏览器门禁。16×16 源高度/T 与四组冻结原数值对照，正式 Resource 三通道 transfer，普通 tile 共享拓扑并随 LRU/销毁释放；10 块驻留为 93,148 字节，销毁归零。比较实际邻边身份后复现并修正 CPU 等待跨 Scene 帧时的传播分类失效，改用两个瓦片标量和独立代际。见 [CPU 来源/代际验收](acceptance/terrainCpuOwnership.md)。Scene v5 / Resource v9；实际普通 Scene 填充需求与绘制仍未完成，完整迁移继续。

普通地球填充随后接入并验收：839/839 Node、四环境 strict、三入口/105 产品输入，11 组受影响浏览器门禁通过。准备覆盖保留目标叶，实际绘制维持原祖先覆盖；正式 Resource 填充、预算内 GPU 准备、真实像素、native 原子替换并复用 bindings/uniform、近景取消/隐藏/销毁与晚到 binding 恢复通过。新增两项失败复现并修正图重启提前清掉 dirty 状态的异步错误。见 [普通填充验收](acceptance/terrainFillGlobe.md)。Scene v5 / Resource v9 不变；原输入/缩放、完整高度消费者、影像和后续画面链继续迁移，不将此切片算作完整模块 9 或首版完成。

相机射线/地形求交与直接导航随后验收：866/866 Node、四环境 strict、三入口/106 输入，12 组受影响浏览器门禁通过。CSS 射线、椭球及当前 native/fill 三角查询、main→Worker 显式 move/zoom 和正交 ground-distance 已接入；4 组原 16×16 网格及实际填充的 9×9 独立原交点保持。Scene v6 / Resource v9；真实 DPI/移除/销毁恢复通过。见 [导航基础验收](acceptance/cameraNavigation.md)。原鼠标/触摸、惯性、屏幕缩放锚点/碰撞/限距与其余相机能力仍待完成，不能将直接 Camera 方法等同于完整交互。

原三维滚轮/缩放锚点/惯性随后接入并验收：922/922 Node、四环境 strict、三入口/112 产品输入，13 组浏览器门禁通过。20 组原滚轮/末尾碰撞数值、8 组原真实网格高度和两组无输入碰撞收敛序列通过；普通 DOM→同一 Scene FIFO 单向消息→现有 60 Hz prelude→Camera→实际提交已接通。真实高度只按位置/网格发布版本重查，不建第二棵缓存树；修正了自定义椭球相机换算仍使用 WGS84 的迁移差异。Scene v7 / Resource v9；正交/DPR/禁用而持续出帧/blur/暂停/移除/重建通过。见 [滚轮输入验收](acceptance/cameraInput.md)。拖拽/触摸、真实 depth 生产者、完整高度消费者、影像与后续画面链继续迁移；完整 14 模块目标仍进行中。

原三维左键拖拽随后接入并验收：963/963 Node、四环境 strict、三入口/113 产品输入，14 组浏览器门禁通过。23 组原 pan/look/rotate/strafe/连续手势/短拖惯性数值通过；实际 DOM pointer capture、60 Hz movement 合并、同通道 down/up 与松手前 pending movement 通过。补测发现地面碰撞错误重算正交宽度，先保留 10→1001 米失败，再按原直接 position 写入修正；35 步原位置/固定宽度对照通过。Scene v8 / Resource v9；普通 Viewer 原位姿/DPR/禁用但连续出帧/惯性失焦/移除/销毁通过。见 [左拖验收](acceptance/cameraDrag.md)。中右键/修饰键、倾斜、触摸、真实 depth 生产者及后续画面链仍继续；完整 14 模块迁移未结束。

原右键缩放和 Shift＋左键观察随后接入并验收：1000/1000 Node、四环境 strict、三入口/115 产品输入，15 组浏览器门禁通过。24 组原真实 event handler/aggregator/完整控制回合验证右拖、look、混合惯性、hover 和 modifier 转移，纠正上一切片“左拖会关闭 wheel 惯性”的错误假设；缩放关闭 spin，反向不成立。主线程只传 raw button/modifier/位置/时刻，Worker 共享稳定手势容器并保持原动作顺序；hover 只在滚轮惯性需要时按起止订阅发送，实际浏览器验证结束/暂停后无闲置流量。Scene v9 / Resource v9；原右拖位姿、独立 look 开关/DPR/销毁及既有地球/模型/左拖回归通过。见 [右键/Shift 验收](acceptance/cameraMouse.md)。中键/Ctrl 倾斜、触摸、真实 depth 和后续影像/大气/双 HDR/TAA 仍未完成，不以本切片代替完整模块或性能验收。

原中键/Ctrl 左右键倾斜随后接入并验收：1030/1030 Node、四环境 strict、三入口/117 产品输入，16 组浏览器门禁通过。26 组原完整事件、局部 Camera transform、椭球/地形倾斜及内外碰撞顺序数值验证高低空/地下/正交/自定义椭球、倾角/惯性与 modifier 转移。新增内部 CameraOrbit/CameraTilt，保持原 pivot、spin/tilt 共用 looking 标志、碰撞后方向基和正交宽度语义；实际三种 DOM 手势、独立开关/0 倾角/DPR/销毁通过。Scene v10 / Resource v9；所有既有鼠标/地球/模型回归通过。见 [倾斜验收](acceptance/cameraTilt.md)。触摸、真实 depth、完整高度消费者及影像/大气/双 HDR/TAA 和综合性能继续迁移，14 模块目标仍进行中。

原生单/双指触摸随后接入并验收：1062/1062 Node、四环境 strict、三入口/118 产品输入，17 组浏览器门禁通过。23 组原 PointerEvent/aggregator/完整控制回合验证单指、pinch 距离/角度高度、角度跨界、接触数转换、第三指/取消、独立开关和无额外 pinch 惯性；main 复用 packet/数组/点并按真实边界发送，Worker 拥有几何/动作。普通 Chromium 原生触摸→Viewer→Worker→WebGPU 验证单指原位姿、实际双指缩放/倾斜、松手稳定、DPR/禁用/cancel/销毁，全部既有鼠标/地球/模型回归通过。Scene v11 / Resource v9；见 [触摸验收](acceptance/cameraTouch.md)。下一项进入影像数组和普通画面链，随真实消费者补齐加载/高度/FrameGraph，继续大气、双 HDR、TAA 与整体验收；未运行本轮完整性能，14 模块目标未结束。

通用颜色纹理 mipmap 前置服务随后验收：1082/1082 Node、四环境 strict、三入口/118 产品输入，23 组相关浏览器门禁通过。20 项原行为适配、6 项原硬件像素/格式/NPOT/sRGB/100 轮和 1 项实际帧退休在真实 Backend 执行；保留原 Shader/native 采样，按 parent/mip 复用 view，同格式共享管线，临时绑定随准备期退出。首轮硬件发现并修正 COMPUTE/FRAGMENT visibility 错误，失败完整保留。Scene v11 / Resource v9 不变；见 [mipmap 验收](acceptance/textureMipmaps.md)。当前仅独立真实 GPU 消费者，尚未进入普通影像链；下一项继续数组池、重投影、source/layer 和普通地球影像发布/绘制，完整 14 模块及实际分辨率性能尚未完成。

影像纹理数组池资源准备随后验收：1098/1098 Node、四环境 strict、三入口/118 产品输入，24 组浏览器门禁通过。保留原三页/384 字节 CPU admission 断言，另补 15 项；7 项原硬件行为以新 receipt/实际帧事务适配，另以真实 mipmap→array 和旧帧/复用层像素验证 queue 顺序，共 9 项 native GPU 通过。每 source 只有一份 residency、第三物理页按层序拆批、页总预算与 512 空闲 memo 有界，不恢复旧 WeakMap 树或快照回放；旧 snapshot/external-compute 断言差异明确记录。Scene v11 / Resource v9 不变；见 [数组池验收](acceptance/imageryArrayPool.md)。普通影像图层仍未接入，继续重投影、URL source/layer、普通瓦片发布/绘制和其余首版功能；不计完整模块 10 或 14 模块目标完成。

Web Mercator 重投影准备随后验收：1132/1132 Node、四环境 strict、三入口/118 产品输入；25 组浏览器证据核对（本轮执行重投影/mipmap/数组池及两项关联场景共 5 组，其余 20 组按完全相同源码/输出身份复用，不记成本轮重跑）。独立原代码的 2×64 positions/T/indices 精确一致，27 原 CPU 行为组适配+3 补充、4 原 mesh 行为通过；3 个原硬件测试体不变，保留像素/所有 mip/纬度/日期线/100 轮断言，另补 sRGB 和真实帧提前退休，共 5 项 native GPU 通过。linear-lighting base/mip 最大误差 0.6401/0.7649（255 级），与原色空间替代差异 73.2064。Scene v11 / Resource v9；见 [重投影验收](acceptance/imageryReprojection.md)。原始失败保留；source/layer、普通影像发布/绘制、后续大气/双 HDR/TAA 和整体验收继续。

URL 模板来源/请求生命周期随后验收：1170/1170 Node、四环境 strict、三入口/118 产品输入；37 组有效浏览器证据，本轮执行 28、9 组按全部现存源码/输出身份复用。27 组独立执行原 provider/Resource 的 URL 数值与 11 组配置捕获、真实模块、共享独立取消、交付间隙/版本和错误输入通过；真实双 Worker/HTTP/PNG、503 有限重试、取消后健康请求和账本归零通过。只修正手动调度测试的挂起，不改发布默认额度/限帧器。来源 gate 同时核验 ordinary Resource 和 source-built Scene 两份 metadata。Scene v11 / Resource v9；见 [来源验收](acceptance/urlTemplateImagery.md)。普通 layer/source cache/需求舍弃、GPU 消费与地球影像画面仍待接入，后续大气、双 HDR、TAA 和整体验收继续，不计模块 10 或 14 模块整体完成。

地形与影像映射 CPU 准备随后验收：1208/1208 Node、四环境 strict。35 组独立执行原 ImageryLayer 的选级/范围/覆盖/UV 变换，以及 3 项所有权/空覆盖/ancestor transform 通过；不是完整原 ImageryLayerSpec 迁移。普通构建 118 份输入/输出未变，本类尚不可从普通 Worker 到达；37 组既有浏览器证据只复核全部来源/输出身份，本 CPU 切片未重跑浏览器/GPU。见 [映射 CPU 验收](acceptance/imageryMapping.md)。实际 source/layer 状态、缓存/需求、上传/重投影/数组发布与地球绘制继续接入，仍不计完整模块或首版完成。

影像数组地表 GPU 绘制消费者随后验收：1219/1219 Node、四环境 strict、三入口/118 产品输入，38 组有效浏览器证据（本轮执行 35，3 组按全部现存身份复用）。原 array evaluation body 逐字保留，11 项 consumer 行为适配/补充和 9 个 compositor 像素/生命周期阶段通过；真实 117 个稳定帧无新增 buffer/texture/bind group，退出 277 帧/277 submit、资源全零。新增可选 UV/T 顶点流，仍在同一 surface pass，一瓦片共享 MVP、材质只写实际前缀，alpha 更新写 4 字节。见 [绘制消费者验收](acceptance/imagerySurfaceDraw.md)。该消费者尚未从普通入口调用；下一步接普通 main/Scene 图层、来源/cache/demand、预算上传/重投影/数组发布和地球画面，仍不计模块 10 或完整首版完成。

普通 Viewer 多层影像随后接通并验收：1226/1226 Node、四环境 strict、三入口/136 产品输入，40 组浏览器证据（本候选执行 29、按完整相同身份复用 11）。Geographic/WebMercator、真实 HTTP PNG、mipmap/重投影/数组地表绘制、层序/alpha/共享/取消/错误恢复、单额度进度与父 Globe 移除通过；稳定 78 帧 buffers/textures/bindGroupCreates 不增长。Scene v12 / Resource v9，见 [普通影像验收](acceptance/imageryLayers.md)。20 层只验小图共享功能；固定 120 ms 出帧窗口曾失败、相同代码和断言复核通过，原失败保留且未归因。完整纹理 LOD 祖先回退/目标子瓦片需求、来源 persistent cache/舍弃和全分辨率性能仍待完成；随后继续大气、双 HDR、TAA。14 模块整体保持未完成。

经纬度与 Web Mercator 影像 LOD 随后验收：1231/1231 Node、四环境 strict、三入口/136 产品输入，42 组浏览器证据（本候选执行31、按相同身份复用11）。先冻结并实际执行原 TileImagery 三项参考 spec，再复现无回退时完整底色，接入子瓦片提前需求、真实祖先纹理坐标/投影 mask 转换、native-ready 替换和粗瓦片独立内容需求；两来源各三次截图保持完整祖先覆盖，目标完成后完整替换，缩小/再放大/取消/退出通过。原生等待门禁验证子地形交付前已有4个影像需求、扣留3个真实绑定时仍完整绘制祖先，退出126帧/126submit、资源全零。见 [LOD 验收](acceptance/imageryLod.md)。Scene v12/Resource v9；继续来源持久缓存、discard/严格遮挡舍弃、大气、双HDR、TAA和实际分辨率20层性能，整体目标未完成。

普通影像持久缓存随后验收：1247/1247 Node、四环境 strict、三入口/140 产品输入，47 组浏览器证据（本候选执行36组、按所有现存身份复用11组）。Viewer 分区配置、主线程异步控制、Scene 来源注册/绑定、GPU 后 fresh current/accept/release、匹配失效与 stale 新请求已接通。经纬度/Mercator 各自及同场景混合、真 IDB hit 无 HTTP 增量、策略/CAS/clear 原语义、实际 GPU 准备期间 clear/删除与同设备恢复通过；两投影各阶段196608像素全匹配、稳定30帧无新增GPU资源、退出账本全零。Scene v13 / Resource v9；见 [缓存验收](acceptance/imageryPersistentCache.md)。完整14模块继续，下一项为 discard/严格遮挡舍弃，随后大气、双HDR、TAA和实际分辨率性能；129层仍停止。

保守不透明下层需求暂停随后验收：1265/1265 Node、四环境strict、三入口/141产品输入，48组浏览器证据（37组本候选、11组按全部相同身份复用）。冻结并独立执行原全覆盖判定得到18组CPU期望；实际Geo/Mercator下层在已就绪Geographic全覆盖上层下零新增隐藏下载，alpha撤销/恢复驱动真实HTTP和取消，未知透明性及Mercator根极区缺口不误暂停。发现并修正证明等待地形GPU发布导致先发HTTP再取消的问题，改为真实需求准备阶段结算。Scene v13/Resource v9；见 [暂停验收](acceptance/imageryOcclusion.md)。继续 tileDiscardPolicy、大气/双HDR/TAA和整体验收；只实现单瓦片完整覆盖的原保守证明，未声称多个局部区域union或全分辨率性能通过。


同帧大气视角 LUT 随后验收：1372/1372 Node、strict4、ordinary3/147产品输入、Scene14/Resource9；54组浏览器证据（47组本候选执行、7组完整同SHA复用）。13项CPU证明、6个原单次散射GPU数值样本（含月光/真实太阳被遮挡）、真实Sky/AP/high horizon、正交/物理resize、提交前后故障、迟到取消、部分view失败、medium像素lease/替换与同设备恢复通过。稳定24帧无新增资源、compute pass或writeBuffer。修正权威Camera位置被矩阵反推舍入和失败提交后A视角参数未恢复两处实际问题；保留原失败及朝地视角误作地平线夹具的失败。见 [视角LUT验收](acceptance/atmosphereView.md)。原60组analytic sampling留待真实合成消费者，普通环境/SceneColorTarget、日月/太阳透射Bloom、双HDR/TAA和全分辨率20层性能继续；完整14模块保持active，129层停止。


自然照明CPU准备随后验收：1382/1382 Node（wrapper内46+14项原规格）、strict4、ordinary3/147产品输入和输出保持相同、Scene14/Resource9；54组浏览器证据通过，其中14组因buildMetadata身份变化重新执行，40组按全部source/output SHA复用；没有新照明GPU消费者。迁入原lux/intensity、天体/方向光方向、月相一次应用/真实月距、颜色/快照所有权、配置通知与曝光解耦，及原场景存储/EV/preExposure/sRGB数值。保留新增新月端点测试误设严格零的失败，原公式与14项原断言不变。见 [照明准备验收](acceptance/naturalLighting.md)。普通环境/天体历表/合成/双HDR/TAA和实际分辨率20层仍继续；不能把core缺少天文导出当作天体可以降出首版，129层保持停止。


普通地球受光与原后处理八状态随后验收：1463/1463 Node、strict4、ordinary3/238、Scene19/Resource9，68组浏览器证据（65当前执行、3完整同SHA复用）。原80/128byte/192f32逐位、A/B/A、真实sRGB线性过滤/mip/reprojection、20层三投影九显示组合最大误差1byte（原门限2）、原八状态、24稳定新submit、迟到模型/fill、故障/取消/resize与最终GPU/请求0通过。原八状态不是MRT；保留旧bundle名字误判的更正。回归复现并修正fill/native替换时新建SurfacePassBindings wrapper的问题，原断言不变。见[地球光照验收](acceptance/globeLighting.md)。继续独立前向/MRT、motion/reactive、TAA和主屏20层性能，EOP/XYS精密数据尚未接入；完整14模块仍active，129层测试继续停止。


用户重新确认GPU坐标必须采用Cesium高低位以支持后续卫星轨道。审计发现Reverse-Z已正确，但原RTC/MVP路径没有完成该合同，现补入实际anchor/camera高低位GPU相减，CPU轨道/地理/时间/矩阵仍双精度。1466Node/strict4/ordinary3-240、Scene19/Resource9，69浏览器组（59当前执行、10同SHA复用），1mm固定点边界/1cm地表LEO-GEO距离、双投影和原地球/影像/双HDR回归通过。见[高低位验收](acceptance/highLowPosition.md)。EOP/XYS精密变换与卫星传播未完成，不能套用自然天体近似回退；独立MRT/motion、TAA和主屏20层性能继续，129层停止。

通用资源缓存策略随后实现（2026-11-06）：1829/1829 Node、strict4、构建通过，Scene25/Resource11。`viewer.resourceCache.createCachePolicy({id,category,key,...})` 返回冻结的策略句柄，影像来源和模型通过 `cache` 引用同一句柄，configure/invalidate/clear/checkForUpdates/getStats 改为接收句柄并拒绝其他 Viewer 的句柄；原 `persistentCache` 字段并入 `cache`，原 HTTP RequestCache 字段改名 `httpCache`，模型新增 `cacheKey`。按类别限额，默认总量1GiB、65536条、单条32MiB；Viewer 未配置缓存时策略为惰性句柄，资源照常走网络。修正 `readCachePolicy` 改写冻结输入导致 categories 无法赋值的问题。见[缓存策略设计](design/resourceCachePolicy.md)。两个浏览器验收夹具与工具已改为新接口并通过类型/语法检查，但冷/热浏览器验收尚未运行，不能视为通过；矢量、3D Tiles 接入留待对应模块。

缓存策略20层Esri冷/热浏览器验收（2026-11-06）判定失败：冷启动88.4s写入1840条、热启动12.0s全部命中且画面一致，但热启动仍向Esri发出148个冷启动未请求过的2～4级中间瓦片请求（58个被取消）。缓存写读本身成立，热启动零请求未达成；中间瓦片需求待定位。见[冷/热验收](acceptance/imageryCacheColdWarm.md)。

缓存策略逐条网址复验（2026-11-07）通过：冷启动110.6s下载并写入1360条，热启动7.1s收敛、命中1364，冷启动下载过的1360个网址在热启动被再次请求0次；热启动仅出现63个冷启动未请求过的中间瓦片网址（58个取消、20个补写），画面100%像素差≤4。通用资源缓存策略在20层Esri场景验收通过。见[冷/热验收](acceptance/imageryCacheColdWarm.md)。

单瓦片失败修正（2026-11-07）：此前任一影像瓦片请求或解码失败（如 `ERR_CONNECTION_CLOSED`）都会让整个图层变为失败。现按原 Cesium `TileImagery` 语义，把失败瓦片与被丢弃瓦片同等处理：改用最近可用的祖先瓦片继续绘制，图层保持可用；源或原生发布层面的失败仍使图层失败。影像状态新增 `failedImages` 计数。新增两项测试（目标瓦片失败退回父瓦片；根瓦片失败时该地表瓦片不带此层完成），1831/1831 Node、类型检查、构建通过。浏览器复验未运行；逐瓦片错误事件（对应 Cesium `errorEvent`）尚未向主线程上报。

单瓦片失败浏览器验收（2026-11-07）通过：20层Esri，第8层≥3级全断、第14层全断、其余约5%断开；远景13.9s、近景5.4s收敛，20层始终ready，failedImages 236/322，第8层退回2级父瓦片，第14层不参与绘制，收敛后静止10秒零新增请求，错误事件0。见[单瓦片失败验收](acceptance/imageryTileFailure.md)。

逐瓦片失败通知（2026-11-07）：新增图层开关 `reportTileErrors`（默认 false，可在创建或 configure 时改）和图层句柄 `tileerror` 事件，对应 Cesium `ImageryProvider.errorEvent`。关闭时零记录零消息；打开后 Worker 按帧合并为一条 `imageryTileErrors` 回复（一次性系统帧任务，在下一帧开始发送），主线程按图层分发 `{x,y,level,error}`。新增 Worker 记录/调度、协议读取、主线程分发三项测试，1834/1834 Node、类型检查、构建通过；浏览器复验见下条。

瓦片错误通知浏览器验收（2026-11-07）通过：沿用20层Esri断连场景，序号0/7/13创建时打开、序号2运行中configure打开、其余16层关闭；共241条tileerror分97批到达，每条都对应实际断开的同一瓦片，关闭的16层0条，序号2打开前0条、打开后3条；远景13.5s、近景6.4s收敛，20层始终ready，静止10秒零新增请求。见[通知验收](acceptance/imageryTileErrorEvents.md)。
100 层复测（2026-11-07，单瓦片失败修复后，冻结预算 1/1）：首次完整跑完 600 秒移动、0 错误、恢复后 100 层全部就绪且资源归零。静止 239.95 FPS、最大 11.1 ms 通过；移动 239.77 FPS、最大 35.0 ms、≥25/50 为 2/0 通过；加载 51.6 s 未达 <25 s，网络约比 11-05 慢一倍（连接等待 p50 1452 ms、服务器 p50 587 ms）。场景线程 GC 频率较 11-05 偏高（静止 1.67/s、移动 1.10/s）。见 artifacts/migration/hundredLayerAfterTileFailure/hundredResults.md。

UE 暗部网格对照（2026-11-07，预算2/2结束）：64×64蓝噪声＋逐成功提交偏移替换固定交错梯度噪声；同帧多输出共用偏移，提交失败不推进。旧规则纹理残差相关度0.862→0.009；完整输出GPU时间0.05758→0.09257ms，增加0.03499ms。原UE数值/LUT/54输出、24rAF稳定资源、四类恢复及最终账本0通过；strict4和构建通过。20层普通UE/TAA/standard、2560×1440、20秒238.80提交FPS，整卡GPU均值68.54%含外部负载，不能归因替换。技术检查通过，主观截图/闪烁观感待用户确认；未宣称综合长尾/GC或移动设备验收。见[蓝噪声验收](acceptance/blueNoiseDither.md)。

地面大气方格修正（2026-11-07）：浮点梯度与128列physicalColumn网格同位，真实8710/8710暗部像素确认走地面端点。单Scene替换/恢复证明双线性斜率折点；PCHIP使节点指标下降84.139%，239.60FPS，整卡GPU45.50%→51.12%，成本保留。只改一个采样WGSL并重建三入口；strict4、3692个原生插值查询及原View生命周期/投影门禁、36项HDR旧参考通过。用户核对新旧图后已接受当前三档UE HDR＋TAA视觉效果，并授权固化正式Worker；完整移动长尾/其他设备仍按独立门禁推进。详见[采样方格修正](acceptance/atmosphereColumnReconstruction.md)。
