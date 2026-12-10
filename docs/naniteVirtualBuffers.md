# 虚拟几何地址与多BANK buffer方案

后续[CPU诊断](naniteFull03CpuProfile.md)已以487页通过真实完全驻留、恢复和销毁归零；profiler下移动235.77FPS不能当作补丁收益。叶簇投影补丁只完成CPU精确对照，未GPU复测。以下为前序设计和历史范围。

最新[完整03段补充验收](naniteFull03RecoveryResults.md)：静止239.45/移动184.67FPS；移动真实补页导致完全驻留门禁失败，正常恢复/销毁未执行。预热请求闭包已CPU修正，尚未GPU复测。下文继续保留前序设计和原范围。

2026-11-16更新：[正常调用方的逻辑存储入口](naniteLogicalStorage.md)已隐藏物理BANK参数；[完整03段加载证据](naniteFull03Results.md)显示146.72 MiB实际驻留分布于18个合法buffer。唯一原生轮次因夹具错误终止，FPS/整段销毁未验收。下文保留前序设计和历史范围，不扩大既有测试结论。

此前功能进展见[两个真实组件共享驻留工作集](naniteSharedWorkingSet.md)：固定三个小BANK、单资源配额与全池容量分离、压力等待/轮转/独立移除与重开已有原生保存证据。按需BANK增长、packed/GPU-driven及完整九段性能仍未验收。

2026-11-15，用户要求在继续多组件共享池之前考虑128MiB限制和虚拟buffer。本文记录总体设计；后续的[两个小物理BANK功能验收](naniteMultiBank.md)已完成，包含跨BANK引用和真实绘制。按需扩容、大共享工作集和完整场景尚未验收。原单BANK记录继续保留，不扩大旧预算的通过范围。

公共存储层的详细设计现见 [公共 GPU Buffer 管理方案](gpuBufferManagement.md)。区间分配器、Manager 和 Pool 已实现，并于2026-11-15通过CPU与两个小BANK原生验收；随后Nanite单BANK父资源接入也通过独立真实NV门禁。本篇继续负责Nanite专用的依赖、跨BANK安装和LOD覆盖，单BANK通过不表示几何多BANK已落地。

2026-11-15 源码复查后：实际实现按 [公共 Buffer 编码计划](gpuBufferImplementationPlan.md) 分批推进。先保留 Nanite 位置/法线共享 vertexBase 和 vertex/index 成对预留，通过 Manager 管理三个父 backing；不直接拆成三个通用子分配池。公共目标是调用者不硬编码单 storage 窗口上限，跨 BANK 的 shader 访问与绘制批次仍由本功能负责。

开源及本地既有实现的源码对照见 [多 BANK 实现参考](naniteBufferReferences.md)：优先参考 Bevy 的多 buffer 组织，评估 OffsetAllocator 的区间算法，保留现有 Nanite 驻留与提交语义；本次调研没有修改产品实现。

先做单BANK父资源接入公共Manager，再推进多BANK：原[单BANK接入状态](naniteResidencyControl.md)通过范围不变。新独立预算已验证root/detail分属两BANK、1702条foreign引用、实际draw buffer身份、NV数值/三姿态像素差0和最终归零，见[本轮证据](naniteMultiBank.md)。当前显式多BANK预创建固定组数，默认仍为1；没有接普通Viewer或替换正式dist。

## 1. 真实限制

在当前NVIDIA/Lovelace的真实Worker中，以产品相同的`high-performance`和默认`requestDevice()`查询；没有大buffer分配或渲染性能测试。证据：

`D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-15-buffer-limits/limits.json`

| 限制 | 当前GPUDevice实际授权 | GPUAdapter报告能力 |
| --- | ---: | ---: |
| maxBufferSize | 256MiB | 2GiB |
| maxStorageBufferBindingSize | 128MiB | 2GiB-4B |
| maxStorageBuffersPerShaderStage | 8 | 16 |
| maxBindGroups | 4 | 4 |
| minStorageBufferOffsetAlignment | 256B | 256B |

128MiB是当前单个storage绑定范围限制，不是WebGPU总GPU内存只有128MiB。一个buffer即使能创建256MiB，也不能在当前设备上把它整个绑定成一个256MiB storage范围。当前几何buffer同时作为STORAGE与VERTEX/INDEX使用，必须同时满足两类限制。

后续只按实际`device.limits`计算容量。adapter的较高上限需要在requestDevice时显式申请，不能当已经授权；首版不依赖申请2GiB buffer解决规模问题。

## 2. 采用软件虚拟地址层

逻辑几何数据保持稳定身份，物理驻留可移动或不存在：

```text
资源ID + 原生数据块ID
          │
          └─ 驻留表 → BANK身份、物理区间、generation、引用状态
                           │
                           ├─ 位置buffer
                           ├─ 法线buffer
                           └─ 索引buffer
```

- 它是软件地址与分配抽象，不是WebGPU提供了一个无限、硬件自动分页的GPUBuffer。
- 物理buffer仍分别满足maxBufferSize/storage binding限制；shader只能访问本次绑定的真实buffer。
- 使用数值句柄及预分配TypedArray记录，避免逐簇JS对象/WeakMap缓存树。驻留表、绑定与映射在安装/淘汰/代际变化时更新，稳定帧不重建或序列化。
- 一个原生几何数据块的物理分配不跨BANK，整个组件允许覆盖多个BANK；跨块引用在安装时处理。逻辑资源ID与块内地址分开，不把整个场景所有字节塞进一个u32全局地址。
- 公共buffer分配/句柄层归`render/gpu`；原生几何的页关系、reference解码、覆盖和LOD规则归virtualGeometry。实现时提取实际复用的存储边界，不预建其它功能的空后端。

## 3. 首轮分配策略

默认单BANK的兼容上限是位置+法线+索引**合计32MiB**，不是三条buffer各32MiB；旧单BANK样本463956B，新两BANK样本合计706032B。资源安装owner的maximumBytes当前仍限制全部BANK合计不超过32MiB，扩大工作集前须单独区分池/资源预算；本轮不受128MiB storage上限影响。

下一步先沿用这一小BANK规模，添加有限多个BANK，避免先制造巨型单buffer：

下面的按需创建/淘汰策略仍是后续大工作集设计；本轮已验收的是创建入口显式预分配两组小BANK，未实现动态增加或缩小BANK。

- 每个实际buffer大小在创建入口按配置与`device.limits.maxBufferSize/maxStorageBufferBindingSize`取交集，并满足对应布局/绑定对齐；容量和派生值只计算一次。
- 几何BANK初始仍按合计32MiB级管理。位置/法线/索引依实际profile分配，共同计入驻留预算；不能把三条流各自当完整预算。
- 例如几何驻留预算256MiB最多容纳8个合计32MiB的BANK；这只是设计示例，不是已实现默认，也不是宣称最优内存值。
- BANK按需创建，达到总驻留预算后淘汰未锁数据；仍有active/pending/transcode锁时等待或使用父覆盖，不越界增长。
- 预算分别明确几何驻留、有限上传暂存及其它渲染资源，不能把HDR/TAA/影像内存遗漏后称为全场景256MiB。
- 当前按整个BANK绑定、shader内部使用局部地址。256B的storage绑定offset约束不意味着每个顶点都需要256B对齐；若使用子范围绑定，才按其实际绑定约束准备offset。

## 4. 已实现的小规模路径与后续扩展

### 地址和绘制

`NativeResidencyState.bank[slot]`已记录物理BANK身份；原slot/offset/generation、cut/依赖锁和真实提交事务继续使用。每个分配仍成对落在一个BANK，偏移为本地元素索引。

physical spans保留firstIndex/count布局，另有预分配的BANK-ID数组；RootPrimitive在cut变化时把对应的真实positions/indices写入非提交槽。仅同BANK相邻范围可合并，原顺序不变。后续不透明归并仍须遵守语义，透明顺序不能为减少切换打乱。

沿用现有bundle缓存对positions/indices原生身份及区间的失效处理；BANK/代际切换发生时更新复用packet，不逐帧创建一份绑定或快照。

### 跨BANK reference解码

`nativePageInstall.wgsl`的reference phase读取目标BANK的一组流，foreign条目跳过sentinel；`nativeReferenceCopy.wgsl`按来源BANK批量绑定和复制flattened独立顶点。原生u32地址仍只在其BANK中有意义，没有全局GPU指针或未绑定寻址。

推荐保持独立顶点解码与reference复制分阶段，在**真实安装时**按reference来源BANK准备紧凑映射，按来源BANK分批dispatch：

- 本BANK引用：沿用一个read_write位置/法线对的方式，避免把同一buffer同时作为不同读写绑定造成alias冲突。
- 外BANK引用：绑定一个来源BANK位置/法线、一个目标BANK位置/法线和紧凑引用映射。每批只访问已绑定资源，不要求bindless buffer数组。
- 使用GPU批量复制引用顶点；不退化为每个顶点一个CPU copyBufferToBuffer，也不在CPU解码位置或法线。
- 来源、目标和安装交接锁保持到提交/接收边界；安装完成后不把转码依赖永久当绘制驻留。

新reference批次仍属resource.upload，绘制仍属forwardOpaque，不增加空语义pass。按实际8个storage/4个bind group边界组织，复用已有布局，不用增加第五个bind group规避限制。

GPU-driven未来也必须按BANK组织处理和实际绑定，不能让一个shader读取任意未绑定BANK。软件虚拟地址不改变这一WebGPU边界。

## 5. 实施顺序与验收

1. 先补多BANK数值映射/容量分配，保留已验收单BANK行为；CPU覆盖上限、跨BANK定位、代际复用及引用锁。
2. 少量真实组件共享池，并故意使用很小BANK强制跨BANK，避免测试数据太小始终落在第一个BANK。
3. 验证跨BANKreference GPU输出、完整组覆盖、真实submit失败、淘汰/重载与零账本；保留同NV设备fixed对照和原GLB像素门禁。
4. 记录BANK数量/实际buffer字节/绑定和dispatch次数、上传暂存峰值及分配碎片，再决定BANK大小和预算。尺寸大不等于性能更好，多BANK也有绑定/dispatch开销。

两个小BANK的本批生产/CPU/原生切片已完成，旧GPU预算没有重跑，32MiB兼容保护没有放大。后续是少量真实组件、公平调度、池/资源预算与按需扩容；正式Worker、packed resident、多资源完整场景和九段240FPS仍未完成，不自动追加本轮样本。
