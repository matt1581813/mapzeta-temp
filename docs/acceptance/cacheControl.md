# 资源缓存直连控制验收

日期：2026-10-28，北京时间。模块 6 的缓存控制功能通过；Blob 租约、单向接受/释放、Scene 图层绑定和完整调度尚待迁移。

## 已实现

- `src/render/resources/CacheClient.ts`：Scene 侧分区控制。通过 `ResourceClient.openCache({applicationId, partitionId})` 打开，提供 configure、registerSource、configureSource、invalidate、clear、checkForUpdates、getStats 和可等待的 destroy。
- `src/resource/cache/CacheService.ts`：Resource Worker 内唯一分区所有者，调用已验收的 ResourceBlobCache / IndexedBlobStore。初始化实际等待 getStats 打开数据库，失败不返回 ready。
- `src/shared/data/CacheData.ts` / `CacheConfiguration.ts`：纯数据合同和入口捕获。render/shared 不导入 native 存储实现；稳定帧不检查缓存配置、不查询统计。
- `src/shared/protocol/CacheProtocol.ts`：请求关联、提交后注册/失效事件、结果接收校验。资源协议升级为 v3；旧 v2 握手明确拒绝。普通 Viewer 使用共享常量，三处原测试调用随协议更新。

控制调用共用 ResourceClient 的默认 4096 个逻辑请求上界和 Resource Worker 默认 50 个真实任务上界，没有额外无界控制队列，不占图像发布额度。销毁只退休当前缓存分区；后续初始化获得不同 ID，旧 ID 不能访问新分区，旧事件不能通知新连接。

注册仅传 sourceId/authPartition/contentRevision/policy。原 caller 对象在 Scene 端关联 requestId，Provider 和函数不跨线；`sourceRegistered(original, record)` 先于同次 revision invalidated，且先于注册 Promise 完成。clear 保持原语义：提交物理 fence，不产生逻辑刷新事件。跨连接 BroadcastChannel 失效由真实资源端接收后直发 Scene。

## 测试先行与修正

先保留完整原 `SceneWorkerResourceCacheSpec.js` 和 SHA，再迁控制入口/页面。原 per-source policy 一组测试体原样执行；注册与 CAS 只验其控制层对应，原 Scene 的绑定/图层 reload、Blob lease 断言仍记录为未迁，未删除它们来宣称整个原规格通过。

缺实现失败见 `artifacts/migration/cacheControl/unit-before-implementation.log`、`browser-before-implementation.log`：实际缺 CacheClient / CacheProtocol 导入。

补充失败注入复现了一个 native 资源泄漏：IndexedDB 打开成功、初始 control 事务失败时，ResourceBlobCache 尚未把局部 store 交给 `_store`，外层 destroy 无法关闭已打开连接。最小修正是在 `_createStore` 的初始 control 失败边界关闭该局部 store 后重新抛原错误。失败样本与通过样本均保留；没有增加帧循环检查或吞掉原错误。

## 验收结果

| 检查 | 结果 |
| --- | --- |
| Node 单元 | 585/585，新增 12 项控制/协议测试，零 skip/todo |
| 四环境 strict TS | main/render/resource/tests 全部通过 |
| 普通构建 | 三个隔离入口，60 份可达产品输入；缓存底层已接入普通资源 Worker |
| 真实 Worker 控制 | 9/9；Scene 测试端禁止本地 IDB，资源端使用原生 IDB |
| 注册/销毁压力 | 100 轮后 pending、registrations、remoteInFlight、publication outstanding 全零 |
| 失败与恢复 | 实际 open 失败后同通道可重开；首次事务失败后实际 close 一次、重开成功 |
| 受影响回归 | resourceClient、resourceSharing、imageSharing、loadBudget、resourceBlobCache（24/24）、普通 Viewer 全通过 |

通过的真实结果：[results.json](../../artifacts/migration/cacheControl/browser/2026-10-28T00-42-26-607Z/results.json)。泄漏失败：[results.json](../../artifacts/migration/cacheControl/browser/2026-10-28T00-42-03-820Z/results.json)。来源、命令、输出身份和可恢复源码见 [provenance.json](../../artifacts/migration/cacheControl/provenance.json)。

本轮没有重跑只改类型归属的 32 MiB 存储压力长例；原底层压力证据保留，HTTP 缓存 24 项和 native 打开/关闭路径已实际回归。功能页不测全场景 FPS、GPU 占用、GC 或长尾。普通画面仍清屏，不能作全引擎验收。

## 未完成与回退

下一项是缓存 Blob 的成对租约与 current fence、一次性单向 ACCEPT/RELEASE，以及实际取消、共享、过代失效。Scene 内容尚无 provider/图层所有者，其绑定与匹配刷新在对应内容功能验收。资源调度的 per-server、priority、retry、需求舍弃及内容预算仍未完成。

本项完整源码/测试/三个普通入口输出存于 sourceSnapshot。回退使用 manifest 中的路径与 SHA 恢复该检查点，再构建和运行受影响门禁；不能只把一端改回 v2。旧 Cesium 工程未修改，未初始化 Git、提交/推送或替换旧正式 Worker。

## 后续字节功能与协议

2026-10-28：[Blob 租约功能](cacheLeases.md) 已接入真实 byte/current/one-way notices，协议因此升级为 v4 并拒绝 v3。上文 v3、585/9 的结果和快照是控制切片独立验收时身份；当前控制 9 项与 HTTP 缓存 24 项已在 v4 回归通过，历史结果保持不变。Scene/provider 内容绑定仍未完成。
