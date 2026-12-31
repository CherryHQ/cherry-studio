# Agent Note: 单次 IPC 请求提交完整知识库重建索引选择

Status: implemented

[English](2026-12-15-knowledge-reindex-unbounded-batch.md) | 中文

## 问题

在 #27885 中，受保护目录分别位于第 1 和第 101 项。重建索引与删除共用 100 项上限，渲染进程在首个请求失败后停止发送，导致最后一个目录未被标记。如果首批全部安全，任务还可能在后续请求被拒绝前就已入队。两种情况都违反了 #27653 对整批选择的保证。

## 决策

与 `knowledge.add_items` 一样，`knowledge.reindex_items` 接收完整选择。`src/shared/ipc/schemas/knowledge.ts` 中的独立校验规则要求至少提供一个 ID，去除首尾空白后拒绝空 ID。`src/renderer/hooks/useKnowledgeItems.ts` 中的 `useReindexKnowledgeItem` 先校验知识库 ID，跳过空选择，其余情况按原顺序一次提交全部 ID。

`KnowledgeItemService` 将每个去重后的 ID 列表绑定为一个 JSON 数组，通过 `SELECT value FROM json_each(?)` 校验所选项、查询祖先和子树以及在内部删除数据行。SQL 参数数量不会随选择规模增长。

## 考虑过的替代方案

- 在请求失败后继续发送，安全批次仍会有任务入队。
- 并发发送请求时，某个请求可能在另一个请求失败前就将任务入队。
- 单独预检会在检查与提交之间释放知识库锁，期间数据可能变化，还需新增 IPC 协议。
- 调高 `KNOWLEDGE_RUNTIME_ITEMS_MAX` 只会把故障推迟到下一个边界，还会影响删除和 `kb_manage`。

## 后果

源和状态检查通过后，主进程在同一次持有知识库锁期间应用原有保护规则。只要发现受保护的最外层目录，就标记所有此类目录，并在任何任务入队前拒绝整批选择。后续队列故障没有回滚保证。删除保留渲染进程与 IPC 的每批 100 项上限。

渲染进程按每批最多 100 项提交删除请求。SQLite 每次使用数组时都要解析 JSON。端到端容量仍未实测，包括 IPC 开销和并发检查真实数据源的成本。

## 验证

- Regression — `src/shared/ipc/schemas/__tests__/knowledge.test.ts` 和 `src/renderer/pages/knowledge/hooks/__tests__/useReindexKnowledgeItem.test.ts` 中的 101 个 ID 和空选择用例均通过。
- Regression — `src/main/ipc/handlers/__tests__/knowledge.test.ts` 中经 `IpcRouter` 分发 101 个 ID 的两个用例均通过。
- Regression — `src/main/features/knowledge/__tests__/KnowledgeService.integration.test.ts` 中的五个 100/101 项 SQLite 用例均通过，覆盖受保护根节点标记、拒绝时零任务入队和成功时每个安全根节点各入队一个任务。
- Regression — `KnowledgeItemService.test.ts` 验证了按输入顺序返回 32,767 个所选项、两种子树查询模式均能处理 32,767 个 ID，以及删除时传入 32,766 个 ID 仍能保持知识库隔离。在模拟数据源检查的条件下，`KnowledgeService.integration.test.ts` 验证了包含 32,764 个根节点的请求被拒绝，首尾两个受保护目录均被标记，没有任务入队，全部 32,766 条记录仍处于已完成状态。
