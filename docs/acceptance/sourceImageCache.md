# 缓存图片字节消费前置功能验收

后续状态：本页保留前置切片验收时的边界；普通 Viewer / GPU 消费已在 [持久缓存接入](imageryPersistentCache.md) 验收，当前协议 Scene v13 / Resource v9。下文 1238 和未接入事项是当时身份，不覆盖后续结果。

2026-10-29。模块 6/10 的 **Blob → 原生 bitmap → 显式交付字节租约** 前置功能通过；普通 Viewer 缓存配置、来源绑定、GPU fence 和匹配图层刷新尚未接入，完整目标继续。

## 实现

- `src/render/globe/imagery/SourceImageCache.ts` 复用实际 CacheBinding 和 ResourceClient，保留 requestImage 的 ImageBitmap 结果及取消/priority；不拥有 Fetch、IDB、GPU 或帧循环。
- 下载后的字节由既有绑定共享。只有真实 tracked receipt 代际可用于共享解码 key；identity 不代表 current=true。
- 解码成功不触发 accept。`takeBytes(bitmap)` 将真实字节租约转交给后续 GPU 消费者，消费者必须在实际 GPU 边界 fresh current 后 accept，最终 release。
- 解码失败先 reject 旧字节，再在原有限 retry budget 中申请新身份。取消待定用户 retry 不等待该 Promise；迟到拒绝仍被观察。
- 取消不能假装原生 createImageBitmap 已完成：字节租约及时释放，native decode credit 保留到实际完成；迟到 bitmap 由现有 ResourceClient 关闭。
- 无 tracked receipt 的禁用/回退路径不生成额外收据、不中转 current/accept/release，不在 source map 持有 Blob/bitmap。
- source 只拥有未转交字节和 pending 请求；成功调用者仍负责关闭 bitmap。已转交 GPU 消费的租约由其实际 owner 释放。
- `ResourceClient.decodeImagePrepared` 接受已由源捕获的稳定 decoder flags，复用同一解码/共享/发布路径，不重复检查内部参数。

所有取消判断在真实异步完成/重试边界，没有进入渲染帧循环。已去掉了可由“destroy 必定中止所有 pending controller”契约保证的重复 source-closed 检查。

## 验证

先建立了原 source/cache 参考和普通 Viewer 门禁，保留缺少 scene.resourceCache API 的真实失败。再建立 7 项源消费单元，保留缺实现 import 失败后迁入实现。

| 验证 | 实际结果 |
| --- | --- |
| 新 Node | 7/7：未提前 accept、fresh current、untracked 零收据/零通知、解码重试、native 取消、待定 retry 取消、未转交字节销毁 |
| 全套 Node | **1238/1238**，零失败、零跳过 |
| TypeScript | main/render/resource/tests 四环境 strict 通过 |
| 构建 | 三入口、136 普通产品输入；新 SourceImageCache 本身仍只从单元/独立真实 Worker 可达，普通 Viewer 调用链待接 |
| 真实原生入口 | 正式 Resource Worker、原生 HTTP/IndexedDB/Blob/createImageBitmap；native=1、publication=1，source-built consumer |
| 冷写入/磁盘命中 | red.png 实际只请求 **1 次**；cold/hit/stale 三个独立消费，后两次从持久层返回，hits=2；cold/hit/retry 的三个已解码样本真实像素均 `[255,0,0,255]` |
| 清理 fence | 解码后 clear，尚未消费的字节 current=false，entries/bytes=0；未伪造逻辑刷新 |
| 真正损坏图片重试 | 首次 HTTP 返回损坏 PNG，原生解码失败；旧租约释放后重新请求，retry.png 实际 **2 次**，第二次正确像素并写入 |
| native 取消 | 扣留真实 native bitmap 的完成交付；取消后 leases=0、localInFlight=1；放行后真实迟到 bitmap.width=0，credit 归零 |
| 退出 | cache pending/lease/owner/current、资源 pending/remote/local/owned/publication/shared/server 均为 0；零页面错误 |

真实结果：`artifacts/migration/imageryPersistentCache/sourceBrowser/2026-10-29T03-50-48-690Z/results.json`。实际 decoder 读取像素仅用于验证该函数的 bitmap 数据合同，**不是 GPU 场景画面或性能证据**。

初次原生夹具使用 HTTP `Cache-Control:no-cache`，造成旧缓存按原语义立即过期并重新请求。保留失败，改为本测试原本需要的 fresh 响应 `public,max-age=3600`；请求仍使用 `cache:no-store` 排除浏览器 HTTP 缓存冒充 IDB hit。没有改产品 freshness。另保留测试状态断言导致的 TS 过度 narrowing 失败；异步 native 计数改为普通断言函数，未放宽数值要求。

## 仍须完成

1. Viewer/resourceCache config、main handle 与 Scene 直接控制协议。
2. 来源注册/绑定顺序、sourceId 匹配失效、普通 Geographic/Mercator 图层刷新。
3. UrlTemplateImagerySource 和 ImageryTextureLoader 真实采用此消费者；GPU 资源准备后的 current/accept/release、stale 自动重新请求、真正迟到提交/销毁。
4. 上述普通入口端到端门禁，以及受影响地球/影像/相机/资源回归和完整检查点。
5. discard/严格遮挡舍弃、大气、双 HDR、TAA 与实际分辨率20层性能。

当前完整检查点仍为 imageryLod 的 697 SHA/42组；本前置功能另保留源码 overlay 和证据，不把它算作普通图层持久缓存已完成。129层保持停止，旧工程只读，未替换正式 Worker、初始化 Git、提交推送或删除文件。
