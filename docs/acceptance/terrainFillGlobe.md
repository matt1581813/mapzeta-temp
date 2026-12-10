# 普通地球填充发布与绘制验收

日期：2026-10-28。模块 9 的普通椭球填充接入切片通过；完整迁移继续，影像、交互/高度消费者和后续画面链仍未完成。

## 实际接入

`QuadtreeSelector.preparationCoverage` 保留完整、无重叠的目标叶覆盖，`rendered` 仍保持原祖先覆盖条件。只有完整几何、绑定和管线已发布的子覆盖，才能通过原 `allDrawable` 判断接替祖先。加载后代上限真正舍弃需求时，准备覆盖同步回退；没有修改原选择队列 golden 期望。

`GlobeSurface` 从实际 native CPU 来源启动原 BFS 填充传播。在本轮实际选集或原生几何变化时重建传播代际；真实 CPU/上传完成后恢复等待中的遍历，不随渲染帧重启。全新覆盖先让真实地形产生来源，避免无来源填充争抢初始请求。传播完成后，未连通叶使用原中间高度填充规则。

真实地形和填充分别拥有请求及 staged GPU publication；填充的 Resource Worker CPU 计算与 GPU 准备均使用原 native/logical/publication 额度。填充可以绘制，但不能令 native terrain 完成，也不能据此继续无限细化。真实 CPU 地形回来时取消填充准备；完整 native GPU publication 原子替换当前填充。

`TileSurfacePublication` 拥有完整或部分的顶点/索引、uniform 槽位和绑定。替换时沿用既有槽位、bindings、world/MVP 与值容器，只替换几何命令；提交新中心后才转移所有权并退休旧 buffer。GPU buffer 和可能产生新页的槽位分配都留在原准备预算中。取消、隐藏、LRU、销毁和晚到 binding 结果只退休实际所属阶段，不误删已发布几何。

仍使用同一个 surface pass、Scene Backend、真实 OffscreenCanvas、Worker rAF 和 queue.submit。没有增加 RPC、补帧定时器、逐帧 GPU-idle 等待或新的物理 pass。

## 测试先行与复现修正

原 CPU 几何/拓扑、粗细邻接、跨日期线、dirty source 和传播顺序来源继续沿用 `terrainFill/reference/` 的冻结源码及 22 组独立数值。新增普通 Globe 浏览器测试直接使用生产 GlobeSurface、FramePipeline、正式 Resource Worker 和真实 GPU；仅延迟一个已经实际计算并 transfer 的 native 地形结果，不伪造几何。

先保留缺能力失败：

- `globe-before-implementation-unit.log`：准备覆盖/分类尚未实现。
- `globe-before-implementation-browser.log`：普通地球尚无实际填充发布/绘制。

接入过程中，新增两项跨异步边界测试复现一个具体错误：图重启时重新入队会清掉尚未发布的 dirty 标志，可能把缺失 source 传播出去，或遗漏旧 mesh 的待更新输入。失败保存在 `globe-restarted-propagation-before-fix.log`。现在只由匹配 revision 的实际 `publish` 清除 dirty；入队不再覆盖这个状态。原同步行为/数值断言继续通过。

取消/代际判断用于真实可达的 native replacement、输入变化、hide/destroy 和 await 之后的所有权转换；不是稳定配置的重复参数校验。没有在帧循环新增类型/范围/结构检查、JSON key 或相机快照。

## 验收结果

| 检查 | 实际结果 |
| --- | --- |
| Node | **839/839**，无 skip |
| strict TS | main/render/resource/tests 四环境通过 |
| 正常构建 | 三入口，105 个自有产品输入；Scene v5 / Resource v9 |
| 实际填充 | 延迟一块前向 native 地形时，8 块实际绘制中有 1 块 fill；tilesLoaded=false |
| 真实像素 | 512×384 画布有 76,665 个蓝色像素；中央窗口 12,065/12,065 全覆盖 |
| 原子替换 | native 完成后 fill=0、tilesLoaded=true；8 组既有 prepared bindings 身份保持，仅 1 块几何替换 |
| CPU 所有权 | 所测填充 backing allocations 共 4,500 字节，替换后为 0；native 10 块及共用拓扑仍为 93,148 字节 |
| 取消/隐藏 | 近景填充后隐藏，fill 及准备归零；晚到结果不增加 GPU buffer，显示后恢复 native 收敛 |
| 销毁/晚到绑定 | 实际创建非空 native bind group 后延迟返回，期间销毁；staged buffer/slot 退休，晚到结果结算后同设备重建成功 |
| 最终释放 | CPU native/fill 数组、GPU buffers/textures、native/local/logical/publication 账本归零 |
| 真实出帧 | 本次普通填充门禁 112 完成帧 = 112 次真实 submit；零非预期 WebGPU/页面/Worker 错误 |

11 组受影响浏览器门禁通过：terrainFillGlobe、terrainFillResource、quadtree、quadtreeLifecycle、globeStartup、ellipsoidTerrain、minimalModel、drawBindings、uniformPages、loadBudget、browser。包含单 native/publication/logical 额度的旧四叉树进度与取消恢复，未删除祖先覆盖断言。

主结果：`artifacts/migration/terrainFill/globeBrowser/2026-10-28T14-26-45-537Z/results.json`，同目录保留 filled/native 截图及测试输入 SHA。完整来源、命令、构建身份、快照、差异及回滚见 `artifacts/migration/terrainFill/globeCheckpoint/`。

## 范围限制

这是普通椭球的功能验收，没有宣称真实 DEM、法线/材质、贴地/高度查询、完整交互或多影像通过。小画布未测主屏 20 层初始化/完全就绪静止/移动性能、GC 或长尾；129 层测试保持停止。填充会产生真实 CPU/上传工作，尚未据此宣称加载或 GC 性能改善。旧工程未修改，未替换旧正式 Worker；完整 14 模块仍按计划迁移。
