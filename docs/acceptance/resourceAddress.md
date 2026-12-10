# 页面资源基址与相对地址验收

日期：2026-10-28，北京时间。模块 6 的页面环境/资源地址功能通过；完整优先级、每服务器限额和需求调度仍未完成。

## 功能

`src/shared/data/ResourceAddress.ts` 保留原 ResourceRuntimeEnvironment 的 URL facts：pageBaseUrl、pageOrigin、pageProtocol，默认端口规范化、事实一致性和冻结快照。新工程将全局 configure/get/clear 替换为每条 ResourceClient 连接持有不可变 environment；销毁一个连接不改变另一个连接，新代不会读取上一代全局事实。

原生 Viewer 在初始化时把 `document.baseURI` 经 Scene 协议交给 ResourceClient。Worker 不从自身脚本位置猜页面基址。独立使用 ResourceClient 时，可以在 connect 的 options.environment 指定相同结构；没有环境时只接受绝对资源 URL，相对 URL 在请求入口明确失败。

Fetch、远端 image 和缓存 Blob 都在新请求入口解析绝对地址，之后才比较 shareKey/传输字段或计算 native cache identity。相对路径与等价绝对路径共享同一未完成请求和事务缓存。已规范的 prepared 对象直接复用；确需改 URL 时才生成替代记录。帧循环不做环境校验、URL 解析或全局同步。

`getResourceServerKey` 保留 http/https 默认端口、显式端口和 Worker 相对 URL 的 host:port 规则，并明确处理 IPv6 和 data/blob 本地来源；这是后续服务器调度的准备算法，尚未用于限制实际并发。

## 来源与适配

来源为正式 sourceStore 的 ResourceRuntimeEnvironment 和 RequestScheduler。完整原环境规格与原 RequestScheduler 规格已保存 SHA；执行对应为原三组环境行为（第三组改成实例隔离）及原三个 server-key 场景，另补请求入口/共享、IPv6/本地来源和无基址拒绝。

原 RuntimeError 改为 TypeError；全局清除接口不移植为新的全局单例。旧 tests 中的 location fallback 不作为 Worker 页面事实来源。URL 采用标准 URL 解析器；调度器其余限额/priority/cancelAll 规格仍未计通过。

## 测试先行与实际结果

先迁规格对应、实际 Worker/HTTP 页面，再保存缺实现失败：Node 缺 ResourceAddress 导入，浏览器实际 ResourceClient 拒绝尚不存在的 environment。首次图片 fixture 忘记创建 canvas context、后续 Viewer 探针因 `<base>` 改变而使用错误的模块下载地址，均作为测试夹具失败保留；它们不是产品缺陷证据。

| 检查 | 结果 |
| --- | --- |
| Node 单元 | 605/605，新增 7 项，零 skip/todo |
| strict TS | main/render/resource/tests 四环境通过 |
| 普通构建 | 三个隔离入口，62 个产品输入 |
| 真实 HTTP/图像 | `/page/app/tile`、`/other/tile`、2×2 图像按各自页面基址正确读取 |
| 真实缓存 | 相对/绝对输入得到两个独立 Blob、相同 ticketIdentity，一次实际下载、一次写入、后续一次 hit、native lease=0 |
| 真实 Viewer | 从实际 dist/mapzeta.js 创建；原生 SceneWorkerRuntime/资源端执行，一次观察探针确认 document.baseURI 和真实请求路径，NVIDIA 硬件、零 Viewer/页面错误 |
| 回归 | cacheLeases、cacheControl、resourceClient、resourceSharing、imageSharing、loadBudget、frameTasks、普通 Viewer 八项通过 |

实际结果：[results.json](../../artifacts/migration/resourceAddress/browser/2026-10-28T01-33-56-772Z/results.json)。来源/输入输出/命令与可恢复源码见 [provenance.json](../../artifacts/migration/resourceAddress/provenance.json)。

Viewer 观察器只在测试 Worker 中读取真实私有所有者、记录一次证明，没有替换场景实现或给产品添加 debug RPC。独立字节测试启动实际 dist Resource Worker。功能页面不作全分辨率帧率、内存或长尾结论。

## 后续与回退

下一功能继续按原 scheduler 的限额/priority 断言迁移；native 取消后的实际 credit 必须保持到真实任务结束，不能照搬原取消时提前减计数的旧路径。Scene/provider 绑定和实际内容预算随相应内容所有者接入，普通画面仍清屏。

本项 sourceSnapshot 记录实际产品、原规格、测试和三个普通入口输出；恢复同一份 manifest 后重新构建并跑本项及受影响门禁。旧工程只读，未初始化 Git、提交/推送或替换旧正式 Worker。

## 后续每服务器准入

2026-10-28：本页当时仅准备的 server-key 现已由 [每服务器准入功能](serverAdmission.md) 使用并通过真实双服务器检查。其余 priority/retry/需求调度仍未计通过，本页历史来源与结果保持不变。
