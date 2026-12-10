# 普通影像等待队列准入与重排修正

2026-10-31，北京时间。基线：`artifacts/migration/loadTimeRatio/checkpoint/sourceSnapshot/manifest.json`。本项是主屏20层真实Esri试跑发现的功能错误，必须先修正，不能把无影像的高帧率计为有效性能。

## 根因证据

第一轮2560×1440@240Hz/20独立URL影像在60秒内不收敛：地形已就绪、持续新帧，但影像visibleLayers=0。追加原生失败栈后，确认20层全部因`ResourceAdmissionError(priority-capacity)`失败，实际等待队列淘汰104次。

同次栈为`ResourceClient._dropAdmission → _trimRemote → _drain → _enqueue → imagePrepared → UrlTemplateImagerySource.requestImage → ImageryTextureLoader._base/_load`。Loader只按全局native/publication余量启动，未考虑实际host/20个等待名额；可重试的未执行请求淘汰被当成最终影像失败，Collection随后永久失败整层。不是图片服务404、mipmap故障或限帧错误。

证据保留在：

- `artifacts/migration/performance/smoke/2026-10-30T21-36-57-054Z/results.json`：原60s超时。
- `artifacts/migration/performance/smoke/2026-10-30T21-39-51-635Z/results.json`及`failed-samples.json`：实际层状态、完整栈、队列账本。
- `artifacts/migration/imageryAdmission/unit-before-implementation.log`：先加3项直接复现，旧实现3失败；随后补强到7项。

## 四个产品文件

1. `ServerRequestAdmission.ts`只公开当前是否还有业务等待名额，不构造diagnostics。
2. `ResourceClient.ts`提供真实“可等待或可立即执行”的容量查询；0等待仍允许有native/host额度的工作，不改排队优先级/淘汰算法。
3. `UrlTemplateImagerySource.ts`把新地址/标签/URL解析准备和实际请求分开。等待期间复用同一个准备记录，不重复调用用户URL标签函数；实际准入仍使用原共享、缓存、取消与重试入口。原公开requestImage返回类型与行为保持。延迟准入后的source revision检查防止URL/缓存代际变化复活旧请求。
4. `ImageryTextureLoader.ts`在实际请求前检查容量；忙host转回原链表尾部，每次检查数不超过既有jobLimit，避免阻塞其他host或扫描整棵需求树。真正被其他高优先级工作挤出的活跃lease复用原节点重排，清掉对应失败base Promise；投影变体仍共享同一新base。取消/退休不重排，HTTP/解码/GPU真实错误继续终止并报告。

没有提高默认20等待、18/host、4096逻辑请求、native/publication上限或8个GPU准备配额；没有timer重试、逐帧RPC、每帧URL解析、无界native队列或限帧器修改。新分支处理已经复现的容量/所有权状态，稳定空队列不进入新地址准备或遍历。

## 验证

- 1572项Node通过、core及main/render/resource/tests四环境strict通过；7项新增直接测试真实ResourceClient、Source和Loader，只替换故意扣留的外部port及未使用的GPU边界。
- 覆盖等待满仍保留需求、0等待立即执行、真实高优先级淘汰再准入、第二host可执行、真实HTTP503仍失败、两个投影变体共享恢复、淘汰后销毁不复活。第三项用2个来源单独验证FIFO重排，20来源溢出由第一项和真实全屏门禁验证；不将其写成20来源原断言逐字迁移。
- 11组相关浏览器门禁重新执行通过：host准入、priority、queue capacity、retry、URL模板、普通图层、单额度图层、LOD需求、持久缓存、discard准备、双HDR/standard大气/TAA20层组合。
- 正常三入口构建通过，Source/Resource协议仍23/9，计算包未修改。

### 原场景候选试跑

`artifacts/migration/performance/smoke/2026-10-30T21-49-46-974Z/results.json`：同分辨率、同20独立Esri URL、同standard/受光地球/CesiumHDR/Off、SSE2和默认ratio0.5。

| 指标 | 完全就绪静止10s | 移动加载10s |
| --- | --- | --- |
| 平均真实提交FPS | 238.998 | 239.396 |
| p95 / p99帧间隔 | 4.3 / 4.3ms | 4.3 / 4.3ms |
| 最大帧间隔 | 12.5ms | 12.5ms |
| ≥25 / ≥50ms次数 | 0 / 0 | 0 / 0 |
| 帧CPU wall均值 / p99 | .397 / .900ms | .534 / 1.500ms |
| 浏览器实例总CPU，按32逻辑核归一 | 2.44% | 2.58% |
| 整卡GPU均值 | 39.2% | 40.1% |

初始化10096ms，20层全部visible、pendingImages=0、tilesLoaded=true；移动后再次真实收敛。退出texture/buffer/registry/请求全0，未预期错误0。静止每帧texture/bindGroup创建0、presentation view1、commandEncoder1、renderPassEncoder3、compute0、commandBuffer1、submit1；10s内另有一次3个buffer创建，在约第1.9s，来源仍需确认，不能先宣称整个静止窗口无结构分配。

这是短试跑，不是完整性能验收。尚缺Worker堆/GC trace、compositor呈现间隔、观察器开销对照和正式更长组合窗口；不能凭零长尾归因或宣称长停顿消失。原失败样本不删除。

## 后续

继续正式20层完整性能与14模块逐项审计。另需检查主线程任务异常后的DOM输入恢复：当前本地任务error与fatal transport error共享Viewer清理入口，可能拆掉输入监听；这是代码线索，须真实复现后单独修正，不能混在本补丁中声称解决。129层测试保持停止。
