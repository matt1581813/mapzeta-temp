# 内部 UE 手动 SDR Film/LUT 原生消费者验收

2026-10-30，北京时间。状态：独立生产消费者已验收；普通公开UE场景链路仍待接入，完整首版继续。

1460/1460 Node、四环境strict与普通三入口220输入通过。66组浏览器证据中15组本候选实际执行、51组按全部源码/产物SHA相同复用，Scene18/Resource9不变。完整身份见 `artifacts/migration/unrealSdr/checkpoint/provenance.json`。

## 迁入内容与所有权

实现位于 `src/render/features/postProcess/hdr/unreal/`，保持旧内部UE5.7.4手动SDR范围，保留Epic版权和内部项目/团队使用声明：

| 文件 | 实际职责 |
| --- | --- |
| `UnrealSdrSettings.ts` | 27个vec4/432byte的原Film、白平衡、分区调色、gamut、输出参数；独立手动物理相机曝光；仅配置实际变化时推导 |
| `UnrealSdrLutPass.ts` | Backend管理的1024×32 RGB10A2、131072字节LUT及native生成资源；不拥有device、输入Scene或submit |
| `UnrealSdrOutputPass.ts` | 原显式trilinear LUT采样、1.05尺度、一个曝光乘法及最终sRGB输出；借用源与LUT |
| `UnrealSdrDisplayConsumer.ts` | 一个有界LUT和输出读者，same-frame A/B/A顺序、仅accepted提交后发布LUT可复用状态、取消与资源退休 |
| `shaders/unrealSdr.wgsl` | 原完整Film/ACES/白平衡/调色/SDR数学体，未重新近似 |
| `shaders/combineLut.wgsl`、`lutOutput.wgsl` | 原两个native pass入口；固定vertex buffer改为等价vertex_index全屏三角形 |

复用已验收的PostProcessColorPass、uniform页、Shader/pipeline/group缓存、Backend与FrameTransaction。LUT只随实际参数变化编码，属于现有display-output所有者的准备子步骤；它不是新增语义pass编号。稳定帧只执行原输出pass，不生成LUT、不上传不变uniform、不创建稳定GPU对象。每个消费者仅一个LUT，没有逐帧等待GPU完成、新计时器或独立submit。

入口标量合法并不能保证曝光运算及storage补偿的乘积能放进f32；实际推导边界明确拒绝不能表示的结果，保持旧配置。此检查只在真实配置/准备变化处执行，不放入encode，也不重新校验已验证的完整参数结构。

## 原始测试与结果

先冻结正式来源和原测试，再实施实现；原生参考为旧工程已保存的独立HLSL/WARP结果。固定reference包含原HLSL、7组设置、392调色输入和32768中性LUT格点；当前GPU执行没有调用旧引擎。来源和适配见本功能 `reference/manifest.json`、`testAdaptations.json`和`shaderAdaptations.json`。

| 检查 | 结果 |
| --- | --- |
| 原参数 | 7组全部27个vec4逐字段精确相同；3项原曝光公式与非物理相机语义保持 |
| 原独立HLSL数学 | 33160样本，原容差absolute0.00012+relative0.0002不变；最大归一化误差0.04434969475404176，失败0 |
| 绝对误差说明 | 最大绝对误差0.00140380859375发生于原相对容差允许的数值范围；验收按每个样本的absolute+relative联合界限，不用单独绝对上限替代 |
| 原真实LUT | 32768格点/98304 RGB编码，最大差1个10bit编码，所有alpha编码为0 |
| 原显示 | 54组曝光/alpha/颜色，最大差1byte；每组原Scene只增加1个实际submit |
| same-frame A/B/A | 三次真实LUT生成、一次submit；A完整像素一致，B不同，无uniform地址覆盖或错误复用旧committed A |
| 稳定帧 | 24个Worker rAF真实新submit、24输出pass；LUT pass/稳定texture/view/group/buffer/writeBuffer均无增长 |
| 曝光单独变化 | 实际LUT参数身份保持、GPU LUT生成0，资源不新建；真实输出与独立LUT期望相差≤1byte |
| 编码/提交故障 | LUT阶段、输出阶段、submit前、submit后4项故障；accepted增量0/0/0/1；恢复A均有真实新提交且像素相同 |
| native生命周期 | LUT view部分创建失败清理；已创建输出material被扣留后取消，父LUT退休，late native结果回收，前后资源完全相同 |
| 退出 | math/display/事务各阶段和最终textures/buffers/registry均0，非预期WebGPU/页面错误0 |

## 保留的失败和边界修正

- 实现前unit/native构建真实失败，因为必要实现不存在；日志保留，没有用空类或跳过用例制造通过。
- 首次夹具使用数组传Backend的GPUColorDict，strict检查失败；改成已有接口要求的具名RGBA对象。
- 初次原数据fetch路径不在现有HTTP夹具暴露范围。改为将同一份fixture字节复制到built test assets并同时记录源/服务副本SHA，没有扩大HTTP可读目录。
- 两次看门狗失败最终定位为结果传递错误：原生GPUAdapterInfo不能structuredClone，测试已完成却在成功回调postMessage处抛错。独立诊断确认DataCloneError；现发送普通身份字段，成功回调错误也在真实消息边界返回。保留两次超时及诊断，不称为GPU卡顿或产品帧调度故障。
- 迟到material取消时，现有BindGroupCache因父LUT已退休报告`stale or invalidated`。这是实际生命周期取消错误，测试允许该原生诊断，仍要求准备失败且资源恢复；未削弱任何像素、数值或资源核心断言。

## 命令和剩余范围

```text
node artifacts/migration/unrealSdr/prepareReference.mjs artifacts/migration/unrealSdr/referenceConfig.json
node artifacts/migration/unrealSdr/materializeShaders.mjs artifacts/migration/unrealSdr/materializeConfig.json
npm test
npm run typecheck
npm run build
npm run test:unrealSdr
node artifacts/migration/imageryPersistentCache/runRegressions.mjs artifacts/migration/unrealSdr/regressionConfig.json
node artifacts/migration/unrealSdr/captureCheckpoint.mjs artifacts/migration/unrealSdr/captureConfig.json
```

freeze命令使用wx，已有参考不覆盖。checkpoint保存相对上一普通Cesium HDR快照的差异、完整来源和回滚说明；未执行回滚或替换旧正式Worker。

下一功能是普通UE场景集成：UE独立线性输入解释、共同辐射度合成、初始化/运行时Cesium↔UE↔关闭、参数变化、日月/大气/Bloom、原子resize与失败恢复。目前公开enabled+unreal继续明确拒绝，不能把本独立消费者叫作普通UE链路完成。完整MRT/motion及原8状态、TAA和主屏20层综合性能继续。无新增FPS/CPU/GPU/GC/长停顿结论；129层保持停止。
