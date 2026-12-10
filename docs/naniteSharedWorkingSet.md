# 两个真实组件的共享驻留工作集

后续进展：[逻辑存储入口](naniteLogicalStorage.md)已隐藏正常调用方的BANK参数；[完整03段](naniteFull03Results.md)保存了146.72 MiB实际驻留证据，但未完成FPS/整段销毁验收。本文仍只记录下述两个组件的原功能范围。

状态：两个真实组件共享驻留池的功能验收通过，以保存的完整原生证据独立复核为依据。两次原生 host 的 FAILED 原记录均保留，未伪装成重新运行通过。正式 Worker 未替换；不是完整场景或性能验收。

## 本轮实现

- 两个真实中国尊组件 `mesh89` / `mesh90`，分别持有自己的 sidecar 内容 SHA、Resource 会话、Scene Set 和几何 BANK；共用 Backend、Manager 与一个固定三个物理 BANK 的池。
- `NativeGeometryPool.capacityBytes` 表示池全部父资源的实际容量；`NativeGeometryBank` 的 pooled `maximumBytes` 表示该资源预留及安装的驻留配额，不再把整个共享池算入每个组件。fixed 模式仍限制完整输出的实际分配。
- `residentBytes` 仅在成功预留/实际退休时增减，包含安装中的占用。配额不足时只能先淘汰该资源自己的未锁 LRU 页；全局物理池不足仍沿用容量事件等待。
- 永久不足的最小转码工作集（目标页、永久 root、真实去重来源页）明确报错；不把无法完成的配额当作暂时容量不足反复等待。
- 修复 Scene 交接缺口：安装完成到 Scene 取得实际 cut/request 引用之间保留 publication pin。首次 prepareFrame 建立引用后才交接；如果需求已改变，未选中的安装也解除交接保护。只在实际安装/初始接管时扫描，不逐帧扫描或检查配置。

## 真实输入与规模

| 项目 | mesh89 | mesh90 |
| --- | ---: | ---: |
| decoded 顶点 | 15,711 | 15,797 |
| decoded 索引 | 21,000 | 21,084 |
| 资源完整驻留配额 | 461,064 B | 463,464 B |
| 本次 fine cut | 3,500 三角形 | 3,500 三角形 |
| 本次 coarse cut | 126 三角形 | 126 三角形 |

上表 cut 先由生产 Camera / NativeLodState 离线核对，随后在新增原生运行中验证。池每个 BANK 为 11,942 顶点 / 16,860 索引，三流合计 354,048 B，三个 BANK / 九个父 buffer 合计 **1,062,144 B**。这是功能测试用小池，不是九段模型的实际显存需求或最终推荐尺寸。

原始 GLB oracle 使用 part03 中 `MZMesh001729` / `MZMesh001730` 的有界 accessor 读取；目录数据离线从只读 UE/raw/meshopt 输入生成，未改旧数据。

## 验证与失败

任务记录：`.ai/subagents_tasks/2026-11-15/nanite-shared-working-set/`。

- 最初 188 项相关 CPU 通过。
- 新增实际 Set/Bank/Pool 回归后，189 项中 1 项失败：另一个 owner 在下一 Scene cut 之前能占走刚安装的 detail。
- 修复后增加“首次绘制前需求已改为 coarse”的解除保护验证，最终 **190/190 通过**。外部 Resource RPC stub 返回真实解析页；Set/LOD/Bank/Pool/Backend/提交事务均执行真实实现，CPU 不代替原生 GPU。
- main/render/resource/tests 四个 strict 工程通过；普通三入口构建验证 536 输入；两个诊断 Worker 图 327 输入，线程依赖隔离通过；八项相关 TS 的格式等价和已启用语法 lint 通过。
- 初始准备成功一次，冻结 335 项源/host，父几何 1,062,144 B；没有覆盖旧门禁。
- 初始原生启动：2026-11-15 13:46:23 UTC，2560×1440 主显示器模式，240 Hz，Chrome 157.0.8103.52。入口整卡 GPU 7%，可用 RAM 约 35.45 GiB；这些是主机环境样本。
- **初始失败原因是夹具直接回传不可 structured-clone 的 GPUAdapterInfo。**仅保存了 HTTP 记录，不能把起始阶段推断为验收通过。修正为四个普通字符串字段后，用户明确授权再增加一轮，进入下面的独立恢复门禁。
- 初始证据位于 `artifacts/migration/naniteSharedWorkingSet/`，保持 TERMINAL failed。新增证据使用独立目录，未重置/覆盖初始 claim、prepared 或结果。

## 授权新增的一轮与保存证据复核

2026-11-15 13:56:32.875Z～13:56:39.433Z，一个浏览器、240秒看门狗内结束，没有继续追加原生测试。候选与原 GLB 两个 Scene Worker 实际均为 **nvidia/lovelace**，canvas 为物理主显示器 **2560×1440**，HDR/AA Off。整卡入口/结束 GPU 为5%/1%，显存1543/1552MiB；入口可用RAM约34.18GiB。这些是环境边界样本，不是平均GPU负载或本场景独占显存。

| 验证项 | 实际结果 |
| --- | --- |
| 同设备 pooled/fixed | 两组件的位置、法线和所选索引逐分量完全一致 |
| 原 GLB 数值 | 各3500三角形有向位置集合一致；最大误差约0.125084毫米；最低normal dot分别0.9999791359/0.9999791392 |
| 组合三视角 PNG | front/side/restored最大通道差均0；独立Pillow重新解码保存PNG仍全像素一致 |
| 父资源 | 全程9个/1,062,144B，受同一Manager预算管理；组件配额分别461,064/463,464B |
| 压力等待 | 本次mesh89先装入fine、mesh90保留504三角形完整root fallback并等待；不将该顺序宣称为通用公平保证 |
| 删除与重开 | 删除mesh89后其占用0，Resource只余mesh90一个entry；mesh90无需重新下载等待页即恢复fine；重开mesh89后entries回到2 |
| 需求轮转 | mesh90转coarse后，容量事件自动淘汰其detail，mesh89接管同一BANK/范围，slot0代际2→3；不新增下载请求 |
| root与恢复 | 两个root GPU逻辑字节SHA始终不变，轮转前后root物理身份不变；解除pressure后两个fine完整恢复 |
| 稳定窗口 | 7×32实际新提交；新增buffer/compute/bundle/completion wait/资源请求均0，LOD扫描次数和驻留字节不增长 |
| 最终 | 两个Worker场景分别buffer/texture/Registry/请求/Resource metadata/Manager全部0，无非预期WebGPU错误 |

新增运行的原始 host 仍记录 **FAILED**：最后错误地要求显式 `evictUnusedPages()` 必须返回1。实际上在它执行前，coarse cut结算已解除detail引用，原容量事件唤醒等待资源并通过LRU回收该detail，所以显式调用正确返回0。

对应源码链为 `NativeGeometrySet._settle → NativeGeometryBank.releaseRanges → NativeGeometryPool.unpin/_changed/_notify → NativeGeometrySet._resumeInstallation/_installReady → NativeGeometryBank.install → NativeGeometryPool.reserve/release → 原owner.retireNativePage`。不修改产品来满足错误的回调顺序假设。

检查器现同时要求：旧detail确实退场、旧资源驻留回到root、等待资源恢复完整配额、接管相同物理BANK与范围、同slot时新代际递增、两个root身份保留、请求数不增加。不是简单删除断言或盲目接受0。

复核保存于 `.ai/subagents_tasks/2026-11-15/nanite-shared-working-set/recovery01/savedEvidenceAudit.json`：335项冻结源/host中仅该检查器在原生之后改变，17项保存的输入/编译输出全部SHA一致；原始FAILED报告SHA保持一致。3项主机测试通过，其中12种破坏性变异全部被拒绝，初始不完整原生证据仍被拒绝。独立复核没有启动浏览器、提交GPU命令或覆盖旧结果。

原生证据 `artifacts/migration/naniteSharedWorkingSetRecovery01/` 约39.53MiB，低于128MiB。初始与新增原生额度都已终态，不再追加样本。

## 边界与后续

共享 Backend/Buffer/Registry/FrameTransaction、WGSL、坐标精度及 Reverse-Z 未修改。Worker 仍独占 Scene/Camera/LOD/GPU/rAF/submit，Resource 数据直连 Scene，main 不执行 GPU 工作。

尚未完成：按需增减物理 BANK、packed resident、GPU-driven、普通 Viewer/HDR/TAA 接入、玻璃与完整九段 240 FPS。没有本轮FPS/p95/p99/长尾/逐帧GPU耗时或上传暂存峰值的采样；已知精确内存数字仅是Manager父资源账本，不能代替所有GPU占用。当前没有新增性能长测、100/129影像层测试或正式产物替换。完整仓库CPU的三个既有协议版本失败本轮没有处理，也没有把相关190项通过写成全仓通过。

回滚使用任务 `baseline/` 和 `baseline.json` 对应的当前排版版本，逐文件核对候选 SHA 后反向应用差异；不整库恢复、不删除新证据或覆盖并行工作。
