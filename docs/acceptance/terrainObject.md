# 独立地形对象和瓦片方案实体

日期：2026-11-10。

## 接口

```ts
const terrain = new TerrainRgbProvider({
  url: 'https://demotiles.maplibre.org/terrain-tiles/{z}/{x}/{y}.png',
  tileSize: 512,
  maximumLevel: 12,
  heightReference: 'source',
  gridSize: 65,
  bounds: [11, 47, 12, 48],
  heightRange: [-10000, 9000],
});
const viewer = await Viewer.create('map', {
  terrain,
  globe: { enableLighting: true, maximumScreenSpaceError: 4 },
});

const tilingScheme = new WebMercatorTilingScheme({
  numberOfLevelZeroTilesX: 1,
  numberOfLevelZeroTilesY: 1,
});
const layer = await viewer.scene.imageryLayers.add({
  source: { type: 'url-template', url: '/imagery/{z}/{x}/{y}.png', tilingScheme },
  alpha: 1,
});
```

`GeographicTilingScheme`默认2×1根瓦片，范围是弧度`Rectangle`；`WebMercatorTilingScheme`默认1×1，原生范围使用米制`Cartesian2`西南/东北成对参数。两个类都接收原计算包`Ellipsoid`。`Cartesian2`和`Rectangle`现在也从包根导出。

## 所有权

- 地形对象是独立、不可变的来源配置，构造时不创建Worker或执行网络/网格/GPU工作。无异步工作，不添加形式化的Promise。
- Viewer通过顶层`terrain`加载它。省略保持椭球；`globe:false`与显式terrain冲突时在主入口报错。旧公共内联`globe.terrain`不再接受。
- 同一来源对象可复用于多个Viewer。只传纯数据配置，各Viewer运行资源独立。销毁Viewer不会销毁可复用的来源描述对象。
- 两种tilingScheme实体完整传递根瓦片数、椭球和范围；墨卡托保留原米制角点，避免投影往返误差。Scene Worker只在来源创建时重建本地数学实例；不跨线程传方法，不增加逐帧检查或RPC。
- 原影像字符串配置保留兼容。实例方案拥有椭球；同时提供source.ellipsoid时明确报错。
- Scene协议27，Resource协议12。保持Scene Worker独占场景、相机、LOD、GPU、Shader、HDR/TAA和出帧；Resource Worker执行下载、解码和网格计算。

## 验证与边界

阶段CPU324/324通过，4个严格TypeScript工程通过，隔离构建3入口/485源码。完整参数往返、日期变更线、自定义根尺寸、来源不可变、默认椭球、错误输入和真实主线程图层转换均有针对性测试。

本地原生验收通过：`artifacts/migration/terrainRgb/browser/2026-11-10T07-52-10.284Z/results.json`。实际2560×1440；独立TerrainRgbProvider进入真实Scene/Resource Worker，影像采用WebMercatorTilingScheme实体。Cesium/UE HDR、TAA、移动、隐藏恢复和普通编译入口通过；零错误，移除后GPU buffers/textures均0，4个实际Worker均关闭。本轮未追加公网收敛、20/100层性能或GC测试，不宣称全项目验收。正式dist不替换。

独立UrlTemplateImageryProvider公共对象、运行期替换地形来源、地形线框开关仍未实现；后续接口不能把它们写成已完成能力。Terrain-RGB来源当前仍固定采用WebMercator源像素语义，不能用经纬度tilingScheme假装支持另一种DEM采样。

## 保留与回滚

原始文件及SHA位于`artifacts/migration/terrainObject/baseline/manifest.json`。回滚前先比对后续用户修改；仅恢复本轮明确修改路径。新增文件按用户同盘安全回收规则处理。没有Git初始化、提交、正式Worker替换或文件删除。
