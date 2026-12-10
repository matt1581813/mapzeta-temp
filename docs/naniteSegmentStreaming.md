# 中国尊真实逐段扩展：03 → 03＋04

2026-11-17。状态：**真实两段模型链路通过有限加载、呈现和卸载验收；九段尚未完成**。本轮遇到第一处扩展错误后停止扩大，修复并在独立两段组验证。保留单段组、两段失败组和修复组全部记录；三个组均已终止，不自动追加样本。

## 实际数据与实现

- 沿用真实九段资产，未复制 03 段。04 从原 UE5.9 场景导出 149 个 Nanite、24 个普通玻璃组件，sourceMesh 集合与九段审计完全一致。原始材质、变换、几何精度和簇 LOD 不改。
- 04 完整 2,777 原生页、48 玻璃属性流完成原生产解析器的精确压缩/重建校验。继续使用 GPU meshopt 和加载时 CPU 重建紧凑 metadata；未将 meshopt 几何解码改回 CPU。
- 新 `tools/nanite/interop/combineSegmentCatalogs.mjs` 只合并目录、增加段前缀，保留 SHA、Range、真实 sourceMesh 和原数据文件。不会读入或复制整个几何容器。重复内容/共享实例目前明确拒绝，避免悄悄展开顶部实例。
- `prepareFull03Directories.mjs` 增加显式预期资源/玻璃数量，旧 173/24 默认保持，04 使用 149/24。真实两段共 **322 Nanite＋48 玻璃＝370 组件**，目录 5,721 页、544,176 簇，不能把这些数当作逐帧绘制数。
- 保持 sole Scene Worker 的场景、相机、GPU、原生 rAF、submit；Resource Worker 下载及 CPU metadata，专用端口直连。未覆盖正式 dist/Worker；未接入普通 Viewer HDR/TAA。

## 找到并修复的扩展问题

### 1. 资源入口数量只允许 256

`NativePageStore` 的创建入口将 maximumResources 限制为 256，真实两段已有 322 个唯一 Nanite 资源。上限改为 4,096，默认仍为 4；**独立的 256 MiB metadata 字节预算不变**，LRU 仍按展开后参数计费，不因磁盘压缩变小而少计内存。

### 2. 全 LOD 目录页数被当作同时驻留槽位

调用链：`NativeModelCollection.create → NativeGeometryPool.createManaged → prepareNativeStorage → NativeGeometryPool.create → NativeResidencyState`。

旧实现令默认 maximumResidentPages 等于所有目录页数。单段 2,944 页在 4,096 限额内，两段 5,721 页则在池创建时抛出 `Invalid native residency capacity`。**这次失败尚未进入 FPS 窗口，与 GPU 满载或内存耗尽无关。**

修复只将派生默认值改为 `min(目录总页数, 内部驻留槽位上限)`。全部目录和细节仍保留、仍可按原 LOD 需求换入换出；显式传入 4,097 的无效配置仍拒绝。GPU 字节预算、BANK 数上限、pin/逐出/代际与提交逻辑均不改，也未增加逐帧检查。

原 CPU 容量测试只验证了物理计划，没有真正创建多段 Pool，因而漏掉下游构造器拒绝。新增回归使用真实两段目录调用生产 Pool/Manager，并验证默认成功、显式无效额度拒绝、字节预算和关闭归零。

## 相同条件的短测

实际 NVIDIA/Lovelace、Chrome、2560×1440 主屏原生分辨率，正常 Worker rAF/compositor 呈现，目标 240 FPS。固定同一整栋 UE 机位和 60 秒环绕轨迹；先走完整圈，再各 5 秒预热／12 秒采样。HDR/AA 关闭，仅验模型链路。本次不是单段近景与整栋远景混比，也不是解除同步的离屏吞吐测试。

| 指标 | 03 | 03＋04，修复后 |
| --- | ---: | ---: |
| 到当前视角 ready | 6.251 s | 12.317 s |
| 全测试 HTTP 下载 | 50,208,156 B / 759 请求 | 96,090,528 B / 1,420 请求 |
| 静止 FPS | 239.67 | 239.33 |
| 移动 FPS | 239.75 | 239.33 |
| 移动 p95 / p99 | 4.225 / 4.325 ms | 4.230 / 4.505 ms |
| 静止最大间隔 | 11.485 ms | **30.835 ms** |
| 移动最大间隔 | 16.690 ms | 12.490 ms |
| 静止 ≥25 / ≥50 ms | 0 / 0 | **1 / 0** |
| 移动 ≥25 / ≥50 ms | 0 / 0 | 0 / 0 |
| 移动帧 CPU wall 均值 | 0.354 ms | 0.742 ms |
| 移动整卡 GPU 样本 | 38 / 40% | 38 / 40 / 38% |
| 几何池实际 backing | 190.07 MiB | 191.17 MiB |
| Manager 峰值计费 | 298.90 MiB | 336.98 MiB |
| 浏览器进程树 private 峰值 | 1.13 GiB | 1.52 GiB |
| 整卡显存峰值 | 2,291 MiB | 2,501 MiB |

两组静止和移动采样期新增下载均为 0，当前轨迹在该池中已经收敛。首次 root 到 ready 不等于首个模型像素时间；本夹具准备好整个集合后才交给绘制提供者，尚未验收动态追加段时先发布已有段。

两段加载期有一个整卡 GPU **67%** 样本，已保留；移动采样期为上表的三个样本。整卡读数包含其他进程，Manager 是其自身管理的 buffer 计费，两者均不能当作本场景独占显存。未单独测量 queue.submit 的 CPU wall。

两段移动窗口后的独立 64 帧 GPU 探针均值：选择约 0.187 ms、索引整理约 0.745 ms、surface 约 0.287 ms。该探针在 FPS 窗口外运行；时间戳粒度为 65.536 μs，不将量化到零的样本当作零成本。单段到两段 CPU wall 增长明显，后续扩展须继续记录，不能只依据平均 FPS 宣称成本不变。

**30.835 ms 静止间隔无 trace，原因仍未知。** 不将它归因 GC、复用错误或既有 Dawn 注销机制，也不以单轮短测代替长时间稳定性验证。

## 数据体积口径

GPU 路径实际需要的几何 payload＋紧凑 metadata＋LOD 目录＋合并 catalog：单段约 **281.24 MiB**，两段约 **542.44 MiB**。单段比原 281.03 MiB 稍大主要来自段目录命名空间和合并 catalog，不是重新编码几何。

当前测试目录仍保留未启用的 CPU fallback 路由；把它们也全部打包会得到 498,776,392 / 966,168,241 字节的另一口径，不能当成当前 GPU 路径必需下载。真实测试只按需传输了上述约 50.2 / 96.1 MB，既不是整包下载，也不是云端网络延迟验收。

## 验证、记录和回退

- 40 项相关 CPU 测试通过，包括真实两段目录、生产 Pool/Manager、metadata LRU、GPU 解析边界及集合所有权；四个 strict 工程通过、7 个变更文件 lint 无错误/警告、三入口隔离构建通过（555 输入）。保留中间 tests 类型标注错误及修正日志。
- 修复组 WebGPU 错误 0；退出后 buffer、texture、registry、pending 请求与 Resource metadata entries/pages/bytes 全部为 0。实际测试过程持续提交新帧；不等待逐帧 GPU-idle。
- 独立 UE 导出退出 0，private 峰值约 6.15 GiB；旧 UE FText Smoke Test 等启动错误另保留在 engine.log，不称引擎零错误。未重跑 UE 性能。
- 主要命令：`node --max-old-space-size=2000 --max-semi-space-size=16 .ai/subagents_tasks/2026-11-17/naniteSegmentStreaming/prepare04.mjs`；同目录 `runSegmentNative.mjs native-*.json prepare|run`；`tools/nanite/interop/runNativeResidencyUnit.mjs`；`tools/typecheck.mjs`；`tools/build.mjs`。准确参数、源码 SHA 和实际日志均保存在下面任务目录。
- 计划、配置、conversionProgress、检查日志、源码快照、`workspace.diff`、`changedFiles.json`：`.ai/subagents_tasks/2026-11-17/naniteSegmentStreaming/`。
- 原生完整 `results.json`、sample rows、hostSamples、prepared SHA、PNG、claim：`artifacts/migration/naniteSegmentStreaming/stage-03/`、`stage-03-04/`、`stage-03-04-residency-fix/`。汇总：同根 `summary.json`。
- 数据：`D:/aitmp/mapzeta-nanite/artifacts/migration/naniteSegmentStreaming/`。旧 03 compact 资产只读复用；04 raw、各编码阶段、GPU v1 和 compact 候选各自保留。
- 回退时仅逐文件核对 `changedFiles.json`，恢复本任务 `baseline/` 内的对应改动；新增工具/测试按同盘安全回收流程处理。并行工作区不是整个仓库快照，不能用它覆盖其他会话修改。正式产物未替换。

## 尚未完成

下一段为真实 02，随后 05、01、06、bottom、07、top。九段完整性能、顶部共享实例／MASK、普通 Viewer HDR/TAA、动态添加段时的渐进发布、云端带宽/RTT及更大目录/驻留的长期预算仍未验收。不得把两段约 240 FPS 外推成九段已达标。本轮停在已发现并修复的两段边界，后续使用新阶段记录，不重启任何旧 claim。
