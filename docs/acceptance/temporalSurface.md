# 真实几何时间输入验收

2026-10-31，北京时间。基线为投影抖动检查点的3531文件快照。

**1530/1530 Node、core构建及四环境strict、普通三入口439输入、Scene20/Resource9、75组浏览器门禁通过。** 其中73组在本候选执行，depthState与publicationQueue两组按全部相同源码/产物SHA复用；新增输入门禁使用同一普通构建，最终统一逐项核对。最后一次汇总只核验已有结果，不追加性能样本。

## 实际实现

| 文件/所有者 | 职责 |
| --- | --- |
| `TemporalSurfaceState` | 仅提交成功后保存刚体姿态、材质/几何/完整组合身份与可见前驱；瓦片各批次共享保守失效状态 |
| `TemporalGeometry` | 原六目标历史、private jitter view、固定附件数组与本帧输入装配；不拥有rAF或第二提交队列 |
| `TemporalDrawUniforms` | 208字节group3值、256对齐页、固定矩阵/高低位/参数容器；读者先于页退休 |
| `TemporalSurfacePipeline` / `TemporalSurfaceShaders` | 在真实准备边界编译模型、地形、影像及颜色/受光变体，复用原颜色计算体 |
| `FramePipeline` / `WebGPUBackend` | CPU剔除/拾取仍读公开Camera，栅格/深度/环境读private view；现有地表物理pass增加两个附件 |
| 原Model/Globe/Imagery所有者 | 准备/采用/释放当前和待发布读者；新模型、新地形和影像发布接入同一真实链路 |

纯矩阵/坐标算法继续使用本地`@cesium/core@0.1.0-mapzeta.3`的原构造器和Float64计算。此次没有修改计算包或发布npm。Scene提交状态、GPU高低位编码、资源/Shader所有权留在renderer。

三个输出分别为原颜色、`rg16float`运动矢量和`rg32float`表面信息。motion为上一帧unjittered UV减当前unjittered UV；surface.x为真实栅格深度，y为刚体预期前帧深度、地形0或无效-1。正交rawDepth0不单独代表空背景。颜色保留原source-over，额外两个附件独立替换。

上一帧使用真实提交的Camera high/low、relative VP、刚体线性变换和anchor high/low；没有full f32 world MVP或从inverseView重建相机位置。几何、材质和完整影像组合用不带命令/GPU引用的token标识；不创建WeakMap树、帧快照、JSON视角key或逐帧Schema。

默认Off不实例化历史、jitter、geometry或其uniform所有者；普通bundle只包含其预备程序与瓦片连续性状态。关闭仍持续真实Worker rAF、canvas新租约、queue.submit与呈现。真实时间重建的公开入口尚未开放。

## CPU与真实GPU证据

- 原3项motion和3项reactive规格保持accepted/discard、两投影、历史所有者替换、尾批次消失、下层变化保守合并的断言；另5项连续性/高低位/复用补充。
- 另1项真实绑定编译器测试证明group3替换仍恰好4次native bind，基础命令不被修改；无需先绑定空group3再覆盖。
- 普通Viewer、真实Scene/Resource Workers、OffscreenCanvas与当前生产模型/地形/影像程序提供全部GPU样本。probe只在有限测试边界读回或注入native失败。
- 透视/正交、两个刚体相反运动、相机厘米移动、GEO半径厘米运动、显隐、切镜、拒绝提交重试、接受后observer失败均通过。
- 独立Float64完整投影oracle对照实际motion/预期深度；当前最大UV误差约`6.59e-6`。新增输入门限分别为`1e-4`和`2e-6`，不替代或放宽仍待迁移的原22项完整resolve数值门禁。
- 两种投影各24次真实提交只产生24个原地表物理pass；所属纹理/视图/group/pipeline创建数不增长。另验证真实Worker rAF继续提交。这些小尺寸功能样本不是FPS/CPU/GPU或全屏性能结果。
- 原20透明层、实际末层移除到19层及恢复、alpha变化、两HDR消费者、LOD4新地形与影像晚发布、移除地球后真实空输入均通过。
- 关闭后两模型场景和地球的完整PNG恢复相同；关闭功能不会使正在加载的普通模型失败。所有最终GPU注册、buffer、texture与请求所有权归零。

最新独立结果：`artifacts/migration/temporalSurface/browser/2026-10-30T17-15-30-378Z/results.json`。完整汇总：`regressionsFinal/results.json`；源码/差异/回滚见本阶段`checkpoint/provenance.json`。

## 发现和修复

1. **uniform页错误退休**：初版直接`pages.destroy()`，Backend仍保留该页并在恢复帧访问它。改走既有`releaseUniformPageSet()`，统一注销与encoder安全退休。
2. **取消时间依赖误伤模型加载**：真实native reader完成后挂起、关闭本功能再放行，复现普通模型被标为failed。现在只有实际已撤销的依赖被放弃，当前仍拥有的native错误继续抛出；新模型完成ready。
3. **resize残留旧附件**：原触摸/DPR门禁捕获native Invalid CommandBuffer。新增的固定颜色数组在resize后追加了第二个附件；现在在真实resize发布处清空旧租约，再安装一份新附件。原74门禁随后全部通过。

失败日志、结果及执行来源全部保留。模型取消失败和resize失败均保存对应源码/产物SHA；未用重跑覆盖失败。

## 测试边界修正

- 暂停下有限手动注入真实帧后，fixture恢复暂停调度器的开放加载窗口；不修改产品限帧器或用timer补帧。
- 原生正交移动会改变宽度；完整PNG恢复先显式恢复原投影，保持Cesium行为。
- 等待加载必须在后续实际帧之后再次确认收敛；不能收到旧ready状态就暂停尚有细化请求的场景。
- HDR roundtrip会准备正常的sRGB源及数组缓存。无TAA对照从4纹理到7纹理；候选关闭后同样为7，最终均归零。资源比较采用相同已准备状态，保留冷态及失败样本。

## 未完成

本阶段接受的是**真实几何时间输入**。历史颜色融合resolve、普通Off/TAA配置/API、完整两HDR时序/曝光/resize与部分反遮挡等原画质门禁仍需接入；不得据此次输入检查称完整TAA完成。

接resolve时必须补齐有限正交rawDepth0的显式覆盖语义：冻结原resolve把rawDepth0视为背景，不能将该条件直接照搬为新引擎的覆盖判断。当前输入组件未执行该分类。

继续原22项GPU数值、完整质量/恢复、主屏实际物理分辨率20层初始化/完全就绪静止/移动加载性能，以及14模块总审计。129层测试保持停止。本阶段没有轨道传播器、SGP4、TLE/OMM或完整卫星业务；GEO位移检查只验证坐标呈现。

未替换旧正式Worker，未创建代理/新会话，未删除文件，未提交、推送或发布。
