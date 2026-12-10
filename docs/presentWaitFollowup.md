# 偶发出帧停顿：等待重启或启动环境变更后复核

记录日期：2026-11-09。状态：**本轮诊断与证据归档完成；尚未修复，等待用户重启或更换启动环境后再复核。** 具体环境变更以届时实际操作为准，不预设已经更换驱动。

## 本次发现

在一次 41.400 ms 的成功 submit 间隔中，已按同一 ETW 事件的 QPC、线程身份和实际调用栈关联出以下依赖：

1. NVIDIA 用户态驱动工作线程在提交硬件呈现队列时，等待 Win32k USER 共享临界区 39.5177 ms。
2. 将该线程置为 ready 的匹配释放栈来自 Windows 系统组件 SoftLandingTask.exe 的退出清理。
3. 驱动线程随后通过 ReleaseSemaphore，解除 Chrome GPU 主线程在 D3D 共享 fence 发布路径中的 31.1548 ms 等待。

这两个长等待相互重叠，不能相加。后续另一次 DWM 状态锁等待仅 0.0252 ms。前后两帧的 FramePipeline CPU wall 为 0.4/0.3 ms，记录到的同 Scene 线程 GC 执行 scope 与本次间隔没有重叠。

当前判断：优先考虑 Windows 窗口资源竞争经驱动传导到浏览器图形同步链的偶发停顿。暂不据此修改 MapZeta 渲染实现、画质、限帧器或帧生命周期。

## 结论边界

- 没有锁地址和完整获取/持有区间；39.5177 ms 是驱动的等待时间，不能认定 SoftLandingTask 独占持锁了同样长的时间。
- 尚未确定 SoftLandingTask 为何在当时退出、问题出现频率，以及是否与 Windows/驱动版本交互有关；没有确认某个组件或驱动存在缺陷。
- 结论仅针对此次事件，不能追认此前所有长间隔。旧 Dawn CPU/ACK 背压等事件仍保留各自的证据。
- 本次 GPU 主线程长等待位于共享 fence 发布路径；此前把附近 Present1 栈当作该次长等待的中间判断已经纠正。
- 此次关闭了重型 Chrome GPU/Viz tracing，但 ETW 采栈仍有观测开销；不作为公平性能 A/B 或修复收益证明。

## 后续对照基线

| 项目 | 本次已记录值 |
|---|---|
| 捕获目录 | `2026-11-09T11-17-24-686Z` |
| 浏览器版本 | Chrome 156.0.8078.80 |
| NVIDIA 模块版本 | 617.42 / nvwgf2umx.dll 32.0.16.1742 |
| SoftLandingTask 文件版本 | 2608.26001.0.0；这是组件文件版本，不是整机 Windows 版本号 |
| 主屏/实际绘制分辨率 | 2560×1440，240 Hz |
| 场景 | 真实本地 diagonal.gltf，globe:false，0 影像，UE HDR/TAA，opaque，静止持续提交真实新帧 |
| 产品身份 | 本轮交付时 310 个候选源文件与 40 个正式输出 SHA 全部匹配，正式 dist 未替换 |
| 收尾 | 两个 Worker 已关闭、最终资源/请求归零、错误为空；采集进程已退出，专用 WPR 会话停止 |

## 用户回来后的续接步骤

1. 先记录用户实际做了什么：仅重启、改变启动方式、更新/回退驱动或系统，以及变更后的版本。若同时改变多项，不能把改善直接归因于其中一项。
2. 先在不启用性能采集的正常使用中，用相同场景、分辨率和刷新率观察是否仍能感知且反复出现卡顿；记录大致频率、触发动作及启动后多久发生。一次未复现不能判定已经修复。
3. 如果仍明显复现，再根据新现象决定是否需要一次独立、有界的原生诊断。所有旧采集预算继续保持 terminal；本记录不启动新采集，也不自动重跑旧脚本。
4. 若取得新证据，单独保存并与此次等待链对照；不要覆盖旧失败、原始栈、修正记录或交付回执。

本次仅记录续接事项。没有执行重启、驱动更换、系统组件禁用或新的性能测试。等待用户完成实际调整并要求继续后，再开展上述复核。

## 已归档证据

- [完整诊断报告](../artifacts/migration/performance/nativeSweep/presentWaitCapture/results.md)
- [交付回执、源码/证据 SHA 与验证范围](../artifacts/migration/performance/nativeSweep/presentWaitCapture/delivery.json)
- [同事件等待与释放栈](../artifacts/migration/performance/nativeSweep/presentWaitCapture/runs/2026-11-09T11-17-24-686Z/waitAttribution.json)
- [组件版本与 SHA](../artifacts/migration/performance/nativeSweep/presentWaitCapture/componentIdentity.json)
- [已纠正的中间分析](../artifacts/migration/performance/nativeSweep/presentWaitCapture/analysisCorrections.json)

原单次采集为 1/1 成功并终止；前一次 modelGapCapture 的 terminal-failed 保持不变。此续接记录追加于证据归档之后，不改写原 delivery.json 的历史哈希。
