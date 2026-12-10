# 等待队列容量与优先级淘汰验收

日期：2026-10-28，北京时间。模块 6 的独立容量功能通过；自动重试、实际内容需求舍弃及完整模块仍未完成。

## 功能与原断言

`ResourceClient.connect(port, {scheduling: {maximumQueuedRequests: 20}})` 设置等待 native 执行的业务队列容量，默认 20。`configureScheduling` 可在配置变更时更新；0 表示不允许等待，空闲槽中可立即执行的任务仍正常发送。排队业务共享该容量，系统缓存控制不计入业务容量，仍服从已有逻辑请求/native 上界。

- 日常溢出保留更高优先级工作，淘汰最差数值；同数值淘汰最新 id，保留原先 FIFO。
- 先发送具备 native/服务器额度的任务，再裁剪剩余等待者。某个饱和服务器填满等待队列，不会误拒另一个可立即发送的服务器。
- **显式缩容保留原 Cesium 特殊行为**：原 `priorityHeapLength` setter 从最优先端 pop，原 1→3→2 测试明确断言最先 priority=0 的请求被取消。因此本次缩容也先移除最优先项；未擅自改掉该核心断言。常规溢出仍淘汰最差项。
- 新接口始终返回操作句柄；初始拒绝/被替换/缩容均以本地 `ResourceAdmissionError` 拒绝 Promise。`retryable=true`，reason 分别是 `priority-capacity` 或 `queue-resized`。这映射原新请求返回 undefined、旧请求取消的语义，未伪造 HTTP 或解码失败。
- 这是待执行 native 工作的容量；图像等待 publication 准入的 FIFO、普通逻辑请求、cache 字节/租约及实际 native 上界仍独立存在，不能称整个链路总共只有 20 项。

原完整 RequestSchedulerSpec 和正式 sourceStore 源码按 SHA 保存到本项 artifacts。上个已通过的基线保留在 requestPriority/sourceSnapshot；本项保留缺产品文件的 Node 失败和旧产品不淘汰、最终触发看门狗的真实浏览器失败。未删除断言或放宽期望。

## 实现与开销

`ServerRequestAdmission` 在原 host min-heap / ready-host heap 基础上增加等待业务 max-heap；索引存在实际 Pending 记录中。新增、删除和优先级更新只修复对应路径，不扫描所有饱和 host；不创建每次 heap 操作的 wrapper。显式缩容复制并排序一次，只发生在配置入口。

`ResourceClient` 统一迭代执行 dispatch → trim → publication 补位。淘汰只结算本地等待者；不发子 Worker CANCEL，不释放不存在的 native credit。共享 canonical 的所有订阅者收到同一个实际失败。已发送任务取消后仍等真实 RESULT，既有 native/server 额度合同保留。连续图像淘汰/补位不用递归、timer 或每帧队列检查。

`diagnostics.serverAdmission` 新增 maximumQueuedRequests、queuedBusiness、queueDrops。计数是实际被移除的 native 等待工作数，不是共享 caller 数；只有显式查询才生成诊断快照。

## 验收结果

| 检查 | 结果 |
| --- | --- |
| Node 单元 | 636/636，新增 8 项；零 skip/todo |
| strict TS | main/render/resource/tests 四环境通过 |
| 普通构建 | 三个隔离入口，65 个产品输入 |
| 容量合同 | 默认 20；低优先级拒绝、高优先级替换、相同优先级 FIFO；原 1→3→2 缩容断言 |
| 生命周期 | 0 容量、独立 ready host、控制请求免业务容量、priority 双向更新与取消、共享失败 |
| 连续淘汰 | 1000 个真实产品图像请求依次退出；无栈溢出、无 native 发送；pending/owner/publication/server 账本归零 |
| 真实 Worker/HTTP | 高优先级先发，19 项 medium FIFO；被拒 low 仅在手动重新请求后访问 HTTP；缩容后只有 third/fourth 发出 |
| 最终状态 | queueDrops=5，pending/remote/owner/server queued/groups 全零；零页面错误 |
| 受影响回归 | requestPriority、serverAdmission、cacheLeases、cacheControl、resourceClient、resourceSharing、imageSharing、resourceAddress、loadBudget、普通 Viewer 十项通过 |

本项真实结果：[results.json](../../artifacts/migration/requestQueueCapacity/browser/2026-10-28T02-42-06-897Z/results.json)。命令、回归路径和完整可恢复身份见 [provenance.json](../../artifacts/migration/requestQueueCapacity/provenance.json)。

## 剩余工作与回退

手动重新请求成功只证明容量恢复，**不算自动重试验收**。后续继续原 Resource retry、无需求/过时 LOD 舍弃和实际内容预算；没有真实内容所有者之前不把 Scene/provider 绑定算通过。普通 Viewer 仍清屏，模型/地球/影像/HDR/TAA 未迁完；本次未采集整场景帧率、CPU/GPU、内存或 GC，129 层场景保持停止。

本项 sourceSnapshot 保存当前 src/tests/tools、真实构建输出和来源/结果身份；按其 manifest 恢复后重建并重跑验收。旧工程未修改，未初始化 Git、提交/推送或替换旧正式 Worker。
