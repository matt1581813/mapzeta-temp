# 数组驻留诊断与几何覆盖离线核对

2026-11-02。产品/core 未改；M14.5 仍未通过。新的单 Scene 原生诊断因探针契约错误终止，未重跑。下面区分已取得的数据、未取得的证据和离线计数。

## 原生诊断：工具失败，不能算通过

按[冻结计划](../../artifacts/migration/imageryResidencyAllocation/plan.md)启动一次真实 100 层、主屏 2560×1440@240Hz 可见全屏 Viewer，原 10 服务×10、LOD8、HDR/AA/大气/光照 Off。真实 Scene/Resource Worker、OffscreenCanvas、原生 rAF/submit 继续运行。

初始完全就绪时保存了 529 次事件/529 个来源、元数据缺失 0、溢出 0；公开状态确认 100 层、HDR disabled，页面错误 0。随后第一次材质快照错误地检查 `selectedColor !== undefined`，将合法的 presentation 原色消费者当成不支持的 profile。当前生产 `_selectColor` 实际根据 preparation.linear 选择原色/派生批次，颜色记录有身份不代表 HDR 已启用。这里是探针错误，不能归为产品故障。

失败发生在事件流导出和第一个 GPU 窗口之前。因此：

- 没有保留完整页分配事件，无法补算具体首次放置顺序。
- 没有新的 GPU 窗口、移动或恢复结果。
- 原结果只记录 Resource Worker 的 close，Scene close 在写结果时仍为 false；即使随后 browser 清理已结束，也不能宣称本轮证明正常双 Worker 关闭或最终 GPU/request 账本零。
- 原始失败、受测 469 份源码快照和运行产物保留；预算为 terminal_failed，不重跑或换名追加这次诊断。

探针已移除这条重复且错误的内部条件，场景是否禁用 HDR/光照仍由配置和实际就绪边界验证。工具改为在任何材质检查前先导出事件，并在失败清理前尽量保存事件及实际清理结果。新工具通过语法和 strict4 检查，**修正后原生验证未执行**，不改写原失败。

## 现有数据对“页面亲和提示”的限制

[完整 100 层既有结果](currentRendererPerformance.md)的就绪快照：19 个材质、978 个原色批次，3 页×192 槽，515 个驻留；兼容类别只有一个。

本次失败前 source 元数据只在成功 reserve 时首次登记。529 次事件恰好对应 529 个来源，意味着该记录区间没有额外的 release/pressure/重复 reserve 事件；未驻留来源的释放不产生页空洞。这是保留下来的**聚合计数推论**，不是完整事件重放。

在同一兼容类别且没有释放空洞时，旧页都已填满，只有最新页还有空槽。此时单纯“优先选同组已有页”的提示没有其它可选空间，不能直接改善初始放置。[推论及限制](../../artifacts/migration/imageryResidencyAllocation/allocationAggregateInference.json)明确：本次没有保留逐来源类别；单类别事实来自较早完整快照和当前 loader 策略，不能当成新事件级证明。不据此添加 affinity Map、扩槽或页迁移。

## 离线几何覆盖：明确计数，不是性能收益

保存的 tile `3/12/1` 有 120 个实际批次，其中 79 个不是全瓦片覆盖；其矩形并集之外面积合计为 24.586/120，即所选 UV 空间约 20.49%。这不是屏幕像素面积或 GPU 成本比例。

进一步直接调用当前真实 Resource 椭球网格生产器和拓扑函数，重建该普通椭球瓦片：320 顶点、1710 索引、570 三角形，含原 skirt 顺序；索引数与保存的 native draw 一致。**没有读取原 GPU 几何字节，也未覆盖 fill/任意网格**，不能将重建等同于原 GPU 几何指纹。

以捕获的真实 f32 矩形和 Mercator selector 对三角形 UV 包围盒做离线计数，另算保留相邻顶点一圈的更保守集合：

| 离线方案 | 原三角形总数 | 保留 | 减少 | 部分索引形状 | 假设共享 uint16 字节 |
|---|---:|---:|---:|---:|---:|
| 三角形 UV 包围盒与覆盖相交 | 68400 | 55410 | 18.99% | 3 | 7248 |
| 上述集合再保留一圈相邻三角形 | 68400 | 58660 | 14.24% | 2 | 4620 |

两大批次（256+44 关联）仍各保留全部 570 三角形。字节数只按该瓦片独特 mask 计算，假设全覆盖复用原索引；尚无产品缓存/资源实现。计数没有验证 f32 插值、隐式导数、实际像素、CPU 准备成本或新增 GPU 资源生命周期，不能宣称 GPU 已提升 14.24%。

可复现命令：

```text
node tools/analyzeImageryGeometryCoverage.mjs tools/imageryGeometryCoverageConfig.json
```

[真实生产器与离线结果](../../artifacts/migration/imageryResidencyAllocation/geometryCoverage/results.json)及 sourceManifest 保留来源和生成代码；输入有 SHA。本计算没有启动浏览器、网络或 GPU，没有重新消费原生预算。

## 下一步与当前身份

下一因素优先考察只为原色/AA-Off 消费者准备覆盖索引子集，保持真实源取样、层序、alpha、材质和两纹理槽位。须先冻结独立计划，证明正常覆盖、边界、裙边、fill、索引类型、部分失败及资源退休；HDR/MRT/TAA 的透明像素仍可能写 motion/reactive 等附件，不能直接套用。稳定帧不得新增索引扫描、容器或 GPU 对象。实际 GPU/全图质量不支持时撤回。

当前没有实施该产品候选。492 产品/core、460 普通编译源/40 输出和已验收私有 SDK/core 包与原基线一致，见[本轮完整性](../../artifacts/migration/imageryResidencyAllocation/finalIntegrity.json)。1763 CPU 是原同源码实际结果，本轮未重跑完整 CPU/113 全局或 20/100 长测。Scene Worker 渲染权威、资源直连、主线程 API/DOM 边界保持；无代理、129 层、旧工程写入或正式包替换。
