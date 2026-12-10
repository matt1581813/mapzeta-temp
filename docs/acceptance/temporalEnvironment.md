# 20层地球、大气、TAA与动态时钟组合验收

2026-10-31，北京时间。基线：`artifacts/migration/temporalPhotometry/checkpoint/sourceSnapshot/manifest.json`。

**1553/1553 Node、core构建及main/render/resource/tests四环境strict通过；99组浏览器门禁通过：98组本候选重新执行，1组完整同SHA复用。** 两条HDR的20层组合、原移动相机1mm门限与32帧动态Clock规则通过。本阶段包含一个产品文件内的两处异步影像生命周期修正；没有改帧驱动、目标帧率或画质门限。

## 原测试与实际场景

原`runTemporalGpu.mjs`及`temporalWorker.js`保存在`artifacts/migration/temporalEnvironment/reference/`。迁移原剩余20层受光地球/standard大气/TAA组合收敛、当前移动相机捕获和动态Clock断言，并同时覆盖Cesium与内部UE。UE随后按原参数启用physicalCamera、fStop=8、shutterSpeed=125、iso=100，继续移动/时钟检查。

功能夹具为320×240/60FPS、本地真实2×2彩色PNG、20个独立URL来源、alpha=.15、hasAlphaChannel=true；所有20层实际参与，避免不透明上层证明使下层需求自动暂停。这是功能/生命周期夹具，不是实际底图画质或主屏性能测试。数据经过普通Viewer、真实Resource Worker、GPU上传/数组及实际受光表面。静止仍持续原Worker rAF/新submit/呈现。

`npm run test:temporalEnvironment`：每条HDR均20层可见、pendingImages=0、tilesLoaded=true，真实2个地形瓦片/6条地表命令完整覆盖，6条均有实际时间输入。Off→TAA→Off后整张PNG逐字节恢复。每条路径32个真实移动提交，最大大气捕获ECEF误差0m（原门限<.001m）；另32帧Clock各有实际历表修订、时间推进，ground-rejection位4为0。退出texture/buffer/registry/请求均0，非预期GPU错误0。

实际结果：`artifacts/migration/temporalEnvironment/browser/2026-10-30T20-22-22-547Z/results.json`。图片是真实测试彩色瓦片/地球/大气，不是自然地球地图影像。

## 定位及最小修正

文件：`src/render/globe/imagery/ImagerySurfaceDraw.ts`。

### 1. 旧影像批次退休被上报为整个颜色候选失败

20层普通加载复现environment/hdr/antiAliasing错误`Imagery color preparation superseded`。独立测试将真实外部线性源等待挂起，退休旧published批次并发布替换，再放行；同样失败，栈为`_checkColor → _prepareColorVariant → prepareColor`。

全局颜色候选的已发布批次遍历现在只忽略**已经退休的单个旧批次**的失败。该批次自己的variant已释放迟到lease；遍历继续为活跃批次准备。活跃批次真实源错误、整个配置取消和程序销毁仍抛出。只在真实异步准备的恢复边界判断，没有新增逐帧校验、复制或轮询。

### 2. 全局候选完成与新瓦片发布之间存在缺口

第一处修正后，取得真实原生栈：`_selectColor → adoptColor → ImageryLayerCollection.adoptColor → SurfaceColorState.adopt → NaturalEnvironment.prepareFrame → WebGPUBackend.prepareSceneFrame → FramePipeline.render`。错误为读取不存在的variant.batches。

独立测试同样复现：准备好一个未采用的linear候选，再按旧格式准备/发布新瓦片，最后采用候选。原代码只给新瓦片准备当前颜色，遗漏待切换颜色的实际绑定。

瓦片发布前现在为实际持有的当前/候选颜色准备reader，仍复用每tile/color唯一Promise。颜色集合只在配置注册/释放时更新修订；若真实native/temporal等待期间集合改变，发布前完成新集合。取消的未采用颜色不误伤活跃普通瓦片；瓦片和设备自身失效继续由原生命周期检查拒绝。没有为此创建额外物理pass或在稳定帧中遍历颜色集合。

## 验证与不利样本

新增5项直接测试生产ImagerySurfaceDraw的单元检查：旧批次替换、活跃源失败传播、父颜色请求取消、候选完成后晚发布、晚发布期间release/abort候选；只在外部GPU/源完成端口使用mock。本候选总计1553。

- `unit-reproduction.log`：1550通过/1失败，第一处确定复现。
- `unit-publication-gap-reproduction.log`：第二处确定复现，保留原`batches`栈。
- `browser-first.log`、`browser-corrected-tile-size.log`：真实20层准备失败。测试声明尺寸起初为16，核对PNG真实2×2并修正后仍复现，排除该夹具差异为根因。
- `browser-color-retirement-fix.log`、`browser-publication-gap-stack.log`：只修第一处后第二处真实失败和完整原生帧栈。
- `unit-publication-fix.log`、`strict-publication-fix.log`、`build-publication-fix.log`、`browser-physical-camera.log`：最终单元/strict/构建/组合通过。

全局固定清单见`artifacts/migration/temporalEnvironment/regressionPlan.json`，98个现有脚本串行执行、无自动重试，所有日志/实际结果保存。原画质两条HDR、原22+12数值、99组中其他GPU/资源/模型/影像/相机/大气/HDR/MRT/历史/公开API门禁均通过。本次单独复用的组合门禁已验证源码与测试输出全SHA相同。前序失败没有被重跑覆盖。

准确源码、结果SHA、全局身份检查及回滚差异见`artifacts/migration/temporalEnvironment/checkpoint/provenance.json`；原始产品/复现测试源码另存`preFix/manifest.json`。

## 未完成

Clock主线程tick/stop反馈与回调重入、公开loadTimeRatio接口仍须迁移/验收。随后为主显示器实际物理分辨率20层初始化/完全就绪静止/移动加载性能、CPU/GPU/内存/GC/对象创建与长尾，以及14模块逐项总审计。99功能门禁不代替性能或完整首版验收。129层仍停止；没有本阶段FPS、GPU负载、GC频率或长停顿消失的结论。
