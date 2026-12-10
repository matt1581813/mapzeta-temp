# 当前迁移进度

**2026-11-10 新增 Terrain-RGB 初版：** 可选创建期来源、无颜色转换的PNG数值解码、Resource Worker网格/真实法线、同级/跨LOD法线接边、共用规则索引、原子剔除元数据及原HDR/TAA/影像链已接入。291项针对性CPU、strict4、主屏2560×1440真Worker和原椭球/模型深度本地回归通过。公开MapLibre曾完整通过；最新60秒复测由只读阶段账本确认3个原生Fetch仍等待、解码/发布/准入队列空，不能宣布当前实源稳定通过。完整证据和剩余范围见[验收](acceptance/terrainRgb.md)。正式产物未替换；不改变原14模块或性能门禁的既有结论，Quantized-mesh/HZB另行实施。

**2026-11-10 底部 Timeline 时间刻度条移植通过：** 从旧 widgets/Source/Timeline 定向移植为 widgets/Source/Timeline 的4个TypeScript模块，新增 timeline:true／viewer.timeline。原刻度HTML、UTC/闰秒、受限区间及71,652轨道像素字节一致；鼠标/触摸、Worker选时、1000输入仅2笔命令、在途销毁及正常GPU/请求归零等20项原生功能检查通过，相关39CPU和strict4通过。main只做DOM/现有低频Clock反馈，Scene Worker继续独占时钟与渲染，无新GPU pass或帧驱动。隔离三入口构建通过，正式40输出未替换；完整回归、性能与Animation仪表盘未做。见[验收与接口](acceptance/timeline.md)。

**2026-11-09 偶发出帧停顿诊断已归档，等待用户重启或启动环境变更后复核：** 本次 41.4 ms 间隔中，NVIDIA 驱动线程等待 Win32k USER 共享临界区 39.5177 ms，匹配释放栈来自 SoftLandingTask.exe 退出清理；驱动随后解除 Chrome GPU 主线程共享 fence 发布路径中的 31.1548 ms 信号量等待。两段重叠，不等于该组件全程独占持锁，也不证明所有历史卡顿同因或驱动有缺陷。310 个本项候选源文件/40 个正式输出 SHA 匹配，无产品或系统设置修改；单次采集 1/1 已终止，旧失败保留。用户决定先记录，后续实际重启或调整启动环境后再看；本轮不追加采集、不视为已修复。续接基线、结论边界和复核步骤见[出帧停顿后续记录](presentWaitFollowup.md)。下文历史记录保留各自当时范围。

**2026-11-02最新证据：** [驻留诊断](acceptance/imageryResidencyAllocation.md)因工具的过期profile判断失败，原生预算已停止、完整事件流/GPU窗口缺失，不算产品失败或测试通过。工具修正及strict4通过；529/529聚合计数限制了简单affinity方案。用原网格生产器＋实采覆盖矩形离线计数，保留一圈相邻三角形后减少14.24%、2个部分索引形状共4620字节，仅是待验证方向。正式492产品/core、460源/40输出与私有SDK/core一致，M14.5未通过，Scene Worker完整渲染边界保持。

**2026-11-02影像逐层算术验证结束：** [预乘累加](acceptance/imageryPremultiplied.md)画质最大差1，两个主要caseGPU降低2.85%/-29.53%均未达原线，已撤回。正式492产品/core和460源/40输出仍与已验收基线一致，预算终止。离线实采输入显示选中tile的30唯一取样跨120draw、draw内重复0；下一步优先核对数组驻留/二页分批的真实成本，不直接添加取样缓存。Scene Worker完整渲染权威保持，M14.5仍未通过。

**2026-11-02八相位缓存结算：** 两HDR、两投影功能组件像素差0，原受影响回归按[实际范围](acceptance/atmospherePhaseCache.md)闭合；GPU成本静止-9.73%/1.70%均未达线，130MiB缓存已撤回。492产品/core恢复，1763CPU/strict4/三正式入口通过；460编译源/40普通输出和私有SDK/core身份不变，候选10文件及失败证据归档。主线程19/0render/0resource、Scene0/194/0、Resource0/0/8，继续保持Worker渲染为主。只有M14.5未完成，所有已终止预算不重跑。

**2026-11-02最新性能切片：** [TAA大气投影候选](acceptance/atmosphereTemporalSampling.md)去掉静止AP重算但未守住质量，按原门槛撤回全部11产品文件。492产品/core恢复，三入口/strict4及1763完整CPU通过；新增两项数学证明保留。影像覆盖与本项全部预算终止。原八相位精确像素缓存尚处设计阶段，没有新产品缓存或完整性能通过声明；M14.5继续，Scene Worker独占完整渲染。

**2026-11-02当前状态：** 原100恢复与独立SDK/core分发已验收，当前20/100完整指标已采齐，只有M14.5综合性能仍未通过。两项影像覆盖求值候选均按预设门槛撤回，492产品/core已恢复验收基线；[最新组件结果](acceptance/imageryCoverageEvaluation.md)保留所有不利数据。Scene Worker仍独占场景/相机/LOD/GPU/Shader/HDR/TAA/原生rAF/submit，资源端专用通道直连；129层与全部已结束长测预算继续停止。下文历史切片保留当时状态。

**2026-11-01新增GPU工作量诊断/恢复缺口：** [实际采样](acceptance/imageryGpuWorkload.md)完成唯一100→20→1→100短诊断，真实GPU pass均值2.704/0.746/0.062/2.849ms；相同36块几何和逻辑图层输入，100层draw却2662→585且PNG最大差11，整轮恢复未通过。灰色/RGB两个本地真实1批/50批对照分别差0/2且正常资源0/Worker退出，未闭合实景原因。仅测试/文档，492产品/core与Scene Worker渲染权威不变；四环境strict通过，未重跑1760CPU/113基线。M10.4/M10.5重新待核对；下一项是选中tile真实源/数组mip/material字节指纹，不改正式Shader/限帧器，不重跑任何已消耗预算。

**2026-11-01独立交付补齐：** [SDK/core分发验收](acceptance/distribution.md)已实际打包、离线独立安装并用公开声明strict消费；包内默认Scene/Resource Worker、XYS、foreign Matrix4创建更新、完整像素恢复、resize和实际Worker关闭通过。首轮npm pack漏119必需文件已留红证据，仅根包增加dist白名单；492产品/core源码不变，main19/render0/resource0、Scene0/194/0、Resource0/0/8，保持Scene Worker完整渲染权威。最终配对归档/身份见`artifacts/migration/distributionAcceptance/releaseManifest.json`。M14.3/M14.5性能仍未通过，不追加已终止20/100/原生对照预算。

**2026-11-01当前续接：** [独立core矩阵入口](acceptance/modelMatrixPackageInterop.md)已修复并验收：2项红绿、1760CPU/strict4/三入口及5组相关native通过，唯一产品改动为ModelProtocol配置边界，完整Scene Worker渲染权威不变。113组全局基线已归档，未将它冒充本入口改动后全部重跑。原100层两槽均已终止，旧恢复失败、新恢复和最终资源0通过但移动166.10FPS/GPU98.70%/92.4ms长尾未记通过，见`artifacts/migration/optimizedCesiumHundredComparison/report.md`。下一步是独立SDK交付门禁及未完成性能范围，不重复原预算。

**2026-11-01 CPU诊断验收/原Backend映射闭合：** 1760CPU/strict4、两组新native通过，真实32帧固定容器复用/失败不发布/接受后异常保留/恢复新帧及两Worker关闭均验证。6项旧queue-span/外部NPVG组合按1864正式SHA来源和首版边界明确后置，非通过；原93现3等价/60API适配/30后置/0待范围核对。见[验收](acceptance/cpuFrameDiagnostics.md)。492产品输入和普通三入口不变；完整14要求账本/旧优化100层对照/最终性能与交付继续，不算全部旧测试或首版通过。

**2026-11-01 有界GPU诊断通过：** 原8项按独立验收工具适配，1754CPU/strict4和timestamp、SceneFrameGraph两组新native门禁通过；121个真实Scene提交、一次窗外读回、0queue completion，失败提交/同source重试与实际输出正确。预建四lane token/字典，原容量和资源边界保持；492产品输入/普通3入口不变。见[验收](acceptance/gpuTimestampDiagnostics.md)。余9项Backend及全14模块/最终性能继续，不算FPS/GC/长尾改善；Scene Worker渲染所有权不变。

**2026-11-01 动态状态/清屏合同通过：** test-only，492产品/core输入与普通三入口保持不变；strict4、两组全新SceneFrameGraph/MRT门禁通过。六个真实Scene提交覆盖native动态状态、深度范围、显式clear/load/discard/只读与draw顺序，缓存1记录/3命中/4重放；资源账本归零。1746CPU沿用父已执行结果，397输入/143脚本逐字节验证，未新跑；验证器首次根lock来源错误如实保留。见[验收](acceptance/gpuPassState.md)。剩余17Backend诊断及全14模块/最终性能继续；Scene Worker保持渲染/GPU/LOD/帧循环唯一所有者。

**2026-11-01 初始化可取消通过：** 公开Viewer.create options.signal只控制创建期，原因原样保留，取消直接关闭两个Worker而不发额外RPC；正常完成即解除绑定。7CPU红转绿、1746全CPU/strict4/普通3入口/5组相关原生门禁通过，真实两个取消窗口、6Worker关闭/正常恢复、整图相同均验证。仅3main文件，Worker两个执行图7项字节不变；见[范围、失败和回滚](acceptance/viewerInitialization.md)。剩余22Backend及全14模块/最终性能继续。

**2026-11-01 图片复制预热与启动设备丢失通过：** Backend初始化一次1×1预热，正常帧不增加等待；两轮红测后44Backend/1739全CPU/strict4/三入口460源码和7组相关原生门禁通过，实际新图片像素、13新帧/仅1冷等待、原生丢失时初始化拒绝/资源清理均验证。见[本项验收](acceptance/externalImageWarmup.md)。产品仅Backend＋新helper两文件，492输入/core与协议不变；剩余23项Backend及完整14模块/最终性能继续，不把功能门禁算作长停顿修复。

**2026-11-01多附件/viewport隔离验收通过：** 原13/22明确API适配，1729全CPU/Backend34/strict4和真实MRT22项通过，942080字节有效读回0差异、三显示分支完整恢复、最终资源/请求0；产品491输入保持不变。见[夹具失败、证据与回滚](acceptance/gpuPassAttachments.md)。剩余29Backend及完整14模块/最终性能继续，Scene Worker渲染所有权不变；本次不追加性能长测。

**2026-11-01 RenderBundle缓存功能通过：** 唯一Scene Worker内复用真实native bundle、支持连续影像范围、实际pass兼容变化与资源退休失效。1728全CPU/Backend33/strict4/三入口459源码及7组原生门禁通过；模型32真实新帧只复用原1个bundle、期内新增0；5MRT/只读/两draw范围GPU等价，双HDR×Off/TAA本帧原代码对照5529600字节0差异。见[全部不利样本、范围和回滚](acceptance/renderBundleCache.md)。491输入、改4产品路径/core不变；跨运行Cesium静态PNG仍有最大1byte差异，不能声称全部截图相同或长尾已修复。31项Backend与完整14模块/最终性能继续。

**2026-11-01地表稀疏uniform上传功能验收通过：** 两个真实移动窗口由7/13降至5次上传/帧，分别多传1248/10880字节，draw数和三张跨版本截图相同；静止仍0上传。原33CPU保持、新4项红转绿、1718全CPU/strict4/三入口458源码、原3073槽及新增真实稀疏字节/重试和4组原生门禁通过。见[证据和局限](acceptance/uniformUploadRanges.md)。只改3个Scene Worker产品文件，490输入/core/协议边界保持，最终资源0；不宣称FPS/GC/原生停顿已改善。继续原RenderBundle、36Backend与全14模块及旧优化100层对照，不重启已结束的20层预算。

**2026-11-01性能观察器停止边界通过：** 停止后submit总数2→16的实际红测已保留；固定104字节停止快照修复测试导出。手动启动停止、真实404中止、正常结束三路径都在Scene继续提交时保持停止数据不变，错误重入/单marker/资源0及strict4通过；490产品/core输入不变。见[验收与范围](acceptance/performanceObserverStop.md)。本项不替代长测或全CPU验收，继续核对uniform上传/RenderBundle与完整14模块；Scene Worker仍是唯一场景和GPU所有者。

**2026-11-01呈现附件简写通过功能验收：** 迁入旧正式Worker的一次性WebIDL选择，稳定真实121帧显式呈现view由1/帧降到0，仍每帧真实画布借用/encoder/submit、3个render pass。原4选择器核心断言与Backend生命周期、150针对/1714全CPU、strict4/三入口458源码通过；16太阳/Bloom状态和18MRT＋3显示SHA与新基线逐项相同，6组相关GPU回归及双HDR/TAA/20层4319移动新帧通过、资源0。见[验收及边界](acceptance/presentationAttachment.md)。只增加选择器行为，其余输出类型适配；core/协议不改，Scene Worker渲染保持。本轮不是新的十分钟性能或GC根因证明，RenderBundle/上传批量化/观察器停止counter、36Backend及14模块继续。

**2026-11-01旧优化Worker匹配对照完成：** 两版192×192真实功能门禁及主屏2560×1440、各60秒静止＋600秒移动均完成，489产品/core和392冻结测试输入前后相同。旧/新移动238.69/239.42FPS、帧CPU均值1.31/0.84ms、GPU均值41.81/39.07%；各1次≥25/0次≥50，最大47.0/47.7ms均无同线程GC重叠，原因未证实；移动GC335/333次、静止26/58次，不能宣称频率改善。见[完整结果及边界](acceptance/optimizedCesiumComparison.md)。旧RenderBundle复用、GPUTexture附件简写仍未迁，移动writeBuffer7.92/45.16每帧需核对批量上传。两轮预算结束，不追加样本；36Backend/旧优化100层对照/14模块总审计继续。用户再次确认Scene Worker渲染权威边界持续保留，已写架构；本轮无产品源码修改。

**2026-11-01原生有限对照完成并补旧优化基线：** 1706CPU通过；MapZeta20兼容场景600秒238.87FPS/最大45.8ms/≥25和50为11/0，原生20为216.89FPS/最大256.7ms。原生100在120秒后近1Hz并恢复失败，排除正常性能比较、不自动重跑，见[对照与证据缺口](acceptance/nativeCesiumComparison.md)。旧正式优化Worker的1864输入/6现行产物已核验，13份历史成果已归档；Geographic2共享URL本地场景与新18级Esri不同，[全匹配新对照仍待执行](acceptance/optimizedCesiumComparison.md)。产品源码未改，36Backend与14模块总验收/性能仍未完成。

**2026-11-01按实际profile驻留与20/100完整流程：** 3个产品文件移除无读者原色材质，冷恢复先准备再采用，27组全新native通过；补充重叠容量测试后35项针对性/1704全量CPU及strict4通过，生产源码不变。当前20层UE/TAA和原100层兼容LOD8各一次600秒均完成、恢复/最终资源0、容量失败0。20层初始原色备用1400→0/数组960→512MiB，但初始化70.164秒、移动最大86.4ms仍未达标；100层移动167.694FPS/GPU均值95.51%/最大75.4ms也未算性能通过。详见[本项源绑定记录](acceptance/imageryProfileResidency.md)。两轮已终止，不追加样本；剩余36项Backend合同、原生同环境对照、14模块总审计及最终交付仍待完成。Low128未采用，129层停止。

**2026-11-01材质事务预占修正通过功能验收：** 109组基线之后20层实测在179.472秒移动前缀处再次容量失败；首发3072槽满，其中准备中原色1063、备用独占796，可回收非活动缓存仅1。真实组件6槽/两笔替换红测复现后，仅在Collection已有dirty入口补材质事务准入与真实结算释放，保留旧画面和原预算，无新等待队列/帧RPC。另修正停止样本汇总误用rAF列的问题，旧样本以真实submit列重算并与trace吻合。1700CPU、strict4、三入口和19组受影响原生门禁通过；见[根因、具体改动与边界](acceptance/imageryMaterialAdmission.md)。完整候选600秒吞吐仍待验证，旧失败留存不自动重跑；整体14模块与100层仍未完成。

**2026-11-01当前109组功能证据及模型地球组合缺口补齐：** 原104组与后补4组GPU边界共108组全部新执行通过，另新增原glTF下沉椭球遮挡/760×600/Cesium HDR与双HDR-TAA四组合门禁通过；隐藏真实地球后下沉模型5375红像素、显示地球为0，退出GPU账本0/两Worker关闭。1696CPU、strict4、普通三入口通过，297src/497普通SHA不变，没有产品补丁。见[模型验收](acceptance/modelGlobe.md)和[当前要求核对](acceptance/firstReleaseRequirementAudit.md)。总表过期等待标记按实际证据修正，Backend36项范围及综合20/100层性能仍未完成；128Low仅参考，129层停止。

**2026-11-01全14模块逐要求总审计启动：** [审计起始账本](../artifacts/migration/firstReleaseAudit/requirements.json)按原计划和首版范围列出14模块、42组检查要求，均尚未因现有状态标签或累计测试数而判为模块完成。当前发现的HDR/TAA、Scene depth、globe lighting旧“等待”文字须回查实际来源及验收，不直接当成产品缺失；同时继续核对剩余36项Backend契约和20/100层性能阻断。已验收切片保持各自范围，下文保留历史记录。

**2026-11-01清屏/附件/失败像素切片通过：** 新8个真实rAF尝试/7提交验证FP32颜色、原生记录后修改对象不影响本帧、拒绝submit保留旧读回、重试与目标失败/resize恢复、退出effect后清除残留depth；普通Viewer初始颜色经调用者数组修改仍正确呈现。1696CPU/strict4、SceneFrameGraph/MRT/时序owner/普通Viewer共4组新硬件门禁通过。产品297src/普通497SHA不变，夹具双重释放首败留存，仅修夹具所有权。见[验收与接口边界](acceptance/gpuSurfaceContent.md)。Backend93现3等价/30API适配、24首版外后置非通过、36待核对；完整14模块及20/100性能未完成，129层停止。


**2026-11-01同帧计算/丢弃重试切片通过：** 新7个真实单帧观测将surface、计算pass、finish、command buffer和submit身份闭合；T两块及高档Sky/AP/horizon共用原帧encoder，失败保持游标/front，重试后才发布，稳定期无计算但仍出新帧。1696CPU/strict4、两大气与帧事务共3组新硬件门禁通过；adapter确认NVIDIA/Lovelace，产品297src/普通497SHA不变。见[验收与NPVG范围](acceptance/gpuComputeSubmission.md)。Backend93现3等价/22API适配、24首版外后置非通过、44待核对；完整14模块及20/100性能未完成，129层停止。


**2026-11-01映射上传/直绘执行切片通过：** 真实Resource Worker/ModelCollection验证偏移前缀排除、36字节顶点及6→8索引补齐；精确32新提交无新buffer/管线/绑定组/RenderBundle，Reverse-Z管线与clear=0正确。1696CPU/strict4、模型像素/HDR合成/五MRT及新增原生门禁共4组通过，产品与497普通SHA不变；三次测试探针/期望失败完整保留。见[验收与明确API差异](acceptance/gpuDrawExecution.md)。Backend93现3等价/21API适配、18后置非通过、51待核对，缓存策略性能仍待验收；完整14模块及20/100性能未完成，128Low仍隔离参考，129层停止。


**2026-11-01辅助纹理/正常帧隔离：** 1694CPU/strict4/8项真实GPU通过；活动Scene拒绝辅助提交、原帧保持、finish/submit失败重试、mip2字节及资源0通过，原6hardware断言保留。首次console发现favicon404，独立定位并补测试页data图标后最终通过，失败未覆盖。产品/普通497SHA不变，见[验收记录](acceptance/gpuTextureWork.md)。Backend93现3等价/14API适配，18后置非通过，58待核对；整体迁移/性能仍未完成，129层停止。

**2026-11-01真实GPU故障与重建：** 1688CPU/strict4和NVIDIA实际双故障/双重建验证通过；actual设备lost/校验error各1次用户fault，错误送达后submit不再推进、引用撤销、资源通道关闭，8Worker退出、新Viewer像素正确。产品未改，497普通SHA仍为父label版本；见[验收及限制](acceptance/gpuFaultLifecycle.md)。Backend旧93现3等价/8API适配、18后置非通过、64待核对；整体迁移/性能未完成，129层停止。

**2026-11-01 Backend工厂/帧生命周期验收：** 14项真实产品CPU测试及4组实际GPU/Viewer回归通过；修正FrameGraph语义名称没有传入native pass的遗漏，先红后绿，仅稳定描述符新增label。1685CPU/strict4/三入口457输入通过，真实native label四次一致，原像素/提交与退出检查保留。见[验收记录](acceptance/gpuBackendLifetime.md)。产品仅Backend一处变化；旧Backend93项为8明确映射/18首版外后置/67待核对，旧body未执行；整体14模块及20/100性能仍未完成，129层停止。

**2026-11-01 Shader接口catalog全部逐项映射：** 最后23项接收边界通过；100项为50等价+50明确API适配，旧Jasmine体仍未执行，不计旧格式100通过。1671CPU/strict4、正式15项native及DrawBinding/Pipeline两组相关门禁通过，真实读回51/255/64/255、scope27/27/资源0；失败夹具和getter类型错误完整保留，497普通SHA不变。见[验收及差异](acceptance/shaderInterfaceBoundaries.md)。下一步模块5其余原核心断言及全14模块审计，完整迁移与20/100性能未完成，129层停止。

**2026-11-01 Shader storage格式增量：** 原17种元数据保持原值/冻结/clone；默认设备16种真实textureStore逐字节读回、bgra可选支持边界和6种旧拒绝通过，产品未改。1659CPU/strict4、最终格式及两组相关native门禁通过，scope75/75、1submit、资源0；保留观察与首次strict失败。见[验收记录](acceptance/shaderStorageFormats.md)。100原catalog现44等价+33API适配/23待验收；下一项visibility/location/semantic/scope/key/getter，完整迁移及20/100性能未完成，129层停止。

**2026-11-01 Shader非法资源布局边界增量：** 17项catalog23–39已完成明确API适配验收，最新1642CPU/strict4和最终硬件GPU通过；9项native布局拒绝、3项Schema拒绝、2项实际管线拒绝、3项显式接受差异。实际storage读回11/23/47/89、scope31/31、资源0、非预期错误0；测试观察与验收、初次类型失败及console采集补齐均保留。见[验收记录](acceptance/shaderResourceBoundaries.md)。100项现27等价+27API适配/46待验收，未执行旧Jasmine测试体。产品及497项普通身份不变；继续格式/可见性/位置/语义边界，完整14模块及20/100性能未完成，129层停止。

**2026-11-01六类资源与uniform/storage引用分离已验收：** 原实现满足，补CPU及实际GPU断言；1640全CPU/strict4/两组新native通过，正式三入口497项输入产物SHA保持一致。旧100项现在37项有当前证据（27等价/10明确API调整），63项仍待验收；见[功能与证据](acceptance/shaderResourceMetadata.md)。下一项catalog23..39非法布局与其真实接收边界，再推进其余格式/location/visibility；不计整模块或首版完成。

**2026-11-01Shader原合同下限与descriptor切片完成：** 修正一次准备入口minBindingSize遗漏，先48项1失败后全通过；最终1631CPU/四套strict、相关原生门禁通过，原普通三入口497项输入/产物身份一致。100项旧用例现30项有当前证据（22等价/8明确API调整），70项仍待逐项验收，原Jasmine bodies未运行，不称100通过。见[功能、差异及回滚](acceptance/shaderContractAudit.md)。接续6类资源及uniform/storage引用，再完成其余原生合同；整体迁移与性能保持未完成。

**2026-11-01uniform遍历/时序矩阵结果复用已固化本项：** 两处产品修改、1617CPU/四环境strict/普通三入口457输入和最终6组相关原生TAA/双HDR通过。真实20层分配诊断约372426→285428字节/submit（23.36%观察降幅，无draw数量归一化），但累计GC暂停并未稳定下降、性能仍未通过。见[完整数据与回滚](acceptance/uniformAllocation.md)。下一项继续writeUniforms真实Scene剩余分配及14模块原断言映射，原20层207.1ms非GC/100层600秒网络失败保留，129层停止；128×128 Low仍仅为认可参考。

**2026-10-31普通Worker自然GC与分配来源已量化：** 20/100层GC-only均完成，保留首轮trace溢出失败。20层移动确认29.109ms实际CppGC清扫；独立采样定位uniform写入和时序矩阵大头。完整数据、不可比较项与缺失指标见[采集验收边界](acceptance/ordinaryImageryGc.md)。一处uniform遍历候选通过34项相关CPU与普通三入口构建，单因素成对诊断仍在运行，尚未固化；首版整体仍未完成。

**2026-10-31地表圆斑与Low输出色带已修正：** 物理柱改用AP屏幕坐标/角色，避免Sky极点亮采样扩散；UE现有display增加半LSB静态输出抖动，1617CPU/strict4/普通三入口及原UE/TAA/大气数值门禁通过。单层主屏短测约239FPS、GPU约36%，不算20/100层性能通过。用户最后认可的是另一个**128×128二维光柱隔离版**，目前尚未设Low默认；勿把该图与后续抖动版混淆。见[参数、证据、成本及回滚](acceptance/atmosphereGroundSampling.md)。

**原20层已完成流程但性能未通过，原100层移动遇网络失败：** 20层600秒移动230.560FPS/最大207.1ms，同线程GC重叠0，仍未归因；100层初始化22.612秒、静止60秒238.648FPS，移动24.185秒因实际瓦片连接关闭终止，失败保留、不自动重跑。专用20/100普通Worker大GC和14模块审计仍未完成，129层停止。以下旧段落保留各自当时范围。

**并发容量恢复误报已修正（2026-10-31）：** 兼容存储20层候选在移动361.895秒失败；首发前同帧先腾出625槽、随后另一恢复新增释放0却抛旧错误。已用实际组件确定性红测复现，Collection仅撤掉“本次释放0就不重试”的错误条件，仍最多一次真实重试。1617CPU/strict4/普通三入口及12组相关native新执行通过，见[证据、性能失败及回滚](acceptance/imageryConcurrentCapacityRecovery.md)。失败样本静止212.561FPS、移动前缀233.624FPS/最大87.2ms，全部保留；修正后600秒尚未执行，不算性能通过或14模块总验收。单层18级与239.447FPS既有结果保持独立，129层停止。

**兼容存储功能修正通过（2026-10-31）：** 原色/线性按正确view采样、各自独立mip/layer，共享原1GiB物理页free-list，解决颜色分池导致的假性准入耗尽。1615CPU/strict4、普通三入口、18相关native检查通过，只有Pool产品文件变化；见[功能证据](acceptance/imageryCompatibleStorage.md)。20层完整候选性能尚待跑，原加载/帧率/容量不利样本及228秒网络诊断失败保留；原失败不是总验收通过。

**当前20层完整性能未通过（2026-10-31）：** 89.658秒加载后完成静止60秒，真实194.554FPS/最大46.7ms；600秒移动到207.19秒容量失败，失败前225.071FPS/最大61.1ms、≥25/50ms23/6。原色1536槽满、线性673槽空闲，首发没有非活动缓存可回收；原回收路径已实际工作10次。保留全部失败/trace/源码、正常恢复/销毁未验收。见[首发边界和下一步](acceptance/imageryTwentyLayerCurrentPerformance.md)。优先解决raw/linear备用批次与逐页容量，不把此轮算成功；不自动重跑或修改LOD/帧率/预算。

**地球uniform消费者所有权三项已验证（2026-10-31）：** 当前实现通过新增真实组件断言，产品未改；1610CPU/strict4、556产品/core及普通三入口SHA一致。实际同mesh左右红/绿绘制，退休左owner后蓝/绿、右uniform仍有效；稳定116新帧无新GPU资源、460submit后最终0。3组相关浏览器检查通过；原36/37行为适配覆盖及构造差异详见[验收记录](acceptance/uniformConsumerOwnership.md)。继续module5 manifest/descriptor和14模块逐项审计，整体首版/20层600秒未完成。

**Render管线预热已按功能验收（2026-10-31）：** 原3项+6项补充测试、1607项CPU、四环境strict、普通三入口及12组相关真实浏览器检查通过（11新执行+本次同源码native pipeline1组精确核验）。原生创建/迟到release均1，running真实settle后归零、模块引用恢复；原HDR/TAA像素与UE画质门禁保留。见[来源/接口/结果/回滚](acceptance/pipelineWarmup.md)。模块5原globe uniform/descriptor完整断言待审计；全14模块和20层600秒未完成，本次不冒充104组全局重跑。

**当前单层LOD复核完成（2026-10-31）：** 用户要求先测单层，已完成当前主屏/UE-TAA/standard的两次有限测试。50m固定视角2.405秒就绪，影像HTTP成功到18级、地形实际21级、队列0；相同60秒移动前缀239.447FPS、最大13.2ms、≥25/50ms均0、整卡GPU均值47.633%、恢复/最终资源请求0。测试前后555产品/core文件不变，未继续改LOD。见[结果与限制](acceptance/imagerySingleLayerCurrent.md)。不是20层600秒、视觉或所有长尾验收；原HTTP/1.1六连接等待与总审计继续。

**当前呈现纹理功能已验收（2026-10-31）：** Backend唯一产品修改，1598CPU/四环境strict/普通三个入口及104组当前原浏览器门禁全部新执行通过；完整来源检查点保留1744文件、core不变。见[生命周期功能及不利样本](acceptance/presentationTextureLifetime.md)。原型B/V/B没有降低V8 GC次数，25.9ms非GC间隔仍保留；当前单层无长尾不构成所有稀有停顿已修好的证明。首版14模块尚未总验收。

**最新加载网络边界（2026-10-31）：普通正式Worker的1层/20层被动采集完成，产品未改。** 20层1744成功响应全部HTTP/1.1、实际6连接各并发1、最多18请求未完成，对端127.0.0.1:7890。预发送均值699ms、响应349ms、下载1.25ms；HTTP跨度102.5秒、公开就绪105.9秒。不能把它归因给加载帧预算，也未证明代理单独降级或具体socket-pool等待函数。见[实际协议证据](acceptance/imageryHttpProtocol.md)。两次诊断预算结束，继续呈现纹理/清扫生命周期及总审计；首版仍未完成。

**最新20层数组压力恢复（2026-10-31）：三文件生命周期修正完成本项功能验收，1595项CPU、四环境strict、普通三入口和11组相关浏览器门禁通过。** 真实原种子60秒前缀从原容量错误恢复：一次退休57个非活动影像记录，驻留3072→1748，20层继续就绪、正常销毁资源/请求0。真实submit231.309FPS、最大55.5ms，初始化94.402秒，GPU均值85.717%；不能称性能/首版通过。第一候选85ms及全部失败均保留。见[压力恢复验收](acceptance/imageryPressureRecovery.md)。继续加载协议/原生清扫/GC、完整性能和14模块总审计；129层停止，下文保留历史状态。

**最新单图层移动复核（2026-10-31）：按用户要求先测1层，产品不变。** 主屏/18级源上限/UE-TAA/原种子60秒完整通过，加载5.099秒、真实submit239.231FPS、最大27.4ms、≥25/50ms为1/0、GPU均值46.847%、错误0、恢复/销毁归零。原20层长测移动27.8194秒失败；首发3071驻留中1544仅被非活动缓存保留，压力回收尚待修复。见[单层复核](acceptance/lodSingleMotion.md)。20层/600秒完整性能与14模块总审计仍未完成，129层停止；下文各段保留当时范围。

**最新20层源就绪/数组驻留修正（2026-10-31）：1587项Node、四环境strict、普通三入口及104组功能门禁新执行全部通过。** 最终仅删除Loader在源就绪时提前预留数组层的调用；20层真实UE/TAA/18级影像在约69.7秒收敛、GPU/请求正常归零。容量回收扩展实际未触发，三文件候选已按SHA撤回并留证，不增加无依据的恢复机制。见[驻留修正](acceptance/imageryResidencyPressure.md)。当前网络请求跨度约69.2秒，加载仍未达到25秒参照/60秒初始化截止；完整性能/GC/呈现、原种子600秒轨迹和14模块逐条总审计仍未完成。

**最新单图层 18 级 LOD 调度修正（2026-10-31）通过。** 已按用户要求用一个真实 Esri 图层做旧版/候选对照，确认 CPU 网格 ready 早于 GPU 发布，提前细分造成反复取消。候选改为真实 DONE 后细分，取消 4559→19，约 2.755 s 完成；真实影像成功到 18 级、地形独立细化到 21 级。1586/1586 Node、四套 strict、普通三入口（456 输入）、五组相关浏览器回归通过。见[调度验收](acceptance/lod18Scheduling.md)。旧版未完成同等工作，不比较完成加载倍数。

**同轮大气规则波纹和高中低质量切换已修正。** 三档物理数值/主屏五状态、质量候选替换、原 768 项合成及双 HDR/TAA/Clock 组合通过；原三档全屏证据仍用旧 2 级影像配置。根因、文件、额外存储/片元成本和失败记录见[大气验收](acceptance/atmosphereOrbitalRipple.md)。详细最新阶段见[迁移计划](migrationPlan.md)顶部；下文各旧段落保留当时范围。原性能/GC/呈现长尾、十分钟原种子长测及 14 模块总审计仍未完成，129 层停止，完整首版未总验收。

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

**本地计算包与EOP/XYS/ICRF计算验收（2026-10-30）：1478/1478 Node、core独立strict及四执行环境、普通三入口428受审计输入、Scene19/Resource9；70组浏览器证据（63最终候选实际执行，7完整同SHA复用）。** 按用户决定将数学源维护为`packages/cesiumCore`的私有`@cesium/core@0.1.0-mapzeta.1`，保留官方0.1.0原Source/构造器身份；日月历表、原EOP/XYS和ICRF↔ITRF计算集中于包，native Fetch/ResourceClient仍归MapZeta。原24+6数值、11项补充、两个真实执行端各94个STK日期（最大4.44e-16）、28块部署和fresh npm ci/strict消费通过。修正坏EOP部分污染闰秒表及预加载跨块漏数。见[计算包验收](acceptance/corePackage.md)。**普通Scene精密配置/覆盖状态/同刻更新仍待接入，无SGP4/TLE；独立MRT/motion、TAA和主屏20层性能继续，129层停止。历史段落保留原位置/版本边界。**

**最新高低位坐标约定修正（2026-10-30）：1466/1466 Node、四环境strict、普通三入口240输入、Scene19/Resource9；69组浏览器证据（59当前实际执行，10完整同SHA复用）。** 原审计确认Reverse-Z已遵守，但RTC/MVP不能代表GPU high/low已实现；现地形/fill/影像anchor和模型世界平移均与相机高低位分别相减，保持CPU轨道/时间/地理矩阵双精度。真实固定点边界1mm和地表/LEO/GEO高度1cm移动、透视/正交、稳定24帧和最终GPU/请求0通过。见[坐标精度约定](coordinatePrecision.md)和[验收](acceptance/highLowPosition.md)。**没有据此声称卫星传播器或精密ICRF/EOP/XYS转换完成；下一项独立MRT/motion、TAA与主屏20层性能，129层停止。**

**最新普通地球受光／原八状态验收（2026-10-30）：1463/1463 Node、四环境 strict、普通三入口238输入、Scene19/Resource9；68组浏览器证据（65组本候选执行、3组完整同SHA复用）。** 真实太阳／月光／地面T、原80/128字节及192个f32逐位对照、同帧A/B/A、20层三投影九个显示组合（最大1byte，原门限2）、sRGB线性mip/reprojection、原八后处理状态、迟到模型/fill、故障/取消/resize及最终GPU/请求0通过。修复fill/native替换时新建绑定包装的身份退化；保留所有原始失败。见 [地球光照验收](acceptance/globeLighting.md)。**下一项是独立前向/MRT、motion/reactive，然后TAA与主屏20层性能；EOP/XYS精密数据仍未接，完整首版继续，129层停止。**

**最新普通公开内部 UE HDR 验收（2026-10-30）：1461/1461 Node、四环境 strict、普通三入口229输入、Scene18/Resource9；67组浏览器证据（60本候选执行、7完整同SHA复用）。** 已连接真实单位线性表面、共同FP32及独立UE曝光/Film/LUT；原20层三投影24曝光数值最大差1byte，五组LUT控制、曝光不重算、日月/大气/Bloom、迟到地形/模型、原子resize/模式恢复和最终GPU/请求0通过。修正配置身份导致多算LUT、组合曝光拒绝后的状态污染、底色替换数组失效。见 [普通UE验收](acceptance/ordinaryUnrealHdr.md)。**核对原测试后，下一项先补地表实际受光并恢复原后处理八状态；MRT有独立门禁，再做motion/reactive、TAA及主屏20层性能。Cesium日月历表已迁；EOP/XYS精密数据尚未接入。完整首版继续，129层测试停止。**

**最新内部UE原生Film/LUT消费者验收（2026-10-30）：1460/1460 Node、strict4、普通三入口220输入、Scene18/Resource9；66组浏览器证据（15本候选执行、51完整同SHA复用）。** 原33160独立HLSL样本在原联合容差内，原32768 RGB10节点最大差1code、54显示组合最大差1byte；same-frame A/B/A、24稳定新submit、仅曝光变化LUT生成0、四类故障恢复与late native取消/最终GPU0通过。见 [内部UE消费者验收](acceptance/unrealSdr.md)。**独立消费者通过不等于普通UE链路完成：下一项普通UE输入profile/共同辐射度/HDR owner切换，再做完整MRT/motion、原8恢复、TAA及主屏20层性能。公开enabled+unreal在接通前仍拒绝。**

**最新普通公开Cesium HDR验收（2026-10-30）：1455/1455 Node、strict4、普通三入口220输入、Scene18/Resource9；65组浏览器证据（54本候选执行、11完整同SHA复用）。** 初始化/顺序patch、真实requested-active通知、三投影60数值组合最大误差1byte（原门限2）、关闭完整恢复、失败/取消、连续resize、真实延迟地形/fill及新模型通过；有/无大气共6组日月/Bloom、稳定新submit和退出资源/请求0通过。修复移除太阳时把无太阳storage scale错误写入旧太阳。见 [普通HDR验收](acceptance/ordinaryCesiumHdr.md)。**Cesium日月历表已迁并复核；下一项内部UE Film/LUT，随后完整MRT/motion及原8恢复、TAA与主屏20层性能。EOP/XYS精密数据未接，完整首版未完成。**

**最新独立大气HDR验收（2026-10-30）：1452/1452 Node、strict4、普通三入口205输入、Scene17/Resource9；64组浏览器证据（53当前执行、11完整同SHA复用）。** 原standard/high分离断言、36组原Shader全5308416字节相同、6组UNORM独立输入oracle误差<1e-6、24稳定帧、真实三类故障/迟到取消/资源0通过。见 [大气HDR验收](acceptance/atmosphereHdrComposition.md)。**下一项普通HDR owner/API/协议、真实候选采用/resize及原8恢复状态，再接内部UE Film/LUT、完整MRT/motion、TAA和主屏20层性能；首版未完成。**

**最新几何格式/影像profile验收（2026-10-30）：1450/1450 Node、strict4、普通三入口201输入、Scene17/Resource9；63组浏览器证据（53当前执行、10完整同SHA复用）。** 原20层数值在Geographic/WebMercator/混合共60组合最大误差1byte（原门限2）；三种关闭完整像素恢复；命令/几何/源/page/material身份保持，真实等待地形/fill、新模型/镜像、准备失败/迟到取消与GPU/请求0通过。见 [格式与profile验收](acceptance/surfaceColorProfiles.md)。**普通公开HDR owner、大气HDR与原8恢复状态继续，随后内部UE、完整MRT/motion、TAA和主屏20层性能；首版未完成。**

**最新共同线性HDR生产者验收（2026-10-30）：1447/1447 Node、strict4、普通三入口199输入、Scene17/Resource9；62组浏览器证据（15当前执行、47完整同SHA复用）。** 原4项FP32/alpha、4组非零日月独立原Shader逐byte、单FP32 scratch的真实后处理计划、24稳定帧与故障像素恢复通过；光度派生只在配置边界。见 [合成验收](acceptance/hdrComposition.md)。**普通几何附件格式/影像profile、大气HDR与公开配置仍待原子接入；随后UE/完整MRT motion/TAA与主屏20层性能，完整首版未完成。**

**最新独立Cesium HDR显示验收（2026-10-30）：1443/1443 Node、strict4、普通三入口199输入、Scene17/Resource9；61组浏览器证据（15组当前执行、46组完整同SHA复用）。** 原540GPU数值最大误差1byte，原64字节/1gamma、4组独立原Shader兼容对照、同帧A/B/A、稳定24帧与native生命周期通过；故障像素门禁捕获并修复失败B参数被恢复A错误复用。见 [显示消费者验收](acceptance/cesiumHdrDisplay.md)。**普通共同HDR合成/影像profile/公开API仍未接通，下一项继续这些原门禁，再接内部UE/完整MRT motion/TAA与主屏20层性能；完整首版未完成。**

**最新双HDR配置基础验收（2026-10-30）：1442/1442 Node、strict4、普通三入口199输入、Scene17/Resource9；60组浏览器证据（14组当前执行、46组完整同SHA复用）。** 完整具名默认/范围、替换/patch/不可变分组共享和五种Cesium稳定设置已迁；25组原纯数据实现独立对照全部相同。见 [HDR配置验收](acceptance/hdrConfiguration.md)。**配置尚未接普通HDR消费者，接下来为实际Cesium/内部UE GPU显示、公开配置/恢复，再做完整MRT/motion、TAA和主屏20层性能；首版仍未完成。**

**最新独立后处理基础验收（2026-10-30）：1431/1431 Node、strict4、普通三入口199输入、Scene17/Resource9；60组浏览器证据（15组当前执行、45组完整同SHA复用）。** 原7项管线/2项目标规格与5补充通过；真实转交画布24稳定帧、2张scratch复用3逻辑颜色、一次submit、故障/resize与资源0通过。见 [后处理基础验收](acceptance/postProcessPipeline.md)。**该helper尚未接普通环境独立HDR，下一项为真实Cesium/内部UE HDR/display，随后完整MRT/motion、TAA及主屏20层性能；完整首版未完成。**

**最新太阳专用Bloom验收（2026-10-30）：1417/1417 Node、strict4、普通三入口199输入、Scene17/Resource9；59组浏览器证据（52组当前执行、7组完整同SHA复用）。** 原5数值/2链路、16状态、8场景四段FP16逐half一致、故障/迟到取消/稳定复用与最终GPU/请求归零通过；修复disabled大气quality变更后永远preparing。见 [太阳Bloom验收](acceptance/solarBloom.md)。**日月历表已迁自Cesium；EOP/XYS精密数据尚未接入。下一项为独立后处理/双HDR，随后完整MRT/motion、TAA与主屏20层性能；完整首版仍未完成。**

更新：2026-10-30，北京时间。总体目标仍进行中，14 个完整模块尚无整项验收通过；以下是按计划拆开的已验收功能切片。

**最新日月透射验收（2026-10-30）：1409/1409 Node、strict4、普通三入口195输入、Scene16/Resource9；58组浏览器证据（51组本候选执行、7组完整同SHA复用）。** 产品1个真实MRT pass对照原2个独立输出pass，全294912个FP16 half字相同，每场景73728个alpha half逐bit保持；标准衰减/真空/大气外、零内容提交证明、编码/部分创建失败、原生group迟到取消、稳定复用和最终GPU/请求归零通过。Pass词汇同步实际medium/view/celestial/透射状态，未增加语义类别。见 [日月透射验收](acceptance/celestialTransmission.md)。**下一项为原solarBloom，随后独立双HDR、完整MRT/motion与TAA、主屏20层综合性能；模块11及完整首版仍未完成。** 下文旧检查点保留当时边界。
**最新普通日月集成验收（2026-10-30）：1409/1409 Node、strict4、普通三入口193输入、Scene16/Resource9；57组浏览器证据（54组本候选执行、3组完整同SHA复用）。** 有/无大气真实日/月、四种显隐、提交丢弃/部分clear失败、正交启动与恢复、模型/地球遮挡、resize与月图迟到取消、0lux和独立曝光、失败后DOM输入及同设备重建通过，最终GPU/请求账本为0。修正已移除Globe残留分析遮挡及本轮太阳预曝光平方错误。见 [普通日月验收](acceptance/celestialIntegration.md)。**下一项为日月透射、原solarBloom，随后独立双HDR、完整MRT/motion与TAA、主屏20层性能；模块11与完整首版未完成。** 下文旧检查点保留当时边界。
**最新日月生产者验收：1400/1400 Node（wrapper内另含14项原日月视图/裁剪）、strict4；普通三入口/179输入及产物保持前一检查点相同，Scene15/Resource9。** 原太阳四mask与真实角径、真实原月面贴图、满月/新月不透明轮廓、同帧A/B/A、地球/前景遮挡、9.52像素视差、原生/bitmap迟到取消和24稳定帧通过；56组浏览器证据（15组本候选执行、41组同SHA复用）。修正外部超尺寸月图入口及原视差oracle除零顺序；最终GPU/请求账本归零。见 [日月生产者验收](acceptance/celestialBody.md)。**普通日月合成/清空/裁剪提交、透射与solarBloom仍待接入**，不计模块11或首版完成。

**最新普通环境合成验收：1395/1395 Node（wrapper内46项大气、14项照明、6项天文原规格）、strict4、ordinary3/179产品输入，Scene15/Resource9；55组浏览器证据（52组本候选执行，3组按完整相同SHA复用）。** Cesium真实日月历表、普通环境配置/通知、同帧地球/双投影影像/模型与兼容大气显示、768项原采样比较、失败后交互、连续resize与迟到取消均通过，最终资源归零。见 [合成与天文验收](acceptance/atmosphereComposite.md)。接下来继续日月绘制、透射/solarBloom、双HDR/TAA与实际主屏20层性能；完整模块和首版尚未完成。

**最新自然照明CPU准备验收：1382/1382 Node（两个wrapper内46+14项原规格）、strict4、ordinary3/147输入不变、Scene14/Resource9；54组浏览器证据（buildMetadata身份变化使14组关联门禁重跑，40组按全部同SHA复用）；本切片无新照明GPU消费者。** 配置/物理光源/一次月相、immutable revision、EV与物理解耦，以及原曝光存储数学已迁入；尚未接普通Viewer通知、天体历表或合成。见 [照明准备验收](acceptance/naturalLighting.md)。下一项继续真实环境/天体/合成/双HDR/TAA与主屏性能。

**最新同帧大气视角验收：1372/1372 Node（wrapper 内46项原规格）、strict4、ordinary3/147输入、Scene14/Resource9；54组浏览器证据（本候选执行47、同SHA复用7）。** 真实Sky/AP/high horizon、6个原AP数值样本、精确复用、正交/resize、提交前后失败、native取消/部分失败、显式medium像素租约和退出通过；24稳定帧无新增资源、compute pass或参数上传。普通环境合成、原60组采样组合、日月/太阳Bloom、双HDR/TAA与实际分辨率性能继续。见 [视角LUT验收](acceptance/atmosphereView.md)。

**最新大气介质验收：1359/1359 Node（内含46项原规格）、strict4、ordinary3/147输入、Scene14/Resource9；53组有效浏览器证据（本候选执行46、同SHA复用7）。** 真实T/MS、原数值门限、低/标准/高质量、真空及预算/submit/取消/退休通过。24实际稳定帧无新增介质资源或compute pass。普通Sky/AP、日月、太阳Bloom和HDR合成仍未接入，不计完整模块11通过。见 [介质验收](acceptance/atmosphereMedium.md)。

**最新同帧输入验收：1349/1349 Node、strict4、ordinary3/147输入，Scene14/Resource9；52组浏览器证据（本候选50、同SHA复用2）。** 普通Scene直接借用同帧复用view与实际可采样深度，表面Pass完成后可用、提交/丢弃后清除；空画面清深度、resize失败恢复相机/旧深度、失效设备拒绝旧借用。公开Viewer实际Box在透视/移动/正交重建出9→7m；同encoder采样、稳定身份、失败恢复和退出归零通过。见 [同帧深度输入验收](acceptance/sceneDepthInputs.md)。下一步连接大气/后处理真实消费者，完整环境、双HDR、TAA和性能仍未完成。

**最新实际Scene帧图验收：1342/1342 Node、strict4、普通三入口/147产品输入，Scene14/Resource9；51组浏览器证据（本候选48、同SHA复用3）。** 普通Backend已按构造期保留计划执行真实表面Pass，仍沿原单事务提交；新增颜色目标保留四格式及失败/退休语义，真实FP16/FP32读回大于1/负值。默认4个实际rAF对应4次提交/4个native pass，描述符复用；编码失败同设备恢复、最终资源归零。见 [真实帧图/颜色目标验收](acceptance/sceneFrameGraph.md)。颜色目标尚未从普通环境消费，完整大气/双HDR/TAA与全分辨率性能继续迁移。

**最新坐标入口验收：1327/1327 Node、四环境strict、三入口/143产品输入，Scene v14/Resource v9；50组浏览器证据（本候选执行39、同身份复用11）。** 公共经纬度/Web Mercator米制定位直接使用core原计算器，保持椭球高；实际glTF同相机对照矩阵误差约1.4e-9，两张完整canvas截图字节相同，退出归零。两种影像及混合链继续通过。见 [坐标入口验收](acceptance/coordinateInputs.md)。继续实际Scene Pass/附件、大气/天体、双HDR、TAA和全分辨率20层综合验收，完整首版尚未完成。

**最新CPU准备验收：1322/1322 Node、四环境strict；普通三入口/143产品输入与上一检查点全部source/output字节相同，Scene v14/Resource v9。** 新增31项Pass词汇及准备期帧图依赖/稳定拓扑/资源生存区间组件，原ExecutionPlan五组与补充、原词汇对照共46项通过。50组既有浏览器证据仅复核全部身份，本CPU切片未重跑GPU。详见 [Pass/帧图准备验收](acceptance/frameGraphPlan.md)。组件尚未接管普通Scene执行；接下来接真实附件/编码、大气/天体、双HDR、TAA及整体验收。

**最新验收：1276/1276 Node、四环境strict、三入口/143产品输入，Scene v14 / Resource v9；50组有效浏览器证据（本候选执行39组、相同SHA复用11组）。** 经纬度与Web Mercator均支持缺失影像策略：真实准备等待期间零GPU创建/缓存接受、取消立即释放；缺图逐级补父、已有远祖先仍替换为最近有效父图，整链无效收敛到底色。八个普通场景及两种投影的同设备恢复/资源归零通过。完整记录见 [缺图策略验收](acceptance/imageryDiscard.md)。后续继续剩余加载/FrameGraph组合、大气/天体、双HDR、TAA与实际分辨率20层综合验收；不计完整模块或首版完成。

**上一不透明暂停验收：1265/1265 Node、四环境 strict、三入口/141 产品输入，Scene v13 / Resource v9；48组有效浏览器证据，本候选执行37组、按相同身份复用11组。** 已就绪、无alpha、alpha=1、严格全瓦片覆盖的上层现在会暂停下层未完成需求；证明在地形GPU发布前结算，移动窗口两种下层投影均零新增隐藏HTTP，撤销后真实请求/取消/恢复和未知透明性/极区缺口通过。稳定窗口126/127帧无GPU资源增长，退出归零。见 [不透明影像暂停验收](acceptance/imageryOcclusion.md)。继续 tileDiscardPolicy 及其余首版功能，不计完整模块或首版完成。

**上一缓存验收：1247/1247 Node、四环境 strict、三入口/140 产品输入，Scene v13 / Resource v9；47 组有效浏览器证据，本候选执行36组、按相同身份复用11组。** 普通 Viewer 持久缓存配置、来源绑定、GPU 后 fresh current/accept/release 和匹配刷新已接通；经纬度/Web Mercator 各自及同场景混合均通过。真实 GPU 准备被扣留时 clear 会使旧字节重取，删除会先释放 lease、迟到结果不复活；两投影全像素及同设备恢复通过，稳定帧复用、退出账本全零。见 [普通影像持久缓存验收](acceptance/imageryPersistentCache.md)。下一步继续 discard/严格遮挡舍弃，再恢复大气、双 HDR、TAA 与全分辨率性能；完整首版目标仍进行中。

**上一 LOD 检查点：1231/1231 Node、四环境 strict、三入口/136 产品输入，Scene v12 / Resource v9；42 组有效浏览器证据，本候选执行 31 组、11 组按相同身份复用。** Geographic/经纬度和 Web Mercator 两种来源的纹理祖先回退、子需求预取、缩小/放大、取消和 native binding 等待通过；各三次截图完整保持祖先覆盖，目标就绪后完整替换。原生等待/销毁门禁退出 126 帧/126 submit、资源与账本归零。见 [影像 LOD 验收](acceptance/imageryLod.md)。下一步接 source 持久缓存/舍弃，随后继续大气、双 HDR、TAA 和全分辨率性能；完整 14 模块仍未整项验收。

**上一普通影像检查点：1226/1226 Node、四环境 strict、三入口/136 产品输入，Scene v12 / Resource v9；40 组有效浏览器证据，其中本候选执行 29 组、11 组按全部现存身份复用。** 普通 Viewer 的多层 URL 影像、Geographic/WebMercator、mipmap/重投影/数组绘制、层序/alpha、共享/取消/错误恢复、单额度进度和父 Globe 移除通过。稳定 78 帧内 GPU 资源与绑定创建数不增长。见 [普通影像验收](acceptance/imageryLayers.md)。20 层使用 3 个小图来源＋17 个共享层，仅功能验证；不是全分辨率性能。一次固定 120 ms 出帧回归失败已保留，原代码/断言复核通过，未确定原事件原因。下一步补纹理祖先回退/目标子瓦片预取、来源持久缓存与舍弃，然后继续大气、双 HDR、TAA 和综合性能。

**上一绘制消费者检查点：1219/1219 Node、四环境 strict、三入口/118 产品输入；38 组有效浏览器证据（本轮执行 35，3 组按全部现存身份复用）。** 影像数组地表 GPU 消费者的层序混合、第三页拆批、UV/Mercator T、透明度更新与退休通过；真实 117 个稳定帧内资源/绑定/命令身份稳定，退出账本归零。见 [绘制消费者验收](acceptance/imagerySurfaceDraw.md)。普通图层、source/cache/demand 与地球影像画面仍待接通；以下 CPU 和 URL 检查点为先前阶段记录。

**先前 CPU 增量：1208/1208 单元和四环境 strict 通过。** 新增地形↔影像映射 35 组独立原算法数值＋3 项所有权/空覆盖/祖先变换，见 [映射 CPU 验收](acceptance/imageryMapping.md)。普通构建的 118 份源/输出未变，本类尚未进入普通 Worker；下述完整来源检查点保留，不将 CPU 映射等同于影像画面完成。

**先前来源检查点：1170/1170 单元、四环境 strict、三入口/118 产品输入，37 组浏览器证据已核对（本轮执行 28 组，9 组按相同源码/输出复用）。URL 模板来源 27 组原数值 URL＋11 项配置/请求/生命周期检查，以及真实 HTTP/PNG/双 Worker 链已验收。** 见 [来源验收](acceptance/urlTemplateImagery.md)。已验收的 mipmap、数组池、重投影和 URL 来源尚未进入普通影像图层链，普通地球影像仍待接入。此前鼠标/触摸交互、真实网格高度、普通椭球 LOD/填充、CPU 来源/LRU、最小静态 glTF 和直接导航继续通过。当前 Scene v11 / Resource v9。下方较早数字为历史记录；完整高度消费者、影像、大气、双 HDR、TAA 和综合性能仍待完成。

| 已验收切片 | 实际验证 | 记录 |
| --- | --- | --- |
| 自然照明数值/配置 | 14项原断言体＋9补充，lux/月相/方向/Color所有权、EV解耦与f32/FP16数值；无普通GPU消费者 | [照明准备验收](acceptance/naturalLighting.md) |
| 同帧大气Sky/AP/high horizon | 13项CPU、6个原GPU数值样本、提交/复用/正交/resize、native取消/失败和像素租约；普通合成待接 | [视角LUT验收](acceptance/atmosphereView.md) |
| 大气配置/介质T/MS生产者 | 46项原规格＋9项补充；真实LUT数值、24稳定帧、失败/预算/取消/代际/资源退出；普通环境待接 | [介质验收](acceptance/atmosphereMedium.md) |
| 同帧深度/视角与共享重建 | 实际Scene当前矩阵/Depth借用、7新单元；真实Box深度、空帧清理、DPR/resize、submit失败/失效owner与退出 | [同帧输入验收](acceptance/sceneDepthInputs.md) |
| 普通Scene保留Pass执行/颜色目标 | 普通Backend真实接入，15项新单元；四格式/HDR数值、单encoder依赖、默认每帧1pass、失败恢复/退休归零 | [真实帧图验收](acceptance/sceneFrameGraph.md) |
| 经纬度/Web Mercator定位 | 原core直接导出、5项固定数值/高度/result/边界；同一ENU矩阵与实际glTF完整截图一致，保留两种影像与混合 | [坐标入口验收](acceptance/coordinateInputs.md) |
| Pass词汇与帧图准备CPU | 31个原语义ID/颜色合同、原5组依赖/拓扑/生存区间及补充，共46项；普通产物未变，实际Scene执行待接 | [帧图准备验收](acceptance/frameGraphPlan.md) |
| 缺失影像策略与最近父图 | 两投影准备/取消、GPU前舍弃/缓存拒绝、冷父链2→1→0、远祖先替换为近蓝父、空覆盖收敛、实际IDB及同设备恢复 | [缺图策略验收](acceptance/imageryDiscard.md) |
| 可证明全覆盖的下层影像暂停 | 18组原CPU期望；两种下层投影的实际HTTP暂停/取消/恢复，未知透明性和Mercator根极区缺口不暂停，稳定复用与退出 | [影像暂停验收](acceptance/imageryOcclusion.md) |
| 普通影像持久缓存 | 两投影及混合、冷写/真 IDB hit、来源刷新/策略/CAS、GPU 期间 clear/删除、迟到与同设备恢复、零租约/资源退出 | [持久缓存验收](acceptance/imageryPersistentCache.md) |
| 经纬度/Mercator 影像 LOD | 真实 HTTP 延迟下祖先 UV/完整覆盖、目标替换、缩小/再放大、过期取消、提前需求、native binding 持有/迟到退休 | [影像 LOD 验收](acceptance/imageryLod.md) |
| 普通 Viewer 多层影像 | 真实 URL/PNG→双 Worker→mipmap/重投影/数组→普通 Globe；层序/alpha/共享/取消、单额度、父移除与 78 稳定帧 | [普通影像验收](acceptance/imageryLayers.md) |
| 影像数组地表 GPU 绘制消费者 | 原 evaluation body、11 项 Node、9 个真实 compositor 像素/生命周期阶段；117 稳定帧不新增资源；普通图层/地球所有者待接 | [绘制消费者验收](acceptance/imagerySurfaceDraw.md) |
| 地形↔影像瓦片映射 CPU | 35 组原选级/范围/UV/极区数值＋3 项补充；尚未进入普通 Worker/GPU 消费者 | [映射验收](acceptance/imageryMapping.md) |
| URL 模板影像来源 | 27 组原 URL＋11 项请求/取消/模块/交付生命周期；真实 HTTP/PNG、独立共享/重试与双 Worker 身份通过；普通影像未接入 | [来源验收](acceptance/urlTemplateImagery.md) |
| Web Mercator 重投影 | 原 2×64 数值、27 项原行为适配+3 补充；3 原 GPU 测试体含100轮+2 sRGB/实际帧退休，像素误差 <1/255；普通影像未接入 | [重投影验收](acceptance/imageryReprojection.md) |
| 纹理数组池 | 1 项原 bounded admission +15 项补充；7 项原 GPU 行为适配 +2 项实际 mip/旧帧层复用，预算/两页拆批/零重复，24 组相关门禁；普通影像未接入 | [数组池验收](acceptance/imageryArrayPool.md) |
| 通用颜色纹理 mipmap | 20 项原行为适配；6 项原硬件像素/格式/NPOT/sRGB/100 轮及 1 项真实帧退休，parent view 复用，23 组相关门禁；普通影像消费者尚未接入 | [mipmap 验收](acceptance/textureMipmaps.md) |
| 原单指/双指触摸 | 23 组原 PointerEvent/完整控制数值；位置合并/复用/取消/迟到隔离，实际浏览器单指、双指、DPR/开关/销毁，17 组相关门禁 | [触摸验收](acceptance/cameraTouch.md) |
| 原三维中键/Ctrl 倾斜 | 26 组原完整输入与局部旋转/碰撞数值；实际三种 DOM 手势、倾角/开关/DPR/销毁，16 组相关门禁 | [倾斜验收](acceptance/cameraTilt.md) |
| 原右键缩放/Shift 观察及完整输入回合 | 24 组原完整事件与控制回合；混合惯性、hover、modifier 切换；实际 DOM/Worker/GPU、订阅起止/DPR/开关/暂停/销毁，15 组相关门禁 | [右键/Shift 验收](acceptance/cameraMouse.md) |
| 原三维左键拖拽与短拖惯性 | 23 组原 pan/look/rotate/strafe/惯性；实际 DOM 与 DPR/禁用/失焦/移除/销毁；35 步原正交碰撞宽度修正，14 组相关门禁 | [左键拖拽验收](acceptance/cameraDrag.md) |
| 原三维滚轮/锚点/惯性与地面高度 | 20 组原滚轮、8 组原真实网格高度、两组原碰撞序列；普通 DOM→Worker、正交/DPR、失焦/暂停/移除/custom/重建；13 组相关门禁 | [滚轮输入验收](acceptance/cameraInput.md) |
| 三维射线/地形求交与直接导航 | 原 0—3 级地形独立交点、实际 fill 命中、普通 Worker move/zoom、正交距离与 DPR/移除恢复；12 项相关门禁 | [导航基础验收](acceptance/cameraNavigation.md) |
| 普通地球填充发布/绘制 | 实际 fill 像素、native 原子替换并复用绑定、近景取消/销毁、晚到 GPU 准备与同设备重建；11 项相关门禁 | [普通填充验收](acceptance/terrainFillGlobe.md) |
| 填充瓦片 CPU 几何 | 22 组原始 fan/9×9 网格、粗细邻边/角点插值、跨日期线；所有权/三轴输入及五项真实场景回归 | [数值切片验收](acceptance/terrainFillGeometry.md) |
| 填充邻接传播 | 七组原传播行为；逐次延迟准备结果一致、稳定身份、旧结果隔离、当前填充状态、粗细替换/跨日期线 | [邻接切片验收](acceptance/terrainFillPropagation.md) |
| 填充真实资源通道 | 22 组实际 CPU 计算/transfer、单额度取消/恢复、GPU 上传/退休、关闭账本与 18 项相关门禁 | [资源切片验收](acceptance/terrainFillResource.md) |
| 普通地形 CPU 来源与跨帧传播 | 真地形 XYZ/UV、高度/T 留存并随 LRU 释放；独立传播代际保持邻边身份，19 项相关门禁通过 | [所有权切片验收](acceptance/terrainCpuOwnership.md) |
| 默认地球与异步启动 | 默认/false/初始隐藏、实际像素；首个真实地形结果被延迟时仍完成创建并持续提交，单额度恢复通过 | [启动验收](acceptance/globeStartup.md) |
| 普通椭球四叉树 LOD | 原选择/包围体数值，真实缩放/祖先覆盖/DPR/收敛；最小额度、迟到取消、销毁与重建 | [四叉树验收](acceptance/quadtree.md) |
| 框架/所有权 | 11 项框架单元、7 组真实 Worker/GPU 生命周期检查 | [框架记录](frameworkStatus.md) |
| 独立 FrameTaskQueue | 原 12 项频率、顺序、取消及容器复用断言 | [来源与结果](../artifacts/migration/frameTasks/provenance.json) |
| 三档任务绑定 | 6 项原绑定行为、原运行时频率/顺序、新异常/协议检查；真实任务修改 GPU 输出 | [绑定验收](acceptance/frameTasks.md) |
| 原生 rAF/限帧 | 原 57 项量化/暂停/长期帧数和 4 项调度规格；真实停止/恢复/限帧 | [调度验收](acceptance/frameCadence.md) |
| 原生场景 Clock 基础 | core 原算法、9 项行为、5 组真实 Worker 检查 | [时钟验收](acceptance/clock.md) |
| 固定参考系数学 | 22 项原坐标/HPR 行为、2 项身份/精度；实际浏览器 Float64 往返 | [地理计算验收](acceptance/geographic.md) |
| Reverse-Z 投影准备 | 原 11 项 CPU 规格，9 个真实 WebGPU 数值样本 | [深度准备验收](acceptance/depthState.md) |
| Worker Camera/FrameView 基础 | 7 项原三维行为、4 项矩阵/错误保留；实际 API、resize、旧句柄隔离 | [相机基础验收](acceptance/camera.md) |
| GPU uniform 页基础 | 原 17 项基础页规格；3073 槽位/四页/三次 native 提交、稳定绑定、活动帧退休与回收 | [Uniform 页验收](acceptance/uniformPages.md) |
| Uniform 值历史/scope | 原 16 项历史及 scope 断言；真实 GPU A/B/A、B/A/B、取消后新值、零冗余上传与延迟退休 | [值历史验收](acceptance/uniformValueHistory.md) |
| 五 MRT/GBuffer 管理基础 | 原 10 项布局/目标断言；真实五 MRT+depth 数值、稳定视图、resize/分配失败和编码后退休 | [GBuffer 验收](acceptance/gBuffer.md) |
| 原生资源帧事务 | 原 9 项提交/丢弃核心行为 + 1 项生命周期；真实 GPU 原读回、取消、上传失败重试和提交后异常；正常 Worker 已接入 | [帧事务验收](acceptance/frameTransaction.md) |
| 准备期 Shader 布局缓存 | 原 8 项缓存行为 + 8 项捕获/清除/失效等检查；真实四组 GPU 执行、稳定布局和 native 失败缓存 | [布局缓存验收](acceptance/shaderLayouts.md) |
| Shader 编译诊断数据 | 原 13 项 CPU 诊断字段/数据捕获/来源行映射/报告计数；不伪造原始源码列号 | [诊断验收](acceptance/shaderDiagnostics.md) |
| Shader 模块缓存生命周期 | 原 13 项 handle/cache 行为 + 4 项补充；真实 native 编译/执行、引用释放、失败/迟到隔离及失效 | [模块缓存验收](acceptance/shaderModuleCache.md) |
| WGSL 源码/原生编译器 | 原 12 项编译行为 + 8 项补充；真实 native 诊断/行映射、失败缓存和能力准入、单一 Backend | [编译器验收](acceptance/shaderCompiler.md) |
| Compute/Render 管线准备 | 原 21 项 descriptor/cache/compiler 行为 + 5 项补充；真实并发复用、计算/光栅输出、失败/失效和引用释放 | [管线验收](acceptance/pipelines.md) |
| GPU 资源身份/退休 | 10 项资源所有权检查；真实 uniform 使用、父纹理/view 退休、sampler、逻辑失效后的 native cleanup | [资源身份验收](acceptance/gpuResources.md) |
| BindGroup 缓存/静态资源绑定 | 35 项 MapZeta 行为测试，逐项映射原 35 项；真实动态 uniform、纹理/sampler、失败缓存、容量和编码后退休 | [绑定缓存验收](acceptance/bindGroups.md) |
| 原生 uniform 布局/打包 | 原 66 项/128 条断言 + 8 项补充；真实 WGSL 192 字节混合结构、整数位、矩阵/数组及固定视图帧写入 | [打包验收](acceptance/uniformPacking.md) |
| Uniform 布局引用 | 原 13 项 + 4 项补充；clone-safe 五字段 CPU ABI、准备期完整 hash 关联，真实三种 uniform 块读回 | [布局引用验收](acceptance/uniformLayoutReference.md) |
| 绘制绑定准备 | 16 项原行为适配 + 6 项补充；固定四组、动态偏移、零帧内 BindGroup 创建、真实帧事务/退休 | [绘制绑定验收](acceptance/drawBindings.md) |
| 资源结果发布队列 | 原 24 项独立队列 + 3 项补充；有界 FIFO/deadline/防饥饿、事件通知 drain，真实帧提交与 bitmap 取消 | [发布队列验收](acceptance/publicationQueue.md) |
| 原生 Fetch/XML 传输 | 原 12 项 + 5 项补充；真实 Worker HTTP/二进制/charset/XML、metadata、错误与取消 | [Fetch 传输验收](acceptance/fetchTransport.md) |
| 资源双 Worker 直连 | 原 11 项背压/本地解码及 2 项发布集成 + 15 项补充；真实资源 Worker、原生图像/传输/取消和帧发布 | [资源客户端验收](acceptance/resourceClient.md) |

### 历史阶段记录（下文数字和缺口按当时状态保留）

当前单元合计 **681/681**，四种 TS 环境通过。最近构建有三个独立入口、67 份普通构建可达源码；IndexedBlobStore、ResourceBlobCache 和控制服务已接入普通资源 Worker。另有 6 份 uniform 打包/布局引用/绘制绑定 helper 已在独立真实 GPU 消费者执行，待接入普通内容链。正常 Scene 已拥有实际资源客户端、Resource Worker 网络/解码服务及帧发布边界；普通 cadence 现已接入启动关闭、真实帧 deadline、完整完成边界和暂停清除；没有把未来 rAF 错标为 pending consumer。普通 Worker 已接入 Clock、Camera、稳定矩阵和真实提交/资源帧事务；Backend 有实际 buffer/纹理/sampler 身份与退休、native 布局、模块缓存、WGSL/管线编译器和 BindGroup 缓存，普通画面仍只清屏。绘制绑定准备已在真实 GPU 消费者执行；完整 Shader interface 和普通内容绘制仍待接入。

在途 Blob 下载共享已独立验收：原 2 项 + 10 项补充，真实双 Worker HTTP 验证一次下载、独立包装/取消、实际取消 credit 和持续 GPU 提交；[验收记录](acceptance/resourceSharing.md)。图像共享及缓存后续验收见下。

图像共享已逐项验收：2 项原 canonical/操作/flags 对应与 14 项补充，真实 PNG 方向/独立 native clone、取消/销毁源 pin、上界与五项受影响回归通过；[验收记录](acceptance/imageSharing.md)。只保留独立图像所有权所必需的原生 clone，不重复下载/解码。

普通帧加载时间窗已验收：原 7 项预算行为 + 9 项补充，固定 cadence 存储、无逐帧参数检查、真实 native 截止/暂停/恢复与八项受影响回归通过；[加载预算验收](acceptance/loadBudget.md)。实际瓦片/GPU staging 消费者和公开 loadTimeRatio 尚待后续接入。

原生 IndexedDB Blob 存储已验收：18 项原事务 + 5 项原可靠性断言原样执行（只改产品 import），再补 1 项既有 schema-1 policyEpoch 兼容，24/24 通过；包含原 32 MiB/2048 项负载和真实失效/取消/并发/容量，见 [存储验收](acceptance/indexedBlobStore.md)。当时仅验底层，后续协议接入见下；磁盘存储通过本身不等于整个缓存通过。

资源侧 HTTP Blob 缓存已验收：原 8 项策略 + 10 项事务代际共享，另加 4 项真实 HTTP 和 2 项准入/退休检查，24/24 通过，见 [HTTP 缓存验收](acceptance/resourceBlobCache.md)。复现并修正最后取消提前结算 native 工作、串行待写 Blob 缺少内存上界；待写准入使用已有策略的 bytes/entries 上界，不影响已加载图像。后续直连控制与 lease 接入见下，Scene 内容仍未接入。

直连缓存控制已验收：新增 12 项 Node 检查（累计 585）与 9 项真实 Worker/IDB 检查；原 per-source policy 测试体原样执行，其余控制对应明确分离 Scene/provider 未迁断言。注册通知、revision 失效顺序、旧连接隔离、跨连接 BroadcastChannel、100 轮与初始化失败恢复通过，见 [控制验收](acceptance/cacheControl.md)。补充复现并修正了初次事务失败时未关闭已打开数据库。该切片验收时协议为 v3，当前 v4 见下；不占图像 publication 额度，未引入逐帧 RPC。

缓存 Blob 租约已验收：新增 13 项 Node 检查（累计 598）和 11 项真实 Worker 检查，原 lease/current/接受释放/取消/共享/100 轮/WebP 的核心断言有明确对应；尚无 Scene/provider 的完整原规格仍保留未完成。见 [字节租约验收](acceptance/cacheLeases.md)。Scene 禁止本地 IDB/缓存 HTTP，实际子 Worker 执行；零重复终止通知，disabled 无 current/accept/release，native 与 Scene 租约均归零。当前资源协议 v4 拒绝只支持控制的 v3；所有受影响回归通过。

页面资源环境/相对地址已验收：新增 7 项（累计 605），原页面 URL facts/默认端口/一致性/隔离与原 server-key 对应通过；实际 Viewer 传 document.baseURI，独立连接的 HTTP/图像/缓存按页面基址请求，相对与绝对输入同一次下载和后续 cache hit。见 [资源地址验收](acceptance/resourceAddress.md)。只把 server-key 准备规则计通过，完整限额/priority/retry 尚未实现。八项受影响回归通过。

每服务器请求准入已验收：新增 9 项（累计 614），默认 18/custom 23/单个与批量额度/更新有明确原断言对应；真实两个 HTTP server 各限 1、总 native 2，A2 等待而 B1 正常发送，两源实测最大并发均 1，结束账本全零。见 [服务器准入验收](acceptance/serverAdmission.md)。使用 host ready list 与请求原链节点，不扫描全部阻塞者；取消后 server/native credit 等真实 RESULT。缓存字节同样受限，控制不被暂停的服务器阻塞。完整 priority/retry/需求舍弃与原 scheduler 全套尚未计通过。

等待请求优先级已验收：新增 14 项（累计 628），包含原 20 项升序/反向对应、实际 heap 取消/双向更新/服务器公平和共享订阅优先级。真实 HTTP 四阶段顺序、缓存 Blob 与 PNG decode/clone 通过，九项回归通过，见 [优先级验收](acceptance/requestPriority.md)。优先级只在 Scene 中显式变更，无逐帧 priorityFunction 或新 RPC；系统缓存控制单独排在业务类别前。原 queue=20 的低优先级拒绝/替换、重试/需求舍弃仍未计通过。

等待队列容量与优先级淘汰已验收：新增 8 项（累计 636），默认 20、低优先级拒绝/高优先级替换、同值 FIFO、原 1→3→2 的最高优先级先缩容断言保留。真实 Worker/HTTP 与十项回归通过，见 [容量验收](acceptance/requestQueueCapacity.md)。业务 max-heap 使用原请求索引，dispatch 先于等待裁剪；1000 个图像 drop/refill 迭代结束、账本全零，无递归/新 RPC/逐帧检查。手动重新请求不等于自动 retry；retry/需求舍弃仍未完成。

Scene 本地资源失败重试已验收：新增 14 项（累计 650），默认 0、有限同步/异步回调、拒绝/超次数/恢复、图片实际解码失败、取消后的迟到批准和不同 wire id 的取消/旧结果隔离通过。真实 HTTP 服务端次数和独立 Blob、最终全零账本通过，十一项回归通过，见 [重试验收](acceptance/requestRetry.md)。逻辑 owner 在等待策略期间仍有上界，原 native credit 等真实结果；回调不跨线程。本项是每次 fetch/image 的新 API，完整可变 Resource/cache retry 与需求舍弃仍待完成。

模块 8 已先迁原 minimalGltf 入口/Box 夹具并验收独立静态资产准备：新增 15 项（累计 665），JSON/GLB/inline/外部 buffer、FLOAT/uint16/uint32、stride、原 Box/triangle/BLEND 对应、TRS/层级/实际 bounds 与 typed geometry transfer 通过；四环境、普通构建及 geographic/Viewer 回归通过。见 [资产验收](acceptance/gltfAsset.md)。原全部模型像素/地理矩阵/遮挡/HDR/取消断言仍保留待执行；CPU helper 尚未进入普通 Worker 图，不能据此称模型渲染通过。

正式资源通道模型加载已验收：新增 16 项（累计 681），包含来源/依赖/取消/共享/priority/publication、原生元数据/数值 transfer 和取消字节读取。实际资源协议 v5、正式 Resource Worker glTF 准备、Scene 现有限额下载、慢请求取消恢复与十三项回归通过，见 [模型来源验收](acceptance/modelSource.md)。真实 404 用例修正了未引用外部 buffer 也被下载的问题；只请求活动几何数据。native cap=1 下 metadata 完成先释放槽再调度外部文件，几何发送端分配实际分离，最终账本全零。普通 Scene 模型集合/GPU 绘制/主线程句柄和原像素门禁仍待接入，不能称完整模型通过。

## 仍须完成（以最新检查点为准）

- 本节于 2026-11-01 按实际证据更新；较早切片中的“待接”描述不再作为当前缺口清单。当前 113 组功能门禁均已新执行通过：初段 104 组、独立输出配置续段 9 组，原输出目录冲突失败保留，见 `artifacts/migration/finalReleaseAudit/functionalSummary.json`。
- 模块 1—4：首版自主 API/句柄、初始化取消、真实故障、相机输入/精密坐标、三档任务、Clock 反馈/重入和公开 loadTimeRatio 已有功能验收；继续核对完整首版要求与原断言的范围。旧全量 facade、飞行/其他 Camera 模式和轨道传播器不计作已实现。
- 模块 5—7：Shader 100 项为 50 等价/50 明确 API 适配；Backend 93 项为 3 等价/60 API 适配/30 首版外非通过/0 待范围核对。uniform 剩余消费者行为、原生纹理/绑定/RenderBundle/上传、帧事务及五 MRT/真实 motion 均已有验收。范围映射闭合不等于原 Jasmine 全部执行或综合性能通过。
- 模块 8—13：基础 glTF、原模型/地球遮挡、普通 LOD/fill/多影像、三质量大气/日月/透射/太阳 Bloom、两 HDR/真实 MRT/motion 和 Off/TAA 组合已有功能验收。完整迁移仍须完成逐要求总审计及最终交付；Low128 继续只是参考，真实 DEM/PBR/透明/动画/GI/TSR 不冒充首版已实现。
- 模块 14：当前匹配旧优化版的原 100 层对照、最新源码的性能/GC/长尾结算、独立类型与运行产物的成套交付和回滚。此前 20 层/官方原生/96 帧预算均已结束，不追加样本；失败和不利数据保留。

所有浏览器小尺寸检查只按各自功能范围解释；没有把清屏、独立 compute 或合成时间戳当作完整场景性能通过。129 层测试保持停止。旧工程只读，未初始化新 Git、提交、推送或替换旧正式 Worker。

下一步：完成当前逐要求与原测试范围核对；原 100 层采用 10 服务×10 副本、WebMercator8、无光照/大气、HDR/AA Off，先匹配功能再进行独立有限长测。保留 Scene Worker 的完整渲染权威，Resource Worker 直连 Scene，main 负责 API/DOM/输入/配置/生命周期。旧 GLSL 前端等能力按真实调用者和首版范围处理，不因文件存在扩大范围。

## 存储环境记录

2026-10-28：C 盘曾实际耗尽（ENOSPC），导致最后一次快照副本未写入。已无损压缩本工程 .tmp/dist/artifacts，136 个临时/分发文件和 277 个快照文件哈希核验通过，验收记录已补齐；源码未损坏，未删除或跨盘移动文件。本次续接实测 C 盘可用空间已恢复至 20,402,352,128 字节，后续测试继续使用本工程原目录，不再受该事件阻断。详见 artifacts/migration/resourceBlobCache/storageRecovery.json。

收到用户“先释放 C 盘空间，恢复后继续”回复后再核实：C 盘可用空间已达 349,156,536,320 字节（约 325 GiB），存储阻断已解除。本轮没有执行文件删除或移动，继续原目录迁移。
# 2026-11-10 独立地形对象与瓦片方案实体

Terrain-RGB公共入口改为先构造`TerrainRgbProvider`、再通过`ViewerOptions.terrain`加载；地球显示参数保持独立。`GeographicTilingScheme`/`WebMercatorTilingScheme`公开导出，影像来源支持实体实例并保留自定义椭球、根尺寸和范围，Worker重建自己的数学对象。Scene27/Resource12；Scene渲染主权不变。324针对性CPU、strict4、485源码三入口构建及2560×1440真实Worker功能验收通过；不是全项目或性能通过。正式dist不替换，公网Fetch收敛未补测。详情见[独立对象验收](acceptance/terrainObject.md)。独立影像Provider、运行期替换地形及线框仍未完成。

