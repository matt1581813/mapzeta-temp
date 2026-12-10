# 呈现纹理生命周期：功能采用与有限对照

2026-10-31。当前采用只改 `src/render/gpu/WebGPUBackend.ts`，SHA256 `4f1bc76f0624c843608974d8daf3ec4e9c07cf8dfa7280da17b8739681087963`。CPU 1598/1598、四环境 strict、普通三个入口及104组现有浏览器门禁全部新执行通过。该项是功能验收，不是全部长尾或整个迁移验收。

## 已证实的边界与修改

旧 ETW 对应 Chrome 156.0.8078.79 的 CppGC 栈经过 `GPUTexture::~GPUTexture → DissociateMailbox → WebGPUMailboxTexture → UntrackMailboxTexture`。实际源码及 SHA 在 `artifacts/migration/performance/nativeSweep/capture01/browserSource/`，解释见 [原生清扫记录](nativeSweep.md)。它不能与旧工程 Dawn 服务端注销事件混作所有停顿的统一根因。

同一浏览器帧的 `getCurrentTexture()` 重复借用可返回同一身份。只有取得不同的新纹理，才立即销毁上一次借用的纹理；实际 resize 发布和 unconfigure 后销毁最后一个引用。每个 Backend 只保留一个引用，提交失败不推断纹理已过期。没有新增公共开关、pass、补帧、GPU-idle 等待或无界资源历史；此前 LOD、影像源就绪与容量修正保留。

## 有限 B/V/B 试验

`artifacts/migration/presentationTextureLifetime/comparisonSummary.json` 保存完整结果。三轮各一个 Esri 图层、2560×1440@240Hz、影像最大18级、standard/UE/TAA、静止60秒和相同种子移动60秒。B/V 原型均有相同 WeakMap 观察；V只多执行过期纹理 destroy。不是20层或600秒总验收。

| 轮次 | 静止 FPS / 最大间隔 / ≥25ms | 移动 FPS / 最大间隔 / ≥25ms |
| --- | --- | --- |
| 首次基线 | 239.119 / 38.1ms / 1 | 239.366 / 30.7ms / 1 |
| 生命周期候选 | 239.481 / 17.0ms / 0 | 239.313 / 25.9ms / 1 |
| 恢复基线 | 239.265 / 20.6ms / 0 | 239.063 / 35.2ms / 1 |

均为真实成功 `queue.submit()` 的入口时间；≥50ms均0。两个B中38.1/30.7/35.2ms分别与同线程清扫/GC重叠36.545/27.847/31.570ms；V的25.9ms没有同线程GC重叠，不能宣称全部停顿解决。V8 GC次数未下降：静止 minor127–129/major16–17，移动 minor61–62/major16–19。整卡GPU静止约40%、移动约47%。按实际阶段裁剪后的V8+CppSweep并集依次为静止177.903/123.471/151.956ms，移动150.758/119.511/192.190ms，不使用整条trace总量冒充阶段值。

候选实际 borrow31049/destroy31048，关闭前保留一个上下文。三轮最终纹理/缓冲/注册项/请求均0，错误0，trace无丢失。恢复PNG解码比较最大RGB差1code、改变像素约0.056–0.063%，与两基线之间差异同量级；不替代原HDR/TAA质量门禁。

## 当前产品验证与回滚

原型实验后，产品只采用单一纹理所有权变化；新增三个真实 Backend CPU 测试，外部GPU/canvas端口才用mock，覆盖相同身份/新身份顺序、提交失败恢复、准备与发布resize、销毁幂等。红测3失败已保留，绿测1598通过。104组浏览器门禁在当前产品重新执行，无旧结果复用，无失败重跑，包含TAA/HDR像素与生命周期。

来源检查点：`artifacts/migration/presentationTextureAdoption/checkpoint/provenance.json`；原始日志、完整快照、差异及基线文件在同目录。回滚只恢复 `baselineWebGPUBackend.ts` 对应这一文件的编辑，先检查后续变更，再重建三个正式入口；不得回退已经验收的 LOD/影像修正。

用户最新要求先以单图层验证 LOD，因此后续先做当前产品单层近地18级与相同移动前缀，不先启动20层长测。实际20层完整600秒、网络同环境原生Cesium对照、其余非GC长尾、14模块逐项总审计及移动设备60FPS仍未完成。129层保持停止。
