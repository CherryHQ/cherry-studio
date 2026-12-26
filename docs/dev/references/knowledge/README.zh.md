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

## 所有权与防腐层（Ownership & ACL）

- **SQLite 状态与只读接口**（`KnowledgeBaseService`、`KnowledgeItemService`、DataApi `/knowledge-bases*` 与 `/knowledge-items/:id`）：拥有权威的 `knowledge_base` 与 `knowledge_item` 行（标识、层级、`status`、`error`、`embeddingModelId`/`dimensions`），且 DataApi 仅暴露 SQL 读取与不触发向量库副作用的元数据更新。
- **工作流门面与变更锁**（`KnowledgeService`、`base/`、`ingestion/`、`query/`）：`KnowledgeService` 注册持久化 `JobManager` 处理器（按 `base.${baseId}` 分队列），通过 `FileProcessingWaitManager` 镜像 `FileProcessingService` 进度，并在 `KnowledgeBaseAdminService`、`KnowledgeIngestionService` 与任务处理器之间共享按库隔离的 `KeyedMutex`。
- **存储与检索入口**：每个知识库在 `application.getPath('feature.knowledgebase.data', baseId)` 下拥有 `{baseId}/raw/` 源文件副本与可重建的 `{baseId}/.cherry/index.sqlite` 派生索引。公开工作流与检索统一经由 `KnowledgeService` IpcApi（`src/shared/ipc/schemas/knowledge.ts`、`src/main/ipc/handlers/knowledge.ts`）及智能体工具（`src/main/ai/tools/knowledgeLookup.ts`）访问。
- **委托执行**：多阶段持久化任务（`knowledge.copy-sources`、`prepare-root`、`index-documents`、`check-file-processing-result`、`delete-subtree`、`reindex-subtree`）交由 `JobManager` 驱动，文档格式转换交由 `FileProcessingService` 并基于 `done` 回调推进，不进行轮询。

## 不变量

- `INV-KNOWLEDGE-01` — 知识库条目存储按 POSIX 规则规范化并校验相对源路径，确保目录穿越片段或反斜杠无法逃逸知识库存储边界。（执行保障：`src/main/features/knowledge/__tests__/pathStorage.test.ts`、`src/main/features/knowledge/__tests__/pathStorage.win32.test.ts`）
- `INV-KNOWLEDGE-02` — 添加条目在修改或替换既有记录前按条目类型与来源键解析冲突（URL 条目以原始 URL 为键，批内按后者覆盖前者去重）。（执行保障：`src/main/features/knowledge/ingestion/__tests__/addConflicts.test.ts`）
- `INV-KNOWLEDGE-03` — 子树删除在任一汇总更新失败时原子回滚祖先与后代数据库状态，保留删除行以便持久化任务重试，直至所有阻塞后代均清理完毕。（执行保障：`src/main/features/knowledge/tasks/__tests__/deleteSubtreeJobHandler.integration.test.ts`）

## 已废弃与反模式（Deprecated & Anti-patterns）

- **无 `KnowledgeRuntimeService`、内存队列或独立 `phase` 字段**：持久化工作流由 `JobManager` 承载，`preparing`、`reading`、`embedding` 均为一级 `knowledge_item.status` 状态。
- **禁止先经 DataApi 建条目再调用运行时 IPC**：始终以载荷调用 `knowledge.add_items`；切勿从文件系统扫描或 `.cherry/index.sqlite` 派生渲染进程条目列表，也不要尝试单分块删除（分块由重建索引整体替换）。
- **禁止注册 `FileManager` 引用或在事务外预计算子树**：知识库自行管理 `raw/` 文件而不注册 `FileManager` 引用；必须配合使用按库 `KeyedMutex` 与 `DbService.withWriteTx`，并在写事务内部解析子树成员。
- **禁止用重建索引取消在途任务或用 `enable_embedding_model` 更换模型**：`reindexItems` 仅接受终态（`completed`/`failed`）子树（抢占在途工作须用 `deleteItems`），更换已有嵌入模型必须走 `restore_base`。

## 文档地图

| 文档 | 覆盖内容 |
|---|---|
| [知识库服务](./knowledge-service.md) | 现行后端结构：服务拆分、IPC、存储、条目状态、检索与智能体工具 |
| [知识库操作守卫](./operation-guards.md) | `addItems`、`deleteItems` 与 `reindexItems` 的守卫与恢复语义 |
| [知识库工作流架构](./workflow-architecture.md) | 工作流模型：调度、持久化 JobManager 任务、按库变更锁与崩溃语义 |
| [知识库存储与检索](./experiment/knowledge-technical-design.md) | 现行原始文件布局、按库索引模式、检索与迁移验证 |
