# 公共 GPU Buffer 管理编码计划

2026-11-16最新实现与验证见[逻辑存储入口](naniteLogicalStorage.md)和[完整03段记录](naniteFull03Results.md)。普通创建仅提供逻辑预算，`preferredBankBytes`已可省略；后文显式物理参数示例属于低层调优/前序计划。超过128 MiB实际驻留已有部分证据，性能和整段销毁未验收。

日期：2026-11-15。状态：第 1 批分配器、第 2 批 Manager、第 3 批 Storage Pool 已通过各批 CPU/静态主审；真实 GPU 验收和 Nanite 接入未开始。

依据：[公共管理详细方案](gpuBufferManagement.md)、完整源码 Pro 审核及本地关键源码复核、用户确认的调用示例和“调用者不硬编码 128 MiB”目标。审核是静态分析，不能替代 CPU/GPU 验收。

## 1. 明确交付目标

### 1.1 调用者不硬编码设备上限

普通功能模块提供真实容量、布局、用途和业务预算，公共模块读取实际 `device.limits`，处理可自动完成的物理分配与准入。

- 很多独立数据块总量可以大于单次 storage binding 上限，前提是每块/每次绑定合法，且总预算允许多个 BANK。
- 功能代码不写 `128 * 1024 * 1024` 作为所有设备的通用上限；历史 128 MiB 只保留在设备证据和针对性测试数据里。
- 单个 GPUBuffer 尺寸、storage 绑定窗口尺寸、每阶段 storage 绑定数量、bind group 数量是不同约束。
- Manager/Pool 管容量和窗口；管线/绑定准备入口继续管 layout、usage scope 和绑定数量，不在 Pool 中另做一套管线系统。
- shader 不能读取本次未绑定 BANK。Nanite 解码/绘制必须根据真实 BANK 组织批次，公共分配器不透明重写 shader。

### 1.2 无法自动满足时明确失败

不悄悄拆分连续数组、不降画质、不额外 submit、不自动请求更高 requiredLimits、不无限增长 BANK。

单次请求超过合法容量/窗口时，报告请求大小、可满足上限和限制来源；调用者决定调整算法或分段。设备理论能力更高但当前 device 未授权时，不借用 adapter 值绕过约束。

### 1.3 预算和能力的示例

示例仅解释行为，不是默认配置：单次 storage 窗口上限 128 MiB，总 backing 预算 512 MiB，可在若干合法 BANK 中放入总量 200 MiB 的独立块；不能据此让一个 shader 通过单个 binding 随机访问连续 200 MiB。

自动调整 BANK 容量仅限创建时明确声明的 `preferredBankBytes` 策略：由模块根据用途、device 限制及对齐得到 `effectiveBankBytes` 并返回/记录。它改变物理分组，不改变每个数据块的逻辑大小。若数据块超过有效单 BANK 能力，明确失败，不截断。

专用 backing 的 descriptor.size 是精确请求，不能自动缩小。Pool budget 是准入预算，不是必须分配完的目标；不能整除的尾部预算可以保留为未使用量。

## 2. 本轮不做的事

- 不引入统一 EncodingLease/PersistentLease，不给每个 draw 新增对象。
- 不迁移现有 UniformPageSet，不改 frame limiter、rAF、静止出帧或主线程协议。
- 不新增独立 GpuBufferBank 类、不引入 OffsetAllocator/空闲链表/自动压缩。
- 不改 Nanite 安装 shader ABI，位置/法线仍共享 vertexBase，索引使用 indexBase。
- 不同时做 GPU-driven、packed resident、GI、TSR 完整实现或纹理 Atlas 管理。
- 不直接替换正式 Worker，不将本次计划当作全部测试已获执行或性能验收通过。

## 3. 两条入口与实际依赖

```text
固定工作区 / Nanite 三条父存储
  → Manager 的 backing 创建与退休入口
  → 现有 Backend.createBufferResource / releaseBufferResource

大量独立小块
  → Pool 的 allocation / pin / free / prepareBinding
  → Manager 的 backing 创建与退休入口
  → 同一个现有 Backend
```

Manager 由 Backend 在设备初始化后持有，初始不创建任何 BANK。公共类型/辅助记录不独立持有 queue。Manager 调用现有 Backend 原生工厂；Backend 的原生工厂不反过来再次调用 Manager，避免递归和双重计费。

现有 Registry 仍是原生资源身份的唯一来源。ManagedBacking 只是带预算所有权的稳定引用，不是另一个 Registry；Pool handle 只表示分配槽位。

### 3.1 拟新增接口语义

以下名称在实现前仍需与实际类型对齐，但成功/失败语义在本计划固定。

| 操作 | 用途 | 返回与失败 |
| --- | --- | --- |
| Manager.tryCreateBacking(descriptor) | 精确大小的专用父存储，或 Pool 内部创建 BANK | 成功返回受管理 backing；普通容量失败返回有类型原因；非法输入/原生错误抛出并走现有错误路径 |
| Manager.releaseBacking(backing) | 逻辑撤销，交给 Backend 既有退休路径 | 不假装驱动已释放显存；预算在实际调用 destroy 的应用边界扣除 |
| Manager.createPool(profile) | 创建配置/元数据，不立即铺满预算 | 返回 Pool；配置入口一次校验 |
| Manager.readStatsInto(target) | 按需统计 | 回填复用容器，不每帧发送消息 |
| Pool.tryAllocate(byteLength) | 按已准备 profile 申请一个不跨 BANK 的区间 | allocation 或容量失败；新请求尺寸在申请边界准入 |
| Pool.pin / unpin(handle) | owner 在真实引用变化时保持区间 | 常数槽位计数；不替代业务撤销/提交结算 |
| Pool.free(handle) | owner 已撤销发布并完成借用结算后归还区间 | pin 非零则 false，不创建退休定时器 |
| Pool.prepareBinding(handle, window) | 生成稳定的原生资源引用与合法窗口 | 外来/过期/超范围请求在准备入口失败；稳定帧直接用产物 |
| Pool.trimEmptyBanks / destroy | 显式容量清理/关闭 | 不释放仍有业务分配的 BANK；不每帧扫描 |

此前聊天的 `createBacking()` 是成功路径示意。实施命名收敛为 `tryCreateBacking()`，使预算不足属于明确返回结果，不用异常代表常规容量压力。普通容量失败统一用带 `reason` 的对象，与 backing/allocation 结构可区分；不同时维护两套同义接口。

最小失败原因：request-too-large、budget-exhausted、fragmented、metadata-exhausted。pending retirement 是诊断补充。存在多个限制时返回本次阻止继续操作的主因，并包含有限的相关数值，不构建诊断树。

### 3.2 配置决定

- Manager：本设备域的 backing 预算、池数量/元数据上限。
- Pool：usage、preferredBankBytes、budgetBytes、maxAllocations、allocationAlignment、bindingMode 和必需布局契约。
- effectiveBankBytes、binding alignment、可支持的窗口大小在 Pool 创建时派生。单次实际 window 在 prepareBinding 时检查，不随帧重复。
- maxAllocations 包含 reserved/live/retiring 的互斥槽位；pinCount 是槽位属性，不能重复加进槽位总数。
- 分配代际由 Pool slot 管；RangeAllocator 保持纯数值职责。设备代际沿用 Backend。
- 合法但不够大的设备能力属于可解释的请求失败；配置自相矛盾/非法布局不能伪装为“等待内存”。

### 3.3 预算与退休接点

`budgetChargedBytes = backingBytes + pendingCreateReservedBytes`；retiringBackingBytes 是 backingBytes 子集。

Backend 原生 create 之前预留，成功后转 backing；同步失败撤回预留。release 期间如仍有活跃 encoder，保留计费，直到现有 Backend 实际执行 destroy。

第 2 批已在既有实际 destroy 位置增加窄的 Manager 记账接点；第 3 批将该事件直接转交对应 Pool，使两层账本同步结算。未新增全局事件总线、每帧扫描或 GPU completion Promise。CPU/原生端口测试覆盖立即 destroy、延迟 destroy、Backend destroy、device invalidation 和部分创建失败；真实 GPU 仍待第 4 批验证。

device lost 后旧 Manager 进入不可继续分配状态，旧代际账本归档并明确属于失效设备；不能把“失效计数归零”展示为整卡物理显存归零。

## 4. 源码与测试文件规划

以下按批次建立文件，不提前创建空壳。三个核心文件 RangeAllocator/Manager/Pool、对应测试与局部配置均已建立；Backend 生产文件仅在第 2 批增加记账接点，第 3 批没有修改它。浏览器用例和 Nanite 接入仍是计划。

| 文件/现有模块 | 计划职责 |
| --- | --- |
| src/render/gpu/buffers/BufferRangeAllocator.ts | 有界已占用区间表、对齐 first-fit、归还和按需空间统计；无 pin/设备/业务 LRU |
| src/render/gpu/buffers/GpuBufferManager.ts | 精确 backing、总预算、Pool 所有权、现有 Backend 生命周期接入 |
| src/render/gpu/buffers/GpuBufferPool.ts | BANK 内部记录、allocation 代际/pin、绑定准备、选择 BANK 与失败分类 |
| tests/render/gpu/BufferRangeAllocator.test.ts | 数值分配真实实现的确定性/独立不变量测试 |
| tests/render/gpu/GpuBufferManager.test.ts | 预算、部分失败、退休、设备失效，原生创建边界可 mock |
| tests/render/gpu/GpuBufferPool.test.ts | 多 BANK、代际、pin、绑定及容量失败 |
| WebGPUBackend.ts / 对应测试 | Manager 所有者和实际销毁记账接点；不改变提交逻辑 |
| NativeGeometryPool.ts / 对应测试 | 三个父 backing 先接 Manager；保留成对预留、LRU、pin 和通知 |
| NativeResidencyState.ts / 对应测试 | 首轮保留；只有证明复用纯算法有价值再独立委托，不顺手拆开两地址空间 |
| tests/browser/gpuBufferManagement/ | 真实 Scene Worker 的有界管理器实验，不导入普通产品 Worker |
| tools/gpuBuffers/ | 局部 CPU/浏览器配置与复用现有驱动所需的最少代码 |

公共类型先就近定义，只有跨文件真正共用时再加 types.ts。不为预想功能创建空接口。新增测试需加入局部执行清单；交付时再加入项目正常测试发现入口。

## 5. 批次与依赖

### 第 0 批：目标与契约记录（本轮）

- 记录第 1 节目标、两条调用路径、无需通用 Lease 和 Nanite 地址约束。
- 明确失败类型、预算口径、Manager 与 Backend 的唯一所有权。
- 记录关键退休接点与计划测试，不把待实现接口写成现有 API。

验收：文档链接和互相引用正确；不改变 src/tests/tools/dist。状态：文档完成后检查。

### 第 1 批：纯 CPU 区间分配器

实现 BufferRangeAllocator 及测试，保持 current first-fit 的扫描语义，支持对齐和有界元数据。不接 Backend、Nanite 或 GPU。

算法准则：从合法候选起点扫描已占用区间，遇到重叠推进到其末尾再对齐；失败不提交部分状态。free 归还槽位；后续扫描识别相邻空隙，不维护第二份 free-list。largestFreeRange 等重型统计只在按需诊断时计算。

验收：边界、对齐、碎片、元数据满、满容量、释放复用；独立检验结果区间两两不重叠、容量守恒及失败前后状态一致，不能在测试里复制 `_find` 算法作“标准答案”。

第一批产品编码交付止于此批。无需启动浏览器或分配 GPU 内存。

2026-11-15 本批实际交付：构造时预分配 Float64 offsets/lengths 与 Uint8 有序占用槽表，最多 64 个槽。分配保持最低合法地址 first-fit 与最小空槽独立，扫描/插入 O(N)，不使用 free-list 或临时排序数组。仅对起点对齐，支持非二次幂和大于 2^32 的逻辑地址；不存在对应大小的 backing 分配。常规操作不新增容器，getRange/readStatsInto 回填调用方对象。generation/pin 留在后续 Pool，未提前实现。

实施自测：局部 33/33（新增 26、原驻留状态 4、原 cut 事务 3）通过，render/tests 严格 TS 通过。主审读完全部新增实现/测试/配置，独立重跑 33/33，并用独立 byte bitmap 36 组/43,200 次操作与 BigInt 6 组边界验证通过。无 GPU/性能测试，未宣称减少整场 GC 或提高 FPS。协作与主审证据见 `.ai/subagents_tasks/2026-11-15/buffer-range-allocator/`。

### 第 2 批：Manager 专用 backing 与预算

实现 Manager.tryCreateBacking/releaseBacking、Backend 唯一持有关系和退休记账接点。先用专用 backing 证明预算/销毁合同，不先迁移所有功能。

验收：预算准入在 native create 前；同步部分失败；异步原生错误不伪装成功；立即/延迟退休预算恰好扣一次；失效设备不能创建/发布新 backing。沿用 FrameTransaction 和 Registry 测试。

2026-11-15 实际交付：新增 GpuBufferManager.ts。Backend 增加显式一次性 initializeBufferManager(options) 与 buffers getter；未初始化时仍为 undefined，不设置隐式预算、不自动创建 backing。tryCreateBacking 返回 Registry-backed handle 或 request-too-large/metadata-exhausted/budget-exhausted；size 精确，不用 storage binding limit 限制 backing 创建。Manager 没有 createPool 空接口。

Backend._retireBuffer 通知逻辑退休，_destroyBuffer 集中原本存在的实际 destroy 并结算计费。endTextureFrame/Backend.destroy 复用该接点；invalidateDevice 仅使 manager inactive，账本直到实际清理才下降。通过普通 Backend.releaseBufferResource 释放受管理 backing 同样正确计费；unmanaged/uniform 不计入 manager。

实际配置：budgetBytes 正安全整数，maximumBackings 显式 1..4096。句柄仅含既有 Registry resource。生产 owner 通过 backend.initializeBufferManager 获取唯一实例；直接构造 Manager 的 owner port 用于独立单元验证，不是新增第二个生产资源所有者。

实施自测 132/132（新增 Manager 10、Backend 集成 15、既有回归 107），四项目严格 TS 通过。主审独立重跑 132/132；重新编译真实 Backend/Manager 后，用另一套仅替换原生 API 的验证执行 9 组生命周期、24 次 submit/abort 结算和 16 次稳定 Backend draw，全部通过且 queue wait=0。以上是 CPU/native-boundary 验证，不是浏览器 GPU 输出或性能验收；未替换正式 dist。

完整证据：`.ai/subagents_tasks/2026-11-15/buffer-backing-manager/`。现有 Nanite、Registry、FrameTransaction 与上一批分配器未修改。

### 第 3 批：公共 Pool 与设备约束

实现固定 BANK、有限多 BANK、slot generation/pin、实际绑定准备。

分配顺序：已有兼容 BANK → 有预算时新建合法 BANK → 全部可行路径失败后报告原因。已有 BANK 碎片化不能直接跳过其它 BANK 或允许的新 BANK。计入 pool 和 Manager 两级预算，元数据槽满不得再创建无用 BANK。

whole-bank 模式按实际 storage limit 派生容量；range 模式分开约束父 buffer 和绑定窗口。layout/minBindingSize/动态 offset 归属在准备边界确定，不将它们重复塞入 RangeAllocator。

验收：第 7 节设备能力矩阵和池级失败优先级；pin 为零只是必要条件，owner 仍须先撤销旧发布并完成编码交接。

2026-11-15 实际交付：GpuBufferPool.ts 支持最多64个活allocation/Pool、按需固定BANK、精确handle/Float64 generation、pin/unpin/free、whole-bank/range绑定准备、两级预算、trim/destroy及父资源/设备失效。maximumPools为Manager可选配置（默认maximumBackings，1..4096）；poolCount是可用活动登记数，失效即注销，尚未实际销毁的有限backing记录继续负责结账。

实际profile使用 preferredBankBytes；根据用途/预算/真实limits在入口派生effectiveBankBytes，并向下取4倍数。物理保留ceil4(logicalLength)，原始逻辑长度保持。whole-bank allocation起点使用lcm(dataAlignment,4)，range再结合真实storage offset alignment。range允许allocation大于单绑定窗口，但prepare默认全范围可能失败，调用者需明确选择合法子窗口；不会自动拆分算法。

minimumBindingSize是绑定准入要求，不自动扩大allocation到该最小值。若调用者申请的物理区间小于其layout最低需求，prepareBinding会明确失败；功能owner应按实际数据/布局申请空间。动态offset只针对已声明dynamic storage binding的调用者，最终layout/usage-scope正确性仍由绑定系统及原生验证负责。

实施首轮160项通过后仅补测试边界，最终161/161（本批新增29：Pool16、Manager2、Backend11）通过；四项目严格TS通过，最后测试修改后再次检查tests。主审完整阅读变更并独立重跑161/161；独立实际Backend+原生端口脚本10场景、16次稳定clear draw通过，未增加queue wait，全部测试backing均经真实Backend生命周期销毁。这里的“实际Backend”指生产CPU实现，原生GPU API是替身；没有shader真实读回、真实GPU验证或性能证据。

保护范围：本批未修改Backend生产、RangeAllocator、Registry、FrameTransaction或Nanite。证据在 `.ai/subagents_tasks/2026-11-15/buffer-pool/`，任务revision2明确设备失效后注销空Pool，不靠用户逐个destroy解除Manager引用。

### 第 4 批：两个 BANK 的最小真实 WebGPU 验证

在触碰 Nanite 生产接线前，验证第 2/3 批真实 GPU 行为。保留当前 Nanite 作为未改基线。

计划上限：最多两个 64 KiB 管理器测试 BANK，每用例最多 8 次 submit；脚本失败停止，不自动追加。读回缓冲与正常呈现附件另外登记峰值，不能误称全测试只有 128 KiB GPU 内存；证据输出总量目标不超过 16 MiB。

确认 Worker 的真实 NVIDIA 身份。真实用例的 submit 来自既有 Backend 测试流程，Manager 引入的额外 submit 为 0。

验收：跨 BANK 哨兵、旧命令未提交时拒绝复用、已提交后有序覆盖、旧 packet 撤销后同地址复用、映射边界、异步取消/失效、部分创建失败、submit 后观察者异常。错误注入单列，非预期验证错误为 0。

测试预算在实际执行前冻结为可恢复记录；不复用过去 TERMINAL 预算。下述单次功能验收已经执行完毕，不自动追加轮次。

2026-11-15 实际交付：独立测试 Worker 直接导入当前 WebGPUBackend/Manager/Pool；主线程真实 DOM canvas 转移 OffscreenCanvas，Worker 原生 rAF 触发 Backend.draw，通过 SceneFrameInspection 在原帧 encoder 中执行 compute/copy，再由原 Backend 提交和呈现。测试不复制分配算法、不接 Nanite、不修改产品源码。

主审审阅全部 7 个新增测试/工具文件，修正了测试工具的部分初始化清理、关闭后错误核对和失败终态保存问题。5/5 离线驱动断言、tests 严格 TS、PowerShell 解析及 esbuild prepare 通过；主审独立重跑最终 5 项驱动断言。首次 TS 观测包装签名错误的日志保留，修正后通过。此前 161 项产品 CPU 测试为前批源码绑定证据，本批没有重复宣称新跑。

单浏览器真实 GPU 门禁 9/9 通过：跨 BANK/非零地址精确 u32 哨兵、未提交命令 pin 保护和同址新代际复用、实际 256 字节 static/dynamic 对齐及逻辑 padding、原生非法绑定拒绝、编码中退休的预算结算与恢复、提交前丢弃/提交后观察者异常、稳定八帧、实际 device.destroy/lost 和第二 Backend 重建。共 18 次 Worker rAF（其中 1 次预期编码丢弃）、17 次原生 submit、10 次 map；累计创建 7 个 BANK、最多并存 2 个。实际 BANK 为 1024/1040 字节，小于每块 64 KiB 上限，辅助 buffer 累计 3072 字节；最终 13 个 buffer 均调用 destroy，应用账本归零。

稳定八帧实际分别读回 178..185，各有新的 encoder/submit；新增 Buffer/BANK/BindGroup/Pipeline/queue completion wait 均为 0。两个 Backend 各有既有初始化暖机的一次 completion wait，合计 2 次，不能将整个会话称为零等待。预期原生 GPUValidationError 1 次（offset=4 不满足实际 256 对齐），非预期 Worker/页面/WebGPU 错误为 0。

环境：Chrome 157.0.8103.52，headless 真实硬件路径，主显示器物理 2560×1440/240 Hz，测试 DPR=1，实际 canvas 尺寸一致。两个 Worker Backend 均报告 nvidia/lovelace；浏览器未公开具体 PCI device ID，未声称浏览器 PCI 精确匹配。主机 CIM/SMI 确认唯一 RTX 4080 Laptop GPU。整卡前后采样 5%/1%、显存均 1466 MiB，只是短测边界采样，不是性能/帧 GPU 耗时。每个呈现颜色目标理论 14,745,600 字节，另计于 BANK 预算之外；不是驱动物理显存总量。

原生 run wall 2789 ms，单次预算已终态 passed；证据约 3.40 MB，退出后本任务进程 0。主审运行前后独立核对 246 个闭包文件和 13 个保护文件，均一致。闭包 SHA `7dd9ee920cebe463ffebd43e527af9637c2beb826653bb3c5b181eb3c17fab92`；结果见 `artifacts/migration/gpuBufferPoolNative/2026-11-15T07-23-02-200Z-native/results.json`，任务与主审记录见 `.ai/subagents_tasks/2026-11-15/buffer-pool-native/`。

通过范围是两个小 BANK 的真实数据/绑定/生命周期门禁；没有实际分配超过 128 MiB，没有完整 Viewer/SceneWorkerRuntime 恢复、Nanite、HDR/TAA 或性能验收，没有替换正式 dist。后续消费者仍须按各自真实用法验收，不能由这九个用例推出所有异步取消或部分原生创建失败路径均已原生覆盖。

### 第 5 批：Nanite 单 BANK 兼容接入

NativeGeometryPool 创建三个 backing 时经 Manager 计费；现有 vertex/index 成对分配继续使用 NativeResidencyState。保持 pool.create 的业务调用尽可能稳定，Manager 只出现在内部父资源路径。

三条流合计预算不变。NativeGeometryBank 的 mappedAtCreation 临时上传、两个安装 phase、Backend.submitTextureWork、publication pin、Set 双 cut、RootPrimitive 双 packet 槽均不顺手改造。

安装仍是现有 Backend 的辅助提交；“不增加额外 submit”不是删除这条已经存在的安装路径。

验收：原单 BANK 几何、法线、索引和像素断言；失败/取消/淘汰/恢复；预算与销毁清零；稳定帧的资源创建和提交计数不回归。通过前不开始 Nanite 多 BANK。

2026-11-15完成：另一聊天实现，公共Buffer主审独立复跑170/170、另验证两个Nanite/云共用Manager提交/丢弃场景。唯一新原生门禁使用原driver/原断言，真实NV、2560×1440；同设备fixed/managed及旧NV位置/法线/索引全部差0，原GLB三姿态像素差0，取消/LOD/正交/淘汰恢复/提交故障及最终零账本通过。六个32新帧窗口资源/compute/bundle/completion新增0，候选Manager恒为3 backing/463956字节；原GLB参考不占此预算。新增3项离线报告校验通过。

原生只执行一次，约10.22秒；Node实际V8堆上限2048MiB。初次prepare因默认新生代造成2240MiB被拒绝（无GPU副作用），改启动参数后进入正式准备。结果与源码/PNG保存在 `artifacts/migration/naniteManagedBacking/`，主审记录 `.ai/subagents_tasks/2026-11-15/nanite-managed-backing/review.md`。此批未替换正式dist，不代表多BANK或普通Viewer/性能通过。

### 第 6 批：第二种工作区消费者

接入一个真实、固定容量 compute scratch owner，优先使用已有合适的 buffer 工作区；若现有实现没有该需求，先以真实 compute 验证用例证明接口，不宣称完整 TSR 已接入。

覆盖稳定复用和尺寸变化的新旧并存预算。任务编码由 owner 负责，Manager 不自动清零/拷贝。预算不足返回明确结果，不静默改变渲染分辨率。

2026-11-15：用户要求本聊天按当前合理的完整接入推进，与另一聊天的Nanite单BANK适配并行。实际新增云专用CloudStorageWorkspace，支持Manager专用backing、两个Pool range allocation的借用/pin/静态窗口；CloudKernel在异步准备开始前retain，失败/取消/销毁release；容量更换以两代完整准备/原子采用为边界，不改提交器或纹理历史。已有两个批量云查询消费者均已适配。

120项CPU、四strict通过；真实NV 2560×1440单Backend验收7/7，旧/新208个输出分量位级相同，8个新帧资源/绑定/管线/等待新增0，预算失败/替换/退休/设备失效与最终清零通过。两个前序测试工具失败保留，最终执行共13submit，无性能结论。详见[云工作区接口与证据](gpuBufferManagement.md#19-云计算工作区接入2026-11-15)。未宣称TSR或普通Viewer已接入，未替换dist。

### 第 7 批：Nanite 多 BANK 与有限性能对照

这是后续独立切片：业务资源可跨多个几何组，块不跨单组；跨 BANK reference 安装、真实 buffer 身份绘制和顺序需按 [Nanite 多 BANK 方案](naniteVirtualBuffers.md) 单独实现。

父 buffer/BANK 的 GraphResource 身份在结构变化时准备，不每帧重建图。透明顺序保持，不用更多绑定突破已授权能力。

通过精确输出/生命周期后再跑有限基线/候选性能对照。保留加载、静止、移动加载及 CPU/GPU/内存和长尾指标；不因这次任务自动追加 100/129 层或多轮十分钟场景。正式 Worker 替换在单独交付条件满足后处理。

## 6. CPU 检查与工具约束

复用当前工具：`tools/runUnitTests.mjs` 使用 `tests.unitEntries` 和 `tests.unitOutputDirectory`；严格 TS 使用现有 `tools/typecheck.mjs`。新增局部配置必须遵守实际 schema，不复制业务算法到测试驱动。

第 1 批当前可执行的局部命令：

```powershell
node --max-old-space-size=2048 tools/runUnitTests.mjs tools/gpuBuffers/unitConfig.json
node --max-old-space-size=2048 tools/typecheck.mjs tools/gpuBuffers/unitConfig.json

# 第 2 批：真实 Backend 的 native-boundary CPU 回归及四项目 TS。
node --max-old-space-size=2048 tools/runUnitTests.mjs tools/gpuBuffers/backingUnitConfig.json
node --max-old-space-size=2048 tools/typecheck.mjs tools/gpuBuffers/backingUnitConfig.json

# 第 3 批：Pool/Manager/Backend/Nanite既有CPU回归及四项目TS。
node --max-old-space-size=2048 tools/runUnitTests.mjs tools/gpuBuffers/poolUnitConfig.json
node --max-old-space-size=2048 tools/typecheck.mjs tools/gpuBuffers/poolUnitConfig.json
```

现有 CPU runner 已限制测试并发为 4、每子进程堆 1024 MiB、每文件 60 秒。第一批局部入口只有受影响的少量文件，不能退回 Node 按逻辑 CPU 数无限并行。单组运行完成且通过后，不无理由重复完整回归。

编译中间输出进入 `.tmp/.build/gpuBuffers/`，保留证据进入 `artifacts/migration/gpuBuffers/`。不改已有普通构建默认输出再覆盖 dist；需要三入口隔离构建时通过独立配置输出并保留依赖图。

## 7. “不硬编码 128 MiB”的具体验收

下列数值为 CPU fixture，不要求真实申请大显存。

| 用例 | 输入 | 预期 |
| --- | --- | --- |
| 设备 A/B 不同限制 | 同一功能 profile，模拟 storage 上限 128/64 MiB | 从各自 limits 派生 BANK/window；无业务代码分支硬编码 |
| 独立块总量超窗口 | 多个合法块合计超过 storage 单窗口，上级预算充足 | 分配到多个 BANK，实际 backing/window 均合法 |
| 单连续请求超限 | 一个块超 effectiveBankBytes 或本次 storage window 上限 | request-too-large，给出实际上限，不截断/拆分 |
| 父 buffer 大于窗口 | range 模式，合法 maxBufferSize 大于 maxStorageBufferBindingSize | 父 buffer 可按用途创建；单次 window 仍不得超限 |
| 对齐变化 | 不同合法 minStorageBufferOffsetAlignment | prepare 使用对应设备约束；内部元素 stride 不膨胀成绑定对齐 |
| 碎片后可扩 BANK | 旧 BANK 无连续空间，新 BANK 有预算 | 优先完成合法分配，不误报全池 fragmented |
| 总预算耗尽 | 块本身合法，新增 BANK 将越预算 | budget-exhausted，不发出额外 native create |
| metadata 满 | 容量还有余量但槽位已满 | metadata-exhausted，不创建空 BANK |
| 绑定数量超限 | 管线需 14 storage，device 只授权 8 | 在管线/布局准入处理；多 BANK 不把该管线变合法 |
| 稳定帧复用 | 已准备资源，连续真实新帧 | Manager 新 buffer、新 binding、额外 submit、completion wait 均为 0 |

静态检查只禁止产品实现把历史值当普适设备上限；测试期望值和历史文档中的 128 MiB 不应被机械删除。

## 8. 失败处理与回滚

- 第 1 批未接 GPU，失败只修纯算法和断言，不修改 Nanite 以迎合结果。
- 第 2/3 批部分创建失败要回收已经创建的 backing，但直到现有 Backend 真正 destroy 才结算对应计费；未使用的创建预留立即撤销。
- 第 4 批发现真实验证/时序错误，保存失败并停止本组，不能放宽原断言或自动追加样本。
- 第 5 批以已保存单 BANK 源码身份/断言为基线；不把 pool 化后的输出当唯一新标准。
- 如公共 owner 协议不能证明安全，保留现有 NativeGeometryPool，公共 Manager 不接管其子分配；不退化为无限持有 GPU 对象。
- 后续修改只回退本批变更，保留其它聊天的模型、地形、云和资源修改；不以旧包覆盖工作区。

## 9. 当前进度与下一次交付

| 批次 | 状态 |
| --- | --- |
| 目标/审核契约/编码计划 | 本轮文档交付 |
| CPU RangeAllocator 与针对性测试 | 已实施并主审验收；正常 CPU 清单已纳入新测试 |
| Manager/backing 与 Backend 记账接点 | CPU/静态及小 BANK 原生生命周期验证通过；尚无普通功能消费者自动启用 |
| Pool / BANK 子分配与绑定准备 | CPU/静态及两个小 BANK 的真实 GPU 功能门禁已通过 |
| 最小真实 GPU 验证 | 单次 9/9 通过并主审验收；预算终态，不追加测试 |
| Nanite 兼容接入 | 主审170项/2个共享场景及唯一真实NV几何/像素/生命周期门禁通过，单BANK功能验收完成 |
| 第二消费者：云计算工作区 | 专用backing/Pool窗口及生命周期已接入；CPU与有限真实GPU功能通过 |
| Nanite 多 BANK/性能/正式产物 | 未开始 |

第1～6批的限定功能已完成：公共模块、Nanite单BANK兼容接入和云计算工作区均有对应CPU及真实GPU证据。后续为第7批Nanite多BANK与独立性能对照；普通Viewer的Native入口/组合场景、TSR、完整场景性能和正式Worker替换仍未因此完成。
