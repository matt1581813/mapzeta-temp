# 公共接口设计草案

## 场景资源加载器

`scene.defaultLoader` 接受 `type: 'nanite'` 的模型清单和 `type: 'mztt'` 的瓦片。已有的 `scene.models.add()` 加入同一默认组；glTF 继续使用原入口。普通模型与 3D Tiles 在新加载器中已预留输入类型，调用时会明确报告尚未实现。

```ts
const loader = viewer.scene.createAssetLoader({ readSlots: 8 });
const models = await Promise.all(tiles.map(tile => loader.add({
  type: 'mztt', url: tile.url, mztt: tile.descriptor, cache: policy,
})));
await Promise.all(models.map(model => model.readyPromise));
```

`readSlots` 的范围为 1 到 16，默认 8，按加载器限制同时派发给资源 Worker 的读取任务。一个细节批可以包含多个页。根、目录和细节共享读取额度；细节最多同时持有四批，从读取到安装完成持续占用额度。多个加载器共用 Viewer 的资源客户端、缓存策略及 MZTT 显存管理器。IndexedDB 仍由资源缓存配置和 `createCachePolicy()` 开启。

`add()` 返回已登记的模型句柄，`readyPromise` 报告原模型的就绪状态。MZTT 近景精细化由视角驱动，独立于注册就绪。`model.destroy()` 撤销这个模型；最后一个成员退出时回收组内解码器和调度器。通过 `(await viewer.inspect()).gpu?.naniteStreaming?.loaders` 按组查询成员、读取上限、在途读取、等待读取和细节批占用。

2026-11-13增补：Scene协议现为29，新增 `EnvironmentOptions.clouds`（默认关闭），导出 `CloudOptions`、`CloudLayerOptions`、`CloudAssetUrls`、`CloudConfiguration`。通过 `Viewer.create({environment})` 或 `viewer.scene.configureEnvironment()` 完整替换，具体字段/例子/限制见[体积云首版](cloudSceneIntegration.md)。当前云要求大气和Cesium/UE HDR开启、AA off，无homogeneous volumes；普通入口功能已验收，时域画质与60/240FPS性能尚未通过。下面各历史阶段版本号仅代表其记录时点。

日期：2026-10-31。状态：已实现接口及后续草案。当前实现 Viewer 生命周期/原生帧配置、SceneHandle、ClockHandle、CameraHandle、原鼠标/触摸交互、最小静态模型句柄、普通地球/LOD/填充、经纬度/Web Mercator影像图层/缓存/缺图与保守遮挡舍弃、core数学导出，以及普通大气/日月/太阳Bloom和公开Cesium/内部UE手动SDR HDR。前向/MRT检查、真实几何motion/reactive、公开Off/TAA与两条HDR的原画质/环境组合功能已验收；主线程Clock事件及回调重入见下文，完整迁移和主屏性能仍待总验收。当前Scene v23 / Resource v9；首版范围见 [firstRelease.md](firstRelease.md)。

## 1. 设计原则

采用 Cesium 熟悉的 Viewer、Scene、Camera、ImageryLayer、Model 概念及坐标语义。MapZeta 原生接口以明确配置和对象句柄连接 Worker，不做跨线程同步代理。完整 Cesium 调用外壳后置，只依赖 MapZeta 公共能力；内核不反向导入兼容层。

主线程可直接使用 @cesium/core 的 Cartesian3/Matrix4 等值对象及声明。通信采用明确数据布局，不依赖结构化克隆保存类原型。已核实 FixedFrameTransforms 提供 ENU/HPR；MapZeta 直接以 FixedFrameTransforms/Transforms 两个名称导出同一原对象，详见 [地理计算验收](acceptance/geographic.md)。这是固定参考系能力，不是完整 Cesium 天文 Transforms。

按2026-10-30用户选择，计算包维护在`packages/cesiumCore`，当前本地版本`@cesium/core@0.1.0-mapzeta.3`。日月历表和EOP/XYS/ICRF计算也由包与MapZeta主入口导出；主线程使用`FetchAstronomyJsonLoader`，Scene侧适配现有ResourceClient。接口、参数、使用例和日期覆盖边界见[计算包说明](corePackage.md)。精密变换是独立`IcrfFixedTransforms`实例；普通Scene现通过earthOrientation初始化或scene.configureEarthOrientation完整替换；earthOrientationState/earthOrientationerror仅报告真实状态变化。默认保持原近似显示，ready为数学可用而非显示扫描；卫星传播未实现。见[Scene参考系验收](acceptance/sceneEarthOrientation.md)。

原生接口和句柄位于 main；Scene Worker 实现在 render；资源 Worker 实现在 resource；两类协议位于 shared/protocol。TypeScript 明确描述消息种类、配置、结果与失败状态，外部输入仍在责任入口验证。纯计算的类型不依赖 DOM/GPU/句柄，方便后续按批次移植到 WASM。

## 2. 核心对象与异步边界

| 当前接口 / 规划项 | 作用/完成语义 |
| --- | --- |
| `Viewer.create(container, configuration)` | 异步创建 Viewer、Worker、GPU 上下文并建立合法初始配置；不代表所有影像已加载 |
| `viewer.inspect()` | 已实现的显式异步框架查询，返回提交序号/绘制尺寸/连接状态；不等于后续 scene.getSnapshot 镜像 |
| `viewer.inspect({naniteDraws:true})` | 请求 Scene Worker 在后续提交的一帧统计 MZTT 根页和细节页的颜色绘制。读取 `gpu.naniteDraws` 可得最近完成样本的 `frameSerial` 和不透明、玻璃各自的候选/实绘簇、三角数。首次可能尚无样本。普通 `inspect()` 可取已完成结果；持续显示时推荐低频请求。深度预绘与普通 indexed 绘制不计入。 |
| `viewer.scene` / `viewer.camera` | 主线程句柄；Scene Worker 保存权威状态，不暴露 GPU 对象 |
| `camera.setView(view)` | 提交位置、方向或 heading/pitch/roll。连续交互动画可传 `interactive: true`。与鼠标导航一样，相机停下后 MZTT 按最终视角继续流送，保留父簇覆盖，待子组依赖就绪后更新绘制。固定视角的驻留和可见性稳定后复用选簇结果。 |
| `camera.flyTo(view, options)` | 规划项，当前未实现；不计入首版已验收的直接导航和输入控制 |
| `scene.imageryLayers.add(descriptor)` | 返回异步创建的 layer 句柄；创建成功不等于整张地图 tilesLoaded |
| `layer.configure(configuration)` / `layer.destroy()` | 已实现的图层属性更新与移除；顺序性操作保序，已失效任务取消 |
| `scene.models.add(descriptor)` / `scene.models.load(descriptor)` | add 返回加载句柄，`model.readyPromise` 表示实际 CPU/GPU 资源准备完成；load 等待同一个就绪语义，与首个实际提交分开 |
| `model.configure(configuration)` / `model.destroy()` | 已实现的刚体矩阵、缩放、显隐变更与资源释放 |
| `scene.models.add({ type: 'mztt', url, mztt: { byteLength, bounds, detailCatalog, detailPoolBudgetBytes } })` | 首包和可选细节目录按 URL 和声明的字节数加载。Scene Worker 执行 Meshopt 解码，每个输入块读回 4 字节状态。瓦片注册细节时向场景的共享几何池贡献 `detailPoolBudgetBytes` 字节，默认 32 MiB。可见根几何另按几何量贡献容量，所有已注册瓦片都可使用池内的空闲范围。 |
| `Viewer.create(container, { rendering: { naniteInitialGeometryBytes } })` | 首次使用 MZTT 几何时预分配的显存容量，默认 32 MiB，按 BANK 向上取整。当前视角实际需要的细节组在普通预约与可回收空间均不足、且需求持续两个提交帧后，可以超出注册贡献按需创建 BANK，场景几何池最多 512 MiB。单纯预取沿用注册额度。已发布的几何地址保持有效，最后一个使用者退出时释放几何和簇映射索引两个池。 |
| `Viewer.create(container, { rendering: { naniteIndicesPerVertex } })` | 设置每个共享 MZTT 几何 BANK 的索引容量与顶点容量之比，支持 2 和 3，默认 3。九段中国尊示例使用 2，为实测近景分配更多顶点空间。比值只决定 32 MiB BANK 内的容量分配。 |
| `(await viewer.inspect()).gpu?.naniteStreaming` | 返回已注册根与细节的数量、驻留瓦片数，以及两个池各自的物理容量和实际使用字节。独立玻璃、选簇计算的临时结果、解码缓冲以及 CPU 缓存另计。 |
| `scene.updateHdrConfiguration(configuration)` | 已实现Cesium及内部UE手动SDR HDR初始化/参数patch/切换，连续调用按发起顺序合并；报告requested/active、revision和失败原因。UE曝光、Film/白平衡/调色/gamut/output使用独立真实消费者，组合曝光在状态修改前准入 |
| `scene.updateAntiAliasingConfiguration(configuration)` | Off/TAA 更新，报告准备/发布状态；默认 Off |
| `scene.getSnapshot()` | 读取已有主线程镜像，并带 revision/frameSerial；不隐式发 RPC 或冒充当前 Worker 同步状态 |
| `scene.queryState(selection)` | 规划项，当前未实现；当前全场景显式异步查询使用 `viewer.inspect()`，模型使用 `model.inspect()` |
| `viewer.resize(width, height, pixelRatio)` | 按明确的逻辑尺寸/比例准备附件，反馈实际 drawingBuffer；不暗中降低渲染分辨率 |
| `viewer.configureRenderLoop({enabled,targetFrameRate,loadTimeRatio?})` | 显式暂停/恢复、出帧上限与既有资源加载窗口比例；省略比例保留当前值；只在入口与wire接收处验证 |
| `viewer.destroy()` | 异步取消资源工作、关闭所有者和 Worker；结束时对象句柄失效，不表示逐帧等待 GPU idle |
| `viewer.clock.configure(configuration)` | 已实现：异步按配置字段顺序应用原生 Clock setter，返回完成状态；日期为 TAI 记录 |
| `viewer.clock.tick()` / `getSnapshot()` | 已实现：前者显式异步推进并返回 JulianDate，无额外 GPU 绘制；后者只读最近收到的状态 |
| `viewer.clock.onTick` / `onStop` | 主线程同步订阅/移除，listener(clock)接收稳定句柄，支持可选scope；事件随已有主线程队列通知，默认约12Hz，Worker原生事件仍逐tick |
| `Viewer.create(...,{timeline:true})` / `viewer.timeline` | 已实现底部UTC刻度条，默认false；主线程DOM复用Worker Clock反馈，拖动选时暂停模拟，最多1笔在途写入＋1个最终值，见[Timeline验收](acceptance/timeline.md) |
| `viewer.camera.setProjection(configuration)` | 已实现：显式 perspective(fov) / orthographic(width)，均有有限公开 near/far；返回 GPU 投影准备完成后的数值状态 |

配置更新返回的结果区分“命令已收到”“配置已发布并参与真实提交”“失败/取消”，不能以收到 ACK 冒充已经呈现。创建资源、动画结束和配置发布采用各自有意义的完成状态，不为统一形式给纯数学计算增加 Promise。

`Viewer.create(container,{signal})`现支持**仅初始化期间有效**的本地AbortSignal。取消在主线程终止Scene/Resource两个Worker、移除创建中的Canvas，创建Promise以同一个`signal.reason`拒绝；signal/reason不进入Worker协议。入口拒绝非本地AbortSignal；有效配置下，已取消的signal不会创建DOM/Worker。正常完成或失败都移除监听，创建完成后该signal不再销毁Viewer，活动对象使用`viewer.destroy()`。初始化控制回执和句柄发布是两个阶段，发布前再次观察取消，见[初始化取消验收](acceptance/viewerInitialization.md)。

Clock 配置不等于其值已经参与新绘制；手动 tick 与渲染解耦。Worker持有原生Clock，main事件使用现有`scene.frameTasks`队列，`mainIntervalFrames`默认5（60Hz基准约83.3ms）；两种事件共享一个通知兴趣，无监听则不新增周期消息。`stopCount`保留原生累计stop次数，主线程每批最多通知一次stop再tick，不追补历史回调。显式`tick()`在实际回执后通知一次，不新增渲染；已确认Clock及三个日期记录冻结，只通过`configure`更新。同值惰性回写不发命令，待处理写入/tick的显式修正保序；同值`SYSTEM_CLOCK`setter仍保留刷新系统时间的副作用。回调可配置Globe/layer或销毁Viewer，配置最终状态以真实异步确认判定。完整Cesium原生属性/可变日期别名兼容壳另行适配。见[原基础切片](acceptance/clock.md)与[事件/重入验收](acceptance/clockFeedback.md)。

`Viewer.create(...,{rendering:{targetFrameRate:240,loadTimeRatio:0.5}})`保持原默认值。`loadTimeRatio`为[0,1]内有限数，控制既有帧完成后资源准备/发布窗口占名义帧时长的比例，不是总加载耗时保证、请求并发、GPU操作配额或目标FPS。创建时省略取0.5，运行时`configureRenderLoop`省略则保留当前比例；`inspect()/scene.getSnapshot().loadTimeRatio`为已收到的实际Worker配置。0关闭该时间窗口，静止出帧继续；不宣称停止全部请求/帧内CPU工作。比例变化不重置限帧信用，八个新GPU准备额度和原同步队列上限仍由已有预算控制。见[比例配置验收](acceptance/loadTimeRatio.md)。

Camera 当前支持 ECEF 三维 setView，orientation 为 HPR 弧度或世界 direction/up；setProjection 采用明确 kind/fov 或 width/near/far。getSnapshot 只读已收到镜像。滚轮/锚点/惯性和实际地面碰撞已接入，见 [滚轮切片](acceptance/cameraInput.md)；左拖见 [拖拽切片](acceptance/cameraDrag.md)，右拖/Shift 观察见 [鼠标切片](acceptance/cameraMouse.md)，中键/Ctrl 倾斜见 [倾斜切片](acceptance/cameraTilt.md)，单/双指见 [触摸切片](acceptance/cameraTouch.md)。矩形/home、飞行与公开其他参考系属于后续 Camera 范围。

资源缓存的 Worker 内部接口已实现：`ResourceClient.openCache` 返回 CacheClient，控制分区/来源策略与失效；`createSourceBinding` 返回 Blob 的 request/current/accept/reject/release 接口，通信直达资源 Worker。普通 Viewer 通过异步 `scene.resourceCache.createCachePolicy()` 创建策略句柄，影像来源与模型用 `cache` 引用它，详见下文“资源缓存策略”与 [缓存策略设计](design/resourceCachePolicy.md)；[普通缓存验收](acceptance/imageryPersistentCache.md) 为旧接口时的历史证据。原内部合同仍见 [缓存控制](acceptance/cacheControl.md) 和 [Blob 租约](acceptance/cacheLeases.md)。

## 3. 配置分组

| 配置组 | 第一版内容 |
| --- | --- |
| `rendering` | WebGPU/Worker 运行目标、目标帧率、分辨率；已验证前向路径与独立 MRT 调试能力不能混为完整 deferred 开关 |
| `camera` / `clock` | 初始视角、透视/正交、交互和时间设置 |
| `globe` / `imagery` | 椭球表面、影像来源/投影/层序及已验收图层属性 |
| `resources` | 请求/准备/GPU 驻留的明确预算、缓存和需求舍弃；预算按实际资源成本执行 |
| `environment` | 已验收的大气质量/参数、日月、相关照明输入 |
| `hdrConfiguration` | 原 Cesium/UE/兼容显示的已验收字段、默认值与语义；分支参数不混用 |
| `antiAliasingConfiguration` | 默认 Off 和已验收 TAA 参数；其他 AA 不以空模式名宣称支持 |

### 已实现的 HDR 使用方式

```typescript
import { Viewer } from "mapzeta";
import type { HdrState } from "mapzeta";

const viewer = await Viewer.create(container, {
  hdrConfiguration: {
    enabled: true,
    pipeline: "cesium",
    cesium: { tonemapper: "ACES", exposure: 1, gamma: 2.2 },
  },
});

viewer.addEventListener("hdrState", (event) => {
  const state = (event as CustomEvent<HdrState>).detail;
  // activeRevision===revision且status为ready/disabled时，真实提交已采用该配置。
  console.log(state.status, state.revision, state.activeRevision);
});
// patch保留未指定参数；返回配置收据，实际画面采用由后续hdrState通知。
await viewer.scene.updateHdrConfiguration({ cesium: { exposure: 0.5 } });
await viewer.scene.updateHdrConfiguration({ enabled: false });
```

`cesium.daylightGrade` 可在 0 到 1 之间调节日光显示效果，默认 0。它在色调映射与输出 gamma 之间提升低饱和中间调，并将白点略向冷色移动。云演示按太阳高度启用此项。

完整参数的用途、单位、默认值与范围见`src/shared/postProcess/HdrTypes.ts`。普通Worker只消费入口已准备的配置，不逐帧读取主线程属性。功能验收与尚缺分支见 [普通HDR验收](acceptance/ordinaryCesiumHdr.md)。

配置以旧正式源码中已验收的参数集为迁移清单，后续实现逐字段记录“旧字段 → 新字段、单位、默认值、变更成本、兼容差异”。本页没有枚举 HDR 的全部标量，不表示可以丢弃 Film、白平衡、物理相机等已验收参数。

源配置在创建/更新边界读取一次并建立内部表示；调用者后来直接改原对象不会暗中改变 Worker。正确的更新通过相应 update 入口进行，不在每帧深比较配置。

## 4. 地理摆放与模型

约定核心输入为 `url`、`modelMatrix`、`show` 及当前切片已经支持的配置。主线程可用 Cartesian3.fromDegrees 与 MapZeta Transforms 计算一次 ENU→ECEF 矩阵，再交给模型创建入口。渲染前态由 Worker 保存，更新矩阵时不让主线程计算运动矢量。

默认高度是椭球高。后续贴地方式须先有地形采样生产者，首版请求贴地不能静默当作椭球高成功。PBR、透明、蒙皮或其他未准入资产也必须在资源入口给出具体不支持信息。

glTF 坐标轴、单位、节点变换和地理摆放分别核对；不能仅以“画出一个盒子”代替矩阵正确性。

### Nanite 模型包

```ts
const tower = await viewer.scene.models.add({
  type: 'nanite',
  url: '/zun/viewer.json',
  modelMatrix: Transforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(116.459, 39.912, 0)),
});
await tower.readyPromise;
await tower.configure({ show: false });
await tower.destroy();
```

省略 `type` 时加载 glTF。Nanite 的准备完成事件表示根页和普通玻璃已经建立可绘制内容，细节页继续按视角加载。设置 `signal` 可以取消未完成的模型加载。Nanite 的矩阵和比例在创建时确定，句柄支持更新 `show`。同一模型包可包含共享几何的多处放置，重复打开相同几何需先移除原句柄。

`viewer.json` 描述部件放置、材质颜色、包地址和校验值。模型首包、LOD 索引和细节块均使用预制的二进制资源，并与清单使用同一 HTTP(S) 源站。发布过程见 [Nanite 打包工具](../tools/nanite/interop/README.md)。

### 经纬度和Web Mercator定位

两种形式都由主入口可用的原core计算器转换到同一种ECEF/ENU矩阵：

```ts
import { Cartesian3, Ellipsoid, Transforms, WebMercatorProjection } from "mapzeta";

// 经度/纬度为度，高度为米；这里是椭球高。
const degreePosition = Cartesian3.fromDegrees(120, 30, 123.5);
const degreeMatrix = Transforms.eastNorthUpToFixedFrame(degreePosition);

// Web Mercator（EPSG:3857）X/Y为米，Z仍为椭球高。
const projection = new WebMercatorProjection(Ellipsoid.WGS84);
const geographic = projection.unproject(
  new Cartesian3(13358338.895192828, 3503549.8435043753, 123.5),
);
const mercatorPosition = Ellipsoid.WGS84.cartographicToCartesian(geographic);
const mercatorMatrix = Transforms.eastNorthUpToFixedFrame(mercatorPosition);

await viewer.scene.models.load({ url: "/models/Box.gltf", modelMatrix: mercatorMatrix });
```

这两个matrix表示同一地理摆放；可在主线程一次计算后交给Worker。高频批量计算可使用core方法已有的result参数复用结果容器。`Cartographic`保存弧度，`Cartographic.fromDegrees`接受度。`GeographicProjection`与`WebMercatorProjection`均直接导出原类；前者的project是等距圆柱米制结果，不是角度。位置输入的投影与影像来源`tilingScheme`分开指定，不自动猜测一个XYZ数组的坐标系。

两种影像来源以及同场景混合、两种定位输入的数值与实际模型画面已验收，见 [坐标入口验收](acceptance/coordinateInputs.md)。

## 5. 任务、事件与通信

系统逐帧队列是私有能力。60 Hz 用户任务在 Worker 内执行，使用明确注册的模块和数据；约 12 Hz 用户任务在主线程执行，不向 Worker 传送 JS 函数。禁止通过 `eval`/函数文本解决跨线程注册。

原生帧循环现支持 `ViewerOptions.rendering.targetFrameRate`（默认 240，null 为不额外限帧）和 `viewer.configureRenderLoop({enabled, targetFrameRate})`。后者返回应用配置后的 SceneSnapshot，包含 running/targetFrameRate；显式停止不会释放 Scene，恢复从下一次真实 rAF 建立时间基准。配置仅在 API/消息入口校验，稳定帧不重复验证。

已经实现的注册接口：

```ts
const viewer = await Viewer.create("map", {
  workerTaskModules: [{ moduleId: "application", version: "1", url: "/tasks/application.js" }],
});
const workerId = await viewer.scene.frameTasks.addWorkerTask({
  moduleId: "application", version: "1", options: {},
});
const mainId = viewer.scene.frameTasks.addMainTask((scene, timestamp) => {
  // 主线程本地回调；getSnapshot 读取最近响应/低频通知，不隐式查询 Worker。
  const snapshot = scene.getSnapshot();
});
await viewer.scene.frameTasks.removeWorkerTask(workerId);
viewer.scene.frameTasks.removeMainTask(mainId);
```

Worker 模块导出 `createTask(options)`，返回同步 `{ execute(timestamp, scene) }`。options 的 schema 由应用模块创建入口校验；当前任务 Scene 提供背景色、提交帧数/时间、Clock 和 Camera，模型/地球的主线程控制句柄不属于这个 WorkerTaskScene 接口。模块必须自行编译为可导入的 JS，初始化时导入一次；用户任务代码不会混入普通产品 Worker。

`enqueueWorkerCommand` / `enqueueMainCommand` 分别为两端 once。Worker 注册方法返回远端注册完成的 Promise<number>；main 注册同步返回本地 ID。`mainIntervalFrames` 默认 5、单位为 60 Hz 基准帧，只在显式修改时更新配置。异常通过 Viewer 的 error 事件报告。销毁后旧绑定不能注册/运行回调；静止仍产生真实新提交。验收范围见 [frameTasks.md](acceptance/frameTasks.md)。

本地主线程任务或Clock监听器异常仍报告既有Viewer.error，但不代表Worker/transport失效：DOM输入和待加载模型Promise保留，移除出错任务后其他任务继续。真实Worker/GPU/通信fault保留原致命清理；Worker用户任务异常的停止语义也不改变。见[真实输入与加载恢复](acceptance/mainTaskRecovery.md)。

页面输入、增删对象、图层顺序、配置变更分别定义顺序或覆盖语义。无需每次渲染都发送完整相机/场景快照。事件在订阅边界转成有限数据，错误与资源就绪通知不得为了降低通信而丢失。

第一版需要明确 ready、error、configurationChanged、loadProgress 和销毁/取消等语义。事件名的最终拼写由公共接口实现和测试一起固化，不增加一个泛化事件系统来替代具体状态。

## 6. 与 Cesium shell 的关系

以后 `new Cesium.Viewer`、属性赋值、集合方法和事件适配到上述原生接口时，逐项声明支持范围。同步读返回镜像还是需要异步查询必须明确；不能承诺所有 Cesium 方法不改一行就跨线程等价。

首版先恢复已验收的操作能力和行为，再为兼容外壳建立映射。shell 不创建第二个 GPU device、第二套帧循环或独立资源缓存。

## 页面资源基址

原生 Viewer 已在初始化时传 document.baseURI，Scene 内 ResourceClient 持有单连接 environment。独立 ResourceClient.connect 的 environment 接受 pageBaseUrl 和可选一致性 facts；没有该环境时只能使用绝对资源 URL。相对 Fetch、image 与缓存 Blob 在共享/缓存 identity 之前统一为绝对地址，不再引用 Worker 脚本目录。见 [资源地址验收](acceptance/resourceAddress.md)。

## Worker 资源优先级

Worker 内部 ResourceClient.fetch/image 接受可选初始数值优先级，返回的操作支持 setPriority，更新尚未发送的工作。缓存 binding.request 仍返回 Promise，requestOperation 另提供可取消/更新的命令形式；共享工作采用各 live subscriber 的最好数值。当前为显式 Worker 原生接口，不是已完成的主线程模型/图层 API；见 [优先级验收](acceptance/requestPriority.md)。

## Worker 请求等待容量

ResourceClient 的 scheduling.maximumQueuedRequests 默认 20，只约束等待 native 执行的业务工作；控制请求仍服从逻辑/native 上界。configureScheduling 可更新，0 允许直接执行而不允许等待。普通溢出淘汰最差/同值最新；显式缩容按原 Cesium 优先端 pop 合同。新的本地 ResourceAdmissionError 带 retryable=true 和 priority-capacity/queue-resized 原因；自动重试未完成。见 [容量验收](acceptance/requestQueueCapacity.md)。

## Worker Fetch/图片有限重试

ResourceClient.fetch/image 接受 retryAttempts=0 与 Scene-local retryCallback({url,retryCount,retryAttempts}, error)，返回 boolean 或 Promise<boolean>。每次操作独立计数，prepared 传输保持不变；取消、销毁和本地容量拒绝不自动重发。共享仅合并等价策略。native 尝试 id 独立，用户操作句柄稳定；未提供完整可变 Cesium Resource 或主线程回调兼容接口。见 [重试验收](acceptance/requestRetry.md)。

## Worker 模型来源与资源协议

ModelSourceLoader 由每 Scene 持有，load({url, headers?, credentials?, cache?(HTTP RequestCache), signal?, shareKey?, retryAttempts?, retryCallback?}, priority?) 返回稳定来源操作。内部通过已准备的 ResourceClient 请求加载 GET Blob，外部 buffer 相对模型 URL 解析，CPU 模型准备在正式资源 Worker；未用 buffer 不请求。ResourceClient.prepareModel 接受 source Blob/索引 buffers，结果为 dependencies 或纯数值 asset，经原 publication 结算。资源协议当前 v9，包含 ellipsoid CPU 准备及其保留高度/Mercator 来源、原 double 位置计算的地平线元数据和 fill CPU 请求/结果，拒绝 v8/更早端点；旧模型/cache/lease 记录保留其历史版本。主线程模型句柄与 GPU 消费者已接入；见 [来源验收](acceptance/modelSource.md)、[模型绘制](acceptance/minimalModel.md) 与 [填充资源通道](acceptance/terrainFillResource.md)。

## 主线程静态地理模型

```ts
const matrix = Transforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(114, 30, 15));
const model = await viewer.scene.models.load({url: "./Box.gltf", modelMatrix: matrix, scale: 10});
await model.configure({show: false});
await model.configure({show: true, scale: 5});
const state = await model.inspect();
await model.destroy();
```

`add(options)` 只等待短控制确认，返回 loading 句柄；`handle.readyPromise` 等待实际资源与 GPU 准备。`load(options)` 直接等待 ready，失败会清理该隐式创建的句柄。主线程可传 Matrix4，发送前捕获为独立 double 数组；高度采用 Cesium 默认椭球高度，heightReference 目前仅为 0，贴地需后续地形依赖。scale 默认 1、show 默认 true。

URL/headers/credentials/httpCache/overrideMimeType/shareKey 可在模型入口使用，cache 为缓存策略句柄、cacheKey 可替代根 URL 作缓存键；main AbortSignal 只取消加载，不传到 Worker。主线程模型入口目前不接受 retryCallback；资源侧已有本地重试能力与完整 Cesium shell 是不同范围。`configure` 只改变 supplied modelMatrix/scale/show；省略值不重置。`getSnapshot` 是本地低频状态，`inspect` 是显式查询；模型 ready/failed 各发送一次状态，不逐帧镜像。Scene 协议当前 v11，旧 v1—v10 Worker 必须成套更新；保留初始化确认独立于地形完成的语义、显式相机 motion。输入在同一 FIFO 通道传递原生 button/modifier/位置/时刻和 touch identity/changed points，Worker 负责动作选择、倾斜和惯性，不沿用旧动作型 drag ABI。

## 三维相机射线与直接导航

相机新增直接三维导航：`await viewer.camera.move(direction, amount)`、`moveForward/Backward/Up/Down/Right/Left(amount?)`、`zoomIn/Out(amount?)`；省略方向移动/zoom 距离时为 100000 米。结果是 Worker 应用后的 CameraSnapshot。Worker 任务的同名方法同步执行；还可用 CSS 像素 `camera.getPickRay({x,y}, result?)` 和 `camera.pickEllipsoid({x,y}, ellipsoid?, result?)`，计算留在 Worker。正交位移/视角调整优先使用实际已绘制 native/fill 地形的中心射线距离，移除地球后退回原椭球高度。Scene v6 端点新增 typed motion；这组直接 API 尚不是鼠标滚轮/惯性控制器，见 [导航基础验收](acceptance/cameraNavigation.md)。

## 相机输入控制器配置

`maximumTiltAngle` 默认为 `null`：Cesium 和 MapLibre 两种操作模式都不额外限制视角。MapLibre 右键或 Ctrl＋左键纵拖可以越过垂直向下、地平线和天顶；需要限制时，由应用显式设置弧度值。地形碰撞另由 `enableCollisionDetection` 控制。

`cameraController.navigationMode` 支持 `'cesium'`（默认）和 `'maplibre'`。创建时传入或调用 `await viewer.cameraController.configure({ navigationMode: 'maplibre' })`。切换取消未完成的手势及惯性，视图、投影和天气保持原样。Cesium：左键拖地球，中键或 Ctrl 拖动调整视角，右键或滚轮缩放。MapLibre 桌面导航：左键平移地图中心，右键或 Ctrl＋左键横拖改变方位、纵拖改变俯仰，滚轮沿用 MapZeta 的光标锚点缩放。两种模式共用同一台椭球相机和地形碰撞；未引入 MapLibre 渲染器。

`Viewer.create(container, {cameraController: {inertiaZoom: 0.8, minimumZoomDistance: 1}})` 在创建期配置。`viewer.cameraController.getConfiguration()` 返回最近一次初始化/配置确认的冻结对象；`await viewer.cameraController.configure(patch)` 更新指定字段，其余保留。配置确认与普通 frameTasks 信号分开，不自动发送控制器快照。

| 属性 | WGS84 默认值 | 含义 |
| --- | --- | --- |
| enableInputs / enableZoom | true / true | 接收原生鼠标/触摸 / 处理右拖、滚轮、pinch 缩放及原共享惯性状态 |
| enableRotate | true | 处理无修饰键左拖/单指的表面平移、旋转和近地 look/strafe |
| enableLook | true | 处理 Shift＋左键的自由方向观察；不改变左拖自身天空 look 的开关 |
| enableTilt | true | 处理中键、Ctrl＋左/右键及双指的椭球/地形枢轴倾斜 |
| maximumTiltAngle | null | 原局部轴倾角上限，弧度 [0,π]；null 不设上限，0 禁止离开垂直视角 |
| enableCollisionDetection | true | 用实际可用网格高度做近地修正 |
| inertiaZoom | 0.8 | 原指数衰减系数，范围 [0,1]；1 关闭惯性 |
| inertiaSpin | 0.9 | 左拖/倾斜指数衰减系数；两组状态独立，1 禁用，原 press→release <0.4 秒时才允许释放惯性 |
| zoomFactor | 5 | 缩放速度相对可用距离的倍数 |
| minimumZoomRate | 20 | 缩放速率下限（米/单位步进比）；保持原 Cesium 默认值，调低时按 `min(1, minimumZoomRate / 20)` 同步收紧近距停靠容差以支持近距模型微调 |
| maximumMovementRatio | 0.1 | 每次正向移动最多使用的窗口高度比例 |
| minimumZoomDistance | 1 米 | 原接近限距，保持原斜视权重 |
| maximumZoomDistance | null | 后退限距；null 为无上限，入口 Infinity 转成 null |
| minimumPickingTerrainHeight | 150000 米 | 低于此椭球高度时新手势查询实际 terrain/depth |
| minimumPickingTerrainDistanceWithInertia | 4000 米 | 先前交点距离小于此值时惯性继续碰撞拾取 |
| minimumCollisionTerrainHeight | 15000 米 | 低于此椭球高度时执行地面高度修正 |
| minimumTrackBallHeight | 7500000 米 | 左拖起点未命中地球且高于此值时使用太空旋转，否则使用 look |

其他椭球的 picking height、inertia distance、collision height、trackball height 默认阈值依次为其最小半径的 0.025、0.00063、0.0025、1.175。相机 HPR/地理换算使用实际 Scene 椭球，移除该地球不会把 Scene 的参考系改回 WGS84。

DOM 坐标为 canvas 左上角 CSS 像素，DPR 只改变绘制尺寸。主线程最多 60 Hz 合并 pending wheel（最后事件）和 pointer movement（首个 start/最终 end）；touch 则合并每个变化身份的最终位置。无输入不启动 rAF。接触/手势开始结束、修饰键改变及松手前最后一段移动在真实 FIFO 边界单向发送，不占 Promise/RPC，因此所有消息合计并非最多 60 条/秒。Worker 内部控制在共用 60 Hz 队列的用户任务之前执行，顺序为左拖→右拖→滚轮→pinch zoom→中键→pinch tilt→Ctrl 左键→Ctrl 右键→Shift look。缩放取消 spin/tilt 惯性，tilt 取消 spin；反向不取消已有 wheel 惯性。

滚轮惯性按原逻辑使用当前鼠标位置。Worker 仅在需要/不再需要 hover 时单向通知 `cameraInputInterest`（bool），main 据此发送真正改变的位置；平时无 hover 消息、无空闲循环。blur、隐藏、显式暂停或销毁取消待发/惯性；静止仍连续提交真实新帧。普通 Scene 深度拾取生产者和非默认输入映射仍未迁入。

原生触摸无需额外 API：单指沿左键动作，双指按距离缩放、角度/高度倾斜。pinch 没有新增释放惯性；两指松到一指不重新开始单指，全部松开后才允许下一轮单指。三个及以上接触不产生移动，回到两个继续原 pinch。主线程持有真实 capture 和可复用 changed-point packet，不计算双指几何；Worker 保留原 ±π 聚合和默认 modifier 语义。本切片不导出点击/长按/拾取事件系统，详见 [触摸验收](acceptance/cameraTouch.md)。

## 椭球地球与三维 LOD

创建 Viewer 默认启用地球，传 `globe:false` 关闭。配置对象默认 show=true、baseColor=[0,0,0.5,1]、radii 为 WGS84、maximumScreenSpaceError=2、tileCacheSize=100。创建等待真实 GPU/程序准备，根瓦片及后续 LOD 由真实帧选择异步加载；`Viewer.create` 完成不等于地形完成。`scene.globe.configure({show?,baseColor?,maximumScreenSpaceError?,tileCacheSize?})` 只更新给出的字段；radii 是创建期几何身份。`getSnapshot()` 读取已有镜像，`remove()` 退休该表面；关闭或已移除后实际 globe 状态为 undefined，configure 明确报错。稳定控制句柄仍存在。

maximumScreenSpaceError 的单位是 CSS 像素，pixelRatio 经实际初始化/resize 保留，不因提高绘制像素比例而隐式改变 LOD。tileCacheSize 是软目标，当前可见/必要祖先及真实未完成工作不会为了凑数被驱逐。`inspect().globe` 包含 tiles（驻留 GPU 瓦片）、renderedTiles（当前选中绘制）、maximumRenderedLevel、loadingTiles、queuedTiles、tilesLoaded、cancelledLoads、releasedTiles。tilesLoaded 表示当前需求收敛，不把取消后的 native 资源尾部算成仍需显示的内容。

内部分配/提交仍共用 Scene Backend；ResourceClient.requestEllipsoidTile 消费已准入地址和数值优先级，native/publication 额度与既有 model/image 相同。三维选择/祖先回退/真实加载取消与收敛已通过 [四叉树验收](acceptance/quadtree.md)，默认/false/隐藏与异步启动见 [启动验收](acceptance/globeStartup.md)。普通椭球填充已接入 [真实发布/绘制验收](acceptance/terrainFillGlobe.md)：临时填充也计入驻留/绘制瓦片，但不会令 `tilesLoaded` 为 true；完整 native publication 才替换它。完整交互/高度消费者和影像仍待迁移；当前地址级别范围为 0—30。`gpu.draws` 是持有的模型绘制定义计数，地球实际选中数单独看 `globe.renderedTiles`，不能当成总 GPU draw 调用数。

## Worker 内部颜色纹理 mipmap

`new TextureMipmapGenerator(backend)` 位于 `src/render/gpu/textures/TextureMipmapGenerator.ts`，由实际资源消费者拥有；不是 main Viewer 接口。消费者先销毁 generator，再销毁同一 Backend。

| 方法 | 合同 |
| --- | --- |
| `prepare({texture, signal?})` | 异步准备 same-Backend 的活原生纹理，返回 `{mipLevelCount, passCount}` 不透明收据；支持 2D/单层/单采样 RGBA/BGRA UNORM/sRGB |
| `encode(prepared, encoder)` | 收据只能编码一次；使用现有 encoder，不 finish/submit；帧内调用此路径 |
| `generate(options)` | 帧外准备并提交，返回 `{mipLevelCount, passCount, submitted}`；无 GPU-idle 等待，返回值不表示 GPU 已完成或影像已发布 |
| `release(prepared)` | 释放临时绑定，返回是否确实释放；不销毁 caller texture 或 parent-owned view |
| `destroy()` / `isDestroyed()` | 关闭 generator 及其准备期租约，迟到结果按 owner/设备代际释放 |

Backend 的 `getTextureMipView(texture, level)` 按 native parent 和整数 mip 复用单 mip view，随 parent 退休清除。`createTextureWorkEncoder/submitTextureWork` 只供非活跃 Scene 帧的纹理资源准备，复用同 device/queue，不增加 Scene frameSerial。caller 通过现有 Backend 退休其纹理；已编码资源由帧事务保留到提交或丢弃边界。详见 [mipmap 验收](acceptance/textureMipmaps.md)。数组池资源准备见下一节，重投影和普通影像消费者仍待迁移。

## Worker 内部影像数组池

`new ImageryTextureArrayPool({backend, maximumBytes?})` 位于 `src/render/globe/imagery/ImageryTextureArrayPool.ts`，默认 Bank 总预算 1 GiB。它已独立验收，尚未成为 main Viewer 的影像来源/图层接口。

命名：一个 Bank 就是池内一张原生 2d-array 纹理及其视图/采样器（迁移前代码称 page）。改名只为与 WebGPU 自身的纹理层数上限区分，行为不变。

`registerSource({texture,sampler})` 返回稳定 receipt。一个实际影像 owner 注册一次，所有 lease 使用同一 receipt；caller 保留原纹理，负责先生成 mip/重投影，结束消费者后 `releaseSource(receipt)`。数组池不替 caller 销毁原纹理。准备入口支持单层/单采样 RGBA8 UNORM/sRGB COPY_SRC 纹理和颜色 sampler；不接受 comparison sampler。

`beginBatch()` 的状态依次送入 `admit(source,batch)`；false 表示该批应拆分或预算不足，第三个 Bank 的来源不会插入已接收的层序。`commitBatch(sources,batch)` 记录该准确序列。`resolveBatch(sources)` 返回稳定不可变的 `{banks,slots,layers,residencies}`，如果整个序列无法在两个 Bank 内解析则抛错。Consumer 使用 `retainBatch/releaseBatch` 保留解析身份；Bank 对象包含真实 texture、2d-array view、sampler 与尺寸/mip/层数。

`ensureResident(sources)` 只等待同 queue 接受全部已有 mip 的复制；ready 不代表 GPU 空闲或普通瓦片完成。活动帧事务期间复制延后，submit 或 abort 后继续，不调整限帧。`getResidency`、`statistics`、`sourceCount`、`idleResolutionCount` 为显式本地检查，不生成逐帧远端镜像。`destroy/isDestroyed` 关闭池；Bank/sampler 在同 Backend 之前释放。详见 [数组池验收](acceptance/imageryArrayPool.md)。

## Worker 内部影像重投影

`new ImageryReprojection({backend,mipmaps,colorProfile?})` 位于 `src/render/globe/imagery/ImageryReprojection.ts`；mipmaps 必须由同 Backend 创建，其 readonly `backend` 身份可在构造入口检查。`colorProfile` 默认为 `legacy`（rgba8unorm），或 `linear-lighting`（rgba8unorm-srgb），在此 owner 生命周期固定，不隐式跨格式转换。

`prepare({sourceTexture,outputTexture,rectangle,signal?})` 返回异步只含 `{passCount}` 的不透明收据；rectangle 是 west/south/east/north 弧度，允许日期线跨越。匹配尺寸的 source/output 都由 caller 拥有，output 需 sampling/render attachment usage 和合法 mip。source 需 sampling；其他复制用途由后续数组/读回消费者的创建入口决定。prepare 可能上传小型几何/行 buffer，但不创建/提交 encoder，不发布影像 ready。

`encode(prepared,encoder)` 一次编码 mip0 重投影后接全部目标 mip。`release(prepared)` 归还实际 per-task 资源并返回是否释放；重复释放本 owner 收据返回 false，foreign 收据报错。Backend 活动帧会保留已编码引用直到 submit/abort；使用裸 native encoder 时 caller 必须先 submit 再 release。`destroy/isDestroyed` 只关闭 reprojection，不销毁共享 mipmaps 或 caller textures。

`src/shared/imagery/createImageryReprojectionMesh.ts` 提供纯 CPU 2×64 数值准备，返回独立 Float32 positions/T 和 Uint16 indices；尚未新增资源协议或默认在 resource Worker 执行，不把该纯函数存在当成整个普通影像加载完成。详见 [重投影验收](acceptance/imageryReprojection.md)。

## Worker 内部 URL 模板影像来源

`await UrlTemplateImagerySource.create(resources,options,signal?)` 位于 `src/render/globe/imagery/UrlTemplateImagerySource.ts`，共享同 Scene 的现有 ResourceClient。它是内部已验收来源，尚无 main `scene.imageryLayers` 的实际实现。

`options` 包含必需 `url`，可选 Geographic/WebMercator `tilingScheme`、`ellipsoid`、弧度 `rectangle`、`tileWidth/tileHeight`（默认 256）、`minimumLevel`（默认 0）/`maximumLevel`、`hasAlphaChannel`（默认 true）、字符串 `credit`、`subdomains`（默认 a/b/c）、`urlSchemeZeroPadding`、`queryParameters/templateValues`，以及已有 headers/credentials/httpCache/decode/retry 配置；cache 为缓存策略句柄（见“资源缓存策略”）。默认 flipY=true、premultiplyAlpha=none、colorSpaceConversion=default。

自定义标签使用 Worker-local `customTags` 函数表，或 `customTagsModule:{url,exportName="createTags",options}` 的真实模块工厂；不能同时设置二者。工厂 options 在 import 等待前捕获，不把函数序列化传入 Worker。

`buildImageUrl(x,y,level)` 只格式化，不发请求；`requestImage(x,y,level,{signal?,priority?})` 返回既有 `{id,promise,cancel,setPriority}` 形状，成功 bitmap 由 caller close。图片共享仍按实际请求/解码/重试配置一致性判断，并交付独立 bitmap。

`setUrl(url)` 同步解析后取消该来源的旧订阅；`destroy()` 只关自身，真实 native 尾部和其他来源仍由现有客户端管理。`url/diagnostics` 是显式本地检查，不产生逐帧镜像/RPC。普通图层现已接入IDB binding；tile discard policy由下述Scene图层GPU准备所有者执行，不属于单独URL下载器。Credit UI和完整Cesium Resource/picking接口仍待迁。见 [来源验收](acceptance/urlTemplateImagery.md)。

## Worker 内部影像数组地表绘制

`await ImagerySurfaceDraw.create(backend,pool)` 已在实际 GPU 消费者验收，尚未由普通 main 图层调用。`stage({command,values,mesh,images})` 接当前地形的 vertex/index identity、稳定 MVP、真实 XYZ/UV/Mercator-T 数据和层序 `{source,layerId,alpha,mapping}`，返回命令列表尚空的收据。stage 是实际资源准备动作，caller 应通过既有准备窗口执行，稳定帧不重新 stage。

`await prepare(receipt)` 等实际数组复制和 native bindings 就绪后一次发布 commands；`setAlpha(receipt,layerId,alpha)` 用已准入属性更新材质单字，不重建绑定。`release/destroy` 释放自身资源，caller 在此前保留 source、pool 和地形。每批至多两个 Bank/256 项，超出则顺序拆批，数组驻留不重复。它使用现有 surface pass 的可选 UV/T stream，不新增物理 pass。

当前为 legacy 颜色/Reverse-Z overlay 消费者，HDR/MRT/temporal 以及普通 URL/layer/地球需求发布组合继续迁移。见 [绘制消费者验收](acceptance/imagerySurfaceDraw.md)。

## 普通 Viewer 影像图层（当前已接通切片）

```ts
const layer = await viewer.scene.imageryLayers.add({
  source: {
    type: "url-template",
    url: "https://example.com/tiles/{z}/{x}/{y}.png",
    tilingScheme: "web-mercator",
    maximumLevel: 18,
  },
  show: true,
  alpha: 1,
});
await layer.readyPromise; // 来源/静态程序就绪，不代表图像全部加载完成
await layer.configure({ alpha: 0.5 });
await layer.moveTo(0);
const state = await viewer.inspect(); // state.imagery?.tilesLoaded 为当前真实需求收敛
await layer.destroy();
```

`add({source,show?,alpha?,reportTileErrors?,index?,signal?})` 返回 main 身份句柄。signal 只取消创建过程、留在主线程；不会 clone 到 Worker。来源描述支持 geographic/web-mercator、弧度 rectangle、椭球半径、层级/瓦片尺寸、URL query/template/subdomain/padding、HTTP/decode/retry 与真正 Worker customTagsModule。准入以 ImageryProtocol 和原 URL source 的实际类型/验证为准，不接受主线程函数跨 Worker。此 API 仍只提供 URL-template 来源，不声称已实现所有 Cesium provider。

集合提供 length/contains；句柄提供 getSnapshot/configure/moveTo/inspect/destroy、error 和 tileerror 事件。error 只表示来源或发布层面的图层失败；单个瓦片请求/解码失败按原 Cesium 语义改用最近祖先瓦片继续绘制，图层保持 ready，只计入 `state.imagery.failedImages`。

逐瓦片失败通知（对应 Cesium `errorEvent`）默认关闭，关闭时 Worker 不记录也不发送任何数据。用 `add({..., reportTileErrors: true})` 或 `layer.configure({reportTileErrors: true})` 打开后，Worker 把同一帧内的失败合并成一条消息在下一帧开始时发出，主线程按图层分发 `tileerror` 事件，`event.detail` 为 `{x, y, level, error}`（`error` 为带 name/message 的 Error）。共用同一来源的多个图层，只有打开开关的图层收到事件；图层移除后迟到的记录被丢弃。

```js
const layer = await viewer.scene.imageryLayers.add({source, reportTileErrors: true});
layer.addEventListener("tileerror", (event) => {
  const {x, y, level, error} = event.detail;
  console.warn(`瓦片 ${level}/${x}/${y} 失败：${error.message}`);
});
```

getSnapshot 是已有状态镜像，不逐帧 RPC；父 Globe 移除会终止所有影像句柄，终态 index=-1、集合 length=0。当前 layered GPU 画面维持 legacy 颜色，双 HDR/TAA 另行迁移。两投影 LOD 祖先回退、普通 Blob cache、保守全覆盖下层暂停与tileDiscardPolicy已接入；其余完整模块配置/组合继续迁移。详见 [普通影像验收](acceptance/imageryLayers.md) 及下述后续验收。

### 已验收的两种来源坐标与 LOD

影像 source.tilingScheme 支持 geographic（经纬度）和 web-mercator（Web Mercator）。rectangle 仍统一为弧度的地理范围；URL 的 degrees 标签输出角度，projected 标签使用对应投影数值。两来源均已通过真实图片的缩放/祖先回退、目标完成替换、取消与 native-ready 门禁，见 [影像 LOD 验收](acceptance/imageryLod.md)。此处描述影像投影和来源坐标，不据此声称新增了完整 2D/Columbus Scene 模式。

当相机/配置命令返回，镜像可能仍包含上一帧完成的 selection；命令 ACK 不代表画面完成。调用者应在后续真实帧观察 globe 和 imagery 的 tilesLoaded。地形 DONE 与影像组成内容分别收敛，旧祖先/细瓦片会保持到替代 native bindings 完成。

### 资源缓存策略

缓存默认关闭，由代码显式打开：Viewer 配置分区和全局容量，应用再为每类资源创建缓存策略，把策略句柄交给资源。设计详见 [资源缓存策略](design/resourceCachePolicy.md)。

```ts
const viewer = await Viewer.create("map", {
  resourceCache: {
    applicationId: "my-project",
    partitionId: "public-map", // 同一权限范围共享；不要填原始密钥
    enabled: true,             // 省略即关闭
    maxBytes: 1 << 30,         // 默认 1 GiB
    categories: { imagery: { maxBytes: 256 << 20 } },
  },
});
const cache = viewer.scene.resourceCache;
const baseMap = await cache.createCachePolicy({
  id: "base-map", category: "imagery", authPartition: "public", contentRevision: "1",
  key: { ignoreQuery: ["access_token"] },
});
const layer = await viewer.scene.imageryLayers.add({
  source: { type: "url-template", url: "https://example.com/tiles/{z}/{x}/{y}.png", tilingScheme: "web-mercator", cache: baseMap },
});
await viewer.scene.models.add({ url: "tower.glb", cache: await cache.createCachePolicy({ id: "towers", category: "model", authPartition: "public", contentRevision: "1" }), cacheKey: "tower-v3" });
await cache.getStats(baseMap);
await cache.checkForUpdates(baseMap, "2");
```

| 字段/方法 | 含义与成本 |
| --- | --- |
| resourceCache.applicationId / partitionId | 显式持久存储分区，固定于 Viewer 生命周期；省略 resourceCache 不打开分区 |
| resourceCache.enabled / ttlMs | 本次启动的全局开关（默认关闭）/ 默认有效期（默认 1 天）；每次启动都以代码为准 |
| resourceCache.maxBytes / maxEntries / maxEntryBytes | 分区编码字节（默认 1 GiB）/ 条目（默认 65536）/ 单条上限（默认 32 MiB）；不等于 GPU 纹理内存 |
| resourceCache.categories | 可选分类字节上限，如 imagery/model；超出时只淘汰本分类 |
| createCachePolicy({id,category,authPartition,contentRevision,enabled?,ttlMs?,key?}) | 创建一次策略并返回冻结句柄；未配置分区时 persisted=false，资源照常走网络 |
| key.ignoreQuery / key.headers | 缓存键去掉的查询参数 / 参与缓存键的请求头；实际请求不变 |
| source.cache / model cache | 策略句柄；只接受本 Viewer 创建的句柄，Worker 只收到 id |
| model cacheKey | 可选，替代模型根 URL 作为缓存键 |
| source.httpCache / model httpCache | 原 fetch RequestCache（原字段名 cache），与持久缓存相互独立 |
| configure(policy) / configurePolicy(handle,{enabled?,ttlMs?}) | 返回真实已提交设置；影响新需求，不自动重新下载当前画面 |
| invalidate(handle?) | 失效该策略（省略为全部）的数据并刷新正在使用它的资源 |
| clear(handle?) | 物理移除，不逻辑刷新已发布纹理 |
| checkForUpdates(handle,revision) | 与上次已知版本比较；changed 时失效旧数据并记住新版本，并发的落后请求返回 superseded |
| getStats(handle?) | 显式统计；带句柄时只统计该策略的条目、字节和命中计数；不在帧循环自动执行 |

除 createCachePolicy 外，未配置分区时控制调用会拒绝并说明原因。分区/Blob 存储属于 Resource Worker，策略登记、字节绑定与纹理发布属于 Scene Worker；主线程只把句柄换成 id，不搬运 Blob 或 GPU 对象。相关类型均从主入口导出，详情见 [缓存验收](acceptance/imageryPersistentCache.md)。

### 已就绪不透明覆盖下的需求暂停

来源 `hasAlphaChannel` 默认 true。只有来源能保证像素完全不透明时才设 false；引擎不通过逐像素扫描猜测这个能力。已就绪纹理、show=true、alpha=1 且完整覆盖某地形瓦片时，Scene 自动暂停此前下层的未完成需求，并按实际必要内容判断收敛。alpha降于1、隐藏/移除/移动上层或真实来源失效会撤销证明，重新请求需要的下层。

已加载缓存/旧draw资源仍按自己的引用及预算生命周期管理。Mercator覆盖不到极区，其根瓦片覆盖不完整时不能暂停下层，即使当前位置中心像素不透明。多个局部区域的union当前不作证明。新增split/cutout/昼夜alpha等功能必须扩充这项条件；它们当前不被公开配置接受。详见 [实际验收](acceptance/imageryOcclusion.md)。

## 缺失影像策略

普通图层source可选`tileDiscardPolicyModule`，经纬度与Web Mercator均支持：

```ts
const layer = await viewer.scene.imageryLayers.add({
  source: {
    type: "url-template",
    url: "https://example.com/{z}/{x}/{y}.png",
    tilingScheme: "geographic", // 经纬度瓦片；Web Mercator用"web-mercator"
    tileDiscardPolicyModule: {
      url: "/imagery/createTileDiscardPolicy.js", // 相对页面环境解析，在Scene Worker导入
      exportName: "createTileDiscardPolicy", // 可省略，默认此名称
      options: { missingPixel: [0, 255, 0] }, // 应用自定义、可structuredClone的数据
    },
  },
});
await layer.readyPromise;
```

模块工厂`createTileDiscardPolicy(options)`返回本地`TileDiscardPolicy`，可异步创建：

| 字段 | 含义与所有权 |
| --- | --- |
| `shouldDiscardImage(image: ImageBitmap): boolean` | 必需同步方法，true表示真实缺失图；只在实际bitmap边界调用，不是逐帧调用。应用不能关闭/转移该bitmap，不能返回Promise。 |
| `readyPromise?: Promise<void>` | 可选的真实准备完成。未完成时不调用predicate、不创建影像GPU资源或接受缓存；取消不等待此Promise。 |
| `destroy?(): void` | 来源结束时调用一次的本地清理，约定不抛错；只释放应用策略自身的资源。 |

类型`TileDiscardPolicy`与`TileDiscardPolicyModule`由主入口导出。主线程仅传模块元数据，函数在Scene Worker本地创建；URL来源不跨线程搬运callback。`layer.readyPromise`代表来源/模块/程序已创建，策略准备与实际图片/tilesLoaded收敛是独立状态。缺图不写持久缓存，也不做mipmap/重投影/数组驻留；按最近父链回退，已有远祖先仍会补更近父图，整条父链无效可收敛为空覆盖/地球底色。实际网络/模块/准备/predicate错误继续通过既有失败路径观察。见 [缺图策略验收](acceptance/imageryDiscard.md)。

## 普通环境、大气与真实日月光照

初始化和后续替换都使用同一数据接口，计算与GPU执行在Scene Worker：

```ts
const environment = {
  atmosphere: { enabled: true, quality: "standard" },
  light: { kind: "sun", illuminanceLux: 100000 },
  naturalLighting: { exposureEV100: 15, moonEnabled: true },
  sky: true,
} as const;
const viewer = await Viewer.create(container, { environment });
viewer.addEventListener("environmentState", event => console.log(event.detail));
viewer.addEventListener("environmenterror", event => console.error(event.message));
await viewer.scene.configureEnvironment(environment);
const state = (await viewer.inspect()).environment;
await viewer.scene.configureEnvironment({}); // 完整替换为默认值，大气禁用
```

`configureEnvironment`是**完整替换**，省略字段恢复默认，不是部分patch。返回值是实际接收后的requested/active状态；ready必须由随后真实native提交推进，不能把方法返回当作已呈现。

| 配置 | 含义、默认值与更新成本 |
| --- | --- |
| atmosphere.enabled | 默认false；true准备真实T/MS、Sky/AP与合成，false释放大气生产者；显式日月实例可继续独立显示 |
| atmosphere.quality | low/standard/high；默认standard，保留原LUT尺寸/预算；结构改变先准备后采用 |
| atmosphere.style/parameters/color | 沿用已验收预设、SI物理参数和原显示颜色；定义见AtmosphereOptions与介质验收；只在配置入口捕获/派生 |
| light.kind | 默认sun，从Cesium真实日月历表和Scene Clock取太阳；directional表示用户提供的方向光 |
| light.direction | 仅directional必需；ECEF中的**光发射方向**，非零三元组，计算时反向为朝向光源；sun不能传此字段 |
| light.color | 默认[1,1,1]，非负线性RGB光强系数，与影像sRGB颜色不同 |
| light.intensity | 默认sun=2、directional=1，按原比例×50000转换lux；显式illuminanceLux优先 |
| light.illuminanceLux | 非负照度，**0保留为0**；undefined/省略恢复intensity推导 |
| naturalLighting.exposureEV100 | 默认15，手动显示曝光；只改显示，不重算物理LUT；当前兼容分支保持未光照影像原色 |
| naturalLighting.moonEnabled | 默认false；启用真实月球方向和相位照明，不表示月面圆形已经绘制 |
| naturalLighting.moonIlluminanceLux | 默认0.25，满月参考照度；真实Lambert月相只应用一次 |
| naturalLighting.moonColor | 默认白色，core Color或含red/green/blue/alpha数值的数据；输入被捕获，caller后改不会隐式修改光照 |
| sky | 默认true；false保留背景，仍可对真实地表做空气透视 |
| sun | 省略时不请求太阳实例；对象出现时show默认true，show=false保留有界就绪程序并清掉显示层 |
| sunBloom | 默认true；仅显式Sun存在时准备太阳专用四段Bloom，false走direct太阳；不影响月亮/地表，不是通用Bloom；真正可见时编码，裁剪/隐藏时绕过 |
| moon | 省略时不请求月面实例；对象出现时show默认true，与moonEnabled照明分开 |
| moon.textureUrl | 默认undefined，在Scene解析真实内置原月图；不把默认图片数据发回main。更换地址先准备，失败可保留旧月面并报告error |
| moon.radii | 默认[1737400,1737400,1737400]米；按实际月球椭球求交和IAU2000姿态绘制 |
| moon.onlySunLighting | 默认true，使用实际太阳照明月面；false使用当前Scene light，显式0lux仍为0 |

`EnvironmentSnapshot`包含revision、requested、status（disabled/preparing/ready/failed）、error、mediumGeneration与activeRevision。准备失败时旧画面可以继续，activeRevision可能小于requested revision；`environmenterror`不会关闭鼠标输入。真正设备、传输或帧提交错误仍按原fatal语义报告。

天文部分迁自Cesium Simon1994/IAU2000和原无XYS数据时的TEME回退；没有声称EOP/XYS完整高精度ICRF已接入。普通日月可在有/无大气的透视Reverse-Z场景中显示，正交清除并在返回透视后恢复；隐藏/移除Globe不会继续分析遮挡。启用大气且存在日月实例时，自动在原同帧链路中进行日月双MRT透射，两个独立FP16输出保持alpha。太阳专用Bloom已接入真实太阳层；兼容显示、Cesium原生HDR及内部UE手动SDR HDR已分别接通，TAA继续迁移。Scene18/Resource9三入口成套构建，见 [日月集成验收](acceptance/celestialIntegration.md)。

## 普通地球自然光照（已实现）

`ViewerOptions.globe.enableLighting` 默认 `false`，运行时使用 `viewer.scene.globe.configure({enableLighting:true})`。配置确认表示已接收；`viewer.inspect().globe.activeLighting` 表示已采用的真实表面合同，`enableLighting` 是请求值。原生/填充地形与有序影像批次共享Scene太阳/月光参数，有大气时借用真实当前介质T。

物理影像使用sRGB纹理的线性过滤/mipmap/重投影；Cesium原gamma及原色链保持各自语义。`scene.configureEnvironment`配置真实lux、方向光/太阳源、月光和Scene EV；`scene.updateHdrConfiguration`配置各显示路径自己的曝光/调色。UE手动曝光与Scene存储预曝光分离，关闭受光可精确恢复原始UNORM图像。

`GlobeLightingUniforms`位于`src/render/features/environment/lighting/`，`ImageryColorSource`位于`src/render/globe/imagery/`，实际来源派生和字节/生命周期归`src/render/features/imagery/ImageryTextureLoader.ts`。`SurfacePassBindings`保留矩阵/公共绑定身份，只有真实颜色采用或材质变化才更新相应绑定。内部`SceneFrameEffect.prepareFrame`只采用已完成合同，位于draw收集之前；不创建原生资源，不管理另一套帧循环。

这项不使最小glTF自动成为受光PBR。具体数值、失败恢复、原八状态与未完成范围见[验收记录](acceptance/globeLighting.md)。

## 独立投影抖动计算

`ProjectionJitter`直接从`@cesium/core`及MapZeta主入口导出，参数和单位见[计算包说明](corePackage.md)。它只提供数学计算；普通Scene通过下面的独立配置启用TAA。

## 普通 Scene TAA 配置与状态

```ts
const viewer = await Viewer.create(container, {
  hdrConfiguration: { enabled: true, pipeline: "cesium" },
  antiAliasingConfiguration: { mode: "taa" },
});
viewer.addEventListener("antiAliasingState", event => console.log(event.detail));
viewer.addEventListener("antiAliasingerror", event => console.error(event.message));
await viewer.scene.updateAntiAliasingConfiguration({ currentFrameWeight: 0.1 });
const requested = viewer.scene.antiAliasingConfiguration;
const state = viewer.scene.getAntiAliasingState(); // 主线程缓存，无远程查询
await viewer.scene.resetAntiAliasingHistory(); // 显式切镜；下一个真实帧重建历史
await viewer.scene.updateAntiAliasingConfiguration({ mode: "off" });
// Off仅停用TAA，保留HDR；如果还要关闭HDR，在Off命令后执行：
await viewer.scene.updateHdrConfiguration({ enabled: false });
```

| 参数 | 默认值、单位与范围 |
| --- | --- |
| `mode` | `off`；支持`off`/`taa`。TAA要求启用真实Cesium或内部UE HDR，兼容显示不是TAA输入。 |
| `currentFrameWeight` | `0.04`，范围`(0,1]`；60Hz时当前颜色的混合权重，其他帧率按实际接受帧间隔补偿。 |
| `historyClampGamma` | `1.25`，范围`(0,10]`；历史颜色在YCoCg方差裁剪中的标准差倍数。 |
| `depthRelativeTolerance` | `0.01`，范围`[0,0.1]`；重投影视空间深度的相对容差。 |
| `depthAbsoluteTolerance` | `0.05`米，范围`[0,100]`；重投影深度的最低绝对容差。 |

更新是patch，连续调用按发出顺序保留修改。配置和缓存状态不可变；相同值且未失败时不发送重复命令。返回Promise表示Worker收到配置，`status: "ready"`及`activeRevision === revision`才表示真实提交已采用该配置。`active`可继续指向准备中/失败请求之前的有效配置。

`antiAliasingState`仅在状态变化时发布，周期帧通知和无关控制回执不重复携带AA配置。过时状态不会覆盖较新的公开请求或发出它的错误事件。异步准备失败通过`antiAliasingerror`报告，保留旧渲染和输入；同值更新可重试。显式历史重置不分配新历史纹理，不补帧，也不等待GPU完成。默认Off不创建TAA历史/抖动/几何所有者。

Scene协议21、Resource协议9；main和两个Worker必须一起构建。公开入口与生命周期见[验收记录](acceptance/temporalFacade.md)。这项功能验收不代替完整静态/运动/反遮挡画质和主屏20层性能验收。


## Terrain-RGB 创建配置（2026-11-10）

先独立创建 `const terrain = new TerrainRgbProvider({url,tileSize,maximumLevel,heightReference,gridSize?,scheme?,bounds?,heightRange?})`，再用 `Viewer.create(...,{terrain,globe:{enableLighting:true}})` 加载。构造只校验并捕获不可变来源配置，不创建Worker、不下载、不生成网格。可复用同一来源对象创建多个Viewer，运行资源各自所有；不提供虚假的destroy或下载完成Promise。省略terrain保持原椭球；`globe:false`与terrain冲突时拒绝初始化。旧的公共`globe.terrain`内联写法不再接受，Worker内部仍使用原纯数据描述。来源是创建期身份，不能通过GlobePatch切换。详细单位、默认、支持的PNG布局、源高度基准、缓存预算和验收限制见[Terrain-RGB](acceptance/terrainRgb.md)。实源Fetch收敛门禁尚未全部通过，未替换正式Worker。

影像来源的`tilingScheme`支持独立实体 `new GeographicTilingScheme(...)` 与 `new WebMercatorTilingScheme(...)`，直接复用实际地理计算类。通过`viewer.scene.imageryLayers.add({source:{type:'url-template',url,tilingScheme},show:true,alpha:1})`加载。完整椭球、根瓦片数及范围在来源创建时序列化，Scene Worker重建自己的数学实例；经纬度范围为弧度，墨卡托原生范围为米，不只传投影名称。对象持有自己的椭球，不能同时指定`source.ellipsoid`。原字符串写法保留兼容；本轮尚未实现独立`UrlTemplateImageryProvider`公共对象。该切片协议为Scene27/Resource12，三入口一起构建。

## 均匀体积基础（2026-11-12）

`Viewer.create(...,{environment:{volumes:[...]}})` 和 `scene.configureEnvironment({volumes:[...]})` 已接入实际 Scene Worker。每个体积包含 `modelMatrix`、`dimensions`、`extinctionPerMeter`，以及可选的 `scatteringAlbedo`、`show`；最多 4 个，参数与示例见[体积基础说明](volumeFoundation.md)。`configureEnvironment` 仍为完整替换，`volumes:[]` 移除体积。

本阶段需要启用 Cesium/UE HDR、关闭大气与 TAA；不支持的组合在入口明确拒绝。公开的 `HomogeneousVolumeOptions` / `HomogeneousVolumeConfiguration` 不代表已实现程序化云、VDB 或体积历史。当前协议为 Scene28/Resource12，候选 SDK 和两个 Worker 必须成套构建；正式 dist 尚未替换。

## Non-temporal clouds (candidate Scene protocol 29)

`clouds.globalMap.localWeatherCoverage` enables connected low and middle cloud layers on ordinary scalar maps. It defaults to `false`. The satellite map controls broad coverage. Nearby rays and local shadows use the weather texture's red and green channels plus the shape and detail volumes. The crown profile still controls upper-column lift.

For ordinary scalar-map clouds, `clouds.globalMap.densityScale` scales optical extinction from 0 to 4. The default is 1. It affects rays through the clouds, self-shadowing and surface shadows. The coverage map and parcel geometry are independent of this multiplier. Pass the complete environment to `viewer.scene.configureEnvironment()` to change it during flight.

`EnvironmentOptions.clouds` is a complete replacement with `enabled` (default false), `coverage` (default 0.3), at most four RGBA weather `layers`, and optional complete `assets` (`weather`, `turbulence`, `shape`, `detail`, `stbn` URLs). Layer heights are mapped atmosphere-shell metres, not geodetic/terrain altitude; the supported layer top is at most 1,000,000 mapped metres. Density profiles use normalized layer height and require finite derived GPU values (positive exponent at most 80).

Clouds require enabled atmosphere, enabled Cesium or UE HDR, AA off and no homogeneous volumes. Unavailable combinations fail before requested state or GPU mutation. `Globe.enableLighting` remains an explicit independent option; enable it to receive direct solar cloud shadows. Moon lighting is not cloud-shadowed. Haze, shafts, weather animation, temporal cloud history/TAA/TSR, arbitrary VDB layouts and extra UE material styles are not implemented in this first path.

The default five numerical assets resolve from the actual Scene Worker entry to `../assets/clouds/`. A blob/data Scene Worker requires all five explicit URLs only when clouds are enabled. Raw shape/detail/STBN layouts remain 128³, 32³ and 128×128×64 uint8. The original Resource Worker downloads/decodes; the Scene Worker uploads and owns rendering. Changes report through the existing environment state/error events; `ready` requires an accepted new cloud frame. This section describes the isolated candidate implementation; ordinary Viewer native acceptance is recorded separately in `cloudSceneIntegration.md`.


### Weather lightning

With `environment.weather.enabled: true`, `viewer.scene.weather.triggerLightning(request)` resolves to the actual Scene Worker discharge receipt. Supply `kind: 'ic' | 'cg'` and geographic longitude/latitude in degrees. Optional inputs are `altitudeMetres` (IC), `powerScale`, `strokes` (1?4), and a deterministic `seed`. CG uses the ellipsoid intercept; terrain and other opaque geometry occlude the rendered channel at their real raster depth.

Both manual strikes and scheduled storm-cell strikes publish a `'lightning'` event on the weather handle. Its `detail` contains the strike ID, kind, coordinates, altitude, peak power and camera distance. `thunderDelaySeconds` is that distance in metres divided by 343. The pulse follows the Scene clock: a paused clock holds the current instant. Set `lightning.activity: 0` for manual strikes only. Disabling weather or lightning rejects a manual trigger.

The realtime renderer integrates flash at one quarter of each viewport dimension and renders channels at the full viewport size. Reference integrates flash at full resolution. Neither flash input is stored in the cloud or scene TAA histories.

## Model picking

`await viewer.scene.pick({ x, y })` accepts CSS pixels measured from the top-left of the canvas. The promise resolves to a `ScenePickResult` for the nearest covered model surface, or `undefined` for an empty pixel or a point outside the canvas. Subtract the canvas rectangle from a pointer event's client coordinates. The Viewer applies the drawing-buffer scale.

```js
const rect = viewer.canvas.getBoundingClientRect();
const hit = await viewer.scene.pick({
  x: event.clientX - rect.left,
  y: event.clientY - rect.top,
});
if (hit) {
  console.log(hit.modelId, hit.sourceMesh, hit.sourcePrimitive);
  if (hit.featureId !== undefined) console.log(hit.featureId);
  if (hit.metadata !== undefined) console.log(hit.metadata);
}
```

The Scene Worker uses the opaque depth from the geometry frame. A foreground opaque primitive owns its pixel even when it has no Feature ID. Visible glass participates in nearest-surface selection. Scene-wide requests in the same frame share one integer target, a private depth copy and a readback. With rendering paused, a pick can read the retained frame without advancing the clock or the frame serial. The nine-section example displays a hit when the canvas is clicked.

- Ordinary static glTF returns the source node, mesh and primitive ordinal. The primary attribute-backed `EXT_mesh_features` set supplies the ID, including zero. A linked inline `EXT_structural_metadata` table returns its index, row, class and decoded properties. Supported columns are numeric scalars, vectors, matrices, booleans and strings. Primitive, mesh, node or asset extras provide fallback metadata. Texture-backed IDs, external schemas, metadata arrays and enums are outside this static-model slice.
- Streamed MZTT returns the model, component, geometry and triangle. Clustered geometry also includes its logical page, cluster and first local triangle vertex. MZFT lookup uses the companion described in slot 14. The Resource Worker reads the directory and the relevant identity page by HTTP Range. Geometry constants, cluster constants, triangle IDs and vertex IDs resolve through the authored dictionary. The result can contain a Feature ID, original mesh and primitive, and a property-table/row reference. Raw MZFT property columns are not expanded by this API. A package without a source mapping supplies its rendered geometry address. A 64-bit Feature ID beyond JavaScript's safe integer range is returned as `bigint`.

## Model GPU FeatureTransformProgram (S2 Stateless & S3 Stateful Physics)

`await viewer.scene.models.createFeatureTransformProgram(options)` and `await model.createFeatureTransformProgram(options)` compile a restricted-subset WGSL compute program in the Scene Worker that outputs per-feature world-space rigid/affine transforms (`FeatureOutput`) for both Unified Nanite (`MZTT`) and ordinary static glTF models.

- **Frozen ABI**:
  - `mode: 'stateless'` (default): user code implements `computeFeature(ctx: FeatureContext, u: UserUniforms) -> FeatureOutput` (or supplies its body directly).
  - `mode: 'stateful'`: allocates double-buffered per-feature persistent `FeatureState` (`stateVec4s` in `1..8`, exposed as `s0..s{N-1}`) inside one GPU storage binding alongside a 16-byte atomic header. User code optionally implements `initFeatureState(ctx, u) -> FeatureState` (`initWgsl`) and implements `stepFeature(ctx, u, stateIn) -> FeatureStepResult` (`wgsl`, or its shorthand body mutating `state` and `out`).
  - `FeatureContext` exposes `localId`, `localCount`, `modelId`, `componentIndex`, `featureId`, `entityId`, `parentEntityId`, `pieceId`, `fractureLevel`, `localCenter`, `localHalfExtents`, `worldPos` (Float64 ECEF delta from `originEcef` computed on CPU), `worldUp`, `worldRadius`, `layerScale`, `seed`, `time`, `deltaTime`, `materialClass` (`FEATURE_MATERIAL_UNKNOWN=0`, `OPAQUE=1`, `MASKED=2`, `TRANSLUCENT=3`, `MIXED=4`), and `hasBounds`. `FeatureOutput` returns `translationWorld`, `rotationAxisWorld`, `rotationAngle`, `scale`, `translationLocal`, plus `canSleep`, `fractureRequest`, and `damage`.
- **Safe subset & atomic error mapping**: `@group/@binding/@compute/var<storage|uniform|workgroup|private>/atomic/loop/while(true)` and engine `_mz_*` symbols are rejected statically; native WebGPU compilation errors are mapped back to 1-based line numbers inside `helpersWgsl`, `initWgsl`, or `wgsl`, and any compilation failure leaves the previously active program untouched.
- **Zero-recompilation runtime updates & stateful lifecycle**: `handle.setUniforms(values, { originEcef? })`, `handle.setOriginEcef(ecef | null)`, `handle.setBoundsPolicy('refit' | 'unbounded' | { mode: 'bounded', maxDisplacementMeters })`, `handle.setEnabled(bool)`, `handle.setPaused(bool)`, `handle.wake()`, `handle.resetState()`, `handle.inspect()`, and `handle.destroy()`.
- **Fixed-step transactions & auto-sleep**: `stateful` mode separates `initStatefulFeatures`, `stepStatefulFeatures` (fixed-step sub-stepping clamped by `maxDeltaSeconds`/`maxSubSteps`, rolled back cleanly on cancelled frames via State A/B ping-pong), and `repairStatefulMatrices` (`prev=curr` alignment without re-integrating); arena growth migrates GPU-owned transform spans via GPU copy; versioned `wakeRevision` readbacks transition all-sleeping scenes to `Sleeping` (0 GPU compute/refit dispatches) while discarding stale out-of-order readbacks.
- **Full-chain dynamic visibility**: `boundsPolicy` coordinates CPU `TileGpuResidency`, fine-detail selection, GPU `refitResourceRootBounds` trailing root slots (`dynSlotBase + nodeCount * 4`), `naniteInstanceCull` `@binding(8)`, `naniteNodeCull`, `naniteClusterCull`, and full-sphere monotonic LOD evaluation so fragments displaced far outside the original building frustum remain visible without false culling.

## Model Primitive Fracture (Real-time Secondary Slicing)

`viewer.scene.models.fractureAt(u, v, options?)`, `viewer.scene.models.fractureFeature(target, options?)`, `viewer.scene.models.clearFractures(modelId?)`, and `viewer.scene.models.inspectFractures()` fracture individual Unified Nanite (`MZTT`) features, static `glTF` primitives/features, or live fractured shards into closed rigid-body pieces.

- **Worker isolation & zero-copy transfer**: Single-feature leaf triangle extraction (`MZTT` inline glass, boot roots, or `FULL_LEAF` multi-page cuts filtered by `MZFT`) and slicing (`radialGlass` spider-web with beveled edges, `voronoiSolid` 3D Voronoi with ear-clipped interior cross-section caps, or `clusterSplit` high-poly fallback) execute entirely inside the Resource Worker and transfer flat `FracturePackagePayload` buffers over the direct MessagePort.
- **Atomic parent/shard switch & GPU rigid-body physics**: The Scene Worker hides the intact parent feature via the existing style visibility bit (`Parent XOR Pieces`) and mounts shards into a lazily allocated bounded GPU pool (`0` GPU allocation when unused; O(1) opaque + OIT glass draw calls). Shards run transactional fixed-step GPU rigid-body physics (ENU gravity, ground-plane bounce/friction, dual-slot matrices for TAA motion) with versioned auto-sleep (`0` compute dispatches once settled).
- **Shard picking & secondary fracture**: `viewer.scene.pick({ x, y })` resolves live opaque and glass shards with `kind: 'fracture'`, preserving `modelId`, `featureId`, `sourceMesh`, `sourcePrimitive`, and reporting `fractureId`, `pieceId`, `fractureLevel`, and `surfaceKind: 'exterior' | 'interior'`. Picking a live shard with `fractureAt` splits it further (`fractureLevel + 1`) while inheriting its real-time GPU rigid-body pose and linear/angular velocity.
