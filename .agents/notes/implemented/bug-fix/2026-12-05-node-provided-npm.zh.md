# Agent Note: 托管工具链中由 Node 提供的 npm/npx

Status: implemented

[English](2026-12-05-node-provided-npm.md) | 中文

## Problem

当 npm 随活动的 `node` 安装一起提供时，`mise ls --json npm` 为空，而 `mise which npm` 会解析到该安装目录内（`Toolchain/mise/installs/node/22.23.5/...`）。BinaryManager 要求独立的活动条目，因此 npm 快照退化为 `conflict`：安装以 `Tool installed but not runnable: npm` 失败，删除被 `cannot be safely removed` 阻止，所有 `npm:` Code CLI 安装都以 `missing_runtime: npm` 结束。

## Decision

将 `npm`/`npx` 视为由活动的 `node` 安装提供，而非独立条目。快照依据提供方安装进行证明（垫片解析到活动提供方内则为 `applied`，否则为 `broken`/`absent`），对它们永不报告 `conflict`。安装时直接采用可运行的提供方目标，缺失时确保 `node` 提供方（默认 `node@22`，遵循已固定的自定义 node 版本），不执行 `mise use npm`。仅由提供方提供的别名上的显式版本会在变更 node 之前被拒绝；已独立安装的条目走常规精确配方路径。没有独立条目的提供方别名的删除只删除定义，不触碰提供方。清单将提供方支持的条目报告为 `ready`，不把 node 版本误报为 npm 版本，并跳过它们的最新版本查询。Code CLI 系统安装保持仅系统策略，但现在返回可操作的指引（系统 Node.js 或高级可执行文件路径覆盖；uv 托管目标则提示 `UV_TOOL_DIR`/`UV_TOOL_BIN_DIR`）。

## Alternatives considered

- 将 `npm` 作为独立 mise 工具安装（`mise use -g npm@x`）：会创建 mise 对 node 自带 npm 不跟踪的影子条目，与 shipped 工具链不一致。
- Code CLI 安装静默回退到托管 npm：违反拒绝重定向到 Cherry 托管环境的仅系统安装约束。
- 保持裸 `missing_runtime: npm`：当仅存在托管工具链时，用户没有可发现的下一步。

## Consequences

提供方支持的 npm/npx 卡片保持可重试、可删除；删除别名永不卸载 `node`。仅由提供方提供的别名上的版本固定会在变更 node 之前被明确拒绝；未指定版本的别名采用可运行的提供方目标或确保 node 提供方，已独立安装的条目保持精确配方修复路径。不再对提供方别名查询 `mise latest npm`。Code CLI 的 `missing_runtime`/`managed_runtime` 失败现在会指导安装系统 Node.js（uv 托管目标则设置 `UV_TOOL_DIR`/`UV_TOOL_BIN_DIR` 到托管目录之外）或设置可执行文件覆盖。

## Verification

- Regression — `pnpm vitest run src/main/services/binaryManager/__tests__/BinaryManager.test.ts src/main/services/codeCli/__tests__/LocalAgentInstallService.test.ts`：349 通过、16 跳过，覆盖 node 提供的 npm applied/broken 快照、不触碰 node 的别名删除，以及清单 ready 且无版本误报。
- Regression — `pnpm vitest run src/main/services/binaryManager/__tests__/BinaryManager.test.ts src/main/services/binaryManager/__tests__/BinaryManager.integration.test.ts src/main/services/codeCli/__tests__/LocalAgentInstallService.test.ts src/renderer/pages/settings/DependenciesSettings/__tests__/EnvironmentDependencies.test.tsx`：418 通过、19 跳过。
- Regression — `pnpm docs:check`：链接、结构、frontmatter、notes、配对、术语和索引全部通过。
