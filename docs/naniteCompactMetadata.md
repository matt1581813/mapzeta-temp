# 以加载时CPU重建减少GPU资产下载

2026-11-17。状态：**候选已实现并完成本轮有限验收**。用户要求保留上一版，再用适量CPU工作换取更小下载；旧资产、源码快照、已测Worker构建和所有不利结果均保留。正式dist/Worker未替换，旧v1与新v2均可读。

## 实现与所有权

- 新`src/shared/data/CompactMeshoptGpuMetadata.ts`提供精确可逆的v2磁盘布局：簇参数只存变化列的掩码和有符号差分；顶点保存引用位图与实际引用地址，指向自身的地址由基址/序号重建。
- Resource Worker加载时重建成原来的64 u32/cluster加完整地址表；Scene安装器和GPU布局保持原样。CPU工作不进入帧循环，main不承担解析。
- 元数据使用原生gzip外层，并继续支持已有meshopt外层。CPU解压按1KiB压缩输入分段、声明输出长度限制和原SHA/CRC处理，不接受无界解压结果。
- GPU几何body、分块SHA/CRC、GPU meshopt、LOD、shader、渲染与提交均保持原样。完整2,944原生页和48玻璃流精确roundtrip，重建后参数及完整描述与旧数据相同。
- LRU仍按展开后大小计费；完整元数据重建量仍252269308B，不把磁盘缩小误报为同等内存下降。新增CPU覆盖无缓存空间、跨转移保留、损坏/越界/取消及uint32差分回绕。

## 版本保留与产物

- 模块源码快照：`.ai/subagents_tasks/2026-11-17/naniteCompactMetadata/baseline/`。
- 旧资产：`D:/aitmp/mapzeta-nanite/artifacts/migration/naniteGpuAssets03/`，395项资产身份复核全部相同。
- 旧已测构建：`artifacts/migration/naniteCompletion/residentLruNormal/build/`。快照是模块范围，并非整个并行工作区备份。
- 新资产：`D:/aitmp/mapzeta-nanite/artifacts/migration/naniteCompactGpuAssets03Gzip/catalog.json`。新metadata在独立目录；GPU body及LOD目录按原身份复用，不另复制一份几何。
- 转换工具：`tools/nanite/interop/createCompactGpuMetadataAssets.mjs`，配置在本轮任务目录`gzipAssetConfig.json`。
- 中间meshopt外层候选52.01MiB及其记录仍保留在`naniteCompactGpuAssets03`；最终gzip外层为42.19MiB。

## 完整资源包大小

按实际所需的几何、metadata、LOD目录和catalog计算，不将保留的对照文件重复计入下载。

| 格式 | 完整大小 |
| --- | ---: |
| 最早CPU v3 | 234.46MiB |
| 保留的GPU v1 | 328.42MiB |
| 紧凑GPU v2 | **281.03MiB** |

新候选比保留版减少**47.39MiB，14.43%**；仍比最早CPU格式大约19.86%。其中metadata从93980897B（89.63MiB）降到44237371B（42.19MiB），减少52.93%；GPU body描述与字节身份保持一致。

这仍有进一步减少辅助数据的空间。本轮采用CPU重建兼容原GPU安装ABI，没有扩大为GPU解析全部原生页头/引用的另一条管线。

## CPU与本机加载配对

一次真实浏览器组，完整03段173虚拟几何＋24普通玻璃；两case都启用GPU LOD及GPU meshopt，使用同一当前渲染源码，仅metadata格式不同。Resource加载事件诊断只存在本组生成夹具，关闭时一次返回；没有逐帧RPC或轮询。

| 当前轨迹，535次metadata加载 | GPU v1 | 紧凑GPU v2 |
| --- | ---: | ---: |
| HTTP请求数 | 1243 | 1243 |
| 实际HTTP总字节 | 78648312 | 74235258 |
| 加载到就绪 | 8423.89ms | 7981.93ms |
| 同步metadata解析/重建累计wall | 59.11ms | 95.18ms |
| metadata下载/解码/重建累计wall | 2462.59ms | 1825.88ms |
| metadata解码后的紧凑输入 | 28061020B | 4583136B |
| 交给安装器的参数 | 27449920B | 27449920B |

本轨迹下载减少4413054B（4.21MiB，约5.61%），同步CPU重建增加36.07ms（平均每条约0.067ms），本机就绪快约0.442秒。全体LOD元数据离线解析/重建累计462.08→712.56ms，增加约0.250秒；转换工具本身峰值RSS约89.34MiB。离线和本机浏览器是不同计量，不能混为同一启动开销。

同步CPU wall包含JavaScript执行及可能的调度/GC；gzip原生CPU没有单独计时。带下载的累计wall包含等待及并发，不能当作独占CPU时间或直接相加推导关键路径。本机HTTP配对没有模拟云端限速，不能据单组证明公网加载提升幅度。

## 画面、性能与生命周期

主显示器2560×1440、真实NVIDIA/Lovelace，Worker rAF/OffscreenCanvas/submit/compositor；HDR/AA Off。每窗预热5秒/测12秒。

| 正常呈现 | GPU v1 | 紧凑GPU v2 |
| --- | ---: | ---: |
| 静止FPS | 239.92 | 239.17 |
| 移动FPS | 239.67 | 239.16 |
| 移动CPU帧wall均值 | 0.408ms | 0.384ms |
| 移动p95/p99间隔 | 4.230/4.280ms | 4.220/4.355ms |
| 移动最大间隔 | 16.790ms | 22.415ms |
| 移动≥25/50ms | 0/0 | 0/0 |
| 移动整卡GPU样本 | 46/50% | 49/49/49% |

两种格式稳态渲染源码相同，帧CPU差异按短测波动记录，不归因于磁盘压缩。各窗没有新增资源请求；两case正面/侧面PNG逐像素相同。候选8组件冷流送两次逐出各4页并恢复；每case最终buffers/textures/registry/requests/Resource metadata为0，错误0。

不利样本：候选静止窗口最大29.67ms，≥25ms一次，≥50ms零次；旧格式静止最大11.70ms。没有trace，不能确认GC或归因新格式，也不能声称长尾消失。保留原始rows，不追加轮次寻找有利结果。

本轮189相关CPU、四项目strict、6文件lint、三入口隔离构建及一个原生组通过。测试没有修改正式产物，没有重跑UE、九段、129影像或十分钟长测。

证据：`.ai/subagents_tasks/2026-11-17/naniteCompactMetadata/delivery.json`、`artifacts/migration/naniteCompactMetadata/native/results.json`及同目录`summary.json`。旧冻结报告见[naniteCompletion](naniteCompletion.md)。

## 使用与回滚

后续需要GPU格式时可选择新catalog；旧v1读取兼容保留。回滚至上一版资产只需恢复旧catalog输入，GPU渲染器和展开参数ABI相同。源码快照恢复须按SHA逐文件核对，不能覆盖其他会话修改。

正式Worker固化、普通Viewer HDR/TAA及九段完整场景240FPS仍按各自范围验收，本轮结果不代替这些门禁。
