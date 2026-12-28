# Agent Note: 编辑排队的后续消息即把它撤回成输入框草稿

Status: proposed

[English](2026-12-28-queued-follow-up-edit-as-draft.md) | 中文

## Problem

用户点击排队后续消息上的“编辑”后，期望这条消息在自己重新提交之前不会被发出。当前设计无法保证这一点。

“编辑”会把条目留在主进程拥有的队列中，并加上归属于窗口的编辑锁（`src/main/ai/ComposerFollowupQueueService.ts` 中的 `editors`），同时把内容复制到输入框。渲染进程用易失的 ref 镜像这把锁（`src/renderer/components/composer/useFollowupQueue.ts`）。因此在编辑期间，一条消息同时存在两份，而且两份的生命周期不同。只要锁结束时输入框里的副本还在，两份就都会被发出：

- **标签页被隐藏。** 标签页通过 React `<Activity>` 保活（`src/renderer/components/layout/KeepAliveActivity.tsx`）。隐藏标签页会执行 hook 的清理函数（`useFollowupQueue.ts:302`），它调用 `ai.followups.release_edit`。当前轮次一结束，主进程就发出原件，而被隐藏的输入框仍保留着编辑后的文本。用户回来后提交，就会发出第二条消息。
- **在 Chat 中切换对话。** `ChatComposer.tsx` 中的 `applyDraftScopeSwitch` 先把编辑后的文本保存为该对话的普通草稿，再释放锁。用户回来后同样会重复发送。
- **智能体输入框。** `AgentComposer.tsx` 中的 `queuedEditOwnership` 在锁结束时恢复普通草稿，所以不会重复，但编辑内容丢失，未经编辑的原件被发出。

另有两个旧缺陷出自同一结构。在 Chat 中第一次点击“编辑”会覆盖输入框里尚未发送的草稿，这是 #21863 留下的缺口。正在派发的条目可能既被发出又被载入输入框，因为 `editItem` 的消息编辑分支在 `ai.followups.remove` 完成之前就恢复了条目。

## Proposal

### Behavior

“编辑”把条目从队列中移除，并让它的内容成为该对话的普通输入框草稿。

1. 渲染进程调用现有的 `ai.followups.remove` 并等待结果。主进程原子地移除条目，并拒绝正在派发或已经不存在的条目。结果返回之前，同一对话中的再次“编辑”会被忽略。
2. 只有移除成功后，渲染进程才把条目的文本、token、附件以及捕获的模型、知识库和推理选择载入输入框。移除被拒绝时不做任何改动。
3. 此后这份内容就是普通草稿。隐藏标签页、切换对话、输入历史预览和编辑已发送消息都按各自现有的草稿规则处理它。只有显式提交才会发出它：对话忙碌时在队尾加入一个新条目，对话空闲时直接发送。
4. 输入框中有非空白文本、token 或附件时，“编辑”被拒绝。仅有知识库选择不算作输入。输入框和队列保持不变，并显示一条本地化提示，请用户先发送或清空当前输入。
5. 正在编辑已发送消息的输入框保留现有规则：“编辑”移除条目并替换编辑器内容。只有顺序改为第 1、2 步的顺序。
6. 如果主进程确认移除之前输入框已经离开该对话，这份内容成为该对话的草稿。没有草稿持久化的输入框则把它重新加入队列，因此内容不会丢失。草稿存储没有推理和服务层级字段，因此这条路径不会带上这些捕获的选择。

### Removed

| 层 | 移除内容 |
|---|---|
| 主进程服务 | `editors`、`beginEdit`、`releaseEdit`、`enqueue` 的 `consumeEditId` 输入、窗口销毁与回收到窗口池时的恢复逻辑，以及已发布快照中的 `editing` 标记 |
| IPC | `ai.followups.begin_edit`、`ai.followups.release_edit`、`consumeEditId` 参数 |
| 共享类型 | `ComposerFollowupQueueItem.editing` |
| 渲染进程 hook | `FollowupEditLease`、`releaseEdit`、`consumeEdit`、`retainEdit`、`getActiveEditLease`、`settleRetainedEdit`，以及锁的清理 effect |
| 输入框 | `ChatComposer.tsx` 中的释放、消费和保留调用点，以及 `AgentComposer.tsx` 中的 `queuedEditOwnership` |
| 队列面板 | 输入框队列条目上的“编辑中”徽标和被禁用的“插入消息”操作。Pi Durable 原生后续消息与其共用面板，这两者对它仍然保留 |

### Unchanged

队列仍由主进程拥有，且只存在于内存中。跨窗口快照、比较并交换的重排、暂停、引导以及无窗口时的排空，都保持 #25862 的契约。Pi Durable 原生后续消息的编辑由 [Pi Durable 队列笔记](../../implemented/feature/2026-11-26-pi-durable-queue.md) 负责，本方案不涉及。重新提交的消息在提交时捕获其聊天目标，与 [Cherry Cloud 归属笔记](../../implemented/architecture/2026-11-08-cherry-cloud-ownership-convergence.md) 下的每个排队 payload 一致。

## Alternatives considered

- **保留锁，并在标签页隐藏期间继续持有。** 已否决：它只修复一条路径。切换对话导致的重复仍然存在，而且今后任何生命周期路径都可能再次把锁和副本分开。
- **保留锁，由 hook 持有唯一的编辑会话并暂存普通草稿。** 已否决：离开对话必须结束会话，而结束会话会发出原件。一把永不隐式结束的锁需要比输入框存活更久的会话、孤儿锁的恢复机制，以及窗口关闭时的处理规则。
- **输入框非空时，把输入框内容写回被点击条目的位置（#21863）。** 已否决：用户从未提交的内容会进入自动发送队列。
- **暂存普通草稿，编辑结束后还原。** 已否决：暂存是一份有自己生命周期的隐藏状态，与正在移除的缺陷形态相同。
- **条目级暂停标记，让条目留在队列中但永不自动发送。** 未采用：它能在窗口关闭后保留条目，但会增加队列状态和一个释放控件。如果窗口关闭时丢失编辑中的草稿被证明代价过高，再重新考虑。
- **在队列行内编辑。** 已否决：每一行都需要第二个编辑器来处理 token、附件和模型控件。

Codex、Gemini CLI 以及 Zed 的“移到输入框”操作都在编辑时移除条目。Gemini CLI 只在输入为空时允许这样做。

## Acceptance criteria

- AC1 — 点击排队后续消息上的“编辑”后，该条目在所有窗口的队列中消失，其文本、token、附件和捕获的选择载入输入框；队列面板不显示任何编辑中标记。 (verification: 主进程单元测试 + 渲染进程测试)
- AC2 — 点击“编辑”之后，隐藏再显示标签页，或切换到另一个对话再切回，都不会派发任何消息，返回时内容仍在该对话的输入框中。 (verification: 渲染进程测试 + Electron)
- AC3 — 提交编辑后的内容时，轮次运行中恰好在队尾加入一个条目，空闲时恰好发送一条消息；原始文本始终不会被派发。 (verification: 渲染进程测试 + Electron)
- AC4 — 对主进程正在派发的条目，或已被另一个窗口先行移除的条目点击“编辑”，输入框和队列都保持不变。 (verification: 主进程单元测试 + 渲染进程测试)
- AC5 — 输入框中有非空白文本、知识库选择以外的 token 或附件时点击“编辑”，输入框和队列都不改变，并显示一条在所有随产品发布的语言中均已翻译的提示。 (verification: 渲染进程测试 + i18n 检查)
- AC6 — 主进程确认移除之前输入框已经离开该对话时，内容成为该对话的草稿，而不会出现在当前显示的对话中。 (verification: 渲染进程测试)
- AC7 — 关闭窗口不会派发为编辑而取出的消息，仍在排队的条目在没有窗口时照常排空。 (verification: 主进程单元测试)
- AC8 — `ai.followups.begin_edit`、`ai.followups.release_edit`、`consumeEditId` 参数和输入框队列条目的 `editing` 标记在 IPC schema、主进程服务和渲染进程 hook 中均不再存在。 (verification: 类型检查 + 源码搜索)
- AC9 — Pi Durable 原生后续消息的编辑行为与之前一致。 (verification: 现有的 `NativeQueuedFollowups` 与 `followups` 测试)

## Risks

- **切换编辑目标的行为改变。** #21863 允许用户在编辑 A 时点击 B 的“编辑”，并把 A′ 放回原位。现在需要先提交。被拒绝的“编辑”不会丢弃任何内容，而丢弃内容正是 #21855 的诉求所在。
- **关闭窗口会丢失编辑中的草稿。** 为编辑而取出的消息是只存在于内存中的草稿。关闭窗口或退出应用会丢弃它，而之前的锁会把它放回队列并按未编辑的内容发出。
- **其他窗口不再有标记。** 它们看到的是条目消失，而不是“编辑中”徽标。
- **智能体投递不再等待。** 跨 Session 投递只对可运行的排队条目让行，因此不再等待一条正在编辑的消息。
- **测试被替换。** hook、两个输入框和主进程服务中的锁测试被删除，换成移除测试。冒烟用例 `tests/e2e/smoke/queuedFollowupEditing.test.ts` 断言的是 #21863 的写回行为，必须重写。
- **草稿缓存的重叠。** 未合并的 PR #30358 和 #25550 修改输入框草稿存储，可能与输入框这一层冲突。
