# 原色影像预乘累加：画质通过，GPU 收益未达标

2026-11-02。独立单因素实验已终止，候选已撤回。M14.5 综合性能仍未通过。

## 实施与实际结果

只改 `imagerySurfaceFragment.wgsl`：入口预乘初始 RGB，循环保留预乘 RGB，出口直接返回；原 alpha/denominator/sign/max、每次取样/UV/mip、覆盖、层序、分批、hardware blend 和时序返回标记均保留。未改 HDR/UE/physical Shader 或资源实现。候选先通过 strict4、普通三入口和原 surface 的透明度更新/零透明度/覆盖/第三页/地理与墨卡托/独立消费者及退休断言。

随后按[预先冻结计划](../../artifacts/migration/imageryPremultiplied/plan.md)，复用真实 30 源/9mip/300 关联输入、生产渲染器，执行一次 browser、四个独立 Scene 的 B/V/V/B 组件对照。512/64 quad × 两种分批，每 case 预热 8 帧、测量 64 次实际 Worker rAF/submit；每变体每 case 为两个独立 Scene、128 帧，帧不是独立重复。工具读取当时主屏 2560×1440@240Hz；其 headless 硬件原生呈现/截图仅是组件测量，不是可见全屏实景长测。

| 主要 512 case | baseline GPU 均值 ms | candidate ms | 降低 | 原门槛 |
|---|---:|---:|---:|---|
| 2 批 | 0.556544 | 0.540672 | 2.85% / 0.015872 ms | 未达 |
| 101 批 | 0.502784 | 0.651264 | -29.53% / -0.148480 ms | 未达 |

两个主要 case 原先均要求至少 10% 且 0.05 ms 收益，未修改该门槛。基线首尾 2 批为 0.558080/0.555008 ms，101 批为 0.480256/0.525312 ms，波动完整保留。64 quad 时间戳有量化，仅作质量对照。以上不足以证明普遍设备表现或具体编译器/硬件根因。

全图最大通道差 1，只有两个候选的 512/2批各 13 像素发生变化；其余最大差 0。原两级门槛、基线首尾差 0、query 前后差 0 都保持。四 Scene 均错误 0、最终纹理/buffer/注册资源/request 为 0、两个真实 Worker 正常关闭。每测量帧原 2 render pass、1 encoder/submit/canvas borrow，0 queue completion wait，窗后一次 query copy/map。

## 回滚与验收边界

恢复前核对受测 492 产品/core SHA，保护后续修改。候选保存在 `artifacts/migration/imageryPremultiplied/candidateShader.wgsl`，原文恢复到正式源码。重新构建普通三入口；492 产品/core、460 编译源/40 普通输出及已验收 SDK/core 包 SHA 全部与实验前相同。没有删除证据或替换正式包。

1763 CPU 为本轮之前、同 492 产品源码的实际通过结果；本 Shader 实验未再次运行完整 CPU 或 113 组全局门禁。原 surface 原生门禁为本候选新执行一次。没有新十分钟 20/100 性能、GC/原生注销/ACK 因果或移动端结论。

## 对下一步的约束

按[保存的实际输入账本](../../artifacts/migration/imageryPremultiplied/sourceReuseAudit.json)离线核对了选中瓦片 `3/12/1`：300 个关联只对应 30 个取样身份，各出现 10 次；但它们分散在 5 个实际数组视图、120 个 native draw 中。79/22/19 个 draw 分别有 2/3/4 个关联，**每个 draw 内重复取样为 0**。

所以不能根据“全瓦片只有 30 个源”就加 fragment 内 sample 缓存：这种缓存无法跨 draw 复用值。该单瓦片记录不是完整当前轨迹，不能直接归因全部 100 层性能。下一步应先核对现有页面驻留与二页分批约束造成的实际成本，再决定是否存在保持资源所有权、层序与两纹理槽位的改法。未实现新数组重排或其他候选，也未开启新运行预算。

## 证据

- [决策与原始 GPU 结果](../../artifacts/migration/imageryPremultiplied/decision.json)、[完整结果](../../artifacts/migration/imageryPremultiplied/runs/2026-11-01T22-55-56-071Z/results.json)。
- [原 surface 门禁](../../artifacts/migration/imagerySurfaceDraw/browser/2026-11-01T22-55-38-029Z/results.json)、[独立预算](../../artifacts/migration/imageryPremultiplied/budget.json)。
- [恢复身份](../../artifacts/migration/imageryPremultiplied/finalIntegrity.json)；同目录保留 strict、build、原 surface、组件及回滚 build 日志。

Scene Worker 持续独占 Scene/Camera/LOD/GPU/Shader/HDR/TAA/原生 rAF/submit；Resource 专用通道直连 Scene，main 保持 API/DOM/输入/配置/生命周期。没有修改帧管理、增加检查/等待/RPC、创建代理或重启已终止实验。
