# 完整中国尊03段：本轮结果与剩余验收

2026-11-16 对照条件补充：[UE／Web 调用链复核](naniteInvocationComparison.md)确认历史 UE 建图相机与 Web 输入不同，不能将后文历史 UE 数据视为同相机／同轨迹基线。本文的第一次失败记录保持原范围。

后续2026-11-16追加授权的结果见[补充验收](naniteFull03RecoveryResults.md)：已取得静止239.45/移动184.67FPS样本，移动有一次真实补页，整轮仍FAILED、未完成正常恢复/销毁。本文以下保留第一次失败的原范围。

更新：2026-11-16。任务与原始日志：[本轮任务](../.ai/subagents_tasks/2026-11-15/nanite-full03-comparison/task.md)。

## 实现范围

完整03段为173个原生虚拟几何组件、24个普通玻璃组件，保留原TRS、颜色、alpha、双面；不包含地球/影像/HDR/TAA。玻璃采用普通组件级排序、source-over和Reverse-Z只读深度，尚非透明Nanite或OIT。

正常入口仅提供资源与逻辑预算，底层管理设备限制和物理分组，见[逻辑存储](naniteLogicalStorage.md)。本轮还实现64页/8192簇有界目录、Resource元数据容量配置、玻璃meshopt解码和集合所有权。Resource协议16→17，三入口必须一同构建，不能混用旧Worker。

完整数据暴露出平坦轴量化位数为0的合法情况：旧解析器错误拒绝。现接收0..24位，修正零字节位置流之后的法线流起点，GPU delta在零字节时返回0；位置/法线/strip继续GPU解码。已取得一个真实零位轴GPU数值一致证据，尚不覆盖全部量化组合。

## 命令与检查

工程根目录执行，宿主Node堆2000/16 MiB；CPU子进程1000/8 MiB、并发2：

```powershell
node --max-old-space-size=2000 --max-semi-space-size=16 tools/nanite/interop/runNativeResidencyUnit.mjs tools/nanite/interop/nativeFull03UnitConfig.json
node --max-old-space-size=2000 --max-semi-space-size=16 tools/typecheck.mjs tools/projectConfig.json
node --max-old-space-size=2000 --max-semi-space-size=16 tools/build.mjs .ai/subagents_tasks/2026-11-15/nanite-full03-comparison/isolatedBuildConfig.json
node --max-old-space-size=2000 --max-semi-space-size=16 tools/nanite/interop/runNativeFull03Benchmark.mjs tools/nanite/interop/webNativeFull03Config.json prepare
node --max-old-space-size=2000 --max-semi-space-size=16 tools/nanite/interop/runNativeFull03Benchmark.mjs tools/nanite/interop/webNativeFull03Config.json run
```

182/182相关测试、四个strict、三入口隔离构建通过；构建记录541个输入，输出仅在`.tmp/.build/naniteFull03/sdk`。36个相关TS经过AST等价格式化检查和语法lint，无错误。第一轮CPU和类型检查失败均另存，没有覆盖。

未运行全仓回归；旧记录的三个协议期望失败未修复，不能宣称全仓通过。未替换正式dist、未写旧UE/Cesium工程、未初始化Git。

## 唯一一轮原生运行

2026-11-15 15:56:34.320Z～15:56:41.321Z。真实Chrome、OffscreenCanvas、Worker rAF、原Scene/FramePipeline/queue.submit/呈现路径；240秒看门狗未触发。实际Worker为nvidia/lovelace，设备授权maxBufferSize256 MiB/storage绑定128 MiB；物理主屏和canvas均2560×1440、240 Hz，无应用限帧。

| 已保存加载阶段指标 | 实测 |
| --- | ---: |
| 全部组件 | 173原生＋24玻璃 |
| 启动到真实就绪 | 6011.6 ms |
| 已安装页面／选择三角形 | 486／957140 |
| 逻辑驻留预算 | 208666624 B（199 MiB） |
| 共享父buffer | 18个／199307304 B（190.07 MiB） |
| 实际页面驻留 | 153842196 B（146.72 MiB） |
| 最大storage buffer | 12216876 B（11.65 MiB） |
| 观测buffer声明字节峰值 | 201570820 B（192.23 MiB） |
| 上传暂存峰值／就绪后 | 248108 B／0 |
| 就绪请求／容量等待／资源错误 | 0／0／0 |
| queue.onSubmittedWorkDone调用 | 0 |

buffer字节是应用声明/所有权账本，不是驱动物理显存。整卡GPU/显存样本仅覆盖加载期，不能当成稳定静止/移动负载。

### 整轮失败原因

宿主夹具错误要求必须采到16个零位轴页面；16实际应为采样上限。本轮486个已安装页面中仅mesh154/page0含符合条件的独立顶点。实测0.04999999701976776，与原生整数起点的精确f32期望相同。

离线检查重新读取真实页面，核对340个当时源码身份、486页安装信息和生产解析参数，确认只有这一个合格页面。见[savedLoadedAudit.json](../.ai/subagents_tasks/2026-11-15/nanite-full03-comparison/savedLoadedAudit.json)。这验证部分证据，**原生status仍为failed**。

夹具现已改为数据绑定的确切resource/page/expected清单，并在加载断言前保存截图；修正在失败之后，未进行新GPU运行。原`artifacts/migration/naniteFull03Benchmark/source/`、prepared manifest、结果和失败日志不变。

### 未取得的验收

断言发生于FPS窗口和正常销毁之前：没有本轮静止/移动FPS、p95/p99、最大间隔、≥25/50ms、64帧GPU timestamp、整段恢复、最终归零或PNG效果验收。浏览器随后关闭，不能等同于应用正常生命周期通过。原生额度已消耗，不自动重跑。

## 与UE的对照

历史UE5.9普通玻璃同段结果见[naniteTransparency59Results.md](naniteTransparency59Results.md)：静止311.06 FPS、移动308.60 FPS，p95为3.844/3.810 ms，整卡GPU均值47.9%/47.21%，≥25/50ms均0。

本轮Web没有FPS，不能给出差值。UE是历史未限帧offscreen测试，Web走真实浏览器呈现且可能受240 Hz回调限制，不能只按表面FPS评价绘制成本。当前Web是CPU簇LOD＋硬件索引光栅，尚非UE GPU-driven Nanite/Hi-Z。

## 身份与回滚

- 修改前：任务目录`baseline/`及五份`*Baseline.json`清单，主清单名为`baseline.json`。
- 本轮实际使用源码：`artifacts/migration/naniteFull03Benchmark/source/`，SHA在`prepared.json`；后来夹具修正不属于原运行。
- 当前源码、diff与回滚清单：任务目录`currentSources.json`、`changes.patch`、`rollback.json`。回滚前先核对当前SHA，避免覆盖用户后续修改；旧协议恢复须同步所有相关入口。新增文件移除按同盘安全回收，不永久删除。
