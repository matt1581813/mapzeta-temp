# 共享包：同夹具热身复核通过

后续：[稳定资源内根引用](naniteCanonicalReferences.md)已实现并通过小样验收。本文保留前一步配对复核的实际范围和结果。

2026-11-12。**本轮小样视觉门禁通过；最终共享流式格式尚未完成。**

原生导出与 meshopt 同包回读使用同一份已编译热身修正。正面、侧面都与源几何逐像素一致，未放宽每通道差值 ≤2 的原阈值。本轮只运行 1 次导出、1 次回读，预算已结束，没有扩大到完整 03 或九段。

## 实际结果

| 门禁 | 结果 |
| --- | --- |
| 两次原生进程 | 退出 0，无超时或内存预算终止 |
| 新导出包 → meshopt → 实际 decoder | 18 块逐字节回解通过，包括补齐和保序索引 |
| 实际 UE 候选 | 1 个 Nanite proxy + 2 个普通玻璃 proxy |
| 原 3 个几何资产 | 候选未加载，从空 `/Engine/Maps/Entry` 构造 transient 网格 |
| front | 最大通道差 0，变化像素 0；两图非黑像素均 174,222 |
| side | 最大通道差 0，变化像素 0；两图非黑像素均 219,900 |
| 原性能输入 SHA | 2,381 个文件，变化 0 |
| 原生分辨率 | 2560×1440，Unlit / AA off，保持冻结渲染设置 |
| 含清单体积 | 824,088 → 506,979 字节，减少 38.48%，与前轮小样相同 |
| 独立离线门禁 | `verifyNativeInterop.py --paired-capture`，退出 0 |

仍是同空间的 1 个不透明 Nanite 网格和 2 个普通玻璃网格。上述体积不代表九段，不包含尚未实现的终版容器、HTTP 或 Web 消费者。

## 采样边界现在有实际记录

| 运行 / 视角 | 完整帧计数 | 切换视角后推进帧数 | 实际热身秒数 |
| --- | ---: | ---: | ---: |
| source / front | 3,967 | 3,962 | 8.003 |
| source / side | 9,383 | 4,033 | 8.002 |
| candidate / front | 2,935 | 2,935 | 8.002 |
| candidate / side | 6,953 | 3,014 | 8.002 |

每次切换相机后先推进至少 2 帧，再开始 8 秒热身；截图还要求至少推进 64 帧。四次实际采样都满足约定。没有改产品限帧器、Nanite LOD、材质、相机或画质。

新旧 source 的两个视角也逐像素相同；新 candidate 与本轮 source 两视角精确一致。这支持前轮正面失败与启动期间早采样有关。没有额外关闭修正再复测，因而不把这一个配对结果推广成所有启动画面差异的统一根因，也不把计时/帧数条件称为 Nanite 全驻留证明。

## 新发现：已注册层级里有运行时 GPU 地址

对照前轮导出时，18 块里只有 `mesh2.HierarchyNodes` 不同：3,120 字节中有 8 字节变化，涉及 4 个 uint32 `ChildStartReference`。最初额外预检错误地要求两个进程导出的所有原生字节恒等，触发断言；该失败保存在 `source-prepack-validation.json`，没有抹去。

核对实际 UE5.9 源码和这份 root fixup 数据，发现这四项正好都是注册时要重定位的根簇引用：

| 层级字节偏移 | node / child | 簇起始索引 | 前次 GPU 页索引 | 本次 GPU 页索引 |
| --- | --- | ---: | ---: | ---: |
| 140 | 0 / 0 | 6 | 4,861 | 4,429 |
| 156 | 0 / 1 | 2 | 4,861 | 4,429 |
| 172 | 0 / 2 | 0 | 4,861 | 4,429 |
| 3,068 | 12 / 3 | 12 | 4,861 | 4,429 |

来源调用链：

1. `Engine/Public/Rendering/NaniteResources.h:59` 定义 `FPackedHierarchyNode`，每节点 240 字节。
2. `Engine/Internal/Nanite/NaniteFixupChunk.h` 给出根页 fixup 的 group、part 和 hierarchy location。
3. `Engine/Private/Rendering/NaniteStreamingManager.cpp:2913` 用接收进程的页池索引与资源根页编号计算 `TargetGPUPageIndex`。
4. `:2916` 改写 CPU `ChildStartReference`，随后 `:2934` 上传层级。

四个差异均由这份未变化 root fixup 覆盖，低 8 位簇索引保持相同。只在离线临时数组中去掉这四个已证实的地址差异，其余所有层级字节完全相同；没有修改原始块或候选块。

因此，跨进程原生导出字节差异保留为诊断项，不将它当作模型几何已变化。冻结的**本次源包到本次候选精确回解、相同元数据、原输入 SHA、真实路由和视觉门禁**全部保留。候选启动前的判断记录见 `pre-candidate-identity-decision.md`。

最初的离线 fixup 解析器误用 dependency flag bit31；实际引擎是 bit30。修正脚本和结果分别为 `analyzeHierarchyRelocation.py`、`hierarchy-relocation-proof-corrected.json`，原诊断输出保留并标记 superseded。

**格式设计要求：正式包需要稳定的资源内引用，在安装时由两端重定位；不能把已注册 CPU 层级中的运行时 GPU 地址作为规范化存储或内容缓存身份。** 当前 UE 初始化会重写这些根引用，故小样能正确回读；这不自动解决 Web 消费、跨版本布局和流送的问题。

## 资源与错误

- source：private 峰值约 5.52 GiB，working set 约 3.81 GiB。
- candidate：private 峰值约 3.68 GiB，working set 约 2.35 GiB。
- 均低于 12 GiB 上限；入口满足空闲 RAM ≥16 GiB 和整卡 GPU <60% 的脚本门禁，运行时最低空闲内存大于 8 GiB。
- 两个日志各保留一次既有 FText smoke 错误。定向扫描未发现新的 Nanite usage、探针失败、GPU crash 或 device-removed 日志；不宣称日志零错误。
- 这不是 FPS/解码吞吐或整卡 GPU 占用测试，不从帧计数推算性能成绩。

## 文件、复查与回滚

源码修改只有离线工具 `tools/nanite/interop/verifyNativeInterop.py`：新增配对模式、记录真实截图边界、原生完成状态和跨导出差异。C++ / DLL 使用前轮已编译版本，本轮没有修改原生渲染代码。

证据根：`D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-streaming-format-warmup-pair`。

- `plan.md`、`config.json`、`input-identity.json`：新轮次冻结范围、输入和二进制身份。
- `source-run/`、`candidate-run/`，及对应 `*-capture/`：两次真实运行、内存记录、PNG 和完整采样帧数。
- `raw/`、`encoded/`、`pack.log`：本轮新生成的两类几何包，未复用旧截图冒充候选。
- `verification.json` / `verification.log`：实际门禁结果；`completion.json`：本轮终态。
- `source-repeat-pixel-comparison.json`、`hierarchy-word-diff.json`、`hierarchy-relocation-proof-corrected.json`：跨轮诊断及出处。
- `Source/verifyNativeInterop.py` 为运行前工具版本；`Source/verifyNativeInterop.preCandidate.py` 是候选前修正跨进程比较语义的版本。原生 `.h/.cpp` 没有变化。

复查保存数据的命令（不启动 UE）：

```powershell
python C:/gitcode/web/mapzeta/tools/nanite/interop/verifyNativeInterop.py D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-streaming-format-warmup-pair --paired-capture
```

预期退出 0。前轮失败报告和三次原生结果保持原样；不将旧失败改写为通过。正式 Worker、原 UE 项目、模型和引擎未被候选替换，无产品回滚动作。

## 下一步

先确定不含运行时地址的资源内引用和块布局，再扩完整 03 的同包验证；随后接 Web 实际消费者和 HTTP 按需流送。语义 meshopt、去 UV、Zstandard、网络首屏/收敛、九段与 HDR/TAA 240 FPS 仍须分别验证，当前没有这些完成结论。
