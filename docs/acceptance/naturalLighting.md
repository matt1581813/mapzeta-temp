# 自然照明数值与配置验收

2026-10-29，北京时间。CPU 准备切片通过；普通场景的照明通知、天体历表、环境合成、HDR/display 仍未接入。

## 实际实现

- `shared/environment/NaturalLightingConfiguration`：完整替换、原默认值、不可变 Color/配置、等值不通知、错误不覆盖旧状态。默认月光禁用、满月参考0.25 lux、曝光EV100=15。入口拒绝可执行 getter，Color 组件只在配置变化时捕获。
- `render/features/environment/lighting/NaturalLightingState`：把真正的光源/天体变化发布为不可变物理快照，旧快照不被调用者污染。显式 lux（包括0）优先于保留的旧 intensity；兼容比例为50000，SunLight 原默认 intensity=2 对应100000 lux，这不是把Cesium intensity本身声明为SI单位。
- 方向光输入表示发射方向，发布时反向；天体输入本来指向光源，不反向。月光保存真实ECEF位置，以免仅距离变化被当作无变化；只应用一次原Lambert月相亮度。禁用月光时，其颜色/位置/参考照度变化不污染有效GPU光照revision。
- `shared/lighting/NaturalLightingGeometry`：原视差/角半径、相位角和Lambert亮度数值体。它不是天文历表或食现象解算器。
- `shared/color/SceneColorEncoding`：原`1/65536`场景存储尺度、手动EV100、配对preExposure和sRGB解码。曝光范围沿原f32/FP16约束；在配置/资源准备边界计算，稳定帧不重复校验或派生。

物理快照没有曝光字段。显示曝光变化可以更新配置revision，但相同物理光照仍保留原snapshot/revision；未来显示owner消费曝光，不让其重生成Sky/AP。

这些模块尚未从普通入口可达；本切片没有增加pass、纹理、RPC或帧任务，没有改动当前影像画面。

## 原测试与适配

来源以正式`candidate-K993vT/manifest.json`和sourceStore为准。9份相关源码/规格在新实现前冻结于`artifacts/migration/naturalLighting/reference/manifest.json`。

14项原照明状态/配置断言体完整保留，使用实际MapZeta类和固定core的数学/颜色。测试中的旧SunLight/DirectionalLight实例改为同默认intensity/color/direction的显式输入记录；此处只需要输入数据，不实现或宣称Cesium属性别名、监听器和完整Light类已经迁移。适配脚本与记录一并保留。

9项补充检查覆盖配置/Color getter不执行、EV与物理revision隔离、独立固定几何、sRGB边界、曝光存储比例/一档EV/preExposure关系、真实FP16数值上界和不可表示输入。

## 测试结果

- `npm test`：1382/1382，0失败/跳过；两个original-suite wrapper内分别执行46项既有大气原规格和14项照明原规格。
- `npm run typecheck`：四环境strict通过。
- `npm run build`：普通三入口、147产品输入，Scene14/Resource9保持不变；普通源码及JS输出与视角LUT检查点相同。
- 54组浏览器证据核对通过：普通JS来源/输出不变，但buildMetadata本身身份变化使14组关联门禁重新执行，40组按全部同SHA复用。本切片没有新照明GPU消费者，不能把这些回归当作照明画面验收。

实现前缺失模块的失败已保留。新增月相补充测试首次错误要求浮点新月值严格等于0；原公式返回约3.9e-17。仅将新增测试改为1e-15端点舍入门限，产品公式和14项原断言均未修改；失败日志保留。

## 未完成事项与下一功能

- 普通Viewer的environment初始化/更新/通知、NaturalEnvironment current/pending和实际光源采用。
- pinned `@cesium/core 0.1.0`不导出旧天体历表；需要迁移真实必要计算，不能伪造太阳/月亮轨迹或因缺失省略天体功能。
- 原60组analytic aerial sampling、普通SceneColorTarget大气/天空合成、日月/太阳透射/Bloom、双HDR和TAA。
- 主屏实际分辨率20层完整性能、CPU/GPU/显存/JS/GC及长尾；本轮无此类测量。129层测试保持停止。

完整14模块与首版仍active。检查点见`artifacts/migration/naturalLighting/checkpoint/`；前置完整可回滚基线为`atmosphereView/checkpoint/sourceSnapshot/manifest.json`。回滚未执行，恢复先核对后续用户修改，新增路径按同盘安全回收；未删除文件、初始化Git、提交或替换旧正式Worker。
