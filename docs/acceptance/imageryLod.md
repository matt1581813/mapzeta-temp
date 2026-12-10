# 经纬度与 Web Mercator 影像 LOD 验收

日期：2026-10-29，北京时间。模块 10 的纹理祖先回退、目标需求与原生发布边界切片通过；完整影像模块及首版仍进行中。

## 修复的实际问题

上一切片只对实际绘制的地形建立影像需求，而且只消费目标层级图片。地形先细化而新图片未到时，会露出未贴图地表；若简单禁止未就绪子瓦片绘制，又会形成“未绘制就没有图片需求”的等待环。

真实 HTTP 测试先扣留子图像：修改前 Geographic 近景的 **196,608 个像素全部露出底色**，没有祖先红色纹理。失败结果和截图保留在 `artifacts/migration/imageryLod/browser/2026-10-29T02-46-33-276Z/`，不是根据代码猜测的问题。

## 实现与边界

| 所有者 | 实际变化 |
| --- | --- |
| `ImageryTextureLoader` | 关联建立时保留已有的源祖先，按近到远选择就绪纹理；可监听已经加载中的祖先，但不为回退无条件下载全部父链。祖先保留有实际 demand/draw lease，目标准备好或需求离开后释放 |
| `ImageryLayerCollection` | 将目标图片需求与实际绘制分开；目标仍加载时发布可用祖先，目标 native 绑定全部就绪后原子替换。旧 draw 的更强租约保留到替换/退休，不能提前释放所采样图片 |
| `ImageryTileMapping` | 使用实际祖先 rectangle 重算采样变换。若从 native Mercator T 切到已重投影的 geographic V，连覆盖 mask 的纬度边界一起换算；相同投影复用原 mask 身份。仅在准备/纹理替换时执行 |
| `QuadtreeSelector` | 几何 DONE 与组成画面的 native-ready 分开，图片未就绪不会把已完成地形改成 LOADING 重载；完整子内容就绪后才替代祖先 |
| `GlobeSurface` | 对不重叠的 `preparationCoverage` 建立子影像需求；缩小时另用稳定 `contentRequired` 请求粗瓦片内容，保持细瓦片绘制直到粗目标就绪。这个列表不混入 fill 的不重叠覆盖图 |

经纬度与 Web Mercator 两条真实来源都支持。Geographic 子瓦片使用 geographic UV；Mercator 子瓦片可使用 mesh 的 Mercator T，或在祖先已经重投影时显式改用 geographic UV。需要 geographic/polar 像素的消费者不会借用未重投影的 raw Mercator 纹理。

选择器对有组成内容的 provider 在创建期绑定 readiness 方法；帧内只读取真实发布状态，没有逐帧反射、配置复查、序列化相机或新 RPC。一个 tile 的 rendered/preparation/coarser-demand 身份按同一 epoch 去重。稳定 observer、映射、mask 和原有两份选择数组继续复用。

沿用当前 Surface pass、Backend、ResourceClient、帧发布和有限数组预算；没有新增 GPU pass、device、帧 timer、GPU-idle 等待、无限 in-flight 或停止静止出帧。Scene v12 / Resource v9，外部影像 API 不变。

## 测试先行与原始参考

冻结了正式 `TileImagery.js`、`ImageryState.js`、`defined.js` 和完整原 `TileImagerySpec.js`。原三项 spec 的测试体不变，只适配 import，在原实现上实际执行通过，作为行为参考；**这三项不混入 MapZeta 单元总数**。

MapZeta 保留对应的实际验证：目标绑定未返回时保持祖先、错误不伪装成永远 pending、按所需投影判断祖先是否可用。浏览器与 Worker 门禁均运行新的真实产品所有者，没有隐藏使用旧 Cesium 的 Scene/绘制后端。原始 SHA、执行记录和 256×256 蓝/红分区 PNG 在 `artifacts/migration/imageryLod/reference/`；分区输入能区分祖先 UV 和误用整张 child-local UV。

## 当前结果

| 项目 | 结果 |
| --- | --- |
| 全套 Node | **1231/1231**，零失败/跳过；新增 3 项组成内容选择/粗化需求和 2 项投影 mask 检查 |
| TypeScript | main/render/resource/tests 四环境 strict 通过 |
| 普通构建 | 三入口、136 产品输入；Scene v12 / Resource v9 |
| 相关浏览器证据 | **42 组**；31 组在本候选源码执行，11 组核对全部现存 source/output 身份后复用；恢复执行仅补跑改变的门禁 |
| Geographic 回退 | 目标图像真实 HTTP 被扣留，地形已细化至 5 级；三次真实 compositor 截图各 **196,608/196,608** 像素为正确祖先红色 |
| Web Mercator 回退 | 同样三次完整红色覆盖；包含远景已重投影祖先到近景 native T 目标的实际路径 |
| 目标替换 | 两种来源放行后均为 **196,608/196,608** 绿色目标像素，影像需求收敛 |
| 缩小/再放大 | 两条路径均恢复 0 级根画面，再回到 5 级近景目标，颜色和收敛正确 |
| 稳定复用 | Geographic 78 帧、Mercator 79 帧内 buffers/textures/bindGroupCreates 均不增长 |
| 离开视图 | 未完成需求取消，返回原视角恢复；累计取消分别 9、20，包含前置细化中已过时的需求 |
| 普通入口退出 | 两条来源 buffers/textures 均归零，零非预期错误 |

普通结果：`artifacts/migration/imageryLod/browser/2026-10-29T03-17-33-602Z/results.json`。

### 原生等待/持有期验证

独立真实 Worker 门禁只控制两处外部完成交付：正式 Resource Worker 已 transfer 的地形结果，以及真实 BindGroupCache 创建好的 native binding Promise。未复制业务算法或制造 GPU 结果。

- 扣留 **2 个真实子地形结果**：仍绘制 0 级祖先，但已有 **4 个子影像需求**，证明请求不依赖 child 已经绘制。
- 放行地形、扣留 **3 个真实影像绑定**：图片已 ready，Scene 仍完整绘制祖先；截图 **196,608/196,608** 红色像素。
- 放行绑定：新的真实目标完整绘制，截图 **196,608/196,608** 绿色像素。
- 在另一区域实际进入 binding 准备后销毁来源/地球，再交付迟到 binding：无复活/原生错误；退出 **126 帧/126 submit**，buffer/texture/registry 全零，pending/remote/local/owned/publication/shared/server 账本全零。

结果：`artifacts/migration/imageryLod/demandBrowser/2026-10-29T03-15-26-621Z/results.json`。本门禁同时核对普通 `buildMetadata.json` 与独立 `testBuildMetadata.json`；普通 LOD 页面也保存 runner/HTML/实际 PNG 输入 SHA。

## 保留的失败与修正

- 原始缺祖先回退的底色截图/断言失败。
- 原 spec 运行器最初错误使用 Jasmine 旧 API，和缺 PNG 的后续失败：适配当前固定 Jasmine 7 API，未改原 spec body；保留日志。
- 首轮 Mercator 夹具错误扣留初始 level 1：原映射为 Geographic 根选择 0 级、Mercator 根选择 1 级。按原数值夹具修正 HTTP 初始放行范围，仍保留扣留新目标与完整像素断言。
- source-built 测试错误读取不存在的 registry.size：strict 失败保留，改用真实 resourceCount 并检查零。
- Mercator/geographic mask 转换两项缺实现失败，随后保留真实 mapping 实现测试。
- 缩小测试最初在 Camera/配置 ACK 后立即读取旧 selection，得到 5 而非 0：等待实际提交信号后再检查，目标仍严格为 0；未改产品限帧/加载条件或放宽像素预期。
- 上一切片固定 120 ms cadence 失败仍保留，原因未证实；本轮原 cadence 门禁通过，不据此宣称长尾已修复。

## 交付身份与继续工作

主要命令：`npm test`、`npm run typecheck`、`npm run build`、`npm run test:imageryLod`、`npm run test:imageryLodDemand`。完整执行/复用原因在本切片 `regressionResults.json` 和 `identityPreflight.json`；检查点保留相对上一普通影像切片的源文件差异、SHA 快照与未执行回滚步骤。

这是两个投影和受控状态窗口的功能验收，不是逐显示帧采样的全部视觉边界或性能门禁。尚未运行实际分辨率的 20 层初始化/完全就绪静止/移动加载性能、GC/长尾和移动设备 FPS。

继续完成 source persistent Blob lease/cache、tileDiscardPolicy 和严格可证明遮挡的下层舍弃；随后继续大气、双 HDR、TAA 和整体验收。129 层测试保持停止；旧工程只读，未初始化 Git、提交推送、替换旧正式 Worker或删除文件。
