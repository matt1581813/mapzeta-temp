# 多附件、深度和 viewport 隔离验收

2026-11-01。本项功能验收通过，**只新增测试，产品代码没有改动**。完整14模块和综合性能仍未验收完成。

## 原合同与接口适配

冻结的原 `WebGPURenderBackendSpec` catalog13/22、SHA和修改前测试见 `artifacts/migration/backendContractAudit/passAttachments/`。原Jasmine body/hooks没有执行；本次验证当前真实组件，记为明确API适配。

- 原13：不恢复旧任意 `beginPass({viewport})`。当前特征在原Scene encoder中打开实际native pass，先设置viewport再执行生产缓存；下一个新pass使用WebGPU默认完整附件范围。普通Scene仍使用完整物理画布，不增加主线程viewport API或逐帧参数检查。
- 原22：通过生产 `IndexedRenderBundleCache` 检查五个颜色格式的顺序、只读depth32float、接着单色且无深度、最后交换RG/RGBA槽位。旧snapshotSignature、active字符串key等接口没有恢复。
- Reverse-Z和已有帧事务保持；没有增加Normal-Z、产品MSAA/stencil、第二GPU所有者、rAF、submit、RPC或GPU-idle等待。

## CPU与原生GPU结果

新增CPU断言始终使用实际Backend、registry、bindings和缓存，只有native GPU端口替身。**Backend34项、全CPU1729项、四套strict全部通过。** 原实现已经满足，因此不制造红测，也不提交猜测性产品补丁。

真实GPU使用当前已准备的GBuffer几何、uniform、绑定和Shader，由现有Compiler准备实际匹配管线。在同一原Scene encoder/submit内依次执行：

1. 六附件初始清屏并保存读回点。
2. 五MRT：normal为load、其余clear，emissive为discard，深度只读且没有load/store字段；局部viewport为`1,2,30,34,0.25,0.75`。
3. 单颜色：load/store，无深度，也不再次设置viewport。
4. 交换normal/material附件的顺序，使用相匹配的片元输出位置和新颜色格式顺序。

直接编码和缓存编码各一帧，合计**2次原Scene提交**。每个实际pass有两次draw；缓存合计记录3次、命中3次、重放6个bundle。22份有效附件读回共**942,080字节，0差异**，两侧SHA均保存于实际结果的`actual.passIsolation.identities`。

局部viewport实际改变360像素且全部位于其范围内；后续单色pass在该范围外另改变1984像素，证明没有继承旧viewport。normal的load、material的显式clear、交换槽位后的clear、单色pass对其他已定义附件的保护均独立断言。

**不比较被discard后的emissive内容。** 两个中间读回点中的该附件在WebGPU语义下未定义，明确排除；最终清屏/store后重新纳入精确比较。不能将某次驱动给出的零内容当作可依赖的产品行为。

扩展后的MRT门禁22项通过，原20项全部保留。普通Viewer仍测试20层实际影像、真实新帧、兼容/Cesium/UE三显示分支、六个检查通道和逐分支完整PNG恢复；最终GPU资源与请求账本均0，硬件为NVIDIA/Lovelace，无非预期WebGPU/页面错误。这是功能门禁，不能当作当前分辨率下的性能验收。

## 测试命令

```text
npm test
npm run typecheck
node tools/runMrtInspectionAcceptance.mjs tools/projectConfig.json
node tools/recordMigrationCheckpoint.mjs tools/passAttachmentsCheckpointConfig.json
```

最终GPU结果：`artifacts/migration/mrtInspection/browser/2026-11-01T06-51-03-663Z/results.json`。源码、测试JS、失败记录、diff和回滚见本项`checkpoint/`。

## 失败留存与边界

首次GPU夹具交换RG/RGBA附件却未移动原片元输出位置，native正确拒绝`vec2 → RGBA`。修正为冷准备期复用真实Shader，仅交换normal/material两个location，再编译匹配管线；没有放宽native校验。失败的475个输入/输出及实际结果保存于`firstFailure/sourceManifest.json`。之后新增模块释放语句误用了不存在的`releaseModule`，strict拒绝；按实际`ShaderCompiler.release`修正，失败源和日志同样保留。

本次491个产品/core输入、普通三入口、Scene23/Resource9与父RenderBundle检查点保持相同。Scene Worker仍是唯一场景/GPU/出帧所有者，资源结果仍直达Scene Worker。

原Backend93项现为**3等价行为、37明确API适配、24首版外后置非通过、29待核对**。本次不是FPS、GC、Dawn注销/ACK长尾或100层性能通过；已结束的20层/官方Native/96帧预算不追加，129层保持停止，Low128未采用。

回滚只需按`beforePatch/manifest.json`恢复修改前测试入口和运行器；新增测试可保留为不被导入的证据。产品无须回滚，旧工程和正式Worker产物未写入。需要移出文件时使用同盘安全回收。
