# GPU LOD 非选择阶段 CPU 归因

2026-11-17。**一个有界分段诊断组完成：上一组整帧 CPU wall 增加 7.77% 的现象没有复现；本组两段批处理均低于两段独立模式。已定位共同 CPU 开销的主要阶段，没有确认需要修补的批处理功能缺陷。**

原不利样本继续保存在 [前一组短性能对照](naniteGpuLodBatchPerformance.md)，不覆盖、不删除，也不将其归因为 GC 或已经证实的普通抖动。

## 为什么另做这一组

前一组 Worker CPU 时钟主要落在 0.1 ms 网格，而两种模式整帧均值只相差约 0.0156 ms；独立模式前后块均值约 0.23→0.17 ms，批处理约 0.18→0.29 ms。原顺序和时钟条件不足以把差异归到某个函数。

静态调用链确认：两模式都经过 `FramePipeline.render → models.prepareFrame → WebGPUBackend.draw → uniform 写入 → IndexedRenderBundleCache → flushUniformPages → encoder.finish → queue.submit → 事务结算`。批处理没有额外的模型投影、render pass 或 bundle 录制支路。

## 测量方式

- 同8个中国尊组件、同矩阵/质量/数值移动轨迹、2560×1440、原240Hz cap，HDR Off / AA Off。Chrome157.0.8103.79，实际 Worker `nvidia/lovelace`，真实 OffscreenCanvas/rAF/submit/compositor。
- 唯一浏览器组，四个移动窗口各1200帧、预热120帧，顺序 **独立→批→批→独立**，正式窗口约20秒。没有新增静止、GPU时间戳、CPU采样器或十分钟测试。
- 独立测试HTTP端口启用COOP/COEP；实际 Worker `crossOriginIsolated=true`，冷态观察到时钟最小正步长约 **5μs**。
- `NativeGpuLodCpuMeasurement.ts` 只在本诊断构建替换原测试measurement；使用18个复用时钟槽、固定行数组，窗口外才创建结果对象。边界包装在启动时建立，没有逐draw计时或逐帧创建包装函数。
- 保留全部原始行和阶段标记；逐帧验证主链时序、嵌套编码区间和分段总和闭合。两个模式都使用同一观察器。
- 新测试文件lint零问题，main/render/resource/tests四项目strict通过，WGSL114文件检查通过；324个原产品源SHA匹配上一组。原生构建结束核对375项源/输出身份。

本次有测试头和观察器变化，**新旧组的绝对CPU均值不能直接相减**；只比较本组的两模式。时钟和包装开销包含在阶段值内，不能视为无观测干扰。

## 四窗结果

| 指标 | 独立1 | 批1 | 批2 | 独立2 |
| --- | ---: | ---: | ---: | ---: |
| 实际提交FPS | 239.61 | 239.80 | 240.00 | 239.80 |
| 整帧CPU wall均值 / ms | 0.25865 | 0.19977 | 0.19246 | 0.25323 |
| 选择准备+编码均值 / ms | 0.05100 | 0.02637 | 0.02530 | 0.05138 |
| 整帧CPU wall p95 / ms | 0.435 | 0.315 | 0.290 | 0.385 |
| 整帧CPU wall p99 / ms | 0.560 | 0.420 | 0.345 | 0.520 |
| 帧间隔p99 / ms | 5.060 | 4.290 | 4.290 | 4.560 |
| 最大帧间隔 / ms | 12.860 | 9.785 | 5.030 | 9.610 |
| ≥25 / ≥50ms次数 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |

同模式两窗均值：独立 **0.25594ms**，批 **0.19612ms**，本组批处理较低 **23.37%**。选择准备+编码为 **0.05119→0.02584ms**。非选择部分为 **0.20475→0.17028ms**，本组同样没有升高。

这提供了两个顺序方向一致的局部CPU收益证据，不证明完整场景、长期稳定或原先7.77%差异的唯一原因。前一组没有对应阶段标记或原生CPU栈，无法事后把它唯一归到环境、GC、驱动或某个函数。

## CPU 剩余开销在哪里

两窗平均值；嵌套的选择编码单列，不与包含它的事务开始重复求和。

| 实际边界 | 独立 / ms | 批 / ms | 所含工作 |
| --- | ---: | ---: | --- |
| 呈现及uniform准备 | 0.07682 | 0.06870 | 从beginFrame返回到bundle.beginPass：canvas纹理/租约/视图、附件设置、349包uniform遍历、进入render pass等 |
| bundle匹配及执行 | 0.04148 | 0.03279 | beginPass到endPass：逐簇已有命令匹配、缓存bundle执行、render pass结束与缓存工作集结算 |
| 选择准备 | 0.02994 | 0.01693 | driver.prepareFrame |
| 选择编码（嵌套） | 0.02125 | 0.00891 | driver.encode，包含在下一行 |
| 帧事务开始+选择编码 | 0.03360 | 0.01799 | 真实encoder、选择compute、texture/uniform事务打开 |
| 场景前导 | 0.02342 | 0.01733 | FramePipeline任务、Clock、Camera view和prepared frame输入 |
| 原生queue.submit调用 | 0.01651 | 0.01454 | 同一真实queue.submit及已存在的诊断提交计数 |
| 模型投影和绘制包收集 | 0.01064 | 0.00886 | 共用View、8个模型矩阵、drawList与FramePipeline命令收集 |
| uniform上传 | 0.00606 | 0.00510 | flushUniformPages |
| 原生命令finish | 0.00315 | 0.00254 | endNativeFrame入口到queue.submit入口，主要为encoder.finish |
| submit后资源结算 | 0.00473 | 0.00403 | 事务uniform/texture结算和Backend收尾 |

批路径中，前两段合计约 **0.10150ms，占非选择CPU wall约60%**。这说明接下来细分或优化应从这里开始，而不是将缺口继续算到GPU LOD选择算法上。

**不能进一步直接声称“uniform用了0.0687ms”**：该段同时包含getCurrentTexture、呈现租约/视图和native render-pass开始，尚未逐项拆分。bundle段也包含匹配与native execute/end，不能只凭该段耗时指认 `_matches` 或某个具体原生调用。

## 已排除与仍可优化的线索

- 两模式均349个绘制包、8个不同binding、8个bundle范围；所有窗口每帧恰好8次命中、8个已有bundle执行，窗口内重录、移除、新buffer、completion均为0。
- 对应源码：`WebGPUBackend.draw` 的uniform遍历和 `_encodeSurfacePass` 的bundle借用；`IndexedRenderBundleCache.addRange/_matches` 检查当前可变packet与已录命令是否仍一致。它是缓存正确性契约，不可无证明删去。
- 349个包共用8个binding，重复调用 `writeUniforms` 确实存在；当前版本机制避免重复GPU上传。共同uniform实际仍为每帧2次、1952B；选择上传另计，独立总计10次3488B，批总计4次2436B。
- 相邻同binding去重、通过明确的packet版本减少bundle逐簇匹配，可作为后续优化方向。但本组没有单独证明它们的CPU贡献，也未修改协议或这些产品行为，不能把整段时间当作其可节省上限。

## 资源、错误和证据

- 每窗1200次真实render/submit；独立每窗9600个compute pass，批每窗1200个，两者组件workgroup均9600。CPU LOD选择扫描0；原生错误和页面错误0。
- 恢复近处视角后，选择mask、请求和间接参数再次精确匹配CPU。最终buffer/texture/Registry/请求/Manager backing及计费/退休、Resource元数据/页均为0。
- 整卡4次粗采样GPU为27–36%，显存2749–2869MiB；进程家族私有内存689.2–780.1MiB。每窗仅一个主机样本，不能用于精确比较模式的GPU利用率或进程显存。
- 唯一组已结束，无自动追加；未修改产品或正式Worker。未运行完整回归、九段、流式逐出、普通Viewer、HDR/TAA或GPU meshopt新验收。

源/逐帧/阶段数据及恢复图：`artifacts/migration/naniteGpuLodBatch/cpuAttribution/`。任务配置、独立预算、strict/lint/执行/分析日志：`.ai/subagents_tasks/2026-11-17/naniteGpuLodCpuAttribution/`。

```powershell
$env:NODE_OPTIONS='--max-old-space-size=2000 --max-semi-space-size=16'
node .ai/subagents_tasks/2026-11-17/naniteGpuLodCpuAttribution/analyzePerformance.mjs .ai/subagents_tasks/2026-11-17/naniteGpuLodCpuAttribution/nativeConfig.json
```

当前判断：没有证据要求为上轮单次CPU上升修改批处理算法；已有正确性、GPU局部开销和本组CPU证据支持进入真实模型集合接入阶段。普通场景接入、动态成员/流式驻留反馈与正式Worker替换仍需各自实现和验收，不由本组通过替代。
