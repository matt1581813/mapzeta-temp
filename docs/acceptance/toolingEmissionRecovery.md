# 类型检查生成物误入源码的恢复记录

2026-10-31。一次手动`tsc -p tsconfig.tests.json`遗漏`--noEmit`，在源码和测试目录产生471个JS旁产物。固化检查发现相对于已验收基线存在不应有的产品路径，拒绝记录；没有将这些文件算成产品修改。

## 事实与恢复

- 每个文件在已验收基线中均不存在，创建时刻均在实际命令的2026-10-30T22:48:45Z—22:48:48Z范围内，存在对应TS来源。
- 将同一tsconfig重新编译到`.tmp/.build/typecheckEmissionVerification`，**471个文件逐字节相同**，确认均为本次编译输出；没有凭扩展名猜测要回收的范围。
- 使用`C:/AI/tools/safe-delete.ps1`，ScopeRoot为`C:/gitcode/web/mapzeta`，执行同盘安全移动，批次`20261031-065628`。原路径分别位于项目`src/`和`tests/`；完整471项原路径/回收路径见[回收映射](../../artifacts/migration/performance/typecheckEmissionRecycleResults.json)。
- 回收路径形如`C:/AI/recovery/trash/20261031-065628__父目录名/gitcode/web/mapzeta/原相对路径`，未覆盖、未永久删除。全部源路径已移出、目标存在，并再次逐文件核验SHA；[验证记录](../../artifacts/migration/performance/emissionRecoveryVerification.json)显示回收SHA错误0、产品和core既有文件变化0。

## 证据影响

读取实际门禁构建输入后，只有`temporalPhotometry`和`temporalEnvironment`两组功能测试消费了生成物；恢复后只补跑这两组，全部通过。其余100组源码/输出仍匹配。原两组保留为被替代证据，当前102组的核验结果已纳入[firstReleaseAudit检查点](../../artifacts/migration/firstReleaseAudit/checkpoint/provenance.json)。

观察成本探针构建也消费了生成物；重新按纯TS来源构建并只做注释/空白格式化比较，两个Worker的可执行文本仍不相同，未据“可能等价”继续沿用。保留原六轮并标注不合格，另冻结且执行唯一一组六轮校正来源控制；没有反复重跑挑样本。

## 工具修正

四个检查工程继承的`tsconfig.base.json`现默认`noEmit:true`。成套构建在原声明输出步骤显式`--noEmit false --declaration --emitDeclarationOnly --outDir dist/types`；检查与发布输出的位置明确。

再次原样执行曾产生旁产物的检查命令，源目录不再输出JS。四环境严格检查通过；原1572项迁移/产品规格保持通过，随后测量算术/传输关闭/种子路径共12项检查也已加入，累计1584项通过。该数量不表示新增12个产品功能。

固化器另修正了一个证据读取问题：构建manifest包含时间，重新构建后不能拿今日live manifest代替旧门禁实际读取的字节。现在只对这一精确路径引用，使用其SHA完全相同的已保留manifest，并继续核验该manifest的全部真实源码/输出；没有忽略产品字节变化或放宽功能断言。
