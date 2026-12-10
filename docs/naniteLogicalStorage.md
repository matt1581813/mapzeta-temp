# Nanite 逻辑存储与物理缓冲边界

2026-11-16 调用层面补充：[UE／Web／旧 GPU meshopt 对照](naniteInvocationComparison.md)区分了当前 CPU/WASM meshopt、GPU 原生页展开与每帧 CPU LOD；同时记录历史 UE/Web 相机不同，不能据历史 FPS 作同条件性能差结论。逻辑存储入口和已验收的所有权边界不变。

更新：2026-11-16。逻辑入口及受影响CPU检查已完成。最新[CPU诊断](naniteFull03CpuProfile.md)以487页通过真实完全驻留、恢复和正常销毁归零；profiler下静止238.8/移动235.77FPS仅属诊断条件。随后叶簇投影补丁已通过精确CPU对照，尚未GPU/FPS复测。前序失败见[补充验收](naniteFull03RecoveryResults.md)和[第一次记录](naniteFull03Results.md)。

## 调用方的职责

用户要求屏蔽WebGPU单次storage绑定限制。正常模型加载代码只提供资源、矩阵、材质和逻辑驻留预算，不选择物理buffer大小、BANK数量、绑定窗口或物理偏移。

以下为 **Scene Worker内部**的实际入口，现阶段还不是main/Viewer公共API：

```ts
const collection = await NativeModelCollection.create(
  backend,
  resourceClient,
  nativeResources,
  ordinaryGlass,
  { budgetBytes: 256 * 1024 * 1024 }
);
```

256 MiB是业务选择的几何驻留预算，不是必须分配完的容量，也不包含整个场景、HDR/TAA、纹理、上传暂存或驱动物理显存。原生创建失败和真实预算耗尽仍沿既有错误或容量等待流程处理。

后续功能应通过相应逻辑资源入口接入公共管理器。物理尺寸、分组和设备能力计算封装在渲染存储/绑定适配层，不能再次要求上层手工写128 MiB分块。

## 底层如何实现

1. `NativeModelCollection.create`接收真实资源目录，调用`NativeGeometryPool.createManaged`。
2. `prepareNativeStorage`在创建时读取实际**GPUDevice**的buffer/绑定限制，结合最大单页顶点/索引布局与逻辑预算计算分组，不使用GPUAdapter尚未授权的上限。
3. 一个BANK的位置/法线/索引继续成对分配；三个父buffer通过同一`GpuBufferManager`创建、记账和退休。当前合计至多32 MiB/BANK、至多64 BANK是内部策略，创建固定有限组数，未实现动态增减。
4. 安装时`NativeGeometryBank`把逻辑资源页映射到BANK/区间/代际，GPU解码独立顶点并按来源BANK复制跨BANK引用。Resource不转为CPU顶点/法线解码。
5. 发布cut时`NativeGeometrySet`和`NativeRootPrimitive`准备物理绘制区间；bundle/绑定缓存按资源身份失效。正常每帧不查询设备限制、不重拆稳定配置、不创建第二提交者。
6. 替换页面遵守cut、安装交接、转码引用和提交锁。预算耗尽时只替换可淘汰页面，保留父覆盖，不越界增长。

通用`GpuBufferPoolProfile.preferredBankBytes`现为可选调优项，省略后按预算与设备限制推导。`NativeGeometryPool.create(vertices, indices, maximumPages, bankCount)`仅保留低层诊断兼容，正常集合使用`createManaged`。

## 范围

- 逻辑资源总量和工作集可以跨多个buffer，128 MiB不再是本功能的逻辑总容量上限。
- 当前通用Pool单个allocation仍是一段合法连续物理区间；超大结构化资源由逻辑适配层组织多个allocation。没有实现自动重写任意WGSL，也不能通过一个binding访问未绑定BANK。
- Nanite适配层已处理本功能的安装、引用和绘制拆批；任意新功能的自动shader分段、动态BANK增减、packed resident、GPU-driven和完整九段工作集规划尚未实现。
- 普通Viewer/HDR/TAA接入和正式Worker产物替换尚未执行。

## 验证

- 182项相关CPU/Resource/生命周期测试通过。
- 同一Nanite正常调用在模拟256 KiB和512 KiB storage窗口下自动得到不同分组，不提供BANK参数；真实Manager账本创建/释放归零。
- 通用Pool省略`preferredBankBytes`后，多个逻辑分配自动分布到合法物理窗口。
- 四个strict通过；三入口在隔离目录构建，541个输入身份记录，正式dist未替换。
- 单次真实NV/Lovelace：199 MiB逻辑预算，18个父buffer合计190.07 MiB；实际驻留146.72 MiB，最大单buffer11.65 MiB。这是安装/容量证据，完整原生生命周期和性能未通过。
