# UE / Web 共享格式：小样互操作结果

后续状态：[同夹具热身配对复核](naniteSharedPackageWarmupPair.md)已完成，front/side 两视角均逐像素相同。以下是前轮失败的历史记录，保留原结果与预算，不覆盖为通过。

日期：2026-11-12。**部分通过，整体视觉门禁失败；本轮原生运行预算已结束。**

已经实现原生导出、meshopt 编码和 UE 同包回读原型。侧面截图完全一致，正面仍未达到冻结的每通道差值 ≤2 门槛，因此不能宣布共享格式验收完成，也不扩大到完整 03 或九段。

## 范围与版本

- UE5.9 Preview 固定提交：`726c6b8ecaf688541ecab4dac2c4829a86afec84`。
- 中国尊 03 同一空间区域：1 个不透明 Nanite 网格、2 个普通玻璃网格，共 3 个组件。保留原变换、材质、双面、索引顺序、已有量化及全部构建出的 Nanite LOD。
- 原生块、层级和流送依赖沿用该提交的私有布局；普通玻璃及 Nanite fallback 导出实际 position/tangent/UV/index、section 和 bounds。没有去 UV、重新量化、合并或重新简化。
- 两类几何都实际使用 meshopt。Nanite 原生块按 4 字节记录编码，普通属性按真实 stride 编码，普通索引使用保序 `indexSequence`。
- Node 参考编码/解码为已安装的官方 `meshoptimizer 1.1.1`；UE 原生解码器取自官方 `v1.1`，源码 SHA 与 MIT 许可保留在证据中。本轮跨版本组合实际回解通过，不代表任意版本兼容。
- 画面固定为 2560×1440、Unlit、AA 关闭，与冻结模型基线一致。这不是最终 HDR/TAA 画质或 240 FPS 验收。

维护源码：[工具目录](../tools/nanite/interop/README.md)。隔离编译工程位于 `D:/aitmp/mapzeta-nanite/.tmp/.build/streamingInterop/ueProject59`。

## 实际链路

1. 原生导出仅物化选中 Nanite 网格的 DDC 流送数据，保存 root/stream、层级、依赖、标量及普通几何数据。
2. Node 编码 18 个块，再由真实 meshopt decoder 回解，逐字节比较全部有效内容和补齐字节；发布带长度、stride、模式、CRC32 的清单。
3. 候选从空的 `/Engine/Maps/Entry` 启动，使用 C++ meshoptimizer 解码，并进行长度、布局、索引范围与 CRC32 检查。
4. 从包构造新的 transient `UStaticMesh` / `UMaterial`，填入 RenderData/Nanite 资源，未调用几何 Build 或重新简化。
5. 检查实际 SceneProxy：1 个 Nanite、2 个普通玻璃；原 3 个几何资产没有加载。再对相同 front/side 视角独立比较 PNG。

候选把所选网格的完整 stream 字节先放入内存 `FBulkData`，由 Nanite 后续按需上传。这仅验证包互操作，没有验证 HTTP 按需请求、细节块取消或网络流送。

## 实测体积

| 内容 | 原始字节 | meshopt 字节 | 减少 |
| --- | ---: | ---: | ---: |
| 两个普通玻璃网格 | 145,092 | 49,388 | 65.96% |
| Nanite fallback 几何 | 85,392 | 31,547 | 63.06% |
| 真正 Nanite root/stream/metadata | 585,873 | 416,291 | 28.95% |
| 全部 18 个 payload | 816,357 | 497,226 | 39.09% |
| 清单 | 7,731 | 9,753 | 增加 2,022 字节 |
| **包含清单的包** | **824,088** | **506,979** | **38.48%** |

统计包含候选必需的几何和清单，诊断用 `packResults.json` 不属于运行输入。没有外层 Zstandard。小样不具备九段代表性，不能据此预测九段发布体积。

## 门禁与失败保留

| 项目 | 实际结果 |
| --- | --- |
| Node 真实 codec 自检 | 2/2 通过：补齐、12 字节位置、保序索引、已有输出拒绝、错误 CRC 拒绝发布 |
| 实际 18 块 Node 精确回解 | 通过 |
| UE 原生解码、CRC 与布局 | 完成，无该路径错误 |
| 实际几何路由 | 修正后 1 Nanite + 2 普通，源几何未加载 |
| side，最大通道差 / 变化像素 | **0 / 0，通过** |
| front，最大通道差 / 超阈值像素 | **242 / 8,522，失败** |
| 原性能输入 SHA | 2,381 个文件，变化 0 |
| 最新采样修正 | 编译通过，**未原生运行验证** |

### 已确认并修复的工具错误

第一次回读调用 `SetMaterialUsage(MATUSAGE_Nanite)`，在 `-game` 模式没有自动补齐 Nanite usage，实际走了普通 fallback。日志明确报告 `missing usage flag Nanite`。这不是压缩格式已经损坏的证据。

改为材质构造时 `SetUsageByFlag(MATUSAGE_Nanite, true)`，随后 `PostEditChange()`，并检查实际 proxy 路由。计划允许的唯一修正运行确认路由恢复，side 随之逐像素相同；front 仍失败。初次失败数据完整保留。

### 正面差异仍待归因

front 的主要差异是白色骨架与黑色/玻璃颜色之间的覆盖变化，不能只凭此认定为 LOD、透明排序或压缩错误。

已查到截图夹具的实际边界缺陷：从 `BeginPlay` / 设置相机时开始计 8 秒，启动资源与初始 deferred commands 可能消耗热身时间。修正候选的 world-up 为 09:54:35.048，初始命令在 09:54:43.251 附近才执行，front 在 09:54:43.652 截图。日志短帧计数会循环，不能把 `[1]` 当作绝对首帧。

维护源码已改成：相机切换后至少推进 2 个实际帧才开始 8 秒计时，截图还要求至少推进 64 帧，保存完整 `GFrameCounter`、已推进帧数与热身 wall 时间。它只改变诊断截图边界，不改变产品帧调度。这不能证明 Nanite 驻留已收敛，也尚未证明它解释了全部 front 差异。

这份修正在隔离工程编译成功，见 `build-warmup-run/run.json`；没有进行第 4 次原生运行，也没有新截图覆盖上述失败。

## 执行与资源记录

原生预算为一次导出、一次回读、最多一次明确工具缺陷修正，共 3 次，均已执行，进程退出码均为 0。退出 0 仅表示采集结束。离线像素校验现在在视觉失败时返回 1，避免误报通过。

导出 private 峰值约 5.51 GiB；最终修正候选约 3.74 GiB，working set 约 2.44 GiB，未触发 12 GiB 上限。一次入口整卡 GPU ≥60% 时拒绝启动，负载恢复后才继续。保留已有 FText smoke 错误；未据此声称原生日志全零错误，也没有本轮 FPS/显存/解码计时结论。

原 UE 工程、模型输入、引擎和正式 MapZeta Worker 未被替换；工具只在隔离工程编译。没有 Git 操作、清理或发布。

## 证据与复查

证据根：`D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-streaming-format-small`。

- `plan.md`：运行前冻结范围与预算。
- `raw/manifest.json`、`encoded/manifest.json`：原始与候选包。
- `source-run/`、`candidate-run/`、`candidate-corrected-run/`：全部原生结果，含失败。
- 对应 `*-capture/`：固定视角 PNG 与路由记录。
- `verification.json`、`size-breakdown.json`、`front-difference-classification.json`：离线校验。
- `Source/`、`Source-material-corrected/`：曾经实际运行的两个源码版本；`Source-next-capture/` 是后续热身修正快照。
- `Source-capture-warmup-compiled/`、`capture-warmup-source-identity.json`、`build-warmup-run/`：最新源码和编译记录，不能与已运行版本混同。
- `completion.json`：本轮终止状态与未完成项；`vendor-identity.json`：原生 codec 来源。

只分析保存数据的命令见[工具说明](../tools/nanite/interop/README.md)。不需要启动 UE。

## 后续顺序

1. 另行冻结有限的同夹具基线/候选视觉验证预算。保持原阈值，记录完整帧边界；若仍失败，再定位几何驻留与实际覆盖，不扩大场景。
2. front/side 均通过后，才扩完整 03，补齐语义布局与 Web 实际消费者。
3. 两端消费同包后，验证真实 HTTP 请求、首屏/收敛字节、取消/重访、解码/安装和工作集，再决定终版布局。
4. UV 删除、Zstandard、九段及 HDR/TAA 240 FPS 分别验收。目前均未完成；不以本小样体积替代这些结果。
