# 绘制绑定准备验收

日期：2026-10-28，北京时间。模块 5 的绑定准备切片通过；普通模型/地球绘制、完整 Shader interface 与首版整体仍未完成。

## 产品文件与调用边界

- `src/render/gpu/shaders/DrawBindingCompiler.ts`：固定四组 ABI 与语义关联、uniform Schema 关联、资源范围准入、空组租约、每个 drawable 的准备/释放，以及同步数值写入与绑定。
- `src/render/gpu/UniformPageSet.ts`：增加只读 `owner/blockSize`，供准备时关联真实页所有者和 CPU ABI。未改页上传/回收算法。

`DrawBindingCompiler.create(backend, {groups, optionalResourceSemantics?})` 一次接收四组 `{layout, bindings}`。layout 必须是现有缓存产生的原始记录；binding 用 `{binding,name,packer?,uniformLayoutReference?}` 关联语义。uniform 的完整 hash 在此关联，不再每 draw 重做。

`compiler.prepare({uniforms,resources,defaultResources?,label?})` 接收 drawable：uniform 源为 `{pages,slot,values}`，其他资源为 `{resource,staticOffset?,staticSize?,dynamicOffset?}`。只有显式批准的可选语义才用默认资源。返回稳定的 `records/bindGroups`、`writeUniforms()` 和 `setBindGroups(pass)`。后两者不哈希、序列化、克隆或扫描源结构。

`values` 是 Scene Worker 内已准入、固定容器的私有数据：更新 scalar 属性/数组元素，换容器或 Schema 时重新准备。未知用户配置仍先走入口验证。slot 和 pages 由调用方持有/释放，编译器只持有绑定租约，销毁不会私自回收调用方地址。FrameTransaction 继续负责真实上传、提交/取消和页退休。

## 原 16 项测试的适配

原来源及测试 SHA、逐项对应见 [provenance](../../artifacts/migration/drawBindings/provenance.json)。这是 **16 项原行为的适配对应 + 6 项补充**，不是把旧 Jasmine 文件逐字执行：

| 原行为 | 新验收及明确差异 |
| --- | --- |
| 空组持有、并发去重、clear 后重取 | 三项分别保留。同描述的空布局现在经实际布局缓存归为一个原始身份；两次 prepare 的 getOrCreate 总数为 3，原 mock 四个不同空 layout key 时为 5。只持有一个空组租约，destroy 后引用归零 |
| 冻结布局捕获、可变记录、accessor slot | 三项用原始布局身份替代任意 layout/digest 数据；对象副本直接拒绝，accessor 不执行。编译器只创建一次固定布局存储，不再建立捕获缓存树 |
| 已退休资源不能因布局命中复活 | prepare 和已准备 set 的实际编码都拒绝退休资源 |
| 两个 uniform 值/动态偏移 | 保留 3.5/4.5、偏移 0/256 和同组身份。调用方显式分配两个稳定槽位，已有页将两段值合为一次 272 字节上传，替代旧两次 16 字节上传 |
| 自动 view 数值 | 保留 `MZ_view` 单位矩阵首项为 1 和偏移 0；改为显式稳定数字容器，用 core `Matrix4.pack` 填入。旧 AutomaticUniformRegistry 和任意 uniformMap 回调没有移入核心；不声称旧 shell 行为已通过 |
| 缺失 uniform/资源、显式可选默认 | 分别保留；缺项不能由隐式默认值填充 |
| uniform ABI 不一致 | 在 create 的 Schema 关联阶段拒绝，先于 native 绑定创建 |
| storage dynamic alignment/range | 保留 4 字节错位拒绝、0 偏移通过、256+16 超过 64 字节拒绝；只在准备入口执行 |
| 设备/空组设备代次 | 分别保留；原始记录的实际 owner/generation 证明替代 caller 数据声明 |
| 真实 uniform 上传失败 | 由原 compile 中立即上传，改为既有帧事务上传。实际队列拒绝仍传播，取消后同值重试成功；不把 prepare 成功等同于已经上传/提交 |

新 6 项覆盖：稳定帧不调用 hash/metadata/JSON 准备；部分成功租约回滚；空组 acquisition 期间销毁；后组 await 时前组退休；同帧覆盖保护及 caller 槽位所有权；多 uniform 引用在首个 await 前全部捕获。

复查发现顺序 await 会让第二份外部引用在第一份 hash 等待期间被修改。先增加复现断言并保存失败，再将各独立引用的捕获同时启动，之后聚合等待；未增加逐帧校验。失败见 `association-capture-before-fix.log`。

资源/设备/租约状态可能在 native await、clear、销毁或逻辑退休后真实改变。因此准备完成时检查跨组存活、编码时读取可撤销 native 字段、页写入时保留已有事务/覆盖判断；这些是实际生命周期判断，不是重复检查稳定参数。

## 命令与真实结果

| 命令 | 结果 |
| --- | --- |
| `npm test` | 457/457；本项 22 项 |
| `npm run typecheck` | main/render/resource/tests 四种 strict 环境通过 |
| `npm run build` | 三个隔离入口、仍为 48 个普通可达源码；新组件尚未接入普通内容 |
| `npm run test:drawBindings` | 实际 NVIDIA/lovelace Worker/WebGPU 两帧读回通过 |
| uniformPages、uniformValueHistory、bindGroups、uniformPacking、uniformLayoutReference、pipelines、frameTransaction、普通框架 | 8 项受影响硬件/浏览器回归通过 |

[硬件结果](../../artifacts/migration/drawBindings/browser/2026-10-27T21-27-45-116Z/results.json)：两对象共享 uniform 与 storage BindGroup，uniform dynamic offsets `[0,256]`；准备期创建 3 个 native group，两帧中创建 0 个。数据依次为 `[3.5,7,4.5,1,4.5,9,5.5,1]`、`[5.5,11,6.5,1,6.5,13,7.5,1]`。命令数组身份不变；第二帧编码后、submit 前释放 draw 租约和逻辑 slot，既有命令仍正确执行。结尾原 owner 清理后 buffer/resource/binding 零，非预期错误零。

这是一组独立 compute 功能消费者，不是完整 glTF/render Scene，也没有全分辨率 FPS、GC 或长尾结论。旧 129 层测试未恢复。

## 剩余与回退

资源流送、实际 mesh/draw 编排、Shader interface 的内容依赖及后续业务模块继续按计划。普通 Worker 仍清屏，没有替换旧正式 Worker或创建代理。回退新增编译器/测试/注册及页的两个只读 getter，重新构建并运行原受影响门禁；如需移除文件遵守同盘安全回收。所有失败和旧证据保留。
