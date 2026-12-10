# 普通 Scene 地球参考系验收

2026-10-30。从上一计算包2410文件SHA检查点继续。当前**1492/1492 Node、core独立strict和四环境、普通三入口432输入、Scene20/Resource9、71浏览器组通过**。其中70组集中重新执行，新Scene门禁在同候选先行实际执行后再核对全部源码/输出SHA；没有复用旧版本的不同字节。

## 实现

- `ViewerOptions.earthOrientation`及`scene.configureEarthOrientation`接入真实主线程、Scene协议和Worker运行时。初始化不等待数据，正常静止也持续提交新帧。
- Scene只拥有一个`SceneEarthOrientation`，原ResourceClient负责实际EOP/XYS下载/取消/预算。当前/准备中最多两份数据所有者；失败保留旧可用提供者，替换/销毁取消自身请求，迟到结果不能采用。
- 原日月历表和自然光照通过Scene稳定回调消费同一个转换；冻结Scene时间下真实数据到达也会更新日月/光照和实际太阳像素。CPU矩阵和日期仍双精度。
- `shared/astronomy/EarthOrientationConfiguration.ts`只有跨端配置/状态及入口准入，没有历表、插值或旋转算法。所有数学继续在`packages/cesiumCore`，本地版本**0.1.0-mapzeta.2**；官方0.1.0原Source及构造器身份保留。
- 未增加GPU pass、帧驱动、GPU-idle等待、逐帧RPC或配置序列化。冻结时间稳定帧复用结果；消息只在配置、可用性、覆盖或错误真正改变时发出。

## 配置与状态

```ts
const viewer = await Viewer.create("map", {
  earthOrientation: {
    mode: "icrf",
    eopUrl: "/observations/EOP.json", // 应用真实提供的原格式观测数据
    addNewLeapSeconds: false,
  },
});
viewer.addEventListener("earthOrientationState", event => {
  console.log(event.detail.status, event.detail.quality);
});
viewer.addEventListener("earthOrientationerror", event => console.error(event.message));
await viewer.scene.configureEarthOrientation({}); // 完整替换为原近似模式
```

| 字段 | 语义和默认值 |
| --- | --- |
| mode | 默认approximate，保持已验收TEME/pseudo-fixed自然天体显示；icrf请求原IAU2006/ICRF变换 |
| eopUrl | 可省略；省略明确采用Cesium零EOP模型，不能标成真实观测精度 |
| xysFileUrlTemplate | main默认指向实际部署的`dist/assets/IAU2006_XYS/IAU2006_XYS_{0}.json`；可显式指定自托管地址 |
| addNewLeapSeconds | 默认true，与原Cesium一致，只更新当前Scene realm的闰秒表；false禁用该副作用 |

状态包含requested、revision、activeRevision、status、quality、referenceFrame、eopCoverage及error。**ready表示数据/CPU变换已可用，不代表已显示到显示器或轨道传播已完成。** `quality`区分approximate、zero-eop、observed-eop、eop-out-of-range和xys-out-of-range。EOP表外保留原首行/零修正数学，但不标为观测覆盖；XYS表外是unavailable且不反复请求。显式暂停时，数据完成不强行产生渲染帧；恢复后实际采用。显式Clock变更会更新该日期对应的CPU覆盖状态。

首次请求数据准备中可使用原近似显示；已有ICRF数据时，新替换失败保留其activeRevision。`configureEarthOrientation`返回接收后的状态；同配置失败后再次配置是显式重试，稳定帧不自动重试。

## 发现并修正的问题

1. **原EOP缓存最后观测边界。** 第一次查询精确末行正确，重复查询错误返回零修正。已用真实两行表复现，再修正缓存路径：仅严格晚于末行才归零；原24项EOP/XYS/ICRF及6项历表数值继续保持原容差。
2. **移植适配的URL模板编码。** native URL.href将`{0}`变成`%7B0%7D`，原适配会请求不存在的文件。现在只在XYS构造入口恢复等价占位符；帧查询和请求不重复归一化。main默认也先定位资产目录再附加字面token。
3. **准备中反复创建Promise。** 早期本轮实现等待EOP时，已加载XYS在16次时间更新里被重复preload7次。先保留失败测试，再仅允许EOP就绪后的真实缺窗启动后续预加载；现在该场景只有1次。
4. **暂停后Clock变更的旧覆盖状态。** 新日期已生效但参考系仍显示旧日期覆盖。显式Clock入口现在同步更新该CPU提供者；不添加帧参数检查。

失败记录分别为`coverage-before.log`、`url-template-before.log`、`owner-pending-preload-before.log`和`paused-clock-before.log`。新的外部Schema检查只在入口；异步记录身份检查处理真实替换/销毁竞态，稳定帧不重复校验已准入值。

## 验证结果

| 检查 | 实际结果 |
| --- | --- |
| Node | 1492通过，fail/cancel/skip均0；保留原全部数学/渲染规格 |
| 类型与构建 | core独立strict及main/render/resource/tests通过；三入口成套构建、Scene20/Resource9 |
| 独立计算包 | 新版本真实pack→新目录lock→npm ci，独立运行和skipLibCheck=false的strict消费者通过 |
| 原94日期双执行端 | 原主线程/Resource数学门禁再次通过，1e-14界限未变 |
| 普通Scene实际GPU | NVIDIA/Lovelace；冻结时间下实际矩阵最大误差**3.642919299551295e-16** |
| 实际太阳像素 | 初始亮像素1044，采用精密数据后1041且PNG变化；切回近似后的完整PNG SHA和初始相同 |
| 稳定24新提交 | textures=4、groups=5、writes=3前后不变；没有新增参考系状态消息 |
| 暂停/恢复 | 暂停期间提交序号99→99；恢复后实际ready/observed-eop |
| 失败/取消/销毁 | 真实HTTP404仅1次且保持active提供者；取消后ownedRequests0；最终textures/buffers/registry及请求均0 |
| 整组回归 | 71组通过：70组集中重跑，新门禁同候选先行实测后SHA复核 |

所有记录在`artifacts/migration/sceneEarthOrientation/`：`unit-final.log`、`typecheck-final.log`、`build-final.log`、`regressions/results.json`。实际太阳/暂停结果为`browser/2026-10-30T09-39-49-616Z/results.json`，同目录保留before/after/restored PNG。最终包`package/cesium-core-0.1.0-mapzeta.2.tgz`，SHA256 `3cf21c8b31288b25932e855f710b5695558100638b5cf5b94ee39b8c6467e3b7`。

[完整检查点](../../artifacts/migration/sceneEarthOrientation/checkpoint/provenance.json)保存源码、原参考、包安装、实际GPU结果、工作区差异与未执行回滚。上一完整基线仍在`earthOrientation/checkpoint/`。本轮未删除文件，未替换旧正式Worker，未初始化Git、提交或推送，未创建代理。

## 继续范围

该功能完成Scene参考系集成，不实现SGP4、TLE/OMM或其他轨道传播器。默认仍为近似显示；ICRF的真实观测精度取决于实际EOP覆盖和来源质量。

完整迁移仍需独立前向/MRT及原八状态、motion/reactive、TAA与主屏分辨率20层初始化/完全就绪静止/移动加载性能。未来TAA需消费实际光照/天体修订和成功提交历史；不能把本帧已覆盖矩阵当previous。没有以320×240功能页或24帧观察宣称整机FPS/CPU/GPU/GC性能通过。129层继续停止。
