# 真实 GPU 输入指纹与选中瓦片恢复诊断

后续已用本次真实 bytes 复现101/15批的11级差异并实施浮点修复，见[分批精度与生命周期验收](imageryCompositionPrecision.md)。下文保留本次捕获当时未复现的证据范围。

2026-11-02。**工具自检和本次选中瓦片采集完成；此前实景最大 11 级像素差异仍未归因，没有产品补丁，也不算首版或性能通过。**

## 线程与正式代码边界

用户再次确认保持 Worker 渲染。本项继续由唯一 Scene Worker 拥有 Scene、Camera、LOD、GPU、Shader、HDR/TAA、原生 Worker rAF 和真实 submit。main 只有 API、DOM、输入、配置与生命周期；资源通过专用 MessagePort 从 Resource Worker 直达 Scene。

普通 SDK 和正式两个 Worker 输出的全部已记录文件 SHA 已核验；492 产品/core 输入在启动前后均与独立分发基线相同。main 构建图仍为 19 main/0 render/0 resource，Scene 为 0 main/194 render/0 resource，Resource 为 0 main/0 render/8 resource。新探针和 native observer 仅由测试入口导入。

## 实现

- `tests/browser/imagerySourceIdentity/GpuTextureFingerprint.ts`：已有同 encoder 的 `SceneFrameInspection`，以 textureLoad/pack4x8unorm 读取 RGBA8 和完整 mip；144/12320 字节 UBO 用原始 u32 读取。正式数组页无 COPY_SRC，不改变 usage。固定 storage/readback，各 8 MiB；capture 入口准备，原 submit 接受后 map，普通新帧继续执行。
- `NativeDrawFacts.ts`：初始化前记录实际 native view/sampler/group 创建参数及 RenderBundle 的实际录制命令；显式武装一个原生 Scene 帧，展开真正执行的 bundle 与 direct draw。读取 GPU material 中的页/层和实际 setBindGroup 动态偏移，不从 CPU bindings 或 pool 当前 residency 推断实际采样位置。
- `sceneWorker.ts`：按最多 batch、数值 level/x/y 破同分选 tile，恢复锁定原 tile；先采实际 UBO，再分块采逻辑预期源和实际绑定数组层。每阶段 64 MiB/128 chunk 上限，没有主线程逐帧 RPC、补帧计时器、额外 submit、逐帧 queue 完成等待或新 GPU owner。
- `tools/runImagerySourceIdentity.mjs` 与 `tools/imagerySourceIdentityConfig.json`：实时主屏物理分辨率，一次 100→全部隐藏→100 功能流程。逐 chunk 留原始 bytes、span SHA、实际绑定事实及采集前后 PNG；不采新的性能窗口。

所有新分支针对显式诊断输入、真实 native 返回/提交失败或有限资源生命周期；不进入正式帧路径。跨端 native 对象仅在 Scene 内借用，main 只收到脱离资源所有权的测试数据。GPU destroy 次数不等于 Dawn UnregisterObject 次数，本项不做原生注销或 GC 归因。

## 实际执行与结果

命令：

```text
node tools/typecheck.mjs tools/projectConfig.json
node tools/runImagerySourceIdentitySelfcheck.mjs tools/imagerySourceIdentitySelfcheckConfig.json
node tools/runImagerySourceIdentity.mjs tools/imagerySourceIdentityConfig.json
```

自检在前一续接已运行：第一次在 probe WGSL 编译前因保留字 `target` 失败，改为 `outputRange` 后唯一允许的启动修正通过；两次原始结果及 `startupCorrection.json` 均保留，本轮没有重跑。通过结果为 `artifacts/migration/imagerySourceIdentity/selfcheck/runs/2026-11-01T15-55-17-277Z/results.json`：非恒定 RGBA/alpha/4 mip/非零数组层逐字节一致，非零 UBO 偏移及 NaN/负零位型正确，一次真实 submit 拒绝不增加 map，实际恢复及资源归零/Worker 关闭通过。

本轮四环境 strict 新执行通过，日志 `artifacts/migration/imagerySourceIdentity/typecheckLive.log`。NativeDrawFacts 类型检查先发现私有字段交叉类型退化为 never，以及 optional group 缩窄问题；仅修正测试类型/显式诊断边界，没有运行失败浏览器样本或改产品入口。

实景唯一运行：`artifacts/migration/imagerySourceIdentity/live/runs/2026-11-01T16-41-43-310Z/`（UTC；北京时间 11 月 2 日）。入口 GPU 0%，2560×1440@240Hz，初始化到完整就绪 42.268 秒。

| 项目 | 初始 | 恢复 |
|---|---:|---:|
| 锁定 tile | 3/12/1 | 3/12/1 |
| 实际整帧 draw | 2350 | 2350 |
| 选中 tile 影像 draw | 120 | 120 |
| 选中 tile 逻辑关联 | 300 | 300 |
| 唯一源 / 实际数组层 | 30 / 30 | 30 / 30 |
| 成功 chunk | 20 | 20 |
| GPU 读回字节 | 22,450,128 | 22,450,128 |

结果：

- 两阶段源内容及完整 mip 相同；每个实际数组层与其逻辑预期源的所有 mip 相同；跨阶段实际数组内容相同。
- 实际 RenderBundle/native bindings 与当前 desired commands 一致；实际 UBO 中 alpha、矩形、变换、Mercator-T、sampler 和 view 语义相同；base/imagery 空间 UBO 的完整 144 字节 SHA 相同。
- 选中 tile 的源纹理和数组父纹理 native 身份未改变；分批数量也相同。**本次没有覆盖旧故障中“资源重建、2662→585 draw”那个条件，不能把这次相同结果外推成旧差异已解决。**
- 四张 canvas PNG 的 SHA 都为 `9c6a85b046a844e9f5dc65c87e539f9f5f9dc14d0c69b4496abc20379a7f791e`。本次采集前后没有观察到画面变化；这不证明探针对所有调度/资源状态无干扰。
- 合计 40 次 compute/readback 均在原 Scene encoder/submit 内完成；原生 queue.submit 和 onSubmittedWorkDone 方法身份未被替换。未新增逐帧等待。
- 全部工具 hooks 恢复，正常 Viewer 销毁后 textures/buffers/registry/requests 均为 0，零非预期错误；两个真实 Worker 在 browser.close 之前均关闭。原始 `results.json`、`analysis.json`、40 份 bin 及 span 索引、测试/runtime 身份全部保留。

## 证据边界与后续

M10.4/M10.5 继续开放：旧实景差异仍保留为失败。本次只捕获一个 tile；整张 PNG 还含其他 tile，vertex/index GPU 字节也没有读取。相同 native 几何父身份和 CPU MVP 不能冒充完整 GPU 几何内容闭环。

本次 100→全隐藏→100 保持了原源/数组身份与分批，不能替代先前 100→20→1→100 导致重建的失败流程。后续若采新原生数据，必须另行冻结与该失效条件对应的假设和有限预算；不得自动重放本轮、自检或旧 GPUWorkload/灰色/RGB/20/100 长测，129 层继续停止。先沿现有证据离线核对哪些生命周期变化触发了重建和分批改变。

M14.3/M14.5 性能仍未通过。本轮未重跑 1760 CPU、113 全局 native、FPS/GC 长测或移动设备验收；此前测试的通过不改写为本轮执行。没有修改正式 Worker、Shader 或限帧器。

回滚：正式产品无需回滚。诊断工具未被正式入口导入；测试运行前会核对旧预算并拒绝重跑。保留本次证据，确需移除新增工具时仅按同盘安全回收处理，本轮没有删除文件。
