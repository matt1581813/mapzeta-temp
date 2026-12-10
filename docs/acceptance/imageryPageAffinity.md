# 影像页面亲和放置候选（已拒绝并回滚）

2026-11-03。计划与预先声明门槛见 `artifacts/migration/imageryPageAffinity/plan.md`；基线为 [四机位诊断](imageryViewWorkload.md)。

## 候选

`ImageryTextureArrayPool.registerSource` 增加可选放置分组，加载器按同坐标、投影和颜色变体分组，让同一瓦片的各层影像尽量落在同一页，以减少“每批最多 2 页”导致的断批。

## 结果

运行 `artifacts/migration/imageryPageAffinity/runs/2026-11-03T02-54-28-807Z`，预算 `budget3.json` 已终止（terminal_failed），不重跑。

- orbit18000：GPU 均值 2.465 ms，但批数 2454（基线 2355），没有减少，门槛 1 不满足。
- down3000：失败，“Real100layer full scene did not converge within the finite smoke deadline”（影像 `tilesLoaded` 为 false）。其余机位未测。

## 处理

拒绝。已恢复原放置代码并删除亲和单测，重建三入口，产品与 561 文件冻结清单 SHA 一致，1814 项单测通过。候选清单保留在 `artifacts/migration/imageryPageAffinity/candidate/manifest.json`。与 11-02 判断一致：旧页已满时单纯亲和无法改善放置，且新放置还导致加载未收敛。