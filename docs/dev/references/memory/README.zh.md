---
description: 记忆机制参考入口 — 智能体文件记忆、知识库与 MCP 记忆，以及 v1 全局记忆功能状态
sources:
  - src/main/ai/agents/prompt/promptContext.ts
  - src/main/ai/mcp/servers/agentMemory.ts
  - src/main/ai/mcp/servers/memory.ts
  - src/main/features/knowledge
---

# 记忆参考

[English](README.md) | 中文

Cherry Studio 提供三种记忆机制，它们在服务对象、持久化方式与存储位置上各不相同：面向智能体的基于文件记忆（`SOUL.md` / `USER.md` / `FACT.md` / `JOURNAL.jsonl`）、知识库，以及内置 `@cherry/memory` MCP 服务器。v1 的“全局记忆（Global Memory）”开关已在 v2 中移除（[#14250](https://github.com/CherryHQ/cherry-studio/issues/14250)）；替代方案见概览文档。

## 所有权与防腐层（Ownership & ACL）

- **智能体文件记忆（`src/main/ai/mcp/servers/agentMemory.ts`）**：拥有单个智能体经校验数据目录（`assertAgentDataDirectory`）下的持久化文件（`SOUL.md`、`USER.md`、`memory/FACT.md`、`memory/JOURNAL.jsonl`），通过 `withAgentMemoryFileLock` 串行化写入，对 `FACT.md` 使用临时文件原子重命名，对 `JOURNAL.jsonl` 仅执行追加式 JSONL 写入。
- **会话提示词上下文（`src/main/ai/agents/prompt/promptContext.ts`）**：将 Cherry 自有的引导说明与智能体身份/记忆文件（`SOUL.md`、`USER.md`）加载至会话提示词，保持显式 `system.md` 覆盖与 Cherry 上下文相互独立，并忽略符号链接文件或目录。
- **知识库（`src/main/features/knowledge`）**：拥有由用户维护的文档集合与检索索引，供助手与智能体通过显式检索工具共享查询，而非自动注入提示词。
- **内置 MCP 记忆（`src/main/ai/mcp/servers/memory.ts`）**：通过 `createMemoryEndpoint` 暴露基于 `memory.json` 的 `@cherry/memory` 知识图谱服务器，所有实体、关系与观察操作均受 Schema 校验。

## 不变量

- `INV-MEMORY-01` — 智能体文件记忆严格按单个智能体隔离在其经校验的数据目录下（`SOUL.md`、`USER.md`、`memory/FACT.md`、`memory/JOURNAL.jsonl`）；`FACT.md` 写入保持原子性且不遗留临时文件，已禁用的工作区插件会拦截陈旧记忆写入而不破坏 `JOURNAL.jsonl`。（执行保障：`src/main/ai/mcp/servers/__tests__/agentMemory.test.ts`、`src/main/ipc/handlers/__tests__/agent.test.ts`）
- `INV-MEMORY-02` — 会话提示词构建会将智能体记忆文件（`SOUL.md`、`USER.md`）加载到提示词上下文中，且绝不静默吞掉不可读的显式 `system.md` 覆盖文件。（执行保障：`src/main/ai/agents/prompt/promptContext.test.ts`）
- `INV-MEMORY-03` — 内置 `@cherry/memory` MCP 服务器按声明的 Schema 校验工具入参，当操作引用未知实体或批处理中途失败时保持知识图谱不变。（执行保障：`src/main/ai/mcp/servers/__tests__/memory.test.ts`）

## 已废弃与反模式（Deprecated & Anti-patterns）

- **v1 全局记忆（`feature.memory.enabled`）**：已在 v2 中移除（[#14250](https://github.com/CherryHQ/cherry-studio/issues/14250)）；请勿重新引入应用级自动抽取设置开关。智能体请使用智能体文件记忆（`USER.md`），助手请使用助手提示词或知识库。
- **未经校验或非原子地写入智能体记忆**：绝不可绕过 `assertAgentDataDirectory`、`withAgentMemoryFileLock`、符号链接检查与临时文件原子重命名直接写 `FACT.md`，也绝不可就地改写 `JOURNAL.jsonl`（该文件仅追加且在界面中只读）。
- **静默吞掉不可读的 `system.md` 覆盖文件**：当显式指定的 `system.md` 不可读或不是普通文件时，提示词构建必须显式报错，不可静默回退。
- **混淆三种记忆机制**：启用或编辑任一机制（智能体文件记忆、知识库或 `@cherry/memory`）都不会自动同步或替代另外两种机制。

## 文档

| 文档 | 覆盖内容 |
|---|---|
| [记忆功能概览](./overview.md) | 三种机制的对比：作用域、持久化、存储位置与选用时机；另含 v1 全局记忆移除说明 |
