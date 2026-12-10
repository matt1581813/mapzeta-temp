# 影像修复后当前源码的独立 SDK/core 分发

日期：2026-11-02。状态：M14.4当前源码分发缺口关闭；仅内部项目/团队配对安装包，没有公开发布。M14.3/M14.5性能仍未验收完成。

## 实际执行

命令：`node tools/runDistributionAcceptance.mjs tools/imageryRestoreDistributionConfig.json`。冻结计划、主机日志和单次runner预算保存在`artifacts/migration/imageryRestoreDistribution/`。入口整卡GPU为8%；本轮只有一次runner/一个browser，没有重试。

结果：`artifacts/migration/imageryRestoreDistribution/2026-11-01T18-49-58-489Z/results.json`，状态passed。基线为`imageryCompositionRestore/checkpoint/sourceSnapshot/manifest.json`；492产品/core字节前后完全一致，未改产品源码、主线程/Worker分工、帧循环、Shader或安装协议。

- 全新staging普通三入口、chunks、声明、28份XYS、NOTICE及许可证构建。
- 实际npm pack、SDK全部119份输出及2份包元数据/README、core259份文件；SDK无漏包。
- 全新消费目录离线安装，锁文件integrity/version与两tgz相同，安装文件SHA与构建/来源一致。
- strict公开类型、skipLibCheck=false；Node及独立浏览器math所有依赖从消费目录解析，无父workspace兜底。
- 安装包实际默认Scene/Resource Worker、OffscreenCanvas、Worker rAF和submit；静止真实提交71→101。
- 独立core的Matrix4构造器与SDK不同，真实模型创建/5米平移/矩阵恢复/resize正确；192×192初始与恢复PNG完全相同，160×128 resize仍有真实模型像素。
- 真实包内XYS请求ready/zero-eop，不宣称观测EOP或轨道传播验收。
- 模型相关GPU buffers/textures/models/draws均0；两个真实Worker在browser.close前正常关闭，页面/WebGPU/HTTP错误0。资源账本不是所有原生GPU对象总数。

## 配对包

使用`artifacts/migration/imageryRestoreDistribution/releaseManifest.json`中通过的配对，不混用历史SDK与当前计算包。实际新包位于：

`artifacts/releases/mapzeta/2026-11-01T18-49-58-489Z/`

| 包 | 版本 | 字节 | SHA256 |
| --- | --- | ---: | --- |
| mapzeta | 0.1.0 | 2475004 | 13f0bb5c88559887f8e7c3f343d57a62c884d5e5c589df1179739de4fcbc8ec8 |
| @cesium/core | 0.1.0-mapzeta.3 | 1369888 | 36d8dbcdcfed1aa9c7ae390bee4c19619b7f5411787f89ea0e5e33b06ac4f2ee |

本地派生core内容未变，tgz与前一验收相同；SDK包含已验收的FP16累积、raw管线引用及纯影像消费者调度修正。私有包仍沿项目0.1.0版本，使用本轮路径、SHA及npm integrity区分，不能只靠版本字符串选择旧归档。

部署须同时安装两tgz，保留`dist/mapzeta.js`、`chunks/`、`workers/`、`assets/`相对关系并通过HTTP提供；显式变更位置时使用既有workerBaseUrl和xysFileUrlTemplate。许可证/NOTICE随包交付，保留既有内部授权范围。

## Worker边界与验证范围

实际安装包构建图：main19/0render/0resource；Scene0main/194render/0resource；Resource0main/0render/8resource。Scene独占场景/相机/LOD/GPU/Shader/HDR-TAA/native rAF/submit，Resource专用端口直连；主线程只负责API/DOM/输入/配置/生命周期。

192×192是原独立分发功能夹具，不采FPS/GC/整卡负载，也不代替主屏性能。1761CPU、四环境strict、四受影响native、纯影像Clock及原100恢复均为同一产品源码的已执行前置证据；本轮未重复全部CPU/113组功能测试。月面图像只核验随render资产交付，不声称本轮重做月面像素门禁。

原20/native/uniform96/100长测、所有结束的影像probe/红绿预算及129层不重跑。旧100层移动166.10FPS/GPU98.70%/最大92.4ms仍是未通过历史结果，不能用分发通过覆盖。

## 留存与回滚

新releaseManifest、完整staged build元数据、包清单、安装锁、SHA、类型/Node日志、HTTP请求及PNG独立留存。旧`distributionAcceptance/releaseManifest.json`和旧tgz均未覆盖，作为修复前历史。回滚部署可选择该历史配对，但会失去本轮三项产品修正；先保护用户后续修改。没有回滚、删除、提交、推送或公开发布。
