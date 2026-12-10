# NVIDIA基线、显卡选择与法线差异闭合

2026-11-15。用户切回NV后已完成一次新的NVIDIA硬件限定验收。**此前法线位差随实际WebGPU显卡变化；共享池地址重映射没有改变输出。** 之前仅检查整卡GPU/驱动、没有逐组核对Scene的`GPUAdapter.info`，遗漏了显卡身份变化，现已纠正。

## 1. 已保存证据

| 运行 | Scene实际adapter | 对11/13旧normal基线 |
| --- | --- | --- |
| 11/13 foundation/runtime LOD | `nvidia / lovelace` | 原接受基线 |
| 11/14 residency失败 | `amd / rdna-2` | 37852个分量不同，最大4.3213367462158203e-7 |
| 11/15同设备fixed/pooled对照 | 两者均`amd / rdna-2` | 两条路径互相完全一致，共同存在上述旧normal位差 |
| 用户切回NV后的本轮 | 候选和GLB参考均`nvidia / lovelace` | **position/normal/index全部分量差0** |

本机系统设备包括RTX4080 Laptop GPU和AMD610M；浏览器隐私限制使adapter device/description为空，但vendor/architecture明确区分两者。不能用`nvidia-smi`有数据或整卡负载低就断言被测Worker正在使用NVIDIA。

这条NVIDIA A→AMD B→NVIDIA A的记录，加上相同源、相同算法和各自同设备固定/池路径逐值一致，闭合了本问题：跨显卡的原生浮点运算最后几位不同。没有为迎合旧基线修改解码数学、量化、normal或Shader，也没有放宽误差断言。没有进一步分析哪条GPU指令/编译优化产生每个末位；本问题不需要用产品补丁强制跨GPU逐位normal确定性。

## 2. 最小初始化修改

`src/render/gpu/WebGPUBackend.ts`：

```ts
const adapter = await navigator.gpu.requestAdapter({powerPreference:'high-performance'});
```

原先直接`requestAdapter()`不指定性能偏好。现在只在Scene Worker初始化时请求高性能适配器；不硬编码NVIDIA、不增加逐帧适配器查询/校验、帧循环、RPC或资源保留。`powerPreference`是浏览器提示，不能保证任意Windows/浏览器配置一定选择独显。本轮选择结果也包含用户切换GPU模式的作用，不能声称单独由这一参数完成了切换。

测试配置`webNativeNvidiaResidencyConfig.json`明确`requiredVendor: "nvidia"`；验收检查真实`started.adapter.vendor`，误用AMD就失败，不得计入NV基线。后续NV测试仍需记录真实adapter与驱动，不能只记录整卡GPU。

## 3. 验证结果

- 128项相关CPU检查本轮真实重新执行通过。新增断言观察真实Backend向native边界传递`high-performance`，连续两次draw不会再次请求adapter。
- 保留改动前红样本127/128，改动后128/128；不是mock显卡选择算法，只记录API实际调用参数。
- main/render/resource/tests严格TS本轮通过；普通三入口隔离构建通过，main24/0/0、Scene0/242/0、Resource0/0/18，没有写正式dist。
- 新原生预算一次准备/一次浏览器/240秒，通过且TERMINAL；旧预算和失败保持原样。
- Scene实际`nvidia/lovelace`，系统NV驱动617.42；2560×1440/240Hz，HDR/AA Off。启动整卡GPU7%、可用RAM约47.6GiB，Node堆≤2048MiB。
- 同设备fixed/pooled完整GPU数组精确一致；与旧NVIDIA基线的47391个position分量、47391个normal分量、10500个index全部精确一致。
- 原始GLB数值：最大位置差0.00012508392334m、最低normal dot0.9999791391504514、有向位置三角形集合相同。
- 原始GLB正面/侧面/恢复三视角最大通道差均0。
- LOD/正交、真实提交拒绝与observer故障、未锁detail物理回收、容量等待root504、事件恢复重载3500、slot2 generation1→3、准备中销毁及最终两个Scene/Resource全部账本0通过，WebGPU错误0。
- 6个32真实新帧窗口各新增buffer/compute/bundle/completion wait=0；不等于全场景零对象，也不是240FPS性能报告。

## 4. 证据与后续

`D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-15-native-nvidia-residency/`保留计划、baseline/源码差异、红绿CPU、strict/隔离构建、实际native输入/driver/config SHA、完整GPU回读/PNG和最终summary。

命令记录（原生预算已关闭）：

```powershell
node --max-old-space-size=2048 tools/nanite/interop/runNativeResidencyUnit.mjs tools/nanite/interop/nativeResidencyUnitConfig.json
node --max-old-space-size=2048 tools/nanite/interop/runWebNativeResidencyControl.mjs tools/nanite/interop/webNativeNvidiaResidencyConfig.json
```

正式Worker/dist未替换；本轮是初始化偏好和单组件驻留功能检查，没有新的FPS/p95/p99/长尾/CPU帧/GPU时间或九段性能结论。下一步继续以NV为基线验证多真实组件共享池，不把AMD结果混入NV性能对照。
