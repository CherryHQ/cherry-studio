# Agent Note: 引入 Knip 死代码检测与 CI 门禁

Status: implemented

[English](2026-12-12-knip-dead-code-detection.md) | 中文

## 问题

仓库各工作区长期积累了未被引用的源码文件、多余导出/类型，以及仅被单元测试导入的生产文件，但此前缺乏跨模块的自动化死代码检测门禁。现有 linter 只能发现单文件内未使用的局部声明，无法识别跨模块死代码或仅测试使用的死文件。

## 决策

在根目录 `knip.json` 中为全仓工作区配置 Knip，并通过 `scripts/knip-report.ts` 与 `.github/workflows/ci.yml`（`basic-checks` 中的 `deadcode` 校验组）接入 CI。

`scripts/knip-report.ts` 同时执行 `knip` 与 `knip --production` 并做差集，从而把**完全无导入**（`knip`）与**仅测试导入**（`knip --production` 减去 `knip`）区分统计，覆盖 `files`、`exports`、`types`、`nsExports` 与 `nsTypes`：

- `pnpm knip:check`（CI 门禁）对所有 `unimported` 问题（`files`、`exports`、`types`、`nsExports`、`nsTypes`）以及 `test-only` 的 `files` 执行阻断；`test-only` 的 `exports` 与 `types` 仅作报告展示不阻断，以便保留仅供单元测试使用的内部辅助导出。
- 保持 `ignoreExportsUsedInFile: false`，继续识别仅在文件内部使用的冗余 `export` 关键字。
- 对内部未发包子包 `packages/ui` 启用 `"includeEntryExports": true`（并在 `ignoreIssues` 中忽略 `packages/ui/stories/**`），同时将 `packages/ui/src/index.ts` 的 `export * from './utils'` 收窄为显式重导出（`export { formatErrorDetails } from './utils'`），避免测试中的命名空间类型导入掩盖未使用的入口导出。
- `scripts/knip-report.ts` 通过 `process.execPath` 执行 JS 形态的 `npm_execpath`，当遇到 Windows Corepack `.cmd` shim 或缺少 `npm_execpath` 时直接通过 `process.execPath` 调用解析出的 `knip` JS 入口，避免无 shell `spawnSync` 失败。
- 通过 `ignoreIssues` 而非 `ignoreWorkspaces` 忽略 9 个已公开发布 npm 的工作区子包（`ai-sdk-provider`、`aiCore`、`extension-table-plus`、`file-preview`、`gen-ui-protocol`、`provider-registry`、`remote-protocol`、`remote-transport`、`web-search`），既不拦截或裁剪对外公开 API，又保留其向未发包 `@cherrystudio/ui` 的跨包导入追踪。`@cherrystudio/ui` 因在 `.changeset/config.json` 中被忽略而继续接受检测。
- 对自动生成文件（`packages/ui/src/components/icons/**`、`packages/agent-runtime-codex/src/protocol.ts`、`src/renderer/routeTree.gen.ts`）以及 TypeScript 模块声明合并目标 `src/main/core/job/jobRegistry.ts` 配置 `ignoreIssues`，在保留依赖图边的前提下屏蔽生成符号与声明合并误报。

## 考虑过的替代方案

- **使用 `ts-prune`、`depcheck` 或 `unimported`**：对 monorepo 多工作区、Vite/Electron 入口插件以及“仅测试导入 vs 完全无导入”差集支持不如 Knip 完整。
- **使用 `ignoreWorkspaces` 忽略已发包**：会切断已发包（如 `packages/file-preview`）指向未发包 `@cherrystudio/ui` 的导入边，导致误报。
- **对 `test-only` 导出/类型一并阻断**：会误伤约 853 个导出和 281 个类型（仅供单元测试直接导入验证的内部接口），或迫使引入无意义的转发包装。

## 影响

- CI（`basic-checks` -> `deadcode`）会在未发包代码中出现无导入文件/导出/类型，或出现仅由测试导入的生产模块文件时失败；纯测试辅助代码应置于 `__tests__/` 或 `tests/` 目录。
- `test-only` 的导出/类型统计仍会展示在 `pnpm knip:report` 与 GitHub Step Summary 中，供维护者后续精简参考。
- 新增对外发布的 npm 子包时，需同步在 `knip.json` 的 `ignoreIssues` 中补充对应规则（停止发包时移除）。

## 验证

- Regression — `pnpm knip:check`: confirms zero unimported files, exports, types, or namespace items (including `packages/ui` entry exports) and zero test-only files across unpublished workspaces.
- Regression — `pnpm test:scripts scripts/__tests__/knipReport.test.ts scripts/__tests__/validationPlan.test.ts scripts/__tests__/validationWorkflow.test.ts`: verifies Windows-safe Knip spawn resolution, `deadcode` group selection, CI step wiring, and required-gate checks.
