# 经纬度与Web Mercator坐标入口验收

2026-10-29。状态：两种定位输入及两种影像投影均支持；完整首版迁移仍进行中。

## 公共能力

`GeographicProjection`、`WebMercatorProjection`现由MapZeta主入口直接导出固定`@cesium/core 0.1.0`原类。已有Cartesian3/Cartographic/Ellipsoid/Transforms继续直接使用原计算器，没有新增投影算法或包装层。

- 经纬度：`Cartesian3.fromDegrees(longitude, latitude, ellipsoidHeight)`；便捷输入是度，内部Cartographic为弧度。
- Web Mercator：EPSG:3857的X/Y为米，Z保留椭球高；先`unproject`到Cartographic，再经同一椭球转ECEF和ENU矩阵。可在主线程一次计算，Worker仍消费同一种地理矩阵。
- `GeographicProjection.project`本身是Cesium等距圆柱投影的米制结果，不是以度输出。两种位置输入与影像瓦片`tilingScheme`是不同配置边界，不能拿投影米值直接当ECEF。
- 两种影像来源及同场景混合已沿现有普通图层/LOD/缓存/缺图链回归。Mercator极区裁切保留原语义，不据中心不透明像素证明全瓦片覆盖。

用法见 [公开接口](../publicApi.md)。本次仅增数学导出；没有变更协议、帧调度、GPU生命周期或逐帧校验。

## 数值与真实画面

5项新单元覆盖固定EPSG:3857点、正反投影/高度、同一ECEF/ENU矩阵、result容器复用、日期线/最大纬度与GeographicProjection单位；期望是固定数值，未在测试中复制业务算法。

普通Viewer加载实际Box glTF并使用相同相机：先用经纬度`(114°,30°,15m)`摆放，再用固定Mercator`(12690421.950433187,3503549.8435043753,15)m`反投影摆放。

| 指标 | 实际结果 |
| --- | --- |
| 最大矩阵分量误差 | `1.3969838619232178e-9`，通过`<1e-6`断言 |
| 高度 | 两种输入均15m椭球高 |
| 画面 | 两种均31684个红色像素、中心X=255.5；两份完整canvas PNG字节也完全相同 |
| 继续原模型门禁 | 显隐/比例/移位/出视野、稳定复用、resize、透视/正交、双模型深度、取消、拒绝资产、暂停恢复均通过 |
| 退出 | buffers/textures/models/draws均0，非预期错误0 |

这是512×384真实功能画布，当前该模型门禁显式关闭Globe以隔离模型本体；未把它说成模型/大气/HDR/TAA全组合或全分辨率性能验收。

## 全套验证与证据

- Node：**1327/1327**，fail/cancelled/skipped为0；四环境strict通过。
- 构建：三个真实入口，143产品输入；Scene v14/Resource v9不变。
- 浏览器：**50组有效证据**，本候选执行39组，11组按全部现存源码与输出身份复用。
- 模型结果：`artifacts/migration/minimalModel/browser/2026-10-29T08-01-35-951Z/results.json`，同时保存普通产物、实际运行器/页面/Box/lock身份。
- 两种完整截图SHA：均`ead58ac5ea877d46ce2d2cee381163e7a902923d7443d6b85e04b186e1283578`；自动核验记录在本阶段检查点`coordinateScreenshots.json`。
- 全门禁、输入身份、日志分别为本阶段`regressionResults.json`、`identityPreflight.json`和`final-*.log`；单元/strict/build日志同目录。
- 可恢复源码、变更、构建、来源/测试/失败身份及未执行回滚在`artifacts/migration/coordinateInputs/checkpoint/`，当前入口`currentState.json`。

```powershell
npm test
npm run typecheck
npm run build
node artifacts/migration/imageryPersistentCache/runRegressions.mjs artifacts/migration/coordinateInputs/regressionConfig.json
node artifacts/migration/coordinateInputs/captureCheckpoint.mjs artifacts/migration/coordinateInputs/captureConfig.json
```

## 保留失败及等待条件适配

缺公共导出时的最初测试构建失败保留。首轮回归在影像遮挡门禁的初始`maximumRenderedLevel>0`断言失败：当次快照两个tilesLoaded为true，但实际仍绘制根级，资源与影像pending均0，无错误。该次结果、原日志、回归进度均保留。

源码确认请求/异步GPU发布完成与下一轮LOD选择是不同边界。原等待器只检查加载队列状态，不能保证该次快照已达到后面的细化层级断言。测试现把原有`maximumRenderedLevel>=1`也纳入同一有限等待，原`>0`核心断言、HTTP暂停/恢复和生命周期断言均保留，没有改产品选择/预算/限帧器。新运行两种投影均在5级完成，保留首次队列完成与最终返回的帧/级别；本次重跑没有再次捕获根级间隙，不能声称重现或修复了产品级卡顿，也未归因GC/GPU繁忙。

## 后续

继续实际Scene附件/Pass执行、大气/天体、双HDR、TAA和主屏分辨率20层完整性能与交付。14完整模块尚未整体验收；129层保持停止。没有初始化Git、提交、替换旧正式Worker或执行回滚。
