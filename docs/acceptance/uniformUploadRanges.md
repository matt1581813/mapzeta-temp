# 地表uniform稀疏上传合并验收

2026-11-01。本项功能通过；完整14模块迁移、剩余36项Backend契约、RenderBundle和综合性能继续未完成。

## 实际原因与边界

旧正式版与当前`UniformPageSet.flush()`原来都只合并相邻dirty槽，不能把问题说成“没有批量上传”。本轮主屏真实Scene诊断发现：当前第二视角只有5个目标buffer，每帧却产生13次`writeBuffer`；地形页4次、影像矩阵页6次，另外3个环境参数页各1次。两个地表页的dirty区间被保留的缓存槽位隔开。首次来源栈均为`UniformPageSet.flush → WebGPUBackend.flushUniformPages → FrameTransaction.end`，没有采样窗口外的上传。

本轮两个视角确认为7/13次，**没有重新复现历史随机长测45.16次/帧，也未对旧版7.92次归一化全部draw和页面布局**。因此确认的是稀疏页的一条额外调用来源，不是对全部历史差值或非GC停顿的统一归因。已终止的旧/新20层性能预算没有重启。

## 最小产品修改：3个文件

- `src/render/gpu/UniformPageSet.ts`：增加内部`uploadMode`，默认`adjacent`保持原相邻合并；显式`span`从第一个待上传revision覆盖到最后一个待上传revision。模式只在构造入口验证并保存；帧内没有新增参数归一化、遍历校验或分配。
- `src/render/features/globe/GlobeSurface.ts`：地形144字节/128槽页面选择`span`。
- `src/render/globe/imagery/ImagerySurfaceDraw.ts`：影像矩阵144字节/128槽页面选择`span`。

两处页面按实际256字节alignment各为32768字节。完整CPU staging始终保存每个槽的最后值，原生buffer只有`UNIFORM | COPY_DST`用途，GPU不能写回它。覆盖干净间隙会重复上传已保留的正确字节，不移动地址、不替换绑定。原同帧已用值禁止覆盖、失败后重传、提交/丢弃及退休顺序均保留。后续设备alignment仍以实际值推导；32KiB是本机和本次测试的页面上限，非所有设备常量。

默认1024槽及其他参数页继续使用相邻策略，未全面改成整页上传。核心计算、协议、渲染质量、限帧、pass和资源池未改。所有产品修改均在Scene Worker渲染目录，main和Resource Worker所有权保持。

## 原测试、红测与真实GPU结果

先保留原33项page/history断言，再新增4项真实生产实现测试；修改前33通过/4失败，修改后37通过。新增断言覆盖干净中间槽、已上传revision端点、同帧值保护、discard重传、实际native上传失败后的重传及构造入口的非法模式。

原3073槽/4页/三次提交GPU门禁完整保留，仍是4/4/0次上传、零数值误差、稳定绑定及退休归零。追加真实GPU稀疏三槽测试：独立compute consumer读回`[10,20,30,11,20,31,12,20,32]`；中间槽20保持，三次提交及一次discard后的准备各为1次/528字节上传。修改前数据已正确但调用是2次/32字节，原生红测因此失败；修改后通过。没有逐帧GPU-idle等待。

其余实际执行：

| 检查 | 结果 |
| --- | --- |
| 全CPU | 1718通过、0失败 |
| strict | main/render/resource/tests四套通过 |
| 普通构建 | 3个隔离入口、458源码输入 |
| 相关原生回归 | uniformPages、drawBindings、imageryLodDemand、temporalEnvironment共4组重新运行通过 |
| 原生产/core输入 | 共490个，只有明确的3个产品文件改变，core不变 |

## 有界主屏成对诊断

冻结计划：`artifacts/migration/uniformUploadRanges/plan.md`。基线、候选各只执行96个真实提交帧：每个就绪视角16静止、32微移动帧。实际主屏2560×1440、240Hz；20层共享本地Geographic2、standard大气、兼容显示/HDR关闭、AA关闭。

| 窗口 | 帧数 | draws/帧 | 上传调用/帧：前→后 | 上传字节/帧：前→后 |
| --- | --- | --- | --- | --- |
| 视角0静止 | 16 | 110 | 0→0 | 0→0 |
| 视角0移动 | 32 | 110 | 7→5 | 29376→30624 |
| 视角1静止 | 16 | 76 | 0→0 | 0→0 |
| 视角1移动 | 32 | 76 | 13→5 | 20000→30880 |

对应减少28.6%/61.5%的调用，代价为每帧增加1248/10880字节。两个就绪视角和恢复截图的PNG SHA跨版本逐项相同；每个观察帧都推进实际Scene提交序号。两版最终texture/buffer/registry/request均0，两个Worker关闭，非预期错误为空。

整卡GPU入口基线54%、候选26%；各8个一秒样本的峰值54%/44%，显存和原始样本均保留。窗口很短且外部负载不同，**不从这些数值推导GPU/FPS收益**。本轮未收集新的FPS分位、GC、原生注销CPU或呈现ACK长尾证据，也未运行10分钟和100层性能。以后低端设备是否更合算仍需其真实工作负载测量。

## 证据、失败、回滚与下一项

证据根目录`artifacts/migration/uniformUploadRanges/`：

- `beforePatch/manifest.json`：3产品文件和原unit/native/runner共6份修改前源字节。
- `red/manifest.json`：真实失败时的unit/native测试、生产上传器及两份编译入口；`cpuRed.log`、`nativeRed.log`保留失败。
- `baseline/2026-11-01T04-22-19-080Z/`与`candidate/2026-11-01T04-29-54-353Z/`：完整96帧数字账本、每buffer范围/一次性来源栈、GPU/显存、请求文件、截图、资源/恢复、测试输入和输出源码快照。
- `comparison.json`：每帧调用/字节/draw和三个PNG直接对照。
- `cpuAccepted.log`、`allCpu.log`、`typecheckCandidate.log`、`build.log`及四组门禁日志：实际通过结果。新增诊断入口第一次strict失败是WebGPU方法返回类型`void/undefined`不匹配，保留于`typecheckFirst.log`；改正测试声明后通过，非产品故障。
- `candidateProduct/manifest.json`与`checkpoint/`：实际3路径差异、完整当前声明目录快照、门禁结果、回滚和未完成项。

按`beforePatch/manifest.json`恢复3个产品文件并重新构建三个普通入口可回滚产品；需要回滚新增测试时恢复同清单中的unit/native/runner，诊断及失败可保留为证据。旧Cesium工程和其6个正式产物没有写入或替换。

下一项先迁移原RenderBundle缓存断言并核对真实调用路径，再实施经验证的复用；继续剩余Backend/14模块审计及单独冻结的旧优化100层对照。本文不是完整迁移或47毫秒长尾修复结论。
