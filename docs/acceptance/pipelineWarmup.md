# Render管线预热调度迁移验收

2026-10-31。迁移计划模块5的一项真实缺口已补齐，完整模块和首版仍未总验收。

## 来源和原测试

旧正式1864输入manifest包含`WebGPUShaderWarmupScheduler.js`，源SHA为`d95bf04cc2cacfe38088b9052791d802fcc0b3d47e618ad93e114dfef7fa656e`。完整原测试`WebGPUShaderPipelineSpec.js` SHA为`300af260282db2f89e4b0b15a8f614dfe96d8945aa97b2c0eb7ade4c00162c31`。原件、迁移前Compiler及工具配置保留在`artifacts/migration/pipelineWarmup/baseline.json`和其reference/baseline目录。

先迁原三项CPU测试，保留缺少实现的红测，再实现。新测试直接使用真实Compiler、layout/module/handle/cache；只有native GPU端口为mock。原描述符family字段适配为当前API实际推导的layout/module/vertex/primitive身份，原不可变、并发、取消、销毁及release断言保留。

| 原测试/契约 | 当前实际验证 |
| --- | --- |
| 排队入口捕获、冻结描述符 | 第一任务阻塞时排入第二任务，再修改调用方entry/constants/topology；原生端收到原值且捕获容器冻结 |
| 并发1、取消queued、后续推进 | 取消第二任务使queued0，第一及第三完成，最大native并发1、cancelled1 |
| destroy立即拒绝、迟到结果release一次 | 两ticket立即拒绝、queued0/running1；native真实完成后running0、cache release1、模块引用返回原值 |

另外六项覆盖：running取消不提前释放名额；优先级/FIFO；真实native失败继续推进及负缓存；Compiler所属队列的设备失效；入口无效控制值不借用模块；并发2与enqueue共享同一真实预算。并发2的两次hash可任意顺序完成，测试只约束已开始集合及slot上限，不把原生回调完成次序当成调度顺序。

## 产品位置、所有权与热路径

- `src/render/gpu/shaders/PipelineWarmupScheduler.ts`：render-only预热、默认并发1、priority高先启动、同priority FIFO、ticket取消及统计。
- `src/render/gpu/shaders/PipelineCompiler.ts`：提供内部一次捕获/消费/放弃交接，普通`acquireRender`走相同路径；`compiler.warmup`按需创建其所属默认队列，设备失效/销毁沿已有owner关闭。原compute API保持其原准备行为。

预热请求在schedule入口验证并捕获一次，不在出队时重新克隆、序列化、验证或重建第二cache。捕获期间保留真实模块引用；queued取消立即归还，运行后由Compiler在原生结局settle时归还。只冻结新CPU容器，不冻结GPU对象/模块handle。稳定普通Scene不访问warmup，因此不创建队列实例，也不增加逐帧动作。

成功ticket的pipeline引用转给调用方，由调用方正常release；取消ticket的迟到pipeline由调度器release恰好一次。取消不影响同cache其他消费者，不通过invalidate共享cache强行中断原生工作。并发统计包含已取消但尚未真实settle的运行项。本队列限制自己发起的预热acquisition；普通内容准备仍有原调用入口。

直接构造独立Scheduler的调用方负责destroy；`compiler.warmup`属于Compiler。queue容量沿原契约由实际预热任务集合及取消管理，本项限制真实并发，没有新增自动逐帧提交者、帧调度器、GPU owner、pass、主线程RPC或GPU-idle等待。

Worker内部已准备好layout/module后可用：

```ts
const ticket = backend.pipelineCompiler.warmup.schedule(renderOptions, { priority: 10 });
const pipeline = await ticket.promise;
// Consumer owns this reference until its prepared render state retires.
backend.pipelineCompiler.release(pipeline);
```

## 实际结果

| 命令/范围 | 结果 |
| --- | --- |
| `node tools/runUnitTests.mjs tools/projectConfig.json` | 1607/1607，原三项+六项补充，共新增9项 |
| `node tools/typecheck.mjs tools/projectConfig.json` | main/render/resource/tests四套strict通过 |
| `node tools/build.mjs tools/projectConfig.json` | 普通三个隔离入口、457可达源输入 |
| `node tools/runPipelineAcceptance.mjs tools/projectConfig.json` | 真实NVIDIA/Lovelace WebGPU通过；同源码结果精确SHA核验后纳入回归记录 |
| `node tools/runMigrationRegression.mjs artifacts/migration/pipelineWarmup/regressionPlan.json` | 11组相关门禁新执行通过，加上述同版本native pipeline1组；无失败重跑 |

真实native管线原像素`[51,102,153,255]`、compute输出`[17,31,59,127]`、render/compute共享、原失败负缓存、设备失效及最终3类cache0均通过。

新增native warmup实际先完成GPU创建、再由测试端暂缓结果交付以稳定触发取消：destroy后queued0/running1，两ticket取消；交付后running0，实际native创建1次、迟到release1次，module refs1→2→1。这个交付控制只在验收Worker，产品没有新增等待。未开始的queued任务没有创建native pipeline。

相关回归覆盖Shader compiler/module/layout、BindGroup、draw bindings、GPU资源、mipmap、影像图层、Cesium HDR、普通20层环境/双HDR-TAA组合，以及原UE TAA真实4x参照画质门禁。画质阈值与原断言未放宽。完整来源、结果路径及构建闭包见`artifacts/migration/pipelineWarmup/checkpoint/provenance.json`。

上一轮104组为呈现纹理版本的全局证据，本项改动后只计这12组相关检查；不把历史104组冒充当前全局重跑。本项是准备期功能迁移，没有新增十分钟性能测试或声称帧率改善。没有恢复129层。

## 剩余项及回滚

模块5其余原globe uniform所有权、manifest/descriptor完整断言仍待逐条核对，不能仅凭历史pending标签重复实现，也不能按已有画面推断已经覆盖。14模块总审计、当前20层完整600秒与原生Cesium同环境加载比较、其余呈现/GC长尾仍未完成。

回滚只撤回Compiler本项编辑和新增Scheduler，按用户安全回收流程处理新增文件，先核实后续修改；恢复相应测试/工具配置并重建三个入口。保留此前LOD、影像源/容量和呈现纹理修正。产品源码仅这两处变化，计算包不变，无旧工程修改或Git操作。
