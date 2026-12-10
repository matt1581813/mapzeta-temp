# 地理固定参考系计算切片验收

日期：2026-10-28，北京时间。模块 3 的纯计算切片通过；相机、输入和模型绘制尚未迁入。

## 实现

核实固定依赖后发现 `@cesium/core 0.1.0` 已导出 `FixedFrameTransforms`，包括 ENU、NED、NUE、NWU 和 heading/pitch/roll 组合。MapZeta 直接导出原对象，并提供同一对象的 `Transforms` 名称；没有另建数学实现或逐向量转发层。

`Transforms` 此处指固定参考系功能，不声明包含 Cesium 原完整 Transforms 的天文/惯性参考系能力。先前文档规划的自建 shared/geo/Transforms.ts 已纠正；今后只补确有缺失且通过测试的组合。

```ts
const position = Cartesian3.fromDegrees(116.3913, 39.9075, 123.456);
const modelMatrix = Transforms.eastNorthUpToFixedFrame(position);
// 米制椭球高度；计算可在主线程一次完成，之后再经真实模型接口传给 Worker。
```

## 测试与验收

先迁原测试/页面和运行器，保留缺少公开导出导致的失败，再接入原计算包。

- 原 20 项四种局部坐标系断言：赤道、可复用 result、南北极、地心；轴与平移精确相等。Jasmine 对正负零相等的语义以原 Cartesian4.equals 保留。
- 原 2 项 HPR/Quaternion 独立旋转参照及结果复用断言。
- 新增 2 项：导出与 core 同一身份、真实 WGS84 经纬度/123.456 米椭球高矩阵的双精度平移。
- 单元累计 132/132；四种 TS 环境与三个构建入口通过。
- [浏览器真实主入口](../../artifacts/migration/geographic/browser/2026-10-27T16-39-31-294Z/results.json) 通过 ENU/result、零 HPR、一致 ECEF 平移和 Float64 结构化复制往返。
- [原框架浏览器回归](../../artifacts/framework/browser/2026-10-27T16-39-33-284Z/results.json) 7 组通过。

来源 SHA、原测试范围、命令和身份见 [provenance.json](../../artifacts/migration/geographic/provenance.json)。此页仅验证数学 API 与传输数据布局，尚未验证真实模型接收矩阵、贴地、视锥/遮挡、Camera、Reverse-Z、GPU 高低位或实际渲染性能。完整模块 3 尚未验收。
