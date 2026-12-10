# GPU uniform 页基础切片验收

日期：2026-10-28，北京时间。页/槽位、批量上传与退休基础通过；完整 Shader、consumer 值历史和 GPU 模块仍未验收。

## 移植内容

`UniformPageSet` 保留正式源码的对齐地址、扩页、相邻 dirty 合并、稳定 group、一次性字节布局 admission、同一 encoder 中值冻结、submit/discard、取消后的重传、延迟地址复用和空页释放。

`WebGPUBackend` 是页缓冲与绑定的唯一 native owner。页构造只接受一个 owner；原 system/registry/backend 两套对象组合的构造接口改为同一后端，native GPUBuffer 自身就是地址的资源身份。没有逐帧资源 ID 字符串或 Worker RPC。

固定 bytes 在 prepareWriteAndUse 时校验一次；其快速调用不再校验块形状或查询槽位 Map。设备代次、槽位立即失效、活动 encoder 和覆盖保护仍保留。普通清屏帧没有为了此组件打开空 uniform transaction。

## 验证

先迁 17 项原基础页规格、真实页面、硬件 Worker 和运行器，保存缺实现失败，再迁实现。

- 17 项基础页规格全部通过；原合并规格文件共有 37 项，其余 consumer/scope/mesh 用例未混记为通过。单一 owner API 取消了旧双对象构造形式；保留真实外来地址/代次拒绝。
- 单元累计 **171/171**；四种 TS 环境通过；三个正式入口、29 份产品源。
- 原硬件门禁在实际 NVIDIA Lovelace、真实 OffscreenCanvas/WebGPU Backend 上通过：3073 个槽位、四页、三次有序提交，9219 个读取值零不一致。
- 三轮 queue.writeBuffer 次数 **4 / 4 / 0**，绑定保持原身份；每个有变化的轮次实际上传 785728 字节，第三轮零上传。
- 页、缓冲和页 owner 最终均为零；实际 Worker realm 的 WebGL 尝试为零。未在三轮之间等待 queue idle。
- 新增真实退休用例：活动帧中 release 后保留一个缓冲/owner；submit/settle 后两者归零，已提交 GPU 读取仍得到预期值 77。
- 框架 7 组、Camera 4 组、任务绑定 6 组、调度 4 组、Clock 5 组浏览器回归全部通过。

证据：[原始硬件结果](../../artifacts/migration/uniformPages/browser/2026-10-27T17-40-27-015Z/results.json)、[实际测试构建身份](../../artifacts/migration/uniformPages/browser/2026-10-27T17-40-27-015Z/testBuildMetadata.json)、[来源/断言适配及命令](../../artifacts/migration/uniformPages/provenance.json)。

## 剩余项

consumer A/B/A 值历史、认证 scope 复用、globe mesh 空间数据、原完整 Shader/Backend 套件、真实绘制/帧事务连接与完整性能仍待迁入。当前 GPU 资源接口已是真实实现，普通画面依旧清屏，不能用此页宣称模型/地球或 240 FPS/GC 验收通过。129 层测试未恢复。
