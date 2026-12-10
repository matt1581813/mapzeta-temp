# TAA 固定目标与提交历史验收

2026-10-30。从前向/MRT 的3162文件检查点继续。**1507/1507 Node、core构建及四环境strict、普通三入口432输入/输出字节保持不变、Scene20/Resource9；73组有效浏览器门禁，1组本轮实际执行、72组完整相同SHA复用。** 原测试先迁，缺实现失败保留。

## 本切片完成的功能

`src/render/features/temporalReconstruction/TemporalHistory.ts`迁入原`SceneWebGPUTemporalHistory`的六目标所有权、双角色轮换、候选/上一成功提交参数和显式失效。它尚未由普通Scene调用；默认运行链没有新增资源、pass或消息。普通地形/模型motion、reactive、八相位抖动、resolve和两条HDR的完整TAA质量仍待接入。

| 目标 | 数量 | 格式 | 存储 |
| --- | --- | --- | --- |
| motion | 1 | rg16float | 4 B/pixel |
| surface | 1 | rg32float | 8 B/pixel |
| 历史颜色 | 2 | rgba32float | 32 B/pixel |
| 历史深度 | 2 | r32float | 8 B/pixel |

合计固定六纹理、**52 B/pixel**。保持原FP32历史，不以FP16替代。surface约定保留：x为真实表面原始深度；y为刚体预期的上一深度、地形0或无效-1。这里接受了其存储合同，并未声称普通几何已产生这些值。

GPU由已有Backend负责实际分配、视图、注册和帧编码安全退休。创建时一次准入尺寸，部分parent/view失败回收所有已创建父纹理。固定视图和两个immutable frame记录不随帧创建；销毁先撤销本所有者的目标引用，再交给Backend退休父纹理。没有独立提交、GPU-idle等待、RPC、timer或额外cache。

候选参数从实际Camera FrameView同步复制，CPU矩阵、时间、曝光与jitter仍双精度；额外持有实际current/previous Camera high/low及rotation-only relativeViewProjection，不从inverseView重建权威位置，也不保留可变FrameView。discard不推进readIndex、serial或上一参数；实际接受后即使observer抛错也必须发布。投影类型改变使历史无效，普通正交移动引起的宽度变化保留有效运动。

beginFrame只保留实际重入、销毁和设备代际判断：这些所有权可以在prepare后改变，已用测试验证其失败路径；帧内不重复尺寸、类型、Schema或配置检查。帧内销毁仍会收到原事务结算，因此结算只关闭旧事务，不能重新激活已退休的历史。

## 原测试与补充

`tests/render/temporalReconstruction/TemporalHistory.test.ts`保留原三项历史断言：六目标/20帧不分配及idempotent释放；discard不发布矩阵/曝光/时间/jitter/角色；投影切换和重入拒绝。执行端改为现有Camera/Backend接口，矩阵保持由真实core/Camera产生。

另6项验证实际Camera半值、固定容器及无别名、正交宽度/显式reset、parent/view部分失败、创建尺寸和设备/销毁/不匹配结算。mock仅在CPU规格的外部GPU分配端口；实际历史算法没有复制进测试。

`npm run test:temporalHistory`通过`tests/browser/temporalHistory/index.html`将真实canvas转给Worker，在已有Backend/frame事务内验证7项native门禁：

1. 六种原格式与原生纹理读值。
2. queue拒绝时保留角色、实际相机半值、时间和曝光。
3. retry只轮换一次，旧角色颜色仍然完整保留。
4. 原生已接受后的observer错误仍发布历史。
5. 新候选第三个native view失败不污染旧历史或泄漏父纹理。
6. 20个稳定真实提交不新增所属GPU对象或上传。
7. 当前encoder已引用目标时销毁：提交前6个父纹理仍由Backend持有；提交后资源归零，已经编码的像素仍能读出，已销毁历史保持无效。

这是有限手动帧/常量clear生产者的存储与生命周期夹具，不是普通运动矢量/resolve替身，也不是rAF性能或TAA画质验收。复制读回在原encoder中；只有有限测试map读取等待，不调用onSubmittedWorkDone或新增提交。

## 实际结果

硬件NVIDIA/Lovelace，零WebGPU错误。16×8目标总6656字节。原生读值精确为motion `[.25,-.125]`、surface `[.75,-1]`；首个颜色 `[.125,.25,.5,1]`，retry颜色 `[.75,.5,.25,1]`、深度`.5`，旧颜色角色保持原值。

20次稳定提交：所属textures **9→9**、views **8→8**、bind groups **0→0**、writeBuffer **0→0**，accepted submits **3→23**。创建总数包含此前的部分失败候选；不是每帧分配量。正常presentation view和一次性encoder仍按WebGPU生命周期产生，不把它们伪装成池化对象。最后textures/buffers/registry全0。

命令与记录保存在`artifacts/migration/temporalHistory/`：`test-before.log`、`unit-final.log`、`typecheck-final.log`、`ordinaryIdentity.json`、`regressions/results.json`。最终native路径以回归账本为准。普通构建本轮未重跑；已逐项核对432源码及全部已构建输出与上一验收字节一致，新类由strict render和真实native consumer编译、执行。

原来源/测试及SHA在`reference/manifest.json`。完整[检查点](../../artifacts/migration/temporalHistory/checkpoint/provenance.json)包含源码、结果、差异与回滚方式。没有修改旧正式Worker、计算包、协议或创建代理，没有删除文件。

## 后续

继续八相位投影抖动、真正普通地形/模型MRT motion及表面变化代际，然后完整resolve/HDR/TAA原数值与质量门禁。原22组GPU数值、双刚体、部分反遮挡、切镜/显隐/曝光/profile/resize/失败恢复及主屏20层初始化/完全就绪静止/移动加载性能仍为完整目标。129层停止。此项不能计为完整模块13或首版完成。
