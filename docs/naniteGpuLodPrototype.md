# Nanite GPU 选择原型：单组件验收记录

2026-11-17 跟进：[正交尺度补验与单组件短测](naniteGpuLodOrthographic.md)已补齐不同正交尺度覆盖，实际10000/100宽度得到126/3500三角形、CPU/GPU精确一致。单组件短测约240次提交/秒，无明确加速收益。以下保留11月16日原组的实际范围和覆盖缺口记录。

2026-11-16。当前是中国尊 `mesh90` 单组件、固定有界物理驻留的隔离原型，尚未接入普通 Viewer 或替换正式 Worker。用户授权的一次恢复组已执行完毕，不再追加浏览器样本。

## 实现范围

- `NativeLodState.ts` 借出原 Float64 预处理结果及事件驱动的就绪状态，CPU 原选择算法保留作对照。
- `prepareNativeGpuLod.ts` 打包层级、簇、物理索引地址、就绪状态及拓扑层次；GPU 使用 Cesium high/low 分别相减。
- `NativeGpuLodSelector.ts` 和 `shaders/nativeGpuLodSelect.wgsl` 在原帧 encoder 中计算层级/簇选择、整 cut 迟滞、缺失请求与间接参数。只有原 submit 接受后才推进历史槽；正常 GPU 模式不运行 CPU LOD 扫描。
- `IndexedDraw.ts` / `IndexedRenderBundleCache.ts` 支持真实 `drawIndexedIndirect`，参数 buffer 身份及 offset 参与命令身份和资源退休失效；稳定参数内容变化无需重建 bundle。
- `scenePassDefinitions.ts` 增加 `geometry.nativeSelect` 语义角色，位于原 opaque 绘制前。没有额外 rAF、提交者、逐帧读回或 completion 等待。

每组件一个 64 线程 workgroup；本样本为 2 个层级节点、84 个簇、2 个数据块、2 个拓扑层。间接参数保持每簇一个记录，没有宣称完成多组件压缩命令流或 GPU meshopt。

## 实际验收结果

第一组在原生 Shader 编译时因 WGSL 保留字 `target` 失败，执行场景数为 0。仅将该函数参数更名为 `maskOffset`；原失败源码、日志和结果保留在 `artifacts/migration/naniteGpuLodPrototype/nativeValidated/`。

用户随后明确批准增加一组相同范围恢复验收。恢复组独立配置、输出、源码 SHA 和启动记录位于：

- `.ai/subagents_tasks/2026-11-16/naniteGpuLodPrototype/recovery/`
- `artifacts/migration/naniteGpuLodPrototype/nativeRecovery/`

恢复组真实 NVIDIA/Lovelace Worker、2560×1440、HDR/AA Off。原 runner 报告 `passed`，15 个实际场景的 selected / missing requests / 每簇五字间接参数与原 Float64 CPU 对照精确相同；30 张 CPU/GPU PNG 按场景逐对 SHA 相同。近景和恢复场景前景均为 342054 像素。

| 场景 | 实际三角形数 |
| --- | ---: |
| 初始视锥外空 cut | 0 |
| 根回退 / 逻辑缺失 | 504 |
| 完整近景 / 侧面 / 恢复 | 3500 |
| 透视距离 800 / 1500 / 5000 | 1764 / 882 / 126 |
| 迟滞 1100 → 950 → 800 | 882 → 882 → 1764 |
| 正交 coarse / fine / missing 标签 | 3500 / 3500 / 504 |
| 完整数据视锥外 | 0 |

稳定窗口持续提交 32 个真实新帧：新增 32 encoder、32 render、32 submit；新增 buffer、compute、bundle、completion 等待及 CPU 对照扫描均为 0。选择器内部 CPU 扫描累计也为 0。

一次注入 submit 拒绝：serial 保持 788，历史槽保持 1；恢复后 serial 792，历史槽 0，选择和参数再次精确匹配。最终 buffers / textures / registry / requests、Manager 活跃/退休/预留账本以及 Resource 元数据全部为 0，非预期 WebGPU 错误为 0。Manager 峰值记账为 713356 字节，不能作为进程显存或整场景内存。

## 复核发现的覆盖缺口

**这次不能认定正交粗细 LOD 已完整验收。** 测试夹具 `_pose()` 先 `setProjection(width)` 再 `setView()`；生产 Camera 的 `setView → _publishPose → _adjustOrthographic` 会按地面距离/椭球高度重新设置宽度。两个正交机位相同，配置中的 10000/100 宽度被同一相机行为覆盖。测试确实运行了正交路径并与 CPU 对照相同，但没有证明两个不同正交宽度下的 LOD 转换。

本次不修改生产相机行为，不重写已冻结结果，也不自动追加 GPU 测试。后续应修正夹具的配置顺序、记录最终实际 frustum 宽度并断言不同尺度后，再验证这一缺口。已保存的 15 组精确对照及生命周期结论保持其实际范围。

## 命令与证据

恢复组只执行以下 prepare / run 各一次：

```powershell
node --max-old-space-size=2000 --max-semi-space-size=16 .ai/subagents_tasks/2026-11-16/naniteGpuLodPrototype/recovery/runNativeGpuLod.mjs .ai/subagents_tasks/2026-11-16/naniteGpuLodPrototype/recovery/nativeConfig.json prepare
node --max-old-space-size=2000 --max-semi-space-size=16 .ai/subagents_tasks/2026-11-16/naniteGpuLodPrototype/recovery/runNativeGpuLod.mjs .ai/subagents_tasks/2026-11-16/naniteGpuLodPrototype/recovery/nativeConfig.json run
```

准备记录 339 个源码输入和 8 个输出身份。既有 `unitRecovery.log` 为 412/412 相关 CPU 测试通过；`finalTypecheck.log` 为四个 strict 配置通过；`build.log` 为三入口隔离构建、550 个源码输入通过。这些检查在本次恢复前已完成，没有把读取旧日志称为本轮重跑。

本组测量段仅 5.185 秒，不是性能验收。入口整卡 GPU 为 11%、可用 RAM 约 39.1 GiB；运行期主机采样列表为空。因此没有新的 FPS、p95/p99、最大间隔、长尾频次、CPU/GPU 负载或进程显存结论，也不能用本次推断 GC 或原生呈现停顿原因。

## 未完成

正交粗细尺度覆盖、多组件 GPU 选择、GPU 反馈驱动的有界异步流式请求/物理逐出、普通 Viewer 接入、GPU meshopt、玻璃 Nanite/AVBOIT、公平 UE 性能对照、九段 Web 240 FPS 均未验收。TAA 扩展继续暂停，正式 Worker / dist 未替换。
