# Agent Note: 旧 composer 卸载时保留较新的 agent 草稿

Status: implemented

[English](2026-12-24-agent-composer-draft-revision.md) | 中文

## 问题

在同一渲染窗口内，Work 与定时任务页可以同时挂载同一个 agent 会话。两个 composer 都会读写仅存于渲染进程内存的 `agent.composer_draft.session_<id>` 条目。旧 composer 仍保留草稿 A 时，卸载可能把 A 写回并覆盖另一标签较新的草稿 B（#29900）。普通持久化还依赖命令和知识库回调的身份。刷新会话数据时可能在卸载前再次保存 A 并递增其修订号，使卸载保护失效。从该旧标签切换智能体时，也可能恢复 A 并覆盖 B（#29999）。React Activity 还会在非活动标签恢复可见时重新连接被动 effect。即使依赖未变化，重连也会再次执行普通持久化，并将旧 composer 记录的修订号重置为最新值。

## 决策

每次写入时为每个 agent 草稿缓存键递增修订号。每个 composer 记录自己最近观察或写入的修订号。普通持久化通过 Effect Event 读取当前序列化结果，仅响应草稿文本、token、文件、知识库选择和恢复状态。只有命令或知识库回调身份变化时，不触发写入。每次 effect 建立时会将输入身份与上次建立时比较，因此没有草稿变化的 Activity 重连会跳过持久化。composer 仅在首次挂载和自身写入后观察当前缓存修订号，Activity 暂停期间保留其原修订号。显式清空保持无条件写入。卸载时的最终写入改为调用 `writeAgentDraftCacheIfCurrent`，只有缓存仍处于该 composer 预期的修订号时才写入。如果其他 composer 已写入更新版本，旧 composer 就跳过最终写入。任意仍挂载的 composer 之后发生本地编辑时，仍按正常路径写入并接管所有权。

## 备选方案

- 最终写入前比较序列化草稿：需要深度比较附件与 token，而且相同内容仍会推进所有权。比较现有 effect 输入的身份，也能避免在标签恢复时遍历完整 token 载荷。
- 始终跳过卸载时的最终写入：最后一次响应式持久化之后的编辑会丢失，包括 composer 影子状态看不到的受管同步 token 变化。
- 每个标签独立保存草稿缓存：破坏同会话草稿契约，从另一标签重新打开会话时会丢失草稿。

## 后果

本地编辑可以取得共享草稿的所有权。刷新会话数据、关闭旧标签或切换该标签的智能体时，保留另一标签保存的较新草稿。修订号与渲染进程内存草稿缓存一样只存在于单个渲染进程，不跨窗口共享。现有跨窗口草稿交接仍通过显式序列化与追加完成。

## 验证

- 回归 — `AgentComposer.test.tsx` 为共用同一会话的两个 composer 分别使用真实工具 provider。第一个保留 A、第二个保存 B 后，刷新第一个时立即保留 B，随后关闭它或切换其智能体仍恢复 B。两个分支在原实现上均于用于区分行为的缓存或编辑器断言处以实际得到 `draft A` 失败。
- 本地编辑 — 旧 composer 可以主动保存 C，另一个 composer 随后也能继续编辑。若注入故障，将普通写入改为只有旧修订号匹配时才允许，`draft C` 缓存断言失败。
- Activity — 使用真实 `KeepAliveActivity` 暂停旧 composer，另一实例保存 B 后恢复旧实例，再分别关闭、切换智能体或编辑为 C。修复前的候选版本在恢复时把 A 写回并覆盖 B。仅移除首次挂载修订号保护，会使关闭恢复后的标签时最终缓存断言失败。
- Electron — 在两个标签打开同一个空白 Work 任务，在第二个标签将 “Organize materials before Friday” 延长为包含后缀 “, including budget and contacts” 的文本，返回第一个并切换智能体。修复前的候选版本会丢失后缀，修复后保留。
- 对 `agentDraftCache.test.ts`、`AgentComposer.test.tsx` 和 `useComposerKnowledgeBaseScope.test.tsx` 运行 `pnpm test:renderer`，覆盖回调和 Activity 路径。此前通过的 231 个用例缺少 Activity 暂停场景，无法证明真实标签行为。
