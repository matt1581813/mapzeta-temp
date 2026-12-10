# Uniform 值历史与认证 scope 切片验收

日期：2026-10-28，北京时间。模块 5 的独立切片通过，完整 GPU/Shader 和真实内容渲染仍未完成。

## 来源、顺序和适配

先迁旧 `WebGPUUniformPageSetSpec.js` 中第 4—13、18—23 项，共 16 项，再迁真实 GPU 测试页/Worker/运行器；缺少产品实现的两份失败日志保存在 [证据目录](../../artifacts/migration/uniformValueHistory/)。随后迁入 `UniformValueHistory.ts`，并给现有页所有者增加 `reusePrepared`。

值历史来自正式 sourceStore 中的 `GlobeSurfaceWebGPUUniformSnapshot` acquire/reuse/destroy；不把地球几何、RTC getter 或空间打包逻辑一起塞入通用 GPU 类。完整来源和目标 SHA 见 [provenance](../../artifacts/migration/uniformValueHistory/provenance.json)。

MapZeta 的 `UniformUseScope.owner` 是实际 Backend，替代原 `uniformSystem`。scope 的页证明及注册只由 `UniformPageSet` 维护；history 不读取页私有字段。原 100 次复用的断言仍要求每页每 scope 只进行一次 owner admission 和一次 `markPreparedUsed`，且不重新查 slot Map。

这些证明只用于引擎内部已认证的同步范围，不能跨 await 或用户回调。begin/endFrame、retire、destroy 撤销页证明；release 的逻辑身份立即失效。保留的是原有真实资源生命周期判断，未加入每 draw 的参数结构检查、序列化或克隆。

## 实际结果

| 检查 | 结果 |
| --- | --- |
| 单元 | 187/187；新增 16 项原断言，包含 A/B/A、100 帧容量上界、失败/取消、错误大小保留旧值和 scope 撤销 |
| TypeScript | main/render/resource/tests 四环境通过 |
| 正常构建 | 三个隔离入口、29 个可达产品源码输入；history 当前由硬件消费者使用，尚无普通绘制消费者 |
| 新硬件页 | NVIDIA/lovelace，真实 OffscreenCanvas Worker 和生产 Backend；三次有序提交，无逐提交 idle 等待 |
| GPU 读回 | `[1,2,1,2,1,2,7,8,7]`；其余 vec4 分量零错误 |
| 上传 | calls `[1,0,1]`，bytes `[272,0,272]`；同帧 A/B/A 和跨帧 B/A/B 地址稳定 |
| 取消/退休 | 丢弃真实编码后，帧外复用拒绝；后续新值正确。活动帧销毁 history 时 buffer=1，settlement 后页/buffer/history/owner 均为 0 |
| 错误 | WebGPU 验证、页面及运行错误为空 |
| 设备失效 | 补充真实 Backend 用例先复现缓存 proof 未撤销；在失效入口退休所有页后，scope 复用立即拒绝 |
| 回归 | 原 3073 地址/four-page uniform 硬件门禁及 7 组框架浏览器检查通过 |

最终硬件原始结果：[results.json](../../artifacts/migration/uniformValueHistory/browser/2026-10-27T18-00-20-397Z/results.json)，同目录保存 source/bundle 构建身份。新增设备失效断言的失败结果保留在 `browser/2026-10-27T17-59-49-582Z`，没有重写不利样本。

命令：`npm test`、`npm run typecheck`、`npm run build`、`npm run test:uniformValueHistory`、`npm run test:uniformPages`、`npm run test:browser`。完整日志在本项证据目录。

## 范围与回退

原合并规格 37 项中，目前已有 33 项按其行为迁入；3 项地球 mesh/Scene 所有权断言等待相应模块，原双 system/backend 构造断言因新的单 owner API 不可表达，记录为接口适配，不计为通过。没有通过删断言或改数值门限制造通过。

本切片不证明普通地球/模型已消费历史，不证明完整 Shader、帧事务、TAA 或整屏性能通过。小尺寸 compute 读回不是 FPS、GC 或原生对象注销长尾测试；129 层测试保持停止。

回退：本项开始前的页实现保存在 `artifacts/migration/uniformValueHistory/UniformPageSet.before.ts`；结合 provenance 的 SHA 可核对。停止使用新增 history 后恢复该页实现，新增测试/文档保留作证据；无须替换旧正式 Worker。
