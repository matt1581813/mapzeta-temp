# 可证明全覆盖的不透明影像暂停验收

2026-10-29，北京时间。模块 6/10 的保守下层需求暂停与恢复切片通过，完整迁移继续。

## 行为与实际修正

`findOpaqueImageryPrefix.ts` 直接读取现有准备关联：仅实际选择的纹理为 ready、来源明确 `hasAlphaChannel=false`、图层 show=true、alpha=1，且采样覆盖严格包含 `[0,0,1,1]` 时，才暂停此前的下层关联。未知透明性、未就绪、半透明、隐藏或部分覆盖均不构成证明。当前公开 API 不接受 split/cutout/day/night-alpha，后续增加此类功能必须纳入证明条件。

`ImageryLayerCollection` 以 `coverageDirty` 记录真实图像/配置变化。证明在需求准备阶段处理，不等待地形 GPU 上传。首版尝试把证明放到 GPU 发布准备中，真实移动测试出现 **6→14 个下层 HTTP 请求**；它们随后虽被取消，但已经发出。将需求结算移至地形发布之前后，当前移动窗口无新增隐藏下载。

稳定帧只读标志并复用已发布命令，不重复遍历证明、参数校验、投影归一化或 JSON key。暂停释放未完成的独立需求；其他 tile/共享用户和原生取消尾部仍按原 owner 结算。已经 ready 的缓存纹理及旧已发布 draw 的真实引用保留，按既有上界和退休规则回收。

alpha 跨过 1、显隐/层序、来源失效会撤销或重新建立证明；撤销后恢复真实下层需求。组成内容的 ready/final 计数只包含仍然需要的关联，不能因为被证明遮住的图片尚未到达而永久阻塞 LOD。

仍使用原 Surface pass、Backend、Worker/资源通道与有限准备额度，Scene v13 / Resource v9 不变。没有新 pass、线程、逐帧 RPC、补帧计时器或 GPU-idle 等待。

## 测试先行与范围

正式 manifest 的 `GlobeSurfaceTile.js`、ImageryState、QuadtreeTileLoadState、defined 已按原 SHA 冻结。提取并执行原 `updateImageryOcclusion` 函数，仅替换外部 selection 通知观察点，生成 **18 组独立 CPU 期望**；MapZeta 测试真实新函数，未在测试中复制判定算法。当前原两份完整 spec 作为参考保存；没有执行其中的 129 层硬件场景。

先保存缺 helper import 的单元失败和普通 Viewer 未暂停下层的真实 HTTP 失败，再迁实现。测试包含：默认/未知透明性、四边部分覆盖、严格浮点边界、扩展覆盖、中间/最高不透明前缀和未就绪上层。现有对象和 mask 不被改写。

## 结果

| 检查 | 实际结果 |
| --- | --- |
| Node / strict | **1265/1265**，零失败/跳过；main/render/resource/tests 四环境通过 |
| 构建 | 三入口、**141** 产品输入，Scene v13 / Resource v9 |
| 相关浏览器 | **48 组**有效证据；本候选代码执行37组，11组逐一核对全部现存 source/output SHA 后复用 |
| 下层投影 | Geographic 与 Web Mercator 各一组；上层使用已就绪的 Geographic 全覆盖来源，Mercator 下层是实际混合投影链 |
| 遮挡窗口 HTTP | Geographic **6→6**、Mercator **10→10**，移动产生新地形/LOD 时无新增隐藏图片下载 |
| 撤销后真实请求 | 降至 alpha=0.5 后出现实际下层 HTTP，等待中的图片保持 pending |
| 再次证明后取消 | Geographic 服务端新增关闭 **3** 个、Mercator **7** 个真实未完成下层响应；上层蓝色画面保持 |
| 再次撤销与混合 | 真实重新请求；两投影恢复 compositor 像素 `[127,0,127,255]`，落在原 source-over 的 ±2 量化误差内；隐藏上层后为红色 |
| 未知透明性 | 上层图片虽实际为纯蓝，未声明无 alpha 时仍加载下层；两来源都有 HTTP 增量和实际 pending |
| Mercator 部分根覆盖 | 单独真实场景验证不覆盖极区的 Mercator 上层：下层仍请求、pending=2、tilesLoaded=false；放行后正确收敛，中心为蓝色 |
| 稳定与退出 | 稳定窗口实际新增126/127个 Scene 帧，buffer/texture/bindGroupCreates 不增长；三场景移除后 buffers/textures 全零，零非预期页面/Scene错误 |

真实结果：`artifacts/migration/imageryOcclusion/browser/2026-10-29T05-33-25-104Z/results.json`。这是 512×384 画布的功能测试，不能据此推断全分辨率 FPS、GC/长尾、GPU负载或所有可能的局部覆盖。

## 保留的失败和边界

- 新测试的原始缺实现 / 未暂停 HTTP 失败。
- 初次页面把句柄存为浏览器只读的 window.top，修正为 topLayer；未改产品来绕过错误。
- 初次测试把 Mercator 根瓦片也视为全覆盖；其极区缺口使这个前提不成立。保留失败，新增明确的“不允许暂停”普通场景；正向全覆盖测试明确记录上层 Geographic / 下层两种投影，未放宽原覆盖判定。
- 移动时先下载再取消的真实失败，随后以需求准备阶段的修正消除该窗口新增隐藏 HTTP。
- 旧固定 120ms cadence 不利样本继续保留。本轮回归通过不是原停顿的因果解释或修复声明。

## 检查点与后续

来源、命令、完整源码 SHA、相对持久缓存基线的差异和未执行回滚步骤保存至 `artifacts/migration/imageryOcclusion/checkpoint/`。恢复前保留后续用户修改；协议/配置/源及三个构建入口成套恢复，不改旧正式 Worker。

2026-11-03 更新：逐瓦片按编码头部判定不透明（JPEG、无 alpha/tRNS 的 PNG、可证明的 WebP），并按“整层”判断覆盖——同一图层拆成多个源瓦片时合并判断，外边界仍沿用原严格 0/1，内部拼缝只容许舍入误差；透射率按层相乘，跳过边界总在图层边界。可选透射截断 `imageryTransmittanceCutoff` 默认 0（行为不变）。100 层实测（截断 1/510）：8400 个图层贴片跳过 864 个，画面最大差 1 个色阶；20 层无跳过、帧率不变。记录见 `artifacts/migration/imageryTransmittanceCutoff/runs/`。

原策略只证明整个单瓦片被一个上层关联完整覆盖；多个部分区域的 union、更细的区域暂停及将来 GI buffer 范围仍待具体需求。接下来继续 tileDiscardPolicy、其余加载/FrameGraph组合、大气/天体、双 HDR、TAA 和实际主屏分辨率20层性能。完整14模块保持进行中，129层测试停止；未初始化 Git、提交推送或删除文件。
