# 八相位投影抖动计算与帧装配验收

2026-10-30。基于历史所有者3211文件检查点继续。**1518/1518 Node、core独立构建及四环境strict、普通三入口433输入、Scene20/Resource9；74组浏览器门禁全部在当前候选重新执行通过。** 新计算包真实pack→新锁→fresh npm ci→strict consumer通过，官方188文件逐项SHA不变。

## 计算与执行分工

| 位置 | 实际功能 |
| --- | --- |
| `packages/cesiumCore/src/projection/ProjectionJitter.ts` | 原固定8相位Halton(2,3)、像素/UV偏移、clip矩阵左乘和逆矩阵右乘；原Matrix4、Float64、固定工作区 |
| `packages/cesiumCore/src/index.ts` | 直接导出计算类，保持原188文件及数学构造器身份 |
| `src/render/features/temporalReconstruction/TemporalJitter.ts` | 同步装配private FrameView，借实际Camera位置/high-low/view矩阵，持有私有raster投影与VP/逆矩阵 |
| `src/index.ts` | 主线程可直接使用相同计算类，提供数学API；没有提前开放TAA渲染模式 |

本地包版本为**0.1.0-mapzeta.3**，仍基于官方0.1.0，private且未发布npm。计算代码不依赖DOM/Worker/GPU、Scene调度或IO。所有抖动矩阵运算在core中完成；Scene只装配本帧借用和执行提交后相位策略。

相位计算不推进序列，成功提交方才调用commit/advance；discard重复原相位，显式reset回到0。公开Camera、unjittered剔除/拾取矩阵不被修改。结果是固定工作区借用，历史必须由已验收TemporalHistory复制其实际数值，不能持有下一帧会变化的FrameView。

没有新增GPU资源、物理pass、RPC、timer、JSON视角key、逐帧配置/矩阵结构校验或generic inverse。创建时一次准入正整数像素尺寸；矩阵运算直接消费已准备输入。数学`prepare`的base矩阵不得与其内部输出别名；独立`applyToClipMatrix`和`applyToInverseClipMatrix`明确支持调用方自有或原地结果。

## 原测试和真实消费者

原`SceneWebGPUTemporalJitterSpec`四项全部移植：

1. 透视8相位公开projection不变、private projection×inverse在**1e-12**内、UV偏移保留原12位门限。
2. 正交同样门限。
3. discard不进相位、输出/数组复用、commit改变相位、reset精确恢复。
4. 真实Atmosphere capture察觉借用inverseProjection变化；真实Camera移动后保留旧捕获，ECEF X由0到1000。

另7项包括独立执行冻结原算法产生的8相位精确Float64参照、正/逆clip对独立Matrix4乘法及原地别名、创建尺寸、原构造器/工作区、完整帧矩阵与Camera半值不变。新增世界VP逆检查单列1e-9，处理带700万米平移的矩阵乘法消减；原单独投影1e-12门限没有放宽。

`npm run test:temporalJitter`通过实际主线程、DedicatedWorker和已构建主入口的公开数学API执行。两种投影各8相位在两个真实执行环境完整数值相同；原像素/UV逐值精确相同。最大projection逆残差分别为**4.336808689942018e-19**、**2.168404344971009e-19**。Camera位置/高低位、公开矩阵和输出容器身份保持。该计算消费者不初始化渲染器，不能计为普通TAA画质或GPU性能通过。

## 包与来源

原Jitter源/spec/support及SHA在`artifacts/migration/temporalJitter/reference/manifest.json`。`generateReference.mjs`仅将冻结原数学类的Matrix4导入改到同一官方构造器，重现并核对全部8相位JSON的完整SHA；没有旧Scene/renderer执行后端。缺core导出/缺FrameView装配的先行失败保留在`core-before.log`和`frame-before.log`。

独立安装归档为`package/cesium-core-0.1.0-mapzeta.3.tgz`，SHA256 **36d8dbcdcfed1aa9c7ae390bee4c19619b7f5411787f89ea0e5e33b06ac4f2ee**，259文件。全新consumer实际解析独立安装路径，验证8相位、原Matrix4身份和原精确XYS；新数学构造/结果/方法及原天文接口的strict类型消费通过。没有在旧node_modules上运行npm ci或手改生成文件。

完整记录在`artifacts/migration/temporalJitter/`：`unit-final.log`、`typecheck-final.log`、`build-final.log`、`packageAcceptance/results.json`、`regressions/results.json`。最终双环境结果为`browser/2026-10-30T15-29-32-319Z/results.json`；74组当前候选回归包括原双HDR/地球/模型/GBuffer/MRT/历史/参考系。新版核心源、锁、库产物和普通三入口属于同一候选。

## 当前边界

这是完整TAA所需的独立数学与帧装配前置，**普通Scene尚未使用这个private view**。新class没有因此声称普通motion/reactive或resolve可用，也没有修改默认Off语义、画质或帧管理。

下一项接真正地形/模型三输出(color、motion、surface)、内容/几何/显隐代际与提交后刚体姿态，再接原resolve和两条HDR。继续原22组GPU数值、双刚体/部分反遮挡、切镜/显隐/曝光/profile/resize/提交失败恢复及主屏20层加载/完全就绪静止/移动性能。129层停止，完整14模块继续。

[检查点](../../artifacts/migration/temporalJitter/checkpoint/provenance.json)保存源码、参考、所有结果、差异和回滚方式。未替换旧正式Worker，未创建代理，未提交/推送或发布npm，未删除文件。
