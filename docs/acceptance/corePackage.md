# 本地 Cesium 计算包验收

2026-10-30。按用户“计算部分直接加入@cesium/core”的决定，将计算源归入`packages/cesiumCore`，版本`0.1.0-mapzeta.1`。这是以官方0.1.0为基础的私有本地派生包，通过npm workspace安装；没有发布npm。完整迁移仍进行中。

## 完成范围

- 官方原包188个文件保持原字节，官方数学构造器和FixedFrameTransforms身份保持不变。原ambient声明仅去掉包裹，新增源码按strict TS生成ESM和类型。
- 原Simon1994日月历表、IAU2000月面姿态、TEME回退集中到计算包；EOP解析/闰秒/插值、IAU2006 XYS原表/拉格朗日插值及ICRF↔ITRF原矩阵已迁入并通过原断言。
- 全28块原始XYS随包分发，也随MapZeta构建部署到`dist/assets/IAU2006_XYS/`。最后一块426样本已实际验证；运行时不依赖旧工程绝对路径。
- `AstronomyJsonLoader`为显式IO能力；主线程native Fetch与真实ResourceClient的JSON适配留在MapZeta。core没有导入MapZeta、DOM、Worker、GPU或网络执行器。
- 原重复`src/shared/astronomy`已安全回收，普通自然天体直接消费包导出。CPU仍为原双精度，原模型/地球high-low与Reverse-Z未改变；没有改帧调度、pass数量或GPU队列。

## 发现与修正

1. **EOP坏表的部分副作用。** 补充测试复现：后面的坏行被拒绝前，前面一行已向全局JulianDate闰秒表添加记录。改为整表准入成功后才发布闰秒；校验只在入库，不在稳定帧或查询重复执行。失败与修后日志为`unit-supplement-before.log`和`unit-supplement-after.log`。
2. **XYS预加载跨文件漏块。** 沿用表达式在第995个样本的10点窗口漏掉第1000个样本所在文件；await preload后真实查询仍undefined。只将预加载范围改为实际计算窗口，保留数值插值代码。失败证据为`preload-boundary-observation.json`、`preload-boundary-before.log`及`preloadBoundaryFailure/`；修正后原全部数值、真实双执行端跨块HTTP通过。
3. **可省去的缺数据结果分配。** 无可用数据时不提前创建可选Matrix3；实例scratch和已有result仍复用。core原声明的readonly索引仅对本实例独占矩阵做可写类型表达，未篡改上游类型或替换Matrix3。

原测试适配的两个缺陷也保留了失败：构造器注入正则越界，以及遗漏Cartesian3导入/epsilon匹配类型。修正仅影响测试适配，不改原数值、STK期望和容差；原输入及改前后SHA在`reference/testAdaptations.json`、`adapterFailure/`、`adapterImportFailure/`和`coreImportAdaptations/`。

## 实际验证

| 命令/检查 | 结果 |
| --- | --- |
| `npm test`对应正式runner | **1478/1478**，fail/cancel/skip为0；包含24项原EOP/XYS/ICRF、6项原STK/IAU和11项补充 |
| `npm run typecheck`对应正式runner | core独立strict编译及main/render/resource/tests四环境通过 |
| `npm run build`对应正式builder | 三个隔离入口；**428**个受审计输入、28个XYS资产输出，Scene19/Resource9 |
| `npm run test:earthOrientation` | 主线程和真实Resource Worker各94个STK日期，原1e-14门限；各最大差**4.440892098500626e-16**；两端矩阵完全相同 |
| 跨块预加载与所有权 | 两个真实执行端均立即可查询；最终ownedRequests/pending/remoteInFlight为0 |
| 有限浏览器回归 | **70/70**组；最终候选**63组实际执行、7组所有已记录源码/输出SHA一致复用** |
| 独立包消费 | 真实npm pack→新目录lock→npm ci，独立依赖解析、精确原XYS值和skipLibCheck=false的strict消费者通过 |

428是把本地计算包原来位于node_modules的实现纳入审计后的数量，不表示增加了188个应用功能或改善了性能。资源/图层/缓存、原坐标精度、日月/大气、原兼容/Cesium/内部UE HDR及其失败恢复门禁均包含在70组中。首轮同样70组通过；修复新发现的预加载边界后再进行最终身份绑定，所有不利样本均保留。

关键记录均位于`artifacts/migration/earthOrientation/`：

- `unit-final.log`、`typecheck-final.log`、`build-final.log`。
- `finalRegressions/results.json`及逐组日志；真实计算结果在`browser/2026-10-30T08-23-40-637Z/results.json`。
- `packageFinalAcceptance/results.json`、fresh lock/运行/类型日志；最终归档`package/final/cesium-core-0.1.0-mapzeta.1.tgz`，SHA256 `549cdc4c30d8c8d9f187ebd8848d8d7496ff13b06311d9f2b981ec87e8edec11`。
- [完整检查点](../../artifacts/migration/earthOrientation/checkpoint/provenance.json)、[源码SHA清单](../../artifacts/migration/earthOrientation/checkpoint/sourceSnapshot/manifest.json)、同目录workspaceDelta/rollback；回滚未执行。

## 安全回收

均使用`C:/AI/tools/safe-delete.ps1`，同C盘移动、校验通过，未永久删除或使用系统回收站。

| 原路径 | 批次及回收路径 |
| --- | --- |
| `C:/gitcode/web/mapzeta/node_modules/@cesium/core`，188文件 | `20261030-152542__core`；`C:/AI/recovery/trash/20261030-152542__core/gitcode/web/mapzeta/node_modules/@cesium/core` |
| `C:/gitcode/web/mapzeta/src/shared/astronomy`，10文件 | `20261030-153105__astronomy`；`C:/AI/recovery/trash/20261030-153105__astronomy/gitcode/web/mapzeta/src/shared/astronomy` |

日志为`recycled-official-core.log`和`recycled-shared-astronomy.log`。原node_modules路径现由npm建立本地workspace链接；可维护计算源码位于packages内。

## 未完成范围

普通Scene的精密参考系配置、真实EOP覆盖状态、预加载/失败与固定时刻数据到达后的日月/光照采用仍需下一项集成。现有自然天体默认近似回退没有改称精密。零EOP、EOP表外原回退和XYS覆盖范围的限制见[计算包说明](../corePackage.md)。

没有实现卫星传播、TLE/OMM或SGP4；没有进行本轮整屏性能、FPS/GC/CPU/GPU/显存长测。独立MRT、motion/reactive、TAA和主屏20层性能继续，129层测试保持停止。旧工程只读，没有替换旧正式Worker，没有初始化Git、提交、推送或创建代理。
