# Cesium高低位坐标与Reverse-Z约定修正

日期：2026-10-30。修正来源是用户明确要求维持Cesium式高低位坐标，并说明后续要计算卫星轨道。详细长期约束见[坐标精度约定](../coordinatePrecision.md)。本项是渲染坐标修正，不是轨道传播或精密惯性变换验收。

## 审计结论

- 深度已遵守：`ViewDepthState`生成透视无限远Reverse-Z和正交有限远Reverse-Z，实际depth32float清除0、greater/greater-equal；没有log深度。
- 坐标此前未完全遵守：地球和模型仅上传CPU计算的相机相对MVP/RTC，没有真实GPU high/low相减。旧地球Shader明确使用anchorHigh/Low及cameraHigh/Low；现有RTC测试通过不能证明这条合同已迁入。
- 最小旧模型原本使用CPU双精度MVP；本轮按用户统一约定也接入高低位世界平移，继续保持模型本地矩阵/ENU/镜像与CPU包围体语义。

## 实际修正

1. `encodePositionHighLow`采用固定core原`EncodedCartesian3`的65536固定点拆分。Camera复用两组vec4，只在真实位置版本改变时写入。内部消费已准入坐标，不逐帧调用公开Check或做归一化/克隆。
2. 地形、fill及影像UBO统一144字节：relative view-projection、color、anchorHigh/Low、cameraHigh/Low。anchor随真实发布更新；GPU先分别相减再相加，最后加入局部顶点。物理世界位置近似仅用于光照，不作为投影位置。
3. 模型UBO为208字节：保留局部线性MVP、颜色、relative view-projection、世界anchor/相机两组高低位。world平移和线性变换分离，不再把地球尺度平移塞入一个Float32 MVP。
4. 两种布局仍占原256字节对齐槽；没有新增顶点流、pass、submit、主线程RPC、帧定时器或稳定资源。Reverse-Z及深度重建算法未改动。
5. AGENTS、项目skill和架构文档已明确：RTC局部顶点是high/low路径的一部分，不能作为替代。CPU轨道/时间/矩阵继续Float64。

## 原始依据与失败保留

完整前置基线：`artifacts/migration/globeLighting/checkpoint/sourceSnapshot/manifest.json`，1639文件SHA。参考`reference/manifest.json`冻结core原`EncodedCartesian3.js`和旧正式sourceStore中的`GlobeSurfaceWGSL.js`。

保留新增测试开始时的缺失实现失败及首次测试失败。首次夹具错误地要求负零拆分重组后仍保持和输入相同符号，以及任意WGS84点的1mm差量都有0.1mm容差；独立执行原Cesium表明这两个断言并不成立。当前仍逐位比较原high/low，并按原可表示低位精度验证，不改任何历史核心门限。

原Cesium数值：6378137.12345米附近，1cm差量的GPU式高低位相减为0.009765625米，误差0.234375mm；1mm差量可量化为1.953125mm。固定点边界附近1mm误差约2nm。轨道计算不使用这些GPU近似数据回写CPU。

## 验证结果

- 1466／1466 Node，四环境strict，普通三入口240产品输入；Scene19／Resource9不变，因为本轮只改变内部GPU ABI，不改变跨Worker消息形状。
- 69组浏览器证据核验，59组本候选实际执行，10组按完整现存源码/输出SHA复用。逐组结果见对应checkpoint/provenance.json，不将复用说成重跑。
- 真实Viewer→Scene Worker→Resource Worker→WebGPU绘制，普通Box、原Cesium高低位数值、透视/正交和完整恢复通过。

| 场景 | 模型位移 | 期望屏幕位移 | 实际屏幕位移 |
| --- | --- | --- | --- |
| 地球尺度固定点边界 | 1mm | 1.28像素 | 1像素 |
| 地表地理位置 | 1cm | 5.12像素 | 5像素 |
| 500km高度 | 1cm | 5.12像素 | 5.5像素 |
| 35786km高度 | 1cm | 5.12像素 | 4.5像素 |

像素是实际截图质心，包含原高低位量化和像素离散误差，不是双精度轨道误差。完整高低位原值逐分量对照原Cesium。每例稳定至少24真实新submit，无新增稳定texture/view/group/buffer/pipeline/writeBuffer；退出前GPU textures/buffers/registry及请求所有者归零。

既有地球光照原八状态、20层三投影/兼容/Cesium/内部UE、实际迟到模型和fill、原子resize、故障及取消等69组回归通过。原地形几何/高度/LOD与填充绑定身份门限保留；没有恢复129层测试。

测试命令：`npm test`、`npm run typecheck`、`npm run build`、`npm run test:highLowPosition`，以及`node artifacts/migration/imageryPersistentCache/runRegressions.mjs artifacts/migration/highLowPosition/regressionConfig.json`。原始输出、每轮结果、源码/产物身份均保存在feature目录。

## 仍未完成

卫星轨道传播器、TLE/OMM输入、完整ICRF↔地固转换及EOP/XYS精密数据加载未实现，不能据本GPU门禁声称卫星轨道精度已验收。现有自然天体Simon1994/IAU/TEME近似显示不得代替这些能力。后续motion/TAA必须保存上一成功提交的高低位/线性变换，继续独立MRT、TAA与主屏20层性能迁移。

检查点保存在`artifacts/migration/highLowPosition/checkpoint/`，含完整SHA sourceStore、delta、provenance与回滚步骤。没有删除文件、创建代理、Git提交/推送，或修改旧正式Worker；发生回滚时先保护后续编辑并比较当前SHA。
