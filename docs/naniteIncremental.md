# 原生LOD目录与增量单页安装

2026-11-13。**独立目录和单页安装已实现，固定样本的原生功能及保存证据复查通过。原浏览器runner记录保留为failed：参考分支清理统计的夹具断言错误已修，修正后的完整runner未追加GPU重跑。**

本阶段延续[运行时方案](naniteRuntimeLod.md)。动态SSE、运行时cut事务、驻留淘汰、紧凑resident/pulling、完整03/九段、玻璃、HDR/TAA和240FPS均不在本轮通过范围；没有替换正式Worker。

## 1. 从整闭包重建改成什么

```text
Resource: 取LOD目录 → 只取root → 保留root地址元数据 → 只取detail
Scene:    准备小BANK → 安装root → 继续画root → 安装detail → 使用full固定cut
```

增量路径不调用 `loadNativeGeometry()` 重拉闭包，也不重复 `NativeRootGeometry.createPages()`。Resource只对新增页读取native元数据；祖先只留下簇顶点范围和已消解的引用地址，不保留将被转移的原始字节。CPU不解码位置、法线或三角strip。

Scene的输出地址来自已准入目录；新页写入独立的vertex/index区域，跨页引用直接读取此前已安装的独立顶点。已有根页不重新创建、不重新转码、不被细节覆盖。

## 2. 文件与线程

| 文件 | 实际职责 |
| --- | --- |
| `src/shared/nanite/NativeLodDirectory.ts` | 版本、原生Hierarchy字、页面身份/输出范围、完整part及父簇子集的入口合同 |
| `src/shared/nanite/NativeStream.ts` | open/page/close与直接端口结果类型，已知SHA作为资源生命周期key |
| `src/resource/loaders/nanite/NativePageStore.ts` | 有界目录/地址元数据、单页HTTP/meshopt、取消/关闭；不把CPU准备完成当GPU驻留 |
| `src/resource/loaders/nanite/readNativeGeometryPages.ts` | 新旧路径共享同一原生解析器；新增 `readNativePageInstallation()`，只解析本次页 |
| `src/render/features/virtualGeometry/NativeGeometryBank.ts` | Scene独占的小型固定容量f32输出、复用安装管线、根/full固定索引cut |
| `.../shaders/nativePageInstall.wgsl` | 使用安装base vertex定位局部引用表；固定闭包base为0，保留旧语义 |
| `ResourceClient.ts` / `ResourceWorkerRuntime.ts` / `ResourceProtocol.ts` | 复用原有native/server/publication额度；Resource协议升至15 |
| `tools/nanite/interop/packNativeLodDirectories.mjs` | 从原生fixup生成独立侧块，绑定已接受v3 manifest；不改原包 |

Scene仍是Scene/Camera/LOD/GPU/Shader/rAF/submit的唯一所有者，Resource经专用端口直达Scene，main不接几何或GPU工作。隔离三入口实际构建：main的20个main输入、0render/0resource；Scene的238个render输入、0main/0resource；Resource的18个resource输入、0main/0render。

这是内部资源/渲染入口，尚未新增公开Viewer Native模型API。正式构建时三入口须一起生成；本轮只写 `.tmp/.build/` 与保留证据，不写dist。

## 3. 目录侧块

`native-lod-directory-v1` 是独立JSON元数据，以现有meshopt字节编码保存、长度补齐至4字节。它包含：

- 固定UE commit、资源名、原生Hierarchy u32字、RootOffsets/RootReferences/PageRangeLookup；binary16误差符号和Infinity原始位保持。
- 每页原生SHA/长度、uint16语义的转码依赖、全簇的vertex/index输出范围。
- 每组的全部页/part、Hierarchy位置、初始leaf counter，以及精确父簇子集；不以PageDependencies猜覆盖树。

v3几何文件和manifest只读；侧块manifest绑定其SHA。JSON目录目前用于关闭运行时信息缺口，**不是最终最小传输布局**，未宣称完整UE读取器已消费该扩展。后续紧凑目录/几何格式需要显式版本化与独立比较。

本样本目录解码9248字节、实际下载8978字节。先取目录就能知道跨页14簇必须完整就绪，不必为发现父子关系先下载全部细节几何。

## 4. 生命周期与上界

### Resource

- 每个Resource owner最多4个打开或正在打开的目录；目录字节和最大地址图预留合计上限8MiB，不是对整个JS堆的精确统计。
- 每个工作仍服从原有native和服务器额度；单页最大1MiB、目录profile最多16页/512簇。新操作没有另建无界等待队列。
- `open`只下载目录；`page`只下载指定页。转码依赖未准备时明确失败，不隐式再发祖先HTTP。
- 当前保留的是地址图，不是完整CPU字节缓存、IndexedDB缓存或GPU驻留系统。
- key为请求前已知的目录SHA；即使open结果被取消，调用者也须在移除/失败清理时close该key，不能依赖收到一个新token才清理。
- close会中止其未完成HTTP，释放目录和图；Worker销毁释放全部。取消后的页可重访，失败不会发布半套地址图。

### Scene

- 小BANK在创建入口接受明确的输出预算，不会增长；本例预留15797个顶点、7028个各级LOD三角的空间，尚非按需物理槽淘汰。
- 位置/法线379128字节，全簇索引84336字节，初始输出共463464字节。根/full两个固定cut另用6048/42000字节；预算参数目前指初始输出，不包含临时上传、cut和Scene其他资源，不能当最终全场景显存预算。
- 一次新增页创建source/parameter两个暂存buffer，安装后退休；两个安装pipeline和三个输出buffer跨页复用。
- 稳定帧不重装、不建cut、不创建GPU资源，不生成字符串key/配置快照，不调用 `queue.onSubmittedWorkDone()`。
- 同一页再次安装直接返回false，不创建buffer或编码compute。缺依赖及不完整full cut不会成功发布。

### 必要状态判断的依据

| 判断 | 实际可达风险 | 频率/成本及保留理由 |
| --- | --- | --- |
| await绑定后BANK已移除 | 调用者可在真正异步native准备期间移除模型 | 每次安装一次布尔判断，防止把已退休输出交给提交；入口检查无法覆盖await后的状态 |
| open失败只清理同一entry | close后同key可重新open，旧HTTP回调可能随后失败 | 失败边界一次Map身份比较，防止旧回调关闭新所有者；实际close/重访测试覆盖 |
| installed/dependency/installing | 两个请求可共享现有native额度，未完成安装不能被后继引用 | 每次资源转换检查，非逐帧参数校验；避免重复安装和读未准备GPU地址 |

未新增帧限流、第二套rAF、主线程RPC、逐帧完成等待或无限资源保留。提交顺序仍由同一个Scene queue保证。

## 5. 本轮原生结果

物理显示模式2560×1440/240Hz；drawing buffer和PNG均2560×1440。测试HDR/AA Off，真实OffscreenCanvas、Worker rAF、生产FramePipeline和WebGPU呈现。

| 检查 | 真实结果 |
| --- | --- |
| HTTP目录/root/detail | 各1次：8978 / 18919 / 63668字节 |
| detail Range | `bytes=159175613-159239280`，没有读取整个details.bin |
| root固定cut | 504三角，缺细节时full不可用 |
| 跨页引用 | CPU地址图1702个依赖根页的终点；真实GPU最终数据逐值等于旧接受基线 |
| detail新增解码 | 61簇；根页23簇没有重算 |
| 失败及重试 | 在Backend辅助提交边界注入提交前失败，根cut仍可画且full不可用；同一份Scene页数据重试，无第二次HTTP |
| root输出 | 安装前、失败后、成功后、恢复root后，位置/法线/全根索引原始位全部相同 |
| 重复安装 | 返回false，新增buffer/compute/submit均0 |
| full几何 | 3500三角；最大位置误差0.00012508392334m、法线dot最低0.99997913915，有向拓扑一致 |
| full画面 | 保存的正面/侧面/恢复PNG与原始GLB参考逐像素一致，最大通道差均0 |
| 32稳定新帧 | root、full、oracle三个窗口各32个真实新提交；窗口新增buffer/compute/queue completion wait均0 |
| 最终回收 | 两个Scene全部buffer/texture/registry/request为0；两个Resource真实关闭，目录/图/预留为0；观察到的WebGPU错误0 |

dispatch记录为 `[23,23,61,61,61,61]`：根安装两阶段、被丢弃的细节失败安装两阶段、细节重试两阶段。中间两项61是**编码后在提交边界被故障注入丢弃**，不能称为GPU执行了第二次细节或根重建。该故障测试不证明queue已接受之后观察者抛错的事务语义；后者仍属于下一原子cut阶段。

测试为功能/生命周期验收，没有测FPS、p95/p99、≥25/50ms长尾、GC或GPU时间；没有据此声称240FPS或显存下降。

## 6. runner失败及保存证据复查

唯一一次浏览器运行在两个实例完成截图/销毁后失败：原始GLB oracle通过两次普通fetch取得ArrayBuffer，Resource会实际转移两个buffer。夹具错误预期 `[]`，真实为 `[0,0]`（两者均已detach）。候选页数据的预期 `[0,0,0,0]` 正确。

已修正runner的参考分支期望，没有改产品来迎合测试。**原 `attempt1/results.json` 的failed状态和日志保持原样，修正runner没有再运行。**

`auditWebNativeIncremental.py` 离线读取同次原生结果和已保存PNG，重新检查原数值/帧/资源/HTTP断言、正确的转移语义和原像素阈值（最大通道差≤2、非空画面>1000像素）；全部通过，另存 `savedEvidenceAudit.json`。三个PNG甚至SHA相同。它不是第二次原生运行，也不将原failed报告改写为passed。

本轮GPU预算一次准备/一次浏览器已TERMINAL，不追加。

## 7. 测试、文件与接续

- 56项受影响CPU/真实HTTP/MessageChannel测试通过。包含未完成Range取消、close中止后重访、拒绝200整文件回退、四个未完成open占用容量及全部销毁。
- main/render/resource/tests四项目严格TS通过；隔离三入口构建/线程边界通过。不是全量CPU或正式部署验收。
- 当前原生Shader/Worker证据以 `attempt1/sources.json`、实际bundle和source maps为准；runner期望修正与后续CPU容量测试另存checkpoint，不伪称已GPU重跑。

证据目录：`D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-13-native-incremental/`，包含原始失败、离线复查、输入/源码身份、全部GPU回读/PNG、基线/候选源码、差异和独立三入口构建。

```powershell
# 离线打包要求新的outputDirectory；原侧块不覆盖。
node --max-old-space-size=2048 tools/nanite/interop/packNativeLodDirectories.mjs tools/nanite/interop/nativeLodSidecarConfig.json
node --max-old-space-size=2048 tools/nanite/interop/runNativeIncrementalUnit.mjs tools/nanite/interop/nativeIncrementalUnitConfig.json
# 已执行且预算关闭，仅作命令记录。
node --max-old-space-size=2048 tools/nanite/interop/runWebNativeIncremental.mjs tools/nanite/interop/webNativeIncrementalConfig.json
# 保存证据复查使用wx输出；已有报告不覆盖。
python -X utf8 tools/nanite/interop/auditWebNativeIncremental.py tools/nanite/interop/webNativeIncrementalConfig.json
```

后续[动态原生LOD与真实提交cut事务](naniteRuntimeSelection.md)已通过新独立预算的功能验收；本文保留本阶段的原始结果和failed记录。`createCut('root'|'full')` 仍只是固定完整cut准备工具，新动态路径使用BANK索引区间和两个CPU packet槽。有界物理驻留/淘汰、普通Viewer/HDR/TAA集成和公开Native API仍待实现。
