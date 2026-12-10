# 影像区域外求值：两次独立候选均未保留

2026-11-02。状态：组件质量通过；通用产品补丁的预设 GPU 收益门槛未通过，原 Shader 已恢复。M14.5 仍未完成。

## 已执行与不同因素

两项均使用当前492产品/core基线、同一真实30源/9级mip/300关联输入、生产Viewer/Scene/Resource/OffscreenCanvas/Worker rAF/submit。每项只有一browser、B/V/V/B四相继Scene、512/64 quad×2/101批，每case预热8帧再记录64真实提交帧。窗口仍是原2render pass、1encoder/submit/presentation borrow、0queue completion wait；每窗结束一次query copy/map。两项独立冻结预算，均已终止，不能追加或自动重跑。

1. `imageryCoverage`：只跳过区域外纹理读取，保留全部原混合求值。最大像素差0。512 quad的2批GPU均值0.665088→0.843776ms，101批0.719360→0.843264ms；没有支持收益，已撤回。
2. `imageryZeroContribution`：跳过整个区域外取样/混合求值块。原inclusive矩形覆盖、区域内图层顺序和混合表达式保留；这是依赖组因素，不能归因于取样或混合中的单独一项。UV64×64网格估计每像素平均100关联覆盖、200不覆盖，不等于全地球屏幕分布或GPU成本比例。

第二项命令：

```text
node tools/typecheck.mjs tools/projectConfig.json
node tools/build.mjs tools/projectConfig.json
node tools/runImagerySurfaceDrawAcceptance.mjs tools/projectConfig.json
node tools/runImageryCoverageAcceptance.mjs tools/imageryZeroContributionConfig.json
```

## 第二项结果

| 主要512 case | baseline均值ms | candidate均值ms | 耗时降低 |
| --- | ---: | ---: | ---: |
| 2批 | 0.677888 | 0.690176 | -1.81% |
| 101批 | 0.777216 | 0.471040 | 39.39% |

每variant是两独立Scene，各64帧；没有将128帧当作128次独立重复。基线首尾2批均值0.5632/0.792576ms、101批0.638976/0.915456ms存在漂移。以上只支持该组件本轮分批差异的线索，不证明统计显著性、所有设备收益或完整100层FPS改善。64quad受timestamp量化影响，只用于质量。

质量与生命周期：原两级通道差门槛未改；2批512仅9像素变化、最大1，其余case最大0；baseline首尾恢复0、query前后0。strict四工程、原imagerySurfaceDraw全部门禁通过。四个Scene均资源/request0、错误0、双Worker正常关闭。原surface gate结果为`artifacts/migration/imagerySurfaceDraw/browser/2026-11-01T20-53-11-839Z/results.json`。

预设保留线要求两个主要case均≥10%且≥0.05ms降低。第二项只有101批满足，**通用候选被拒绝**，没有事后改线或将其计作性能验收。

## 当前源码与证据

- 第二项完整源、计划、配置、逐帧GPU/CPU、PNG/RGBA、所有不利样本和决策：`artifacts/migration/imageryZeroContribution/`。实测根为`runs/2026-11-01T20-53-26-863Z/`。
- 候选保存在`candidateShader.wgsl`，原文在`beforePatch/imagerySurfaceFragment.wgsl`。恢复前核对当前受测SHA，防止覆盖后续修改；随后重新构建普通三入口通过。
- 当前产品/core重新与已验收492输入及私有SDK/core归档基线一致。无正式包替换、删除、提交、推送；Worker所有权、帧管理和采样质量保持原约定。
- 原1761CPU及113组全功能证据是既有来源绑定结果，本项没有重跑。组件对照没有完整场景FPS/p95/p99/GC/长尾验收；最新20/100结果仍见[currentRendererPerformance.md](currentRendererPerformance.md)。

下一步优先核对大气AP在TAA投影抖动下的生产/采样坐标依赖；必须先证明数值一致性，不能直接忽略projection或jitter更新。两个影像候选预算保持终止。
