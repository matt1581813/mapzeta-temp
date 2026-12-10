# 日月大气透射验收

日期：2026-10-30，北京时间。前置完整检查点：`celestialIntegration/checkpoint/sourceSnapshot/manifest.json`（1245份SHA）。本项将原日月透射接入普通环境，不计整个模块11、独立HDR或首版完成。

## 实际实现

`render/features/environment/atmosphere/AtmosphereCelestialTransmissionPass.ts` 使用原512字节参数、真实View保留的T纹理和原 `atm_lightT` 数学，在**一个物理MRT pass**中独立输出太阳和月亮两个FP16纹理。输入/输出不重叠，原各自RGB只乘透射，alpha不改变；不重复乘照度、相位或预曝光。

`AtmosphereViewRenderer` 给同record消费者借用真实 `transmittance` 和稳定 `parameterValues`，不增加lease、RPC或native等待。该借用随原view保活，消费者必须先退休；resize/配置候选取消均依照这个顺序。`NaturalEnvironment` 在同一原encoder中依次执行surface/depth、raw body、transmission、兼容composite，仍一次实际submit。AtmosphereComposite绑定透射后的层；无大气或无日月实例时不创建此消费者/输出。

尺寸相关两个输出与固定bindings在record准备期创建，全部依赖成功后才采用。按实际view变化更新参数；稳定帧复用纹理/view/group/UBO和CPU容器，不检查稳定配置、不创建字符串key。正常body可见时此项每帧新增一个必要的一次性render pass encoder，不复用已结束encoder。

当原body owner证明两输入都是完整透明黑时，输出也严格为零：未知/脏输出只进行一次双附件clear，**该clear被实际submit接受后**才允许后续跳过空透射pass。提交被丢弃时不能提前记零；从零出发但draw被丢弃也不能撤销真实零知识。缓存的是两个已证明为零的功能层，Scene仍持续生成和提交新帧。

输出attachment view仅在同步encode期间借用，成功/失败finally均清除；未准备/已销毁调用保留原错误语义。prepare失败销毁部分资源，取消后的真实原生group迟到仍会被释放，不能因已destroyed而提前跳过迟到清理。

## 原测试与对照

来源冻结为 `artifacts/migration/celestialTransmission/reference/manifest.json`，10份正式源/原测试。`materializeShaders.mjs` 从原模板生成paired=true产品WGSL，以及paired=false独立测试WGSL；只把固定顶点buffer换成等价vertex_index三角形，不导入旧引擎。

普通Viewer/Scene实际生成raw Sun/Moon和T；测试在**同一次真实Scene提交**中，额外用两个原单输出pass计算参考，再复制raw、candidate、reference共6张真实FP16纹理。没有替换产品组件、没有人工画太阳/月亮，也没有额外submit。

| 验证 | 结果/断言 |
| --- | --- |
| 太阳、月球真实大气视角 | 各有实际覆盖与RGB衰减；candidate/reference所有294912个half字相同 |
| 两体alpha | 每场景73728个alpha half逐bit保持；非负RGB不增加 |
| 原single与paired | 参考2个pass、产品1个MRT；同一原Scene serial/submit均只增加1 |
| 真空、大气外 | 原输入与透射输出所有RGB保持，衰减通道为0 |
| 未准备/已销毁/编译失败 | 原错误保持；所有输出view释放，准备失败owner退休，原资源账本不变 |
| 编码失败 | 部分Scene不提交；恢复后的6张FP16 SHA与失败前相同 |
| 部分目标view失败 | 真实parent已创建后view失败，部分owner退休，资源数恢复 |
| 原生group迟到取消 | 新raw身份触发真实native group，扣留后取消，迟到结果释放，最终资源数恢复 |
| 零内容提交语义 | 丢弃clear后下一帧重做；接受后不重做；丢弃draw后仍可复用真实零；恢复可见时正常MRT |
| 稳定真实帧 | 至少24帧texture/view/group/buffer/writeBuffer不增长；无额外提交 |
| 退出 | GPU textures/buffers/registry为0，请求、远程/本地工作、共享和额度归0，非预期错误0 |

原两项transmission lifetime规格通过以上真实硬件等价门禁保留。原普通日月集成中的resize/取消、模型/地球遮挡、投影恢复、0lux和失败后输入同时回归。原大气768项采样比较、原日月14视图/裁剪和太阳mask等继续保留。

新增空内容门禁曾实际捕获每帧重复空透射pass，失败见`native-zero-before.log`；现在只有真实已提交的零证明才跳过。首轮构造器参数名错误、缺实现/模块和TypeScript失败也保留，不改门限消除失败。

## 代码与交付

Node1409/1409、四环境strict；普通三入口195输入，Scene16/Resource9无需新协议字段。Pass词汇表现在准确记录已接入的medium/view、celestialDraw和双透射，保留原31种语义身份、读写和physicalGroup；没有新增语义类别，HDR/display仍partial，TAA/GI等仍planned。

命令：`npm test`、`npm run typecheck`、`npm run build`、`npm run test:celestialTransmission`，再执行当前身份的受影响浏览器门禁。完整浏览器计数、源码/产物身份、保留失败与回滚步骤以本项`checkpoint/provenance.json`为准。没有改旧工程或替换旧正式Worker。

下一项为原solarBloom；独立后处理/双HDR、完整MRT/motion、TAA及实际主屏20层性能继续。EOP/XYS高精度数据仍未加载。此小画布测试不报告FPS、p95/p99、CPU/GPU、显存、GC或长期卡顿结论；129层测试继续停止。
