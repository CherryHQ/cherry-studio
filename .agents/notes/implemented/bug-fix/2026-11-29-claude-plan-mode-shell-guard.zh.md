# Agent Note: 在 Claude Code Plan 模式下强制执行只读 Shell 守卫

Status: implemented

[English](2026-11-29-claude-plan-mode-shell-guard.md) | 中文

## Problem

在 `permission_mode = 'plan'` 下，Claude Code 运行时仅禁用并拒绝了原生文件写入工具（`Edit`、`MultiEdit`、`NotebookEdit`、`Write`）和全局安装包命令，却未对 `Bash` 与 `PowerShell` 的写入及状态变更加以约束。诸如 `printf 'x' | tee ./new-file.txt`、heredoc/输出重定向（`>` / `>>`）、`cp`、`rm`、`mkdir` 以及会修改状态的 `git` 子命令都会绕过 `CLAUDE_TOOL_GUARD_RULES`，并在 SDK 跳过 `canUseTool` 或用户配置自动放行 shell 工具时静默执行。

## Decision

在 `CLAUDE_TOOL_GUARD_RULES`（`src/main/ai/runtime/claudeCode/guardRules.ts`）中新增 `shell-plan` 拒绝规则，同时覆盖 `PreToolUse` 钩子与 `canUseTool`。当 `permissionMode === 'plan'` 且工具为 `Bash` 或 `PowerShell` 时，调用 `commandPolicy` barrel 导出的 `isReadOnlyCommand`（`src/main/ai/toolApproval/commandPolicy/readOnlyCommand.ts`），复用并扩展了返回 `redirections` 的 `resolveInvocationCommands`。

仅当命令 AST 完整解析且所有子命令、包装器、环境变量赋值和重定向都可证明为只读时才放行；其余情况一律以 `SHELL_PLAN_DENIAL` 拒绝，并提示模型完成规划后调用 `ExitPlanMode`。

## Alternatives considered

- 在 `plan` 模式下无条件禁用 `Bash` / `PowerShell`：会破坏正常的只读代码探索（`ls`、`cat`、`git status`、`git diff`、`rg`、`find`）。
- 维护写操作黑名单（`tee`、`cp`、`mv`、`rm`）：容易被输出重定向、内联解释器、写参数标记（`sort -o`、`sed -i`、`rg --pre`）或未知可执行文件绕过。
- 改为交互式审批（`effect: 'ask'`）而非 `deny`：与 `file-write-plan` 及 `global-install-plan` 语义不一致，也弱于 Pi 运行时的只读 `PLAN_BLOCK`。

## Consequences

- 在会话退出 `plan` 模式前，所有不在只读白名单中的命令（包括通过 `bash`、`python`、`node` 运行的脚本以及动态可执行名）都会被拒绝。
- 由于 `toolGuardHook` 运行于 `PreToolUse` 平面，`Bash` 和 `PowerShell` 在主轮次、子代理调用以及存在 `.claude/settings.json` 放行规则时都保持一致的 fail-closed 约束。

## Verification

- 回归 — `pnpm test:main src/main/ai/runtime/claudeCode/__tests__/guardRules.test.ts`：130 项测试全部通过；`plan` 模式下 21 个非只读 `Bash` 与 `PowerShell` 写入用例修复前均失败（返回 `undefined`）、修复后均返回 `shell-plan` `deny`，10 个只读探索命令保持放行且其他权限模式不受影响。
- 回归 — `pnpm test:main src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts`：155 项测试全部通过；验证 `plan` 模式下 `hooks.PreToolUse` 与 `canUseTool` 均会拒绝 `printf 'x' | tee ./new-file.txt` 并放行 `git status`。
