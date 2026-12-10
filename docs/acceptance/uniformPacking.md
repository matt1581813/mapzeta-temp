# 原生 WGSL uniform 布局与打包验收

日期：2026-10-28，北京时间。模块 5 的独立功能切片通过；DrawBindingCompiler、完整 Shader interface 和普通场景内容仍未通过。

## 文件与功能

代码在 `src/render/gpu/uniforms/`：

| 文件 | 职责 |
| --- | --- |
| `createUniformLayout.ts` | 一次捕获显式字段/类型；原生 scalar/vector/matrix、固定 array/struct 的 alignment、size、offset/stride，构建预算与冻结 metadata |
| `writeUniformValue.ts` | 新未知数据的同步校验与 little-endian 写入、准确错误路径、独立输出/存储边界；另有内部已准入标量写入 |
| `UniformPacker.ts` | Schema hash、设备 alignment 产生的 dynamic stride、完整打包与各自独立的增量事务 |
| `createPreparedUniformWriter.ts` | 固定私有 source/output 的准备与直接数值写入计划；稳定帧复用同一个字节视图 |

类型支持 f32/u32/i32、逻辑 bool→u32、vec2/3/4 的 f32/i32/u32、全部 9 种 mat2—4×2—4 f32、嵌套 fixed array/struct。保留 vec3 尾部可放 scalar、mat2 column stride=8、mat3 padding、uniform array element stride 至少 16 等原 native ABI。此处不是 GLSL/std140 打包，也不分配 GPU binding、buffer 或帧 arena。

完整打包和公共 patch 接收新未知值，校验形状、数值/整数范围、目标及固定存储；整个值树成功后才发布输出/提交。私有 commit 不借用输入或 caller output。每个 patch writer 的 workspace 独立，getter 中更新 sibling writer 不会串改数据；同一 workspace 递归更新在公共入口拒绝。commit/candidate 在工厂入口要求互不重叠。

`createPreparedWriter` 供内部已准入、固定身份的私有容器使用：初始数据与 source 属性检查一次，禁止 source getter/callback，容器/数组不得在之后替换、转移或改变形状。运行时只修改 scalar 属性/数组元素。`write()` 无 shape/range/metadata 检查、path/key 序列化或输出 view 创建；返回同一个私有 bytes。换容器或 Schema 时重新准备，未知用户输入继续走公共边界。不能把 TS 类型当作外部数据校验的替代。

## 测试先行及迁移适配

原来源为 `CesiumUniformLayoutPacker.js` 和 `CesiumUniformLayoutPackerSpec.js`，SHA 及正式 sourceStore 见 [provenance](../../artifacts/migration/uniformPacking/provenance.json)。先迁原 128 条断言与循环生成的 66 项测试，再迁实现；原 byte golden、偏移/stride、数值与错误路径/消息保持。缺实现、测试框架语法转换及 strict 类型失败均保留。

- Jasmine 比较/异常断言改为 Node assert，`objectContaining` 改为 partialDeepStrictEqual；spy 仅用于外部 Web Crypto，测试实际产品实现。
- 删除了对旧通用 key helper 的运行依赖；原 canonical Schema SHA golden `acb5c14e…497efd` 保留。Node SHA 校验独立 canonical JSON literal，产品实际 Web Crypto hash、并发/后续仅计算一次及逻辑 bool identity 断言保留。
- 类型分支增加明确的 TS narrowing，没有把产品类型改成 any 来绕过检查，也没有调整数值期望。
- 新增 8 项检查：固定帧 writer 不调用 Object metadata/Array shape 接口且复用输出、flat prefix/struct、source getter 拒绝、未知 getter 只读一次、同 writer 重入、workspace overlap、matrix/nested array、准备失败及 target 子视图原子性。

同 workspace 的公共入口状态判断用于防止实际可达的 getter 递归覆盖其候选事务；私有已准备帧 writer 不支持 callback，因此没有这项逐帧判断。未知值只做一遍检查/写入，不在 fast 写失败后再读取一次 getter 来重跑验证。

## 命令和实际结果

| 命令 | 结果 |
| --- | --- |
| `npm test` | 418/418；本项原 66 项 + 8 项补充 |
| `npm run typecheck` | 四种 strict TS 环境通过 |
| `npm run build` | 三个隔离入口、仍为 48 份普通构建可达源码；新 packing helpers 由独立硬件消费者构建使用，普通内容尚未接入 |
| `npm run test:uniformPacking` | NVIDIA/lovelace 真实 Worker WGSL ABI 读回通过 |
| uniform 页、uniform 值历史、BindGroup、pipeline、框架门禁 | 5 项受影响回归通过 |

硬件 [results.json](../../artifacts/migration/uniformPacking/browser/2026-10-27T20-58-43-089Z/results.json) 中 Shader 的 struct 独立写出，实际消费产品打包的 192 字节 uniform。字段偏移 `[0,8,24,32,44,48,96,112,120,128,160]`，含 mat2、vec3+scalar、mat3、整数、bool、padded array/struct。两帧分别正确读回矩阵对角值 `[11,15,19]`、`[31,35,39]` 和 bool `1→0`，其余字段保持；u32/i32 极值没有通过 f32 损失位。公共 incremental 与 prepared 初始字节一致，第二帧没有替换 output view。最终 buffer/resource/binding 计数零，非预期错误零。

## 剩余范围与回退

这是 8×8 功能消费者，没有完整场景 FPS、GC 或长尾性能结论。普通 Worker 仍清屏；DrawBindingCompiler、Shader interface、资源流送、glTF、地球/影像、大气、HDR、TAA 等仍按迁移计划推进。没有恢复 129 层、修改旧正式 Worker、创建代理或初始化 Git。

本项只新增产品 helpers、测试、工具与配置注册，没有替换之前产品文件的数值算法。回退相应注册及新增文件后重新构建、跑上一组门禁；如移除文件，遵守同盘安全回收规则。所有旧和失败证据保留。
