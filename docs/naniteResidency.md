# 原生虚拟几何：有界驻留与物理地址复用

2026-11-14的实现及原始失败记录。该组在跨运行法线逐位比较处失败，未执行到物理淘汰/重新安装、配对截图和显式最终归零。**后续2026-11-15的[同设备对照与有界驻留验收](naniteResidencyControl.md)已通过新独立预算，闭合本样本这些流程；本文原failed及其证据保持原样。** 正式Worker未替换，也不等于完整流式/多资源/九段性能验收。

最新[显卡基线核实](naniteGpuBaseline.md)进一步确认旧基线为NV、本组为AMD，切回NV后旧normal逐位恢复；不是池重映射缺陷。

前置：[动态 LOD 与提交 cut](naniteRuntimeSelection.md)。固定 UE 5.9 commit、原生 v3 几何和 v2 侧块不变；旧 UE/Cesium 工程和资产只读，正式 `dist` 未替换。没有 Git 初始化、提交、推送或代理。

## 1. 实现边界和文件

| 文件 | 实际职责 |
| --- | --- |
| `render/features/virtualGeometry/NativeResidencyState.ts` | 最多64个槽的顶点/索引成对区间分配、引用锁、使用次序和代际；无 GPU、几何字节或帧驱动 |
| `render/features/virtualGeometry/NativeGeometryPool.ts` | 三个固定容量 f32 GPU buffer 的共享所有权、未锁页 LRU 回收和容量变化通知 |
| `render/features/virtualGeometry/NativeGeometryBank.ts` | 可选共享池模式、原生逻辑地址到物理地址的安装时重映射、引用依赖和安装交接；保留原固定地址模式 |
| `render/features/virtualGeometry/NativeGeometrySet.ts` | active/pending cut 与请求依赖的锁、容量不足时保留有限页结果、实际提交结算后释放、显式 `evictUnusedPages()` |

Scene Worker 仍独占 Camera/LOD/GPU/Shader/Worker rAF/submit。Resource 专用端口、原 meshopt/HTTP Range/地址图处理不变，Resource 协议仍为16。main 不接几何和渲染。GPU 解码复用未修改的原 `nativePageInstall.wgsl` 与 `nativePageDecode.wgsl`，没有在 CPU 解码位置、法线或 strip，没有新语义 pass。

## 2. 容量与地址

`NativeGeometryPool.create(backend, vertices, indices, maximumPages=64)`：

- `vertices`：物理顶点容量，位置/法线各 `vertices*12` 字节。
- `indices`：物理 uint32 索引容量，`indices*4` 字节。
- `maximumPages`：同时占用的槽数，1..64。两个独立地址空间均 first-fit；任何一边或槽数不足，都不部分预留另一边。
- 三个存储 buffer 总计 `vertices*24 + indices*4`，创建入口限制最多32MiB；不增长。预算仅指这三个父 buffer，不包括有限安装暂存、材质/uniform、shader 或 Resource CPU 缓存。
- 空间回收表示归还共享池区间，**不会缩小已经分配的 buffer，也不等于驱动显存下降**。当前仍是小型 f32 正确性存储，并非最终 packed resident/压缩顶点方案。

`NativeGeometryBank.create(..., maximumBytes, pool?)` 的共享池是显式可选项，创建时核对同一 Backend、池预算和单页是否能装入。旧省略参数的路径保持原固定逻辑地址。一个资源的逻辑页地址不再等于物理地址；安装时仅调整簇目标顶点/索引、reference table 的地址及其基址，其余原生压缩数据仍交给 GPU。

绘制时只在 cut 真变化处，把已经选好的逻辑 span 拆为物理 span；packet、span 和页 mask 复用。稳定帧没有新快照、JSON、目录解析或分配器扫描。

## 3. 生命周期与成本

实际可达的所有权转换如下，不能扩展成每帧重复参数校验：

1. **根覆盖锁**：根安装成功后保留一个锁，BANK 销毁时释放，不能因当前 fine 不直接画根就淘汰它。
2. **active/pending cut 锁**：每个槽各有固定页 mask；候选填入时锁定页。真实 Scene submit 接受后才释放旧 active；拒绝则释放 pending。共享池不能覆盖仍被待提交命令引用的地址。已提交旧读与后续安装写由同一个 WebGPU queue 的顺序保证，不等待 GPU idle。
3. **待处理请求依赖锁**：从实际请求开始到完成/取消，保留转码祖先。不会把依赖永久当绘制驻留锁。安装入口另锁住实际 flattened reference target，防止等待原生绑定时目标被复用。
4. **安装到 Scene 的交接锁**：新页 queue 接受后，安装锁仍保留到 Scene 先接纳 readiness、再调用 `acknowledgeInstallation()`。否则容量通知 microtask 可在 awaiting Scene 恢复前让另一任务淘汰新页，造成“先 false 后又发布 true”的竞态。该检查和锁只随安装/接收发生。
5. **准备中销毁**：BANK 标记退役，等待已经持有的有限绑定准备结束后在安装 finally 释放临时 buffer、锁和 shader 租约；不把准备完成误当成功发布。真实 CPU native-boundary 用例覆盖这条路径。

容量不足返回 `undefined`，不创建临时 GPU buffer、不提交，也不伪装成功。Set 保留已下载的一份页结果及其取消所有权；使用预分配的逐页 capacity revision，只有实际容量变化才重试，不逐帧重试、不重复 HTTP。容量通知采用一个保留回调和合并 microtask，不新增 timer/rAF/main RPC。网络与数据容量仍受原 Resource/每页请求约束。

所有 unlocked 页才可成为 LRU 候选；不足以容纳受锁工作集时继续使用父 fallback。当前没有强制驱逐 active cut 的“降质量救场”策略，也没有普通 Viewer 的全局资源调度接口。根容量也必须真实获准后才能创建 Set。

## 4. 已执行检查

- **128/128** 受影响 CPU/HTTP/MessageChannel/native-boundary 测试通过；保留编译缺实现的红样本。
- 新增测试覆盖成对原子分配、碎片/容量、根/active/pending/transcode 独立锁、LRU 复用及 generation、容量通知合并/关闭、部分 GPU 分配回滚。
- 真实 `NativeGeometryBank` 在原 native 页元数据上运行：安装交接锁阻止提前淘汰；解锁后回收/重新安装；原传输 parameters 不被修改；容量不足不创建 buffer/submit；真实绑定 Promise 未完成时销毁，原依赖保留至 finally；提交拒绝归还槽；旧 fixed BANK 路径重复安装不重复分配。
- 另从实际产品上传到 native 边界的参数中逐簇核实 normal 的压缩流地址、字节数、精度和 scan 数未被重定位修改；Shader 本体也没有修改。这缩小了差异范围，仍不能替代同设备 fixed/pooled 原生对照。
- 上述 BANK 测试只 mock native GPU 工厂/编译/提交边界，不复制产品分配或清理算法；不能代替真实 GPU 解码、呈现或 Scene cut 耦合验收。
- main/render/resource/tests strict TS 通过；补充 BANK 用例后 tests strict 重新通过。
- 三入口隔离构建通过：main 24/0/0，Scene 0/240/0，Resource 0/0/18。相较前日，普通构建额外两项输入及两项修改属于已有云渲染工作，见 `ordinary-source-delta.json`，没有改写或纳入本次实现成果。
- 收尾核对时，另一个云工作流又改变了7个普通构建输入，已记录在 `post-run-source-identity.json`；未覆盖它们，也不把先前普通构建声称为这些后续改动的验收。原生候选的323个真实输入仍与本组捕获时逐文件完全一致。

## 5. 唯一原生组：未通过

一次准备/一次浏览器预算已 **TERMINAL**，没有追加。物理显示模式2560×1440/240Hz，drawing buffer相同，HDR/AA Off，启动 GPU0%、可用RAM约36.5GiB，Node堆上限2048MiB。

夹具真实预留17个顶点和21个索引，使候选根/细节均使用非零物理偏移；原始 GLB 仍是独立参考。对保存基线的 GPU 数值比较把物理索引恢复为逻辑地址，仅作诊断归一化，不在 CPU 生成几何。

已实际完成：根504三角、未完成 Range 取消和重访、细节3500三角、32帧初始/完整稳定窗口；GPU 回读后原始 GLB 数值断言通过。保存数据离线核实真实完整 bundle 出现 `firstIndex=10605,count=10500`，源逻辑 firstIndex 为10584。

| 与旧接受基线比较 | 数量 | 不同分量 | 最大绝对差 |
| --- | ---: | ---: | ---: |
| position | 47391 | 0 | 0 |
| 归一化后的 index | 10500 | 0 | 0 |
| normal | 47391 | 37852 | 4.3213367462158203e-7 |

对原始 GLB 的最大位置差仍为0.00012508392334m，最低 normal dot 为0.9999791358683088；有向位置三角形集合一致。但严格全数组比较要求逐值一致，normal 不满足，**原组仍 failed**。当前证据不能唯一判定池地址变化、编译或运行环境对这项差异的贡献。

`assert.deepEqual()` 为大数组生成了巨量差异文本，宿主同步错误格式化拖长了运行；`watchdogExpired=false`。不能把这次宿主等待称为 GPU stall，也没有 trace 用于 GPU/GC 归因。失败 driver/config SHA、实际 bundles/maps、完整回读、`browser.log`和原`results.json`均保留。后续仅把两处全几何断言改成保留**同一精确条件**的首差异短报告，已语法检查，**未再原生运行**。

**没有执行到**：动态切换后的物理页淘汰检查、提交拒绝/接受后异常与页锁耦合、容量压力等待后自动重装、配对完整 GLB PNG、准备中销毁的原生流程和显式最终零账本。不能用新增 CPU 通过补称这些原生阶段通过。浏览器关闭不等于已证明资源账本归零。

## 6. 接续与回退

证据目录：`D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-14-native-residency/`。

- `failure-audit.json`：离线差异与未执行项，不是新原生 pass。
- `attempt1/results.json/sources.json/build/`：失败的原始身份及完整数据；`failed-driver/`保留当时宿主。
- `cpu-verified.log`：128项通过；`ordinary-build.json`和strict日志：实际构建证据。
- `baseline/`、`checkpoint/`、`sourceCheckpoint.json`、`changes.patch`：修改范围、SHA与回退证据；保留用户已有云改动。

下一组应先在**同一个真实设备/同一次启动中**做固定 BANK 与共享池 BANK 对照，分别核实压缩源、法线输入参数、shader身份及原始输出，查清旧 normal 的位差。保留旧逐位失败；不能直接放宽容差或仅因 unlit 当前不使用 normal 就删掉检查。随后完成尚未执行的容量/页锁/重新安装/像素/归零流程，需要新的明确有限预算，不重开本组。

本轮没有测 FPS、p95/p99、最大间隔、≥25/50ms长尾、帧CPU或GPU pass时间，没有实现 packed resident/GPU-driven/普通Viewer-HDR-TAA/完整03九段240FPS。回退以SHA核实后的独立目录/patch为准，不能覆盖用户后续修改或自动删除新文件。

```powershell
node --max-old-space-size=2048 tools/nanite/interop/runNativeResidencyUnit.mjs tools/nanite/interop/nativeResidencyUnitConfig.json
# 原生预算已关闭；仅保留执行记录。
node --max-old-space-size=2048 tools/nanite/interop/runWebNativeResidency.mjs tools/nanite/interop/webNativeResidencyConfig.json
```
