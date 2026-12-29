# Agent Note: 已禁用的预设智能体在智能体服务中保持可配置

Status: implemented

[English](2026-12-04-disabled-local-agent-settings.md) | 中文

## Problem

禁用一个预设的本地智能体会归档其 Agent 记录。此后智能体服务详情页会禁用已归档预设的高级设置入口并拒绝打开编辑器，导致已禁用的智能体无法从设置中恢复，其已检测到的 CLI 也无法在设置中卸载。用户将其理解为内置的 Claude Code、Codex 和 Cursor 智能体既不能启用也不能删除（CherryHQ/cherry-studio#26052）。

另外，安装 Pi、Kimi 等 npm/uv 智能体时，托管环境错误既没有给出具体路径，也没有说明纠正步骤。

## Decision

- 已归档的预设智能体保留可用的高级设置入口。在智能体禁用状态下，打开设置、恢复（保存即重新启用）以及卸载符合条件的已检测 CLI（系统或 mise 安装）都可用。恢复流程同时接受预设与自定义智能体的启动设置修改，因此高级设置中的启用操作可以在恢复同一智能体的同时保留可执行文件、参数、环境变量与浏览器控制的编辑。
- 托管环境安装与包升级失败现在区分触犯路径：Cherry 托管的包管理器可执行文件返回 `managed_executable` 并要求改用系统的管理器可执行文件；托管的安装目标返回 `managed_runtime`（`detail` 为被命中的托管目标）并要求将管理器指向系统安装位置。通过 registry 安装且使用 npm/uv 分发包的智能体与预设 npm 包走同样的托管环境检查。

## Alternatives considered

- 对已禁用的智能体隐藏卸载，只用启用开关恢复：被拒绝，因为 CLI 未安装时开关无法恢复，而且卸载仍会被禁用的设置入口挡住。
- 把智能体服务的安装重定向到 Cherry 托管工具链而非拦截：被拒绝，因为这类安装按设计是系统级的（会影响使用同一 CLI 的其他应用）；托管安装归“依赖管理”视图负责。

## Consequences

预设行永久保留；禁用只归档 Agent，卸载只移除符合条件的已检测 CLI（系统或 mise 安装）。检测来源为 `bundled` 的安装仍然不提供卸载入口，与 [SDK 回退说明](2026-11-28-claude-cli-sdk-fallback.md) 一致：Cherry Studio 不会经由包管理器路径删除自带的二进制文件。

## Verification

- Regression — `pnpm test:main src/main/services/cliHost/__tests__/LocalAgentInstallService.test.ts -t "managed"`：9 项通过，覆盖托管全局 prefix（`managed_runtime`）、托管包管理器命令（`managed_executable`）以及 registry 解析的 npm 三种情形，均返回带托管路径 `detail`。纯二进制 registry 条目（例如生产环境 OpenCode）按设计在 npm/uv 检查之前走二进制路径。
- Regression — `pnpm test:renderer src/renderer/pages/localAgents/components/__tests__/LocalAgentDirectory.test.tsx -t "archived agent"`（2 项通过）、`-t "restores an archived preset agent with edited launch settings via Enable"`（1 项通过）与 `-t "keeps uninstall reachable for a disabled preset agent"`（1 项通过）：已归档预设智能体的设置入口保持可用，对话框可打开，启用操作携带修改后的启动设置完成恢复，检测到 CLI 路径时提供卸载。
- Regression — `pnpm vitest run --project main src/main/ai/agents/__tests__/AgentJobsService.test.ts -t "executable override"`：修复后 1 项通过；撤销 `AgentProviderService` 中的网关清理后同一测试失败（`expected 'test-provider::test-model' to be undefined`），证明其可区分该故障。恢复后的 Kilo 预设回退到 CLI 自身模型（`native-default`），不再保留无法启动的 Cherry 网关选择。
- Regression — `pnpm vitest run --project main src/main/ai/agents/__tests__/AgentJobsService.test.ts -t "restores an archived preset with edited launch settings and browser policy"`：修复后 1 项通过，且修改后的设置与浏览器控制策略从 SQLite 存储中读回验证；故意在 `restoreAgentTx` 中丢弃 `browserControl` 时同一测试失败（`expected "browserControl": "disabled", received undefined`），撤销该故障后再次通过，证明该持久化测试可区分此故障。
- `pnpm i18n:check`、`pnpm typecheck:node`、`pnpm typecheck:web`，以及相关文件的 oxlint/ESLint/oxfmt：全部通过。
