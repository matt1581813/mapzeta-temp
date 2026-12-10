# 五 MRT/GBuffer 管理基础验收

日期：2026-10-28，北京时间。模块 7 的布局及目标管理切片通过，完整帧图与实际场景前向/MRT 调试切换尚未迁入。

## 实现与来源

- `src/render/gpu/RenderAttachmentLayout.ts`：在创建入口核对实际 granted limits、格式顺序、组件对齐、颜色附件数量和 byte budget。稳定帧不计算 key 或重复校验布局。
- `src/render/gpu/GBufferManager.ts`：五颜色加深度，完整准备后原子发布，稳定尺寸/视图复用、过时 token 拒绝、失败回滚、延迟退休。管理器不提交 GPU 工作。
- `WebGPUBackend`：实际 native 纹理身份及 view 创建、注册和活动编码器退休，延续一个设备所有者。`beginTextureFrame/endTextureFrame` 的调用者必须在真实提交被接受或编码器丢弃后才结算；普通场景帧事务接入是下一项。

旧实现为单独已验收 MRT 批次的 `WebGPUSceneGBufferTarget` 与 `WebGPURenderAttachmentLayout`。已再次核对 SHA，保留原 5+5 项 CPU 规格；测试/页面先迁，缺实现失败日志和目标身份见 [provenance](../../artifacts/migration/gBuffer/provenance.json)。新管理器直接借用实际 Backend，替代旧 system/registry/backend 的重复组合。

五颜色顺序仍为 base/AO `rgba8unorm-srgb`、oct normal `rg16float`、material `rgba8unorm`、emissive `rgba16float`、motion `rg16float`，加 `depth32float`。颜色附件配额是 **32 bytes/sample**，六纹理存储估算为 **28 bytes/pixel**；两者不能混用。motion 必需，不能为四附件设备静默删去。深度 clear=0，和当前 Reverse-Z 基础一致；原调试 Shader 的 GL 深度映射不在本切片中伪装接入。

## 验收结果

| 项目 | 实际结果 |
| --- | --- |
| 单元 | 197/197；新增原布局 5 项、管理器 5 项 |
| 类型/构建 | 四个 TS 环境通过；正常三入口、29 个可达产品源码输入 |
| 硬件 | NVIDIA/lovelace，真实 OffscreenCanvas Worker、生产 Backend/GBufferManager、五 MRT 和深度实际光栅化/读回 |
| 数值 | 保留原 base/sRGB/AO、normal、material ID=7、emissive 和首帧 zero-motion 门限；深度固定夹具读回 0.5 |
| 稳定/resize | 12 次相同尺寸准备复用六个 view；16×8→32×16 原子替换，旧集在完整候选发布前保留 |
| 失败 | 第三个 parent 分配注入失败，新建部分回收、旧六纹理及快照保留 |
| 退休 | 最后一轮编码后销毁 manager，submit 前仍保留六纹理；接受提交结算后归零且读回仍正确 |
| 错误/回归 | 页面/原生验证错误为空；uniform 页、值历史及 7 组框架检查通过 |

硬件结果：[results.json](../../artifacts/migration/gBuffer/browser/2026-10-27T18-07-49-772Z/results.json)，同目录有源码/实际 Worker bundle 身份。命令为 `npm test`、`npm run typecheck`、`npm run build`、`npm run test:gBuffer` 和受影响的三项浏览器回归，日志在本项证据目录。

初次 strict 检查发现 WebGPU 声明的 mutable array 和冻结附件数组不兼容；保留失败日志，改为同一数组的原声明类型供 native descriptor 读取，运行时仍冻结，没有改依赖、关闭 strict 或每 pass 克隆数组。

## 尚未完成

原完整 Scene MRT 测试中的相机正负 motion、透视/正交、提交历史、前向/MRT 显示切换和 20 层地球仍需实际内容/Shader/帧事务，不计本轮通过。fixture Shader 只验证真实管理资源的附件格式与写入，未作为新场景或完整材质实现。

未测整屏 FPS、CPU/GPU 利用率、GC 或长尾；没有启动 129 层测试。管理器目前通过实际 GPU 消费者使用，普通 Scene 仍只清屏。回退可先停用新管理器消费者，再恢复本项证据中 `WebGPUBackend.before.ts`；保留新增用例和失败证据。
