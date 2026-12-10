# 图像在途共享与独立克隆验收

日期：2026-10-28，北京时间。模块 6 的图像共享切片通过，完整缓存/调度仍未完成。

## 已实现功能

Scene Worker 内 `ResourceClient.image({url, shareKey, ...})` 或 `decodeImage(blob, {shareKey, ...})` 可共享一个 canonical ImageBitmap。key 是调用方声明的来源/内容版本身份；网络条件、操作类型以及 flipY/premultiplyAlpha/colorSpaceConversion 必须相同。Blob fetch、远端 IMAGE、本地 DECODE 不互相合并，直接比较准备好的字段，不 JSON/stringify。

各订阅者拥有独立的 native ImageBitmap clone、Promise、id 和取消。共享减少重复下载/解码；独立所有权所需的 clone 保留。本地 canonical 解码及所有 clone 都不发送子 Worker 请求。

clone 重新进入已有 publication/local 准入队列，不绕过上界批量启动。canonical 在发布后开始产生 clone；queued/native clone 各持有一个源 pin。最后订阅者取消不代表 native clone 已停止；只有取消未启动任务或实际 native 完成才归还 pin。最后调用方和最后 pin 都消失后，原图 close 一次。迟到 clone 单独 close，不会交给已取消/销毁的调用方。

## 已定位并修正的配额错误

补查复现了两个失败：取消旧 native 工作后，raw pending 记录仍在，再用它与 `maximumRequests` 比较，会拒绝加入现有请求的调用方，或拒绝已经准入的 clone。失败保留于 [quota-before-fix.log](../../artifacts/migration/imageSharing/quota-before-fix.log)。

现在 `maximumRequests` 计逻辑调用方；ordinary cancelled work 直到实际完成仍占其逻辑记录。共享取消释放调用方，但原有实际 remote/publication/local 额度继续持有到 native 完成。没有第二个 raw 记录计费，也没有放开实际并发。32 次连续共享取消，在 maximumRequests=1/publication=1 下只留下一个真实 native 尾部，不新增 native decode，最后各计数归零。

## 验收结果

源码/原规格/目标 SHA、失败与命令见 [provenance](../../artifacts/migration/imageSharing/provenance.json)。保留原两组核心行为：一个 canonical 给每人独立 clone；不同 key/操作/解码 flags 分离。此前 Blob 两组通过，原 Dedupe 5 组中现在 4 组有对应；最后一组依赖实际 PersistentResourceCache/tickets，仍未计通过。

| 验证 | 结果 |
| --- | --- |
| 单元 | 557/557，零 skip/todo；本轮 15 项图像 + 1 项 Blob 边界补查 |
| 类型 | main/render/resource/tests 四种 strict 环境通过 |
| 正常构建 | 三个独立入口、53 个可达产品输入 |
| 实际浏览器 | 真实 Resource Worker、MessageChannel、PNG、ImageBitmap decode/clone/close、Scene GPU 提交通过 |
| 受影响回归 | Blob 共享、资源直连、发布队列、Fetch、正常 Viewer/Worker 五项通过 |

最终 [results.json](../../artifacts/migration/imageSharing/browser/2026-10-27T23-06-27-563Z/results.json) 与 [构建身份](../../artifacts/migration/imageSharing/browser/2026-10-27T23-06-27-563Z/testBuildMetadata.json)：

- 两个远端图像订阅只请求一次，各像素均为正确 flipY，原图 close=1/宽高归零。
- 两个本地订阅只解码一次 Blob，原生 clone 两次，child 请求增量=0，原方向像素正确。
- 同 key、不同 flipY 各有 canonical，像素方向分别正确，没有重复翻转。
- 在真实 native clone 开始后取消，调用方得到 AbortError，迟到 clone 和 canonical 各 close=1/宽高归零。观察钩子仍调用原生方法、返回原生对象，未插入人工 decode 延迟。
- 最终 pending/ownedRequests/sharedSubscribers/sharedEntries/localInFlight/admissionOutstanding 均为零，6 次提交对应 6 个场景帧，非预期错误零。

## 剩余与回退

实际事务缓存/tickets/lease/one-way notices、per-server/priority/重试/需求舍弃和普通帧 deadline/pending/暂停接入仍待完成。普通画面仍只清屏，未据此宣称 glTF/地球/影像/HDR/TAA 已迁完；小画布不作 FPS/GC/长尾验收。

未修改限帧器、旧工程、正式 Worker 或 Git。回退产品至前一 Blob 共享 provenance 对应版本，撤回图像测试/工具注册，重建并运行相关门禁；文件移除走同盘安全回收。历史测试结果、失败和 SHA 保留为当时快照。

## 后续加载窗口接入

2026-10-28：上述验收时尚未完成的普通帧 deadline/暂停接入，随后已在 [加载预算切片](loadBudget.md) 通过。历史结果与目标 SHA 保留；实际内容预算消费者、缓存和其余调度仍未计通过。
