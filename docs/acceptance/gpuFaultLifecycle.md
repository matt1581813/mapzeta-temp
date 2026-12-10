# 原生GPU故障、停止提交与Viewer重建验收

2026-11-01。本切片只补测试，产品维持上一Backend pass-label版本。承接原Backend catalog64–66的当前入口及实际单一所有者链；不是旧Backend事件API原样通过。

## 真实故障链路

隔离入口仍运行真实SceneWorkerRuntime、WebGPUBackend、主线程Viewer、Resource Worker直连、OffscreenCanvas、Worker rAF及queue.submit。只有cold测试探针记录实际对象、调用本测试Viewer的native device操作；不增加普通Worker协议或帧循环检查。

| 场景 | 实际native事件 | 用户反馈与提交停止 | 重建 |
| --- | --- | --- | --- |
| 私有测试device.destroy | 1次真实device.lost，reason=destroyed | 1次Viewer error；serial11→11→11 | 新Viewer真实增加10帧，像素32/64/127/255 |
| 非法vertex可写storage布局 | 1次真实uncapturederror，具体Native validation消息 | 1次同消息Viewer error；serial11→12→12 | 新Viewer真实增加10帧，相同正确像素 |

第二行在native异步错误送达前允许原正常帧继续；确认停止的是错误已送达后的serial不再推进，不伪称native调用之后立刻零提交。两种情况下实际scheduler停止、ResourceClient关闭、活动帧关闭、设备代际1→2；测试预置的三个真实资源引用均从live变为失效，registry3→0。

故障后inspect明确拒绝；destroy沿已有语义也会返回原fault，但finally仍移除canvas并终止双Worker。两次故障＋两次重建共8个实际Worker全部关闭。正常新Viewer销毁没有额外用户fault，page/console非预期错误均0。NVIDIA/Lovelace实际adapter已记录并排除软件设备。

## 资源和覆盖边界

- `device.destroy()`触发的真实lost不是驱动复位/TDR，也未覆盖unknown/native硬件丢失原因。
- 失效后Backend仍保留1个buffer和1个texture的所有权计数，直到Worker退出；registry0证明引用撤销，不能当浏览器原生对象总数0。本轮只直接验证Worker关闭和新实例可用，没有独立测量全浏览器GPU资源计数。
- 旧Backend直接提供deviceLost/uncapturedError事件；当前由SceneWorkerRuntime统一协调后传给Viewer。旧外部保留Backend/显式移除其event listener的接口形式没有复刻，实际Worker realm退出是当前所有权边界。
- 无WebGPU、无adapter、无WebGPU context三种外部native不可用边界另用真实Backend CPU测试拒绝；context失败时已取得device销毁一次。旧静态bool查询改为创建时明确错误，无新增fallback或逐帧能力检查。

## 验证与身份

证据根目录：`artifacts/migration/backendContractAudit/gpuFault/`。

```text
node tools/runGpuFaultAcceptance.mjs artifacts/migration/backendContractAudit/gpuFault/verifyWithAdapterConfig.json
npm test
npm run typecheck
```

最终1688/1688 CPU、strict4和上述有限硬件验证通过。Backend当前CPU文件为17项，含前一批14项和新增3项可用性入口测试。普通497项源码/产物逐SHA等于父pass-label检查点，本切片没有产品补丁；原普通smoke亦保留其同源码证明，新故障测试另执行了四次真实Viewer生命周期。

首次native功能验证通过但没有记录adapter，保留于verification，未补写成硬件证明。补cold adapter字段/断言后，唯一最终验证保存在verificationWithAdapter；两个结果及实际JS/源码都独立归档。最终native manifest519项，CPU测试/实际JS和日志另存cpuSourceManifest；不为测试补观测字段追加性能样本。

## 覆盖与下一步

旧Backend93项现在3等价行为＋8明确API适配；18项首版外后置不计通过，64项仍须核对当前首版职责。原Jasmine body/hook仍未执行。完整模块5/14模块及20/100性能未完成；原207.1ms非GC尾部及100层网络失败继续保留，128×128 Low仍为隔离参考，129层测试停止。
