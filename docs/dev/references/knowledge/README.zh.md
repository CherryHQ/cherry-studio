---
description: 现行知识库后端、入库工作流、检索与操作守卫参考文档入口
sources:
  - src/main/features/knowledge
  - src/main/data/db/schemas/knowledge.ts
  - src/main/ai/tools/knowledgeLookup.ts
---

# 知识库参考

[English](README.md) | 中文

本文是现行知识库域的文档入口，涵盖基于 SQLite 的知识库与条目状态、知识库自有的源文件、按知识库隔离的派生索引、持久化入库任务、渲染进程 IPC 以及智能体检索工具。

## 不变量

- `INV-KNOWLEDGE-01` — 知识库条目存储按 POSIX 规则规范化并校验相对源路径，确保目录穿越片段或反斜杠无法逃逸知识库存储边界。（执行保障：`src/main/features/knowledge/__tests__/pathStorage.test.ts`、`src/main/features/knowledge/__tests__/pathStorage.win32.test.ts`）
- `INV-KNOWLEDGE-02` — 添加条目在修改或替换既有记录前按条目类型与来源键解析冲突（URL 条目以原始 URL 为键，批内按后者覆盖前者去重）。（执行保障：`src/main/features/knowledge/ingestion/__tests__/addConflicts.test.ts`）
- `INV-KNOWLEDGE-03` — 子树删除在任一汇总更新失败时原子回滚祖先与后代数据库状态，保留删除行以便持久化任务重试，直至所有阻塞后代均清理完毕。（执行保障：`src/main/features/knowledge/tasks/__tests__/deleteSubtreeJobHandler.integration.test.ts`）

| 文档 | 覆盖内容 |
|---|---|
| [知识库服务](./knowledge-service.md) | 现行后端结构：服务拆分、IPC、存储、条目状态、检索与智能体工具 |
| [知识库操作守卫](./operation-guards.md) | `addItems`、`deleteItems` 与 `reindexItems` 的守卫与恢复语义 |
| [知识库工作流架构](./workflow-architecture.md) | 工作流模型：调度、持久化 JobManager 任务、按库变更锁与崩溃语义 |
| [知识库存储与检索](./experiment/knowledge-technical-design.md) | 现行原始文件布局、按库索引模式、检索与迁移验证 |
