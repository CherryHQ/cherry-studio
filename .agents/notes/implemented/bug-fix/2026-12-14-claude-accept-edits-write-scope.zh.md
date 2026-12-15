# Agent Note: Claude Code 的 acceptEdits 让 SDK 升级的文件写入保持审批

Status: implemented

[English](2026-12-14-claude-accept-edits-write-scope.md) | 中文

## 问题

在 `acceptEdits` 下，Claude Code 的工具策略快照只按工具名把 `Edit`、`MultiEdit`、`NotebookEdit` 和 `Write` 判为 `auto`。该模式下 SDK 自行放行工作目录内的编辑，不调用 `canUseTool`。只有它升级的编辑才会触发回调：路径在工作目录和附加目录之外，或者是 `.git/config`、`.claude/settings.json`、`.vscode/settings.json` 这类敏感文件。回调把每一次升级都变成了静默写入。PreToolUse 的 `workspace-escape` ask 也没有作用，因为 `canUseTool` 只对 shell 工具执行 guard 规则表。挂起的越界写入在用户切换到 `acceptEdits` 时也会被结算为批准，子 agent 升级的写入则被当作无人值守的后台工作直接放行。

[Bash 决策](2026-11-16-claude-accept-edits-bash-approval.md) 修复了 shell 命令上的同一问题。Pi 和 ACP runtime 已经按允许的根目录限制 `acceptEdits` 编辑。

## 决策

会话处于 `acceptEdits` 时到达的文件写入回调是 SDK 的升级，因此该模式按工具名的自动放行不适用于它，无论是首次判定还是这条审批之后的任何重新评估。`canUseTool` 现在对文件写入工具和 shell 工具都执行 guard 规则表，并传入与 PreToolUse hook 相同的 skill 根目录。`workspace-escape` 的 ask 构成审批保留：交互轮次和子 agent 会弹出确认，没有响应方时拒绝，只有 `bypassPermissions` 能解除。

在其他模式下挂起的审批，如果路径位于会话工作区、agent 数据目录或 skill 根目录内，切换到 `acceptEdits` 时仍会被结算。

## 考虑过的替代方案

- 像 Bash 修复那样去掉编辑工具在 `acceptEdits` 下的自动放行，会让挂起的工作区内写入在切换模式时不再被结算，而这是 [#25666](https://github.com/CherryHQ/cherry-studio/pull/25666) 加入的行为。
- 只检查允许的根目录，会让工作区内的敏感文件仍能被静默写入，因为 Cherry 没有复刻 SDK 的敏感文件清单。

## 影响

`acceptEdits` 下的越界写入和敏感文件写入现在都会弹出确认。没有响应方的轮次在没有 Full Access 时不能再写入允许的根目录之外。在 `default` 模式下挂起、写入工作区内敏感文件的审批，切换到 `acceptEdits` 时仍可能被结算，因为来自 `default` 的回调没有记录 SDK 是否会升级它。子 agent 和无人值守轮次对工作区内敏感文件的写入，在所有非 bypass 模式下沿用现有的后台 agent 规则。

## 验证

- Regression — `src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts`：在 `acceptEdits` 下使用真实策略快照，写入 `/outside/.zshrc` 或 `/workspace/project/.git/config` 的 `Write` 会等待审批；子 agent 的越界 `Write` 以消息形式请求审批；在 `default` 下挂起的 `Write` 切换模式后只在工作区内被结算；升级的 `acceptEdits` `Write` 在重新评估时保持挂起。五个用例在按工具名自动放行的实现上全部失败。
- Regression — 本地探针通过 native fixture 以 `acceptEdits` 驱动 SDK 0.3.311 CLI：工作区内的 `Write` 执行时未调用 `canUseTool`；越界 `Write` 以 `Path is outside allowed working directories` 调用了它；`.git/config`、`.claude/settings.json` 和 `.vscode/settings.json` 的写入作为敏感文件调用了它。
