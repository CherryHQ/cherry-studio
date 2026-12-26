# Agent Note: 同一窗口内，每个会话只保留一份普通输入草稿

Status: proposed

[English](2026-12-27-composer-draft-ownership.md) | 中文

## 问题

在「工作」和「定时任务」两个标签页中打开同一个智能体会话。在第二个标签页里补完一句话，再回到第一个标签页发送。发出去的是哪一句？目前，重新打开会话、构建发送内容和判断能否安全关闭窗口时，可能各自读取不同的状态。即使两个标签页共用一个缓存条目，输入框显示的内容也可能不同。

同一渲染进程内，一个会话的所有视图在恢复、发送和关闭保护时都应以同一份未发送内容为准。用户回到旧标签页后，在继续输入前就应看到最新修改。

## 现状与证据

每个会话在窗口内已有自己的内存缓存键。状态从**读取缓存之后**开始分化。下表各处保留的字段和生效时段不同，按引用数量统计完整草稿会高估副本数。

| 在 `src/renderer/components/composer/` 下的位置 | 保留或读取的内容 | 对行为的影响 |
| --- | --- | --- |
| `variants/ChatComposer.tsx` 和 `variants/AgentComposer.tsx` | `initialDraftRef` 提供文字、标记和工具的初值。挂载后，每个输入框实例各自维护 `text` 和 `draftTokens`。 | 聊天用 `draftTokenRevision` 记录标记变化。智能体还会写入 `draftTokensRef`，但没有代码读取它。两个变体都没有订阅另一标签页的普通草稿修改。 |
| `ComposerSurface.tsx` 和 `ComposerSurfaceRuntime.tsx` | 富文本编辑器加载前，文本框读取组件属性。加载后，编辑界面保留 Tiptap 文档、`textRef` 和上一次序列化的 `lastSerializedDraftRef` 快照。 | `getDraft()` 优先读实时文档。同步工具管理的标记时会跳过 `onTokensChange`，因此编辑器内容可能比 React 状态更新。 |
| `tools/ComposerToolProvider.tsx`、`useComposerKnowledgeBaseScope`、`useChatMentionedModels` 和 `AgentComposer` | 附件、已解析的模型与知识库、保存的 ID、选中的技能和命令意图 | 构建发送内容时才把这些字段与单独序列化的文档合并。两者不同步时，可能漏掉标记或阻止文件发送。 |
| `variants/chat/chatDraftCache.ts` 和 `variants/agent/agentDraftCache.ts` | 两者都接收副作用写入和卸载时的最终快照。聊天切换话题时还会再写一次。 | `ChatDraftPresenceManager` 优先询问已挂载的输入框，`AgentDraftRevisionManager` 保护最后一次写入。两个管理器都不保存消息正文。 |
| `useInputHistory.ts` 和两个输入框变体 | `draftBeforeHistoryRef`、`inputHistoryToolsRef`、`savedDraftBeforeEditingRef` 和 `QueuedEditOwnership.ordinaryDraft` | 它们保留进入临时操作前的内容，以便退出时恢复。把旧内容写回会覆盖其他视图在这期间的修改。 |

[旧标签页覆盖新草稿的回归记录](../../archived/bug-fix/2026-12-24-agent-composer-draft-revision.md)解释了为什么单独删除卸载写回会丢失工具管理的标记。[标记恢复的回归记录](../../archived/bug-fix/2026-11-03-composer-token-restore.md)说明初始快照缺少标记时，标记里的提示词可能变成正文。

提交后，两个变体都用 `isSameComposerSerializedDraft` 比较内容，忽略标记的偏移量和载荷。聊天的 `clearPersistedDraftRevision` 还会单独匹配文字和有序的标记 ID。这两种比较都无法识别后来重新输入的相同消息。另一方面，`ChatComposer.test.tsx` 要求入队成功后清掉已提交的文字，留下晚到的图片。如果一律在版本不同时跳过清理，文字和图片都会留下。

## 限界上下文与领域模型

**普通草稿**是准备作为下一条消息发送的内容。遵循[数据系统选择指南](../../../../docs/dev/references/data/system-selection-guide.md)，聊天沿用 `chat.composer_draft.${topicId}`，没有话题 ID 时沿用 `scopeKey`。智能体使用产品会话 ID，键为 `agent.composer_draft.session_${sessionId}`。切换标签页、输入框位置、助手、智能体、工作区或运行时线程都不另建草稿。缺少会话标识和备用键的输入框仅在本地保留内容。

沿用[文档序列化契约](../../implemented/feature/2026-11-08-composer-markdown-live-preview.md)。一份不可变快照包含文字、带偏移量和载荷的有序标记、以 `fileTokenSourceId` 关联的附件及 `knowledgeBaseIds`。聊天另存 `mentionedModelIds` 和 `modelMultiSelectMode`，包括显式启用多选但未选中任何模型的状态。智能体另存 `agentId`、`workspaceKey`、`shouldValidateSkills` 和 `commandIntent`。

历史预览、消息编辑、启动指令和持有编辑权的排队消息各有自己的目标和生命周期。已提交的载荷与收到的[跨窗口移交内容](../../implemented/feature/2026-10-27-selection-agent-window.md)是单次操作的不可变输入。它们都不能在结束时用旧副本替换普通草稿。审批回答、已发送的输入历史、队列存储和持久化消息仍由各自的模块管理。

## 所有权与边界

只有 `ComposerDraftService` 可以写入渲染进程里现有的两类草稿键。`CacheService` 保存唯一的普通草稿快照。服务只额外保留绑定关系和未完成操作的元数据。绑定关系标明所属会话和当前编辑目标。

```text
textarea / Tiptap / tools / handoff
               | explicit changes
               v
     ComposerDraftService ----> CacheService (one value per key)
                                      | keyed reads and notifications
                 +--------------------+--------------------+
                 v                    v                    v
         editor and tools       send / enqueue      badge / close guard
```

编辑器管理选区、输入法组合过程和撤销记录。工具控件根据 ID 解析当前可用的实体。各输入框变体负责能力检查和构建发送载荷。[频繁变化的订阅](../../implemented/bug-fix/2026-12-26-composer-volatile-subscription-isolation.md)继续独立。

`TopicListBody.tsx` 中的 `TopicDraftIndicator` 只订阅 `hasChatDraftContent` 的结果。文字、标记、附件、知识库 ID 或明确选择的模型 ID 都算草稿内容，单独开启多选不算。`SubWindowControls` 在返回主窗口前还要检查有内容的临时编辑。划词窗口的 `SelectionAgentConversation` 只观察有无非空白文字、标记或附件，并在移交时读取快照。

## 不变量

- 每次实际编辑都同步发布一份完整一致的快照，包括只改变标记的编辑。附件和对应标记一起增删。插入被拒绝时，两者都不变。
- 挂载、渲染、可见性变化、查询工具数据、将快照显示到界面或卸载都不能写回旧内容。只有明确的变更才能替换普通草稿。读取快照不会延长其有效期。
- 异步操作携带发起时的会话键、编辑目标和版本。仅凭文字或标记 ID 相同无法判定归属。提交 A 后改成 B，再改回 A，也属于新版本。
- 将快照应用到编辑器不会触发第二次编辑。切换会话键或应用其他标签页的文档替换时，清除不再适用的撤销记录。本地输入保留光标和撤销记录。

## 生命周期、故障与恢复

| 事件 | 预期结果 |
| --- | --- |
| 打开、隐藏、恢复、关闭 | 接受输入前读取当前键。只要仍有编辑器保留这个会话，就暂停过期计时，包括被 `KeepAliveActivity` 隐藏的编辑器。最后一个编辑器释放会话，或没有编辑器时写入草稿，才开始计算现有的 24 小时有效期。列表标记不延长保留时间。到期后移除闲置草稿及其标记。 |
| 输入、粘贴、听写或修改工具选择 | 每次完成编辑时一起序列化文字和标记。发布前核对工具管理的标记和关联字段。目录加载期间保留尚未解析的 ID。切换会话后才确认的预填等过期替换请求应失效。 |
| 切换智能体或工作区 | 保留文字和附件。在当前范围内重新校验技能，同时去除不支持的标记及其提示词。切换智能体时移除不兼容的命令意图。仅切换工作区时保留仍匹配的命令。 |
| 预览输入历史 | 浏览期间保留普通草稿。用 ↓ 键退出时读取原编辑目标的最新内容。主动编辑或在聊天中明确选择模型时，将预览内容应用到该目标。如果另一标签页已修改原草稿，保留该新版本，预览内容仍可单独编辑。直接发送预览成功后重置历史导航，保留原有未发送草稿。 |
| 编辑消息、启动指令或排队消息 | 仅当前编辑目标接收修改。取消、成功或释放编辑权后显示最新普通草稿。失败时保留可重试的编辑内容。迟到的结果不能消耗后来取得的编辑权。 |
| 发送、向当前轮次插入消息、入队或执行命令 | 在第一次异步等待前从同一快照构建载荷。即使已经切到别处，成功确认也只能清理原会话中已提交的内容。保留会话级选择。拒绝或抛错时保留草稿。 |
| 聊天入队期间收到生成的图片 | 追加到发起操作的会话键。如果期间只有这类追加，清除已提交的部分，保留新增附件与标记，并重算偏移量。期间发生过其他编辑则完整保留新快照。 |
| 智能体准备工作区时提前清空输入，随后提交失败 | 如果清空后没有改动，恢复提交时的快照。否则把提交内容追加到原会话的新输入之后，只追加一次。提交成功时保留后续输入。 |
| 接收跨窗口移交 | 沿用现有的一次性收件机制，等待目标会话可以接收。按到达顺序向最新草稿各追加一次，调整标记顺序和偏移量，恢复二进制附件并合并知识库 ID。移交失败时源窗口和草稿仍可用。 |

## 可证伪假设与重审条件

本方案假设单个渲染进程能同步确定编辑顺序。若需要两个窗口共同编辑，或重启后恢复未发送内容，就要重审所有权和附件生命周期。只要还有工具依靠卸载时读取编辑器来保存最后一次编辑，使用它后立刻切换会话就可能丢失内容。移除旧写入路径前，必须先验证这个场景。两套写入路径不能同时运行。

## 考虑过的替代方案

最小补丁是把智能体的版本保护扩展到聊天，保留卸载写回。它能保护部分关闭场景，但恢复的编辑器仍可能发出旧内容。如果让 Tiptap 管理草稿，富文本编辑器尚未加载、话题已经关闭或移交正在等待时也需要一个编辑器。另建一张与缓存同步的表，则需要额外协调两处写入顺序。

## 提案

两个输入框变体及共享编辑界面在同一个渲染进程变更中交付。实现涉及超过八个文件，新增一个渲染进程服务。拆开发布写入路径会让同一字段同时受两处控制。

1. 新增 `src/renderer/services/ComposerDraftService.ts`，负责按键读取与订阅、编辑器保留与释放、原子编辑和按条件处理提交结果。使用缓存中原始不可变对象的引用标识版本。内容变化时创建新对象，不能重新装回历史对象。缓存去重后以实际保存的引用为准。键不存在时返回稳定的空视图。校验逻辑留在各变体的适配层。组件绑定参照 `useRichTextEditorKernel` 使用 `ActivityLifecycleContext.onSuspendedCleanup`，只在首个编辑器接入和最后一个释放时调整有效期。
2. 两个变体和 `ComposerToolProvider` 都绑定到这份快照。输入、选择器、粘贴、引用、预填和文件操作各自提交一次完整变更，工具选中状态从结果推导。沿用 [React 外部存储订阅](https://react.dev/reference/react/useSyncExternalStore)，保持选取值的引用稳定。通过 [Tiptap 静默替换](https://tiptap.dev/docs/editor/api/commands/content/set-content)应用其他视图的版本，跳过当前编辑器自己提交的版本。输入法组词期间暂缓追加和处理提交结果，等确认的文字发布后再处理。绑定或版本已改变时，不能重放延迟的替换操作。
3. 移除普通草稿的镜像状态、副作用写回、卸载序列化、智能体独立版本表和读取已挂载输入框普通内容的回调。临时编辑只额外提供有无内容的布尔值。借鉴 [Telegram Desktop 区分普通草稿与编辑草稿的键](https://github.com/telegramdesktop/tdesktop/blob/dev/Telegram/SourceFiles/data/data_drafts.h)，区分当前编辑目标与它所在的会话。返回时重新读取当前目标。
4. 两个发送路径都用发起时记录的版本取代内容比较。聊天等待提交结果时，仅当版本仍匹配且本次变更明确为晚到图片的追加，才更新允许清理的版本，并记录新增文件 ID 直至操作结束。无论结果如何都释放本次操作的元数据。保留现有的队列编辑权和移交格式。

## 兼容性与迁移

保留缓存键、值结构、标记策略、IPC 和数据库格式。无需新增依赖、账号、配置或数据迁移。有效期从没有编辑器保留草稿时算起。聊天的排队消息编辑和直接发送历史预览都明确保护原有草稿。回滚时整体撤销这次渲染进程变更。重新加载窗口仍会丢失仅存在内存中的草稿。

运行 `pnpm test:renderer ComposerDraftService.test.ts chatDraftCache.test.ts agentDraftCache.test.ts composerDraft.test.ts ComposerSurface.test.tsx ComposerSurface.lazy.test.tsx ComposerSurface.coldInput.test.tsx ComposerSurfaceRuntime.test.tsx ComposerToolRuntime.test.tsx` 和 `pnpm test:renderer ChatComposer.test.tsx AgentComposer.test.tsx useInputHistory.test.ts useFollowupQueue.test.tsx useComposerKnowledgeBaseScope.test.tsx useComposerPrefill.test.tsx Topics.test.tsx SubWindowControls.test.tsx SelectionAgentConversation.test.tsx useConversationNavigationOwner.test.tsx`。针对下列断言记录[故障证据](../../../../docs/dev/references/testing/README.md#fault-evidence-for-new-or-materially-changed-business-tests)。使用 `pnpm dev` 验证双标签页和跨窗口场景。

## 验收标准

- AC1 — 在同一个工作会话的第二个标签页里补完一句话，切回第一个继续输入。切换智能体、关闭任一标签页再打开后，两个视图和下一次提交都包含两次修改。其他会话和聊天话题不变。 (verification: Electron)
- AC2 — 同一聊天话题的两个视图在输入框停靠或切换话题后，显示相同的文字、顺序一致的重复引用、附件、知识库和明确选中的模型。撤销不能带入另一个话题的文字。 (verification: renderer)
- AC3 — 只改变标记偏移量或载荷、移除文件或拒绝超长标记后，编辑器、工具状态和立即提交的消息内容保持一致，即使中途立即重新挂载也一样。 (verification: renderer)
- AC4 — 冷启动输入、中文输入法组词、延迟粘贴和 Markdown 预览重建都只保留一份已确认的文字和标记。本地输入回传时光标不跳动。 (verification: Electron)
- AC5 — 模型或知识库加载期间不会抹掉已保存的选择。切换智能体和工作区后保留有效附件和技能，移除不支持的提示词，只使不兼容的命令失效。 (verification: renderer)
- AC6 — 直接发送历史预览或完成排队消息编辑后，重新显示原先未发送的草稿。预览、编辑消息、修改启动指令或编辑排队消息期间，另一标签页写入的修改都能保留。编辑失败后可重试，旧编辑完成时不影响后续取得的编辑权。 (verification: renderer)
- AC7 — 发送、入队、向当前轮次插入消息和执行命令的延迟确认只清理原提交。编辑后恢复相同文字仍算新输入。拒绝、取消或抛错后仍可重试。 (verification: renderer)
- AC8 — 将文字入队，切换话题，让先前发起的图片读取完成，再确认入队。重新打开原话题时只剩未发送的图片，有一个附件和一个对应标记。当前话题不受影响。 (verification: renderer)
- AC9 — 准备工作区时提前清空的提交若失败，原内容只恢复一次。如有新输入，原内容排在新输入之后。即使发起提交的编辑器已关闭也一样。 (verification: renderer)
- AC10 — 经过 25 小时，保留中的草稿仍会触发窗口返回确认，即使当前正在编辑一条空消息。最后一个编辑器释放且 24 小时没有修改后，闲置草稿及其标记过期，即使话题列表项仍在显示。 (verification: renderer)
- AC11 — 从划词窗口移交到已打开、被隐藏或尚未挂载的会话，文字、引用、附件和知识库仅追加一次。移交失败时源内容保持完整。 (verification: Electron)

## 风险

最容易丢失的是绕过统一编辑事件的工具标记变化。需用真实编辑器与工具一起验证，覆盖修改后立刻切换标签页的场景。主要成本是长草稿的同步处理。复用编辑器的序列化结果、未变化的数组和二进制附件引用，并在打开多个话题时测量输入开销。每次按键只应影响所编辑的会话键。
