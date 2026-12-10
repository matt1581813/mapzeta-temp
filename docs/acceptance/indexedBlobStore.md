# 原生 IndexedDB Blob 存储验收

日期：2026-10-28，北京时间。模块 6 的独立存储底层通过；完整 HTTP 缓存、直连控制协议和 Scene 绑定仍未完成。

## 实现与边界

`src/resource/cache/IndexedBlobStore.ts` 负责资源侧的原生事务存储：全局策略/source/键代际、Blob 与独立 metadata、同事务读取/写入证明、失效物理清理、固定过期、访问记账、配额及稳定 LRU。它不拥有 Fetch、Scene、provider、GPU；尚未接入普通 ResourceWorkerRuntime 缓存操作，因此不会在 Scene Worker 打开 IndexedDB。

默认首次 disabled，显式启用后默认最多 64 MiB、4096 项，TTL=24h。写入替换不重复计算旧字节；超额时先过期后 LRU，主键顺序处理同时间 ties。策略缩容在下次写入执行，保留原合同。TTL 缩短永久收紧已存 expiry，后续延长不能复活过期内容。

源权限 identity、control/source/policy/key epochs 在原生事务里一起比较，不能把前一次 current(ticket) 当作后一次的有效性。Blob/access 写入局部串行，fresh validity/invalidate 仍可越过尚未提交的排队写。取消只终止自己的写事务；失败前驱不会毒化后续写。

## 原测试保留与实际结果

使用固定 **Jasmine Core 7.0.2** 在原生资源测试 Worker 中运行原规格。它仅为测试依赖，不进入三个正常产品入口。两个冻结 fixture 只改了一行产品 import，原断言、mock 边界、用例、32 MiB/2048 项容量均保留；没有重写一个测试用存储替身。

[provenance](../../artifacts/migration/indexedBlobStore/provenance.json) 与 [原规格身份](../../artifacts/migration/indexedBlobStore/originalTests.json) 记录来源、适配和全部目标。

- 18 项原事务规格：固定 expiry/跨连接、并行原生读/fence、过时写舍弃、批次不复用旧事务、串行写公平性、触摸恢复、bulk metadata stats、TTL、容量/并发、源/键失效、revision CAS、取消和权限竞态。
- 5 项原可靠性规格：真实 versionchange/未知新 schema、open-close、blocked late success、活动事务取消无半写、32 MiB 容量/缩容/clear。
- 补 1 项真实 schema-1 兼容：早期 source 记录缺 policyEpoch 时应按 0 处理。最初复现了 undefined 和 NaN 两项失败，已恢复原实现的默认值，保留失败。

最终 [results.json](../../artifacts/migration/indexedBlobStore/browser/2026-10-27T23-33-03-991Z/results.json)：**24/24**，无 pending/skip、suite/page 错误。原容量场景逐个写入 2080 个 16 KiB Blob，保持 2048 项/32 MiB；缩至 128 项/2 MiB 后物理 clear=128，最终 usage=0。该次写入约 23.55s，缩容写约 382.4ms，clear 约 48.1ms；这是资源存储压力功能测试，不是帧耗时或场景加载结论。较早 23 项通过样本及 schema 失败均保留。

`npm test` 仍为 **573/573**；四种 strict TS 环境通过；三个正常入口仍为 54 个可达输入，Jasmine 不在产品图中；普通 Viewer/双 Worker/WebGPU 框架回归通过。新 store 是第 7 份尚未接入普通消费链的独立产品 helper，另六份 uniform/draw helper 已有各自 GPU 验收。

## 剩余与可恢复记录

下一步是 HTTP freshness/304/no-store/no-cache、下载结果的接受后写入、实际 tickets/lease、one-way ACCEPT/RELEASE、Scene/provider 失效和 BroadcastChannel。存储通过不等于缓存模块完整通过；未计完整内容/FPS/GC/长尾。

本项开始额外保留 [可恢复源码/测试产物快照](../../artifacts/migration/indexedBlobStore/sourceSnapshot/manifest.json)：包含当前产品源码、实际独立 Worker bundle、原规格与测试框架输入。快照也包含尚未接入的组件，不提升其验收状态。历史只有 SHA 的记录仍是历史身份，不虚称现在补齐了所有旧源文件。

回退前对比本地修改，按快照恢复明确文件并重新构建/验收；需移除文件时使用同盘安全回收。没有更改旧工程、正式 Worker、Git 或外部服务。
