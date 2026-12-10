# 双 HDR 数据配置与稳定设置验收

日期：2026-10-30，北京时间。前置完整检查点：`postProcess/checkpoint/sourceSnapshot/manifest.json`（1364份SHA）。本项验收模块12的配置功能，不表示普通场景HDR显示链已接通。

## 实际实现

`src/shared/postProcess/HdrTypes.ts` 定义完整数据协议，并逐参数注明单位、默认值、原范围及实际意义：

- Cesium：原五种tonemapper、线性exposure、gamma和modified Reinhard白点。
- 内部UE手动SDR：物理曝光、白平衡、Film、global/shadows/midtones/highlights调色、色域、输出gamma/scale/overlay/polynomial及固定32³ LUT。
- 两组配置独立保留，改变参数不会隐式启用HDR或切换pipeline；参数存在不代表GPU消费者已安装。

`HdrConfiguration.ts` 沿原默认值/范围，实现不可变完整快照、`update`部分patch、`replace`完整替换及`adopt`已验证值采用。原`normalize(value)`对默认值替换，带previous时是patch；等值不增加revision、不更换根身份，完整wire替换仍共享未变分组。`Tonemapper.ts` 保留五个原字符串身份。

新外部数据只在配置入口捕获/校验；对象访问器不执行、显式undefined拒绝，向量必须为密集有限f32数值，正值/倒数范围保持原契约。`adopt`及内部设置使用已规范快照，不重复验证。比较/分组共享仅在配置变化边界，读快照无分配/序列化；没有帧循环或RPC。

`src/render/features/postProcess/hdr/CesiumHdrSettings.ts` 在实际控制变化时，由权威配置生成稳定operator/exposure/gamma/white；与旧Scene的getter副本解耦。Cesium operator索引为Reinhard0、modified1、Filmic2、ACES3、PBR Neutral4；disabled/UE保留独立compatibility/unreal输入profile，不给UE套用Cesium tone算子。未实现的自动曝光控制仍明确拒绝，并保留之前的完整设置。

这些helper尚未接入普通主线程API/Scene HDR消费者；当前普通环境仍走此前原兼容融合显示。不能把enable=true的数据快照当作已经渲染或已应用状态。没有增加接受请求却不产生效果的公开伪接口，Scene17/Resource9和普通三入口199输入未变。

## 验证

冻结5份原源/测试到 `artifacts/migration/hdrConfiguration/reference/manifest.json`；先迁原对应断言并保存缺实现失败，再实现。原直接迁移6项（配置默认/拒绝/稳定设置和settings前3项），另5项补充，共11项新Node规格。原未接入的Scene别名、bridge批次、完整native显示shader测试明确留待真实对应功能。

| 项目 | 实际结果 |
| --- | --- |
| 原默认值/等值 | enabled=false、cesium/PBR_NEUTRAL、UE快门60/补偿1；等值revision0、同快照，通过 |
| 完整替换与patch | 全量恢复省略默认，patch保留原组，两链设置独立；caller数组后改不影响快照 |
| 原输入范围 | 原非法tone/exposure/gamma/white、自动曝光/非sRGB/非32LUT、白平衡/Film非法值原子拒绝 |
| 所有UE配置组 | RGB/master、曝光、白平衡、Film、亮度组、色域和输出字段全部保留；实际上下界组合拒绝 |
| 稳定设置 | 每种tone连读/更新240次身份不变，完整旧值不随新gamma/exposure/white修改 |
| 输入边界补充 | getter执行0次，稀疏向量/索引getter、f32溢出/正数下溢和不可表示倒gamma拒绝 |
| 独立原实现 | 哈希核验后的原纯数据模块，仅重定向Tonemapper导入，25组完整值/patch/无操作revision/wire采用/替换逐项完全相同 |
| 颜色profile | disabled是compatibility、UE是unreal且无Cesium operator，切回不丢UE参数 |

全量 **1442/1442 Node**，四环境strict，普通三入口 **199** 输入、Scene17/Resource9。既有 **60组**浏览器证据核验通过：**14组**受身份变化影响本轮执行，**46组**完整相关源码/产物SHA一致后复用。新配置代码未进入普通运行图，此CPU切片不添加假GPU配置测试；实际shader/HDR消费者会单独做真实GPU验收。

命令：

```text
node tools/runUnitTests.mjs tools/projectConfig.json
node tools/typecheck.mjs tools/projectConfig.json
node tools/build.mjs tools/projectConfig.json
node artifacts/migration/imageryPersistentCache/runRegressions.mjs artifacts/migration/hdrConfiguration/regressionConfig.json
node artifacts/migration/hdrConfiguration/captureCheckpoint.mjs artifacts/migration/hdrConfiguration/captureConfig.json
```

源/产物身份、全部相关证据和回滚步骤见 `artifacts/migration/hdrConfiguration/checkpoint/`。下一功能是实际Cesium独立HDR/display与原数值/像素恢复门禁，再接内部UE Film/LUT、公开配置和切换；随后完整MRT/motion、TAA与主屏20层性能。EOP/XYS精密数据仍未加载；本切片未测FPS、p95/p99、GPU/CPU、显存/GC或长期卡顿，129层测试保持停止。
