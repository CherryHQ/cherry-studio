# Agent Note: 让 Agent 会话 fork 清理收敛

Status: implemented

[English](2026-12-12-agent-session-fork-cleanup-convergence.md) | 中文

## 问题

fork 与 edit-and-resend 操作会在 `feature.agents.forks` 下发布资源清单，并记录每个已发布产物的 `dev:ino` 身份。发布成功后清单会保留，供之后的恢复流程回收文件。每次会话删除都会调用 `AgentSessionForkOperations.recover()`，而它会扫描全部清单，所以恢复是共享路径，不是单会话路径。

清理无法收敛。`cleanupOwned` 在第一个「记录身份与磁盘文件不符」的已发布产物上抛出 `Fork file ownership changed`，在回收任何其它资源之前就中断了整个清理周期，清单因此原样留下。`recoverOnce` 把这个错误吞成一条 `Fork cleanup remains pending` 警告，清单仍在，于是之后任意一次删除都会重试同一份无法解决的清理、重复打印同样的警告。workspace 与暂存目录身份不可证、产物被替换成符号链接、已发布目标的父目录被替换成普通文件（`lstat` 返回 `ENOTDIR`，此前未按「不存在」处理）也都走这条永久重试路径。

同一删除路径还会在窗口期覆盖用户的选择：History 顺序为 `A, D, B, C`，从 `A` 归档 `A` 与 `B`，从 History 返回后在侧栏选中存活会话 `B`，若发生部分失败（例如 `B` 忙），已卸载的 History 回调仍会把选区切到 `D`，因为批删结算期间 `B` 仍被标为 pending。渲染层也在删除在途期间继续读取该会话的消息投影。

## 决策

恢复流程改为先分类再动作，并且先持久化结论、再报告。对每个已发布产物先证明目标身份：身份可证的删除；身份不可证的从清单的待清理列表中移除，并在只打印一次 `Fork published artifacts retained because ownership could not be proven` 警告之前写回清单。workspace 或暂存目录身份不可证时同样走终态保留，但写回清单的结果不同：workspace 不可证会持久化 `workspaceDisposition = 'retained'` 并只告警一次；暂存目录不可证时，只有存在 native 准备项才保留清单（`nativeDisposition = 'retained'`），否则清单会从 journal 中移除，之后只告警一次。`isMissing` 在**已发布产物的目标查询**上把 `ENOENT` 与 `ENOTDIR` 一并视为路径不存在，父目录被替换成普通文件的已发布目标因此收敛而不是重试；瞬时 I/O 错误（`EBUSY`、`EPERM`、`EACCES`、`EIO`）仍然让本轮失败、留待下次重试，workspace 与暂存目录的身份校验遇到任何错误也仍然让本轮失败。

所有权守卫不削弱：身份不可证的产物一律不按自有产物删除，路径逃逸检查仍然抛错。

渲染层方面，批量删除把受影响的 id 放在共享的 pending 存储里。批删结算期间 `AgentPage` 抑制该会话的消息投影并保留 tab 标题；延后的邻居选择只在该选区确实被本批归档时才推进，用户从侧栏选中的存活会话在部分失败后得以保留。

## 考虑过的替代方案

- 在 `rm` 之前再次校验目标身份。这会缩小「证明所有权」与「删除」之间的窗口，但 POSIX 的 `lstat` 加 `rm` 本身不是原子操作，无法真正关掉它；代价是额外的 stat/symlink/missing/重试分支，以及为需要多重条件同时成立的窗口补竞态测试。
- 身份变化时照样删除。已否决：那会删掉一个无法证明属于我们的文件。
- 在待删期间把当前会话快照整体置为 `null`（已采用，代价已知）。另一种做法是只门控消息投影、仍把会话快照传给工作区面板，但那要动 `AgentChat.tsx` 与 `AgentRightPane.tsx`，为一条状态完全可恢复的失败路径新增生产文件并引入空会话边界。

## 影响

所有权不可证的产物在告警一次后从清单的待清理列表中移除，目标文件留在磁盘上供人工排查，而不再在之后每次删除时重试。批删结算期间会话中心显示空占位并沿用该会话的 tab 标题与图标；若被标为 pending 的会话归档失败且右栏本来打开了工作区文件 tab，那些 tab 与文件选区会被清掉、需要重新打开——对话数据不丢。所有权完好的会话保持原有的 fork、edit-and-resend 与清理行为。

## 验证

在 macOS arm64 上针对 `759ecb4e0b` 记录；两组新增回归在生产改动前失败、改动后通过。

- Regression — `pnpm test:main src/main/ai/agentSession/fork/__tests__/publication.test.ts` — 31 passed。
- Regression — `pnpm test:main src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts -t 'AgentSessionForkOperations recovery'` — 6 passed、246 skipped。
- Regression — `pnpm test:renderer src/renderer/pages/agents/__tests__/AgentBulkDeleteProjection.test.tsx src/renderer/components/history/__tests__/HistoryRecordsView.agent.test.tsx` — 55 passed。
- Regression — 对上列八个改动文件执行 `pnpm exec oxfmt --check` 与 `pnpm exec oxlint --deny-warnings` — 退出码 0。
- Regression — `pnpm typecheck:node` 与 `pnpm typecheck:web` — 退出码 0。

未验证：Electron 实机交互、Windows 与 Linux 文件系统行为、保留产物的手工清理流程。
