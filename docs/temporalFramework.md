# 公共时域框架：首批实现与验证边界

2026-11-16。**本阶段框架已验收，并固化到正式main、Scene Worker与Resource Worker。** 当前场景TAA通过准备期策略、Scene信号及static/rigid材质能力合同运行；最新共同依赖上的补缺对照和无探针正式默认入口验证均通过。这不是云、形变、透明、水体、TSR或GI功能已经实现的声明，也不等于全引擎/移动设备发行验收。

## 后续云接入：源码候选与正式版本分开

2026-11-16普通Viewer源码候选已接独立云history和scene TAA，仅最终显示前做同raster四tap相关组合，scene历史仍无云；AA off保留full云。65项相关CPU覆盖、strict4/隔离三入口，以及主审签署后真实NVIDIA普通Viewer两HDR、10组合控制、8 jitter、配置/阴影变化、提交失败恢复和资源归零的冻结功能门槛通过。**本批云接入没有写入正式dist/Worker或metadata，以上“已正式固化”只指此前公共框架。**

候选主屏浓云图存在明显粗颗粒/块状噪声，整体画质未通过；3份小参考truncatedPixels均0，未覆盖本轮Viewer前景后截断/far0。静止短窗约240是提交间隔FPS，整卡TAA约85–94%未满足用户<60%目标；720/721帧仍有630/631次shadow compute。移动probe按每提交4m推进，Off/TAA同3秒路程不同，不能称同轨迹性能对照。前两次宿主/夹具失败完整保留，不再追加浏览器；详见[云接入交付](../.ai/subagents_tasks/2026-11-16/cloud-viewer-temporal/delivery.md)。

主审真实坐标类CPU对照确认，抖动投影使固定相机shadow dirty从0/32变成28/32，与GPU静止重建比例对应；没有测其独立GPU耗时占比，也不是粗颗粒根因结论。后续若分离稳定阴影视锥与raster深度输入，须验证边界覆盖；本批未改该算法。

## 当前代码

| 文件 | 实际作用 |
| --- | --- |
| `src/shared/materials/TemporalMaterialPolicy.ts` | 两个共享static/rigid能力常量，真实模型/地形/影像准备调用使用；没有开放未实现的响应选项 |
| `src/render/features/temporalReconstruction/TemporalSignal.ts` | scene-linear颜色、motion/surface及历史owner借用；完整TAA表面需求 |
| `src/render/features/temporalReconstruction/TemporalReconstructionStrategy.ts` | prepare、固定双角色资源/输出、createStage和bindColor合同 |
| `src/render/features/temporalReconstruction/TemporalDisplayResolve.ts` | 唯一已实现的sceneTaaStrategy及原TAA/display融合程序 |
| `src/render/features/postProcess/hdr/HdrScenePasses.ts` | 将已准备策略接入原PostProcessPlan及Cesium/UE显示消费者 |
| `src/render/features/environment/NaturalEnvironment.ts` | 在配置/record准备边界选择Off或现有TAA，沿原采用/释放事务处理 |

```mermaid
flowchart TD
  Config[主线程配置 / 原Worker入口] --> Environment[Scene Worker: NaturalEnvironment准备record]
  Environment --> Choice{Off / TAA}
  Choice -->|Off| Direct[原无时域路径]
  Choice -->|TAA| Strategy[sceneTaaStrategy准备双角色信号和资源描述]
  Strategy --> Plan[既有PostProcessPlan分配common HDR]
  Plan --> Bind[一次绑定颜色及固定历史角色]
  Bind --> Render[原表面MRT → common HDR → TAA与显示融合]
  Render --> Submit[原Backend queue.submit]
  Submit --> Geometry[Geometry: history / pose / jitter结算]
  Submit --> Photo[PostProcess: 曝光等前态结算]
  Submit --> Display[UE: LUT / dither结算]
```

策略描述和绑定在准备时创建。稳定帧更新原数值容器，不解析材质策略字符串、不查找插件、不拼接Shader、不新增RPC、提交队列或GPU等待。

材质能力与内容发布身份独立：静态/刚体能力在prepareDraw时转换成原rigid标志，geometry/material/composition token仍沿原局部失效逻辑。当前没有pixel-animation、responsive或current-only的GPU通路，因此不开放相应公共选项。

需求合同当前三个字段均为true，表示TAA所需完整motion/surface/previous-pose组合；不是部分目标分配器，也不是已实现的GI需求聚合。AA Off且无其它消费者不创建时域owner。第一个非TAA消费者接入时再分离表面存储与颜色历史。

## 保持的ABI与生命周期

- motion：previous unjittered top-left UV减current unjittered UV；当前采样位于raster网格。
- surface：原Reverse-Z depth/previous-depth与-2背景、-1无效、2静态地形标记；不占用它们编码未来材质flags。
- color history：unjittered RGBA32F；depth history：jittered R32F。FP32精度和六目标52B/pixel账目不变。
- 两条HDR继续使用原三附件融合Pass；Scene history不写入tone/gamma/LUT/dither后的颜色。
- Geometry负责history/pose/jitter；PostProcess负责TemporalFrameState；UE显示负责LUT/dither。真实提交接受后各推进一次，拒绝不推进。
- 本批没有新增TemporalReconstructionPlan或通用HistoryManager，没有修改Backend、FrameTransaction、TemporalHistory、TemporalFrameState及WGSL算术。

## 接入点注释

七份产品文件已按实际职责补充中文说明，去除注释与位置信息后的AST与本轮修改前一致，没有借注释改动改变算法。

| 后续能力 | 已说明的接入边界 |
| --- | --- |
| 云 | 独立体积信号和历史；B路线在各自重建后、显示变换前线性合成，不污染场景历史或重复空气积分 |
| WPO/骨骼/Morph | 几何生产者持有上一已接受提交的真实形变前态，不能用rigid矩阵或当前形变冒充前帧 |
| 透明 | coverage、深度和多层运动需独立合同；不能给透明混合颜色配一个虚假统一velocity或覆盖不透明surface ABI |
| 水体 | 表面形变与反射/折射信号分开，SSR/GI历史由对应功能owner管理 |
| TSR | 接真实算法及独立history/分辨率合同后再开放模式，不假定与TAA历史兼容 |
| GI/SSR | 专用去噪先向场景着色供信号；真实消费者接入时分离表面数据与TAA颜色历史，不通过强制开启TAA取得motion |

说明位于TemporalMaterialPolicy、TemporalSignal、TemporalReconstructionStrategy，以及TemporalDisplayResolve的prepare/createStage/bindColor、TemporalGeometry的prepareDraw/beginFrame、NaturalEnvironment策略入口与HdrScenePasses准备/显示主体。

## 首轮验证（历史）

详细任务、准确patch及源码身份：[实施记录](../.ai/subagents_tasks/2026-11-15/temporal-framework-foundation/task.md)。

- 实施者相关CPU：163/163通过；17项TS格式/语法lint通过；隔离三入口构建541项输入。
- 主审独立策略测试：2/2通过；最终项目既有typecheck工具的四工程均通过。此前并行Nanite fixture的类型错误已由其所属工作修正，保留当时失败日志。
- 唯一原生组：一浏览器，NVIDIA实际adapter，2560×1440主屏物理输出，基线/候选×Cesium/UE×Off/TAA共8窗口。
- 24对全屏PNG的RGBA最大差异为0；同版本Off/TAA对比另行展示，不要求Off与TAA相等。
- 24对64×64线性RGBA32F ROI逐字节一致。但frame48/49/56/64的中心ROI仅含背景，不能据此证明其移动表面线性history一致；全屏显示PNG结论独立成立。
- 每窗口32帧静止计量：239.94–240.12FPS；最大间隔4.4ms；≥25/50ms均0；相关链路每帧3个render pass、1个submit；Backend texture/view/group稳定创建增量0。
- 两条候选HDR路径的提交拒绝/提交后observer错误：history serial推进分别0/1；resize和Off/TAA状态恢复通过；8个窗口结束GPU/请求台账均归零。
- 整轮整卡遥测5–30%、显存1589–2102MiB，包含初始化/采集/切换，不能称为Worker专用GPU耗时。主Node终值RSS约151MiB，不是峰值或浏览器内存。

对比图、数值及限制：[详细画质报告](../.ai/subagents_tasks/2026-11-15/temporal-framework-foundation/runs/20261115-framework-native/visualComparison.md)。原图保留主屏尺寸；局部图采用固定ROI、最近邻2倍放大；差异图采用固定32倍增益。

## 2026-11-16补缺与正式固化

用户授权继续补齐后，以最新共同依赖冻结reference/candidate，只逆应用本框架12个已有产品文件的准确hunk建立参照，未回退并行资源/模型修改。候选从私有快照编译，onLoad保存实际编译字节与SHA；两版共同依赖一致。

- 四个strict工程、21入口183/183相关CPU、三入口541输入隔离构建通过。
- 单次300秒内补缺组完成8个reference/candidate×Cesium/UE×Off/TAA窗口，实际Worker为NVIDIA，2560×1440。
- **148对确定性匹配画面RGBA差异0**，对应color/motion/surface/depth二进制逐字节一致。84个跟踪ROI均包含真实表面和背景，解决首轮背景-only ROI的缺口。
- 保存32张真实首adoption帧并检查模型可见与信号有限；异步相位不同的首帧不强行跨版精确比较，稳定恢复序列再对齐时间、jitter和dither。
- 同一Viewer双HDR切换、resize往返、reset、Off/TAA恢复画面；真实native准备后的失败和barrier取消；encode/拒绝/accepted-observer故障与恢复均通过。候选清理由产品执行；前态推进分别0/0/1，最终资源/请求归零。
- 静止8连续帧波动及运动停止序列已量化；同模式候选与参照指标一致。揭露区与Off差值包含合法AA边缘覆盖，不是纯拖影；额外保留排除最终前景2像素邻域的离线诊断，44行最大差1字节，未更改原验收门槛。
- 每窗32帧静止短计量约240FPS，最大间隔4.3ms，≥25/50ms为0；每帧3个render pass、1次submit；所观察的稳定资源创建路径增量0。不能外推为移动性能或长期GC结论。
- 整组整卡遥测2–54%、显存1653–2362MiB，包含抓图和切换；不是Worker GPU耗时。Node终值RSS约252MiB，另保留浏览器进程时点内存，均不是峰值。

补缺结果及图：[量化报告](../.ai/subagents_tasks/2026-11-15/temporal-framework-foundation/completion/runs/20261116-completion/visualComparison.md)。

主审确认源码362项及外部依赖无漂移后执行`npm run build`，生成正式三个入口及声明/资产，构建记录为`artifacts/framework/buildMetadata.json`，541项源输入、48项声明输出。实际运行文件为`dist/mapzeta.js`、`dist/workers/sceneWorker.js`、`dist/workers/resourceWorker.js`；没有把测试Worker复制进去。

随后独立一次120秒内正式组通过：使用公开Viewer API且不设置workerBaseUrl/task modules，实际加载10个JS/共享chunk的HTTP响应SHA全部匹配正式清单；两个默认Worker关闭，错误为空。7张正式原图均有模型，resize2544×1424后回2560×1440，Cesium Off恢复图RGBA最大差0。

正式组不暴露Worker adapter，CDP整卡信息只作旁证；实际NVIDIA身份由前述探针组确认。正式组图像与响应身份见[正式入口记录](../.ai/subagents_tasks/2026-11-15/temporal-framework-foundation/completion/runs/20261116-formal/results.json)。两个新预算均completed，不追加循环测试。

旧正式dist的368项文件完整保存在任务`completion/formalBefore/`。对应旧40项声明输出的历史buildMetadata已按全部输出SHA找回，保留为`buildMetadata.recovered.json`及`metadataRecovery.json`；不是伪称一开始另行备份过元数据。回滚须按备份清单恢复运行文件及对应元数据，不整树覆盖Source或删除并行成果。

## 保留的范围限制与后续功能

本批原生夹具是地理坐标模型，没有地球/影像/云或多层透明，也未运行移动性能/GC长测、GPU timestamp及移动设备验收。首轮留下的框架相关视觉/生命周期缺口已由上述新组补齐；并行Nanite自身功能仍由其专项验收负责，不因共同依赖测试而宣称完整Nanite通过。

后续按真实功能增加：新材质响应GPU通路、形变前态、非TAA消费者表面存储、云质量修复及B路线合成、透明/水体、TSR/GI/SSR/Nanite适配。每项单独说明输入、历史、合成位置、资源成本与验收，不预建空Pass或资源。
