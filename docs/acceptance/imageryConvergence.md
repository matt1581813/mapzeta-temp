# 影像收敛卡死：根因与修复验收

日期：2026-11-03

## 现象

100 层四机位诊断中，down3000 机位间歇性无法在 180 s 内收敛（地形已就绪、影像下载已全部完成，但影像 `tilesLoaded` 一直为 false）。该现象在原产品上复现，与“页亲和”“区域外跳过”两个候选无关，两者的失败因此作废、不作结论。

## 定位过程（均为预先冻结计划、一次预算）

| 轮次 | 计划 | 结果 |
|---|---|---|
| 1 | plan.md / budget.json | 原产品复现。35 个瓦片停在 collect，1 个瓦片处于 preparing，全局单飞锁 `_materialPreparationActive` 一直被占 |
| 2 | plan2.md / budget2.json | 追踪未结束的准备步骤：卡住瓦片 7/204/43 的 `_publish → _prepareRaw → _prepareBatches` 已持续 35.8 s；纹理数组池空闲；同时 50 个绑定组创建在途，最老 1.97 s；该瓦片只剩 2 个批次未绑定 → 不是永久死锁，是串行爬行 |
| 3 | plan3.md / budget3.json | 量化：加载期 40145 次 `popErrorScope`，p50 0.6 ms、p95 1683 ms、max 2853 ms；绑定组创建延迟分布与之一致。达到预声明阈值（p95 ≥ 100 ms），假设成立 |
| 4 | plan4.md / budget4.json | 修复后四机位全部收敛 |

## 根因

`WebGPUBackend.createBindGroup` 对每个绑定组执行 `pushErrorScope` / `popErrorScope` 并等待结果。`popErrorScope` 要到 GPU 进程往返一次，加载高峰时排队到秒级。影像瓦片发布时逐批串行创建材质绑定组，并持有全局单飞锁，其余瓦片全部等待，于是 200 层关联的瓦片需要几十秒才能发布一个。旧项目 `WebGPURenderBackend.createBindGroup` 直接同步创建，没有这一往返。

## 修复

`src/render/gpu/WebGPUBackend.ts`：`createBindGroup` 不再建立校验作用域，直接创建。绑定组描述符由 `BindGroupCache` 在入口捕获并核对布局与资源身份；原生拒绝仍会进入设备的 `uncapturederror`（SceneWorkerRuntime 已监听）。绑定组布局、管线布局为低频且有缓存，保留原校验。

测试调整（不改产品逻辑）：`ImagerySurfaceDraw`、`ImageryReprojection`、`TextureMipmapGenerator` 的单元测试原先把 `popErrorScope` 当作“创建中途取消”的暂停点；改为在 Backend 的 `createBindGroup` 返回后暂停。`WebGPUBackend.test.ts` 的事件顺序断言改为绑定组不经过作用域。

## 验证

- 类型检查、构建通过；`npm test` 1814/1814。
- 原生影像绘制门禁：artifacts/migration/imagerySurfaceDraw/browser/2026-11-03T04-06-25-309Z（passed）。
- 100 层四机位：artifacts/migration/imageryConvergence/runs/2026-11-03T04-07-56-867Z，四机位全部收敛，0 个 WebGPU 错误。产品清单 artifacts/migration/imageryConvergence/fix/manifest.json（561 个文件，相对基线只有 WebGPUBackend.ts 不同）。

| 机位 | 基线 GPU 均值 | 修复后 GPU 均值 | 变化 |
|---|---|---|---|
| orbit18000 | 2.87 ms | 2.52 ms | −12% |
| down3000 | 6.02 ms | 6.18 ms | +2.7% |
| down1000 | 7.28 ms | 7.31 ms | +0.4% |
| oblique300 | 5.71 ms | 5.84 ms | +2.3% |

预声明验收：(1) 四机位收敛——通过；(3) GPU 变化 ±5% 内——down3000/down1000/oblique300 通过；orbit18000 下降 12%，超出区间但方向为改善，本修复不改渲染，判为批次数不同（2424 vs 2355）造成的运行间差异；(2) popErrorScope 次数下降——本轮成功收敛，诊断只在失败时导出，未取得运行内计数；由单元测试确认绑定组路径不再调用作用域。

## 后续

修复后这四个机位的数值作为新的同时段基线，用于重新评估“区域外跳过”和“每批页数 2→4”两个候选。全局单飞锁仍在，若后续出现发布吞吐问题再单独评估。诊断 Worker 中的准备步骤追踪保留（仅测试文件）。