# 普通日月显示、清空与裁剪提交验收

日期：2026-10-30，北京时间。范围：普通 Viewer 的 Sun/Moon 实例、真实 Scene Clock 历表、原生层绘制和兼容显示；完整迁移继续。前置完整基线为 `artifacts/migration/celestial/checkpoint/sourceSnapshot/manifest.json`，本项新增原来源冻结见 `artifacts/migration/celestialIntegration/reference/manifest.json`（20份）。

## 功能与配置

```ts
const viewer = await Viewer.create(container, {
  environment: {
    atmosphere: { enabled: true, quality: "standard" },
    sun: {},
    moon: { onlySunLighting: true },
    naturalLighting: { exposureEV100: 15 },
  },
});

// 完整替换；此处显式保留两实例，仅关闭太阳显示。
await viewer.scene.configureEnvironment({
  sun: { show: false },
  moon: {},
  sky: false,
});
```

- `sun`/`moon` 对象省略时不请求该实例；对象出现时 `show` 默认 true。默认 Viewer 不因本项增加纹理、绘制或资源请求。
- `moon.textureUrl` 省略时使用真实原 `moonSmall.jpg`；18KB 原 JPEG 嵌入 render 专用模块，main 快照仍为 undefined，Resource Worker 仅在真实请求时收到一次 URL。自定义地址沿现有资源 URL 环境处理，不依赖旧工程运行目录。
- `moon.radii` 默认 `[1737400,1737400,1737400]` 米；`onlySunLighting` 默认 true，月面使用实际太阳位置/IAU 姿态。false 时使用当前 Scene light，保留显式 0 lux 优先于 intensity 的原语义。
- 月面显示与 `naturalLighting.moonEnabled` 分开：后者控制月光照明，不自动创建月面显示实例。
- 有、无大气均可显示日月。无大气直接消费真实 surface/body 颜色，不创建真空 LUT。当前仍是原兼容 Reinhard/sRGB 显示，不能据此宣称独立 Cesium/UE HDR 已迁完。
- 日月只在 perspective Reverse-Z 模式绘制；正交模式清除旧层，恢复透视后重新显示。Scene Worker 用户任务直接改变实际 Camera 投影也会触发真实模式转换。

## 执行与所有权

| 位置 | 实际职责 |
| --- | --- |
| `shared/astronomy` | 原 Simon1994 日月位置、IAU2000 姿态、无 XYS 时 TEME 旋转；基础 core 缺少的历表算法已迁入 |
| `celestial/NaturalCelestialState` | Scene Clock 变化/实际旋转变化驱动，保留稳定向量，月面姿态按需计算 |
| `celestial/CelestialEnvironment` | Sun 程序、当前/候选 Moon 程序与月图、取消和错误、固定参数地址；连续替换等待前一原生准备清理，不积累无界候选 |
| `celestial/CelestialTargets` | 尺寸相关 FP16 层、同一 shared depth 借用和已提交的透明黑知识；resize 不重新下载月图 |
| `postProcess/hdr/CelestialComposite` | 无大气的原 celestial 公式与兼容显示融合；真实背景清色进入实际 surface |
| `postProcess/hdr/AtmosphereComposite` | 绑定真实日月视图，原大气兼容合成保持独立 solar/lunar storage 补偿 |
| `NaturalEnvironment` / Runtime | 同一原 encoder/FrameTransaction 中依次 surface/depth、body、composite；真实 Globe 移除同步解除分析遮挡引用 |

普通帧不捕获相机快照、不构造矩阵数组/字符串 key、不重复检查已验证配置。仅 view/projection/celestial/configuration 或实际 globe 身份变化时更新原 112/192 字节数据与保守裁剪；存储/光度在配置或程序采用边界派生。显式 capture 仍保留可持有快照语义。同帧多个显式视图使用不同地址的既有生产者门禁保留。

绘制把透明 clear 合入自己的原生 pass；隐藏、未就绪或完全出视野时，仅在对应目标内容未知/脏时编码一次 clear。状态在实际 Backend serial 前进后提交；丢弃、部分编码失败不能伪造“已清空”。提交后观察器异常仍承认已经被 queue 接受的工作。无新增 submit、主线程 RPC、GPU-idle 等待、补帧或旧整帧回放。

稳定无大气单太阳可见时，每帧一个 surface、一个太阳、一个融合 composite，共3个 render pass；另一个已清空且被裁剪的月层不创建 pass。两体可见时为4个，均为同一 encoder/command buffer/submit。没有为本项增加语义 pass 类别；归现有 celestialDraw 与兼容 composite/display。Pass 词汇表的模块级完整状态仍随后续透射/Bloom/HDR 接入统一更新。

## 原断言与真实门禁对应

| 原行为 | 当前实际验证 |
| --- | --- |
| 四种 Sun/Moon 组合 | 真实历表方向的共同宽视野；每次各 body draw 增量和 clear ledger 正确 |
| 已清空复用、ready draw 自带 clear | 稳定隐藏/裁剪不重复 clear；可见只增加实际 body pass |
| 接受/丢弃分离 | 提交前故障不推进 serial/clear；被丢弃 draw 不使已知透明层变脏 |
| 部分 clear 失败、新 storage | 实际 lunar clear 注入失败，两个新层仍未知；随后重新 clear |
| 提交后观察器故障 | serial 已增加，clear 状态正确提交，原 frameActive 结束 |
| shared depth 与真实遮挡 | 真 Box 模型遮挡、可见 Globe 遮挡、隐藏/移除 Globe 后太阳恢复 |
| source/resize 准备 | 部分 view 创建失败保留旧层/尺寸/资源；原生 binding 扣留期间继续真实出帧；连续 resize 最新候选采用、旧候选取消 |
| Moon 迟到准备/错误 | 真原生月面 binding 扣留后取消；404 保留旧月面，不逐帧重试；错误状态 requested/active 分开，鼠标仍工作 |
| 投影/重建 | 初始正交零月图请求；真实 Worker Camera 正交/透视切换，禁用后同设备重建画面精确恢复 |
| 独立曝光/光度 | EV30 太阳中心 `[193,193,193,255]`、背景不变；显式 0 lux 月面变暗，onlySunLighting=true 恢复原月面而不创建新资源 |
| 稳定/退出 | 至少24个真实新帧无 texture/view/group/buffer/writeBuffer/compute pass 增长；最终整个 GPU registry 和请求/订阅/额度为0 |

此前太阳四 mask `[812,0,406,0]`、完整日/月像素/视差/暗面、原14项视图与裁剪规格仍单独执行。本项没有将旧引擎藏在新页面后，也没有调低原几何、采样或像素门限。既有大气原768项 analytic/filtering 比较和两种影像投影由回归继续覆盖；本小画布不承担主屏性能结论。

## 发现并修正

1. **移除 Globe 后残留分析遮挡**：环境持有旧 Globe 引用，原配置 show 仍 true。真实普通场景移除后太阳图最大差250；修复为 Runtime 同一移除边界直接 `environment.setGlobe(undefined)`，未增加逐帧资源存活检查。
2. **太阳预曝光平方**：本轮配置改造曾把 RGB 和 w 都乘预曝光，而原 Shader 本身还乘 w。EV30 实际变黑；现 RGB 保留原物理 radiance，倍率只在 w 应用一次，并补实际像素与 ABI 断言。
3. 测试适配失败也保留：暂停命令缺必需 targetFrameRate、测试端类型错误，以及 wheel 惯性未清理导致恢复截图差1。最后一项改用原公开暂停/恢复边界重置实际惯性，保持精确像素期望，不放宽断言。

## 验证记录

命令：`node tools/runUnitTests.mjs tools/projectConfig.json`、`node tools/typecheck.mjs tools/projectConfig.json`、`node tools/build.mjs tools/projectConfig.json`、`npm run test:celestialIntegration`、受影响完整浏览器身份回归。

Node 1409/1409，main/render/resource/tests strict4，普通三入口193产品输入；Scene16/Resource9，三入口成套构建。最终浏览器证据、执行/复用数、检查点及回滚身份由本项 `checkpoint/provenance.json` 和 `regressionResults.json` 记录；所有失败在本项 artifacts 下保留。

## 未完成

日月大气透射、原 solarBloom、独立后处理/双 HDR、完整 MRT/motion、TAA 和实际主屏20层初始化/完全就绪静止/移动加载性能继续迁移。EOP/XYS 精度数据加载未接入，不宣称完整高精度 ICRF。此项没有测 FPS、p95/p99、CPU/GPU、显存、JS 内存或 GC，不能将稳定资源计数等同于性能验收。129层继续停止；旧工程只读，未替换其正式 Worker。
