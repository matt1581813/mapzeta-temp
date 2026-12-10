# FP16修复后原100层恢复功能验收

日期：2026-11-02。状态：原100→20→1→100功能验收通过。M10.4/M10.5的本次恢复缺口关闭；M14性能与当前独立分发仍另验收。

## 范围与实际执行

保持原10个ArcGIS服务各10层、首alpha1/其余0.08、WebMercator最大8、105°/30°/18Mm、SSE2、冻结时刻2026-10-21。HDR/AA/天气/光照关闭；主显示器2560×1440、240Hz。所有阶段经过原实际serial/terrain/images/pending/fill就绪边界；没有缩小场景、只隐藏代替20/1阶段、64帧性能窗或GPU时间戳。

命令：`node tools/runImageryCompositionRestore.mjs tools/imageryCompositionRestoreConfig.json`。四环境strict通过，`artifacts/migration/imageryCompositionRestore/typecheck.log`。唯一browser预算已终止，未重试或追加。

结果目录：`artifacts/migration/imageryCompositionRestore/runs/2026-11-01T18-39-46-337Z/`。`results.json`状态为`passed_original_restore_functional`。本次测试相对分批精度检查点仅多了已独立验证的NaturalEnvironment消费者调度修改；492产品/core输入、普通构建来源及实际测试入口均保存SHA。

## 输出与真实输入

| 项目 | 初始100 | 恢复100 |
| --- | ---: | ---: |
| 同一选中瓦片 | 3/12/1 | 3/12/1 |
| 实际影像draw/批 | 121 | 2 |
| 整Scene发布draw | 2644 | 526 |
| 整Scene瓦片/有序关联 | 36/8400 | 36/8400 |
| 选中瓦片真实源/数组层/关联 | 30/30/300 | 30/30/300 |
| 全部源mip数 | 每源9级 | 每源9级 |
| 实际GPU读回字节 | 22462448 | 20996368 |
| probe前后全屏最大颜色差 | 0 | 0 |
| 无消费者celestial revision | 0 | 0 |

四阶段就绪serial为7844→9196→9304→9947；每阶段真实新帧继续提交。加载到首次就绪观测为33.432秒，仅保留本次带功能探针的联网流程事实，不能作为加载性能通过。

恢复的全屏PNG与初始并非完全相同：332846像素各相差1级，**完整RGBA最大通道差为1**，差值≥2/≥3像素均0，满足原≤2门槛；probe前/后两组比较相同。未挑中心像素或放宽门槛。

选中瓦片实际native draw/bundle/group/view/sampler/动态offset与desired绑定匹配；先读取实际GPU UBO，再根据实际材质页/层读取源/数组所有mip。源内容、数组内容、源数组对应、语义采样和空间UBO均相同。数组页使用同encoder compute textureLoad读取，未更改正式usage或等待queue完成。

整Scene的有序sourceKey/alpha/矩形/变换、layer ID、36份几何父身份及CPU MVP保持。6490条图层关联的native source身份变化，按sourceKey/before/after去重为487个身份变化组合；**这不是6490或487个对象创建/销毁次数**。整场景批次也确实改变，因此冻结计划的额外销毁/重建99层条件不成立，没有追加该case。

## 生命周期与线程边界

原始queue.submit和onSubmittedWorkDone方法均未替换。探针先正常退役、恢复native记录hook，再普通Viewer.destroy；textures/buffers/registry/requests全部0、非预期WebGPU及页面错误0。Scene和Resource两个真实Worker在browser.close前正常关闭。

普通三入口重新核对：main19/0render/0resource；Scene0main/194render/0resource；Resource0main/0render/8resource。Scene Worker独占场景、相机、LOD、GPU、Shader、HDR/TAA、原生Worker rAF及submit，Resource专用端口直连，main只负责API/DOM/输入/配置/生命周期。

## 结论与限制

与旧失败不同，本次真实遇到资源及大幅分批变化，完整输出仍满足原阈值。因此可将[固定实际纹理红绿对照](imageryCompositionPrecision.md)中的量化修复，推进为修复后原恢复流程通过；不是仅命中原缓存的假通过。

只有选中瓦片读取了实际GPU纹理/UBO；整Scene其余输入是完整desired逻辑和retained身份，**不是整Scene所有GPU texel/几何字节的证明**。旧失败事件未保存全部源字节，仍不宣称其每个差异均已唯一归因。

本轮不是FPS/GC/长尾、原生注销/ACK或移动设备60FPS验收。历史100层移动166.10FPS/GPU98.70%/最大92.4ms仍保留为未通过历史结果；当前独立SDK/core包须重新验证。旧20/native/uniform96/100长测、大纹理红绿及指纹预算和129层仍不重跑。

原始chunk、span SHA、Metadata/Stage、完整PNG/RGBA、主机GPU记录、输入快照和编译入口均在结果目录；失败历史继续保留。本工具仅为测试入口，未改产品Shader/帧循环或正式GPU用法。回滚仍先保护后续修改，使用分批精度及pureImageryClock的beforePatch；本轮无回滚、删除、提交或推送。
