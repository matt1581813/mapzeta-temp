# 多 BANK 与软件虚拟 buffer：现有实现对照

2026-11-15。用户要求先查开源实现及已有项目，再决定多 BANK 的实现。本文核对了下列实际源码；没有引入依赖、移植代码、运行上游性能测试，或更改产品渲染实现。现有设计见 [naniteVirtualBuffers.md](naniteVirtualBuffers.md)。

## 1. 结论

有现成的多 GPU buffer 分配、子区间分配和逻辑句柄实现。最接近当前几何池的是 **Bevy 的 SlabAllocator / MeshAllocator**；它已经使用 OffsetAllocator 的 Rust 移植版管理单个物理 buffer 内的区间。

建议采用其组织方式：逻辑资源 → BANK 身份 → 真实 buffer 与区间。BANK 内的分配算法可评估 OffsetAllocator，通用句柄及资源池接口参考 CubeCL。Nanite 的块依赖、LOD 覆盖、安装、淘汰和真实提交锁仍由当前 virtualGeometry 实现负责。

本次核对的实现里，没有能直接作为 MapZeta 完整 Nanite 多 BANK 驻留系统替换件的模块。软件地址也不能让 WebGPU shader 访问任意未绑定 buffer。

## 2. 开源实现

### 2.1 Bevy：优先参考的多 buffer 几何分配器

固定版本：`7ea4827e16d5d50d48e22d9a249c554ad073f38a`。许可：MIT / Apache-2.0；本次实际读取了 LICENSE-MIT。

- [slab_allocator.rs](https://github.com/bevyengine/bevy/blob/7ea4827e16d5d50d48e22d9a249c554ad073f38a/crates/bevy_render/src/slab_allocator.rs)
- [mesh/allocator.rs](https://github.com/bevyengine/bevy/blob/7ea4827e16d5d50d48e22d9a249c554ad073f38a/crates/bevy_render/src/mesh/allocator.rs)
- [MIT 许可](https://github.com/bevyengine/bevy/blob/7ea4827e16d5d50d48e22d9a249c554ad073f38a/LICENSE-MIT)

实际机制：

- `SlabAllocator` 保存多个 slab，即真实硬件 buffer；`key_to_slab` 将资源键映射到 slab ID（约 56–80 行）。
- 每个 slab 内使用 `offset_allocator`。分配和释放分别分阶段批量提交；大型分配可使用独立 slab。
- `MeshSlabs` 分别记录顶点、索引和 metadata 的 slab ID；`mesh_vertex_slice()` / `mesh_index_slice()` 返回真实 buffer 及范围（约 115、305–324 行）。
- slab 有最大尺寸，达到上限后另建 slab。增长会新建 buffer、GPU 复制旧内容，并记录受影响的资源键，供缓存消费者更新（slab 文件约 617–630、886–911、1128–1161 行）。

可借鉴的是身份与区间分离、多 buffer 管理，以及只使受影响消费者失效。不能直接照搬：

- 默认 `max_slab_size=512MiB`、大型分配阈值 256MiB，超过当前默认设备的 128MiB 单 storage 绑定范围；必须按真实用途与 device.limits 在创建入口确定容量。
- 自动增长和全量复制会产生临时内存峰值；我们首轮仍采用有限、按需创建的小 BANK。
- 上游增长路径自行创建 encoder 并 `render_queue.submit()`。MapZeta 必须走 Scene 的现有提交事务，不新增独立提交者。
- 通用 mesh 分配器不负责原生页引用、完整 LOD cut 或我们的 active/pending/transcode 锁。

### 2.2 OffsetAllocator：BANK 内的区间分配算法

固定版本：`3610a7377088b1e8c8f1525f458c96038a4e6fc0`。许可：MIT。

- [项目](https://github.com/sebbbi/OffsetAllocator/tree/3610a7377088b1e8c8f1525f458c96038a4e6fc0)
- [offsetAllocator.cpp](https://github.com/sebbbi/OffsetAllocator/blob/3610a7377088b1e8c8f1525f458c96038a4e6fc0/offsetAllocator.cpp)
- [offsetAllocator.hpp](https://github.com/sebbbi/OffsetAllocator/blob/3610a7377088b1e8c8f1525f458c96038a4e6fc0/offsetAllocator.hpp)
- [许可](https://github.com/sebbbi/OffsetAllocator/blob/3610a7377088b1e8c8f1525f458c96038a4e6fc0/LICENSE)

实际机制：固定两级尺寸桶及位图定位可用区间，分配时分割剩余空间，释放时合并相邻空闲区间。节点和空闲节点栈在 reset 时预分配（cpp 约 169–195、204–288、290–354 行）。上游将其描述为 O(1) 分配器；本次没有测量其在 MapZeta 中的性能。

它只分配数值 offset，不创建 GPUBuffer，也不管理 BANK、GPU 完成、LOD、网络流式加载或驻留锁。需要明确容量、元数据节点预算和布局对齐；不能把分配成功当作 GPU 生命周期安全。

适合评估为当前 first-fit 区间查找的后续替代。现有小样本没有证明 first-fit 是性能瓶颈，不能把替换算法宣称为已验证优化。若采用，可按算法移植为紧凑 TypedArray 元数据；现阶段不为每次小分配引入 JS/WASM 往返。

### 2.3 CubeCL / WGPU：通用内存池与实际绑定的边界

固定版本：`f612f780809b09aad9d385931683bfb17c403680`。许可：MIT / Apache-2.0；本次读取了 LICENSE-MIT。

- [WGPU storage.rs](https://github.com/tracel-ai/cubecl/blob/f612f780809b09aad9d385931683bfb17c403680/crates/cubecl-wgpu/src/compute/storage.rs)
- [sliced_pool.rs](https://github.com/tracel-ai/cubecl/blob/f612f780809b09aad9d385931683bfb17c403680/crates/cubecl-server/src/memory_management/memory_pool/sliced_pool.rs)
- [memory_page.rs](https://github.com/tracel-ai/cubecl/blob/f612f780809b09aad9d385931683bfb17c403680/crates/cubecl-server/src/memory_management/memory_pool/memory_page.rs)
- [memory_pool/base.rs](https://github.com/tracel-ai/cubecl/blob/f612f780809b09aad9d385931683bfb17c403680/crates/cubecl-server/src/memory_management/memory_pool/base.rs)
- [MIT 许可](https://github.com/tracel-ai/cubecl/blob/f612f780809b09aad9d385931683bfb17c403680/LICENSE-MIT)

实际机制：多个固定尺寸 backing 分配、内部切片、逻辑位置与句柄、对齐及空池释放。WGPU 最终仍将资源解析为 `buffer + offset + size`，再构造真实 BufferBinding（storage.rs 约 41–56、72–90 行）。

两个不能混淆的边界：

- `PageMapping::Lazy` 主要服务于丢弃计算执行的测量模式；正常执行默认 eager。它不表示浏览器自动按需驻留任意 GPU 数据。
- WGPU 资源包含可选 native device address；浏览器可移植路径不能依赖它。

适合借鉴通用池、句柄解析及真实分配统计；不引入整套计算框架，也不照搬其训练/计算流调度。

## 3. 已有本地项目

### JPEG WebGPU：借鉴需求和槽位管理

只读源码：

- `D:/3rdParty/jpeg_textures/webgpu-demo/src/webgpu/shaders/cache.ts`：`slotOwners`、`keyToSlot`、可见/固定状态和空闲槽计数。
- `D:/3rdParty/jpeg_textures/webgpu-demo/src/webgpu/pipeline-create.ts`：45 行检查、70 行申请 `maxStorageBuffersPerShaderStage: 14`。
- `D:/3rdParty/jpeg_textures/src/CudaVirtualMemory.h`：77、122 行分别使用 CUDA `cuMemAddressReserve`、`cuMemMap`。

WebGPU 缓存可参考逻辑 key → 物理槽、可见需求和回收规则，但它处理纹理缓存，不是任意几何 storage buffer 的统一寻址模块。当前 MapZeta 默认授权 8 个 storage 绑定，不能原样使用其 14 绑定布局。CUDA 部分是真实原生虚拟地址映射，不能移植为浏览器 WebGPU API。

### UE Nanite：借鉴驻留依赖与 fixup，单独区分许可和 API

本地源码版本记录：`726c6b8ecaf688541ecab4dac2c4829a86afec84`。UE 是可读源码的授权引擎，不将其列为 MIT/Apache 开源依赖。

只读源码：

- `D:/ue_code/UE_5.9-preview-source/Engine/Source/Runtime/Engine/Public/Rendering/NaniteStreamingManager.h`
- `D:/ue_code/UE_5.9-preview-source/Engine/Source/Runtime/Engine/Private/Rendering/NaniteStreamingManager.cpp`

头文件约 258–288 行区分 registered virtual page、resident virtual page 和物理页；cpp 约 2519 行在安装时建立 virtual → resident 映射。卸载/安装保留 fixup 和依赖状态，流式页通过 LRU 选择。

`ResizePoolAllocationIfNeeded()`（cpp 2625 行起）显式区分 ReservedResource 路径与普通路径：前者支持物理提交/解除提交，后者创建新 buffer 并复制，源码明确说明同时保留新旧分配的临时内存峰值。因此不能把 UE 的原生大地址资源管理直接当作 WebGPU 多 BANK 实现。

可复用的是驻留语义和依赖思路；其大地址 buffer、reserved resource、RHI 调用不是我们可直接使用的浏览器能力。

## 4. 对当前实现的取舍

| 层次 | 参考 | MapZeta 保留或新增的责任 |
| --- | --- | --- |
| 多物理 buffer 与资源区间映射 | Bevy SlabAllocator / MeshAllocator | 有限 BANK、实际 buffer 身份、按 BANK 准备绘制 |
| 单 BANK 内空闲区间 | OffsetAllocator | 评估算法收益，保留布局、元数据和总预算限制 |
| 通用句柄及 backing 统计 | CubeCL | 区分逻辑容量、实际驻留、上传暂存和其它渲染内存 |
| 流式几何安装/淘汰、引用与 LOD | 现有 virtualGeometry，参考 UE | active/pending/transcode 锁、真实提交、失败与取消恢复 |
| 跨 BANK reference 解码 | 现有单 BANK kernel 的后续扩展 | 按实际来源 BANK 绑定及批量 dispatch，处理读写 alias |

首轮仍沿用当前三条流合计 32MiB 级的 BANK。采用多 BANK 不要求先更换区间算法，更不能同时改动分配、压缩驻留、GPU-driven 和调度后再笼统归因性能。

当前仅完成源码对照和设计记录；没有新增 GPU 样本，没有证明分配器选择能减少长停顿或达到九段 240FPS。下一实施边界仍为有界多 BANK 安装、跨 BANK 引用和多 buffer 绘制，不改正式 Worker，不重启已结束的测试预算。
