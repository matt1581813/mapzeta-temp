# 性能观察器停止边界修复

2026-11-01。本项为测试工具功能修复，产品和计算包的490个输入保持不变。完整14模块迁移与综合性能验收仍未完成。

## 问题与修改

`tests/browser/performance/sceneWorker.ts`停止测量后，场景仍应持续提交真实新帧。原`exportPerformance()`却继续读取全局累计counter：实际红测中，停止边界与2条帧记录未变，200毫秒后的submit总数从2变成16。它污染停止窗口的对象/上传/提交总数，不代表同一窗口的逐帧行、FPS或帧CPU数据都错误。历史原始结果保留，不回填或自动重跑。

观察器现在在停止时复制13个counter到固定`Float64Array`，仅增加104字节；正常结束、手动结束启动窗口和错误中止共用停止入口。导出通过`countScope`区分运行中的`live`与停止后的`stopped`数据。没有新增逐帧检查、分配或产品逻辑。

`tools/runPerformanceObserverAcceptance.mjs`在三个窗口停止后各导出两次完整数字记录，间隔200毫秒，并证明实际Scene提交序号继续增长。比较前先保存两份原始数据，不能通过停掉渲染或返回零counter满足断言。独立配置为`tools/performanceObserverStopConfig.json`。

## 实际验证

命令：

```text
node tools/runPerformanceObserverAcceptance.mjs tools/performanceObserverStopConfig.json
npm run typecheck
```

| 路径 | 停止后真实提交序号 | 保留帧数 | 停止后的两份记录 |
| --- | --- | --- | --- |
| 手动停止启动观察 | 3→15 | 2 | 完全一致 |
| 真实HTTP 404中止 | 20→33 | 3 | 完全一致 |
| 正常结束 | 39→52 | 6 | 完全一致，submit总数为6 |

运行中导出仍为`live`；正常/错误窗口各只有一个结束marker；失败后的重新测量成功。最终texture、buffer、registry、request均为0，非预期错误为空。main/render/resource/tests四套strict通过。

128×72、60 FPS的小场景只验工具停止语义；不是新的长测或性能收益。没有重新运行全CPU或全GPU回归；1714项全CPU通过属于前一产品附件切片。普通三个构建图没有测试/工具依赖，唯一Scene Worker持有场景、GPU及真实出帧循环；资源Worker仍通过专用端口交付数据。

## 证据与回滚

证据根目录：`artifacts/migration/performanceObserverStop/`。

- `browser/2026-11-01T04-01-07-573Z/`和`baselineRed.log`保存实际失败、停止后增长的counter及原始输入。
- `browser/2026-11-01T04-03-10-591Z/`和`candidate.log`保存通过结果、三个窗口各两份导出及完整460项测试输入/输出快照。
- `verification.json`保存停止/重入/资源归零结果；`typecheck.log`为实际四套类型检查。
- `baseline/manifest.json`保存修改前观察器、runner及原配置。原配置未改；新增独立配置。
- `checkpoint/provenance.json`及源码快照只绑定本项真实执行和检查，不冒充完整迁移验收。

回滚时恢复baseline中的观察器和runner并重建测试入口；独立配置可保留为历史证据。产品及旧Cesium正式产物均无需回滚。本项不证明GC/原生注销减少，也不归因或修复47毫秒非GC长尾。下一项核对uniform上传来源和RenderBundle，之后继续剩余Backend契约、100层优化版对照与全14模块总验收；已终止的旧性能窗口不追加样本。
