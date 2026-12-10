# 普通 Viewer 静态地理模型绘制

日期：2026-10-28。模块 8 的普通模型 GPU 消费者切片通过；完整模块仍待地球遮挡、HDR/TAA 等依赖恢复。

## 本轮实际完成

- `main/ModelCollectionHandle.ts`、`ModelHandle.ts`：`scene.models.add/load`、readyPromise、显式 configure/inspect/destroy；ENU/ECEF 矩阵由主线程用原 core 计算一次。add 只等待控制确认，模型下载和准备不占着 64 个控制请求槽等待完成。
- `shared/protocol/ModelProtocol.ts`：接收 URL、仿射矩阵、scale、show、heightReference=0；AbortSignal 留在 main。矩阵以 double 传输。Scene 协议升级 v2，旧 v1 命令明确拒绝；Resource 协议保持 v5。
- `render/features/model/ModelCollection.ts`：既有 ModelSourceLoader → Resource Worker CPU 数据 → 既有 publication 额度下的 GPU 准备 → 普通 Scene 绘制。取消/销毁后检查实际 owner 身份，阻止异步结果重新发布旧实例；判断仅在实际 await 生命周期边界。
- `StaticModelProgram.ts` 和功能目录 WGSL：每 Scene 一个共享静态不透明程序；采用已经验收的 Shader、pipeline、四组绑定、80 字节 uniform 与帧事务。glTF 轴修正只应用一次。反射变换选用已经准备的反向绕序管线。
- `gpu/IndexedDraw.ts`、`WebGPUBackend.ts`、`FramePipeline.ts`：模型归入现有 surface 渲染，复用原清屏物理 pass，未新增空 pass。深度使用 depth32float，Reverse-Z clear=0、greater；深度 view 在准备/resize 时建立，帧内复用。

## 准备、分配和释放

ResourceClient.schedulePreparation 是 Scene 内同步任务，复用 image/model 共用的 publication 预留上界（默认 256）和逻辑请求上界；不占子 Worker native 槽、不发子 RPC，不另建无界上传队列。工作在既有帧外发布窗口执行；显式暂停移除截止窗口后仍可准备模型，但不提交渲染帧。

顶点/索引采用 mappedAtCreation，在至多 256 KiB 的拷贝作业间重新交还既有队列；这是每资产工作，不是帧内拷贝。三索引 uint16 的 6 字节数据分配 8 字节 native buffer，保持 WebGPU 4 字节分配要求。每模型持有自己的 geometry 和 uniform 槽，移除即通过原 owner 退休；不以无限持有资源避免释放。

稳定帧复用 draw packet、MVP 数值容器、几何、深度纹理/view 和 BindGroup。仅相机 view/projection revision 或模型变换变化时计算新 MVP；没有逐帧快照、JSON key、配置捕获或参数检查。pass encoder、command encoder/buffer 和当前呈现纹理 view 仍遵守原生一次性生命周期。

## 测试先行和实际结果

先建立 ScenePreparation/ModelProtocol 九项规格并保留缺实现的 Node 红灯；再建立普通 Viewer 页面与像素门禁，实际在 models.load 缺失处失败，之后才接入 GPU 实现。原始失败和类型适配日志保留。

| 门禁 | 结果 |
| --- | --- |
| Node | 690/690，无跳过 |
| strict TS | main/render/resource/tests 四环境通过 |
| 正式构建 | 三入口，81 个自有产品输入，包含功能 WGSL；无旧引擎隐藏执行后端 |
| 可见/隐藏/恢复 | 真实红像素 31684 / 0 / 31684 |
| scale 10 → 5 | 红像素 31684 → 6400；ECEF 包围球半径 8.660254 → 4.330127 米 |
| 地理矩阵 | 主线程矩阵 double 数值不丢失；x 平移 5 米改变像素位置；移出视野为 0，恢复可见 |
| resize/投影 | 512×384 → 384×256，透视/正交均有实际模型像素 |
| 深度 | 先创建近蓝模型，后创建远红模型；蓝仍遮挡红，红像素 0 |
| 接纳/绕序 | 原三索引变体真实 GPU 上传成功，负 determinant 模型可见，BLEND 拒绝 |
| 取消/恢复 | 实际慢 HTTP 请求开始后取消，readyPromise 为 AbortError；随后模型恢复可见 |
| 暂停准备 | 暂停时 load 仍 ready，前后提交序号相同；恢复后模型真实可见 |
| 稳定资源 | 稳定观察帧间 buffers/textures/BindGroup createCount 均不增加 |
| 最终退休 | 模型移除后 buffers=0、textures=0、models=0、draws=0；零页面/非预期 GPU 错误 |
| 受影响回归 | 普通 Viewer、camera、frameTransaction、drawBindings、pipelines、gBuffer、loadBudget、modelSource 八项通过 |

命令：`npm run typecheck`、`npm test`、`npm run build`、`npm run test:minimalModel`，以及上述八项 `test:*`。实际像素和控制结果见 `artifacts/migration/minimalModel/browser/2026-10-28T05-12-48-253Z/results.json`；每幅截图同时保留。

这是小尺寸功能验收，**不是**默认 20 层、主屏物理分辨率下的初始化/静止/移动性能门禁，也没有测量 FPS、CPU/GPU 使用率或 GC 长尾。没有运行 129 层。

## 原断言映射和剩余工作

原 minimalGltf 的模型准入、显隐/恢复、scale/矩阵变化和取消行为分别由前一资产/来源切片与本轮普通 Viewer 真实像素覆盖；三索引变体保留。旧测试、SHA 及原 Box 保留在 gltfAsset 记录，来源以 provenance 为准。本轮增加透视/正交深度顺序、镜像、资源复用/退休门禁。

原椭球背面遮挡、原 HDR 多模式和 TAA 画面断言尚未执行，依赖地球/显示链恢复；没有删除、放宽或使用视觉替身。正常模型现在只有静态不透明、无贴图 baseColor；PBR、贴图、动画、蒙皮、扩展、贴地采样和完整 Cesium shell 仍未实现。用户交互/原缩放、地球瓦片、影像、环境、双 HDR、TAA 和最终综合性能仍在总迁移计划内。

完整冻结、差异和回退方式见 `artifacts/migration/minimalModel/provenance.json`、`sourceSnapshot/manifest.json`、`rollback.json`。旧工程只读，未初始化 Git、提交/推送或覆盖旧正式 Worker。
