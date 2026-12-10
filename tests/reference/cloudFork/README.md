# 固定社区云上游测试

上游测试原文位于 `artifacts/migration/cloudForkReference/reference/`，避开根 `tsconfig.tests.json` 的 `tests/**/*.ts`。本目录只放隔离执行包装，不更改根测试/依赖配置。

从 `C:/gitcode/web/mapzeta` 执行：

```powershell
node --max-old-space-size=2048 tests/reference/cloudFork/runUpstreamTests.mjs tools/cloudForkReference/runtimeConfig.json .ai/subagents_tasks/2026-11-12/cloud-fork-reference/runs/<run-id>
```

runner 核对显式配置中的依赖版本，在 `.tmp/.build/cloudForkReference` 生成只负责路径解析的 barrel，执行真实 Vitest，保存 stdout/stderr、JSON reporter、退出码和配置/runner/barrel 哈希。传给 Vitest 的配置路径与证据记录相同。

本次 9 个原样文件、30 个测试通过。断言内容、上游已有 mock/spy 保持原样。它们证明 CPU/节点状态合同，不证明 native GPU raymarch 或视觉效果。映射、缺口及素材验证命令见 `docs/cloudForkReference.md` 和 `artifacts/migration/cloudForkReference/testMapping.json`。
