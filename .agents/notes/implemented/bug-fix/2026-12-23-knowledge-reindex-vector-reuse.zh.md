# Agent Note: 知识库条目重新索引时复用已有向量

Status: implemented

[English](2026-12-23-knowledge-reindex-vector-reuse.md) | 中文

## 问题

`indexDocumentsJobHandler` 只为文本哈希没有对应向量的分块请求嵌入，避免重新索引时为未变的文本再次付费。但 `reindexSubtreeJobHandler` 在调度该任务之前，就删除了所有选中条目的向量。查找因此永远没有结果，每次重新索引都会重新嵌入整个文件。

## 决策

重置步骤保留文件、URL 或笔记根节点的索引。`KnowledgeIndexStore.rebuildMaterial` 本来就会在一个事务内替换它，并移除新文本不再使用的向量。

以下三类根节点仍会先删除索引条目：

- **文件夹。** 子项会以新 ID、相同路径重建，而 `material.relative_path` 是唯一的。
- **失去处理产物的文件**，即知识库不再对其进行文件处理。`scheduleItem` 会在知识库锁内原子地删除旧索引条目、清除 `indexedRelativePath` 并移除旧产物文件，避免 `material.relative_path` 在路径释放后残留。
- **强制重新索引。** `knowledge.reindex_items` 接受 `force`，配置了嵌入模型的知识库中文件、URL 和笔记的行菜单提供该操作（文件夹与纯 BM25 知识库隐藏）。没有它，只要文本不变，坏向量就会一直被复用。

当活跃的重新索引任务与任意选中根节点的子树或其祖先链路重叠时，强制重新索引会被拒绝（经 IPC 映射为 `KNOWLEDGE_REINDEX_PENDING`），因为两者共用按根节点区分的幂等键，否则强制请求会并入普通任务并丢失 `force`。同库中不相关的条目仍可独立执行。

## 考虑过的替代方案

- 只删除文本索引、保留向量，可以同时覆盖文件夹。但孤立向量需要在所有子项结束后做一次全表清理，任何更早的清理都会丢弃它们。文件夹复用留给单独的变更。
- 把 `force` 一直传到索引任务，还能刷新与其他条目共享的向量。但它也必须穿过文件处理及其结果检查，而且此前的行为同样不会刷新这些向量。
- 为强制重新索引使用单独的幂等键，会让同一条目的两个任务都运行。普通索引任务可能在强制任务激活条目之后、重置之前将其标记为完成，留下一个已完成却没有向量的条目。

## 后果

- 重新索引未变的文件不会发出嵌入请求。重建失败时，向量会保留给下一次尝试。
- 编辑过的文件能复用多少并不固定。`splitTextWithOffsets` 根据整篇文档的平均每词元字符数计算分块和重叠长度，因此一处小改动就可能让大部分分块边界移动一两个字符，这些分块都要重新嵌入。本次变更没有修改切分器。
- 正在重建或重建失败的条目，在被删除或重新成功重建前其旧条目仍留在索引中。搜索会按 `status === 'completed'` 隐藏它们，但它们仍占用候选名额，因此大批量重新索引期间或存在失败条目时，查询返回的结果可能变少。该影响未经测量。
- 文件夹重新索引仍会重新嵌入全部内容。
- 如果某个分块的文本与知识库中其他条目的分块完全相同，强制重新索引不会刷新它。

## 验证

- Regression — `src/main/features/knowledge/tasks/__tests__/reindexSubtreeJobHandler.integration.test.ts`、`src/main/features/knowledge/__tests__/KnowledgeService.test.ts` 与 `src/main/ipc/handlers/__tests__/knowledge.test.ts`：在真实索引库上，未变的文件不发出嵌入请求，编辑过的文件只嵌入文本有变化的分块，重建失败后向量仍可复用，强制重新索引会替换向量，与活跃重索引重叠的强制请求会抛出 `KnowledgeReindexPendingError`（`KNOWLEDGE_REINDEX_PENDING`）而不相关条目不受阻塞，继续经文件处理器的文件会保留向量。前三项在变更前均失败。
- Regression — `src/main/features/knowledge/tasks/__tests__/reindexSubtreeJobHandler.integration.test.ts` 中的产物移除用例：若不在 `scheduleItem` 解除产物绑定时同步删除索引条目，索引新文件会报 `UNIQUE constraint failed: material.relative_path`。
- Regression — `src/renderer/pages/knowledge/panels/dataSource/__tests__/KnowledgeItemRow.test.tsx` 与 `DataSourcePanel.test.tsx`：行菜单仅在配置了嵌入模型的非文件夹条目上提供强制重新索引并透传 `{ force: true }`，文件夹与纯 BM25 知识库隐藏该操作。
