# 原生跨页网格：float32像素门禁已关闭

2026-11-13。单独授权的一组真实GPU验收通过：**正面、侧面、恢复三个视角的最大像素差全部0**。此前两个边缘像素的缺口已关闭，没有放宽原先的2级像素阈值。

## 本轮范围与结果

- 只测`mesh90Full`：2页、84簇、3,500三角形；真实Resource Worker → Scene Worker → OffscreenCanvas/Worker rAF/WebGPU呈现。
- 物理模式2560×1440/240Hz，实际drawing buffer和PNG均2560×1440，HDR/AA Off以隔离几何。
- 原GLB数值对照通过：7,080个使用顶点、有向三角集合一致；最大位置误差`0.00012508392333998586 m`、法线最小dot`0.9999791391504514`。没有更改数值阈值。
- 候选与独立参考各完成32个稳定新帧/32次新提交，新增buffer=0、重复compute=0、GPU完成等待=0。
- 两个Scene实例显式销毁后buffer/texture/registry/request全部0；两个Resource Worker真实关闭，WebGPU错误0。
- 原始根块/细节仅下载18,919+63,668字节；真实Range仍为`bytes=159175613-159239280`，未整包读取容器。

本轮不改产品实现，仅增加独立验收配置。此前的47项相关CPU测试和四项目严格TS通过记录保留，本轮没有为配置/文档变化重复运行那些门禁。

## 因果核对

参考分支现在在相同原生量化之后，使用float32厘米与float32常量`0.01f`相乘，匹配GPU shader的数值域；旧参考使用double乘`0.01`再转float，存在一ULP差异。

与旧失败组逐项核对：

| 核对项 | 结果 |
| --- | --- |
| 根/细节目录、数据身份、原始GLB读取区间 | 完全一致 |
| 候选GPU位置/法线/索引回读 | 完全一致 |
| 候选三个视角PNG的SHA256 | 全部与旧组一致 |
| 新参考与候选截图 | 三个视角逐像素一致 |

因此本次消除的是参考分支的精度差，没有改变候选几何或绘制来迎合参考。相对旧运行的源文件差异包括ABI注释、已记录的root cut细节页排除修复以及测试参考分支；既有`cut-fix-input-identity.json`和本轮实际GPU/PNG身份核对确认这些维护没有改变本样本的候选输出。

## 证据与预算

新证据：`D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-13-web-native-pixel-f32/`。

- `plan.md`、`frozen-inputs.json`、`config.json`：测试前冻结321个输入，一次准备/一次浏览器，180秒上限。
- `attempt1/results.json`：真实原生结果。
- `attempt1/*-native-*.png`与`*-oracle-*.png`：原始截图，数值图隐藏DOM标签，另存明确标注的展示图。
- `comparison.json`：新旧输入、GPU回读、候选PNG的身份与资源生命周期核对。

命令：

```powershell
node --max-old-space-size=2048 tools/nanite/interop/runWebNativePages.mjs tools/nanite/interop/webNativePixelF32Config.json
```

本轮一次预算已完成并标记TERMINAL；旧失败和旧预算均保留，脚本不自动追加。

**当前可通过的是已定义样本上的多簇/跨页安装、固定cut、数值、画面与正常生命周期。** 不是动态LOD、原子cut切换、驻留/淘汰、完整03、玻璃、HDR/TAA或九段240FPS验收。正式Worker与`dist`未替换；下一步另行定义运行时LOD与驻留方案。
