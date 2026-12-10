# GPU 资源身份与退休基础验收

日期：2026-10-28，北京时间。模块 5 的资源所有权基础切片通过；完整 BindGroup cache/DrawBindingCompiler 尚未通过。

## 功能

`src/render/gpu/GpuResourceRegistry.ts` 接入实际 Backend 的 buffer、texture parent、TextureView 和 sampler 创建/释放。单个 native 对象返回稳定、冻结的引用，容量/usage/设备代次在创建时保存。引用的 native 字段在逻辑退休时清空；原对象复制、外来 owner 和退休引用不能再获得资源。

这里只使用一个 native→reference 的 WeakMap 和实际 live ownership 集合，没有节点各带 WeakMap 的缓存树。引用不跨 Worker。相同纹理的两个 native view 有不同身份；父纹理释放会撤销所有子 view。sampler 没有 native destroy API，释放时仅撤销注册和强引用。

Backend 继续负责原生销毁时机。纹理逻辑退休立即生效，但活动 encoder 的实际父纹理销毁仍等 submit/discard；uniform page 也仍在事务结算后释放 buffer。这项没有增加每帧资源遍历、参数检查、克隆、hash、RPC 或 GPU 等待。正常绘制直接使用准备好的资源/绑定。

## 测试先行和修正

原 `WebGPUBindGroupCacheSpec.js` 中资源缺失、退休、代次和 view 身份约束作为来源参考；测试适配新工程的 opaque native reference，覆盖原约束所需的底层证明。**不是将原完整 35 项绑定缓存规格计作通过。** 完整缓存中的范围、pending、failure、eviction 和 dynamic offset 行为仍在后续功能中验收。

新增 10 项资源基础测试和真实 Worker/GPU 页，先保存缺实现失败，再接入实现。另复现并修正了“逻辑设备失效已撤销 metadata，后续 native cleanup 又访问该 metadata”的错误，失败日志为 `loss-cleanup-before-fix.log`。

保留的释放期状态判断有具体依据：Backend 先 invalidation、后销毁仍被 uniform/GBuffer owner 持有的原生对象，是实际可达的顺序。registry 允许已经撤销 metadata 的后续 cleanup，原生销毁继续执行；外来/重复释放仍由原 Backend 入口拒绝。判断是每次真实资源释放时的 O(1) 查询，没有进入稳定帧路径。

| 验证 | 实际结果 |
| --- | --- |
| `npm test` | 309/309，本项新增 10 项 |
| `npm run typecheck` | 四种 strict TS 环境通过 |
| `npm run build` | 三个隔离入口、47 份可达产品源码 |
| `npm run test:gpuResources` | NVIDIA/lovelace 原生资源使用与退休通过 |
| uniform 页、值历史、GBuffer、帧事务、pipeline、框架回归 | 全部通过 |

硬件 [results.json](../../artifacts/migration/gpuResources/browser/2026-10-27T20-00-51-309Z/results.json) 验证：注册 uniform 真实参与 compute，输出 `[17,31,59,127]`；活动帧中的 uniform buffer 保留到提交结算；同父 view 身份不同且一起退休；sampler 逻辑释放；设备逻辑失效撤销旧引用，随后物理释放仍成功。最终资源、纹理父和 uniform buffer 计数均为零，非预期错误为零。SHA、命令与回归入口见 [provenance](../../artifacts/migration/gpuResources/provenance.json)。

## 尚未完成与回退

普通场景仍清屏；完整绑定缓存、通用内容 buffer 上传、资源流送、模型/地球/HDR/TAA 和整屏性能尚未验收。小尺寸功能页不能作为性能通过；本次设备失效使用产品的逻辑 invalidation 入口，不宣称真实驱动丢失/重建设备已验收。

回退恢复 `artifacts/migration/gpuResources/baseline/WebGPUBackend.ts`，回退测试/工具配置；若需要移除新文件，遵循用户同盘安全回收规则。没有替换旧正式 Worker、初始化 Git 或创建代理。
