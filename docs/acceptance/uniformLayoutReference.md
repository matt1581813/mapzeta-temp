# Uniform 布局引用验收

日期：2026-10-28，北京时间。模块 5 的独立准备期组件通过；普通场景绘制和完整 DrawBindingCompiler 仍待迁入。

## 功能与接口

产品文件 `src/render/gpu/uniforms/createUniformLayoutReference.ts` 导出创建和验证函数。引用只含 `schemaVersion/addressSpace/alignment/blockSize/schemaHash`，无成员树、方法、GPU 资源或设备代次；它描述设备无关的 CPU ABI。实际设备动态偏移的对齐仍由设备/页所有者负责，不能把这里的 16 字节 block alignment 当作 dynamic alignment。

创建通过具体 `UniformPacker` 的原型方法使用已有冻结布局与缓存 SHA。验证在第一次 await 前捕获外部引用的精确五个 own enumerable data 字段，拒绝 accessor/隐藏/symbol/多余字段；先比较字节摘要，再等待完整 Schema hash。调用者在等待期间修改原对象不会更改返回的冻结快照。已由具体 Packer 保证的布局和 digest 不再通用扫描/重复验证。全部操作发生在准备入口，没有加入帧循环。

## 测试先行与结果

原来源、原测试 SHA、文件身份和命令结果见 [provenance](../../artifacts/migration/uniformLayoutReference/provenance.json)。先迁原 13 项测试及三种 DepthPlane 字段夹具，保留缺实现失败，再迁实现。

- 原 13 项：80/112/128 字节布局、原 frame SHA golden、不可变/可复制、完整字段顺序 hash、8 种错误字段、getter 不执行、duck Packer 不执行、仅一次原生 digest。
- 新增 4 项：await 前快照、摘要不一致先于 hash 拒绝、额外/隐藏/symbol/缺失/继承字段、忽略可执行实例覆盖。
- `npm test`：435/435；四种 strict TS 环境、普通构建通过。普通构建仍为 48 个可达源码输入，尚未接入内容绘制。
- `npm run test:uniformLayoutReference`：[真实结果](../../artifacts/migration/uniformLayoutReference/browser/2026-10-27T21-13-25-981Z/results.json)。NVIDIA/lovelace 上用产品引用产生 uniform 页和 minBindingSize，独立 WGSL 读取三种原结构，12 个数值为 `[1,4,5,7,9,12,17,20,21,24,25,28]`；CPU structuredClone 重新验证和 Worker 消息交接保持五字段内容，最终 buffer/resource/binding 为零，非预期错误零。
- 原 packing 与普通框架门禁回归通过。测试转换的 TS 错误及第一次 WGSL 使用保留字 `pass` 的失败均保留；修正夹具标识符为 `passData`，未改变布局和期望。

这是 8×8 功能检查，没有 FPS/GC/长尾性能结论；没有把独立 compute 作为原 DepthPlane 绘制验收。

## 剩余与回退

下一步迁 DrawBindingCompiler，串接 Schema、页、资源身份和 BindGroup；完整 Shader interface、内容和后续模块继续保持未完成。未改旧工程、帧调度及正式 Worker，未创建代理或 Git。回退本项新增产品/测试/注册并重新构建和跑原门禁即可；如移除文件仍走同盘安全回收。失败证据全部保留。
