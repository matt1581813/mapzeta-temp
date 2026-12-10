# 独立细节块：目录、HTTP按需读取和UE回读

2026-11-12。**本轮传输与完整03回读门禁通过。**

84条整网格细节流已拆成2,771个独立meshopt单元，写入一个支持Range寻址的 `details.bin` 容器。原生页的10,371条驻留/转码依赖完整保留。真实本机HTTP读取器已验证依赖闭包、取消/重访及错误拒绝；UE实际按2,771个区间重建完整流后，两个固定视角仍逐像素相同。

当前HTTP读取器是Node参考实现。浏览器Resource Worker接入、WebGPU Nanite字节解码/转码、LOD cut发布和边下载边显示仍未完成。UE本轮仍取齐CPU数据后验证渲染，不是UE运行时网络按需驻留测试。

## 目录与数据单元

- `prototypeVersion = 3`，`streamingEncoding = "native-page-range-meshopt-v1"`。
- 根引用仍沿用已通过的资源内引用v2合同；其余原生ABI固定到UE提交 `726c6b8ecaf688541ecab4dac2c4829a86afec84`。
- 普通玻璃、fallback、根块、层级和引用等1,737个非stream块沿用原codec字节，全部逐字节核对。
- 84个逻辑stream记录改为 `mode: "chunks"`，每条记录包含独立segment目录；逻辑流的有效长度、CRC/SHA保持不变。
- 2,771个segment都放入单个 `details.bin`，没有为每块创建一个网络文件。每块可独立Range读取与meshopt回解。

每个segment记录：

| 字段 | 含义 |
| --- | --- |
| pageIndex | 所属资源内部的原生页编号 |
| byteOffset / byteLength | 在原始stream中的有效字节范围，包含原始fixup |
| storedByteOffset / storedByteLength | 在details.bin中的编码字节范围 |
| paddedByteLength | meshopt stride=4的对齐后长度；回解时剥离补齐 |
| crc32 / sha256 | 有效原生字节的损坏检查与内容身份 |
| dependencyPageIndices | 同资源内的原生驻留/转码依赖编号 |

`resources`定义各自的根页范围、rootBlock、streamBlock和页总数。所有2,944个页编号（173根＋2,771细节）覆盖完整；资源间不混用编号。

## 依赖含义和源码核对

实际UE5.9 `FResources::PageDependencies` 是 **uint16数组**；`FPageStreamingState`是20字节记录。最初只读探查若按uint32解释会得到65,536等错误页编号，核对真实声明后按uint16实现。

`NaniteStreamingManager.cpp`在注册页时使用这些依赖增加驻留引用计数；相对编码页在转码时也读取它们。本段10,371条边全部指向较早的资源内页，其中84条指向根页，没有自环或前向边。

目录显式标记 `dependencyKind = "ue-residency-transcode"`。LOD父子覆盖、整组安装条件继续由保留的层级/fixup数据表达，后续Web消费者还需实现相应发布合同。

## HTTP读取器的实际边界

新增 `createNativePageReader.mjs`，创建时验证目录与范围，准备每资源索引；请求时读取所需依赖闭包，按页编号顺序返回原生bulk字节。

```javascript
const reader = await createNativePageReader({
  manifest,
  baseUrl: "http://127.0.0.1:PORT/",
  meshoptModule,
  maximumClosureBytes: 8 * 1024 * 1024,
  maximumConcurrentClosures: 2,
});
const nativePages = await reader.readClosure("mesh24", 1, { signal });
```

- 默认不保留解码缓存，返回数据由调用者拥有；重访会重新请求。
- 默认单闭包保留数据上限8MiB，同时最多2个闭包；配置最多32MiB/4个。超限拒绝，不堆积无界等待队列。
- 一个闭包内顺序读取；当前未做多Range聚合或云端并发吞吐优化。
- 要求206、准确Content-Range和Content-Length；拒绝服务器返回整文件的200响应，先取消响应body再报错。
- AbortSignal传入fetch和body读取，失败/取消均释放活动闭包名额；没有定时器补帧或主线程RPC。
- 测试请求只取根块和一个细节块，其中细节Range为 **77,470字节**。未读取其余细节；这个数字不包括先前读取清单的成本，也不是首屏字节或云端速度。

本模块使用Node的crypto/zlib/url作为参考边界，尚未作为浏览器模块交付。后续接入Resource Worker时沿用项目既有URL/版本/内容缓存合同，缓存仍由代码显式启用。

## 实际验证

| 验证 | 结果 |
| --- | --- |
| 完整84条stream重建 | 全部与原始有效字节相同，块无空洞/重叠 |
| 原生依赖目录 | 10,371条与原uint16表逐项一致 |
| 非stream块 | 1,737个codec文件与前轮完全相同 |
| Node真实测试 | 3/3通过：全量重建、真实loopback HTTP和故障/取消/重访/内存并发边界、非法目录拒绝 |
| UE编译 | 首次通过，无引擎重编译 |
| UE真实读取 | 2,771个细节区间、200,945,732编码字节，实际计数与容器一致 |
| UE几何/材质/引用 | 173Nanite＋24玻璃、6材质、449根引用均正确；源几何未加载 |
| front / side | 最大通道差均0、变化像素均0，原门槛仍为≤2 |
| 原始输入 | 2,381个文件SHA未变化 |

只运行1次新UE候选，源基线明确复用上一轮完整03已接受PNG与采样记录，逐文件SHA绑定。本轮没有新的source运行，原生预算已结束，没有追加性能样本。

## 包体代价

| 内容 | 整流v2 | 独立块v3 | 增加 |
| --- | ---: | ---: | ---: |
| 编码payload | 208,849,733 | 208,909,086 | 59,353字节 |
| 清单/目录 | 1,036,117 | 2,361,514 | 1,325,397字节 |
| **总计** | **209,885,850** | **211,270,600** | **1,384,750字节（0.66%）** |

有效原始payload仍为317,916,356字节。现在可以独立读取细节块，存储增加主要来自可读JSON目录。没有外层压缩、二进制索引、去UV或语义重编码，不据此外推九段体积。

## 运行时长与未通过的性能结论

本次UE进程约78.56秒，前轮候选约36.18秒；两次没有组成性能配对，不能声称加载变快。日志的Engine Initialization分别为51.90/12.89秒，LoadMap日志分别为1.083/0.598秒；这些也不是独立的IO/解码计时，尚不能唯一归因差异。

该启动变化已保存到 `startup-timeline.json`，本轮不追加追因运行。未测云端RTT/带宽、首屏、细节收敛、FPS/GPU负载或GC。本次只接受传输/互操作正确性。

候选private峰值约4.10GiB、working set约2.73GiB，低于12GiB限制。保留一次既有FText smoke错误；定向日志检查未见probe、Nanite usage、GPU crash或device-removed错误。

## 维护文件和复查

新增：`packNativeStreaming.mjs`、`createNativePageReader.mjs`、`packNativeStreaming.test.mjs`。修改 `NativeSharedProbe.h/.cpp` 的加载入口支持v3与有界文件区间读取，scratch数组按每条stream复用；新增 `--streaming-capture`离线验收模式。没有改正式Worker、帧调度、画质或原引擎/模型。

证据根：`D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-streaming-format-chunks`，保存plan/config、actual encoded package、三个测试结果、源码/DLL/包身份、baseline绑定、build-run、candidate-run/capture、verification、size-comparison及completion。

复查已保存图像和证据：

```powershell
python C:/gitcode/web/mapzeta/tools/nanite/interop/verifyNativeInterop.py D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-streaming-format-chunks --streaming-capture
```

预期退出0。完整配置还包含 `baselineEncodedDirectory`，指向已接受v2包；packer验证非stream字节后才复用。原始输入和过去失败记录保持原样；正式产品无回滚动作，隔离适配器可按前轮源码重编译恢复。

## 下一步

先明确浏览器对相同原生簇字节的解码/转码路径，再接Resource Worker获取和Scene Worker驻留、父层覆盖与LOD发布。之后才验证实际网络条件下边下载边出图。Web同包渲染、九段、最终HDR/TAA 240FPS及加载速度验收仍未完成。
