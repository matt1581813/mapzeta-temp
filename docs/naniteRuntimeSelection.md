# 原生虚拟几何：动态 LOD 与真实提交 cut 验收

2026-11-13。本阶段实现并验收 **Scene CPU 侧原生 LOD 选择、按需单页安装和真实提交 cut 事务**。样本为中国尊 part03 的 `mesh90 / MZMesh001730`，不是整段或九段性能验收。正式 Worker、`dist`、原 UE/旧 Cesium 工程与原 v3 几何包均未替换。

前置：[原生层级与覆盖语义](naniteRuntimeLod.md)、[目录与单页安装](naniteIncremental.md)。UE 参考固定为 `D:/ue_code/UE_5.9-preview-source`，commit `726c6b8ecaf688541ecab4dac2c4829a86afec84`。

后续[有界驻留实现](naniteResidency.md)保留原跨运行normal失败；2026-11-15[同设备对照](naniteResidencyControl.md)已逐值证明fixed/pooled一致，并通过本样本的物理淘汰/重新安装/故障锁/画面/归零检查。本文旧通过记录仍保持原scope，不扩展为多资源或全场景性能验收。

## 1. 当前实现和文件

| 文件 | 职责 |
| --- | --- |
| `shared/nanite/NativeLodDirectory.ts` | v1/v2 目录入口校验；v2 保留每簇原生 LOD 球及误差位 |
| `render/features/virtualGeometry/projectNativeEdgeScales.ts` | UE 原生球投影 min/max edge scale 数学；复用输出数组 |
| `render/features/virtualGeometry/NativeLodState.ts` | 原生 Hierarchy 与 cluster 双层选择、完整组 fixup、物理像素质量、滞回及缺页需求 |
| `render/features/virtualGeometry/NativeCutTransaction.ts` | 两个固定 CPU packet 槽、一个 pending cut，按实际 Backend 提交序号结算 |
| `render/features/virtualGeometry/NativeGeometrySet.ts` | 原 FramePipeline model producer；连接选择、直接 Resource 请求、串行安装、取消和销毁 |
| `render/features/virtualGeometry/NativeGeometryBank.ts` | 小型固定 f32 BANK；安装新页而不重建已有页，取消后不发布 |
| `render/features/virtualGeometry/NativeRootPrimitive.ts` | 共用原模型 program、uniform、binding、high/low；复用两槽 draw packets |
| `render/gpu/IndexedDraw.ts` / `IndexedRenderBundleCache.ts` | 支持 `firstIndex`；仅区间偏移变化也重录真实 bundle |
| `resource/loaders/nanite/NativePageStore.ts` | 有界目录和地址图；取消重访按实际请求身份区分 |

Scene Worker 仍独占 Camera、LOD、GPU、Shader、Worker rAF 和 submit；Resource 通过专用端口直达 Scene。main 没有几何传递、相机计算或渲染循环。新代码归既有 `resource.upload` / `forwardOpaque`，没有新增空 pass。

## 2. 原生规则与配置

实现参照 UE 5.9 的 `NaniteCullingCommon.ush:GetProjectedEdgeScales`、`NaniteClusterCulling.usf:ShouldVisitChildInternal/SmallEnoughToDraw` 和 `NaniteShared.cpp:FPackedView::UpdateLODScales`。使用 Hierarchy min/max error 与每簇 LOD error/STREAMING_LEAF 两层规则，不按硬编码距离或把整个 group 直接当树。

透视像素 scale 为 `0.5 * abs(projection[5]) * physicalHeight / maximumPixelsPerEdge`。Cesium 宽屏 `fov` 不能直接当垂直 FOV；使用实际投影系数。正交使用原生单位 edge scale，随实际投影宽度变化，不用距离代理。

| 配置 | 默认值 / 范围 | 含义 |
| --- | --- | --- |
| `maximumPixelsPerEdge` | 1；有限数，`0 < value <= 64` | 按 drawing buffer 物理像素定义的质量，较小值请求更多细节 |
| `hysteresis` | 0.1；`0 <= value < 0.5` | 当前完整 cut 仍属于统一质量带时保持它；0 关闭滞回。不能逐 group 独立放宽阈值而破坏覆盖 |

`configure()` 只在实际质量变更入口验证。静态模型 placement 创建时预处理球；min scale 缩放误差，max scale 扩张包围球，当前 profile 明确拒绝 shear。CPU 坐标维持双精度，原模型 GPU 路径仍使用位置/相机 high-low 分别相减及 Reverse-Z。

完整 group 的所有页准备并安装后才应用父 part leaf counter 和父簇状态 fixup。`PageDependencies` 只负责转码依赖，不替代覆盖关系。逻辑 `setPageReady(false)` 的父回退经过 CPU 测试，**当前没有物理淘汰或槽复用实现**。

## 3. 发布与异步生命周期

1. 真实 camera/projection/viewport/residency/config revision 变化才重新选择；mask、栈、请求和相邻索引 spans 复用。
2. 同一 BANK 的完整索引存储保持不变，切换 cut 只填写非 active 槽的 `firstIndex/count`；两个槽共享材质资源。
3. 下一次 `prepareFrame` 或显式闭合帧后的 `inspect` 使用 `backend.frameSubmissionSerial` 结算上次 pending cut。实际 `queue.submit()` 接受才发布；`FramePipeline.completed` 和 observer 是否成功都不作为接受凭据。
4. 同步拒绝 submit 保留旧 active。submit 接受后 `afterFrame` observer 抛错，仍发布新 cut；原 scheduler 停止/恢复机制保持原样。
5. 每页至多一个当前请求，依赖安装后才发请求，过时需求取消；失败保留且仅由显式 `retryFailedPages()` 重试，不逐帧失败重试。

本轮保留的生命周期判断都有实际可达依据：

- **取消后立即重访**：真实未完成 HTTP body 的旧请求仍在取消清理，原 `Set<page>` 会错误拒绝新请求。红样本见 `cancel-red.log`。现在使用 `Map<page, AbortSignal>`，允许替换已经取消的请求；旧 `finally` 只能删除自身 identity。判断每次实际页任务执行一次，没有逐帧遍历或 RPC。
- **安装 await 期间销毁或取消**：原生绑定准备尚未返回时，owner 可能已经释放 BANK。入口和真实 await 后检查 signal/owner 状态，禁止向已退役存储编码；安装 `finally` 释放临时 buffer。`destroy()` 等待该有限安装 Promise 清理后关闭 Resource key，**不等待 GPU idle**。该故障在原生夹具中真实持住新页绑定 Promise 验证。

这些是资源所有权转换，不能扩展成每帧类型/范围校验。稳定帧没有目录解析、JSON key、GPU 资源创建或完成等待。

## 4. 真实 GPU 验收结果

冻结预算：一次准备、一次浏览器、240 秒上限；本轮一次通过，预算现为 **TERMINAL**。显示模式 2560×1440 / 240 Hz，drawing buffer 与 PNG 均 2560×1440；HDR/AA Off，真实 OffscreenCanvas、Worker rAF、生产 FramePipeline 和 queue/compositor 路径。启动整卡 GPU 11%，可用 RAM 约 37.4 GiB，Node 堆上限 2048 MiB。

| 检查 | 实际结果 |
| --- | --- |
| 根 fallback | 8 簇、504 三角形；第一条 detail Range 故意只发 1 字节并保持未完成 |
| 远离 / 取消 | 126 三角形；过时 Range 取消，不留下资源错误 |
| 立即重访 / 安装 | 再次 Range 成功，安装新增 61 簇；完整可见 29 簇、3500 三角形 |
| 透视切换 | 5000 / 1500 / 800 / 50 m 分别为 126 / 882 / 1764 / 3500 三角形；这些是固定测试视角，选择器没有这些距离常量 |
| 正交切换 | width 10000 / 100 m 分别为 126 / 3500 三角形 |
| 真 submit 拒绝 | serial 594→594；active 保持旧 3500，恢复后接受 126 |
| 接受后 observer 异常 | serial 619→620；scheduler 停止但 active 已为新 3500，恢复仍正确 |
| GPU 安装 | dispatch `[23,23,61,61]`；LOD 切换不重复解码根或细节 |
| draw 区间 | 完整 fine 的真实 bundle 参数包含 `firstIndex=10584, count=10500` |
| 原始根输出 | 安装、取消、切换和故障恢复后的原始位置/法线/索引位均不变 |
| 完整 GPU 数值 | 15797 安装顶点、7080 选中顶点；输出逐值等于先前接受基线，有向位置三角形集合一致 |
| 原始 GLB 对照 | 最大位置差 0.00012508392334 m，最低法线 dot 0.99997913915；正面/侧面/恢复的最大通道差均 **0** |
| 稳定 32 个真实新帧 | serial/submit +32；LOD 扫描、buffer、compute、bundle、queue completion wait 新增均 **0** |
| 准备中销毁 | destroy 确实等待 held binding 结束，随后 buffer/registry=0 |
| 全部销毁 | 候选与参考 Scene 的 buffer/texture/registry/request=0；Resource entries/pages/pending/reservedBytes=0，真实关闭；非预期 WebGPU 错误=0 |

v2 目录解码 13828 B、meshopt 传输 12001 B；原根/细节包为 18919 / 63668 B。detail 精确 Range 为 `bytes=159175613-159239280`，未下载完整容器。目录/root 各两次、detail 三次，第二次目录/root 和第三次 detail 用于独立的准备中销毁检查，不是稳定帧重复请求。候选页转移记录八个零，原始 GLB 两次 fetch 转移记录两个零，均为真实 detach。

## 5. 测试与保留的失败

- **116/116** 受影响 CPU/HTTP/MessageChannel 测试通过；包含 v1 兼容、v2 位保留、损坏球/NaN/循环/assembly/缺覆盖拒绝、真实选择/滞回/正交、取消重访、提交事务和 firstIndex-only bundle 重录。
- main/render/resource/tests 四项目 strict TS 通过。
- 三入口隔离构建通过：main 保留 24 个 main、0 render/0 resource；Scene 238 render、0 main/0 resource；Resource 18 resource、0 main/0 render。543 是 esbuild 全部输入数，不能当成产品文件数。
- 原生验收候选/参考代码与 driver/config/input SHA、实际 bundles/maps 已保存。没有写入正式 `dist`。
- 新增目录测试首次假定真实 fixture 有未使用 child，实际并无此 child，得到 115/116。保留 `cpu-final.log`；改为把实际 internal child 变为没有完整 part 的 leaf 来测试原合同，`cpu-verified.log` 为 116/116。没有放宽产品校验或断言。
- 本轮早先实现红样本、视角/FOV/地心正交夹具失败及上一阶段 failed 记录均保留；本轮通过不改写历史失败。

命令记录（原生预算已关闭，不作为重跑授权）：

```powershell
node --max-old-space-size=2048 tools/nanite/interop/runNativeIncrementalUnit.mjs tools/nanite/interop/nativeRuntimeLodUnitConfig.json
node --max-old-space-size=2048 node_modules/typescript/bin/tsc --project tsconfig.render.json --noEmit
node --max-old-space-size=2048 tools/nanite/interop/runWebNativeRuntimeLod.mjs tools/nanite/interop/webNativeRuntimeLodConfig.json
```

## 6. 证据、回退与未完成事项

证据：`D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-13-native-runtime-lod/`。

- `attempt1/results.json`：原始完整结果；`attempt1/sources.json`、`build/`：实际被测依赖、bundle/source map；PNG/GPU 回读都在同目录。
- `summary.json`：提取的标量与明确未测试项；`preflight.json`：显示/内存/GPU/无重复任务记录。
- `baseline/`、`checkpoint/`、`changes.patch`、`sourceCheckpoint.json`：可核对的前后源码；`compiled/`：本轮隔离普通三入口及 CPU 编译证据。
- 回退应在新的工作目录按 `changes.patch` 和逐文件 SHA 恢复受影响文件；新文件列表见 checkpoint。保留原 baseline、候选和证据，不覆盖用户后续修改，不自动删除文件。Resource 协议为 **16**，任何普通部署都必须同步重建三个入口，不能单独混换 Worker。

**尚未实现或未验收**：物理页淘汰/回收、packed resident 存储、全场景 GPU-driven/indirect、普通 Viewer Native API、HDR/TAA 接入、整段 part03/九段与玻璃、完整场景 240 FPS。本轮未测 FPS/p95/p99/最大间隔/≥25或50ms次数/CPU 帧 wall/GPU pass 时间，不能把功能窗口当性能结果。稳定零分配结论仅覆盖已记录的工厂和选择器，不等同于全场景零 JS 分配或零 Dawn 注销。

下一实施边界是有界驻留与物理淘汰：分别管理覆盖、转码依赖和未提交借用；在父 fallback 已可用且没有未提交借用时才回收子页，再逐步接入正常模型路径和完整场景测试。
