# Nanite 几何首包基线

2026-11-21，MapZeta 固定 `MZTT v1.0 / profile 1` 作为后续贴图工作的几何对照。样本为中国尊 03 段的一块两组件瓦片。`mesh90` 使用真实 Nanite 原生根页，粗层绘制 504 个三角形。`mesh0` 将同一批 32 个玻璃部件合成一个普通双面透明组件，绘制 1,351 个三角形。两者共享瓦片首显时机，各走已有的不透明与透明绘制路径。

[基线快照](../../artifacts/migration/naniteGeometryBaseline-20261121/reference.zip) · [SHA-256 清单](../../artifacts/migration/naniteGeometryBaseline-20261121/manifest.json)

## 固定的二进制布局

- 64 B 小端文件头，偏移 0 为 `MZTT`，偏移 4 的版本字为 `0x00010000`，偏移 8 为整包字节数，偏移 12 为几何配置编号 `1`。头内保存 `Float64` ECEF 瓦片原点和米／几何单位比例，实例保存相对瓦片 ENU 的 `Float64` 仿射变换。场景坐标投影沿用现有位置 high/low 路径。
- 头后固定 16 个目录槽，每槽 8 B，分别为 `byteOffset` 和 `count`。目录结束于第 192 字节。非空节按 16 B 对齐，空节两字段均为零。`Uint32Array`、`Float32Array` 和 `Float64Array` 共用一份首包缓冲。Resource Worker 入站验证，Scene Worker 在交接后按既定偏移读取。
- 此样例使用槽 0/1/2/4/8/9/10/11/12/13。槽 8 的页记录各 80 B，`pack = 0xffffffff` 代表内联载荷，偏移相对槽 12 的根数据区。`codec` 取 `0=RAW`、`1=Meshopt`。`payloadLayout` 取 `1=原生根页`、`2=玻璃位置`、`3=玻璃索引`。页内保存存储与解码字节数、几何范围及存储字节的 SHA-256。
- 槽 13 的细索引入口各 80 B。行内偏移 0/4/8/12/16 是包号、包内字节偏移、存储字节数、解码字节数、几何行号。24–39 B 是米制包围球，偏移 40 是米制粗层误差，偏移 44 是 `codec/layout`，48–79 B 是存储字节的 SHA-256。该样本用 Meshopt 编码的 MZLD，外部范围为 `detailIndex.bin` 的前 3,168 B，解码后为 4,764 B。槽 14/15 在本基线中为空。

参考实现和实际场景入口在同一快照中保存。 [二进制读表](../../.ai/.doc/2026-11-21-nanite-tile-bootstrap/tileBootstrap.ts) · [导出](../../.ai/.doc/2026-11-21-nanite-tile-bootstrap/buildTileBootstrap.mjs) · [当前模型集合](../../src/render/features/virtualGeometry/NativeModelCollection.ts)

## 验收范围和复验

| 项目 | 结果 |
| --- | --- |
| RAW、Meshopt 首包 | 72,080 B / 42,464 B。Web 的两轮真实 Worker 呈现中，两种编码的模型区域逐像素一致。 |
| Web 最近一轮首帧 | 从 Scene 开始加载到同帧 Viz 交换确认，RAW 78.84 ms，Meshopt 87.67 ms。细索引 HTTP 206 回读，销毁后 GPU 缓冲、纹理和 Resource 页计数归零。 |
| UE 5.9 对照 | 使用固定引擎提交 `726c6b8ecaf688541ecab4dac2c4829a86afec84` 读取同一 RAW 首包的根页及玻璃几何，得到 1 个真实 Nanite 代理、1 个普通玻璃代理，安装 3 条根引用。伴随原生结构和回退缓冲、启动错误与原始 trace 有独立记录。 |
| 本次重新生成 | RAW、Meshopt 和外部细索引均与历史产物逐字节相同。两份隔离 Web Worker bundle 与实际浏览器验收时逐字节相同，334 个构建输入全部匹配。UE 回放工程和双端输入均按 SHA-256 核对。 |
| 本次本地检查 | 首包严格 TypeScript 通过，117 个 WGSL 文件词法检查通过，8 种坏包按预期拒绝。已有 35 个专项用例在恢复 5 个原 SHA 夹具后通过 26 个，另外 9 个因旧目录和夹具缺失退出。 |

[Web 最近一轮](../../artifacts/migration/naniteTileBootstrapRebuilt-20261121/browser-2026-11-21T14-19-39-512Z/audit.json) · [UE 验收和原始限制](../../artifacts/migration/naniteTileBootstrapRebuilt-20261121/ueAndIndexReport.md) · [夹具恢复](../../artifacts/migration/naniteGeometryBaseline-20261121/fixtureRecovery.json) · [专项测试日志](../../artifacts/migration/naniteGeometryBaseline-20261121/unitTestsAfterRecovery.log)

冻结的是已上屏的首包配置及当前几何源码参照。gzip 混合载荷、根簇延后解码、普通 Viewer 通过 MZTT 入口流式安装细页、完整 03/03+04 数据集回归及最终场景性能均待独立验收。本次复用留存的 Web 和 UE 上屏结果，重新执行离线重建与专项测试。工作目录无 Git 元数据。快照保留包、读写与渲染基线、测试 Worker、UE 同瓦片回放和复验日志，UE 原生 trace 保留在清单记录的原路径。

需要重建时，用项目内 [重建配置](../../artifacts/migration/naniteGeometryBaseline-20261121/rebuildConfig.json) 的副本设置一个新输出目录，从项目根运行以下命令。整次重建之后按清单比较三个载荷的 SHA-256。首次保存的夹具失败日志和恢复后的结果都在快照内。

```powershell
node --max-old-space-size=1024 .ai/.doc/2026-11-21-nanite-tile-bootstrap/rebuildTileBootstrap.mjs <新配置路径>
node --max-old-space-size=1024 .ai/.doc/2026-11-21-nanite-tile-bootstrap/checkTileBootstrap.mjs <新配置路径>
```

## 纹理接入方案

1. **先打通 UV0 和材质身份。** 用独立的贴图载荷配置承载 UV0，根簇和细页都保留 UV 接缝以及材质槽。几何簇用槽位找到实例绑定的 `materialId`，材质记录 `textureId`、UV 通道、采样器、颜色空间和透明模式。旧几何快照继续按 `profile 1` 回读。
2. **保持原图尺寸，按 mip 下载。** 每张图保留原尺寸和既有图集，各自生成 mip。基色首选 KTX2 封装的 BC7 sRGB，在创建设备时协商 BC 能力。纹理独立索引记录原尺寸、编码、mip、包号、偏移、长度和内容身份。多张图可共用传输包与纹理内容，Resource Worker 按 `Range` 获取所需 mip 并复用现有取消和 `createCachePolicy` 边界。持久缓存缺省关闭。
3. **按材质保证首显和覆盖。** 根几何与可见材质的粗 mip 并行请求。OPAQUE 可用基色先显示。MASK 的首显档需在保留镂空轮廓的粗 mip 就绪之后发布，深度、颜色和运动矢量采用一致的 alpha 裁剪。现有普通透明玻璃继续走透明绘制，带纹理时共享同一下载和驻留机制。
4. **几何 LOD 和纹理 mip 各按屏幕需求推进。** 以可见簇投影和 UV 密度计算 mip 需求，Scene Worker 使用现有资源准备阶段按预算上传，在帧边界发布并通过既有资源寿命结算回收旧纹理。细化期间继续采样粗 mip。先按已驻留的尺寸分配，升级的瞬时预算计入新旧两份，同尺寸同格式的纹理可进入同一 BANK。JPEG 虚拟纹理作为大尺寸不透明实景纹理的后续对照，空间块流送需要独立的块索引。

首轮用一块有真实 UV 和基色贴图的模型执行几何不变的对照，比较 64 px 与 128 px 粗档。核对首次带纹理的呈现、达到目标 mip 时间、累计下载量、峰值显存、移动 GPU p95 及资源清零。用实际镂空部件单独核对 MASK 首显与切换。采样质量和成本达到要求后，再用同轨迹比较 GPU JPEG。 [资源缓存接口](../design/resourceCachePolicy.md) · [图像虚拟纹理的现有 Range 路径](D:/3rdParty/jpeg_textures/webgpu-demo/src/jpeg/jpeg-container.ts:564)
