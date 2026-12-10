# TAA 与 HDR 显示的 MRT 合并

2026-11-09。状态：**Source 候选功能与离线短测门禁通过；原20/100层场景、GC及长尾收益尚未验收，正式 Worker 尚未替换。**

## 本次变化

启用 TAA 时，原来的“颜色/深度历史 resolve → 最终显示”合并为一次真实 MRT 绘制：

| 附件 | 格式 | 内容 |
|---|---|---|
| 0 | rgba32float | 原有线性颜色历史，包含覆盖 alpha |
| 1 | r32float | 原有光栅深度历史，保留背景负值标记 |
| 2 | 原画布 UNORM 格式 | Cesium 或 UE 的曝光、显示变换和编码结果 |

TAA/HDR 主链的应用 pass 从每帧4个降为3个；其他天体、Bloom、影像准备和浏览器隐式 pass 另计。Off 仍为3个。没有池化一次性 encoder，没有改变 opaque、原生 Worker rAF、真实提交、限帧器或纹理退休。

原 WGSL 数值函数在准备时组合并按两个固定家族缓存，线性历史不包含 tone mapping/gamma/蓝噪声。两个固定历史角色的视图、绑定和参数数组保持复用。UE LUT 内容及蓝噪声相位仍仅在原提交接受后提交。

后处理图使用显式 temporal-display-output 物理合同，同时声明两个线性 history 写入和一个 encoded presentation；它同时计为一个 temporal/display/output，原单独 display-output 仍禁止历史写入。原有语义 pass 分类保持。这不是新的空执行器。后续若要在 TAA 和显示之间插入真正的线性后处理，须重新拆分物理执行，不得把显示结果写入历史。

## 验证

- 四个 TypeScript 工程通过；受影响后处理 CPU 测试15/15通过。
- 冻结原版与候选，真实 GPU 组件 Cesium/UE × Off/TAA 对照：32,768个显示字节差异0；两条TAA路径共212,992个历史字节完全一致，包括全部六个目标。
- 24个稳定提交：TAA应用pass96→72；新建texture/view/group/buffer为0。普通Viewer的Cesium稳定窗口中pipeline新增为0，基线与候选writeBuffer调用均为3次/帧。
- 普通Viewer的真实glTF、两种HDR切换、resize、TAA启停、准备失败重试、提交拒绝及提交后observer失败通过；拒绝不推进角色，已接受帧只推进一次。最终GPU/请求为0。
- 两条现有画质门禁各执行一次：各34个真实GPU数值用例；8相位静止、刚体移动、相机移动、切镜、显隐通过。UE双对象相反运动及非黑背景部分露出通过。原阈值不变，错误为空，最终GPU/请求为0。
- 全程仅回环/内嵌资源，未联网下载；无129层测试。

## 成本与限制

三个附件为24 bytes/sample，UE为7个采样纹理，符合当前WebGPU基础限额；未宣称手机实机60FPS通过。Cesium合并块为192+64=256字节，稳定帧逻辑打包比原resolve多64字节；UE为192+16=208字节。实际上传字节及独立GPU执行时间未测；整卡GPU占用已完成下述短测，不能把减少pass直接换算成GPU时间收益。

本轮没有运行20/100层性能、原生wire注销账本、ETW、GC长测或完整投影/地球组合回归。不能宣称原来的长停顿已修复。只减少了一个可证实的应用RenderPassEncoder创建来源。

## 离线短性能对照

唯一基线→候选配对，每版静止30秒、移动60秒，2560×1440@240Hz、本地真实地理坐标glTF、UE HDR＋TAA、0影像层，globe:false、地球与大气关闭。真实Worker出帧／提交，离线执行；预算2/2 completed，无追加测试。

| 指标（基线→候选） | 静止 | 移动 |
|---|---:|---:|
| FPS | 240.00→239.70 | 239.85→239.57 |
| 平均帧CPU wall ms | 0.19024→0.15448 | 0.19228→0.19217 |
| 整卡GPU平均 | 38.50%→33.93% | 35.64%→34.15% |
| 最大间隔 ms | 7.9→26.2 | 33.3→30.1 |
| ≥25／50ms次数 | 0／0→1／0 | 1／0→1／0 |
| Scene V8 GC次／秒 | 0.767→0.900 | 0.767→0.783 |

预设FPS／间隔／GPU及明显回归观察线全部通过。只有一对，静止CPU改善与GPU下降仅是本次观测；移动CPU基本持平，GC频率未下降。候选移动整卡显存峰值2892MiB，高于基线2484MiB，未采进程专用显存归属；不可据此断言泄漏或排除项目影响。

全部三次≥25ms间隔与已记录同线程GC／清扫scope重叠均0。GC轻trace没有新GPU服务栈或ACK／Viz链，不能沿用旧热点直接归因或称长停顿已修复。两版错误为空，恢复成功，最终GPU／请求为0、两个Worker正常关闭。

详见[短测完整结果](../../artifacts/migration/performance/temporalDisplayFusion/performanceComparison/results.md)，包含原始报告、trace、内存、命令和验收边界。固定38.45MiB测试记录器不计作纯产品内存；本轮关闭GPU factory包装，未观察的对象计数不能当作0。

## 证据、回滚与正式状态

完整记录在 `artifacts/migration/performance/temporalDisplayFusion/`：baselineManifest、baselineSource、candidateManifest、product.diff、各实际测试报告与sourceStore。

修改7个已有产品文件，新增TemporalDisplayResolve.ts；main/resource/shared、Backend/Runtime/限帧器及计算包未改。正式40项产物全部匹配现有buildMetadata，未替换dist。

性能收尾再次核对309个基线快照、310个候选源码和40个正式产物SHA全部一致。测试Worker带观测器，不可直接固化；普通三入口正式构建及最终产品验收尚未执行。原delivery.json保留历史，新增deliveryAfterPerformance.json记录短测后状态。

回滚须先核对candidateManifest，再仅撤销product.diff中的本因素；新增文件按安全回收规则处理。不得用冻结src整树覆盖后续修改。两个有限预算均终止，无自动追加测试。
