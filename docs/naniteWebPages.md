# Web 多簇与跨块安装：功能结果及验收缺口

**后续更新：** [float32像素门禁已关闭](naniteWebPixelF32.md)。独立一组复测的三个视角像素差均0，候选GPU回读及三个候选PNG与旧组完全一致。本页保留此前失败和当时的验收边界，不覆盖原记录。

**根覆盖后续修复（2026-11-13）：** [运行时LOD基础](naniteRuntimeLod.md)查明本页记录的mesh90根cut1069三角包含未完整跨页组的9簇。现在同时要求ROOT_GROUP+ROOT_LEAF，正确固定根cut为8簇/504三角；新独立有限GPU验收通过，完整cut仍3500三角/三视角像素差0。本页1069及较早ROOT_LEAF描述为历史失败，不再是当前行为。

2026-11-13。**多簇、同页/跨页引用、真实Range及固定root/full cut已实现；数值、拓扑、出帧和正常销毁通过。严格像素门禁仍有两像素失败，不算整阶段全绿。** 尚未替换正式Worker，未接动态LOD、驻留淘汰、玻璃、HDR/TAA或九段240 FPS。

## 实现与文件

| 边界 | 文件 | 职责 |
| --- | --- | --- |
| shared | `src/shared/nanite/NativeGeometry.ts` | 请求/结果类型、64字cluster ABI、闭包/Range/依赖入口校验 |
| Resource | `src/resource/loaders/nanite/loadNativeGeometry.ts` | 单一既有请求额度内顺序读取根块和所需Range；任一失败不发布半包 |
| Resource | `src/resource/loaders/nanite/loadNativeRoot.ts` | 共享有界meshopt解码、严格200/206与Content-Range、SHA/CRC；保留旧单簇入口 |
| Resource | `src/resource/loaders/nanite/readNativeGeometryPages.ts` | SOA多簇元数据、字节边界、引用地址图、固定cut；不CPU解码位置/法线/三角strip |
| Scene | `src/render/features/virtualGeometry/NativeRootGeometry.ts` | `createPages()`一次准备提交，持有实际GPU输出 |
| Scene | `.../shaders/nativePageDecode.wgsl` | 新旧消费者共享的字节/delta/strip解码，不复制两套算法 |
| Scene | `.../shaders/nativePageInstall.wgsl` | 第一阶段独立顶点/索引；第二阶段复制已消解引用的位置/法线 |
| Scene | `src/render/features/virtualGeometry/NativeRootPrimitive.ts` | 原有静态不透明程序、high/low、Reverse-Z和forwardOpaque，不新增帧驱动 |

Resource协议14；正式构建时三个入口需一起生成。本次没有写`dist`或替换正式Worker，旧`loadNativeRoot()`仍明确限制单簇；新入口为`ResourceClient.loadNativeGeometry()`。

请求含`root`完整块、`details`独立Range（编码偏移/长度、容器大小、原生与填充长度、SHA/CRC、页依赖）、资源总`pageCount`和固定`cut`。一个根页、最多15细节页/512簇、8MiB解码数据、32MiB输出。单个工作按同源服务器额度串行读取；不是绕过现有调度开启一批额外HTTP。`full`要求全部资源页，不能将缺页视为完整成功。

当前消费者是常量单材质Unlit不透明测试路径；没有UV/切线/蒙皮/曲线/体素的完整材质解码。不能据此宣称通用Nanite材质渲染完成。

## 必要的行为

1. **安装不等于绘制。** 多簇中同时有粗细LOD；安装所有被引用的数据，索引只输出当前固定cut。root cut只选择实际根页的ROOT_LEAF；细节页即使携带bit1，也不能混入粗cut。该可达错误已修复并加CPU回归。
2. **引用不是额外CPU构网。** Resource只解引用地址图、拒绝缺页/越界/循环；位置、八面体法线和三角strip仍在GPU处理。所有引用终点消解为独立顶点，使第二阶段不会读同一pass尚在写入的引用结果。
3. **不假设页对齐。** 本样本细节fixup实际225字节；共享GPU读取支持不对齐dword，范围在所属原生页入口校验。
4. **两次compute属于一次安装。** 一个原有准备encoder/submit包含独立/引用两个真实pass，仍归`resource.upload`准备角色。后续帧没有重复compute、资源创建或GPU完成等待；沿用既有Worker rAF和正常呈现。
5. **单位和精度明确。** 原生位置按UE厘米量化后转米，Scene模型矩阵采用ECEF high/low；不使用RTC或log深度。

## 实际样本与结果

| 样本 | 安装簇/页 | 当前绘制三角 | 引用顶点 | 数值/画面 |
| --- | --- | --- | --- | --- |
| mesh93旧路径 | 1/1 | 32 | 0 | 原数值回归通过；三视角像素差0 |
| mesh96根cut | 3/1 | 132 | 148 | 只画两个细簇；有向拓扑通过，三视角像素差0 |
| mesh90根cut | 23/1 | 1069 | 1833 | 真实出图/移动/恢复/销毁通过；没有独立的粗LOD画面oracle，不能把自比较差0当成该证明 |
| mesh90完整cut | 84/2 | 3500 | 5619，其中跨页1702 | 原始GLB数值/有向拓扑通过；侧面像素差0，正面/恢复各有2个边界像素超过2级阈值 |

mesh96最大位置误差`6.4086914e-6 m`。mesh90完整cut安装15,797顶点，其中当前绘制使用7,080顶点；原GLB对照最大位置误差`0.00012508392334 m`、法线最小dot`0.99997913915`，3,500有向三角全部匹配。安装包含父级顶点及簇边界重复顶点，不应以15,797与原始6,984顶点直接判定重复绘制。

实际GPU回读审计：全部5,619个引用顶点的位置/法线与终点一致，含1,702跨页引用，差异分量0。原始字节116,329；实际只下载根18,919与细节63,668字节，共82,587字节。细节严格请求`bytes=159175613-159239280`；没有下载整个容器到Node或浏览器内存。

最后一组七个Scene/Resource实例均各完成32个稳定新帧；窗口内新增buffer=0、重复compute=0、完成等待=0。每个实例移动/恢复后显式销毁，buffer/texture/registry/request全部0、Resource Worker真实关闭、WebGPU错误0。物理显示模式2560×1440/240Hz，drawing buffer和PNG均2560×1440；这不是FPS或长尾性能验收。

## 两个oracle问题：不修改候选来迎合对照

**Fallback不等于原始Nanite输入。** 首次跨块比较在顶点8946失败。该坐标与原生字节按UE公式解码一致，但最近fallback顶点相差约3.33cm。原始导入GLB中存在对应顶点；改用原GLB后全体有向三角匹配。UE构建器的fallback有独立重建/简化路径，导入脚本未固定其相关精度；默认FallbackRelativeError=1只是源码默认，未读取运行时资产设置，不能把默认值写成该资产实测值。三角数相同也不能证明fallback顶点相同。

原始GLB的读取只取指定mesh/accessor，保留JSON及各字节区间SHA，不将整个GLB读入Node内存。坐标遵守UE `GLTFCore/Private/GLTF/ConversionUtilities.h`的`(x,z,y)`和米转厘米。源码/独立oracle位置仍采用原误差界`0.00063m`、法线dot`0.999`，没有放宽。

**参考分支单位换算精度不同。** 最后一轮正面/恢复各2个边界像素相反，最大通道差222，原像素门禁保留failed。参考分支原为double乘`0.01`后转float；GPU为float乘`0.01f`。存量GPU回读证明：按前者计算，7,080个使用顶点均非位级一致；按shader的float32运算，7,080顶点以及全部有向三角位级一致。参考分支已修正，但**修正后的像素门禁未再运行**；位级几何审计不能冒充新的原生截图结果。

## 验证、失败与后续

- 47项受影响CPU测试通过；四个完整TS项目及新模块/测试的独立严格TS通过。
- 真实HTTP/Range、错误200/Content-Range拒绝、未完成Range取消后重访、缺依赖/错误引用、发送端数组detach通过。
- 三入口隔离另存元数据；正式资源与旧UE工程只读，不创建Git、不提交/推送。
- 准备目录attempt1在浏览器启动前因raw/encoded文件名混用失败；attempt2为WGSL保留字失败；attempt3为fallback oracle失败；attempt4为最后一次实际GPU运行。**共三次真实浏览器运行，有限预算TERMINAL，不继续追加。** 所有失败保留。
- 初始CPU测试误以为同页引用只指向粗簇，实际也可指向细簇独立顶点；改为对原始reference bitmask核对。HTTP fixture未知字段错误曾泄漏fixture服务器，已保留日志并关闭本任务两个进程，随后47项测试正常退出。
- 未进行GPU设备丢失/编译中取消的独立故障注入，未做240FPS、长尾或完整03/九段测试。

证据：`D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-web-native-pages/`，包括原计划与更新、原始失败、attempt4的完整PNG/GPU回读/源身份、`source-oracle-audit.json`、`saved-pixel-audit.json`、`float-precision-audit.json`和`reference-copy-audit.json`。

执行入口为`tools/nanite/interop/runWebNativePages.mjs`与`webNativePagesConfig.json`；原预算已关闭，脚本会拒绝重复启动。下一步先在独立有限门禁中确认已修正的float32像素对照，然后才接真实LOD选择/原子cut发布、按需驻留与淘汰。不能把本阶段当成完整流式系统。
