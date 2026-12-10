# 公共 GPU Buffer 管理方案

2026-11-16最新实现：[逻辑存储入口](naniteLogicalStorage.md)让普通调用方省略物理BANK参数，Nanite自动推导安装/引用/绘制分组。完整03段已保存超过128 MiB驻留的真实安装证据，但原生轮次因夹具错误终止，性能与整段销毁仍未验收。下文为前序方案及其当时状态。

日期：2026-11-15。状态：完整源码 Pro 审核后，RangeAllocator、Manager、Storage Pool 三批实现已通过各批 CPU/静态主审；真实 GPU 和 Nanite 接入尚未完成。

本方案承接用户在 `webgpu-claude-code (2)` 聊天中的多 BANK 讨论，以及本聊天中云、TAA/TSR 对公共 GPU 存储的需求。原稿已随完整 MapZeta 源码送审；本轮根据审核、当前源码和用户确认的使用目标制定 [编码计划](gpuBufferImplementationPlan.md)。本文保留详细设计与原始审查问题；具体接口、实现顺序与范围以编码计划为准，不将历史草案当成已实现接口。

## 0. 审核后的实施决定

- 不新增 EncodingLease/PersistentLease 系统。复用已有 owner、pin、双 cut 和提交结算；新 Pool 的引用保护只按真实 owner 需要设置。
- 三层为 Manager、Pool、纯数值 RangeAllocator；BANK 首版是 Pool 内部记录，不预建独立类。
- Nanite 现有位置/法线共用 vertexBase，索引独立 indexBase。先保留成对地址预留；不能直接替换成三个独立子分配池。
- Manager 提供专用 backing 管理与 Pool 两条使用路径。Nanite 第一轮只接父资源预算和生命周期；公共 Pool 不接管它的 LRU 或 cut。
- 首版区间算法保持有界已占用区间扫描，不新增 free-list、coalesce 或 OffsetAllocator；释放区间后由扫描自然识别更大空隙。
- FrameGraph 需要声明共享存储时，以真实父 buffer/BANK 身份表达依赖；不实现 byte-range hazard，不把两个 allocation 伪装成无关联的原生资源。
- 预算分为 backingBytes、pendingCreateReservedBytes、budgetChargedBytes。pinned 是活分配属性，不在元数据总数里重复相加。

## 1. 设计目标与首版范围

公共 Buffer 管理负责：在同一个 Scene Worker、同一个 Backend/device 内，统一管理 GPUBuffer 的容量、子区间分配、稳定引用、回收与统计，使功能模块可以复用存储，而不用各自重复实现物理分配器。

这里的“公共”是引擎内部跨功能复用，不是把 GPUBuffer 暴露给主线程、Resource Worker 或跨 Viewer 共享设备。

**用户确认的核心目标：调用者不硬编码“128 MiB”。公共模块根据实际 device.limits 管理 backing、BANK 与 binding window；许多独立块可在总预算内分布到多个 BANK，其总量不受单次 storage 绑定上限限制。**

这个目标不表示无限 buffer 或自动 GPU 分页。单个连续请求和单次 shader 访问必须满足实际创建/绑定/布局约束。不能自动满足时返回明确的失败原因及相关上限，不悄悄拆分数据、改变画质、增加提交或提高设备授权。算法/绘制层仍负责按返回 BANK 身份组织真实绑定和批次；不得访问未绑定 BANK。

详细验收包含不同模拟 device limits、总数据量大于单次 binding 上限、单个请求超限、BANK 碎片、总预算及每阶段绑定数量，见编码计划第 1、7 节。

主要解决的问题：

| 问题 | 处理方式 | 不能由此推导的结论 |
| --- | --- | --- |
| 大量小 buffer 各自创建、销毁 | 兼容数据进入有限 BANK，按区间分配 | 不能保证所有 Dawn 注销长尾消失 |
| 总数据量超过单次 storage 绑定大小 | 多 BANK 和显式实际绑定 | 不能获得无限、自动分页的 GPU 地址空间 |
| 释放数据后空间无法再次利用 | 归还区间，后续扫描识别空隙 | 归还区间不等于物理显存立即减少 |
| 旧句柄指向已被复用的数据 | 分配身份、代际及消费者失效规则 | 不能仅凭 GPUBuffer 身份判定数据仍有效 |
| 缓存扩容导致峰值失控 | 约束实际 backing、待退休和暂存预算 | 浏览器不提供精确的整卡剩余显存保证 |
| 各功能释放规则不一致 | 对接现有编码/提交/取消生命周期 | 不新增每帧 GPU-idle 等待 |
| 不清楚容量不足的原因 | 分开统计预算、碎片、元数据耗尽和待回收 | 不把所有失败都称为 OOM |

首版实现边界：有限多 BANK、BANK 内子分配、稳定分配句柄、实际绑定解析、有界元数据、预算账本和现有提交事务接入。首个生产消费者是既有 Nanite 单 BANK 路径，第二个适用性用例是固定容量 compute 工作区。

不作为首版实施前提：自动搬迁/压缩、GPU 全局地址表、跨功能统一 LRU、完整 TSR、GI、水体实现、替换所有现有 buffer、改造已验收 uniform 分页、自动发现整卡可用显存。

## 2. 已知事实与尚待验证的判断

### 2.1 当前 MapZeta

- `src/render/gpu/WebGPUBackend.ts` 已拥有 GPUBuffer 原生创建/释放入口，并接入资源注册表；活跃编码期间的父资源销毁延迟到现有提交/丢弃边界。
- `src/render/gpu/GpuResourceRegistry.ts` 已管理真实 GPUBuffer/纹理视图/采样器身份、device generation 和逻辑退休。公共分配器不得再建立另一套原生资源注册系统。
- `src/render/pipeline/FrameTransaction.ts` 已区分提交结果与提交后观察者错误；新管理必须继承这一语义。
- `NativeGeometryPool.ts` 与 `NativeResidencyState.ts` 当前把几何容量、成对地址分配、所有者、pin 和淘汰联系在一起。提取公共层时，业务 pin、LRU 和父级覆盖不能一起下沉。
- 当前 NativeResidencyState 上限为 64 个分配槽，first-fit 只在安装时运行。没有证据证明此算法已经是当前性能瓶颈。
- 已验收的是特定样本的单 BANK 驻留/淘汰/恢复。多 BANK、跨 BANK reference 解码、完整场景性能仍未验收。

### 2.2 已记录的设备限制

来源：`naniteVirtualBuffers.md` 指向的 2026-11-15 NVIDIA Worker 查询，属于历史测量，不是本次重新测得。

| 项目 | 当时 device 已授权 | 含义 |
| --- | ---: | --- |
| maxBufferSize | 256 MiB | 单个 GPUBuffer 创建尺寸上限 |
| maxStorageBufferBindingSize | 128 MiB | 单个 storage 绑定窗口尺寸上限 |
| maxStorageBuffersPerShaderStage | 8 | 每个 shader stage 的 storage 绑定资源数限制 |
| maxBindGroups | 4 | 管线绑定组数量限制 |
| minStorageBufferOffsetAlignment | 256 B | storage 绑定起始 offset 的对齐要求 |

后续初始化只使用实际 `device.limits`；adapter 报告的更高上限并不表示 device 已获授权。128 MiB 不是所有 buffer 总量上限，256 B 也不是每个顶点或每个数组元素必须占用的字节数。

### 2.3 设计假设

优先采用固定容量 BANK，按需增加 BANK，避免自动扩大现有 BANK 所导致的全量复制和绑定失效。预计可以减少资源 churn，但性能收益必须由对照证明。

首版不透明迁移活分配：从分配成功到退休，allocation 的 buffer、offset 和容量不变。未来若增加迁移，应独立定义 copy、发布、新旧映射交接和峰值预算，不复用本草案中的“地址固定”承诺。

## 3. 分层与所有权

```text
main：用户配置、生命周期、按需统计展示
                        │ 配置协议；不传 GPU 对象
Scene Worker            ▼
Nanite 驻留 / TSR 工作区 / 剔除 / 后续 GI
                        │ 申请、准备绑定、归还
                        ▼
GpuBufferManager → GpuBufferPool → GpuBufferBank → BufferRangeAllocator
                        │ 原生创建、释放、提交事务接入
                        ▼
现有 WebGPUBackend + GpuResourceRegistry + FrameTransaction
                        │
                        ▼
                 同一 GPUDevice / GPUQueue
```

Resource Worker 继续提供 CPU 数据和资源请求结果，不拥有 BANK。公共管理器不启动 rAF、定时器、额外 Worker 或独立 queue.submit。

| 层次 | 负责 | 不负责 |
| --- | --- | --- |
| Manager | 同 Backend 的池登记、总预算、汇总统计、设备失效接入 | 可见性、LOD、图层优先级、网络缓存 |
| Pool | 一类兼容分配、有限 BANK 选择、容量事件 | 决定哪个模型或哪块云数据可以丢弃 |
| Bank | 一个实际 GPUBuffer、容量、区间账本 | 位置/法线/索引的几何语义 |
| RangeAllocator | 数值 offset/长度分配与归还，首版扫描已占用区间 | GPU 创建、绑定、提交、等待 |
| 功能模块 | 数据布局、业务存活、依赖、任务分批和失效后重建 | 绕过公共预算创建同类隐藏存储 |
| 现有 Backend | 原生对象身份、编码和提交所有权、物理退休 | 自动为功能选择淘汰对象 |

Manager 可以先由 Backend 持有一个实例。是否必须独立成类由实际预算协调代码决定；不能为了四层图而生成四个空转发类。

## 4. BANK、Pool、句柄与绑定窗口

### 4.1 BANK 的定义

公共层一个 BANK 对应一个实际 GPUBuffer。Nanite 的位置/法线/索引三条流是业务层的几何分配组，不是公共 BANK 固定包含三个 buffer。

历史代码中的 `NativeGeometryBank` 命名有既有语义；接入时显式区分几何所有者与公共物理 BANK，不能仅改名字后假定职责已经分离。

一份 allocation 首版不得跨 BANK。整个模型、资源或任务可以持有多个 allocation。超过单 BANK 能力的请求返回 `request-too-large`，由算法决定如何分段；管理器不把一个连续数组悄悄拆成 shader 无法访问的多个 buffer。

### 4.2 三种身份

| 身份 | 例子 | 何时变化 |
| --- | --- | --- |
| 业务资源身份 | resourceId + blockId | 数据资源或版本变化 |
| 分配身份 | pool/slot + allocationGeneration | 释放后槽位重新分配 |
| 原生资源身份 | Registry 中的 buffer id + deviceGeneration | BANK 重建或 device 重建 |

不把这三种身份压成一个 u32 全局地址。CPU offset/byteLength 使用能够表达合法字节尺寸的整数；转成 WGSL u32 的局部偏移时，在准备边界确认其单位与可表示范围。

代际用于识别真实异步返回、旧 packet 或槽位复用，不要求稳定帧逐 draw 重新做全量合法性检查。代际不能无声回绕后重新接受旧句柄；具体编码宽度与耗尽策略在实现时固定并测试。

### 4.3 数据分配与绑定是两件事

allocation 表示哪些字节归调用者；binding window 表示 shader 本次能看到 buffer 的哪段字节。

- 子范围绑定：offset 按 device 要求对齐，size 满足 storage 绑定和 shader 布局要求；准备一次后保留描述。
- 整 BANK 绑定：offset 可为 0，shader 使用经过准备的局部元素索引。内部元素遵循 WGSL 数据布局，不必全部按 256 B 排列。
- 整 BANK 绑定并不会隔离相邻 allocation。shader 的逻辑长度和所有者契约必须保证只访问自己的数据。
- binding 的字节数不能错误包含邻居分配；padding 必须属于本 allocation 或明确的 BANK 访问协议。
- `vec3<f32>` 等 WGSL 结构对齐不能用 CPU 数组长度猜测。布局负责方提供 stride/alignment，公共层只执行已声明的布局契约。
- 多个 binding 对同一 buffer 的读写使用必须满足 WebGPU 的 usage scope 和别名约束，不能认为“分配器划成两段”就自动合法。

首版建议池创建时固定绑定策略。整 BANK storage 池限制 BANK 大小不超过对应 binding 上限；纯 vertex/index 或专用工作 buffer 则按实际用途选择上限，不把 128 MiB 不必要地套给所有 GPUBuffer。

## 5. 池类别与共用程度

| 类别 | 分配策略 | 生命周期 | 首版处理 |
| --- | --- | --- | --- |
| 长期子分配池 | 固定 BANK + 可变长区间 | 业务持有直到显式退休 | 首个实现目标 |
| 固定工作区 | 专用 BANK 或兼容池中的长寿命分配 | 分辨率/算法容量变更才替换 | 第二个适用性用例 |
| 上传暂存 | 有界 staging，或既有 writeBuffer | 上传/拷贝和映射状态决定 | 保留既有路径，不强制重写 |
| 读回暂存 | 独立 MAP_READ/COPY_DST 资源 | copy、mapAsync、读取、unmap | 公共预算计入；具体池按真实需求接入 |

池的兼容性由 usage、数据布局、对齐、绑定策略、读写角色和生命周期决定。不为所有用途设置一个巨大的 usage 并集。浏览器映射 buffer 的 usage 组合有专门限制，不能把映射资源任意当 storage 使用。

需要 ping-pong 的历史由算法明确请求两份分配；不默认给每个工作区制造三缓冲。工作区需要清零时显式编码 clear/compute，这不是分配器每帧自动执行的隐藏操作。

历史颜色、云透射率、深度等纹理继续由纹理目标管理；本方案不把纹理改成 buffer。统一内存汇总可以跨资源类型，但不伪称 buffer 账本覆盖整个场景显存。

## 6. 配置契约

以下为拟定字段，不是当前可调用产品 API；最终命名和最小字段集经复查后固定。

### 6.1 Manager 配置

| 字段 | 单位/含义 | 约束 |
| --- | --- | --- |
| budgetBytes | 本管理器管理的实际原生 buffer 总容量上限 | 不代表整卡或全场景显存上限 |
| maxPools | 池数量上限 | 初始化准入；限制元数据和池膨胀 |
| poolProfiles | 已知用途的池配置 | 创建/修改时校验，帧循环不归一化 |

不同 Viewer 各持有不同 device 时，本管理器只能约束自己的预算，不能承诺全应用显存上限。跨 Viewer 协调属于宿主策略，首版不新增全局设备服务。

### 6.2 Pool 配置

| 字段 | 语义 |
| --- | --- |
| label | 固定调试名；不作为逐帧字符串查找 key |
| usage | 原生 buffer 用途，由功能所需操作决定 |
| bankBytes | 单个普通 BANK 的容量，不是逻辑无限容量 |
| budgetBytes | 该池实际 BANK 总容量上限，同时受 Manager 预算限制 |
| maxAllocations | 同时存在的活跃/待退休 allocation 元数据容量 |
| allocationAlignment | 数据分配基本对齐，结合数据布局确定 |
| bindingMode | `whole-bank` 或 `range`，明确 shader 访问方式 |
| bindingAlignment | 根据实际 device 和绑定用途在创建时派生，不由主线程任填 |

不同时暴露 bankBytes、maxBanks、budgetBytes 三套互相矛盾的容量来源；初版由前两种字节预算派生允许的 BANK 数量。对不能整除的剩余预算，首版不创建隐式不同尺寸尾 BANK：返回预算不足并在诊断中列出剩余量。

32 MiB 和 256 MiB 仅可作为设计示例，不能直接写成所有功能默认值。现有几何的 32 MiB 是三条流总和，不得迁移成三条流各 32 MiB。

降低预算不允许悄悄丢弃活分配。首版初始化后预算固定；动态预算修改后续另定超额报告、停止增长和业务回收契约。

## 7. 接口草案与使用方式

接口为语义草案，非已实现 TypeScript 声明。创建配置在入口校验一次；分配/准备时只检查该次新增请求及实际状态，不在 draw 热路径重复检查。

| 操作 | 输入 | 返回/效果 | 执行时机 |
| --- | --- | --- | --- |
| createPool | 已准入 profile | 池引用 | 功能初始化 |
| tryAllocate | byteLength | allocation 句柄，或有类型的容量失败 | 资源安装/工作区变更 |
| prepareBinding | 活 allocation、所需合法窗口 | 可保留的真实绑定描述 | allocation 或布局变化 |
| retire | allocation | 逻辑退休，等待既定所有权交接后归还区间 | 业务释放 |
| trimEmptyBanks | 明确空闲池边界 | 通过 Backend 退休完整空 BANK | 显式清理/功能关闭，非每帧扫描 |
| readStatsInto | 调用者复用的统计容器 | 写入当前计数 | 按需诊断 |
| destroyPool | 已无活业务借用的池 | 释放账本和真实资源 | 功能关闭 |

`tryAllocate` 的容量失败属于正常业务结果；非法参数、外来句柄、设备失效及原生错误不得一律吞掉返回“没空间”。

建议的容量失败分类：`request-too-large`、`budget-exhausted`、`fragmented`、`metadata-exhausted`。`pendingRetirementBytes` 作为原因补充；有待退休空间不代表其释放后一定能形成足够连续空间，不承诺自动成功。

首版句柄可在真实分配时创建一个稳定记录；内部大量槽位元数据使用数值数组。目标是稳定帧不新增对象，而不是为了避免低频分配引入复杂的位编码协议。`prepareBinding` 产物由消费者保留，禁止每帧返回一份新描述对象。

### 7.1 Nanite 调用流程（审核后收敛）

1. 初始化通过 Manager 管理位置、法线、索引三个专用 backing，保留三条流合计预算，不创建三个互不关联的通用子分配池。
2. 块到达时，继续由 NativeResidencyState 成对预留 vertex/index 两个地址空间；位置/法线共用 vertexBase。
3. 两个地址空间都预留成功才公布安装任务；任一失败不改变已发布账本。父 backing 的部分创建失败沿用清理并正确结算 Manager 预算。
4. Nanite 准备局部索引、跨 BANK 引用批次和绑定；公共层不解释 reference 顶点或 LOD。
5. GPU 安装命令进入现有提交事务；只有满足真实安装与提交契约的数据才能发布给 active cut。
6. 稳定帧复用 cut、packet、binding。不是每帧通过 resourceId 再查一遍分配表。
7. 容量不足时 Nanite 选择未锁的 victim；公共层不提供 `evictOldestModel`。
8. 若没有可淘汰数据，保留父级覆盖，等待容量变化事件，不循环重试、不无限创建 BANK。

三条流的预留成功与 GPU 安装成功是两个不同事务。CPU 预留回滚不能宣称已撤销提交到 GPUQueue 的写入。

### 7.2 TSR/compute 工作区调用流程

1. 初始化或实际尺寸变更时，计算工作区字节数、stride 和访问方式。
2. 申请长寿命工作区；若算法要求两份，明确分别申请。
3. 创建或复用 bind group，将固定引用保存到 pass owner。
4. 每帧按算法编码清零、读写和 dispatch，不申请空间、不创建新 buffer。
5. 尺寸变化时准备新工作区，计入新旧并存预算；只有可安全切换时发布。
6. 预算不足时保留仍合法的旧配置或向调用者返回失败；不能偷偷降低分辨率/画质。

超过单 BANK 的工作区必须由算法明确决定分块、邻域边界和原子归并；公共层不能把 TSR 全屏索引改成跨 BANK 全局指针。

### 7.3 主线程如何使用

主线程只提交初始化预算等可序列化配置，通过现有协议进入 Scene。Scene 创建管理器；用户不在主线程获取 GPUBuffer。统计未来可由已有诊断通道按需传回，不增加逐帧 RPC。首轮内部接入不必立即新增公开 Viewer 配置字段。

## 8. 生命周期：必须区分的四个时间点

1. **业务不再需要**：Nanite 已撤销 cut/依赖等业务借用，或工作区 owner 已切换。
2. **未提交编码引用已经解决**：命令已进入现有提交结算，或引用它的 encoder/command buffer 被可靠丢弃。
3. **队列顺序已确定**：旧使用在前，新覆盖在后，且旧 packet/bundle 不会在新覆盖后再次被调度。
4. **GPU 实际完成/CPU 可映射**：按读回或映射操作的原生完成语义确认。

这四点不能合并成一个 `released` 布尔值。尤其不能把 `queue.submit()` 返回当成“GPU 已执行完且验证零错误”。现有 serial 表示应用侧提交调用完成的边界；异步验证错误和 device loss 仍须通过现有错误路径处理。

### 8.1 有界状态

```text
free → reserved → owned → retiring → free（下一次分配产生新代际）
          └─ 未发布、未被命令使用的预留失败 → free
device loss → 旧设备全部句柄失效；按实际清理路径收尾
```

是否已经提交不是 allocation 的永久分类：同一 allocation 可以跨多帧使用。编码借用、业务持有和 retirement 是独立的状态信息；只对有真实 pending/retire 活动的记录维护交接，不全表逐帧扫描。

### 8.2 必须覆盖的执行顺序

| 情况 | 是否可复用 | 处理要求 |
| --- | --- | --- |
| 仅预留，未上传/编码/发布 | 可以 | 回滚预留即可 |
| 旧命令仍未 submit，随后 writeBuffer 覆盖同区间 | 不可以 | queue 写入可能先于稍后的旧 draw 执行；阻止过早归还 |
| 旧使用已按序 submit，新覆盖在同一队列随后发生 | 可以按队列顺序实现 | 还须保证不存在未来会提交的旧命令或业务借用 |
| 旧 render bundle 仍可能被调度 | 不可以仅凭上次 submit 回收 | 先撤销旧 draw 发布/借用；缓存对象存在与仍会执行需要区分 |
| 提交前失败 | 在确认丢弃未提交引用后处理 | 未证明 discard 成功时不释放借用 |
| 提交已返回，之后统计回调抛错 | 不得当作未提交回滚 | 延续既有 FrameTransaction 的 accepted 分支 |
| writeBuffer 已排入队列，但后续场景提交失败 | 不能撤销已排队写入 | 逻辑安装不发布；重试必须按真实队列顺序重新覆盖/完成安装 |
| GPU readback 正在 mapAsync 或已映射 | 不能分配给新 GPU 工作 | 等映射结束并 unmap；池有上限，满时返回背压 |
| device lost | 不能继续用旧 device 的句柄 | 失效通知发生在设备代际转换边界 |

不新增每帧 `queue.onSubmittedWorkDone()`，不使用“延迟两帧/三帧就安全”的猜测。GPU-only 同队列重用优先依靠正确排序；真正需要 CPU 访问或跨所有权交接的资源使用相应的原生完成语义。

本节是 Pro 必审点：只有找到与现有事务兼容的具体接入位置，才能实施。不能先写通用 fence 队列再把所有资源挂进去。

## 9. 预算、碎片与可观测性

### 9.1 预算计费

Manager 的预算以实际创建且尚未退休完成的 GPUBuffer descriptor.size 为主要计费项。空闲 BANK 也占预算；子分配归还不扣 backing 容量。

为创建 BANK 先预留预算，原生创建失败后撤回预留。不能先创建后才发现预算超限。原生异步错误仍按 Backend 错误路径处理，不把 descriptor 准入等同设备一定能分配成功。

新旧并存、待退休父资源、上传/读回暂存如果由管理器创建，必须计入总预算。尚未迁入的 uniforms、纹理等要另列，不能漏掉后声称“全场景只占这些内存”。这些是应用分配字节，不是整卡真实驻留显存读数。

### 9.2 必需统计

| 指标 | 含义 |
| --- | --- |
| backingBytes / peakBackingBytes | 实际父 buffer 申请量及峰值 |
| liveRequestedBytes | 当前业务有效数据请求量 |
| liveAllocatedBytes | 包括对齐 padding 的活分配区间量 |
| pendingRetirementBytes | 尚不能归还的区间量 |
| reusableBytes | 已可再次分配的区间量 |
| largestFreeRange | 单 BANK 内最大连续可用区间，不能把多个 BANK 相加 |
| bankCount / liveAllocationCount | 原生对象与逻辑分配数量 |
| allocationFailuresByReason | 容量、碎片、过大、元数据失败分别记录 |
| bufferCreates / bufferRetires | 本次窗口新增和退休数量 |

池内对账应满足区间互不重叠，并区分活分配、待退休、可用区间和明确的保留对齐空间。Manager backing 包括正在退休的整 BANK，因此不机械要求所有池的“活 allocation 总和”等于 backing。

计数随实际分配/释放增量更新；重型碎片分布按需计算。统计回填复用容器，不每帧构造完整树、JSON 或跨 Worker 发送明细。

## 10. 绑定与缓存失效

现有 Registry 的原生 buffer 身份继续用于 bind group 缓存。公共 allocation 的复用不意味着原生 buffer 发生变化，因此增加区间分配不能通过反复注销整个父 buffer 来通知缓存。

- buffer/layout/offset/size 不变时，原生 bind group 可以复用。
- 即使 bind group 可以复用，旧业务 packet 也不能指向已被重新分配的数据；这一失效由分配代际和 owner 发布规则处理。
- 整 BANK 绑定时，allocation 变化可能只要求更新局部 offset/indirect 数据，不必重建 bind group。
- 整 BANK 被退休或 device 被替换时，继续走现有 Registry 的原生失效路径。
- 首版无活分配迁移，减少“绑定内容悄悄变了”的情况。

软件多 BANK 不减少 shader 的 storage 绑定计数。几何可按来源/目标 BANK 分批；透明绘制不能为减少 BANK 切换破坏顺序。分配器不接管 pass 编排，不为自己增加空 GPU pass。

## 11. 参考实现的具体取舍

固定版本、源码路径和许可详见 [naniteBufferReferences.md](naniteBufferReferences.md)。本轮再次读取了 Bevy allocator 结构、OffsetAllocator 头文件、CubeCL WGPU storage 与 sliced_pool，并核对本地 UE/JPEG 相关实现。

| 参考 | 采用方向 | 不采用/待验证 |
| --- | --- | --- |
| Bevy SlabAllocator / MeshAllocator | 多 backing、按布局组织、key 与区间分离、批量变更、只通知受影响消费者 | 不照搬默认 512 MiB BANK、256 MiB 大分配阈值、自动增长全量复制、独立 submit |
| OffsetAllocator | 数值区间算法、预分配节点、空闲合并、碎片统计 | 不是 GPU 管理器；对齐与元数据容量需单独设计；未证明优于现有小规模 first-fit |
| CubeCL SlicedPool / WgpuStorage | 固定 backing + slices、逻辑 handle 解析成实际 buffer/offset/size、分层账本 | 不引入整套计算运行时；原生 address/host mapping 不属于浏览器可移植能力 |
| UE Nanite | 驻留映射、依赖和安装修正，供业务层借鉴 | ReservedResource 的物理提交/解除提交不能移植成浏览器 API |
| JPEG WebGPU | key→slot、所有者和需求管理 | 它是纹理缓存消费者；14 storage 绑定不能默认用于当前 8 绑定设备 |

推荐主路线：参考 Bevy 的组织方式，首个接入保留已有区间算法的可验证语义；需要更大规模时再单独评估 OffsetAllocator。不要同时改分配算法、驻留压缩、GPU-driven 和调度，然后把收益统称为“公共 buffer 优化”。

## 12. 目录与文件职责

计划目录：`src/render/gpu/buffers/`。本次不创建这些产品文件。

| 文件 | 责任 |
| --- | --- |
| GpuBufferManager.ts | Backend 内唯一管理入口、总预算、池生命周期、统计汇总 |
| GpuBufferPool.ts | profile、BANK 集合、分配与容量结果；不包含 LRU |
| BANK 内部记录（不新增独立文件） | Pool 内保留父资源引用、容量和范围账本 |
| BufferRangeAllocator.ts | 纯数值已占用区间扫描、分配和归还，和 GPU 无关 |

类型就近定义，有真实跨文件复用再提取 types。GPU 专属概念留在 render，不能为了“公共”移动到 shared 造成 main/Resource 反向依赖。

沿用：`WebGPUBackend.ts`、`GpuResourceRegistry.ts`、`FrameTransaction.ts`、已有绑定缓存。Nanite 接入文件包括 `NativeGeometryPool.ts`、`NativeResidencyState.ts` 及实际安装/绘制 owner，按切片修改，不能一次替换所有调用者。

## 13. 参数校验与防御边界

配置、外部资源尺寸和新分配请求在相应入口验证。派生的 device 限制、usage 和布局结果保留为已验证配置，不逐帧校验。

以下是必要状态契约，不是泛化的重复参数检查：

| 状态判断 | 实际失败路径 | 放置位置/成本 |
| --- | --- | --- |
| 外来/过期 allocation | 异步安装返回时 slot 已复用 | 安装交接、prepare、retire 边界；常数身份/代际比较 |
| pending 编码借用 | 旧 draw 尚未提交就覆盖区间 | 业务变更/事务结算；只处理相关借用 |
| 映射状态 | 已映射 readback 被重新用于 GPU | map/unmap/归还边界；不帧轮询 |
| device generation | 设备丢失后旧结果返回 | 设备转换和异步交接边界 |

实施时新增入口之外的状态保护，仍须按项目约定说明必要性、热路径成本与是否能通过所有权消除。本草案不视为对未知防御分支的批量授权。

## 14. 分阶段实施与停止条件

下表为原稿的阶段概览；审核后的实际批次、backing 接入与 Nanite 兼容顺序以 [编码计划](gpuBufferImplementationPlan.md) 为准。不得跳过 CPU/单 BANK 原断言直接开启多 BANK 产品改造。

| 阶段 | 交付 | 通过后才能继续 |
| --- | --- | --- |
| 0：架构复查 | 本方案、现有生命周期源码、参考实现，Pro 对争议点给明确决定 | 生命周期和接口没有未解释的反例 |
| 1：CPU 分配核心 | BANK/区间/代际/预算模型，纯 CPU 针对性测试 | 精确区间对账，失败原子性和有界元数据 |
| 2：真实 GPU 最小接入 | 同 Backend 的两个小 BANK、真实写入/compute/读回、提交失败恢复 | 数据准确、无验证错误、无额外提交者/逐帧等待 |
| 3：Nanite 适配 | 先保留单 BANK 正确性，再强制跨 BANK | 与已验收基线输出一致，依赖/父覆盖/淘汰恢复正确 |
| 4：工作区消费者 | 固定 compute scratch 使用同一公共入口 | 稳定帧复用，尺寸变化和预算失败正确 |
| 5：有限性能对照 | 冻结输入/设备/分辨率后对照基线与候选 | 不牺牲效果；性能与资源证据完整 |

每个功能切片验收后再迁下一个。不先迁所有调用者再找回归。不得重启此前已结束的测试预算；原生验证开始前另行冻结次数、时长和输出上限，初期不做多轮十分钟测试。

遇到错误数据、旧引用被复用、越预算、无限增长、无法解释的 GPU 验证错误时，停止后续性能测试，保留失败。单次没有复现卡顿不能判定修复。

## 15. 验收矩阵

### CPU

- 大小为边界值、对齐余数、布局 stride、最大合法窗口与超过上限请求。
- 多 BANK 分配、元数据满、总预算满、剩余预算不足一个 BANK。
- 释放后能识别连续空隙；已有 BANK 放不下时先尝试其它 BANK 或预算允许的新 BANK，全部合法路径失败才报告最终原因。
- 三流预留中第二/第三次失败，账本恢复且不改变已发布分配。
- 旧句柄释放/异步回调遇到复用槽，不影响新 owner。
- 活分配、待退休、可用空间互不重叠；元数据与 backing 数量有界。
- 配置仅入口验证；稳定 use 路径不触发重分配或完整统计构造。

### 真实 WebGPU

- 使用真正的 Scene Worker、同一 Backend、真实 queue.submit 和原生验证；mock 只用于可控故障边界，不代替真实 GPU 输出。
- 强制至少两个小 BANK；通过不同哨兵数据证明读取了正确 BANK 与局部 offset。
- 区间分配、回收、同槽不同代际重载后 GPU 输出准确。
- 保留未提交旧 draw，再尝试回收，证明不会先覆盖旧内容。
- 已提交后同队列覆盖，验证顺序正确且不引入完成等待。
- 提交前失败、提交后观察者失败、已 writeBuffer 后场景提交失败分别验收。
- 多次准备/销毁和部分创建失败无泄漏；映射暂存只在 map/unmap 契约允许时归还。
- 按用途验证绑定窗口及合法读写方式；禁止把验证报错吞成成功。
- Nanite 原位置/法线/索引及像素门禁保持，不放宽既有精度断言。

### 资源与性能

- 稳定测量窗口：每帧新增 GPUBuffer、因管理器引入的 bind group、额外 queue.submit、completion 等待均为 0。
- 固定工作集完成 warmup 后，BANK/元数据数量不持续增长；销毁后相关账本归零。
- 峰值 backing 不超过配置预算；超限请求明确拒绝，不靠进程 OOM 结束。
- 测试主显示器实际物理分辨率，核对 drawingBuffer 和 Worker 实际适配器；当前聚焦 NVIDIA。
- 保存加载时间、FPS、p95/p99、最大帧间隔、≥25/50 ms 次数、CPU wall、GPU 时间/负载、应用分配字节和整卡显存读数；区分每帧对象数与每秒对象数。
- 本方案不预设“池化应快多少”。有限配对试验开始前冻结可接受回归范围和噪声处理方式；无收益但简化正确性可以单独评估，不能包装成性能优化。

## 16. Pro 必须回答的问题

这是送审时的原问题清单。完整源码审核已经返回，实施决定见第 0 节及编码计划；不因此声称产品测试或 GPU 验收通过。

1. 现有 FrameTransaction、Backend retirement 与 allocation 子区间复用，是否存在遗漏的未提交引用、writeBuffer 排序或 bundle 重用反例？请给具体事件顺序和最小修正。
2. Manager/Pool/Bank/RangeAllocator 是否有可以合并的层？首版哪些字段或状态可以删掉，哪些缺失会导致真实错误？
3. 固定 BANK、禁止活迁移是否是当前最小正确路线？若反对，请说明实际无法完成的消费者需求。
4. whole-bank 与 range 两种绑定方式能否覆盖 Nanite 和固定工作区？对 alignment、padding、动态偏移及读写 alias 应如何建立最小契约？
5. Nanite 三条流的预留、安装、发布、淘汰如何分层，才能既保持失败原子性又不把 LOD 规则放入公共层？
6. 哪些资源可凭队列顺序复用，哪些必须等待原生完成/映射？不要统一回答“全等 fence”或“submit 后全可复用”。
7. 应先保留 first-fit 还是直接采用 OffsetAllocator？需要什么规模和证据才能支持选择？
8. 以上方案是否对首个消费者过度抽象？请给一个更小但可支持第二种工作区用途的备选。
9. 给出最小真实 WebGPU 实验、精确输入/预期结果、停止条件；不能只建议“做压力测试”。

首选路线：固定 BANK、有界子分配、无透明迁移、业务驱动退休、复用现有提交生命周期。

回退路线：先只抽取数值区间分配和预算记账，保持 Nanite 原有 GPU 所有权；固定工作区仍走现有 Backend，待公共交接语义证明后再合并。回退不删除已验收功能、不引入新 submit，也不以无限持有资源换正确性。

上述材料已放入完整源码审核包，并获得源码级反馈。下一步是按编码计划实施和验证；完整 ZIP、快照身份与提问稿保留在项目 `.ai/.doc/gpt55-pro-consult/2026-11-15-mapzeta-buffer-full-source/`，不会由当前文档修改覆盖。

## 17. 当前交付与未完成项

本次完成：公共 Buffer 管理详细设计、完整源码送审、本地关键源码核对、128 MiB 限制抽象目标、分批编码计划，以及三批核心实现：区间分配器、专用backing Manager/预算/退休记账、Storage Pool/BANK子分配与绑定窗口准备。实际接口与验证范围见编码计划各批记录。

2026-11-15 补充：两个小 BANK 的真实 WebGPU 门禁 9/9 通过，覆盖真实 shader 哨兵、static/dynamic 绑定、pin/代际复用、退休/提交故障和 device.destroy/lost 后 Backend 重建。2560×1440、实际 NVIDIA Worker，稳定八个新帧新增 Buffer/BindGroup/Pipeline/完成等待均为 0；整个会话两次既有初始化暖机等待另计。主审与原生证据见[编码计划第 4 批](gpuBufferImplementationPlan.md)。本轮测试未改产品实现。

随后Nanite单BANK接入也通过独立CPU和真实NV几何/像素/生命周期门禁；云计算工作区接入见第19节。未完成：Nanite多BANK、普通Viewer的Native组合场景、完整Viewer恢复、性能对照、正式Worker替换。Manager/Pool均需显式初始化，不自动接管全部现有资源；限定组件通过不代表大容量、全部消费者或性能验收。

相关文档：[多 BANK 几何方案](naniteVirtualBuffers.md)、[参考实现](naniteBufferReferences.md)、[现有驻留验收](naniteResidencyControl.md)、[执行架构](architecture.md)。

## 18. 云与时序消费者的实际需求核对（2026-11-15）

本节保留本次实施前的适配结论；后续已完成的接入与验收见第19节。Nanite 的单 BANK 接入由另一聊天负责，本次没有修改其文件。

| 当前消费者 | 实际存储与调用 | 公共 Buffer 能否满足 |
| --- | --- | --- |
| CloudScenePass / CloudViewPass | 云参数、光照、坐标和投影为已有 uniform buffers；主要信号经纹理输入/MRT输出 | 不要求改成 storage buffer；保留已有参数更新和资源寿命 |
| CloudShadowPass | 写入 `texture_storage_3d<rgba32float,write>`，随后采样同一云影纹理 | 这是 storage texture，不归本 Buffer Pool 管理 |
| CloudTemporalHistory / CloudTemporalResolve | 低分辨率当前信号3张、全分辨率双历史各3张，共9张纹理；参数走 PostProcessColorPass 的 uniform 页 | 继续使用纹理目标；不依赖 Nanite 接入或新增 storage 分配器 |
| TemporalHistory（场景 TAA） | motion/surface 与双 color/depth，共6张纹理 | 同上，不为接入 Manager 改变历史格式或重建算法 |
| CloudKernel 批量计算 | 一个只读 storage 输入和一个可写 storage 输出；调用者持有两个 GPUBuffer，prepare时准备绑定 | Manager 专用 backing 可提供同样的原生/Registry资源与退休记账；还未接线 |

`CloudKernel.prepare` 当前调用点只在 `tests/browser/cloudWgslFoundation/sceneWorker.mjs` 和 `tests/browser/cloudSceneInputs/sceneWorker.mjs`；普通 CloudScenePass 没有调用该批量探针入口。后者当前查询输入4096字节、输出16384字节，读回另为MAP_READ buffer；这是已存在的组件测试工作区，不是全屏云的逐帧数据量。

### 确认的接线缺口

`CloudKernelOptions.input/output` 仅接受整个 GPUBuffer，绑定时没有传 offset/size，Shader ABI也不包含通用 allocation 的 base index。故 Manager 专用 backing 可以适配现有接口，而 Pool 的非零子区间不能只抽出其父 GPUBuffer 后直接传入：这样会从父资源起点读取且绑定整个父容量。

如后续确有多个小型批次共享 storage 的需求，消费者在准备边界采用 `prepareBinding` 返回的 resource/offset/byteLength；已有 BindGroupCache 接受 `staticOffset/staticSize`。对于从局部索引0开始的现有consumer，优先使用 range 的合法窗口；whole-bank 的非零 dataOffset 必须由明确的 Shader ABI处理。dynamic offset 还需对应layout声明及encode参数，不能只传静态offset。绑定、pin以及持有期由消费者一次准备/显式提交结算，不逐帧重新prepareBinding。

当前两个固定输入/输出优先采用两个专用 backing，保留已有分离读写语义；不为节省两个对象强行共用父buffer。若以后引入共享父资源，需验证真实绑定范围、读写别名、pass使用约束和FrameGraph父资源依赖。GPU读回可通过Manager专用MAP_READ|COPY_DST backing管理，但不能放进禁止MAP用途的storage Pool，也不能省去map/unmap完成约束。

### TSR与后续计算工作区边界

当前尚无完整TSR storage ABI，不能声称所有TSR/GI/VDB需求都已验收。已具备：有界专用backing、固定BANK子分配、设备实际limits、绑定窗口/对齐、generation/pin、延迟退休记账。仍由具体算法负责：工作区尺寸、清零、ping-pong、原子操作/归并、dispatch分块和取消后的发布；Manager不新增submit或替算法划分跨BANK访问。

以下仅是容量算例，不是已实现TSR配置：

| 分辨率 | 单像素4字节数组 | 单像素16字节数组 |
| --- | ---: | ---: |
| 2560×1440 | 14.0625 MiB | 56.25 MiB |
| 3840×2160 | 31.640625 MiB | 126.5625 MiB |

4K下32字节/像素已达253.125MiB，超过本机当前128MiB单storage绑定窗口。即使能创建合法父buffer，也不能把它整块绑定使用；需要算法拆通道/分块并处理边界，或在入口明确拒绝。不能靠提高BANK总预算掩盖该限制。小块Pool每池最多64个活动allocation；大规模逐tile数据宜由消费者组织成紧凑数组，不将每像素/每tile都机械转换成独立allocation。

当前云历史在2560×1440的描述符理论数据量为152.9296875MiB（42×全分辨率像素+24×ceil(width/4)×ceil(height/4)）；场景TAA历史为182.8125MiB（52×像素）。这些分别属于纹理目标，不受单个storage buffer绑定的128MiB限制，也不计入Manager预算；不是实测驱动显存，不能把两者相加当作完整Viewer已集成后的显存实测。resize时新旧目标/工作区并存仍需各自owner的预算和原子发布合同。

实施建议：继续云时域的NVIDIA原生画质验收，不等待Nanite完成；Buffer第二消费者优先从现有CloudKernel小型真实compute工作区接入专用Manager开始，保留实际Shader输出、窗口/取消/失败清理和稳定资源计数断言。只有出现真实子分配需求再扩展其窗口接口。本次仅做静态适配核对，未执行新的GPU轮次。

## 19. 云计算工作区接入（2026-11-15）

用户随后要求按当前合理的完整接入实施。新增 `src/render/features/volume/clouds/CloudStorageWorkspace.ts`，更新 CloudKernel 和两个实际批量查询消费者；公共 Manager/Pool/Backend、所有云 WGSL 与纹理历史保持不变。这里“实际消费者”是现有云组件计算入口，并非普通 Viewer 增加了一个新 storage pass。

### 所有权与调用

```ts
// Scene owner 初始化一次；预算属于该 Backend 所有 managed buffer 的合计。
backend.initializeBufferManager({budgetBytes: 256 * 1024, maximumBackings: 16});
const storage = CloudStorageWorkspace.create(backend, {
  label: 'cloud queries', inputBytes: 4096, outputBytes: 16384,
});
const kernel = await CloudKernel.prepare(backend, textures, parameters, {
  consumerCode, entryPoint: 'cloudQueryMain', storage, workgroups: queryCount,
});
// 写入在引用这块输入的旧 encoder 已结算之后；保持原 queue.writeBuffer 顺序。
backend.device.queue.writeBuffer(storage.input.resource.resource!, storage.input.offset, queries);
// 原 Scene encoder 内调用，不额外 submit：
kernel.encode(encoder);
// 后续读取输出使用 storage.output.offset/byteLength。
// 最终先退休所有 kernel，再退 workspace。
kernel.destroy();
storage.destroy();
```

上述数值是这个调用示例的显式预算，不是引擎默认。Manager 已存在时直接复用，不重复 initialize 或重置其它功能预算。create 的两块独立 backing 分别为 STORAGE|COPY_DST、STORAGE|COPY_SRC；大小须为正4字节倍数且满足真实storage窗口。任何第二块准入/原生失败只退本次已建立的第一块，保留旧工作区与其它用户资源。

共享池入口：

```ts
const storage = CloudStorageWorkspace.borrow(backend,
  {pool: inputPool, allocation: inputAllocation},
  {pool: outputPool, allocation: outputAllocation},
);
```

两个Pool使用range绑定策略，输入/输出来自不同父buffer，usage分别支持上传/读回。可提供明确window；offset/size由Pool在准备时校验，dynamicOffset折入一次准备的静态offset，现有CloudKernel Shader仍从局部索引0访问。不暴露allocation的padding为有效数据；不把whole-bank/dataOffset或跨BANK地址隐式塞进原Shader。原BindGroupCache按resource/staticOffset/staticSize准备一次，稳定encode直接使用绑定。

workspace只借用allocation：创建时pin，销毁时unpin，不free，也不trim调用者的Pool。kernel在第一个await前retain workspace，全部准备失败/取消和最终destroy均release；有活kernel时workspace.destroy明确拒绝。Pool子区间不能像父buffer销毁一样自动延迟复用，因此借用workspace在textureFrameActive时拒绝解除pins，须等原submit/abort结算。专用backing销毁继续使用Backend现有延期退休，预算到原生destroy接点才扣除。设备失效后的最终原生资源清理由Backend负责，不创造第二设备所有者。

容量变化采用显式两代：先创建新的workspace、完整prepare新kernel，成功后在编码边界替换，随后destroy旧kernel/workspace。准备失败只清理候选，旧代继续可用；新旧backing并存均计入Manager预算。没有透明搬迁、自动扩容或逐帧窗口检查。

### 实际验证

- 120/120 针对性CPU通过（含本批10项），main/render/resource/tests四strict通过；新测试已加入正常unitEntries。两个已适配的浏览器Worker与新门禁Worker均成功打包。
- 一个Backend上的修改前冻结CloudKernel与当前实现：专用backing、Pool非零offset、替换后工作区均逐值比较208个GPU输出的原始位模式；全部一致。原始查询夹具有192个有限、16个非有限分量，有限非零采样114个；没有以JSON null隐藏NaN，也没有修改云Shader。
- 真实Pool窗口offset=256，邻区guard未改。连续8个Worker rAF新帧产生8个不同high/low结果，每帧一次原Backend submit；新增Buffer/BindGroup/Pipeline/completion wait均0。
- 异步管线准备取消保留原错误，活内核仍保持workspace；预算失败不破坏旧代；新旧同时记账；编码中退休到submit才结算；实际device.destroy/lost后账本归零。最终buffers/textures/Registry/Manager均0，非预期WebGPU和host错误0。
- NVIDIA/Lovelace，headless真实硬件，2560×1440物理canvas，13次实际提交；初始化后的completion wait为0（既有Backend暖机另计且complete）。整卡前后8%/2%、1470/1472MiB，只是边界样本，不是云帧耗时或性能收益。managed预算256KiB，实际峰值209664字节包含故意触发的预算失败预留，不包括呈现/云纹理和读回。

保留两个失败：第一次独立旧bundle造成ShaderSource身份表重复；第二次额外全finite断言不符合原夹具的非有限分类合同。这两次分别只提交1/2次，均终态failed；仅修测试构建/断言，未为它们修改产品。离线两项reference断言通过后，第三个单次预算完成7/7功能验收；没有性能长测或重新执行旧测试额度。

最终结果 `artifacts/migration/cloudStorage/cloudStorage-2026-11-15T08-24-43.993Z/results.json`，执行闭包 `70a0aafd92497c1573dc4835b38e61cd87e7b66f08f6dbf66fd2e8ed3b6b0fdc`。任务/原始日志/基线位于 `.ai/.doc/2026-11-15-cloud-storage-integration/`。这不是完整320查询×所有参数批次回归，不是普通Viewer云时域、TSR、性能或正式Worker验收；没有替换dist。
