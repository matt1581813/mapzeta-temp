# glTF 与真实地球遮挡、双 HDR/TAA 验收

2026-11-01。本项补齐模块 8 的原椭球遮挡验收缺口，产品实现没有修改。完整迁移、剩余 Backend 契约和综合性能仍未完成。

## 原断言与实际实现

原测试先冻结在 `artifacts/migration/modelGlobe/reference/manifest.json`。其中运行器取已经保留的原 `runMinimalGltf.mjs`，不是执行旧引擎。保留以下断言：

- 原位置 116.3913°、39.9075°、椭球高 50 m、scale=10，真实 Box 红像素大于 1000。
- 改为椭球高 −50 m 后红像素为 0。
- resize 后实际画布 760×600，模型红像素仍大于 1000。
- 开启 Cesium HDR 后模型红像素仍大于 1000。
- 红像素判定逐字保留原 `R>120 && G<50 && B<50`。

矩阵继续由主线程使用计算包的双精度 `Cartesian3.fromDegrees`、`Transforms.eastNorthUpToFixedFrame` 计算，仅在位置或观察目标变化时调用。显式异步 `model.configure` 代替旧 facade 原地修改矩阵；GPU 使用既有高低位和 Reverse-Z，未另建深度、提交或限帧逻辑。

新测试使用真实椭球地形的生产基础颜色，不加载网络底图。它验证地球/模型的共同深度；20 层影像、过滤和颜色组合继续由独立原门禁验证，不把本项当成网络或多图层验收。

## 加强的遮挡控制

仅看旧视角的下沉红像素为 0，不能排除模型已移出视野。因此保留旧断言后，新增同一固定眼点、镜头对准下沉模型的控制：

| 状态 | 实际红像素 |
| --- | ---: |
| 原位置可见 | 32442 |
| 原视角下沉 | 0 |
| 对准下沉模型、地球显示 | 0 |
| 同一相机、隐藏地球 | 5375 |

隐藏地球后模型仍真实可见，说明控制组并未依靠模型隐藏、相机视锥外或改颜色让断言通过。原生硬件为 NVIDIA/Lovelace，非 fallback adapter。

## 双 HDR 与 TAA

760×600 下分别执行可见→下沉并对准→恢复：

| 组合 | 可见 | 下沉 | 恢复 |
| --- | ---: | ---: | ---: |
| Cesium/Off | 17882 | 0 | 17882 |
| Cesium/TAA | 17669 | 0 | 17648 |
| UE/Off | 17882 | 0 | 17882 |
| UE/TAA | 18048 | 0 | 18042 |

UE 夹具显式使用 `physicalCamera:false, compensation:0`，便于沿用原单位范围模型的红像素断言，没有改变产品曝光默认值。退出 TAA/HDR 后，整张 PNG SHA 与进入前完全相同。模型和地球移除后 buffers/textures/registry 均为 0，接受提交序号继续前进至 394；两个 Worker 正常关闭，非预期错误 0。

## 命令、来源与边界

```powershell
npm run test:modelGlobe
npm test
npm run typecheck
npm run build
```

本项真实结果：`artifacts/migration/modelGlobe/browser/2026-10-31T21-47-24-693Z/results.json`。同目录保存实际 PNG、普通三入口和测试 Worker 的全部来源/产物 SHA。测试 Worker 只在创建时保留真实 Backend 供显式查询，没有包装逐帧回调或原生 GPU 工厂；正式 Worker 没有这些探针。

同轮原 104 组及后补 4 组 GPU 边界门禁共 **108 组全部重新执行通过**，另加本项为 109 组；1696 CPU、四环境 strict、三入口构建通过。108 组的冻结清单及每组日志在 `artifacts/migration/firstReleaseAudit/currentRequirements-20261101/`。原 93 个 Backend Jasmine 测试体没有执行，36 项契约仍待核对，不能用 109 组代替该范围审计。

普通 457 个源码输入/40 个产物共 497 项，以及 297 个产品 src 文件，与前一检查点逐项比较保持相同。本轮只增加验收代码、入口和记录；没有产品修复、旧 Worker 替换、Git 操作或文件删除。

小画布功能门禁不证明主屏性能。20/100 层初始化、完全就绪静止、移动加载、GC/长尾和原生 Cesium 对照仍是独立未完成事项；128×128 Low 继续为独立参考，129 层测试继续停止。
