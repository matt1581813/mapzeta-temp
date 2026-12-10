# 缺失影像舍弃与最近父图回退验收

日期：2026-10-29。状态：本功能已验收；完整首版迁移仍进行中。

## 实现与原合同

- 原始来源冻结在 `artifacts/migration/imageryDiscard/reference/manifest.json`。正式 sourceStore 的 ImageryLayer/Imagery/TileImagery/ImageryState 和完整原 spec 均有 SHA；本轮迁移选定的缺图/readiness/祖先断言，没有执行完整旧 ImageryLayerSpec 或 TileImagerySpec。
- `TileDiscardPolicyModule` 是可克隆来源配置。实际模块工厂在 Scene Worker 导入，返回本地 `shouldDiscardImage(ImageBitmap): boolean`、可选 `readyPromise` 和不抛错的 `destroy()`。主线程不传函数，也不转发图像判定 RPC。详见 [公开接口](../publicApi.md)。
- `ImageryTileDiscardPolicy` 在创建边界捕获方法与准备 Promise。策略就绪之前不执行 predicate、不上传 GPU、不接受缓存字节；图片/来源取消立即结束自身等待，迟到 Promise 不复活工作。准备失败仍交给实际消费者，不用默认结果伪装成功。
- `ImageryTextureLoader` 在真实 bitmap 解码后、任何 Texture/mipmap/重投影/数组驻留之前判定。缺图进入 discarded 终态，关闭 bitmap 并释放字节租约，不持久化；有效图沿原 GPU 后 fresh current/accept/release。
- `ImageryLayerCollection` 按需逐级补最近父图，已有远就绪祖先仍可过渡绘制，但不能阻止更近有效父图。父链到0，不被 provider minimumLevel 截断；整链无效可用真实地球底色完成覆盖。真实错误仍可观察，不能把网络/策略异常全算作成功缺图。
- 只在需求/影像状态变更时结算；没有新增稳定帧轮询、配置检查、JSON视角key、GPU idle 等待或物理 pass。静止继续真实出帧。

## 实际结果

- Node：**1276/1276**，fail/cancelled/skipped 均0；其中11项新策略合同测试。
- strict：main/render/resource/tests 四环境通过。
- 普通构建：三个入口，**143 产品输入**；Scene **v14** / Resource **v9**。三个入口成套构建，拒绝旧 Scene v13。
- 浏览器：**50 组有效证据**，本候选周期执行39组，11组按每份现存源码与输出 SHA 完全相同复用。这不是50组全部重跑。最终日志中的“executed 2”只计最后一次恢复执行；37组此前已在本候选执行并由进度记录恢复。

### 普通 Viewer：每种投影四个真实场景

| 验证 | 经纬度 / Geographic | Web Mercator |
| --- | --- | --- |
| 就绪红祖先、绿色缺失子图 | 仍真实红色；writes 2→2，textures 4→4 | 仍真实红色；writes 4→4，textures 10→10 |
| 冷启动 minimumLevel=maximumLevel=2 | 实际请求2→1→0，最终红色，只写1份有效图 | 同样请求2→1→0，最终红色，只写1份有效图 |
| 已有红色远祖先，2级父图蓝色 | 继续补近父，最终蓝色；实际IDB 6份均红/蓝 | 继续补近父，最终蓝色；实际IDB 9份均红/蓝 |
| 根链全无效 | ready/pending均0、收敛；底色[0,0,127,255]，写入0 | 同样收敛到底色，写入0 |

两种来源的空覆盖稳定窗口各继续65个真实帧，texture/bind group数不增长。八个场景移除 Globe 后 buffers/textures、outstandingLeases/pendingLeaseRequests 全零，无非预期错误。父图替换以实际 compositor 截图判断；持久化以只读读取真实IDB Blob并解码判断，不以HTTP收到次数推测写入。

### 真实 Worker：准备、取消与同设备恢复

native/publication额度均1。真实解码 bitmap 进入策略 evaluate 后被其真实 readyPromise 等待：两种投影均 textureCreates=0、writes=0、lease=1、predicateCalls=0，期间仍分别继续61/60帧。放行后才真实上传、显示和接受缓存。

再次等待中删除来源，无须准备完成即可关闭 bitmap（width=0）、lease归零、无额外texture创建/写入、cleanup一次；迟到 readiness 不复活。原设备重新创建后恢复红色，全画布196608像素均匹配。最终分别173帧/173提交、165帧/165提交，buffers/textures/registry、资源请求和缓存租约全零，无错误。

## 命令与证据

```powershell
npm test
npm run typecheck
npm run build
node artifacts/migration/imageryPersistentCache/runRegressions.mjs artifacts/migration/imageryDiscard/regressionConfig.json
node artifacts/migration/imageryDiscard/captureCheckpoint.mjs artifacts/migration/imageryDiscard/captureCheckpointConfig.json
```

- 单元：`artifacts/migration/imageryDiscard/unit-publication-turns.log`
- strict：`artifacts/migration/imageryDiscard/typecheck-ready-gate.log`
- 构建：`artifacts/migration/imageryDiscard/build-first.log`
- 全门禁及身份：`artifacts/migration/imageryDiscard/regressionResults.json`、`identityPreflight.json`
- 普通场景：`artifacts/migration/imageryDiscard/browser/2026-10-29T07-22-51-132Z/results.json`
- 等待/取消：`artifacts/migration/imageryDiscard/readyBrowser/2026-10-29T07-22-55-438Z/results.json`
- 完整源码检查点、工作区变化与未执行回滚：`artifacts/migration/imageryDiscard/checkpoint/`，状态入口 `artifacts/migration/imageryDiscard/currentState.json`。

## 保留的失败与测试适配

1. 缺实现的最初单元/浏览器失败保留。
2. 首轮全套与单独复核均发现旧 SourceImageCache retry 测试等待器可能在真实 publication 定时器执行前结束：40次setImmediate约2ms耗尽。仅改该测试等待器为40次setTimeout(0)，核心断言不变；没有修改生产发布队列、预算或限帧器。原两份失败保留，不归因GC/负载抖动。
3. 新“最近父图”测试首次红→蓝成功，但“有效HTTP请求数=缓存写入数”断言6≠7。该轮已有一次影像取消，收到字节不代表完成GPU接受。失败结果、原日志和恢复前进度单独保留。改为直接读取真实IDB bodies：数量与实际entries/writes一致、所有字节解码只含有效红/蓝图且含蓝父图；无绿色缺图。产品源码未因此调整。

## 未完成边界

这是512×384功能验证，没有运行本阶段完整主屏分辨率20层加载/完全就绪静止/移动性能，也不提供该阶段FPS或GC结论。经纬度、Mercator及同场景混合支持继续保留，混合链由此前普通缓存门禁在本候选回归；本新缺图门禁分别验证两投影。其余加载/FrameGraph组合、大气/天体、后处理/双HDR、TAA及首版综合验收仍需迁移。129层测试继续停止；没有初始化Git、提交、替换旧正式Worker或执行回滚。
