# 稳定资源内根引用：实现与验收

后续：[完整03验收](naniteFull03Interop.md)已完成，197组件、449根引用及双视角均通过。本页保留最初小样的实现与一轮预算记录。

2026-11-12。**当前小样的规范化、meshopt 往返和 UE 实际安装门禁通过。**

本轮移除了已确认的四处运行时 GPU 根页引用。两份来自不同进程的原始导出，规范化后生成逐字节相同的原始包和 meshopt 包；UE 回读后四条引用均正确重定位，正面/侧面仍与已接受源基线逐像素相同。

范围仍是 03 同区域的 1 个 Nanite 网格和 2 个普通玻璃网格。其余原生布局仍依赖固定 UE 提交，不代表最终跨引擎共享格式或 Web 流送已经完成。

## 数据和安装路径

```text
UE 原生 v1 中间导出（只读）
  → canonicalizeNativeInterop：规范化根引用，输出 v2
  → packNativeInterop：所有几何与新增引用块均 meshopt 编码
  → UE transient 网格：入口校验 v2 与本地编号
  → UE 原有 root fixup：在层级上传前重定位到接收进程页池
  → 真实 Nanite/普通玻璃出图及一次安装结果核对
```

没有修改源模型、引擎或已注册的源资源。规范化发生在离线副本，保留原几何、已有量化、LOD、材质、双面、属性、索引顺序和内部树链接。

## 原型 v2 布局

- `prototypeVersion = 2`。
- `rootReferenceEncoding = "node-child-resource-page-cluster-u32le-v1"`。
- Nanite 网格行新增 `hierarchyRootReferences`，引用独立块，例如 `mesh2.hierarchyRootReferences`。
- 每条引用 16 字节、4 个 little-endian uint32，按 node / child 严格排序：

| 字节偏移 | 字段 | 含义 |
| --- | --- | --- |
| 0 | nodeIndex | 资源内 packed hierarchy 节点编号 |
| 4 | childIndex | 节点的子槽，当前固定 UE 布局为 0–3 |
| 8 | resourcePageIndex | 资源内根页编号，独立于实际 GPU 驻留位置 |
| 12 | startClusterIndex | 该页中的簇起始编号 |

原生 hierarchy 中对应 `ChildStartReference` 写成 `0xffffffff`。这是未安装的占位值；不是删掉簇，也不是把 GPU 地址直接减一个假定偏移。原有 root fixup 仍完整保留，由 UE 在层级上传前填写接收进程的实际地址。

转换器从固定 UE5.9 的真实 root fixup 解析这张表，不把前轮四个字节偏移写死进实现。它校验二进制范围、根页依赖、hierarchy location 和冲突引用；未被规范化的有效 child 引用必须仍落在资源内部节点范围。测试中独立使用前轮已确认的四个位置作为已知正确结果。

每个规范化原始块记录有效字节的 CRC32 与 SHA256。SHA256 用于稳定内容身份，不包含 meshopt 补齐，也不包含某次 GPU 地址；本轮没有接入实际网络缓存策略。CRC32 仅用于损坏检测，不是认证机制。

UE 文件入口一次性校验引用表布局、排序/唯一性、节点、子槽、资源页和簇范围及占位值。安装后的一次诊断核对使用实际 `GetMaxStreamingPages() + RootPageIndex + resourcePageIndex`；不增加逐帧参数检查、同步等待、帧调度或 GPU 提交。

## 实际验证

| 验证 | 结果 |
| --- | --- |
| 两份真实导出 → 规范化包 | manifest 与全部 19 个块逐字节一致 |
| 两份规范化包 → meshopt | manifest 与全部编码块逐字节一致；真实 decoder 精确回解 |
| 几何及其他块 | 除 hierarchy 引用与新增表外，字节完全保留 |
| 新增针对性测试 | 3/3：稳定往返、错误 CRC 拒绝、匹配 CRC 的越界 fixup 拒绝 |
| 旧 v1 codec 测试 | 2/2，补齐/位置/保序索引与损坏拒绝仍通过 |
| 隔离 UE 编译 | 通过，固定原工具链和引擎，无引擎重编译 |
| 实际 UE 路由 | 1 Nanite + 2 普通玻璃；原几何未加载 |
| 实际根引用安装 | 四条均等于接收进程计算出的正确页/簇引用 |
| front / side | 两视角最大通道差均 0，变化像素均 0，原阈值仍为 ≤2 |
| 原输入 SHA | 2,381 个文件，变化 0 |

原生预算只有 1 次候选回读，实际执行 1 次，已结束。**源基线明确复用上一轮通过的 source PNG 与采样记录，逐文件 SHA 绑定；本轮没有新的源运行。** 原生修改仅为导入适配和结束后的引用核对，没有修改渲染设置、相机或采样热身流程。

候选 front 在视角切换后推进 3,058 帧、实际热身 8.000 秒；side 推进 3,157 帧、热身 8.003 秒。均为 2560×1440、Unlit / AA off。它们不是最终 HDR/TAA 或 240 FPS 性能验收。

## 大小与资源

| 项目 | 原始字节 | meshopt 字节 |
| --- | ---: | ---: |
| 全部 payload（19 块） | 816,421 | 497,259 |
| 清单 | 10,415 | 11,754 |
| 总计 | **826,836** | **509,013** |

相对同一规范化原始包减少 38.44%。相对前轮 meshopt 包 506,979 字节，本轮增加 2,034 字节：引用表编码增加 33 字节，清单增加 2,001 字节（包含新增 schema、引用描述与逐块 SHA256）。不能把这些元数据都归为 GPU 引用本身的成本，也不能外推九段压缩率。

候选 private 峰值约 3.69 GiB、working set 约 2.37 GiB，未触发 12 GiB 限额。日志保留一次已有 FText smoke 错误；定向检查未见新的 probe / Nanite usage / GPU crash / device-removed 错误。没有本轮 FPS、GPU 利用率、解码吞吐或显存收益结论。

## 维护文件与证据

新增工具：`tools/nanite/interop/canonicalizeNativeInterop.mjs` 及其真实输入测试。修改现有 packer 以接收显式 v2，修改 `ue/NativeSharedProbe.h/.cpp` 以校验/保留本地引用并核对安装，离线 verifier 新增 `--canonical-capture`。

证据：`D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-streaming-format-canonical`。

- `plan.md`：修改前冻结的单因素与 1 次原生预算。
- `codec-tests-attempt1/`、对应日志：两份真实输入的规范化/编码结果及失败夹具；`canonicalization-results.json` 记录稳定包身份。
- `raw/`、`encoded/`：实际候选输入；`input-identity.json` 绑定预运行源码、DLL 和包。
- `baseline-capture-identity.json`：复用基线的逐文件 SHA。
- `build-run/`、`candidate-run/`、`candidate-capture/`：真实构建/运行/采样/安装结果。
- `NativeSharedProbe.*.diff`、`Source/`：相对接受版本的适配差异和实际维护源码。
- `verification.json`、`completion.json`：实际门禁与终态，失败历史未覆盖。
- `previous-accepted-binary/`：隔离模块先前 DLL 的可追溯副本，不是正式产品回滚包。

复查保存数据（不运行 UE）：

```powershell
python C:/gitcode/web/mapzeta/tools/nanite/interop/verifyNativeInterop.py D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-streaming-format-canonical --canonical-capture
```

预期退出 0。原始导出和源模型仍只读，正式 Worker 未替换，无产品回滚动作。隔离模块需要恢复时，使用前轮归档源码重编译；不要把旧 DLL 与当前生成头/符号混用作为发布版本。

## 下一步和限制

下一步可将同一规范化与同包校验扩到完整 03，检查其他根页、层级形态及整体基础层大小。之后继续定义 Web 可消费的簇/LOD 语义布局与实际加载器、HTTP 分块请求和驻留发布。

当前仅稳定了已确认的根引用；其余 packed hierarchy、root/stream、属性和 native ABI 仍依赖 UE 固定提交。不支持以此声称通用恶意输入安全、跨 UE 版本兼容、完整段/九段稳定发布、网络流送、去 UV 或外层压缩已完成。
