# Agent Note: 旧 composer 卸载时保留较新的 agent 草稿

Status: implemented

[English](2026-12-24-agent-composer-draft-revision.md) | 中文

## 问题

在同一渲染窗口内，Work 与定时任务页可以同时挂载同一个 agent 会话。两个 composer 都会读写仅存于渲染进程内存的 `agent.composer_draft.session_<id>` 条目。旧 composer 仍保留草稿 A，另一个标签已保存草稿 B 后，旧 composer 卸载清理仍执行 `persistFinalDraft()`，把 A 写回并覆盖 B，导致重新打开会话时较新的草稿丢失（#29900）。

## 决策

每次写入时为每个 agent 草稿缓存键递增修订号。每个 composer 记录自己最近观察或写入的修订号。普通持久化与清空由本地编辑触发，保持无条件写入。卸载时的最终写入改为调用 `writeAgentDraftCacheIfCurrent`，只有缓存仍处于该 composer 预期的修订号时才写入。如果其他 composer 已写入更新版本，旧 composer 就跳过最终写入。任意仍挂载的 composer 之后发生本地编辑时，仍按正常路径写入并接管所有权。

## 备选方案

- 最终写入前比较序列化草稿：需要深度比较附件与 token，而且相同内容仍会推进所有权。
- 始终跳过卸载时的最终写入：最后一次响应式持久化之后的编辑会丢失，包括 composer 影子状态看不到的受管同步 token 变化。
- 每个标签独立保存草稿缓存：破坏同会话草稿契约，从另一标签重新打开会话时会丢失草稿。

## 后果

跨标签时由最后一次 composer 写入胜出。关闭旧标签不再覆盖另一标签中较新的草稿。修订号与渲染进程内存草稿缓存一样只存在于单个渲染进程，不跨窗口共享。现有跨窗口草稿交接仍通过显式序列化与追加完成。

## 验证

- 回归 — `AgentComposer.test.tsx` 的 `keeps a newer draft written by another mounted composer when a stale composer unmounts`：两个 composer 共用一个会话，第一个保留草稿 A，第二个保存 B，卸载第一个后仍为 B，重新打开后恢复 B。该测试在基线上以实际得到 `draft A` 失败，修复后通过。
- 对 `agentDraftCache.test.ts` 与 `AgentComposer.test.tsx` 运行 `pnpm test:renderer`：2 个文件、211 个用例通过。
