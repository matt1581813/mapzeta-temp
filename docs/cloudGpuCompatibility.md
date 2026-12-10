# 体积云 GPU 兼容性：重点未解决问题

> **重点：AMD RDNA2 上的云高低位几何运算尚未通过数值验收。2026-11-15 用户决定当前优先推进 NVIDIA；这只是工作优先级调整，不是兼容问题已经修复。**

## 当前范围

当前云链路、云时域重建和后续HDR/TAA验收先使用实际NVIDIA适配器。既有原生通过证据来自本机NVIDIA Lovelace路径，不能扩展为所有NVIDIA设备、所有驱动或全部WebGPU平台均已通过。

本机AMD为Radeon610M（RDNA2，PCI VEN_1002/DEV_164E），NVIDIA为RTX4080 Laptop（Lovelace，VEN_10DE/DEV_27E0）。尚未测试其他AMD架构、Intel、Apple/iPhone或ROG Ally实机；不得由610M结果直接推断它们一定失败或通过。

## 已发现的差异

2026-11-13的NVIDIA与2026-11-15的AMD执行使用同一Chrome版本157.0.8103.52。AMD运行中，候选与同次冻结原版的22案例颜色/前沿仍逐值相同，但独立几何精度不通过。因此，候选和参考互相一致不等于两者都正确。

| 检查 | 已保存结果 |
| --- | --- |
| 高低位原点，近地示例 | AMD低位为0.127910256米；旧NVIDIA低位为-0.000066638米 |
| GEO原点 | AMD相对权威位置最大偏差约0.907764米 |
| 独立云壳入口/区间长度 | AMD最大误差分别约18.724760米、8.822833米，原门槛0.02米，未放宽 |
| 残差模型重放 | AMD全部16,416透视原点分量匹配非融合模型；旧NVIDIA全部匹配融合模型，5,472非零分量提供区分力 |
| 历史大气LUT | 跨设备逐值差异另行保留，不能直接归为同一个根因，也未更改阈值 |

当前pair乘法用`fma(a.x,b.x,-product)`恢复乘积的舍入残差。若执行表现相当于分开的乘法、加法，相同舍入乘积相减会失去该残差；当前数值证据与此机制吻合。相关依赖还涉及平方根残差、周期余数和地面云影的pair乘法。

**尚未获得Dawn中间表示或驱动反汇编，不能宣称已证明某个驱动违规。WebGPU统一API不等于保证跨设备浮点结果逐位一致；目前算法的精度依赖必须单独验证。**

## 保留成果与暂缓范围

已准备短尾数拆分的离线候选、整数数值基准和最小GPU探针；第一轮离线模型表明仅改乘法仍不足，连同平方根残差修正后，所测raw重放区间长度最大误差约7.5毫米。**这些是CPU模型结果，不是AMD原生修复通过。**

候选仅在`tests/fixtures/cloudPrecision/`等隔离测试目录，未接入src或正式Worker。按用户最新决定，跨后端修复扩展和双GPU验证暂缓，已有代码、失败与未完成项保留。后续重新接入AMD时，从保存的输入和候选继续，不删除失败、不降低2厘米门槛。

## NVIDIA优先验收必须满足

- 从执行Worker返回实际adapterInfo，确认vendor/architecture及可用device/description匹配目标；powerPreference:'high-performance'只是提示，不能代替身份验证。
- 浏览器若仍选到AMD，在云工作负载前停止并报告，不把该轮记为NVIDIA结果。
- GPU负载监测绑定实际设备。上次nvidia-smi只记录NVIDIA的0%，却由AMD执行，不能据此宣称实际渲染GPU空闲。Windows活动LUID/设备关联方案保留，后续按目标设备核对。
- NVIDIA数值通过后再进入云时域的遮挡、稳定资源、HDR/TAA集成与主屏性能验收。现阶段不得宣称云时域GPU功能或240FPS已经通过。
- 不为选卡修改产品默认策略，不通过放宽精度、降低画质或更改限帧器掩盖差异。测试侧选卡与产品API策略分开。

## 证据位置

- 当前失败：`artifacts/migration/cloudTemporal/temporal/acceptance/run-2026-11-15T00-31-36-289Z/`，预算已耗尽。
- 旧NVIDIA通过：`artifacts/migration/cloudTemporal/native/2026-11-13T05-52-51-988Z/`。
- 详细归因：[nativeFailureAnalysis.md](../.ai/subagents_tasks/2026-11-13/cloud-temporal-reconstruction/nativeFailureAnalysis.md)。
- 暂缓的离线候选任务：[cloud-portable-precision](../.ai/subagents_tasks/2026-11-15/cloud-portable-precision/task.md)。

此问题保持开放；NVIDIA主线通过后仍不能将其关闭。
