# 普通影像持久缓存验收

2026-10-29，北京时间。模块 2/6/10 的普通 Viewer 缓存配置、来源绑定、GPU 消费和匹配刷新切片通过；完整迁移继续。

> 2026-11-06 更正：本记录描述的 `source.persistentCache` 字段和按来源 id 的控制方法已由[资源缓存策略](../design/resourceCachePolicy.md)取代：改为 `viewer.resourceCache.createCachePolicy()` 返回句柄，资源通过 `cache` 引用该句柄，原 HTTP 缓存字段改名 `httpCache`。以下内容保留为当时的验收证据，新接口的浏览器冷/热验收尚未运行。

## 已实现

| 所有者 | 职责 |
| --- | --- |
| `main/ResourceCacheHandle` | 显式 configure、configureSource、invalidate、clear、checkForUpdates、getStats；主线程只传配置和小结果 |
| `shared/protocol/SceneCacheProtocol` | 有类型的配置、控制动作和对应结果；仅接口及消息入口校验，内部转发不重复检查 |
| `render/resources/SceneResourceCache` | Viewer 生命周期内的分区连接、来源注册与绑定、按真实来源身份传播已提交失效 |
| `UrlTemplateImagerySource` / `SourceImageCache` | 沿现有直连资源通道借用 Blob、调度原生解码并显式交出字节租约，保持 ImageBitmap 返回合同 |
| `ImageryTextureLoader` | 共享源等待同一次真实注册；上传、mipmap/重投影、数组资源准备完成后 fresh current，再 accept；最后准备任务结束后 release |
| `ImageryLayerCollection` | 失效时重新建立实际需求；旧已发布纹理保留到真实替代。未消费字节的 current=false 转成受既有限额约束的新请求，不永久标记图层失败 |

Geographic（经纬度）与 Web Mercator 均走上述真实链路；同一普通地球也验证两种投影混合。rectangle 继续使用弧度，投影不改变缓存分区或字节身份语义。

没有 Viewer.resourceCache 时不打开分区；仍提供显式控制句柄，其调用清楚报错。配置了 source.persistentCache 却没有 Viewer 分区时，图层 readiness 失败且不发 HTTP 请求，Scene 持续提交。persistentCache 和原 HTTP RequestCache 字段 cache 是两个独立选项。

## 保留原语义

- 来源注册提交后才安装本地绑定；同次 sourceRegistered 先于 revision invalidated 和注册 Promise 完成。原 Provider、函数和原生 GPU 对象不经过主线程。
- invalidate / 成功改变 revision 的 checkForUpdates 刷新匹配来源。其他来源继续使用现有图像；失败 CAS 不刷新。
- configure / configureSource 只更新持久化策略；不隐式重载当前画面。策略对后续新需求生效。
- clear 是物理清理和字节 fence；不触发已发布图层重载。GPU 准备中的旧字节仍必须 fresh current，不能把以前的 true 跨异步步骤复用。
- 解码不等于 accept。无 tracked receipt 的 disabled/fallback 路径不生成额外租约及 current/accept/release 通知。
- source、layer、Globe 和 Viewer 退出均由实际所有者释放。已发布 draw 的纹理持有期和未完成 native 准备分别结算；不依赖 GC 回收租约。

仍使用现有 Scene GPU owner、资源调度/发布容量、Surface pass 和持续新帧；没有新增 Worker、GPU pass、主线程数据往返、补帧计时器、GPU-idle 等待或无界驻留。Scene 协议升级 **v13**，拒绝 v12；Resource 保持 **v9**，三入口成套构建。

## 测试与实际结果

先冻结正式源中的 PersistentCache、Resource、ImageryLayer 及完整原管理器规格，保留普通入口缺 API 的失败。原注册/失效/clear/消费语义按新所有权接线，未声称逐字迁完全部原 SceneWorkerResourceCacheSpec。来源和失败记录均保留。

| 验证 | 结果 |
| --- | --- |
| Node | **1247/1247**，零失败/跳过；新增 9 项配置、控制/结果、版本、缓存与投影身份检查 |
| strict TS | main/render/resource/tests 四环境通过 |
| 普通构建 | 三入口、**140** 产品输入，Scene v13 / Resource v9 |
| 相关浏览器 | **47 组**有效证据；本候选源码执行 36 组，11 组逐一核对全部现存输入/输出 SHA 后复用 |
| 两投影普通 Viewer | 冷写入、销毁/重建后的真实 IDB hit（无 HTTP 增量）、匹配来源刷新与 RGBA、clear 保持画面/持续出帧、disabled 新需求不写入、恢复策略后的新需求写入、三种 revision CAS 结果均通过 |
| 混合投影 | 同一 Globe 的 Geographic/Mercator 图层实际 source-over 像素为 `[0,96,160,255]`，移除后回到 `[0,128,128,255]`（允许原门禁的 ±2 量化误差） |
| GPU 等待期间 clear | 两投影都在真实 mipmap handle 准备后扣留完成交付：writes=0、真实 lease=1；clear 后放行旧任务，重新请求并发布绿色，每次 **196608/196608** 像素匹配 |
| GPU 等待期间删除 | 两投影实际已借出字节，再删除来源：迟到结果交付前 leases=0；放行后完整退休，同设备重建恢复红色，均 **196608/196608** 像素匹配 |
| 稳定资源及退出 | native gate 的各 30 个稳定帧无 buffer/texture/bind group 增长；最终 GPU registry/buffer/texture、字节租约及请求/发布账本全零，实际帧数与 submit 数一致 |
| 错误 | 普通及 native 两路径零非预期 WebGPU/页面/图层错误；未配置分区的预期失败通过公共 Promise/状态暴露，Scene 仍出新帧 |

普通结果：`artifacts/migration/imageryPersistentCache/browser/2026-10-29T04-57-19-523Z/results.json`。

GPU 持有期结果：`artifacts/migration/imageryPersistentCache/gpuBrowser/2026-10-29T04-57-24-882Z/results.json`。

GPU 测试只推迟真实 mipmap 准备结果的交付；原准备/编码/纹理和资源 Worker 未被替换，像素由实际 OffscreenCanvas compositor 截图取得。native/publication 各为 1。功能画布 512×384；这不是全分辨率 FPS、GPU 占用或 GC/长尾验收。

## 保留的失败与校正

- 缺少普通 scene.resourceCache 的原始失败，以及新协议缺实现失败。
- strict 暴露 Viewer optional 字段及测试联合类型使用错误；7 项最早测试未注册到完整测试表，随后正式注册并补到 9 项，完整套件计数以 1247 为准。
- GPU 夹具首次在远景球体上要求全部画布为绿色，实际球体已绿而周围为天空。保留截图，改用近景完整地表覆盖；未改变产品或放宽全像素断言。
- 策略测试最初错误假设 configureSource 会自动重载。核对冻结原语义后，显式销毁/重建产生新需求，再验证 disabled 不写、enabled 写入，保留失败。
- 未配置分区用例最初把图层失败当成 Viewer 全局错误；实际错误由图层 Promise/状态承担。校正为图层 failed、正确 Promise 原因、零全局错误和持续提交；失败保存后仅补跑变化门禁。
- 早先固定 120 ms cadence 窗口的不利样本仍保留。本轮门禁通过不能证明其原事件已修复，未无 trace 归因 GC 或机器抖动。

## 检查点、回退及未完成

可恢复源码、相对于 imageryLod 基线的差异、三入口身份、47 组证据及未执行回滚步骤保存到 `artifacts/migration/imageryPersistentCache/checkpoint/`。按 manifest SHA 保留后续改动，再成套恢复配置/协议/源码并构建，不单独倒退一端。

继续 tileDiscardPolicy、严格可证明完全遮挡的下层舍弃、其余加载/FrameGraph 边界、大气/天体、双 HDR、TAA 与实际主屏分辨率 20 层初始化/完全就绪静止/移动加载性能。完整 14 模块尚未整项通过；129 层保持停止。旧工程只读，未替换其正式 Worker，未初始化 Git、提交推送或删除文件。
