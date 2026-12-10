# TAA 与内部 UE 曝光、Film/LUT 原生集成验收

2026-10-31，北京时间。基线为[原画质验收](temporalQuality.md)检查点。没有修改产品渲染源码。

`npm run test:temporalPhotometry`通过，四环境strict通过。测试实际Scene/Resource Worker、原Box地理模型、OffscreenCanvas、Worker rAF及原提交/呈现；额外探针只观察实际共享历史和原生LUT编码次数。测量纹理在原帧encoder内复制，没有额外submit。

## 原断言与结果

原`runTemporalGpu.mjs`的来源SHA及完整代码在`artifacts/migration/temporalPhotometry/reference/`保留；本切片迁移其中UE专属曝光/Film/profile段，未将整份运行器记为完成。

| 原断言 | 本轮实测 |
| --- | --- |
| 真实场景辐射度均值>0.001 | 0.0110025584 |
| EV15→16使原始HDR均值减半，绝对比值误差<0.02 | 比值0.49786984，通过 |
| 解码辐射度保持不变，比值误差<0.02 | 比值0.99573968，通过 |
| UE显示曝光不重置历史、不重做Film LUT | generation保持0，LUT保持1 |
| Film/白平衡在TAA下游，不重置历史但更新LUT | generation保持0，LUT由1变2 |
| Cesium/UE切换复用历史存储、重置颜色连续性 | historyId始终1，generation依次1/2，真实已接受profile为cesium/unreal，reason均hdr-input-profile |
| 退出后资源/请求0，无GPU错误 | texture/buffer/registry/请求均0，errors为空 |

默认60FPS，原初次1000ms、存储曝光250ms、显示/Film/profile150ms稳定窗口保留。等待发生于测试宿主，不是产品补帧或GPU-idle等待。

结果：`artifacts/migration/temporalPhotometry/browser/2026-10-30T20-02-14-707Z/results.json`；日志`browser-original-fixture.log`。准确源码SHA、回滚与前序证据见`checkpoint/provenance.json`。

## 不利样本

`browser-first.log`及`browser/2026-10-30T20-01-12-205Z/results.json`保留2%门限失败：初次适配误用斜线/细杆质量夹具，并以ready代替原固定稳定窗口，原始比值0.52440、辐射度比值1.04880。恢复原Box及原等待后上述断言通过。没有据此增加产品缓存、改曝光算法或放宽门限，也不把它宣称为已经证明的产品故障或GC原因。

## 仍需完成

原运行器剩余普通20层受光地球/大气/TAA组合收敛、实际移动相机的大气捕获误差<1mm、32帧Clock推进与平滑照明不持续拒绝历史等集成断言须继续核对迁移；独立CPU/输入门禁不能代替这些实际组合。随后完成必要全局回归、主屏实际物理分辨率20层性能、Clock主线程反馈/回调重入与公开加载预算缺口审计和全部14模块总验收。129层测试停止。没有新性能或GC结论。
