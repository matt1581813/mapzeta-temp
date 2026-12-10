# 影像纹理数组池验收

日期：2026-10-29，北京时间。模块 10 的资源准备切片通过，完整影像与首版迁移继续。

## 实现与接口

`src/render/globe/imagery/ImageryTextureArrayPool.ts` 复用唯一 Scene Backend。`registerSource({texture,sampler})` 一次捕获同设备、2D/单层/单采样的 RGBA8 UNORM/sRGB COPY_SRC 来源，返回稳定 source receipt；输入格式/用途/所有权在此准备入口检查。sampler 原生默认值在入口捕获，类别 key 只在这里生成，不在稳定帧生成 JSON 或快照。

- `beginBatch/admit/commitBatch/resolveBatch` 保留层序；每个 source 一份物理驻留，每批至多两张物理页，第三页结束当前批次，调用者在下一批重试。不会把已有 owner 的像素复制到另一页来绕过边界。
- 页目标仍为原 64 MiB，层数受真实 device limit 限制，总页预算默认 1 GiB、可显式设置。预算不足不创建半张页；页在池生命周期内保留，source 退休归还层，销毁池才退休全部页。
- 同类别页保留稳定 native texture、`2d-array` view 和 sampler。Backend 的通用 `createTextureView` 新增可选原生 descriptor，登记的数组 view 仍随真实 parent 退休；没有另建 registry。
- `retainBatch/releaseBatch` 保留 Consumer 所依赖的 slots/layers/page 身份。只保留最多 512 条空闲解析记录；只有一个 WeakMap 的首 source 索引，不恢复历史逐节点 WeakMap 树。固定消费期间复用已准备 resolution，不逐帧重新分配。
- `ensureResident` 合并并发来源，按原顺序复制全部已生成的 mip，只在同 queue 接受后发布 ready；不等待 GPU 空闲。调用者先完成 mipmap/重投影；本池不把未写 mip 自动当成有效内容。
- 活跃帧只延后资源复制。原短等待/退避只用于待复制工作，不产生帧、不改 Worker rAF 或限帧器。新工程的 render/compute/copy 共用一个实际帧事务；没有旧的独立 external-compute 状态。
- `releaseSource` 释放 receipt 和唯一层，不销毁 caller texture；消费者结束后再退休 source/native texture。关闭池时清除 source/memo/队列并退休 page/sampler；失败可在同层重试，设备代际与迟到取消隔离。

## 测试来源与实际适配

正式原 Pool 源码、原 CPU 规格和七项硬件规格在实现前冻结，记录在 `artifacts/migration/imageryArrayPool/reference/manifest.json`。CPU 规格先转换并保存缺实现 import 失败，随后完成实现；原硬件引用已提前冻结，实际浏览器 API/页面适配在首轮 CPU 实现后补齐，不声称浏览器转换页先于该实现完成。

**1 项原 CPU bounded admission** 保留六个 owner/三页、第三页拆分不消耗 newcomer 容量、residentLayers=6、allocatedBytes=384 和零 duplicate 的断言；改用新 receipt/native Backend API。另补 15 项针对真实实现的类别、预算、稳定解析、复制/取消/重试、帧提交/丢弃、销毁/失效、native 分配失败、foreign source 和 512 空闲记录检查。

七项原硬件行为经过以下显式适配，不声称全部测试体逐字执行：

1. 层复用、相邻层不变和所有实际像素期望保留。新引擎每帧重新编码，没有旧帧快照回放，因此不移植 `clearSnapshot(true)` 或其调用计数；新增第 9 项真实旧帧/新层时序作为直接验证。
2. 第三物理页拒绝、batch 不变、首次驻留保留、2048² 页的四层容量、零重复和 live resolution 稳定断言保留。
3. 不再向私有 `_arrayResidencies` 注入伪造/已释放列表项。新 receipt 私有映射只有一条 residency，实际检查当前源身份、旧源退休及页顺序；Node 另检查同 Backend 的 foreign pool receipt 被拒绝。
4. 活跃 frame 使用真实 begin/endFrame，不再用假的 frameActive 布尔值。原 compute-only 分支映射到同一事务中真实编码的 compute pass；新架构该阶段 frameActive=true，原独立外部 compute flag/frameActive=false 断言不适用。
5. 原超过 2000 次等待仍不失败的条件保留。只用 Jasmine clock 加速资源等待；spy 返回真实帧状态，直到实际 endFrame 才解除，不伪造可提交状态。

新增第 8 项从真实 `TextureMipmapGenerator` 生成 mip，再复制进真实数组 view 并读回 mip1。新增第 9 项先在活动帧编码旧层读取，再释放/复用层并排队新复制：旧帧必须读到旧像素，新层必须读到新像素，且同 queue 顺序/Scene serial 正确。读回 Shader 只用于观测实际 page view，不实现产品 admission 或视觉替身。

## 实际结果

| 项目 | 结果 |
| --- | --- |
| Node 全套 | **1098/1098**，无跳过；本切片 16 项 |
| strict TS | main/render/resource/tests 四环境通过 |
| 普通构建 | 三入口、**118 产品输入**；Scene **v11** / Resource **v9** |
| 真实硬件 | **9/9**，NVIDIA Lovelace；7 项原行为适配与 2 项实际集成/时序 |
| 受影响回归 | **24/24** 浏览器门禁，原 mipmap 检查点的 23 组加 imageryArrayPool |
| GPU/生命周期 | 无非预期页面/Worker/WebGPU 错误，收尾 source/page/view/sampler 登记归零 |

主硬件结果：`artifacts/migration/imageryArrayPool/browser/2026-10-28T20-31-35-391Z/results.json`；逐门禁路径与命令见 `regressionResults.json`。Node 最终日志为 `unit-complete.log`；类型检查、普通构建与源码/输出 SHA 见本目录日志和 `checkpoint/`。保留首次 8 项硬件通过结果；随后因旧帧复用的真实时序风险增加第 9 项，没有删去不利样本。

保留失败：缺模块 import；首次独立测试配置遗漏输出目录，导致 bundle 输出到 stdout、Node 找不到测试入口，补上明确 `.tmp/.build/imageryArrayPoolTests` 后 16 项通过。该失败属于工具配置，不记为产品功能失败，也不当成成功记录。

复现：`npm test`、`npm run typecheck`、`npm run build`、`npm run test:imageryArrayPool`；单独 CPU 为 `node tools/runUnitTests.mjs artifacts/migration/imageryArrayPool/poolTestConfig.json`。

## 未完成与边界

- 此池只在独立真实 GPU 消费者执行，**尚未进入普通 Viewer 影像图层链**；普通构建仍为 118 输入，不把 helper 通过算作普通地球已有底图。
- WebMercator 重投影、影像 URL source/layer、普通瓦片映射/发布/绘制与跨页 Consumer 拆批、图层顺序/显隐/移除还须迁移。
- 普通 Scene 深度/完整高度、大气/天体、双 HDR、TAA 和完整 14 模块目标继续。
- 本轮未做实际主屏完整分辨率 20 层性能、CPU/GPU/内存/GC/长尾或掌机/手机实测。129 层测试继续停止。

旧工程只读。本轮没有删除/移动、初始化 Git、提交、推送或替换旧正式 Worker。
