# Agent Note: 按会话分行存储 Claude Code 重放状态

Status: implemented

[English](2026-12-10-claude-code-replay-row-storage.md) | 中文

## 问题

网关会为 Claude Code 会话中每个 assistant 内容块持久化 provider 重放状态，让工具续接能恢复签名并留在原来的路由上。这份状态原先是一个 JSON 映射 `projectionState.claudeCodeReplay`，挂在会话最早的 `claude-code` 根上下文上。每个网关请求都要解析整个映射，每个响应都要重写整个 `projection_state`，单轮的开销随会话历史增长。根与子投影的保存也会把它一并重写，每次整行读取上下文也会解析它。条目从不删除，带绑定的条目还存着完整的 provider 元数据。

## 决策

在 `agent_session_claude_code_replay`（`session_id`、`key`、`state`）中按内容块指纹一行一条存储，随会话级联删除。响应只 upsert 自己的 key，歧义规则不变；请求只查询其 transcript 中出现的 key。迁移 `0053_agent_session_claude_code_replay` 把每个映射从服务原先读取的那个上下文中搬出，并从所有 `projection_state` 中移除 `claudeCodeReplay`。行不做淘汰。

这取代了[线程归属 Spec](../../proposed/architecture/2026-12-02-agent-thread-harness-ownership.md) 中 `projectionState` 的 `claudeCodeReplay` 成员。

## 考虑过的替代方案

- 设上限或过期淘汰。被淘汰的条目如果其内容块仍在 transcript 中，就会丢失签名，续接要么被上游拒绝，要么离开原来的路由。
- 清理当前请求未携带的 key。子代理请求与主线程共用会话 id，但 transcript 不同，会把主线程的条目删掉。
- 保留 JSON 映射并用 `json_set` 局部更新。SQLite 仍会重写整个值，每次读取上下文也仍要解析它。
- 按上下文为行分键。网关只知道会话 id，而压缩或 fork 会把内容块带到另一个上下文。

## 影响

重放行随对话增长，与 `agent_session_message` 相同，只在会话被永久删除时消失。`null` 状态仍然入库，因为它决定了同一 key 之后出现带绑定的状态时是否判为歧义。为已不存在的会话保存时直接忽略。`AgentSessionProjectionState` 不再包含 `claudeCodeReplay` 成员。

## 验证

- Regression — `AgentSessionContextService.test.ts`（`Claude Code replay state`）：可发现跨会话串读、歧义或 `null` 条目丢失、key 查询被截断、保存时改动其他行或上下文行，以及为已删除会话写入。
- Regression — `agentSessionClaudeCodeReplayMigration.test.ts`：可发现迁移选中了与服务不同的上下文、把 `ambiguous` 状态存成未加引号的文本，或把映射留在 `projection_state` 中。
- Regression — `anthropicAgent.integration.test.ts`：可发现网关重放或续接路由固定在新存储上发生的行为变化。
