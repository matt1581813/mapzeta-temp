# Web 原生根块：首个真实 GPU 消费者

后续多簇/跨页进展见 [Web多簇与跨块安装](naniteWebPages.md)。本页保留单簇阶段的原始结论。

2026-11-12。范围内的单簇数值、真实出图、稳定帧和销毁已验证。完整 Nanite、完整03、流式驻留与240 FPS仍未验收。

## 数据与职责

输入直接取自已验收的v3独立块包：`mesh93.root.meshopt`，446传输字节、708原生字节，SHA256 `4573dba34d3ad1e747dad1defce06c678c1f0e8eb061e6566d04f3bf6786edaa`。

它来自中国尊03的 `MZMesh001733`：1簇、44顶点、32三角形、无细节页/顶点引用，原材质是不透明、双面、常量颜色Unlit。不是整栋中国尊的出图。UV仍在原包中，本次Unlit消费者不输出或采样UV。

| 执行端 | 文件 | 实际职责 |
| --- | --- | --- |
| shared | `src/shared/nanite/NativeRoot.ts` | 有界请求与直连结果协议；长度、身份和传输类型在入口接收 |
| Resource Worker | `src/resource/loaders/nanite/loadNativeRoot.ts` | 有界HTTP、固定meshopt 1.1.1 WASM解码、SHA/CRC、取消 |
| Resource Worker | `src/resource/loaders/nanite/readNativeRootPage.ts` | 原生fixup/disk/cluster元数据读取与支持范围校验；不解码顶点或三角形 |
| Scene Worker | `src/render/features/virtualGeometry/NativeRootGeometry.ts` | 一次GPU安装；输出直接作为顶点/索引缓冲 |
| Scene Worker | `src/render/features/virtualGeometry/shaders/nativeRootInstall.wgsl` | 原生delta位置/八面体法线/strip索引；6 KiB portable workgroup scan，不依赖subgroup |
| Scene Worker | `src/render/features/virtualGeometry/NativeRootPrimitive.ts` | 复用StaticModelProgram、Reverse-Z、ECEF high/low与forwardOpaque |

Resource协议升到13；未来生成正式产物时须同时重建三个入口。本次只有隔离测试构建，**没有替换正式Worker或dist，也未增加公开Viewer/Nanite API**。

## 安装、pass与生命周期

一次安装归入既有 `resource.upload` 准备角色：读取根块/参数两个storage buffer，写出位置、法线和索引三个GPU buffer。它复用Backend已有 `createTextureWorkEncoder` / `submitTextureWork` 辅助资源准备入口；方法历史名称带Texture，实际编码的是有真实输入输出的compute。

安装只发生一次；后续正常Worker rAF仍通过原FramePipeline/FrameTransaction持续提交新帧。相同GPU queue保证安装先于绘制，不调用或等待 `onSubmittedWorkDone()`。本轮测试额外一次copy/map只用于数值回读，不进入产品帧循环。

原始根块/参数在安装提交接受后释放；输出由geometry持有，primitive只借用它。销毁顺序是primitive绑定/页/深度 → geometry输出 → Backend。每帧不重新解析、校验、创建稳定GPU资源或序列化配置。Compute pass encoder、command buffer仍按WebGPU一次性生命周期使用。

## 证据与实际结果

冻结计划和所有失败：

`D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-web-native-root/`

- `attempt1`：Fetch响应类型拼写错误，接入失败，保留。
- `attempt2`：WGSL混合算术/位运算缺括号，编译失败，保留。复核时同时修正HLSL bool转整数的一个索引公式。
- `attempt3`：真正NVIDIA GPU、2560×1440、原生OffscreenCanvas和Worker rAF；候选不读取fallback。候选GPU输出与独立fallback的一一位置/法线映射及有向三角多重集合核对通过。
- 位置最大误差 `8.67843628071796e-7 m`，法线最小dot `0.9999843835830688`；44顶点、32三角形全部匹配。
- 32稳定新帧：新增buffer=0、重复安装compute=0、GPU完成等待=0；实际移动、停止、恢复均保存截图，恢复截图SHA与初始相同。
- 候选/独立对照最终buffer/texture/registry/request全0，真实Resource Worker关闭，无WebGPU错误。
- 坏SHA、截断HTTP、真实多簇根块拒绝，以及取消后重新加载均经实际双Worker协议执行。

**原浏览器自动画面对照仍记录failed**：Playwright的canvas元素截图包含覆盖它的DOM；候选/对照的标签文字不同。没有覆盖这条失败，也没有追加第四轮GPU测试。独立保存图片审计证明：三组差异全部位于左上角 `(16,8)-(613,43)` 的DOM标签内；其余场景像素最大差0。工具已改为分别保存带标签的人看图和隐藏DOM标签的数值图；修正后的截图分支尚未重新进行GPU验收。

## 验证与剩余事项

本轮新旧相关CPU测试通过38例，另验证真实HTTP/meshopt/MessageChannel传输后两块发送端存储均detached。新模块的独立严格TS及完整resource项目通过。全项目main/tests检查被当前云配置的 `CloudConfiguration.assets` / `CloudOptions.assets` 可选类型不一致阻断；最新render检查另报 `CloudEnvironment.ts:43` 可能为undefined。具体见证据目录日志；这些云/Viewer文件不属于本次修改，未越界修补。三入口只编译到内存的依赖审计通过：meshopt只进入Resource，main不包含render/resource，两个Worker不包含main或对方实现；没有写正式构建产物。

可复现入口（原三次GPU预算已经终止，不自动再次运行）：

```powershell
node --max-old-space-size=2048 tools/nanite/interop/runWebNativeRoot.mjs tools/nanite/interop/webNativeRootConfig.json
python tools/nanite/interop/auditWebNativeRootImages.py D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-web-native-root/attempt3
```

下一步需独立冻结多簇根块、跨页顶点引用和依赖安装验收，再接LOD cut/按需驻留；玻璃继续保留独立路径。当前不支持skinning、显式切线、可变顶点颜色、曲线、体素，未接HDR/TAA，也不是UE完整驻留页布局或完整Nanite rasterizer。UE与Web的流式格式、九段240 FPS目标仍是后续验收，不能由本小样推导。
