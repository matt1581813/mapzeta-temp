# 体积渲染第 1 项：均匀介质基础

日期：2026-11-12。状态：已接入 MapZeta 源码，候选构建通过功能验收。正式 `dist` 的 40 个产物保持原哈希。完整体积云尚未完成。

## 已实现与边界

- 普通 `Viewer.create` 的 `environment.volumes`，以及运行时 `scene.configureEnvironment` 的完整替换。
- 最多 4 个均匀盒体；地理矩阵、旋转、非均匀缩放、high/low ECEF、透视/正交 Reverse-Z。
- 读取本帧真实地形/不透明几何深度。相机在体积内外、多个体积相交时，按距离区间累积介质系数。
- 常量外部光照下的各向同性单次散射与吸收；均匀介质采用解析积分，作为后续非均匀步进的可验证基础。
- Cesium HDR 与内部 UE SDR/HDR 配置路径的实际线性输入/显示消费者；主线程不执行渲染。
- 原有资源准备、同一 Scene encoder/submit、失败保留旧画面、尺寸替换和销毁。

本阶段要求 HDR 开启、大气关闭、TAA Off；入口明确拒绝尚未实现的组合。球面云层、天气图、3D 纹理/VDB、风动、云影、多次散射和体积时间历史均未实现。当前散射使用既有光源强度和颜色，但尚不计算沿光线的遮挡或云内自阴影。

## 使用

```ts
import {Viewer, Cartesian3, Transforms} from 'mapzeta';

const modelMatrix = Transforms.eastNorthUpToFixedFrame(
  Cartesian3.fromDegrees(116.3913, 39.9075, 2500),
);
const viewer = await Viewer.create('map', {
  hdrConfiguration: {enabled: true, pipeline: 'cesium'},
  antiAliasingConfiguration: {mode: 'off'},
  environment: {
    atmosphere: {enabled: false},
    volumes: [{
      modelMatrix,
      dimensions: [22000, 18000, 9000],
      extinctionPerMeter: 0.0002,
      scatteringAlbedo: [0.95, 0.97, 1],
      show: true,
    }],
  },
});
```

`modelMatrix` 是列主序、可逆仿射矩阵，平移为双精度 ECEF 米；可使用项目导出的 Matrix4 或 16 个数值。盒体以局部原点为中心。`dimensions` 是局部完整尺寸，单位米；矩阵缩放会改变实际世界长度，但 `extinctionPerMeter` 始终以世界米计。消光 0 完全透明。`scatteringAlbedo` 是 [0,1] 的线性 RGB 散射反照率，默认白色；`show` 默认 true。以上参数均在配置入口捕获，不保留调用者数组的可变引用。

运行时 `configureEnvironment` 是完整替换，省略的环境字段恢复默认值。保留其他环境配置再移除体积：

```ts
const environment = viewer.scene.getSnapshot().environment!.requested;
await viewer.scene.configureEnvironment({...environment, volumes: []});
```

配置回执表示收到请求；`status: 'ready'` 与匹配的 `activeRevision` 表示真实提交已采用。Scene 协议现在为 28，Resource 仍为 12，三个入口必须成套构建。准备失败通过已有 `environmenterror`/状态反馈公开。

## 代码与 Pass 所有权

| 路径 | 职责 |
| --- | --- |
| `src/shared/volume/HomogeneousVolume.ts` | 公共类型、入口捕获、有限数量和当前组合准入 |
| `src/render/features/volume/HomogeneousVolumePass.ts` | 有界参数、变更更新和同帧 GPU 消费者 |
| `src/render/features/volume/shaders/homogeneousVolume.wgsl` | high/low 相对坐标、盒体求交、区间排序和解析积分 |
| `NaturalEnvironment.ts` | 配置、准备/发布、深度借用、resize 与退休 |
| `HdrScenePasses.ts` | 在共同 HDR 和最终显示之间编排体积积分 |
| `PostProcessColorPass.ts` | 复用原 native pass/cache/参数页，新增实际使用的深度输入和固定数组类型 |

本阶段归入既有 `post.hdrComposite` 的线性场景合成职责，增加一个真实物理 render pass。读取 common HDR、真实表面 coverage 和 depth，写独立 RGBA32float 结果；没有重画几何、额外 submit 或 GPU-idle 等待。当前裸 HDR 场景由 3 个物理 pass 变为 4 个。

新增颜色目标为 16 字节/像素：2560×1440 下约 56.25 MiB。若场景原先没有深度消费者，还需要一张 depth32float，约 14.06 MiB；有地形/模型时共享已有深度。这是附件数据量计算，不是显卡总显存测量。当前方案是正确性基线，后续再根据真实 GPU 计时决定融合或分辨率策略。

## 验收结果

- 四个 TypeScript 工程通过。
- 全量 CPU 测试 **1865/1865** 通过，日志见 `artifacts/migration/volumeFoundation/fullUnitFinalResults.txt`。
- NVIDIA/Lovelace 真机 **21 项原生 FP32 数值检查**通过；固定绝对误差界限 `1e-4`，最大实际误差约 `7.63e-6`。
- 包含 4 个体积容量、重叠顺序、非均匀缩放、ENU 地理旋转、GEO 厘米级定位、相机进出、正交、地球完整/部分遮挡、双 HDR 与 resize。
- 稳定窗口中纹理、视图、绑定组创建和参数上传增量均为 0；每个实际接受帧一次提交、4 个物理 pass。
- 真实 native 资源准备后注入失败，保留旧画面并释放候选；准备中更新数值后发布最新参数。
- 移除体积后截图与基线逐字节相同，资源计数恢复原值；最终销毁纹理/缓冲/注册表均为 0，原生 GPU 错误为 0。
- 移除体积后重新启用原 TAA 正常；默认普通 Worker 的初始化体积路径通过。
- 2560×1440@240Hz 主屏尺寸的地理示例已等待真实环境和地球就绪并检查截图。它是功能截图，不是 240 FPS 性能验收。

完整证据：`artifacts/migration/volumeFoundation/browser/2026-11-12T04-21-03-812Z/`，汇总为 `artifacts/migration/volumeFoundation/audit.json`。该目录的 `sourceStore` 按源码 SHA 保存对应输入，路径映射在 `sources.json` 和 `buildMetadata.json`；示例哈希在 audit 中。

## 发现和修正

1. 移除体积及随后 resize 时，环境残留无消费者的深度借用。现在在真实采用/失败/取消边界释放；其他地形/模型所有者继续持有自己的深度。
2. 异步准备期间同结构的数值更新，必须在最终发布前采用最新介质参数；已增加真实等待边界测试。
3. 全量旧测试有三处协议号断言落后于源码：Scene25 对原有 Scene27，两个 Resource11 对原有 Resource12。保留首轮失败日志，更新为本轮 Scene28/现有 Resource12，并增加拒绝旧协议的断言；未改变 Resource 协议实现。
4. 测试夹具先前误将数学椭球当作已渲染三角网；遮挡试验现在读取真实 GPU 深度定位测试体积，解析路径长度的判定没有放宽。
5. 深度读回最初误用局部拷贝，已按 WebGPU 要求拷贝整个深度子资源。首次失败结果和 GPU 错误记录保留；本轮未采集 trace。
6. 展示页与等待 native 准备的异步条件改为显式 await Worker 结果，首个过早截图保留，不计入通过。

所有失败轮次均保留。未运行云形质量对照、正式 FPS/长尾/GC/GPU 负载测试、20/100 层压力或 VDB 测试；129 层场景继续停止。

## 复现与回滚

```powershell
node --max-old-space-size=2048 tools/typecheck.mjs tools/projectConfig.json
node --max-old-space-size=2048 tools/runUnitTests.mjs tools/volumeFoundationConfig.json
npm run test:volumeFoundation
node tools/serve.mjs tools/volumeFoundationConfig.json
```

最后一条使用候选构建，页面为 `http://127.0.0.1:8899/examples/volumeFoundation/index.html`，需先完成候选 build/test。示例使用正常 SDK/Worker，可操作相机、显隐、消光和 HDR 切换。

修改前文件存放于 `artifacts/migration/volumeFoundation/baseline/`。回滚时逐文件对照，保留之后的用户改动；新增文件按安全回收约定处理。正式 dist 未替换，无需回滚正式 Worker。本轮没有提交或推送。

下一项是单层星球云壳；通过其距离/坐标合同后，再实现大气分段合成与体积独立历史。
