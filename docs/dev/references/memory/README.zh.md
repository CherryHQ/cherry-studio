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

## 不变量

- `INV-MEMORY-01` — 智能体文件记忆严格按单个智能体隔离在其经校验的数据目录下（`SOUL.md`、`USER.md`、`memory/FACT.md`、`memory/JOURNAL.jsonl`）；`FACT.md` 写入保持原子性且不遗留临时文件，已禁用的工作区插件会拦截陈旧记忆写入而不破坏 `JOURNAL.jsonl`。（执行保障：`src/main/ai/mcp/servers/__tests__/agentMemory.test.ts`、`src/main/ipc/handlers/__tests__/agent.test.ts`）
- `INV-MEMORY-02` — 会话提示词构建会将智能体记忆文件（`SOUL.md`、`USER.md`）加载到提示词上下文中，且绝不静默吞掉不可读的显式 `system.md` 覆盖文件。（执行保障：`src/main/ai/agents/prompt/promptContext.test.ts`）
- `INV-MEMORY-03` — 内置 `@cherry/memory` MCP 服务器按声明的 Schema 校验工具入参，当操作引用未知实体或批处理中途失败时保持知识图谱不变。（执行保障：`src/main/ai/mcp/servers/__tests__/memory.test.ts`）

| 文档 | 覆盖内容 |
|---|---|
| [记忆功能概览](./overview.md) | 三种机制的对比：作用域、持久化、存储位置与选用时机；另含 v1 全局记忆移除说明 |
