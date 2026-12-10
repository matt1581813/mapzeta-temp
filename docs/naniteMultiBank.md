# Nanite 两个物理 BANK：功能验收

后续进展：两个不同真实组件共享三BANK、各自驻留配额、容量压力及删除/重开已由独立保存原生证据复核通过，见[共享工作集验收](naniteSharedWorkingSet.md)。下文保留本次单资源两BANK的历史范围与原始结果。

2026-11-15。当前格式化后的源码完成跨两个小物理 BANK 的安装、引用复制和实际绘制，并通过一次独立 NVIDIA 原生门禁。这里的 `NativeGeometryBank` 仍是一个资源的安装 owner；`NativeGeometryPool.banks[n]` 才是一组位置/法线/索引物理 buffer。

## 通过范围

单个现有中国尊 mesh90 组件：root 在 BANK 0，detail 在 BANK 1；两边均有非零前缀，不能靠相同本地地址推断物理身份。数据仍来自原 UE 原生页、HTTP Range、meshopt 和 Resource 地址图，没有 CPU 构造替代几何或改动磁盘格式。

| 项目 | 结果 |
| --- | --- |
| CPU | 相关 185/185，0 failed/skipped；原生 API 替身边界，非 GPU 证明 |
| host 报告检查器 | 3/3，包括错误 BANK、错误 draw、正常值/像素漂移和非零账本的拒绝 |
| 静态 | main/render/resource/tests strict 四项目；三普通入口/536输入；两诊断 Worker 图隔离通过 |
| 实际硬件 | 两个候选/GLB Scene Worker 均为 nvidia/lovelace；Chrome157.0.8103.52 |
| 分辨率 | 物理主显示器2560×1440/240Hz；canvas2560×1440、DPR1；headless硬件路径 |
| 同设备 fixed/多BANK数值 | 位置/法线/索引逐分量精确一致 |
| 保存的旧NV基线 | 47391位置分量、47391法线分量、10500索引全部差0，包含显式 normals 门禁 |
| 原GLB数值 | 最大位置误差0.00012508392333998586m，最低normal dot0.9999791391504514，有向位置三角形集合一致 |
| 原GLB正面/侧面/恢复像素 | 三张最大通道差均0，前景像素323014/228382/323014 |
| LOD | root504 / full3500；透视/正交、取消及恢复断言保留 |
| 跨BANK引用 | 1702条source/target记录，实际复制dispatch为7个256线程workgroup |
| 实际绘制 | 观察原生setVertexBuffer(0)/setIndexBuffer；两BANK均出现，fine draw的count10500/firstIndex6264和两个实际buffer均来自BANK1 |
| 实际资源 | 六个父backing、706032B；每BANK353016B，均受同一Manager预算管理 |
| 六个32帧窗口 | 持续真实新提交；新增buffer/compute/bundle/completion wait均0，账本不增长 |
| 故障与生命周期 | 提交前拒绝、接受后观察者异常、准备中销毁、淘汰/容量等待/重载通过 |
| 最终 | buffer/texture/Registry/请求/Resource metadata/Manager全部0；原生及host错误0 |

原生会话12:32:44.600Z～12:32:53.741Z，约9.14秒，一次浏览器。证据60203607B，小于128MiB；成功冻结336项源码/host身份，运行前后无差异。Node主进程V8总堆上限2048MiB，CPU子进程总堆1024MiB、并发2。

整卡入口/结束GPU为9%/3%，显存1552/1553MiB，只是环境边界采样，不是本功能GPU时间、峰值显存或性能收益。未测FPS/p95/p99/GC/长尾。当前完整CPU的三项既有协议版本失败没有在本批修改或重跑成“通过”。

## 实现与所有权

- `NativeResidencyState.bank[slot]` 是全局slot的物理BANK身份；vertex/index同时在同一BANK分配，两者offset均为BANK本地元素索引。原pin/generation/LRU继续按全局slot工作。
- `NativeGeometryPool.create(backend,vertices,indices,maximumPages,bankCount=1)` 默认路径仍为一个BANK。显式多BANK在创建入口预分配固定数量的三流组，部分失败只退休本次已创建的父资源；仍经同一Backend Manager/Registry/原encoder结算。
- 原位置/法线独立解码及索引数学不变。安装时先锁住真正的flattened来源页，再预留目标。local reference使用目标BANK的一组read_write流；foreign条目在复制后的参数中标记sentinel，不修改Resource输入。
- 新 `nativeReferenceCopy.wgsl` 每行两个u32：来源顶点本地索引、目的页完整页内顶点加目标slot本地基址。按来源BANK分组，只绑定map、source位置/法线、destination位置/法线，共5个storage；source/destination必为不同原生buffer。独立、local、foreign三个阶段处于同一encoder，安装仍只提交一次。
- foreign group的每个新增await后沿原owner/取消检查；临时map进入原temporary清理，来源锁及目的安装/接收锁保留原生命周期。没有queue completion wait、第二队列、RPC或新增帧驱动。
- `retainRanges()` 配套输出预分配的BANK-ID数组，只合并同BANK且索引相邻的span。Set在cut变化时填充非提交槽；RootPrimitive更新该槽原packet的真实positions/indices，保持旧槽和bundleRange身份。共享bundle cache原有逐draw原生身份对照足够，不加字符串签名或清空全缓存。
- fixed仍保留原不可变诊断cut；所有pooled模式继续拒绝单buffer `createCut()`，通过ranges消费。

默认单BANK/fixed不创建foreign pipeline、group或map。已结束的encoder/command buffer仍按WebGPU一次性生命周期创建，本批没有将它们池化复用。

## 容量与明确限制

本轮是显式预创建两组小BANK的功能试验，尚未实现按需增加/缩小BANK。三流每BANK兼容上限仍为32MiB；`NativeGeometryBank.create` 的 `maximumBytes` 继续比较**全部BANK总字节**且保持原32MiB上限，不把它悄悄解释成每BANK预算。扩展到更大共享工作集前需要单独定义资源级与池级预算。

706032B大于原单BANK样本的463956B，因为该夹具故意保留两组固定容量及两份17顶点/21索引前缀来强制跨BANK；这不是压缩或显存节省结论。物理分配、实际使用区间和GPU驱动显存是不同指标。

本批没有实际申请超过128MiB，没有多真实组件的公平调度验证，也没有packed resident、GPU-driven/indirect、普通Viewer/HDR/TAA、玻璃/完整part03/九段或240FPS验收。正式dist未替换。软件BANK映射仍不能访问未绑定buffer。

## 审核、命令和证据

用户要求的Astra xhigh完成独立设计与实施静态审核：没有发现新增产品缺陷；提出的lovelace限定、实际draw BANK身份、旧NV normals三项验收覆盖已在本次新host/Worker补齐，并由原生结果闭合。共享Backend/公共Buffer/Registry/FrameTransaction及旧host/Worker未改。保留全项目已验收的TS可读性整理。

```powershell
node --max-old-space-size=2000 --max-semi-space-size=16 tools/nanite/interop/runNativeResidencyUnit.mjs tools/nanite/interop/nativeMultiBankUnitConfig.json
node --max-old-space-size=2000 --max-semi-space-size=16 tools/typecheck.mjs tools/gpuBuffers/naniteBackingUnitConfig.json
node --max-old-space-size=2000 --max-semi-space-size=16 --test --test-concurrency=1 tools/nanite/interop/assertNativeMultiBankReport.test.mjs
# 原生预算已完成并关闭；下面仅保留已执行命令，不能再执行以追加样本。
node --max-old-space-size=2000 --max-semi-space-size=16 tools/nanite/interop/runNativeMultiBankAcceptance.mjs tools/nanite/interop/webNativeMultiBankConfig.json prepare
node --max-old-space-size=2000 --max-semi-space-size=16 tools/nanite/interop/runNativeMultiBankAcceptance.mjs tools/nanite/interop/webNativeMultiBankConfig.json run
```

首次prepare因host源码清单的旧目录前缀失败，没有prepared manifest/nativeLaunch或浏览器；部分源码产物同盘归档到任务首轮日志目录。修正后成功准备一次并原生一次，未覆盖失败、重跑旧预算或追加GPU。任务revision2记录了准备尝试2次、成功冻结1次、浏览器1次。

证据：`artifacts/migration/naniteMultiBank/`；任务、当前源码快照/差异、Astra审核和全部日志：`.ai/subagents_tasks/2026-11-15/nanite-multi-bank/`。所有旧TERMINAL组保持原样。
