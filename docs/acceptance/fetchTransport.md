# 原生 Fetch 传输与 XML 请求解析验收

日期：2026-10-28，北京时间。模块 6 的传输组件通过；资源 Worker 调度/Scene 直连客户端、发送前背压、共享及缓存仍未完成。

## 实现与边界

| 文件 | 职责 |
| --- | --- |
| `src/shared/data/ResourceRequest.ts` | 新请求配置/Headers 的接收与快照、响应/metadata 类型、HTTP/网络错误事实 |
| `src/resource/transport/FetchTransport.ts` | 唯一原生 Fetch 调用、body 解码、HEAD/OPTIONS/204、304 metadata、HTTP 错误及取消传播 |
| `src/shared/data/parseXml.ts` | 纯 XML 数据解析，使用原 Worker 已采用的 xmldom，不借用主线程解析器 |

`FetchTransport.request(options)` 支持空类型（原默认文本）、text、arraybuffer、blob、json、document，以及显式 method、Headers/字符串 header record、body、credentials、signal、MIME override、HTTP cache 和 metadata。它不拥有请求队列、自动重试、去重、持久缓存或 GPU。

新配置和 header 数据在入口一次捕获；方法在入口转为大写，默认 cache 保持未设置，不加 cache-busting 参数。原生 Fetch 负责 URL/body 的实际平台准入；内部执行不层层重复验证。普通 UTF-8 解码器在当前执行端复用，不建立无界 charset 缓存。JSON、字符集、body 读取与 XML 解析错误直接传播，不伪装网络错误或默认成功。

普通请求仍返回 body；仅显式 `includeResponseMetadata` 返回 `{body,status,headers}`。304 只有该模式可成功且不读取 body。HTTP 失败保留 statusCode、请求类型解码后的 response 及 responseHeaders；新错误名为 `ResourceRequestError`，完整 Cesium `RequestErrorEvent` 外壳后置。AbortError 的名称和原始错误保持；取消可作用于正在读取的真实响应体。

## 依赖与来源

[provenance](../../artifacts/migration/fetchTransport/provenance.json) 记录原 FetchTransport、XML helper、原 12 项规格和目标文件 SHA。新增运行依赖 `@xmldom/xmldom 0.9.12`，固定版本和 integrity 写入 npm 锁文件，原 MIT 许可证由构建复制。已核对该包 **8 个实际运行源码 SHA 与原正式 manifest 全部一致**，不只按版本号推定来源。

新 Worker 路径使用与旧 Worker 相同的 XML DOM Level 2 实现。当前未实现 Cesium 主线程 DOMParser 分支的兼容外壳；XMLDocument 不作为可跨 Worker 的结果传送。后续通道必须沿用原先“传文本、在接收端解析”的语义。

## 测试先行与实际结果

先迁原测试、页面、真实 HTTP 夹具和运行器，保留缺实现失败，再安装/固定解析依赖并迁产品。

- 原 **12 项** HTTP/解码断言全部迁入，Jasmine 改为 Node assert，native Fetch 是唯一替身。HEAD/OPTIONS 使用真正的 Response 并证明没有读取 body，不复制产品解码算法。
- 新 **5 项**：metadata/MIME 分离、304 显式准入及普通请求拒绝、非法配置/getter 早拒绝、等待期间 options/header 修改隔离、解码错误不混同网络错误。
- `npm test`：**501/501**；四种 strict TS 环境通过；普通构建、框架浏览器回归通过。TS 可选原生参数和测试 spy 参数的初次类型失败均保留。
- `npm run test:fetchTransport`：[真实结果](../../artifacts/migration/fetchTransport/browser/2026-10-27T21-54-40-987Z/results.json)。独立 Worker 请求真正本机 HTTP：POST/header/body、`[1,2,3]` 二进制、Blob MIME override、UTF-16LE → `hi`、XML → `root`、HEAD/OPTIONS headers、204、304、404 的 `missing`/ETag、真实断连和慢响应 AbortError 全部通过。测试服务器确认慢请求实际到达；HTTP 次数包含浏览器 CORS 预检和断连后的原生网络行为，不冒充引擎 job 数量。

该检查是 CPU/网络传输验收，没有 WebGPU 画面、资源 Worker 调度或全场景性能结论。普通 Scene 仍清屏，新三个 helper 尚未进入其内容链。

## 后续与回退

下一步接入 Scene 与资源 Worker 的真实请求/取消协议、结果所有权和发布队列，再验收发送前背压与本地 decode。保留原 cache ACCEPT/RELEASE、共享、重试及需求舍弃的后续范围，不以本组件替代整个模块 6。

本项新增传输/数据 helpers、测试、工具注册、固定依赖及许可证复制。回退这些注册和依赖变更后重建并跑原框架门禁；文件移除仍用同盘安全回收，不删除失败或原始证据。旧工程与正式 Worker 未改。
