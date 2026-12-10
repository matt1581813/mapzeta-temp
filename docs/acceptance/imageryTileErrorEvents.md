# 瓦片错误通知浏览器验收（2026-11-07）

结论：通过（10/10 项，额度 1/1 已用，未重跑）。

计划：[plan.md](../../artifacts/migration/imageryTileErrorEvents/plan.md)；运行：`artifacts/migration/imageryTileErrorEvents/runs/2026-11-07T06-51-13-534Z/`（report.json、requests.json、far.png、near.png）。运行脚本 `tools/runImageryTileErrorEvents.mjs`，页面 `tests/browser/imageryTileErrorEvents/index.html`。

## 场景

与[单瓦片失败验收](imageryTileFailure.md)相同：正式构建与正式 Worker，2560×1440 全屏，20 层 Esri 经本机断连转发；第 8 层（序号 7）≥3 级断开、第 14 层（序号 13）全断、其余约 5% 断开；UE HDR、TAA、大气 standard。入口整卡 GPU 7%。

通知开关：序号 0、7、13 创建时打开；序号 2 在远景收敛后、切近景前用 `layer.configure({reportTileErrors:true})` 打开；其余 16 层始终关闭。

## 结果

| 项 | 远景 10,000 km | 近景 2,000 km |
| --- | --- | --- |
| 收敛 | 13.5 s | 6.4 s |
| failedImages | 237 | 324 |
| 累计 tileerror 事件 | 174 | 241 |
| 收敛后静止 10 s 新增请求 | 0 | 0 |

| 图层 | 通知 | 事件数 | 事件涉及瓦片 | 实际断开瓦片 |
| --- | --- | --- | --- | --- |
| 序号 0 | 创建时开 | 4 | 4 | 4 |
| 序号 2 | 近景前开 | 打开前 0，打开后 3 | 3 | 打开后 3（全程 7） |
| 序号 7 | 创建时开 | 110 | 109 | 109 |
| 序号 13 | 创建时开 | 124 | 124 | 124 |
| 其余 16 层 | 关 | 0 | — | — |

- 每条事件都能在转发日志中找到同层、同 level/x/y 的实际断开，没有虚报。序号 7 有 1 个瓦片报了 2 次，该瓦片也实际断开了多次，未超过实际次数。
- 事件 detail.error 均为 Error，名称 `ResourceRequestError`，消息 `Resource network request failed.`。
- 241 条事件分 97 批到达主线程，单批最多 12 条。
- 20 层始终 ready；页面、Viewer、图层 error 事件均为 0；configure 打开开关返回 ready。
- 截图与单瓦片失败验收一致；发白是 20 层各 0.5 透明叠加加 UE HDR 的既有效果，不属本次改动。

## 未覆盖

性能（帧率、长尾）未测；未测移动轨迹、100 层；未测关闭开关（configure false）后的停止发送，单元测试仅覆盖创建时关闭不记录。
