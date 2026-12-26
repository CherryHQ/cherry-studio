# Agent Note: 删除无引用的本地 Agent 连接

Status: implemented

[English](2026-12-04-agent-provider-prune-unreferenced.md) | 中文

## 问题

修改本地 Agent 的启动目标或环境变量时，会插入一行新的 `agent_provider`，并把 `agent_provider_binding` 指向它；删除 Agent 时只删除绑定。被替换的行从来没有被删除，所以每次修改都会留下一条过期连接，而且用户替换或删除凭证之后，每条旧连接仍保留着加密的凭证环境变量。被替换的行也不能当场直接删除：可恢复的 `agent_session_context` 通过自己的 `local_provider_id`（`ON DELETE RESTRICT` 外键）引用它，恢复会话时要沿用最初启动时的连接。

## 决策

`AgentProviderService.pruneUnreferencedTx` 删除所有既没有 `agent_provider_binding`、也没有 `agent_session_context` 引用的 `agent_provider` 行。`setBindingTx` 把 Agent 切换到另一个 provider 时，以及 `AgentService.deleteAgentTx` 删除了 Agent 行时，都在同一个写事务里调用它，因此修改和清理一起提交或一起回滚。

## 考虑过的方案

- 在 `setBindingTx` 中直接删除上一个 provider。只要还有会话上下文使用该连接，就会触发外键错误，或者让会话无法恢复。
- 原地更新 provider 行而不是插入新行。启动目标变化时生成新的 provider ID，正是会话据此开启新上下文、而不是恢复在不同设置下启动的线程的依据。
- 让 `agent_provider` 的删除级联到 `agent_session_context`。这会在用户编辑 Agent 时悄悄丢弃可恢复的线程。
- 用迁移或启动任务一次性清理已经积累的行。本次未做：已有的行会在对应 Agent 下次重新绑定或被删除时回收。

## 影响

连接的生命周期恰好等于仍有 Agent 绑定或会话上下文引用它的时间。只被会话上下文引用的行会在下一次重新绑定或删除 Agent 时回收，而不是在该会话被删除时回收。本次修改之前已积累过期行的数据库会逐步清理，而不是一次性清理。

## 验证

- Regression — `pnpm test:main src/main/data/services/__tests__/LocalAgent.test.ts`：被替换的连接连同其环境变量被删除；仍被会话上下文引用的连接在重新绑定和永久删除 Agent 后都保留；`foreign_key_check` 保持为空；去掉两处清理调用后该测试失败。
