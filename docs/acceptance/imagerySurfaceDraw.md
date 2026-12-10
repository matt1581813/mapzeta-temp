# 影像数组地表 GPU 绘制消费者验收

日期：2026-10-29，北京时间。模块 10 的真实 GPU 绘制消费者切片通过，普通影像 layer/source/地球所有者仍待接入。

## 已实现

`src/render/globe/imagery/ImagerySurfaceDraw.ts` 消费同 Scene 的 Backend、数组池、已发布地形的 positions/indices/MVP、原网格 UV/Mercator T 和层序 association。它不另建 device、Worker、帧循环或提交队列。

- `create(backend,pool)` 准备静态 Shader/layout/pipeline、MVP 页和同一 depth owner。
- `stage(input)` 用于现有资源准备窗口：一次上传 UV/T，按原顺序将 association 分成最多两页、最多 256 项的批次，保留数组租约。caller 持有 source/几何直到消费结束。
- `prepare(receipt)` 等待实际数组复制及缓存绑定全部就绪，之后原子发布 `commands`。准备不等待 GPU idle，也不生成 Scene 帧。失败或提前 release 不发布部分列表。
- 一个瓦片的全部批次共用一个 MVP writer/slot；稳定帧仅执行原页 writer 和已准备的绑定。UV 上传后不保留完整 CPU mesh，也不另存整份 image/mapping 列表；批次仅保留 source 序列、layer ID 和实际参数前缀。
- GPU 材质 uniform 容量为 256，12,320 字节，符合 WebGPU 保证的 uniform 绑定容量；CPU 仅生成实际的三份 vec4 前缀和 count header，未写的 GPU 区域依靠原生零初始化。`setAlpha` 只在属性变更时写匹配行的 4 字节，不重建绑定；相同 float32 值不写。
- 第三物理页或第 257 项开始下一批；每个 image 仍只有自己的一个 residency，不复制到额外页。单页批次的第二对绑定复用第一页，不分配占位纹理。
- `release/destroy` 退休自身 UV/material/slot/binding/program，原 source/地形/pool 继续由 caller 持有。实际 native 验证等待期间发生释放时，晚到结果被释放，或由已有 cache 报告 `binding-stale`。

`IndexedDraw` 增加可选的 `coordinates` 流，Backend 在现有 surface render pass 中绑定 slot 1。未使用影像的原模型/地球命令维持原路径。没有新增物理 pass、空 pass executor、逐帧配置校验、JSON key、main RPC、补帧 timer 或产品 GPU-idle 等待。

## 原 Shader/行为与适配边界

正式源码中 GlobeSurfaceWGSL、Consumer、Program 和原 Consumer/Program specs 已冻结。实际调用原 WGSL generator，保存 256 项、native/hasT/array、legacy 分支的完整 material Shader 和 `evaluateGlobeImagery`。新 fragment **逐字包含该 evaluation body**，保留坐标 clamp、UV mask、原层序 sampleAndBlend 和零 alpha 分母处理。

原 Consumer 的 flat-prefix、ordered/repeated source、稳定帧不做选择 lookup、资源失效和 late binding 等行为在真实 Backend/registry/cache/compiler 上适配；Node 只替换外部 native device/context。并未把完整原 Consumer/Program 规格全部宣称迁完，旧 ECEF uniform snapshot、MRT/temporal、光照、完整场景 publication 仍随其消费者继续迁移。

几何投影复用当前已验收的 MapZeta Surface MVP。此版本是 legacy 颜色消费者：每批 initialColor 为透明黑，原 Shader 算出 straight color 后，仅在 fragment 出口乘 alpha；现有地形 base color 已在同一附件，硬件使用 premultiplied source-over。覆盖比较使用 Reverse-Z greater-equal、影像不写 depth。后续 HDR/MRT 不据此自动宣称完成。

## 实际验证

| 项目 | 结果 |
| --- | --- |
| 新 Node 行为 | **11/11**：原 Shader body、flat prefix/第三页、alpha 单字更新、UV/T 所有权、native binding 释放、caller 生命周期、257 项重复来源、空列表、source 退休、destroy 等待与稳定帧无 lookup |
| 全套 Node | **1219/1219**，零失败、零跳过 |
| TypeScript | main/render/resource/tests 四环境 strict 通过 |
| 普通构建 | 三入口、118 产品输入，Scene v11 / Resource v9；consumer 尚未被普通入口引用 |
| 浏览器证据 | **38 组**；本轮执行 35，3 组按全部现存 source/output 身份复用 |
| 实际 GPU | NVIDIA Lovelace；真实 OffscreenCanvas、Worker rAF、FramePipeline/Backend queue.submit 和 compositor |
| 透明混合 | 红 0.5、绿 0.5 覆盖蓝底：`[64,128,64,255]`；更改绿 alpha=0：`[128,0,128,255]` |
| 第三页 | 实际两条 command、零 duplicate residency；第三层蓝 0.5 后为 `[32,64,160,255]` |
| 其他像素阶段 | 局部 UV 覆盖、geographic V、真实 mesh Mercator T 选择、零 alpha、移除后蓝底均通过 |
| 稳定资源 | 实际 **117 个完成帧**中 buffers=5、textures=7、bind-group create count=3 保持不变，command 列表身份不变 |
| 退出 | frame=277、submit=277；buffers/textures/registry 全零，零非预期 WebGPU/Worker/page 错误 |

浏览器 GPU fixture 使用真实纹理/网格输入检验这个实际消费者，没有用替代渲染器绘制期望图片。它不是普通地球页面，不证明真实 URL/layer 需求链已经接通。原 URL 下载/解码、数组/mipmap 和地理映射有各自已验收证据；这些依赖仍须在普通地球所有者上组合。

主要命令：`npm test`、`npm run typecheck`、`npm run build`、`npm run test:imagerySurfaceDraw`。批量受影响回归见 `artifacts/migration/imagerySurfaceDraw/runRegressions.mjs`；每次执行/复用理由及结果路径见该目录 regressionResults/identityPreflight。最终 GPU 结果在 `browser/2026-10-28T22-57-23-868Z/results.json`，9 阶段截图完整保留。单元原生 fixture 不作为画质或性能证据。

## 保留的失败

- 缺实现导致的 import 失败。
- 第一版 cleanup 误用了不存在的 compiler release 方法，strict 与 Node 失败；已改用真实 `PipelineCompiler.release`、`ShaderCompiler.release`，保留日志。
- 补全 native device fixture 原来漏掉的 `maxBufferSize`，没有改生产页预算。
- native binding 提前退休由原 cache 抛出明确的 `binding-stale`，测试原先错误匹配自定义文字；改为断言实际错误码并保留原失败，不改变产品错误语义或放宽生命周期断言。

## 仍须完成

普通 main 图层句柄/协议、Scene 图层/来源/图片所有者、真实 URL/共享缓存/取消、需求过期舍弃、预算内上传/重投影和 tile association 发布仍须接入；然后运行普通地球层序、显隐/移除、LOD/回退与加载收敛门禁。

尚未运行实际主屏分辨率的 20 层初始化、完全就绪静止/移动加载性能、GC/长尾或移动硬件 FPS。大气、双 HDR、TAA、其余完整模块与首版综合验收继续。129 层测试保持停止。旧工程只读，未删除文件、初始化 Git、提交推送或替换旧正式 Worker。
