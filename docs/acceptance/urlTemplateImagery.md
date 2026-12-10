# URL 模板影像来源验收

日期：2026-10-29，北京时间。模块 10 的 Worker URL 来源与请求生命周期切片通过；普通地球影像、完整模块和首版仍在迁移。

## 实际实现

`src/render/globe/imagery/UrlTemplateImagerySource.ts` 由同一 Scene 的现有 ResourceClient 创建，不新增 Worker、调度器或资源通道。支持 Geographic/WebMercator、17 个内置标签、子域名、XYZ/reverse/零填充、度/投影范围、宽高、自定义 Worker-local 标签和真正的模块工厂导入。

静态 query/template、headers、decode/retry 配置在创建时捕获；URL 只在创建/变更时解析，稳定请求不再 parse 模板。重复标签仍按原行为逐次调用 callback、最终用最后一次值替换全部相同位置；built-in 优先，未知标签保留，替换值编码。原 Resource 的重复 query 参数和编码行为保留。

`requestImage` 复用真实客户端的限额、优先级、下载/解码共享、有限重试、独立 bitmap clone 和发布。新增内部 `ResourceClient.imagePrepared` 接受已准备的输入；原 public `image` 仍在入口校验，再调用同一实现。绝对 URL 为共享 key，现有共享层仍比较实际 transport/decoder/retry 配置。

Source 只拥有自己的订阅。URL 更新或销毁不会取消另一来源的共享订阅；迟到 native 结果按原额度退出。子操作完成与 Source Promise 交付之间仍可能发生 URL 更新：结果交付时检查实际 source revision/closed，关闭旧 bitmap 并拒绝。检查只在异步图片结果到达时执行，帧循环无轮询、配置复查或字符串视角 key。

`credit` 目前是字符串元数据，尚无 Credit UI；minimum/maximum 是覆盖元数据，rectangle 不改变瓦片编号。完整 tile discard policy、来源 IDB 绑定、picking/Cesium Resource 接口和 main 图层句柄仍未迁入，不能称整个 provider 或普通地图完成。协议保持 Scene v11 / Resource v9。

## 原始来源与测试先行

实现前已冻结正式 sourceStore 的 UrlTemplateImageryProvider、ImageryProvider、SceneWorkerSceneDescriptor 及原 provider spec。主要 provider SHA 为 `9d24e527d4e579335d68af20370db7f907132d48b30c34ff2c395bdca37a860a`。

`reference/generateUrlOracle.mjs` 实际执行原 provider/Resource，仅拦截最终 image-load I/O，生成 27 组独立 URL 期望；测试没有用新实现生成期望。关键原文件核对正式 SHA，此核对不是完整旧依赖闭包审计。Node/浏览器测试和 PNG 夹具先保存缺实现失败，再迁生产实现。

Node 的 27 组 URL 对照，加 11 组配置捕获、共享独立取消、URL 版本、真实模块 import、无效输入和交付间隙生命周期，共 **38/38**。Node 只 mock 外部 port/ImageBitmap/native decoder，不把假位图当像素证据。

## 实际结果

| 项目 | 结果 |
| --- | --- |
| 全套 Node | **1170/1170**，零失败、零跳过 |
| TypeScript strict | main/render/resource/tests 四环境通过 |
| 普通构建 | 三入口、118 产品输入，Scene v11 / Resource v9 |
| 浏览器证据 | **37 组**；本轮执行 28 组，9 组按源码/输出相同身份复用 |
| 实际 URL 取图 | 专用 source-built Scene Worker → 普通 Resource Worker → HTTP/PNG 原生解码 → 独立 clone/发布；实际 pixels、flipY、模块标签和 captured header 通过 |
| 原生请求次数 | 普通标签请求 1 次；503 后重试共 2 次；共享、慢取消、更新 URL 各 1 次 |
| 共享所有权 | 两订阅共一次下载；关闭一个独立 bitmap 不伤另一个；销毁一个来源不伤另一个来源 |
| 生命周期 | 取消、URL 更新、重试恢复后 pending/native/local/owned/publication/shared/server 账本均归零 |
| 真出帧 | 首次独立 gate 记录完成帧 4→12、submit=12；功能检查期间静止仍提供新帧，不作为性能数字 |
| 错误 | 无非预期 page/Worker/WebGPU 错误；失败样本按下节保留 |

PNG 原上行红/绿、下行蓝/黄，flipY 后读回为蓝/黄、红/绿。CORS 实际执行，首次 gate 有 2 次 preflight，服务端收到 `X-Source=captured`。主 gate 同时保存 `buildMetadata.json` 和 `testBuildMetadata.json`；新核验器检查两份，而不是只命中第一份就漏掉专用 Worker。

执行命令：`npm test`、`npm run typecheck`、`npm run build`、`npm run test:urlTemplateImagery`。相关回归由 `node artifacts/migration/urlTemplateImagery/runRegressions.mjs` 顺序执行；完整命令/退出码见 `regressionResults.json`，重跑及复用原因见 `identityPreflight.json`。检查点保存来源、两套构建身份、workspace diff 与未执行的回退说明。

## 保留失败及修正

- Node/浏览器缺模块失败按原日志保留。
- 首次浏览器测试没有正确提供实际 `.mjs` 工厂地址，runner 等慢请求期间还未观察 early Worker rejection，未产出完整 results.json。只修测试运行器：工厂作为第二 entry 编译后真正 import，立即观察 Worker outcome，与实际 HTTP milestone 竞争，后续失败进入 finally 保存。没有把该失败归因于产品 source。
- 交付间隙测试首次把更新排在交付之后，产生 `Missing expected rejection`；随后手动调度只执行了两个回合，却等待第三个准备任务，造成测试挂起。精确核对后停止本任务测试子进程，保留日志。最终通过真正的 clone publication 和 native Promise 微任务形成间隙，先断言 shared subscriber 已退出而 source 仍待交付，再更新 URL，验证旧 bitmap 关闭/AbortError。该测试增加 2 秒上界；产品默认 maxOperations=1、限帧器均未改。

## 未完成

普通 Viewer 仍绘制已验收的椭球/LOD/fill 与最小模型，尚无普通影像 layer/source 所有者、瓦片 UV 消费、上传/重投影/数组批次发布和地球影像画面。缓存/需求舍弃和跨页层序仍须在真实普通消费者上验收，后续继续大气、双 HDR、TAA 和综合性能。

本轮没有运行实际主屏分辨率的 20 层初始化、完全就绪静止/移动加载性能/GC/长尾，也未验证手机/掌机 60 FPS。129 层测试保持停止。旧工程只读，未初始化 Git、提交推送、删除文件或替换旧正式 Worker。
