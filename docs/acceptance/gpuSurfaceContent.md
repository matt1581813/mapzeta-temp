# 清屏内容、附件切换和失败帧验收

2026-11-01。本切片通过，产品实现未改；完整模块5/14模块及20/100层性能仍未验收完成。

## 真实像素与提交

新增规格通过实际Backend.draw、SceneColorTarget和FrameTransaction生成FP32内容。测试消费者在同一个原生encoder里复制实际目标并执行简单原生blit到当前canvas；它不替代生产清屏，也不承担HDR算法验证。

| 场景 | 原生读回／状态 |
| --- | --- |
| 初始A | `[.25,.5,.75,1]`，serial0→1 |
| 原生surface pass记录后，把原颜色对象改为B | 本帧仍精确读回A，serial1→2；没有为产品增加逐帧clearValue克隆 |
| 下一帧B | `[.75,.125,.5,.5]`，serial2→3 |
| 请求C但提交被拒绝 | 请求clear为`[-.5,2,.25,.75]`，读回仍是上次B，serial保持3 |
| 原状态重试 | 精确读回C，serial3→4；浮点内容未被目标隐式截到UNORM范围 |
| 新目标view创建失败后 | 保留原目标，无pending；texture/registry仍为2/3，下一真实帧读回C |
| 完成8×4 resize | 新颜色/深度身份参与原生pass，仍读回C，serial5→6 |
| 退出effect及深度消费者 | 恢复单个presentation附件、原背景clear、没有残留depth，serial6→7 |

八次真实Worker rAF尝试中，七次submit成功。每次只有一个encoder、一个command buffer和一次finish/submit尝试；七个source尝试各有一个真实surface pass及一个独立测试blit，最后的直接presentation只有一个pass。所有事件关联同一encoder，FP32 source与当前实际附件身份逐帧核对。

源目标期间的颜色load/store为clear/store，深度为Reverse-Z clear0及clear/store；返回presentation后depth附件确实消失。buffer/texture/registry退出账本均0，无非预期GPU/页面/console错误；八次观测均确认NVIDIA/Lovelace。这不是原生GPU对象总数0或失败时compositor仍显示旧图的独立证明。

## 原接口映射

本次原Backend catalog45、46、47、48、49、50、54、55共8项记为**明确API适配**：

- 新Backend没有snapshotSignature、BundleList克隆/发布或command snapshot replay接口；每帧使用准备好的命令执行新编码。原生Bundle缓存的资源与综合性能差异仍按剩余项及模块14核对。
- 默认surface清屏直接属于真实surface pass，无额外空clear pass。颜色在同步原生beginRenderPass时被读取；上述真实晚修改测试保留A，本帧GPU不依赖后续CPU对象值。
- 初始化clearColor在公开入口捕获：普通Viewer调用create后立即修改调用者数组，原配置和实际呈现像素仍是原值32/64/128/255。
- 多pass/失败状态使用实际FrameTransaction及各特征的提交后history，不复制旧command snapshot设施。本轮源像素失败/恢复及真实时序owner回归共同提供数据与history证据。

这不是旧命令缓存接口的原样迁移，也没有执行原Jasmine body/hooks。旧Backend93项现3等价行为、30项API适配、24项首版外后置非通过、36项待核对。任意clear吸收的load/discard/read-only等51–53项、五MRT完整旧断言22，以及其他缓存/动态状态/诊断仍保留待审计。

## 测试与失败留存

完整1696 CPU、四套strict通过；新增/扩展入口及三组相关回归全部新执行，共四组：

```text
npm test
npm run typecheck
node tools/runSceneFrameGraphAcceptance.mjs tools/projectConfig.json
node tools/runMrtInspectionAcceptance.mjs tools/projectConfig.json
node tools/runTemporalOwnerAcceptance.mjs tools/projectConfig.json
node tools/runBrowserSmoke.mjs tools/projectConfig.json
```

原SceneFrameGraph像素/格式/生命周期、实际模型32帧、MRT输出/混合/深度/motion、时序owner/历史和Viewer七项框架断言均保留。普通Viewer测试还新增工具/HTML/config/lock来源绑定。

首次`2026-10-31T20-50-25-409Z`因**新夹具双重释放readback**失败：正常路径先释放，再进入finally重复释放。产品releaseBufferResource按既有契约正确拒绝；没有删除或软化其生命周期检查。夹具改用一个结束阶段的所有权标记，正常或异常出口仅释放一次，不在产品帧循环添加参数检查。首次源码、实际JS、结果和日志完整保存，最终`20-51-41-992Z`通过所有原断言及八个新像素场景。

## 来源、回滚及剩余范围

证据根目录`artifacts/migration/backendContractAudit/surfaceContent/`，完整记录见`checkpoint/provenance.json`。产品297个src及普通三入口497项来源/产物与父computeSubmission检查点相同；测试JS与实际内存重建逐SHA一致。

回滚只涉及新增测试模块、SceneFrameGraph测试Worker/运行器、普通Viewer运行器和记录，父sourceSnapshot保留旧件；产品无需回滚。旧Cesium工程未改，没有Git初始化、提交推送、删除或替换旧正式Worker。

本轮不提供FPS、p95/p99、GC、整卡GPU或显存结论。继续36项Backend契约与全14模块逐要求核验、20/100层综合性能；128×128 Low仍为隔离参考，129层测试继续停止。
