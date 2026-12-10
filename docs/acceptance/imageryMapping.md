# 地形与影像瓦片映射 CPU 验收

日期：2026-10-29，北京时间。模块 10 的准备期 CPU 映射切片通过；普通影像图层/GPU 绘制尚未接通。

## 实现与调用边界

`src/render/globe/imagery/ImageryTileMapping.ts` 复用已验收的 Geographic/WebMercator tiling 和 @cesium/core。构造函数接收来源、图层所有者已准入的内部 metadata，捕获覆盖/层角色/范围和稳定 spacing 因子；不重复校验完整来源配置。`map` 在创建 tile/layer association 时计算，不应每帧重新调用。稳定 draw 应持有结果。

保留原 ImageryLayer 的纹素间距选级、minimum/maximum source/terrain level、1/512 边界去重、原列/行顺序、基础层最近边缘延伸、overlay 局部覆盖，以及严格 Mercator 纬度边界的 useWebMercatorT 选择。保持原乘除/log 舍入顺序，避免在 LOD 阈值附近改变选级。

结果包含影像 x/y/level、地理 rectangle、terrain UV 覆盖、texture translation/scale 和 Mercator 标志，数值结果独立且不可变。`transform` 允许后续真正就绪的 ancestor 重新计算纹理变换。每次计算使用局部 rectangle，不依赖上一瓦片残留的模块 scratch，也没有 key 序列化、记忆化树或 GPU 创建。

内部差异：原 skeleton 的缓存引用、placeholder/ready/reprojection/loading 状态、插入点、进度游标、draw-data invalidation 和 native-vector provenance 未在这个纯数学类中伪造，须由后续真实来源/图层/发布所有者负责。新接口返回 association 数据，不再修改旧 surfaceTile.imagery 数组或返回原 boolean。source 与 layer 覆盖完全不相交时明确没有需求，返回空列表；此项为补充契约，不宣称原实现的 undefined 交叉输入已有测试覆盖。

## 独立来源与测试

先冻结正式 sourceStore 一致的 ImageryLayer、TileImagery、Imagery、EllipsoidTerrainProvider 和两种 tiling 源码，并冻结完整原 ImageryLayerSpec。`artifacts/migration/imageryMapping/prepareReference.mjs` 实际执行原 Layer/Collection/Provider、skeleton 和 texture transform，使用仅含实际 rectangle/level/imagery list 的地形 metadata fixture；不发请求、不加载新实现。核对的是关键输入，并非完整旧 import 闭包。

生成的 35 组原算法数值覆盖两种投影、多级瓦片、基础层和 overlay 小范围来源、图层裁剪、影像级别限制、非方形纹理、terrain 范围、极区与日期线边缘；新实现逐项比较全部输出，没有用新算法生成期望。它们是原算法的独立数值样本，不声称完整原 ImageryLayerSpec 的测试体已迁完。另有 3 项输入/结果所有权、完全空覆盖和 geographic ancestor transform。

先保存测试缺模块失败，再迁实现。首次原 oracle 运行误用了原 Collection.add 的返回值（它返回 void），在数值生成前失败；只修 oracle 的调用并核对已冻结文件后继续，保留首轮日志，没有修改原算法或期望。

## 结果与限制

- 独立映射 **38/38**；全套 **1208/1208**，零失败、零跳过。
- main/render/resource/tests 四环境 strict 通过。
- 命令：`node tools/runUnitTests.mjs artifacts/migration/imageryMapping/mappingTestConfig.json`、`npm test`、`npm run typecheck`。
- 普通三入口现有的 118 份源和输出没有改变；本类尚未被普通 Scene Worker 引用。沿用来源检查点的构建，不声称本类已经进入普通产物。
- 来源阶段的 37 组浏览器证据按现存源码/输出及所有 metadata 重新核验；本 CPU 切片未重新运行浏览器或 GPU，也未将 CPU 数值检查等同于画面验收。
- 原源码/fixture、测试和本切片 SHA、副本及已验证普通构建身份保存在 `artifacts/migration/imageryMapping/cpuFoundation.json` 与其 sourceStore。此前普通检查点仍为 urlTemplateImagery 的完整 619 文件快照。

下一步将这些关联交给普通影像 layer/source 所有者，接实际请求、预算内上传/重投影/mipmap、纹理数组批次和地球 UV 绘制，再验证多层层序/显隐/移除/回退、缓存、需求舍弃和加载收敛。大气、双 HDR、TAA、实际主屏分辨率 20 层综合性能继续迁移；129 层测试保持停止。
