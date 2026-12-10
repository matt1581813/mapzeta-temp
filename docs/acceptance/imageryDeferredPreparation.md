# 原色 mipmap／重投影按需生成：接手修正与配对结果

2026-11-08。接续 webgpu-claude-code 会话已有实现。本轮没有重上已否决的辅助提交批次／纹理回收池，也没有修改 Scene Worker 限帧器。

结论：保留按需生成及本轮缓存兼容修正。无持久缓存的 UE 影像可避免生成未使用的原色链；移动期视图和绑定组创建明显减少。**长停顿验收仍未通过，不能宣称 GC 频率下降或所有非 GC 停顿已修复。** 配对预算已结束，不自动补跑。

## 本轮实际修复

`src/render/features/imagery/ImageryTextureLoader.ts` 的新延迟路径原来先把 raw 变体标为 ready，然后执行 `_load` 尾部的缓存 `current → accept → release`；但 raw mip/reprojection 已移到稍后的 `prepareRaw`。这把字节消费确认提前到了完整 GPU 准备之前。

原有 `runImageryCacheGpuAcceptance.mjs` 实际复现：在真实 mipmap 准备暂停期间，本应仍被借用且没有写入的字节已被确认消费。失败记录为 `artifacts/migration/imageryPersistentCache/gpuBrowser/2026-11-08T05-07-15-979Z/results.json`。

最小修正：`variant.linear || image.cachedBytes !== undefined` 时保留完整准备；只有没有持久缓存字节租约的 raw 变体延迟。没有新增 RPC、帧检查、队列或资源池。修复后的原门禁在 geographic/web-mercator 两种投影均通过，包括缓存失效、移除取消、同设备恢复和 GPU／请求／字节租约归零：`artifacts/migration/imageryPersistentCache/gpuBrowser/2026-11-08T05-08-15-498Z/results.json`。

限制：启用持久缓存时仍可能生成两套颜色链；若后续也优化这条路径，需要单独设计字节租约在首次真实消费时的确认协议，不能直接提前 accept。

## 功能验证

- 四套 TypeScript strict 通过；本轮运行受影响的 `ImagerySurfaceDraw.test.ts`，77/77 通过，没有把另一会话的全量单测结果算作本轮执行。
- 增补真实生产流程的 native-submit 失败后重试、并发共享和 raw 等待期间瓦片退休检查；取消后不复制数组、不发布退休瓦片。
- 新增 `tools/runDeferredImageryAcceptance.mjs`：真实 Viewer、Scene/Resource Worker、WebGPU、棋盘格 PNG，两种投影各运行 UE→raw→Cesium HDR→UE→raw。无重复下载，稳定帧无新增 texture/view/group/buffer，最终资源归零。
- eager/deferred 十个整图像素对照：raw 和 Cesium 路径差异为 0；UE 最大差异 1/255。产品每次实际提交推进蓝噪声相位，因此不以跨帧截图哈希恒等作为 UE 判据。首次 eager 自比较的哈希失败与逐像素证据完整保留，后续全图容差为 1 级，没有停用产品抖动。
- 旧 `runSurfaceColorProfilesAcceptance` 的“pipeline 编号必须不同”、旧 `runOrdinaryUnrealHdrAcceptance` 的“命令 id 必须相同”均失败。关闭本次延迟优化后，两条相同失败仍可复现。当前 `ImagerySurfaceDraw._selectColor/_compositeCommand` 可选用颜色专属合成命令并共享相同附件格式的显示 pipeline，旧测试的对象身份前提不适用。**没有删除或放宽这些旧断言，也未声称这两套完整门禁通过；需另行适配其观察对象及后续数值断言。**

## 唯一变量配对

20 层 Esri、LOD18、UE HDR+TAA、standard 大气/自然光；当前主屏 2560×1440@240Hz；原种子 20261024；每版 60 秒就绪静止＋600 秒随机移动。真实连续出帧，固定画质和调度。两个 manifest 比较证明产品仅 `ImageryTextureLoader.ts` 的生成条件不同，输出仅 Scene Worker 及其 sourcemap 不同。

| 指标 | eager 基线 | deferred 候选 |
|---|---:|---:|
| 初始化 | 91.372 s | 109.888 s |
| 静止 FPS | 239.80 | 239.61 |
| 静止 p95 / p99 | 4.6 / 4.8 ms | 4.6 / 4.8 ms |
| 静止最大间隔 | 30.3 ms | 28.8 ms |
| 静止 ≥25 / ≥50 ms | 1 / 0 | 1 / 0 |
| 静止整卡 GPU 均值 | 43.05% | 43.00% |
| 移动 FPS | 239.19 | 239.19 |
| 移动 p95 / p99 | 4.7 / 5.0 ms | 4.7 / 5.1 ms |
| 移动最大间隔 | 68.1 ms | 66.8 ms |
| 移动 ≥25 / ≥50 ms | 19 / 6 | 14 / 1 |
| 帧 CPU wall 均值 / p99 / 最大 | 0.869 / 2.5 / 33.0 ms | 0.965 / 2.6 / 9.0 ms |
| queue.submit wall 均值 / 最大 | 0.0186 / 0.9 ms | 0.0201 / 0.4 ms |
| 浏览器进程合计 CPU，单核等效 | 90.52% | 101.56% |
| 同上，32 逻辑处理器归一化 | 2.83% | 3.17% |
| 移动整卡 GPU 均值 / 最大 | 48.86 / 57% | 48.78 / 66% |
| 整卡 GPU ≥60% 样本（596个约1秒样本） | 0 | 5 |
| 移动整卡显存峰值 | 8199 MiB | 7994 MiB |
| Scene minor / major GC 事件计数 | 294 / 90 | 286 / 99 |
| Scene GC 暂停区间并集 | 1367.9 ms | 1307.9 ms |
| Scene CppGC atomic 区间并集 | 134.0 ms | 149.8 ms |

CPU wall 是被测帧执行耗时，不是线程 CPU 时间；整卡 GPU/显存包含其他程序。GC 数量未下降（合计384→385），不能把长尾次数变化写成“GC 更少”。两个 complete trace 均 `dataLossOccurred=false`，但本次仅启用 GC 类别，不包含新的 ETW 原生析构类型证明。

### 每帧实际 GPU 工厂调用

| 类型 | 基线 / 帧 | 候选 / 帧 |
|---|---:|---:|
| Texture | 0.1160 | 0.1424 |
| TextureView | 1.0372 | 0.7720 |
| BindGroup | 0.9465 | 0.7128 |
| Buffer | 0.01262 | 0.00920 |
| CommandEncoder | 1.2168 | 1.2078 |
| RenderPassEncoder | 5.1387 | 4.9131 |
| ComputePassEncoder | 1.0000 | 1.0000 |
| CommandBuffer | 1.2168 | 1.2078 |
| RenderBundleEncoder / RenderBundle（各） | 0.06696 | 0.07273 |

TextureView 总数 148845→110787（约−25.6%），BindGroup 135836→102300（约−24.7%）。这些是工厂创建计数，不是 GC 回收量或 Dawn 注销量。explicit destroy、submit、writeBuffer、canvas borrow 单独保留在 comparison.json，不混算成“创建对象”。

### 工作量及失败样本

同轨迹不等于同完成工作量：移动请求 7269→8886（+22.2%）；截至移动结束的累计瓦片合成 7661→8653（+12.9%），合成目标创建 3265→4100；实际纹理创建也随之增多。因此不能从一次对照断言 CPU 增长来自补丁，也不能用下降的长尾次数给出统计确定性结论。

加载期请求 1364/1359、约16.10MB；首请求至最后响应分别90.614/109.192秒，几乎覆盖总初始化时间。网络经过本机代理端口7890；响应头等待均值1188.6→1428.2ms。两版加载均未达25秒，本轮没有证明加载性能达标。

原始请求失败保留：基线739次取消、7次连接关闭、1次超时；候选812次取消、1次连接关闭。恢复时 failedImages 为8/1，均通过现有瓦片失败/祖先回退收敛，不能把它们写成“所有下载成功”。两版没有非预期 WebGPU/帧错误，合成失败0、两 Worker 正常关闭，最终 texture/buffer/registry/request 均为0。

基线 ≥50ms 的6次中，3次没有与同线程GC/清扫重叠。候选唯一66.8ms事件与同线程GC/清扫重叠62.268ms。这是同次时间重叠证据，不提供具体回收类型或服务端DoUnregisterObject CPU分解。现有最大<60ms且≥50ms为0的目标仍未满足。

## 文件、命令与回滚

本轮产品新增修正仅 `ImageryTextureLoader.ts` 的缓存分支；另更新 `tests/render/globe/ImagerySurfaceDraw.test.ts`，新增上述功能对照工具。另一会话已有的 `ImageryColorSource.ts`／`ImagerySurfaceDraw.ts` 延迟接口保持。

根目录：`artifacts/migration/performance/deferRawMips/`。计划、全部失败日志、功能图片/原始RGBA、双版本源文件、manifests、工作量说明和 comparison.json 均保留。性能原始目录：

- `runs/eager/2026-11-08T05-20-21-991Z/`
- `runs/deferred/2026-11-08T05-34-16-025Z/`

命令均设置 `NODE_OPTIONS=--max-old-space-size=2048`：

```text
node tools/typecheck.mjs tools/projectConfig.json
node --test --test-concurrency=1 .tmp/.build/deferRawTests/ImagerySurfaceDraw.test.js
node tools/runImageryCacheGpuAcceptance.mjs tools/projectConfig.json
node tools/runDeferredImageryAcceptance.mjs artifacts/migration/performance/deferRawMips/functionalEagerVerified.json
node tools/runDeferredImageryAcceptance.mjs artifacts/migration/performance/deferRawMips/functionalDeferred.json
node tools/build.mjs tools/projectConfig.json
node tools/runRandomMotionPerformance.mjs artifacts/migration/performance/deferRawMips/eagerPerformance.json
node tools/runRandomMotionPerformance.mjs artifacts/migration/performance/deferRawMips/deferredPerformance.json
```

当前源码和构建已恢复并保留候选，608项 manifest 文件逐项复核零差异。安全回滚此优化仅需把 `_load` 的条件调用恢复为 `await this._process(variant,source,output)`（`eagerLoader.ts`），然后重建；不覆盖其他会话成果，不改后端或调度器。`handoffSource/` 是接手前快照，包含已证实的缓存回归，不应作为产品回退目标。

后续更新：两套旧完整颜色门禁已于2026-11-08适配并完整通过；一次新有界采集定位了同次客户端清扫与随后服务端注销CPU工作。见[colorGatesAndNativeSweep.md](colorGatesAndNativeSweep.md)。该记录不把新事件当作旧66.8ms的直接证明；精确对象类型/身份及长尾验收仍未完成，原两轮配对预算保持终止。
