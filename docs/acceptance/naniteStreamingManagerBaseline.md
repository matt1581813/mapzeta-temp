# 中国尊九段 MZTT 流送基线

2026-11-26 固化正式 Viewer 的九段根几何和细节流送版本，作为后续改动的对照。基线采用本机 2560 × 1440、240 Hz、SDR、TAA 关闭，从远景首次拉近后保持近景，再移出视锥、切回并清空模型。[冻结目录](../../artifacts/releases/mapzeta/2026-11-26T07-37-26-134Z/) · [原始验收结果](../../artifacts/releases/mapzeta/2026-11-26T07-37-26-134Z/acceptance/accepted-run/results.json)

| 指标 | 原独立池稳定样本 | 固化的共享池 |
|---|---:|---:|
| 九段远景根全部显示 | 1.06 秒 | 0.81 秒 |
| 首次拉近到最后一个细节页装完 | 6.80 秒 | 5.86 秒 |
| 拉近起前 12 秒，Worker 提交 FPS / 平均整卡 GPU | 237.53 / 35.1% | 237.08 / 33.8% |
| 两次均已稳定的第 8–12 秒，Worker 提交 FPS / 平均整卡 GPU | 239.74 / 30.5% | 239.99 / 30.2% |
| 前 12 秒，≥25 ms 次数 / 最大间隔 | 1 / 26.1 ms | 1 / 31.4 ms |

固化版本在 30 秒内安装 395 个细节页、退出 0 次，近景最终选中 11881 个细节簇。九段移出视锥后 GPU 索引池与几何池归零，切回后恢复显示，页面、Viewer 和细节错误均为零。此处帧率取 Worker 真实提交间隔，GPU 取整卡遥测。旧样本记录 12 秒，两版的静止比较统一取第 8–12 秒。[旧版采样](../../artifacts/releases/mapzeta/2026-11-26T07-37-26-134Z/acceptance/previous-stable/results.json)

后续优先拆分首次拉近的 5.86 秒，分别测量目录与页读取、解码、GPU 安装和选簇发布时间。31.4 ms 的单次长间隔缺少对应 trace。间接绘制槽数上升也可做独立对照，但当前同窗的 GPU 占用没有相应上升。持续环绕、反复缩放及 HDR/TAA 性能需另行验收。

## 本机复测

从 MapZeta 项目根目录执行以下命令。脚本直接读取冻结的 `dist`，依赖本机已安装的浏览器、项目依赖和 D 盘中国尊九段数据。新结果写到 `D:/aitmp/mapzeta-nanite/mztt-streaming-manager-20261126/frozen-root-and-detail-<时间>`。

```powershell
node --max-old-space-size=1250 artifacts/releases/mapzeta/2026-11-26T07-37-26-134Z/acceptance/replay-nine.mjs --mode=sdr --nine
```

归档包括三个正式入口、本次构建引用的公共分块、静态资源、类型声明、许可证、源码快照、验收夹具、原始帧与 GPU 记录。运行产物按原构建清单选取，复制后逐文件直接比较内容。外部模型数据按原路径复用。[构建记录](../../artifacts/releases/mapzeta/2026-11-26T07-37-26-134Z/acceptance/buildMetadata.json) · [快照清单](../../artifacts/releases/mapzeta/2026-11-26T07-37-26-134Z/acceptance/files.json)
