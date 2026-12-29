# Agent Note: Pi Durable Bash 前台等待结束后继续执行长命令

Status: implemented

[English](2026-12-22-pi-durable-bash-wait.md) | 中文

## 问题

视频转码可能需要 15 分钟。目前，即使指定了 `run_in_background: true`，桌面端封装仍会在省略超时时补入 `timeout: 120`。Terminal Host 将其作为执行期限，Bash 返回运行中回执后，编码进程仍可能被终止。重试可能覆盖部分产物或重复产生其他副作用。

## 决策

仅调整支持托管后台执行且提供任务控制工具的桌面端 Pi Durable Bash 调用。缩小[默认 Shell 时限决策](../../archived/bug-fix/2026-11-12-pi-shell-default-timeout.md)的适用范围，沿用[共享终端契约](../architecture/2026-11-14-shared-agent-terminal.md)。沙箱内的 Bash、缺少任务控制工具的配置、PowerShell、持久终端及其他运行时保持原有行为。不得为了继续执行而离开沙箱。

### 两种计时规则

| 启动方式 | 前台等待 | 执行期限 |
| --- | --- | --- |
| 前台，省略 `timeout` | 120 秒后仍在运行则转后台 | 无 |
| 前台，显式指定 `timeout` | 最多等待 120 秒，若执行期限更早则以期限为准 | 到期停止 |
| `run_in_background: true`，省略 `timeout` | 启动获准后返回 | 无 |
| `run_in_background: true`，显式指定 `timeout` | 启动获准后返回 | 到期停止 |

Bash 参数说明和工具描述须以秒为单位解释两种计时规则。沿用原生参数校验。两者均从首次启动算起，审批耗时不计入。仅显式时限设置 `deadlineAt`。两者同时到期时优先停止。指定 900 秒的转码在第 120 秒转后台后还剩 780 秒。手动转后台同样保留原期限。输出活动不会重置计时。

### 归属与竞态

Pi Durable 选择策略。终端适配层限制前台等待时间，并请求现有的 `promote` 操作。只有 Terminal Host 能提交归属变更和执行超时终止。保留原进程、审批、执行标识和输出流。不得通过取消命令来结束等待、重启命令、追加 `&` 或创建第二套任务表。

仅在确认任务已由会话保留后，返回一次运行中回执，包含 `executionId`、`outputCursor`、有界输出和提前返回原因。说明如何使用 `shell_task_list`、`shell_task_read` 和 `shell_task_stop`。若进程先退出，读完输出并返回真实结果。若停止或超时先发生，报告对应结果。若转后台请求被拒，核对 Host 状态，尊重用户接管和已有的会话归属。对仍归本轮所有的执行走正常停止清理流程，报告失败并注明清理是否未获确认。

转后台后，停止当前 Agent 轮次或运行时重连均不终止任务。显式停止任务、删除会话、退出应用沿用现有清理规则。Shell 根进程退出时仍清理子孙进程。不承诺跨应用重启继续运行。

### 完成通知

[Bash 完成唤醒决策](../../implemented/feature/2026-12-22-pi-durable-bash-wakeup.md)为符合条件的托管根线程任务放宽下文、AC6 和[共享终端完成规则](../architecture/2026-11-14-shared-agent-terminal.md#background-execution-and-retention)中的空闲投递限制。其他任务仍保持被动投递。

立即更新现有任务记录。对已返回运行中回执的任务，在所属会话下一次请求模型时带上一条限长摘要，包括同一轮内的下一次请求。摘要包含执行标识、真实退出状态或停止原因以及输出游标。日志由任务读取工具按需获取。重连和重放时按执行标识去重。不得追加第二条工具结果或投递到其他会话。被动投递等待下一次请求。删除会话时丢弃待投递摘要。

## 考虑过的替代方案

- 调大默认值只会让更长的任务再次遇到问题。仅豁免主动后台执行，仍会中断被低估耗时的前台任务。
- 新增等待参数会要求模型再做一次耗时预测。现有回执和任务工具已经支持继续跟踪。
- 完成后自动发起模型轮次会在用户未请求时消耗额度，并改变会话调度。

## 影响

卡住的任务可能持续占用资源，必须让用户能看到并停止后台任务。原先等待 900 秒的调用方现在可能收到运行中回执，必须确认完成后才能使用产物。空闲模型要到下一次请求时才会获知结果。

## 验证

- AC1 — `src/main/ai/runtime/piDurable/durableShellTimeout.ts`、`src/main/ai/runtime/piDurable/durableDesktop.ts`、`src/main/ai/runtime/piDurable/durableDesktop.test.ts` 与 `src/main/ai/runtime/piDurable/durableShellTimeout.native.test.ts` 验证了短命令输出与退出状态保留、启动前拒绝无效时限以及不支持路径保持原有行为。
- AC2 — `src/main/ai/runtime/terminal/TerminalTools.ts` 与 `src/main/ai/runtime/terminal/__tests__/TerminalTools.native.test.ts` 验证了未指定时限的前台命令在等待窗后转后台、仅写一次启动与完成标记及按游标读取后续输出。
- AC3 — `src/main/services/terminal/TerminalService.ts`、`src/main/services/terminal/__tests__/TerminalService.native.test.ts` 与 `src/main/services/terminal/utilityEntries/__tests__/TerminalHost.native.test.ts` 验证了主动后台无期限运行及各启动/转后台路径下显式执行期限的强制终止。
- AC4 — `src/main/ai/runtime/terminal/__tests__/TerminalTools.native.test.ts` 与 `src/main/services/terminal/utilityEntries/__tests__/TerminalIntegration.native.test.ts` 验证了退出、停止、接管、手动转后台与拒绝转后台竞态下只产生一个真实结果且无遗留本轮任务。
- AC5 — `src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.native.test.ts` 与 `src/main/services/terminal/__tests__/TerminalService.native.test.ts` 验证了保留任务在 Agent 停止与重连后继续运行、停止/删会话/退出时清理进程树以及跨会话隔离。
- AC6 — `src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.native.test.ts`、`src/main/ai/runtime/piDurable/durableBashWakeup.native.test.ts` 与 `packages/agent-runtime-pi-durable/tests/followups.test.ts` 验证了完成/超时/用户停止摘要在所属会话下一次模型请求中仅出现一次并遵循已记录的唤醒例外规则。
