# Cesium 底部时间刻度条移植

2026-11-10，北京时间。**源码移植、原版对照及真实 Worker 功能验收通过；正式 dist／Worker 未替换。** 本项是用户新增的 Timeline 界面要求；原场景时钟早已移植。

## 使用与功能

```ts
import {Viewer,JulianDate} from 'mapzeta';
const start=JulianDate.fromIso8601('2026-11-10T00:00:00Z');
const stop=JulianDate.addDays(start,1,new JulianDate());
const viewer=await Viewer.create('map',{
  timeline:true,
  clock:{startTime:start,stopTime:stop,currentTime:start,shouldAnimate:false},
});
viewer.timeline!.zoomTo(start,stop);
```

`timeline` 默认 false；开启后在 Viewer 自有容器底部叠加刻度条，不缩小绘图缓冲、不修改应用宿主样式。也可 `new Timeline(container,viewer.clock)` 独立创建。初始 Clock 起止区间须为正。

- 原 UTC／Gregorian／毫秒／闰秒标签、主次刻度及间隔表。
- 左键点击或拖动选时，中键拖动平移，右键拖动和滚轮缩放；原单指与双指手势。
- `zoomTo(start,stop)`、`zoomFrom(amount)`、`makeLabel(time)`、`resize()`、`updateFromClock()`。
- 原 `settime`／`setzoom` DOM 事件及字段；time事件中的clock为现有异步ClockHandle。
- `addHighlightRange(color,height,base?)`／`setRange(start,stop)`；`addTrack(interval,height,color?,backgroundColor?)`。
- `isDestroyed()`／幂等 `destroy()`；单独销毁控件后场景继续出帧。

Timeline 是时间刻度条；Cesium 左下角独立的 Animation 仪表盘、播放/倍速按钮不在本任务内。播放和倍率仍可通过已有 `viewer.clock.configure` 控制。

## 执行与所有权

实现位于 `widgets/Source/Timeline/`：Timeline.ts、TimelineTrack.ts、TimelineHighlightRange.ts、timelineStyles.ts。原 CSS 与图标内嵌，无需配置图片 URL。日期、颜色和区间直接使用现有 core。

权威时间、历表、场景、GPU、原生 Worker rAF 和 submit 仍在 Scene Worker。main没有原生Clock副本、tick循环、额外UI定时器或rAF；只订阅已有Clock反馈，默认60Hz基准每5帧、约12Hz。镜像复用三份TAI日期；DOM／2D轨道canvas不承担场景渲染、不增加GPU pass。ResizeObserver只处理布局变化。

拖动调用 `clock.configure({currentTime,shouldAnimate:false})`，保留原 Viewer 暂停模拟的行为。桥接最多一笔在途命令、一个最终待处理值；旧回执不回滚正在拖动的针线。越界平移只随低频Clock回调推进，不被RPC完成反复触发。错误在异步桥接边界通过控件error／Viewer.error报告。

实际生命周期风险及处理：晚到回执在销毁后只结算、不重启；终止Viewer时先关闭本地Clock再撤销控件，避免向失效通道发送退订；公开高亮颜色在创建入口经原生CSS属性解析再用于原markup。内部不重复校验，不在Scene帧管理或逐draw路径增加检查。

## 来源与先行测试

只读来源为旧工程 `C:/gitcode/web/cesium_webgpu/cesium-1.142/packages/widgets/Source/Timeline/`。原三个实现、CSS、图标、TimelineSpec、Viewer绑定与许可证共8项先冻结到 `artifacts/migration/timeline/reference/`，SHA见referenceManifest.json。测试页先于实现建立，缺模块红结果保存在redBeforeImplementation.json。

原TimelineSpec只有1px容器构造／resize／isDestroyed／destroy断言，本项在真实ClockHandle上保留。独立原版oracle仅把数学导入改接实际core，提供DOM getElement解析；不加载旧renderer。明确适配为TypeScript、MapZeta CSS命名空间、标准wheel/deltaMode、异步ClockHandle、默认显式开启及布局/销毁接线。轨道保留原离散像素边界算法，只复用逐像素日期容器。

## 实际验收

第一轮13项通过；补齐区间和异步清理风险后，最终一轮 **20项真实浏览器检查通过**。均为有限短功能检查，没有重复性能采样。最终结果位于 `artifacts/migration/timeline/browser/2026-11-09T16-07-51-809Z/results.json`，截图timeline.png。

现场主屏与实际drawingBuffer为 **2560×1440@240Hz**；本地真实地理模型、globe:false、0影像、无外网。尺寸是现场查询值，不是产品固定值。

| 检查 | 结果 |
|---|---|
| 原1px构造／resize／销毁断言 | 通过 |
| 0.1秒／2秒／小时／天／世纪刻度的完整HTML和位置 | 与原版一致 |
| 闰秒/UTC标签、受限时钟夹取、zoomFrom规则 | 与原版一致 |
| 高亮markup、完整轨道canvas像素 | markup一致；71,652字节差异0 |
| 原生鼠标点击、中键平移、右键和滚轮缩放 | 通过 |
| DOM TouchEvent双指缩放、暂停渲染时单指选时 | 通过；没有强制增加GPU帧 |
| 1000次拖动、首笔真实回执受控延迟 | 1笔在途，释放后只补最终值，总2笔命令 |
| Worker时间推进、低频针线反馈、resize | 通过 |
| 控件销毁后持续出帧、主线程通知兴趣归零 | 通过 |
| 真实Clock回执未到时销毁 | 无晚回执重启或未处理拒绝 |
| 正常Viewer释放 | 两Worker关闭，最终textures/buffers/registry/requests全0 |
| 注入通信失败 | 一次预期错误，DOM及两个Worker句柄释放 |

通信错误用例是受控平台故障，不冒充真实TDR，也不宣称强制终止前GPU归零；归零证据来自独立正常退休观察实例。

受影响5个CPU入口 **39/39通过**：TimelineTrack、Viewer初始化、Clock反馈、原生SceneClock和FrameTaskBinding。main/render/resource/tests四工程strict通过；最终隔离普通三入口构建、声明和依赖隔离通过。测试观察代码不进入普通构建。

```powershell
node --max-old-space-size=2048 tools/typecheck.mjs tools/projectConfig.json
node --max-old-space-size=2048 tools/runUnitTests.mjs .tmp/.build/timeline/unitConfig.json
npm run test:timeline
```

Node／Chrome旧空间2048MiB；单测子进程沿用项目1024MiB、并行4上限。隔离产物 `.tmp/.build/timeline/product/`，构建manifest、测试sourceStore、结果和失败前记录均保留。

## 交付状态

正式40个产物SHA保持原样，未覆盖dist。新增4个产品模块，修改main/Viewer.ts、main/parseViewerOptions.ts和src/index.ts；Renderer／Scene Worker／Resource Worker／协议／数学包源码无本项修改。

未运行全项目回归、独立安装包发行、20/100层性能、GC长测或129层测试，不宣称修复原非GC呈现停顿；后者仍按presentWaitFollowup.md等待用户实际调整环境后复核。

源码身份、命令与改动见 `artifacts/migration/timeline/delivery.json`、product.diff。回滚前核对清单，只撤销本因素，不覆盖此前TAA等成果；新增文件移除须按同盘safe-delete回收。本轮未删除、联网、创建代理、初始化Git或替换正式Worker。

## 用户指定目录后的收尾核对

用户随后明确目录为项目根的`widgets/Source/Timeline/`，4个模块已同盘移动，未覆盖其他文件。relocationCheck.json证明除导入路径外4份实现内容一致；早先20项原版对照证据保留，不冒称为新目录重跑。新目录另做3项真实Worker接入/选时/正常退休检查通过，见`artifacts/migration/timeline/relocation/results.json`。

新目录四工程strict、39项相关CPU测试再次通过。main编译根包含src和widgets，普通构建自动生成`types/index.d.ts`转发入口；真实生成的公共声明另经strict消费者编译通过，没有手改声明。最终构建来源474项SHA匹配，main含4个widgets、0个render/resource；Scene/Resource含0个main/widgets。正式40项SHA仍匹配原版本。

本轮后续地形只整理为[设计建议](../terrainArchitecturePlan.md)，没有实现地形来源或HZB。
