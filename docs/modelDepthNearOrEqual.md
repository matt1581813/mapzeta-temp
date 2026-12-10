# 模型深度比较与 UE 对齐

2026-11-16，用户明确选择常规模型与已核对的 UE5.9 常规表面路径使用相同的近端或相等语义。

## 产品改动

`src/render/features/model/StaticModelProgram.ts` 的普通颜色/HDR 与 TAA/MRT 两处比较函数改为 `greater-equal`。普通不透明写深度，普通半透明玻璃只读深度；Reverse-Z、depth32float、clear0、原 source-over、剔除、high/low、CPU 双精度 MVP、帧管理和资源所有权保持原契约。没有新增产品 pass、配置开关或逐帧检查。

普通 glTF 与原生几何/玻璃复用这份模型程序。地球及专用检查管线没有机械改动；影像覆盖和天体已经使用 greater-equal。尚未实现的深度预通道不添加占位 pass，未来着色是否采用 equal 由实际依赖决定。

UE 参考是本机 `D:/ue_code/UE_5.9-preview-source`：`RHIDefinitions.h` 中 `CF_DepthNearOrEqual = CF_GreaterEqual`，`TranslucentRendering.h:148` 的常规半透明辅助函数在启用深度测试时选择该比较并关闭深度写入。这里不宣称 UE 所有专用 pass 都使用相同状态。

## 验收

### CPU 与构建

- 新检查通过真实 StaticModelProgram/TemporalSurfacePipeline 工厂，在 native 创建边界捕获18份生产描述符：普通/HDR不透明6、普通/HDR玻璃6、TAA/MRT不透明6。所有比较均为 greater-equal，玻璃6份均不写深度，TAA仍保留原三个输出。
- 修改前的新断言失败于旧 greater；修改后8项直接相关测试通过，369项受影响测试通过。
- 四组 strict、独立原生夹具 strict、修改文件格式/lint、三入口隔离构建均通过。构建记录549个输入；工程同期已有独立云/时序模块变动，本次未覆盖或撤回这些修改。
- 正式 dist/Worker 没有替换。没有跑全仓回归或复用旧预算。

### 一组原生功能验收

一个浏览器、60秒看门狗、主屏和drawingBuffer为2560×1440、实际NVIDIA。通过真实Resource直接通道、Scene、NativeRootPrimitive、StaticModelProgram、FramePipeline、Worker rAF和原Backend提交并呈现；不以CPU模拟深度测试或替代着色器出图。

固定小三角形位于ECEF基点6378137，保留实际高低位相减。相机和模型基点一致，顶点局部z=-4；同深度案例使用完全相同几何和放置矩阵，以直接验证相等比较。正常帧持续出新图像，截图取屏幕中心像素。混合量化容差在运行前冻结为1字节；不透明主色必须精确。

| 用例 | 透视实际RGBA | 正交实际RGBA | 验证内容 |
| --- | --- | --- | --- |
| 共面后画蓝色不透明 | 0,0,255,255 | 0,0,255,255 | 相等深度允许后画表面通过 |
| 红底上共面绿色玻璃，alpha=0.5 | 128,127,0,255 | 128,127,0,255 | 相等深度玻璃参与混合 |
| 玻璃在红底后方 | 255,0,0,255 | 255,0,0,255 | 更远片元仍被拒绝 |
| 玻璃在红底前方 | 128,127,0,255 | 128,127,0,255 | 更近片元正常混合 |
| 前方玻璃之后画中间蓝色不透明 | 0,0,255,255 | 0,0,255,255 | 玻璃未写深度，后续中间表面仍通过 |

10/10通过；原生还编译了真实模型HDR与TAA变体，无WebGPU错误。queue.onSubmittedWorkDone调用0，最终GPU buffer/texture/registry/请求为0，真实Resource Worker关闭，内部metadata为0。

本组没有测FPS或完整HDR/TAA效果，不作为第二阶段完整模型性能/普通呈现/两条HDR-TAA验收通过；没有声明原生几何新增了TAA输入、透明MRT或透明运动矢量功能。原严格greater的第二阶段基线、拒绝候选与根因读回全部保留，不把新语义下的图像拿去放宽旧精确门禁。

## 文件与恢复

- 产品代码：`src/render/features/model/StaticModelProgram.ts`。
- 回归：`tests/render/NativeRootPrimitive.test.ts`、`tests/render/NativeModelCollection.test.ts`。
- 深度约定：`docs/coordinatePrecision.md`。
- 冻结计划、源码快照、命令日志：`.ai/subagents_tasks/2026-11-16/modelDepthNearOrEqual/`。
- 原生源码/构建身份、10张截图、像素及资源结果：`artifacts/migration/modelDepthNearOrEqual/`。
- 三入口隔离构建身份：`artifacts/migration/modelDepthNearOrEqualBuild.json`。

若需要回到旧比较语义，只恢复本任务源码快照中的两处比较及对应测试/文档；不要整体覆盖模型程序或恢复已修复的旧片元ABI。保留双精度MVP和共享uniform改造。

已执行命令：

```powershell
node --max-old-space-size=2000 --max-semi-space-size=16 tools/nanite/interop/runNativeResidencyUnit.mjs .ai/subagents_tasks/2026-11-16/modelDepthNearOrEqual/affectedUnitConfig.json
node --max-old-space-size=2000 --max-semi-space-size=16 tools/typecheck.mjs tools/projectConfig.json
node --max-old-space-size=2000 --max-semi-space-size=16 tools/build.mjs .ai/subagents_tasks/2026-11-16/modelDepthNearOrEqual/buildConfig.json
node --max-old-space-size=2000 --max-semi-space-size=16 .ai/subagents_tasks/2026-11-16/modelDepthNearOrEqual/runNative.mjs .ai/subagents_tasks/2026-11-16/modelDepthNearOrEqual/nativeConfig.json prepare
node --max-old-space-size=2000 --max-semi-space-size=16 .ai/subagents_tasks/2026-11-16/modelDepthNearOrEqual/runNative.mjs .ai/subagents_tasks/2026-11-16/modelDepthNearOrEqual/nativeConfig.json run
```

这一组原生预算已消费并终止，不能直接重复该run命令。后续只读复查已保存结果即可。
