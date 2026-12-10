# TAA大气投影解耦：调度成立，质量失败，产品已恢复

2026-11-02。状态：未接受产品补丁；当前492产品/core恢复已验收基线，M14.5仍开放。

## 已执行

本项独立于两个已结束的影像Shader对照。先保存11个产品原文及492输入SHA，再新增真实Camera/TemporalJitter/core矩阵的数学测试，验证八相位、透视/正交Reverse-Z、边角像素及包含0的深度。原capture必须响应真实jitter矩阵变化的测试未删。27针对性CPU、四工程strict和普通三入口构建通过。

候选依赖组：以稳定Camera投影生产AP/Sky/物理列，当前像素UV减去借用的jitter；六个大气合成分支的深度重建和日月透射同步补偿。其数学依据`inverse(T*P)*clip(uv,z)=inverse(P)*clip(uv-jitter,z)`成立，但不能据此推断离散纹理采样后的完整图像相同。

命令及全部原始来源位于`artifacts/migration/atmosphereTemporalSampling/`：

```text
node tools/typecheck.mjs tools/projectConfig.json
node tools/runUnitTests.mjs artifacts/migration/atmosphereTemporalSampling/unitConfig.json
node tools/build.mjs tools/projectConfig.json
node tools/runAtmosphereTemporalSampling.mjs tools/atmosphereTemporalSamplingConfig.json
```

原生对照仅1browser/4个相继Scene，B/V/V/B；每Scene两HDR×两投影，实际20本地透明源、globe/lighting、固定Clock、真实双Worker/OffscreenCanvas/rAF/queue.submit。每case按八个真实jitter相位保存完整canvas原生字节，再观察32静止帧与8原0.01m移动帧。为精确识别呈现相位，测试初始化给实际canvas增加COPY_SRC，原encoder结束前复制已借用texture；未再borrow或增加submit。功能画布320×240，**不是主屏性能测量**。

## 结果和停止条件

所有四种组合、两个candidate Scene均有：静止AP重算32→0/32帧；移动仍8/8，当前相机捕获误差<原1mm。四Scene均错误0、资源/request0、两个真实Worker正常关闭。

| 组合 | B/V全部相位最大通道差 | 重置历史首帧B/V差 | 首帧B→B恢复差 |
| --- | ---: | ---: | ---: |
| Cesium透视 | 46 | 4 | 0 |
| Cesium正交 | 150 | 78 | 0 |
| UE透视 | 216 | 161 | 0 |
| UE正交 | 253 | 253 | 0 |

预设原门槛是通道差≤2且B首尾精确恢复。候选首帧已失败，两个candidate结果一致，不能将它作为安全优化。后续累计TAA帧连两个baseline也有2/4/39/22的最大差；实际时刻/帧间隔参与历史权重，因此这些后续差异不能全部归因于AP格点变化。首帧基线恢复0仍提供了有效的候选质量反例。未放宽质量线，也未将调度改善算成性能修复。

本轮证明的边界是：当前逐相位AP重算由真实投影依赖触发；稳定格点加正确光线变换能够去掉重算，却未保持原输出。离散LUT、地平线/地面边界、FP16和HDR放大分别贡献多少仍未分离，**没有证明全部误差只来自格点插值**。

## 恢复与留存

- 四Scene结果：`runs/2026-11-01T21-12-30-190Z/results.json`；相位原生RGBA、PNG、源/产物快照、dispatch及摄像机数据均保留。
- `candidateSource/`保存11个候选产品文件，`beforePatch/`保存原文；恢复前逐个核对受测SHA，随后原三入口重建通过。
- 恢复后strict4及**1763项完整CPU测试**实际重新执行通过，其中新增2项数学测试；492产品/core仍与已验收私有包源码完全一致。未替换私有SDK/core、删除、提交或推送。
- 最初一次strict失败仅是Float64Array不能赋给readonly number[]的接口类型错误，`typecheckInitial.log`保留；修正为借用的ArrayLike后通过。没有把编译失败当成性能证据。
- 此原生预算已终止，不自动重复。失败后没有运行额外七组大气/HDR/TAA候选回归，也没有重跑113全局组或任何旧20/100长测；这些项目均不计本轮通过。

## 下一条有依据的方向

保留原jitter格点，按固定八相位有界保存精确AP/物理列/可选horizon像素，命中时GPU复制到原双front目标，保持原四个消费绑定，不做重采样。真实Camera/light变化期间必须避免额外存储复制，否则会恶化移动负载。实际资源量核算见`exactPhaseCacheCost.json`及[待实现设计](../../artifacts/migration/atmosphereTemporalSampling/exactPhaseCacheDesign.md)。这是待验证方向，尚无产品缓存实现或新预算运行。
