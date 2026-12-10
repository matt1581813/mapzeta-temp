# Cesium 独立计算包

2026-10-30。按用户决定，计算直接归入本地维护的`@cesium/core`。上游基础为官方`0.1.0`；本地派生版本为`0.1.0-mapzeta.3`，private，不是官方发布。根项目通过npm workspace引用，可构建、打包和独立安装。

## 目录和责任

| 位置 | 作用 |
| --- | --- |
| `packages/cesiumCore/upstream/Source/` | 官方0.1.0原始数学实现；保持原文件字节 |
| `packages/cesiumCore/upstream/index.js` | 官方原始导出及构造器身份 |
| `packages/cesiumCore/upstream/declarations.d.ts` | 官方原始声明；构建只去掉ambient包裹，生成external-module声明 |
| `packages/cesiumCore/src/astronomy/` | strict TS的日月历表、IAU月面姿态、TEME和EOP/XYS/ICRF计算 |
| `packages/cesiumCore/src/index.ts` | 原数学和新增天文能力的公共导出 |
| `packages/cesiumCore/lib/` | 从源码生成的ESM和类型声明；不手改 |
| `packages/cesiumCore/Assets/IAU2006_XYS/` | 原始28块XYS表；最后一块426样本 |
| `packages/cesiumCore/provenance.json` | 官方包、正式源表和迁移来源/SHA |
| `src/main/astronomy/FetchAstronomyJsonLoader.ts` | 主线程native Fetch执行端；核心表结构校验仍归数据计算所有者 |
| `src/render/resources/ResourceAstronomyJsonLoader.ts` | Scene侧借用现有ResourceClient；真实下载/取消/预算/发布走原Resource Worker |

`AstronomyJsonLoader.loadJson(url,signal?)`只是一项显式IO能力。计算包不导入MapZeta、DOM、网络实现、Worker或GPU。CPU日期、轨道/ECEF向量与矩阵仍为原Cesium双精度；high/low是GPU呈现编码，保留在renderer。模型矩阵可以继续在主线程一次计算，重复任务也可在Worker直接使用同一个数学包。

`FixedFrameTransforms`保持官方对象，MapZeta的`Transforms`仍是其同一身份别名。精密地球变换采用独立`IcrfFixedTransforms`实例，不将原ENU/HPR对象悄悄替换成另一套全局单例。

## 天文计算导出

- `Simon1994PlanetaryPositions`：原太阳/月球惯性位置。
- `Iau2000Orientation`、`IauOrientationAxes`：原月面朝向。
- `computeTemeToPseudoFixedMatrix`：原TEME回退，UT1近似UTC；不能冒充精密ICRF。
- `EarthOrientationParameters`、`EarthOrientationParametersSample`：原EOP列、闰秒和插值。
- `Iau2006XysData`、`Iau2006XysSample`：原XYS分块数据和拉格朗日插值。
- `IcrfFixedTransforms`：原TAI→TT、UT1、ERA、CIP及极移构成的ICRF↔ITRF矩阵。

### XYS配置

| 参数 | 默认值 | 含义 |
| --- | --- | --- |
| xysFileUrlTemplate | `Assets/IAU2006_XYS/IAU2006_XYS_{0}.json` | 原URL约定，`{0}`替换为块编号；部署时建议显式给出绝对URL |
| interpolationOrder | 9 | 拉格朗日次数，使用10个相邻样本 |
| sampleZeroJulianEphemerisDate | 2442396.5 | 第零样本TT儒略日期 |
| stepSizeDays | 1 | 样本间隔，单位日 |
| samplesPerXysFile | 1000 | 每块样本数；最后一块按剩余范围校验 |
| totalSamples | 27426 | 有限样本总数，非无限时间外推 |

稳定查询复用实例工作区和调用方result；没有逐帧Schema、JSON.stringify、下载定时器或自动失败重试。实际缺块可启动一次共享请求；未就绪时返回undefined。失败由`error`和awaited preload暴露，`retryFailed()`是显式重试入口，`destroy()`取消本所有者IO并禁止迟到数据发布。

原迁入预加载边界曾使用位运算OR，在第995个样本的10点窗口中漏掉下一文件的第1000个样本，导致await preload之后查询仍返回undefined。已有失败记录；本地修正只让预加载范围与真实插值窗口一致，不修改数值插值公式或容差。真实跨块HTTP和独立安装同时验证。

`EarthOrientationParameters.fromUrl(url,loader,options?)`异步加载原列格式。`addNewLeapSeconds`默认true，和原Cesium一致，只修改当前执行环境的JulianDate表；false禁用此副作用。新增入库验证先完成整表，再发布闰秒变化，坏表不会部分污染时间权威。数据在入库时私有捕获，之后不重复检查原输入。

## 主线程使用

```ts
import {
  EarthOrientationParameters, Iau2006XysData,
  IcrfFixedTransforms, JulianDate, Matrix3,
} from "@cesium/core";
import { FetchAstronomyJsonLoader } from "mapzeta";

const loader = new FetchAstronomyJsonLoader();
const xys = new Iau2006XysData({
  xysFileUrlTemplate: new URL(
    "/dist/assets/IAU2006_XYS/IAU2006_XYS_{0}.json", location.href,
  ).href,
}, loader);
const eop = await EarthOrientationParameters.fromUrl(
  "/my-observations/EOP.json", loader, { addNewLeapSeconds: false },
);
const transforms = new IcrfFixedTransforms({
  iau2006XysData: xys, earthOrientationParameters: eop,
});
const time = JulianDate.fromIso8601("2026-10-30T00:00:00Z");
await transforms.preloadIcrfFixed({ start: time, stop: time });
const matrix = transforms.computeIcrfToFixedMatrix(time, new Matrix3());
// 任务结束且无消费者需要数据时：xys.destroy()。
```

示例EOP必须由应用真实提供并覆盖示例时间；`/my-observations/EOP.json`不是项目内置当前观测数据。构建把全部28块XYS复制到`dist/assets/IAU2006_XYS/`并记录输出SHA。独立包消费者也可部署包内Assets，再显式配置URL。

## 精度和已完成边界

原Cesium默认EOP为零；表之前采用第一行，表之后采用零修正。我们保留原数学语义，不能仅因为返回了矩阵或`hasData===true`就认定日期已被真实EOP覆盖。精密任务必须核对观测覆盖范围、时间标准和输入参考系。

原24项EOP/XYS/ICRF规格、已有6项STK/IAU天文规格保持原断言；新增检查覆盖私有输入、入库副作用、共享IO、多块窗口、错误/显式重试、取消/迟到结果、真实末块和结果复用。浏览器主线程及真实Resource Worker以原94个STK日期做1e-14对照。完整结果与当前剩余范围见[计算包验收](acceptance/corePackage.md)。

普通Scene现在可通过earthOrientation模式和实际Resource Worker采用精密数据，并区分观测/零EOP/表外/未就绪。默认自然天体近似语义保持；配置和冻结时刻更新、失败/暂停/取消见[Scene集成验收](acceptance/sceneEarthOrientation.md)。这不实现SGP4、TLE/OMM、轨道传播器或卫星业务。

## 构建

根目录`npm run build:core`重建包；`npm run build`先构建计算包，再构建main/Scene/Resource三入口和类型/资产。`npm test`和`npm run typecheck`同样先编译真实计算源。core修正其上游漏声明的earcut、urijs、mersenne-twister依赖，均保持原固定版本。

包源码修改、生成产物和锁文件需要一起审查。后续升级应对照原始输入SHA与真实数值测试；不在node_modules临时改源码，不以当前本地版本名推断官方能力，不自动上传npm。

## 投影抖动计算

`ProjectionJitter`属于计算包，提供原8相位Halton(2,3)、Float64像素/UV偏移、clip XY左乘及其逆矩阵右乘。构造参数width/height为物理像素；`prepare(baseProjection,baseInverse)`写入自有工作区且不推进相位；`advance()`和`reset()`仅操作序列。base矩阵不能与内部输出别名；两项`applyTo...`方法支持显式原地计算。

Scene侧`TemporalJitter`只装配同步FrameView和提交策略，不复制数学算法。默认Off和公开Camera保持不变；实际普通几何的private raster/motion/reactive输入已通过[独立验收](acceptance/temporalSurface.md)，公开TAA和颜色resolve仍待接入。原4项+7补充、真实main/Worker、fresh npm ci/strict消费及原188文件SHA见[投影抖动验收](acceptance/temporalJitter.md)。
