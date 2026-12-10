# MapZeta TypeScript 编码规范

-   规范路径：`docs/typescriptCodingStandards.md`
-   状态：已按用户2026-11-15授权采用；本轮整理全部项目自有TS，工具与验证事实见第16节实施记录
-   修订日期：2026-11-15
-   适用工程：MapZeta
-   适用范围：`src/`、`tests/`、`tools/`、`widgets/Source/` 中由项目维护的
    TypeScript / JavaScript 源码，以及 `packages/cesiumCore/src/` 中由
    MapZeta 维护的派生代码；包括人工维护的模块脚本和类型声明
-   不适用范围：生成文件、第三方上游源码、二进制/数值 golden
    fixture、构建产物
-   目标：提高人眼阅读效率、降低代码审查成本、明确状态与资源所有权，同时不破坏现有
    Worker 架构、GPU 热路径和已验收行为

------------------------------------------------------------------------

## 1. 目的与基本原则

MapZeta 是一个 Worker-first、WebGPU-first
的地理引擎。代码规范不应只追求格式统一，还必须让维护者能够快速识别：

1.  数据从哪里来、经过哪些处理、最终由谁拥有。
2.  对象和资源处于什么生命周期阶段。
3.  哪些代码在初始化阶段执行，哪些代码在每帧或每 draw 热路径执行。
4.  哪些数值代表字节、时间、距离、角度、坐标或 GPU 索引。
5.  哪些操作可能创建对象、分配 GPU 资源、提交命令或跨 Worker 通信。
6.  TypeScript 类型约束与运行时验证分别发生在哪里。

### 1.1 规范优先级

发生规范冲突时，按以下顺序处理：

1.  用户明确批准的产品约束和已验收行为。
2.  `AGENTS.md` 中的项目级架构与安全约束。
3.  本文的 TypeScript 编码规范。
4.  模块内既有、且有明确理由的局部约定。
5.  通用社区风格建议。

本文不能作为改变渲染算法、数据布局、线程所有权、GPU
提交行为、数值精度或测试门禁的理由。

正式采用时，`AGENTS.md` 和项目 Skill 应明确：MapZeta 的 TS/JS 排版、命名和
注释采用本文；与通用 Node/JavaScript 技能中“所有函数都写完整注释模板”等
风格要求冲突时，以本文第8节为项目专项约定。其他安全、架构、生命周期和验证
要求继续生效。不要让两套冲突的注释规则同时成为门禁，也不修改其他项目的全局规范。

### 1.2 基本原则

-   可读性优先于压缩代码。
-   明确表达优先于隐式技巧。
-   数据和资源所有权优先于额外防御代码。
-   类型检查不能替代外部输入的运行时验证。
-   初始化校验与稳定帧执行分离。
-   格式化变更与逻辑重构分开。
-   不为遵守形式规则而增加热路径分配、动态分派或抽象层。
-   规范应能通过工具检查的部分交给工具，不能自动判断的部分留给代码审查。

------------------------------------------------------------------------

## 2. 项目现状与规范边界

### 2.1 当前已有约束

当前项目已经启用严格 TypeScript 配置，包括：

-   `strict`
-   `noUncheckedIndexedAccess`
-   `exactOptionalPropertyTypes`
-   `useUnknownInCatchVariables`
-   `verbatimModuleSyntax`
-   `isolatedModules`
-   `forceConsistentCasingInFileNames`

项目使用自定义脚本：

``` bash
npm run typecheck
```

它调用
`tools/typecheck.mjs tools/projectConfig.json`。此脚本是现有类型检查入口，后续增加格式化和
lint 时不得用通用 `tsc` 命令替换或绕过它。

本轮锁定Prettier 3.10.1、ESLint 9.39.1与Babel 7.28.5语法解析工具，保留TypeScript 7.0.2及现有构建/测试入口。工具兼容与实际检查结果单独记录，不以语法lint代替typed lint。

### 2.2 本文不改变的项目约束

-   `main` 负责公共 API、DOM、输入、配置和生命周期。
-   `Scene Worker` 独占权威 Scene、Camera、LOD、GPU、Shader、Worker
    rAF、queue.submit 和呈现。
-   `Resource Worker` 负责资源/CPU 工作，通过既有专用通道与 Scene Worker
    协作。
-   `shared` 不反向依赖执行端。
-   同一 Scene Worker 内的普通函数直接调用，不为内部调用增加无必要 RPC。
-   Backend 管理原生设备、资源创建/销毁与实际队列提交；功能 owner 管理业务持有、
    借用和撤销发布。Registry 登记身份及失效，FrameTransaction 协调提交/丢弃后的
    资源结算，FrameGraph 表达依赖和执行顺序。后面三者不是额外的原生资源创建者
    或提交者；公共 Manager/Pool 复用这些边界，不另建一套队列。
-   稳定资源、视图、绑定和 CPU 容器按身份与生命周期复用。
-   不在每帧/每 draw 重复归一化、校验、克隆或序列化稳定配置。
-   正常可见页面静止时仍持续提交真实新帧。
-   坐标精度、ECEF/high-low、Reverse-Z 和时间系统遵守各自专项文档。
-   功能专用 WGSL 放在功能目录，共用 shader 代码进入统一 shader
    library。

这些是架构不变量，不是可由格式化或 lint 自动更改的代码风格选项。

------------------------------------------------------------------------

## 3. 文件格式与排版

### 3.1 统一格式

项目维护的 TypeScript / JavaScript 文件统一采用：

| 项目 | 规范 |
| --- | --- |
| 缩进 | 2 个空格，不使用 Tab |
| 行尾 | LF |
| 字符编码 | UTF-8 |
| 分号 | 必须 |
| 字符串 | 单引号优先 |
| 对象属性引号 | 仅在语法要求时使用 |
| 对象字面量空格 | `{ key: value }` |
| 箭头函数参数 | 始终使用括号 |
| 尾随逗号 | ES5 |
| 大括号 | K&R，同一行开始 |
| 推荐打印宽度 | 110 字符 |
| 空行 | 逻辑段落之间一行；不连续堆叠空行 |

建议 Prettier 配置：

``` json
{
  "printWidth": 110,
  "tabWidth": 2,
  "useTabs": false,
  "semi": true,
  "singleQuote": true,
  "trailingComma": "es5",
  "bracketSpacing": true,
  "arrowParens": "always",
  "endOfLine": "lf",
  "embeddedLanguageFormatting": "off"
}
```

`printWidth` 是自动换行提示，不是要求每一行都必须小于 110 字符。长
URL、正则表达式、固定数据、数学表达式和不可拆分的类型语法可以例外，但必须避免人为把多条语句写在同一行。

### 3.2 一行表达一个主要语义

禁止通过分号压缩多条语句：

``` ts
// 禁止
const width=10;const height=20;const area=width*height;
if(!valid)return false;this._state=next;return true;
```

推荐：

``` ts
const width = 10;
const height = 20;
const area = width * height;

if (!valid) {
  return false;
}

this._state = next;

return true;
```

具体要求：

-   一行只写一个主要变量声明。
-   一行只表达一个主要状态变更。
-   条件分支使用大括号。
-   不把多个 `if`、`return`、赋值或调用挤在同一行。
-   不使用逗号运算符压缩执行步骤。
-   简短的对象字面量、数组字面量和简单表达式可以同行。
-   三元表达式只用于简单、无副作用的值选择；复杂条件使用 `if`。

### 3.3 长行处理

超过 110 字符时，优先按语义换行：

-   函数参数按参数拆行。
-   长条件按逻辑运算符拆行。
-   对象按属性拆行。
-   数组按元素拆行。
-   Promise 链按阶段拆行。
-   长类型联合按成员拆行。

不允许通过极短变量名、字符串拼接或抽象函数制造更难读的代码，只为减少行宽。

### 3.4 空行与段落

推荐函数内部结构：

``` ts
function captureViewportSize(width: unknown, height: unknown): { width: number; height: number } {
  // 外部配置在此入站一次；内部帧流程继续使用已接收的像素尺寸。
  if (typeof width !== 'number' || typeof height !== 'number') {
    throw new TypeError('Viewport dimensions must be numbers.');
  }

  if (
    !Number.isSafeInteger(width) ||
    width < 1 ||
    !Number.isSafeInteger(height) ||
    height < 1
  ) {
    throw new RangeError('Viewport dimensions must be positive safe integers.');
  }

  return { width, height };
}
```

空行用于区分阶段，不要求每条语句后面都加空行。
示例只展示外部配置入口的排版，不是要求给内部调用再加一层校验或捕获对象；
实际设备尺寸上限仍在负责接收该配置的既有资源准备边界处理。不要添加
“1. 验证、2. 构造、3. 返回”这类逐句翻译代码的注释。

------------------------------------------------------------------------

## 4. 命名规范

### 4.1 通用命名

| 类型 | 风格 | 示例 |
| --- | --- | --- |
| 类 | PascalCase | `GpuBufferPool` |
| Interface | PascalCase | `AllocationHandle` |
| Type alias | PascalCase | `AllocationResult` |
| 函数/方法 | camelCase；私有辅助函数沿用模块约定 | `prepareBinding()` |
| 局部变量/参数 | camelCase | `byteLength` |
| 常量 | camelCase；全局固定常量可用UPPER_SNAKE_CASE | `maxBankCount`、`DEFAULT_BANK_SIZE` |
| 枚举成员 | 遵循既有模块风格；业务状态优先可读值，保留数值ABI | `BudgetExhausted` |
| 文件 | 表达主要实体或职责；类文件可用PascalCase | `GpuBufferPool.ts` |

不要仅为了命名风格统一而批量重命名既有公共接口、协议字段、shader ABI
字段或测试 fixture key。

### 4.2 布尔值

布尔值优先使用表达状态或能力的前缀：

-   `is...`
-   `has...`
-   `can...`
-   `should...`
-   `needs...`

例如：

``` ts
const isDeviceLost = false;
const hasPendingCut = true;
const canReuseAllocation = false;
const needsBindingRefresh = true;
```

避免 `flag`、`state`、`valid`
这类缺少具体语义的单独名称，除非上下文非常明确。

### 4.3 私有成员

类型级 `private` 成员默认沿用项目 `_` 命名约定：

``` ts
private _destroyed = false;
private readonly _banks: BankRecord[] = [];

private _findBank(byteLength: number): BankRecord | undefined {
  // ...
}
```

`private _field` 与 `#field` 不是可互换的拼写：前者是 TypeScript 的访问约束，
后者具有 JavaScript 运行时私有语义。类型级 private 默认采用 `_`；确有运行时
封装要求，或需要在冻结对象内保留可变私有状态时，应保留 `#`。

当前 `GpuResourceRegistry.ts` 的 `#resource` 和 `BindGroupCache.ts` 的
`#bindGroup` 用于在 `Object.freeze(this)` 后撤销原生资源引用。普通对象字段
会受 freeze 限制，不能为统一命名将这些字段改为 `_resource` 或 `_bindGroup`。

同一文件内不同类可以因封装合同不同而采用不同机制。禁止用自动修复机械互换
这两种机制；其余私有字段仍遵循所在类的局部约定，不批量改名已存在的接口或状态。

### 4.4 数值单位与坐标语义

所有跨模块、跨线程或进入 GPU ABI 的数值，名称必须能表达单位或坐标语义。

推荐：

``` ts
const byteLength = vertexCount * bytesPerVertex;
const offsetBytes = baseVertex * bytesPerVertex;
const elapsedMs = elapsedSeconds * 1000;
const longitudeDegrees = longitudeRadians * RAD_TO_DEG;
const cameraPositionEcef = getCameraPosition();
```

避免：

``` ts
const size = count * 12;
const offset = base * 12;
const time = elapsed * 1000;
const x = getCameraPosition();
```

优先使用明确后缀：

-   `Bytes`、`ByteLength`、`OffsetBytes`、`StrideBytes`
-   `Ms`、`Seconds`
-   `Meters`、`Kilometers`
-   `Degrees`、`Radians`
-   `Ecef`、`Eci`、`Teme`、`Local`
-   `LogicalIndex`、`PhysicalIndex`
-   `DeviceGeneration`、`AllocationGeneration`

单位后缀不能替代类型/布局文档，但能显著减少单位混用。

------------------------------------------------------------------------

## 5. TypeScript 类型规范

### 5.1 `interface` 与 `type`

建议约定：

-   对象形状、可扩展的数据契约优先 `interface`。
-   联合类型、交叉类型、条件类型、映射类型和简单别名使用 `type`。
-   有身份、状态和行为的运行时实体使用 `class`。
-   纯算法使用普通函数。
-   不为单一调用点创建没有表达价值的包装类型。

示例：

``` ts
export interface AllocationHandle {
  readonly poolId: number;
  readonly slot: number;
  readonly generation: number;
}

export type AllocationFailureReason =
  | 'request-too-large'
  | 'budget-exhausted'
  | 'fragmented'
  | 'metadata-exhausted';
```

### 5.2 显式类型

-   导出的公共函数、方法和接口必须明确表达返回类型。
-   导出的对象字段必须具有可读的类型定义。
-   内部局部变量可在初始化表达式足够清楚时使用推断。
-   不要为了"看起来严格"给每个局部变量重复写显而易见的类型。
-   泛型必须表达真实约束，不创建无意义的 `<T>` 包装。
-   跨模块协议、Worker message、资源描述符和 GPU ABI 必须显式定义类型。

### 5.3 `any`、`unknown` 与断言

-   禁止新增无理由的 `any`。
-   外部输入、JSON、Worker message、catch error 默认使用 `unknown`。
-   在输入边界执行运行时校验，再转换为内部已验证类型。
-   `as` 断言必须有可说明的结构/生命周期依据。
-   双重断言 `as unknown as T`
    必须在代码审查中解释，不能用于压制类型错误。
-   非空断言 `!`
    不作全局机械禁止；仅在索引范围、初始化顺序或不变量有明确保证时使用。
-   不因 TypeScript
    类型已通过，就省略网络数据、文件内容、设备能力和用户配置的运行时验证。

### 5.4 可变性

-   能使用 `readonly` 的只读字段、参数和数组视图优先标记。
-   不将 `readonly`
    误当作深冻结；需要不可变快照时应明确其复制/共享语义。
-   不为每帧数据创建新的 readonly wrapper。
-   资源 owner、transaction 和状态机必须明确哪些字段由谁修改。

### 5.5 Optional 与 `undefined`

项目启用 `exactOptionalPropertyTypes`。因此：

-   属性不存在与属性值为 `undefined` 是不同语义。
-   不要为了省事将所有字段写成 `?: T | undefined`。
-   协议需要区分未提供、显式清除和有效值时，使用明确的 discriminated
    union 或字段约定。
-   序列化前确认 `undefined`、`null` 和缺失字段的行为。

### 5.6 导入类型

使用 `import type` 导入纯类型：

``` ts
import type { AllocationHandle } from './AllocationHandle.js';
import { GpuBufferPool } from './GpuBufferPool.js';
```

保留项目当前 ESM `.js` import specifier 约定。不要因格式化或 lint
修改模块解析方式。

------------------------------------------------------------------------

## 6. 函数与控制流

### 6.1 函数职责

函数应有单一、可描述的主要职责。推荐结构：

1.  入口条件和必要验证。
2.  读取所需状态。
3.  执行核心逻辑。
4.  在明确边界提交状态变更。
5.  返回结果。

不要将初始化、资源申请、命令编码、提交和销毁混合到一个巨大 `update()`
中。

### 6.2 长度与复杂度

以下是代码审查提示，不是机械编译门槛：

| 指标 | 建议 |
| --- | --- |
| 普通函数超过40行 | 检查职责是否过多 |
| 普通函数超过80行 | 评估是否需要拆分 |
| 嵌套超过3层 | 检查guard clause / early return |
| 同一函数包含多个独立生命周期阶段 | 评估拆分或显式分段 |
| 多个函数只做一行转发 | 检查是否为无价值抽象 |

以下情况允许长函数：

-   连续数学推导或数值算法。
-   GPU command encoding 顺序需要在一个地方清晰呈现。
-   状态事务的原子提交/回滚逻辑。
-   生成器、解析器或协议处理需要保持局部上下文。

不要为了达到行数要求把热路径拆成大量动态分派的小函数，也不要把一个事务拆到多个文件导致控制流难以追踪。

### 6.3 条件与返回

推荐早返回：

``` ts
if (this._destroyed) {
  return false;
}

if (this._pins[slot] !== 0) {
  return false;
}

this._releaseSlot(slot);

return true;
```

复杂条件先命名：

``` ts
const hasValidGeneration = handle.generation === slotGeneration;
const hasNoOwners = pinCount === 0;

if (!hasValidGeneration || !hasNoOwners) {
  return false;
}
```

命名中间条件必须让语义更清楚；不要将简单条件拆成一组无意义变量。

### 6.4 异步代码

-   所有异步资源准备必须明确 owner 和取消/失效条件。
-   Promise 必须被 await、return 或显式处理。
-   禁止无意的 floating Promise。
-   await 跨越可能使原有保证失效的所有权变化时，在负责发布或使用结果的边界
    检查实际需要的 owner/device generation/取消状态。已有被调用组件已提供的
    保证不逐层重查；等待本身不构成“必须再校验所有参数”的理由。
-   不在热路径无理由创建 Promise、闭包或临时数组。
-   不把异步取消误写成已排队 GPU 操作的回滚。
-   不使用无界 `Promise.all()` 吞吐大量
    GPU/网络任务；必须服从现有预算与调度边界。

`void promise` 只表示忽略返回值，不会处理 rejection。确需脱离调用链执行时，
必须有明确错误归属，例如 `void runTask().catch(reportTaskError)`，或将 Promise
交给已有任务 owner 统一处理。lint 的 `ignoreVoid` 不能成为吞掉错误的许可；
`reportTaskError` 也不能再制造无人处理的异步失败。

------------------------------------------------------------------------

## 7. 类、状态与资源所有权

### 7.1 类成员组织顺序

新建类建议按以下顺序组织：

1.  静态常量。
2.  静态工厂/静态方法。
3.  public readonly 字段。
4.  protected 字段（确有继承需求时）。
5.  private 字段。
6.  constructor。
7.  public API。
8.  protected 方法。
9.  private 实现方法。

相关方法应尽量靠近其调用方或相关状态。不要为了机械遵守顺序，把一个紧密的生命周期流程拆散到文件两端。
字段初始化顺序和静态初始化块具有运行时语义，不为成员排序重新排列它们；
参数属性的初始化关系也必须保持。成员顺序建议不能覆盖这些约束。

### 7.2 状态表达

当多个布尔字段存在互斥状态或合法转换约束时，考虑显式状态类型：

``` ts
type InstallationState =
  | { readonly kind: 'pending' }
  | { readonly kind: 'installing'; readonly operationId: number }
  | { readonly kind: 'installed'; readonly generation: number }
  | { readonly kind: 'failed'; readonly reason: Error };
```

但不要把每个简单对象都改成状态机。只有当状态组合容易产生非法状态、并且状态转换确实需要被审计时才使用。
此示例不是要求每次转换都创建一个新对象。冷路径可以使用带载荷的联合类型；
高频路径可以使用明确的标量状态加复用字段，在保持不变量的前提下原地更新。
不要为了状态表达形式，每帧创建新的 wrapper 或状态对象。

### 7.3 GPU 资源所有权

GPU 资源代码必须让以下信息可定位：

-   谁创建资源。
-   谁拥有资源。
-   谁可以借用/绑定资源。
-   谁负责取消或撤销发布。
-   谁负责最终退休。
-   退休发生在 submit/discard 哪个边界。
-   device lost 后哪些身份失效。

不允许用"某个 cache 持有引用"替代正式 owner 契约。也不允许通过增加一套新
Registry、Lease Manager 或第二个提交者来绕过现有
Backend/FrameTransaction。

### 7.4 生命周期代码注释

以下情况应写简短的原因注释：

-   为什么必须先撤销 owner 再释放资源。
-   为什么 submit accepted 后不能回滚。
-   为什么某个 buffer 不能在 mapped 状态下复用。
-   为什么某个 pin 必须跨越异步安装。
-   为什么一个逻辑资源由多个物理 backing 组成。

注释应解释不变量和因果关系，不要逐行翻译代码。

------------------------------------------------------------------------

## 8. 注释与文档

### 8.1 注释原则

注释回答"为什么"和"有什么约束"，不重复"代码做了什么"。

不推荐：

``` ts
// Increment the count.
this._count++;
```

推荐：

``` ts
// Keep the pending owner counted until the frame transaction settles.
this._count++;
```

### 8.2 JSDoc

以下内容必须有清楚的 API/布局说明，优先使用就近 JSDoc；共用约束可引用唯一文档，
不要在多层重复复制：

-   跨模块导出的类和接口。
-   公共方法或重要内部服务入口。
-   具有非直观单位/布局的参数。
-   有特定失败语义的返回值。
-   有资源所有权/销毁责任的对象。

示例：

``` ts
/**
 * Releases an allocation after all business owners have relinquished it.
 *
 * This method does not submit GPU work or wait for queue completion.
 *
 * @param handle Allocation identity.
 * @returns Whether the allocation was returned to the pool.
 */
release(handle: AllocationHandle): boolean {
  // ...
}
```

不要给每个简单 getter/setter 添加空洞 JSDoc。

公开 config/options 的字段应说明用途、单位、默认值、有效范围，以及改变后何时生效
或是否重建资源；资源参数应说明复制/共享/借用语义和释放责任。TS 类型已表达清楚的
参数类型不必在注释中重复，但不能省略这些业务含义。

简单私有函数、getter/setter 和直观回调不强制完整 `@param/@returns/@throws`
模板。复杂内部入口与非显然生命周期仍须解释原因；无特殊异常合同不写空洞的
`@throws Never`。只做排版不新增作者/日期/“修改信息”注释；行为变化记录当前约束
和原因，历史过程放改动记录。原有版权、许可、移植来源及仍有效的约束注释必须保留。

这是正式采用后 MapZeta 对通用 Node/JS 注释模板的专项约定，不要求更新全局技能，
也不允许借格式化批量删除现有注释。

### 8.3 GPU / GIS 专项注释

遇到以下数据必须说明必要的布局或语义：

-   WGSL struct 对应的字段、offset、stride、alignment。
-   CPU 与 GPU 数组的元素单位和字节长度。
-   ECEF / ECI / TEME / local 坐标系。
-   high/low position 的拆分和重组规则。
-   Reverse-Z 深度约定。
-   纹理色彩空间、alpha 和采样约定。
-   storage binding offset、size 和 shader 局部索引。
-   数据 generation 与业务 revision 的区别。

注释不能替代自动布局测试或真实 GPU 验证。

------------------------------------------------------------------------

## 9. Import、依赖和目录边界

### 9.1 Import 分组

建议按以下顺序分组，组间空一行：

1.  Node.js / 平台内建模块。
2.  外部依赖。
3.  项目跨模块依赖。
4.  同目录/同功能模块依赖。

示例：

``` ts
import { readFile } from 'node:fs/promises';

import { Matrix4 } from '@cesium/core';

import type { GpuResourceReference } from '../../gpu/GpuResourceRegistry.js';

import { NativeResidencyState } from './NativeResidencyState.js';
```

如果项目现有 import
顺序与此不同，先通过格式规范评审后再统一，不要在纯格式化提交中改变依赖图。
即使依赖集合相同，排序仍可能改变模块副作用和循环依赖下的初始化顺序；把值导入
改成 `import type` 也可能移除原本的运行时执行。此类修改单独审核，不与纯排版或
自动整理 import 一起无条件应用。新增导入遵循分组建议，既有导入不机械重排。

### 9.2 模块边界

-   `main` 不导入 `render` 的 GPU 实现。
-   `Resource Worker` 不拥有 Scene/GPU 对象。
-   `shared` 不反向依赖 `main/render/resource`。
-   同一 Scene Worker 内部调用使用普通函数，不新增不必要的 message
    protocol。
-   不跨层访问另一个模块的 private/internal 数据。
-   不通过 barrel 导出绕过模块边界。
-   新公共 API 必须同步更新 API 文档和真实测试；不手改生成物。

### 9.3 文件组织

-   文件名应表达主要实体或职责。
-   一个文件可以包含紧密相关的小型类型和辅助函数。
-   不要求"一类一文件"作为绝对规则。
-   不创建只有一行转发逻辑的抽象文件。
-   Shader 专属代码放功能的 `shaders/` 子目录。
-   真正跨功能复用的 WGSL 代码放统一 shader library。
-   测试文件与被测模块保持可定位的路径关系。

------------------------------------------------------------------------

## 10. 错误处理与外部输入

### 10.1 输入边界验证

-   用户配置、网络响应、文件内容、Worker message，以及第三方返回的未验证业务
    数据，由负责接收它的信任边界进行必要校验，再向内部传递已验证的表示。
-   平台/API 已保证的返回类型不重复做结构校验。设备功能与 limits 在初始化协商、
    配置变更或资源创建入口核对实际需要的能力；不因此在每次GPU调用后验证返回对象，
    或逐帧扫描/克隆 limits。
-   内部逻辑使用已验证的窄类型或规范化值。
-   不在每帧或每 draw 重复验证稳定配置。
-   对异步结果，仅在等待期间可能失效的发布/使用边界检查相关 owner/device
    generation 和取消状态；若已有组件承接该保证，不在每层复制同一检查。
-   错误不能被吞成默认值，除非该 fallback 是明确的产品语义并有测试。

入口之外增加防御逻辑仍须遵守AGENTS的三问：实际可达的失败是什么、执行/分配/
同步成本是什么、能否通过入口或所有权保证避免。需要保留时说明证据和理由；
没有依据就不添加。业务分支、提交/丢弃、退休与设备代际转换不能被误删为“多余校验”。

### 10.2 错误分类

-   参数/配置错误：`TypeError`、`RangeError` 或项目已有明确错误类型。
-   正常容量不足：使用明确的结果联合类型，不滥用异常。
-   WebGPU validation/device lost：沿用 Backend 的 GPU fault/error
    路径。
-   取消：保留可识别的取消语义，不当成普通成功。
-   catch 变量使用 `unknown`，先缩窄再读取字段。

不要用一个 `catch { return false; }`
把容量不足、设备丢失、验证错误和程序 bug 混为一谈。

### 10.3 结果类型

当失败是正常业务分支时，优先使用 discriminated union：

``` ts
type AllocationResult =
  | {
      readonly ok: true;
      readonly handle: AllocationHandle;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'request-too-large'
        | 'budget-exhausted'
        | 'fragmented'
        | 'metadata-exhausted';
    };
```

不要为每个返回一个布尔值的内部函数都创建复杂 Result 框架。

------------------------------------------------------------------------

## 11. 性能与热路径规范

### 11.1 路径分类

每个复杂模块应能区分：

-   Initialization：配置校验、资源创建、布局和 pipeline 准备。
-   Preparation：当前帧必要的动态状态准备。
-   Execution：命令编码、draw/dispatch、submit。
-   Retirement：撤销 owner、解除 pin、资源退休。

不要求每个文件都创建四个类；要求职责和执行时机能从代码结构中看懂。

### 11.2 热路径约束

稳定帧/稳定 draw 路径应避免：

-   创建临时对象、数组、Map/Set 或闭包，除非已证明必要。
-   JSON 序列化、深拷贝和字符串拼 key。
-   全量扫描全局资源/allocation 树。
-   重复归一化或验证稳定配置。
-   每 draw 查找稳定资源身份。
-   每帧创建 GPUBuffer、BindGroup、Pipeline 或 View。
-   额外 queue.submit 或 GPU completion wait。
-   无界增长的 pending/retirement 队列。

这些约束由性能/资源验收和源码审查共同判断，不应仅凭 lint 规则机械推断。
必要的一次性encoder/command buffer以及当前呈现租约所需的视图仍按原生命周期创建；
不能为追求“零分配”复用已结束的encoder、已提交的command buffer或过期的呈现视图。

### 11.3 不允许的"优化"

-   通过停止静止页面出帧来降低 CPU。
-   复用旧画面冒充正常新帧。
-   降低分辨率、精度或画质掩盖开销。
-   用无界持有 GPU 对象换取暂时没有销毁成本。
-   将异步 GPU 操作错误地描述为可同步回滚。
-   为减少行数引入隐式全局状态或难以追踪的副作用。

------------------------------------------------------------------------

## 12. 测试代码规范

### 12.1 测试命名

测试名称描述外部行为和不变量：

``` ts
import test from 'node:test';
import assert from 'node:assert/strict';

import { NativeResidencyState } from '../../src/render/features/virtualGeometry/NativeResidencyState.js';

test('reserves vertex and index ranges atomically', () => {
  const state = new NativeResidencyState(200, 500, 8);

  const slot = state.reserve(100, 300);

  assert.equal(slot, 0);
  assert.equal(state.usedVertices, 100);
  assert.equal(state.usedIndices, 300);
});
```

该示例按 `tests/render/` 中的实际模块位置、构造参数和当前 `node:test` /
`node:assert` 写法组织。不要为了格式治理引入另一测试框架或更换既有测试执行器；
不同的原始移植测试仍遵守其已批准入口。

避免只写 `works`、`handles data`、`test error` 等无法表达行为的名称。

### 12.2 Arrange / Act / Assert / Cleanup

测试按以下阶段组织：

1.  Arrange：创建输入、owner、设备或 mock。
2.  Act：执行被测操作。
3.  Assert：验证结果、状态、资源和错误。
4.  Cleanup：释放 GPU/CPU 资源，关闭 Worker 和页面。

小测试可以不写阶段注释，但顺序应清晰。

### 12.3 测试必须保持真实边界

-   CPU 单元测试不能代替真实 WebGPU 测试。
-   mock 测试不能证明实际 GPU usage scope 合法。
-   真实 GPU 测试不能替代业务逻辑边界测试。
-   不删除原有精度、像素、生命周期和错误断言来让测试通过。
-   失败注入要与意外错误分开报告。
-   测试数据和 golden output 必须能追溯来源、生成方式和版本。

### 12.4 测试数据例外

以下文件可能包含机器生成或数值密集的单行内容：

-   原始数值 golden cases。
-   大型 shader snapshot。
-   压缩 payload / binary fixture。
-   从外部规范或工具生成的固定样本。

此类文件应按 fixture/generator 维护，不应为了满足行宽而被 Prettier
自动重写。测试逻辑代码本身仍应遵守排版规范。

------------------------------------------------------------------------

## 13. WGSL 与 TypeScript 的协同规范

WGSL 不应被当作普通 TypeScript 文件格式化。建议单独建立 WGSL 格式与
shader ABI 约定。

TypeScript 与 WGSL 共享的数据结构必须明确：

-   字段顺序。
-   字节 offset。
-   stride。
-   alignment。
-   标量/向量/矩阵布局。
-   storage/uniform binding 类型。
-   shader 中索引的单位。
-   数据 generation 与有效长度。

示例注释：

``` ts
/**
 * WGSL ABI:
 * - stride: 32 bytes
 * - alignment: 16 bytes
 * - position: vec4<f32>, offset 0
 * - normal: vec4<f32>, offset 16
 */
interface GpuVertexLayout {
  readonly strideBytes: number;
  readonly alignmentBytes: number;
}
```

接口注释只是文档；必须由布局测试或 GPU readback 测试证明实际 ABI 一致。

------------------------------------------------------------------------

## 14. 格式化与静态检查工具链

### 14.1 推荐工具职责

| 工具 | 负责 | 不负责 |
| --- | --- | --- |
| Prettier | 空格、缩进、换行、分号与排版 | 架构、命名语义、强制分支大括号和资源所有权 |
| ESLint + typescript-eslint | 可疑写法、未使用变量、Promise、类型和控制流风格 | 证明GPU生命周期正确；任意自动修复的行为等价性 |
| 现有TypeScript typecheck | 类型约束、模块和编译期检查 | 外部数据的运行时验证 |
| Unit / Browser / GPU tests | 行为、资源、像素、设备和生命周期验收 | 自动格式化 |

版本必须锁定，并先验证兼容 Node \>=22 和 TypeScript 7.0.2。不能为引入
lint 工具而更换当前构建、类型检查或测试执行器。

### 14.2 推荐 Prettier 配置

项目根目录 `.prettierrc.json`：

``` json
{
  "printWidth": 110,
  "tabWidth": 2,
  "useTabs": false,
  "semi": true,
  "singleQuote": true,
  "trailingComma": "es5",
  "bracketSpacing": true,
  "arrowParens": "always",
  "endOfLine": "lf",
  "embeddedLanguageFormatting": "off"
}
```

### 14.3 推荐 `.prettierignore`

``` gitignore
node_modules/
dist/
.tmp/
.ai/
artifacts/
coverage/
.cache/
.codegraph/
.git/

packages/cesiumCore/upstream/
packages/cesiumCore/lib/
packages/cesiumCore/dist/

# 已确认的第三方复制文件；不要顺带忽略自行编写的包装模块
src/resource/codecs/meshopt/meshopt_decoder.mjs
src/resource/codecs/meshopt/meshopt_decoder.d.ts
src/resource/codecs/meshopt/meshopt_decoder.d.mts
tests/fixtures/cloudWgslFoundation/referenceDependencies/

# Generated declarations, bundles and build outputs
**/*.min.js
**/*.bundle.js

# Generated or machine-authored fixtures
tests/**/fixtures/generated/
tests/**/golden/generated/
```

说明：

-   `.prettierignore` 必须按仓库真实目录审查后落地。
-   不应忽略所有 `tests/fixtures/`；人工维护的测试代码仍应格式化。
-   不应格式化第三方上游源码、生成物、压缩数据和大型 golden 文件。
-   禁止统一忽略 `**/*.d.ts`。当前 `src/shared/data/wgsl.d.ts`、
    `src/shared/types/cesiumCoreInternals.d.ts` 和 `urijs.d.ts` 是需要维护的声明。
    生成声明按其输出目录排除，第三方声明按来源明确排除。
-   `packages/cesiumCore/src/` 若属于 MapZeta
    自行维护，应纳入格式规范；`upstream/` 不纳入。
-   新发现的冻结源码、golden及第三方样本按精确路径补入排除清单，不能把整个测试目录
    设为豁免。`widgets/Source/` 同样纳入人工源码范围。
-   `.prettierignore` 不会自动约束 ESLint。ESLint 的全局忽略规则也须排除相同保护范围；
    入口范围检查应确保两者不会因目标展开差异扫描到快照、上游代码或生成物。

### 14.4 推荐 ESLint 规则方向

本轮实际启用的是Babel7.28.5解析的TypeScript语法ESLint：curly、one-var和max-statements-per-line，666文件均已检查通过。one-var按工具原规则保留for初始化头多声明；不为lint改变循环作用域。

typescript-eslint8.72.2实测在TypeScript7.0.2加载时明确报不支持TS7.0，因此本轮不启用typed lint，也没有隐藏该错误或换用TS6编译器。下列Promise/类型质量规则仍是后续兼容工具可用时的方向，不是已通过的检查。语法lint通过不能写成typed lint全部通过。


使用 ESLint flat config 和与当前 TypeScript 版本兼容的
`typescript-eslint`。以下是规则方向，不是已经验证过的可直接安装版本清单。

| 规则方向 | 建议 |
| --- | --- |
| 未使用变量 | error；仅对有明确用途的占位参数配置 `_` 例外，不用前缀隐藏死代码 |
| `no-explicit-any` | 新/已治理代码error；真实native边界例外需就近说明，不全文件关闭 |
| 一致的类型导入 | 已治理TS启用；不在纯排版批次自动修改运行时导入 |
| floating / misused Promise | 有类型信息的目标启用error；显式核对错误归属与void语义 |
| 不必要的类型断言 | 经实际类型兼容验证后warn起步 |
| 非空断言 | 默认不启用全仓告警；审查索引/初始化/生命周期依据，不为消除`!`增加热路径检查 |
| 分支大括号 | 用`curly`等相应lint规则落实；单独审阅补括号的结构变更 |
| 多变量声明 | 用`one-var`等规则落实普通声明可读性；解构与循环头按实际语义处理 |
| 一致的命名 | 对新代码逐步启用，不改历史协议字段、ABI或必要的运行时私有字段 |
| import顺序 | 建议新代码遵循；历史重排单独审核，不自动修复副作用导入 |
| 复杂度/函数长度 | 仅作提示，不设全局硬失败或通过拆碎函数凑数 |

建议规则重点：

-   `@typescript-eslint/no-explicit-any`
-   `@typescript-eslint/consistent-type-imports`
-   `@typescript-eslint/no-floating-promises`
-   `@typescript-eslint/no-misused-promises`
-   `@typescript-eslint/no-unnecessary-type-assertion`
-   `curly`（分支大括号；结构整理阶段启用）
-   `one-var`（普通声明拆分；不机械改循环语义）
-   `no-constant-condition`
-   `no-unreachable`
-   `no-duplicate-imports`

如果某条规则与项目的固定容量数组、GPU ABI、typed array
或已有测试风格冲突，应针对性配置，而不是通过大量 disable 注释绕过。

Prettier负责排版，不会自动把所有无括号分支变为有括号分支，也不保证命名、变量声明
和职责拆分符合本文。lint配置需覆盖这些目标，但初期只检查，不执行全仓
`eslint --fix`、import排序或成员排序。不能把所有可自动修复的改动都称为纯格式化。

typed lint 必须能获得对应文件的真实工程类型信息。按main/render/resource/tests及
Node工具的工程边界配置；不把不在TS工程内的 `.mjs` 强行纳入一个全仓type-aware规则集。
JS文件先执行适用的语法规则；需要typed lint时再单独验证JSDoc/工程配置，不为此改变
现有产品编译合同。TypeScript 7.0.2兼容性须实际验证，不能只关闭不兼容警告。
若某项暂不能启用，明确记录未覆盖项，不能把语法lint通过称为typed lint全部通过。

### 14.5 已采用的统一入口

保留现有typecheck、test和build脚本。新增format、format:check、lint和style:scope，均由 `tools/typescriptStyle/runTypescriptStyle.mjs` 读取同一 `scopeConfig.json`；实际脚本带Node V8内存上限，不自动安装依赖或启动浏览器。

```bash
npm run style:scope
npm run format:check
npm run lint
npm run typecheck
```

`npm run format` 只格式化已准入TS范围：先证明AST/类型/字符串与模板内容等价，再核对刚读取的源身份后写入。它不补控制块、不拆声明、不排序import或类成员。`format:check`、`lint`、`style:scope`均不写TS源码。

统一范围覆盖src、tests、widgets、packages/cesiumCore的.ts/.tsx/.mts/.cts；保护目录和7个精确文件由scopeConfig管理。自有声明纳入，meshopt上游声明单独保护。ESLint读取同一配置产生全局忽略；Prettier原生命令的.prettierignore也保持相同精确保护。当前没有TSX文件，已为新TSX配置独立jsx语法解析，不把未来新文件默认为已经通过。

`structureTypescript.mjs` 是本次受审计的结构迁移工具，不被format/lint自动调用，也没有日常自动执行的package script。它只补既有控制块、按原序展开普通声明、分行既有JSDoc标签；再次使用前必须另建快照、明确范围并保留完整等价性报告。不得以这个工具名义自动重构业务或拆文件。

新工具已验证在Node24.15.0/TypeScript7.0.2工作区运行；所锁直接与新增传递包的engines覆盖既有Node>=22.0.0。没有静默抬高项目Node门槛，既有依赖版本及脚本保持。

### 14.6 CI / 本地门禁顺序

建议新代码及已治理范围的门禁顺序：

``` text
format:check
    ↓
lint
    ↓
typecheck
    ↓
targeted unit tests
    ↓
targeted browser / GPU acceptance
```

不是每次格式化都要运行所有大型 GPU
性能测试。测试范围按改动影响确定；不得因 lint/format 引入新的 GPU
等待或性能测试预算。

纯排版批次检查改动范围、类型和受影响的既有测试；不为换行专门新增镜像测试。
import、字段初始化顺序、控制流、所有权、Shader ABI或算法发生变化时，按对应语义
变化验证，不能借“格式化”跳过必要检查。已通过的格式批次也不无理由重复性能长测。

格式化会改变源码SHA、行号和source map。保留旧快照和原验收记录，记录格式化前后
的身份及纯排版差异；不改写历史SHA，不把旧GPU结果说成新源码已重新实测。
需要复用既有行为证据时，明确等价性依据和本轮实际执行的检查。

------------------------------------------------------------------------

## 15. 代码审查清单

每个新模块或重要修改，至少审查以下项目：

### 可读性

-   [ ] 是否存在多条语句压在一行？
-   [ ] 条件和状态变更是否能快速定位？
-   [ ] 变量名是否表达单位和语义？
-   [ ] 函数是否承担过多职责？
-   [ ] 注释是否说明真实不变量，而不是重复代码？
-   [ ] 类成员和 import 是否遵守模块约定？

### TypeScript

-   [ ] 是否避免无理由 `any`？
-   [ ] 外部输入是否在边界运行时验证？
-   [ ] Optional / `undefined` / `null` 语义是否明确？
-   [ ] 类型导入是否使用 `import type`？
-   [ ] 导出 API 是否具有清楚的类型和返回语义？
-   [ ] 是否存在不必要的断言或类型逃逸？

### MapZeta 架构

-   [ ] 是否保持 main/render/resource/shared 边界？
-   [ ] GPU 资源 owner 是否唯一？
-   [ ] 异步结果是否在发布边界检查 generation/owner？
-   [ ] 是否复用既有 Backend、Registry、FrameTransaction 和 FrameGraph？
-   [ ] 是否引入额外 Worker RPC、queue submit、timer 或 completion
    wait？
-   [ ] 是否在稳定帧新增对象、数组、Map/Set 或序列化？
-   [ ] WGSL ABI、单位和坐标系是否明确？

### 测试

-   [ ] 测试名称是否描述行为？
-   [ ] 是否保留原有关键断言？
-   [ ] 是否选择了与改动风险相匹配的 CPU / browser / GPU 测试？
-   [ ] 是否区分 mock 证据和真实 GPU 证据？
-   [ ] Cleanup 是否覆盖失败路径？

------------------------------------------------------------------------

## 16. 本轮全项目 TS 实施记录

2026-11-15 用户明确授权全部项目自有 TypeScript 可读性整理，暂不拆文件；本轮授权替代原稿的三文件试点与后续逐目录扩大方案。既有 JavaScript 不批量格式化，只编写必要的新样式工具。不能因本文一般适用TS/JS，就把本轮范围扩大到历史脚本。

### 16.1 准入范围

统一入口使用 `tools/typescriptStyle/scopeConfig.json`，覆盖src、tests、widgets与packages/cesiumCore的项目自有.ts/.tsx/.mts/.cts（含维护声明）。扫描673项，纳入666，精确保护7项：两份meshopt上游声明，以及solarBloom、cesiumHdrDisplay、hdrComposition、surfaceColorProfiles、temporalResolve的独立原始数值payload。真正的Reference执行包装、originalLookup算法和维护型shaderContract输入fixture仍纳入，不能按名称或fixtures目录整体豁免。

node_modules、历史证据、生成物、上游、WGSL和根正式dist不由样式工具改写。验证时仅允许既有计算包构建正常重生packages/cesiumCore/lib，派生差异单列；确定性upstream/index.d.ts须维持原SHA。

### 16.2 实施顺序与事实

1. 已冻结全部原始源码/配置/规范来源及SHA；来源规范SHA为4bd21597470149ec65dbd1de9fe2f4dca75412beb4e39201d96edba5d7db8379。
2. 纯格式阶段已覆盖666项：664项整理、2项原已符合，格式后完整快照和类型/运行时AST、模板raw/cooked、注释/编译指令检查单独保存。
3. 后续结构阶段仅补透明控制块、按原求值顺序展开普通多声明、将既有JSDoc块标签独立分行；for头、export、label/else绑定、字段初始化、运行时#private、许可与字符串内容保持。
4. 最终666格式检查与语法lint均为0问题，四个strict项目通过，隔离构建3入口/536输入通过。完整CPU1956项中1953通过、3个旧协议版本断言失败；主审已用before原源码复现相同3个失败，本批不降低或修改期望。
5. 不运行GPU/native/性能预算，不覆盖根正式dist，不把历史GPU结果当新源码实测。

本轮证据：`.ai/subagents_tasks/2026-11-15/typescript-readability/`。新增工具的语法解析不依赖TS7已移除的旧compiler API；typed ESLint已实测不兼容而未启用；错误证据保留，不能把语法lint写成typed规则通过。

### 16.3 日常门禁

format、format:check与lint必须使用同一维护范围配置。check模式只读；write模式逐文件核对输入身份和等价性，不自动整理import或成员。新增文件不得绕过保护路径，扩展范围需明确登记理由。

本文及AGENTS引用不宣称已接入CI；实际本地脚本、依赖版本、命令与检查数量以最终交付记录为准。

------------------------------------------------------------------------

## 17. 对 AGENTS.md 和技能文件的修改建议

当前 `AGENTS.md` 已经明确 TypeScript
strict、模块边界、输入验证、热路径和 GPU
所有权约束。建议不要把本文件全文复制进去。

只增加一条引用：

``` md
- TypeScript/JavaScript 排版、命名、函数、注释、类型、测试和静态检查统一遵守 [TypeScript 编码规范](docs/typescriptCodingStandards.md)。格式化/静态检查不得改变架构边界、GPU 生命周期、热路径分配和已验收行为。
- 本项目 TS/JS 注释采用该规范第8节，覆盖通用 Node/JS 技能中的全函数注释模板和机械修改信息要求；公共参数、所有权、ABI、许可和错误语义说明仍须完整。
```

`.skill/mapzeta-dev/SKILL.md`
是项目开发技能的唯一维护源。建议在其合适位置增加相同的简短引用，并明确：

-   修改 TS/JS 后按统一清单运行受影响文件的 `format:check` 和已启用lint规则；尚未覆盖的
    typed lint项目如实说明，不回退成全仓自动修复。
-   逻辑变更仍运行对应 typecheck 和测试。
-   不对 upstream/generated/golden payload 做格式化。
-   不在格式化提交中混入算法或性能变更。

不要把完整规范复制到 `AGENTS.md` 和 Skill 中形成三份不同步的规范源。
本轮已在AGENTS.md引用本文并明确注释专项边界；按任务不修改项目Skill正文。

------------------------------------------------------------------------

## 18. 明确不采用的做法

1.  不因行数超过固定阈值就强制拆类/拆文件。
2.  不强制每个函数少于 20 行。
3.  不要求每个局部变量都显式写类型。
4.  不禁止所有 `!`、所有类型断言或所有 `any`
    历史使用；对新增代码按规则治理。
5.  不把所有对象都改成 class。
6.  不为统一状态表达而创建通用状态机框架。
7.  不为每个函数增加 JSDoc。
8.  不把 WGSL 当 TypeScript 使用同一套格式化配置。
9.  不格式化第三方 upstream、构建产物、机器生成文件和大型数值 fixture。
10. 不在一次提交中混合全仓格式化、业务重构、shader 改动和性能优化。
11. 不以 lint/format 通过代替 CPU、浏览器、真实 GPU 和像素验收。
12. 不为了"代码更优雅"增加每帧对象、数组、闭包、Promise、Map/Set、GPU
    Buffer 或 BindGroup。
13. 不把 `_private` 与 `#private` 当作纯命名替换，也不自动重排字段初始化或副作用导入。
14. 不以消除 `!` 或满足全函数模板为理由增加重复检查和空洞注释。
15. 不覆盖格式化前的验收快照、源码SHA或失败记录，不把旧GPU结果冒充本轮实测。

------------------------------------------------------------------------

## 19. 最终规范决定建议

建议评审通过后采用以下项目基线：

-   **排版：** Prettier，2 空格、LF、分号、单引号、110 字符建议宽度。
-   **静态质量：** 当前启用ESLint语法规则；typed-eslint与TS7尚不兼容，`any`、Promise、类型导入等typed质量规则未宣称完成。
-   **类型：** 保留现有 strict 配置和自定义 `npm run typecheck`。
-   **命名：** PascalCase 类型、camelCase
    值、布尔语义前缀、数值单位后缀；类型级private默认 `_`，保留有运行时依据的 `#`。
-   **结构：** 一行一个主要语义，函数职责清晰，类成员有序。
-   **注释：** 说明不变量、所有权、单位、ABI 和失败语义。
-   **性能：**
    初始化与热路径分离，不为规范引入额外分配、提交、等待或动态分派。
-   **治理：** 本轮按用户授权覆盖全部项目自有TS，纯格式与结构证据分开；既有JS仅后续另行授权治理。

**本文件定义的是编码和可读性规范，不授权任何产品行为、架构、Shader
ABI、线程模型、GPU 生命周期或测试门禁变更。**
