# Agent Note：恢复经典话题中失效的活动节点

Status: implemented

[English](2026-12-11-topic-active-node-head-recovery.md) | 中文

## 问题

升级后，一个经典助手话题只显示到较早的节点。消息行及其父节点链都保持完整。手动修改活动节点后，完整历史恢复显示。[Issue #27184](https://github.com/CherryHQ/cherry-studio/issues/27184)

经典话题直接使用存储的活动节点，即使该值无法解析为同话题内存活的非根消息。存活的内部节点也可能是有意选择的。ChatGPT 和 Anthropic 导入时若过滤掉 `current_node`，可以回退到存活的祖先节点。显式调用 `PUT /active-node` 也可以选择内部节点。

## 决策

1. `migrations/sqlite-drizzle/0053_topic_head_recovery.sql` 修复经典话题中四类非空活动节点：缺失、已软删除、属于其他话题或指向虚拟根。它仅更新受影响的存活话题的活动节点字段。恢复时从话题的存活虚拟根选取最新的可达终点，优先选择内容终点，同一时间戳按 ID 降序选择。没有可达终点时，将失效的活动节点清为 `NULL`。
2. `MessageService.resolveEffectiveActiveNodeIdTx` 在 `getBranchMessages` 和 `getTree` 的默认读取中采用相同的恢复规则，且不写入数据库。显式传入 `options.nodeId` 时，路径止于请求的节点，响应元数据返回存储的活动节点。
3. 两层均保留所有有效活动节点，包括导入或显式选择的内部节点、流式锚点和已选空预约。存储的 `NULL` 保留 `origin/main` 中 `delete(..., 'clear')` 的行为：默认分支为空，树仍显示幸存节点且无活动选中项。

## 备选方案

- 复用已发布的 `0043_agent_session_head_recovery.sql` 的规则。两种修复均尊重可解析的内部节点。经典话题恢复还会保留存储的 `NULL`，将虚拟根视为失效，无可达终点时清空失效值，并优先选择内容终点。
- 将存活的内部活动节点推进到其后代。导入或显式选择的内部节点与过时内部节点在 schema 中的表示相同，推进会覆盖有效选择。
- 在读取时写回恢复的活动节点。这会使 GET 请求执行数据库写入。

## 后果

升级会修复失效的非空活动节点，此后默认读取也可以为展示恢复失效值。若 #27184 原个案的旧内部头仍存活，它会保持选中，原个案仍待处理。短树场景下，用户仍需在分支画布手动选择后续分支。画布通过 `TREE_OFF_PATH_DEPTH_LIMIT` 限制非活动路径的深度。写侧修复需要先复现使旧头停留在原处的具体写路径。

## 验证

- 回归 — `src/main/data/db/__tests__/topicHeadRecoveryMigration.test.ts` 覆盖带数据的 0052 数据库升级及重放，验证导入的内部节点和存储的 `NULL` 保留，逐行比对话题及消息，并检查 20,000 条消息历史使用索引恢复。
- 回归 — `src/main/data/services/__tests__/MessageService.test.ts` 覆盖选择内部节点后续写、显式清空、四类失效头的只读恢复、预约排序，以及精确的显式路径与存储头元数据。
