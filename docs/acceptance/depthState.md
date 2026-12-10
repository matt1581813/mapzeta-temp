# Reverse-Z 深度投影准备切片验收

日期：2026-10-28，北京时间。独立生产计算组件通过 CPU 与真实 GPU 数值验证；尚未连接正常 Scene 相机/绘制链。

## 实现与执行边界

`src/render/scene/ViewDepthState.ts` 由正式源码 WebGPUSceneDepthState 移植，保留无限远透视 near/d、有限正交、非对称 XY、解析逆矩阵、两类 revision、不可变已发布快照及失败保留旧状态。

旧 update 改名 prepare，职责是实际视图/投影/尺寸变更时准备可保留状态；稳定帧消费者通过 getSnapshot 直接读取。该入口的参数校验不能被重新放进逐帧/逐 draw 路径。后续 Camera/View 的逐帧可变矩阵另有所有者；本组件不要求每帧克隆不可变视角快照。

core 的 Matrix4 数字下标只读类型通过公开 setRow/unpack 及可复用数值暂存适配，没有修改 node_modules 或关闭严格检查。两轮类型失败日志已保留。

## 验证结果

测试与真实页面/硬件 Worker 先迁，保留缺实现失败，然后迁实现。

- 原 11 项 CPU 规格全部保留，数值期望、不可变性、失败发布约束均未放宽。累计 143/143 单元通过。
- main/render/resource/tests 四种 TS 环境通过；正常三个产品入口构建通过。
- 额外测试 Worker 直接导入生产 ViewDepthState，将其矩阵送入真实 WebGPU compute/readback：9 个样本通过，包含 100 米/1 千米/100 千米/2000 千米原 float32 距离误差门禁、非对称透视和正交近远平面。
- 非预期 GPU/页面错误为零；测试设备和三个缓冲区在完成或失败时释放。
- 原框架 7 组浏览器回归通过。

证据：[硬件结果](../../artifacts/migration/depthState/browser/2026-10-27T16-51-36-813Z/results.json)、[硬件实际源码身份](../../artifacts/migration/depthState/browser/2026-10-27T16-51-36-813Z/testBuildMetadata.json)、[来源/完整命令记录](../../artifacts/migration/depthState/provenance.json)。

正常产品 Scene 还未导入该类，当前普通 Worker 仍为真实清屏路径。硬件测试证明的是生产矩阵在真实 GPU 上的数值行为，不等于完整地球/模型颜色深度、culling/public far、DepthPlane、结构深度代次、TAA 重建或原完整 Reverse-Z 套件通过。没有运行整屏性能或重新启动 129 层测试。
