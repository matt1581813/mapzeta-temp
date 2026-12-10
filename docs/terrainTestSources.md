# 首批地形测试URL：Terrain-RGB与Quantized-mesh

2026-11-10，北京时间。用户决定：**首批支持两种外部格式，MapZeta推荐Terrain-RGB，保留Cesium Quantized-mesh兼容路径。** 本页只记录测试数据发现/实测，不代表引擎已经完成真实地形加载。

## 1. 推荐起步：MapLibre Terrain-RGB真实小样本

无需Key，本轮TileJSON和两个PNG样本均HTTP200，Access-Control-Allow-Origin为*；另在实际本机localhost页面的独立浏览器Worker中跨域fetch成功。样本为512×512 RGB PNG，不能按256像素假定。

```text
TileJSON:
https://demotiles.maplibre.org/terrain-tiles/tiles.json

XYZ模板:
https://demotiles.maplibre.org/terrain-tiles/{z}/{x}/{y}.png

本次真实样本:
https://demotiles.maplibre.org/terrain-tiles/12/2177/1436.png
https://demotiles.maplibre.org/terrain-tiles/10/544/359.png
```

| 项目 | 实测或元数据 |
|---|---|
| 推荐测试视角 | 经度11.39085，纬度47.27574，奥地利因斯布鲁克附近 |
| 编码 | Mapbox Terrain-RGB；height=-10000+(R×65536+G×256+B)×0.1米 |
| 地址/投影 | XYZ、WebMercator；不是Quantized-mesh常见的Geographic TMS |
| 级别 | 元数据minzoom0/maxzoom12；本次验证10和12 |
| 12级样本 | 124,514B，512²；解码高度564–1385m，中点751m |
| 10级样本 | 318,636B，512²；解码高度555–3225m |
| 来源标识 | jaxa_terrainrgb_N047E011，归属AW3D30/JAXA |
| 高度基准 | 该TileJSON未明确给出，仍待确认；不能当作已经验证的WGS84椭球高 |

本次按真实高度数据读取通道，未进行显示gamma或色彩处理。TileJSON虽然写全球bounds，**这里只把已取到的阿尔卑斯区域作为固定验收夹具，不据此声称完整全球覆盖**。切勿直接沿用北京测试相机，然后把缺数据误判为地形加载错误。

来源：[实际TileJSON](https://demotiles.maplibre.org/terrain-tiles/tiles.json)、[Mapbox编码说明](https://docs.mapbox.com/data/tilesets/reference/mapbox-terrain-rgb-v1/)。当前MapLibre官方3D Terrain示例已改用Mapterhorn；不能把那个新URL按本节编码直接替换。

## 2. 国内Quantized-mesh：Mars3D

```text
入口:
https://data.mars3d.cn/terrain/layer.json

模板:
https://data.mars3d.cn/terrain/{z}/{x}/{y}.terrain

本次真实样本:
https://data.mars3d.cn/terrain/0/0/0.terrain
https://data.mars3d.cn/terrain/10/1643/706.terrain
```

元数据format=quantized-mesh-1.0、projection=EPSG:4326、scheme=tms、minzoom0/maxzoom15，声明octvertexnormals。入口和样本均HTTP200/CORS*；浏览器Worker实际跨域获取入口和10级样本成功。第二块按经度108.9/纬度34.2计算地址，实测4顶点、6个编码三角条目，高度约350.10–423.62m；该简单网格适合基本解码/退化三角形兼容，复杂山地测试使用下面的PLATEAU样本。

元数据来源名中的“12.5米”不是本轮对该地区分辨率的验收；元数据也未明确给出统一垂直基准。保留原服务attribution，服务可访问不等于取得所有部署/再分发授权。

来源：[Mars3D地形说明](https://mars3d.cn/docs/basis/terrain/)、[实际layer.json](https://data.mars3d.cn/terrain/layer.json)。文档页面在检索端曾超时，实际数据入口与瓦片在本机均成功，二者分开记录。

## 3. Quantized-mesh补充：日本PLATEAU

```text
入口:
https://tile.plateauview.mlit.go.jp/terrain/layer.json

模板:
https://tile.plateauview.mlit.go.jp/terrain/{z}/{x}/{y}.terrain

富士山真实样本:
https://tile.plateauview.mlit.go.jp/terrain/10/1813/713.terrain
```

元数据quantized-mesh-1.0、EPSG:4326、TMS、maxzoom18，extensions为metadata/octvertexnormals。入口与根/富士山瓦片均HTTP200/CORS*；实际浏览器Worker也成功取到入口和富士山瓦片。

富士山样本压缩6,212B，解压12,480B；406顶点、741三角形，头部高度约708.33–3817.68m。根样本也验证了HTTP gzip处理。官方明确此服务高度已经转换为椭球高；不要把其与未确认垂直基准的Terrain-RGB原始数值当作同一真值比较。

官方将服务标为试验性，适合测试，不作为本产品可用性保证。其/mapbox和/terrarium接口仍在开发中，**本轮没有将这些未发布URL列为可用Terrain-RGB数据**。

来源：[PLATEAU官方数据说明](https://docs.plateauview.mlit.go.jp/datasets/terrain/)、[实际layer.json](https://tile.plateauview.mlit.go.jp/terrain/layer.json)。

## 4. 全球Terrain-RGB备选：MapTiler，需要自己的Key

```text
https://api.maptiler.com/tiles/terrain-rgb-v2/tiles.json?key=YOUR_KEY
https://api.maptiler.com/tiles/terrain-rgb-v2/{z}/{x}/{y}.webp?key=YOUR_KEY
```

官方目前标明terrain-rgb-v2、WebP、0–14级、全球数据。**仅核对官方文档，没有使用任何已有Key或下载其瓦片，不能算本轮实测通过。** 不复制公共演示页里的其他人的Key；如需全球/中国Terrain-RGB实网测试，后续接用户自己的授权数据源或本地自建样本。

来源：[MapTiler数据说明](https://docs.maptiler.com/schema-raster/terrain-rgb/)、[API与认证](https://docs.maptiler.com/cloud/api/tiles/)。

## 5. 避免混用：Mapterhorn实际为Terrarium

`https://tiles.mapterhorn.com/tilejson.json`本次也HTTP200，明确encoding=terrarium，单瓦片512像素WebP。尽管页面称“terrain rgb tiles”，它采用Terrarium公式，与Mapbox Terrain-RGB不同，暂不作为这次首批Terrain-RGB解码器的输入。

来源：[Mapterhorn Data Access](https://mapterhorn.com/data-access/)。本次没有扩大为Terrarium实现，也没有下载整幅PMTiles或整库地形。

## 6. 实测证据、边界与后续

保留于`artifacts/migration/terrainSources/2026-11-10-url-probe/`：

- metadataResults.json、4份原始元数据及SHA。
- tileResults.json、6块真实瓦片及SHA；PNG通道解码高度，Quantized-mesh仅头部、顶点/索引长度与定向索引检查，不冒充完整几何/扩展解析器。
- browserCorsResults.json：实际localhost来源的独立浏览器Worker，对3个入口和3个瓦片的6次GET全部200/type=cors。没有用opaque/no-cors响应假装可读取。
- 原gzip响应、解压后的派生样本和身份记录分开保留。浏览器HTTP会按Content-Encoding解压；将压缩原始文件用于离线夹具时，需保留响应头或使用派生文件，不能当成未压缩的mesh直接解析。

每次元数据请求上限1MiB、瓦片与解压上限4MiB，网络并发不超过4；没有批量爬取、登录、API密钥、GPU场景性能测试或正式Worker修改。第一次metadata探测的网络和落盘均完成，但终端在打印版权字符时发生GBK编码错误；原结果保留，仅修改后续打印编码，没有为此重复请求。Pillow有getdata弃用提示，它不影响本轮数据，未据此修改产品依赖。

本轮证明“指定URL当前能匿名获取、格式/样本与浏览器CORS可用”，不证明引擎已完成地形渲染，也不证明全球覆盖、数据精度或长期服务稳定性。下一步先以冻结样本验收Terrain-RGB，再接Quantized-mesh，按各自投影、行号方向、最大级别、NoData和高度基准处理。
