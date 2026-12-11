# Agent Note：在所选分支内恢复经典话题中过时的活动节点

Status: implemented

[English](2026-12-11-topic-active-node-head-recovery.md) | 中文

## 问题

升级后，一个经典助手话题只显示到较早的节点。所有非根消息及其 `parent_id` 链都保持完整，`topic.active_node_id` 仍指向该旧节点。手动修改存储的活动节点指向后，完整历史恢复显示。[Issue #27184](https://github.com/CherryHQ/cherry-studio/issues/27184)

存储的活动节点可能指向过时的内部节点，也可能指向话题内没有对应有效消息的 ID。已发布的 `0043_agent_session_head_recovery.sql` 迁移只覆盖 `agent_session`。经典话题读取时直接使用存储的活动节点，导致过时内部节点下方的后续消息不可见。

## 决策

1. 为经典 `topic` 表追加 `migrations/sqlite-drizzle/0053_topic_head_recovery.sql`。对于过时的内部活动节点，仅在其自身的有效子树中查找内容终点。保留有效叶节点，包括用户主动选择的旧分支叶节点，并保留已存储的 `NULL` 活动节点。对于无法解析的非空活动节点，从虚拟根节点下的有效子树查找终点。若无可达终点，则将活动节点清为 `NULL`。
2. 在 `getBranchMessages` 和 `getTree` 的默认读取路径中使用只读的 `MessageService.resolveEffectiveActiveNodeIdTx`。显式传入 `options.nodeId` 时，读取以请求的节点为终点，响应元数据仍返回存储的活动节点。默认读取计算实际使用的活动节点，不将其写回数据库。`MessageService.create` 和 `TopicService.setActiveNode` 继续在写入时更新存储的活动节点。

## 备选方案

- 重新编号或改写已发布的 `0043` 迁移。已经运行过该迁移的数据库需要新的迁移来修复经典话题。
- 总是跳转到话题中最新的叶节点。这可能在用户不知情的情况下覆盖其分支选择。
- 在读取时将恢复的活动节点写回数据库。这会使 GET 请求执行数据库写入。

## 后果

迁移后，活动节点停在过时内部节点上的用户可以重新看到受影响分支的完整历史。用户主动选择的旧分支叶节点保持选中。迁移保留已存储的 `NULL` 活动节点。存储值为 `NULL` 时，默认读取可以显示从虚拟根节点可达的历史，只有根节点的话题仍返回空历史。

## 验证

- 回归 — `src/main/data/db/__tests__/topicHeadRecoveryMigration.test.ts` 覆盖过时活动节点的迁移修复、保留已选叶节点和已存储的 `NULL` 活动节点，以及只读的运行时恢复。
- 回归 — `src/main/data/services/__tests__/MessageService.test.ts` 覆盖所选分支内的默认恢复，以及显式读取路径的终点与响应元数据中存储的活动节点不同的情况。
