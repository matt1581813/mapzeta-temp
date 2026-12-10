# 资源双 Worker 直连与有界发布验收

日期：2026-10-28，北京时间。模块 6 的一个功能切片通过；完整流送、缓存和调度模块仍未完成。

## 功能和所有权

- `src/render/resources/ResourceClient.ts`：Scene Worker 持有专用 MessagePort，直接请求 Resource Worker；主线程不接收或转发资源结果。
- `src/resource/ResourceWorkerRuntime.ts`：执行真实 Fetch、解码和取消，传移 ArrayBuffer/ImageBitmap。默认 native 在途上限 50，来源为原 RequestScheduler；没有把 per-server/priority 能力算作已迁。
- `src/shared/protocol/ResourceProtocol.ts`：协议 v2，ready 明确给出在途上限；旧 bootstrap-only v1 被拒绝。接收入口检查新数据，内部消费已经准备的请求。
- `src/render/pipeline/FramePipeline.ts`：实际帧执行进入/离开发布边界，正常完成传 true，异常传 false。SceneWorkerRuntime 创建和释放真实资源客户端。

普通 fetch 受实际 native 在途和总请求预算约束，不被图像发布队列阻塞。图像与本地解码额外占用 publication 额度，直到结果真正发布或释放；收到结果不会提前腾出额度。两个等待队列使用可直接移除的链节点。

取消立即拒绝调用方 Promise，但已发送请求只有收到实际 RESULT、本地解码只有 native 完成后才归还相应在途额度。未发送请求本地取消，不发子 Worker CANCEL。已排队的 bitmap 取消时立即 close，publication 条目结算后才释放额度。重复、迟到结果不会恢复已取消的所有者。

本地 Blob 解码保留准入、取消与发布流程，但不发送资源 Worker 请求。XML 以文本跨端，在 Scene 接收端解析；不传 DOM。可变字节 body 在请求入口变成不可变 Blob 快照，等待期间修改调用方 bytes 不改变请求，也不 detach 调用方存储。错误保留 name/message/stack/HTTP status/body/headers。

## 测试先行与实际结果

[来源与身份](../../artifacts/migration/resourceClient/provenance.json) 保留原源码 SHA、原规格、产品/夹具/工具身份、缺实现失败和后续失败。原规格对应为 11 项背压/本地解码行为与 2 项发布集成；另加 15 项检查，共 28 项新增测试。

| 命令 | 结果 |
| --- | --- |
| `npm test` | 529/529，零 skip/todo |
| `npm run typecheck` | main/render/resource/tests 四环境 strict 通过 |
| `npm run build` | 三个独立入口，53 个普通可达产品源码 |
| `npm run test:resourceClient` | 真实双 Worker、专用 MessagePort、原生 HTTP/图像、Scene GPU 提交通过 |
| 受影响回归 | Fetch、发布队列、帧任务、cadence、Clock、Camera、帧事务和普通框架八项通过 |

最终真实结果：[results.json](../../artifacts/migration/resourceClient/browser/2026-10-27T22-40-37-555Z/results.json)；[构建身份](../../artifacts/migration/resourceClient/browser/2026-10-27T22-40-37-555Z/testBuildMetadata.json)。页面启动实际 `dist/workers/resourceWorker.js`，不使用测试替身服务。测试 Worker 执行产品 ResourceClient、FramePipeline 与 Backend。

- publication cap=2 时，前两个图像结果被 gate 持有，第三个尚未发送；期间真实 GPU 帧持续提交。开放 gate 后三个图像按 FIFO 发布，零容量拒绝。
- 原生 2×2 PNG 的远端 flipY 和本地原方向像素分别正确；各调用方拥有实际 bitmap。
- 本地成功与立即取消解码的 child 请求增量均为零。取消后真实 native 迟到 bitmap close 一次，width/height 均为零。观察钩子只在测试夹具，仍调用原生方法和对象。
- binary `[1,2,3]`、JSON `{value:7}`、XML root 正确；HTTP 404 body/ETag 保留。慢请求真实到达服务后取消，等待实际 RESULT 归还额度。
- 最终 pending、admissionOutstanding、remoteInFlight、localInFlight 全部为零；40 次成功提交对应 40 个场景帧，非预期 WebGPU/页面错误为零。

保留了初次捕获只读字段错误、fixture 类型错误，以及 local decode 完成后 publication schedule 抛错造成未处理 Promise 的失败；最后一项已修正为连接失败清理，不吞掉真实错误。没有删除不利样本。

## 未完成项和边界

本项不等于模块 6 完整通过：在途共享、缓存/lease/one-way notices、重试、per-server/priority、需求与遮挡舍弃尚待迁移。正常 FramePipeline 已接 begin/end；普通 scheduler 的下一帧 deadline 预测、pending 与暂停清除仍未接入，独立队列 hooks 通过不能代替这项集成。

另有 6 份 uniform 打包/引用/绘制绑定 helper 仍只在独立真实 GPU 消费者中执行。普通画面仍是清屏，尚无 glTF/地球/影像/HDR/TAA 内容；16×16 功能页不作全分辨率 FPS、GC 或长尾结论。

未更改限帧算法，未创建代理、初始化 Git、提交/推送或替换旧正式 Worker。原 PublicationQueue/Fetch 的 provenance 保留历史 SHA 与历史结果，本轮以新的来源记录和回归关联后续修改。回退本轮产品与注册改动后重新构建并跑受影响门禁；文件移除遵守同盘安全回收。

## 后续加载窗口接入

2026-10-28：上述验收时尚未完成的普通帧 deadline/暂停接入，随后已在 [加载预算切片](loadBudget.md) 通过。历史结果与目标 SHA 保留；实际内容预算消费者、缓存和其余调度仍未计通过。

## 后续缓存控制协议

2026-10-28：[缓存控制切片](cacheControl.md) 升级当前资源协议至 v3，并明确拒绝 v2；本页 v2 是原资源客户端验收时的历史身份。当前下载/共享/解码和普通框架已重新通过，历史源码与结果保留。
