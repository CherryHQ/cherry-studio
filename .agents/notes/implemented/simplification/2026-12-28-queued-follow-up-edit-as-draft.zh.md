# Agent Note: 编辑排队的后续消息即把它撤回成输入框草稿

Status: implemented

[English](2026-12-28-queued-follow-up-edit-as-draft.md) | 中文

## Problem

用户点击排队后续消息上的“编辑”后，期望这条消息在自己重新提交之前不会被发出。此前的设计无法保证这一点。

“编辑”曾把条目留在主进程拥有的队列中，并加上归属于窗口的编辑锁（`src/main/ai/ComposerFollowupQueueService.ts` 中的 `editors`），同时把内容作为临时草稿显示在输入框中，盖在该对话的普通草稿之上（`src/renderer/components/composer/variants/shared/useTemporaryDraft.ts` 中的 `queuedEdit`）。渲染进程用易失的 ref 镜像这把锁（`src/renderer/components/composer/useFollowupQueue.ts`）。因此在编辑期间，一条消息同时存在两份，而且两份的生命周期不同。只要 hook 的 effect 被清理，锁就会结束，而临时草稿不会比锁存活得更久：

- **标签页被隐藏。** 标签页通过 React `<Activity>` 保活（`src/renderer/components/layout/KeepAliveActivity.tsx`）。隐藏标签页会执行 hook 的清理函数，它调用 `ai.followups.release_edit`。当前轮次一结束，主进程就派发未经编辑的原件。用户回来时，输入框丢弃临时草稿，重新显示普通草稿。
- **切换对话。** 切换对话会在两个输入框中执行同一个清理函数，结果相同。

这两种情况下，编辑内容都会丢失，而用户选择编辑的那条消息照样被发出。在 #30358 之前，Chat 输入框会把编辑后的文本保留为该对话的草稿，因此同样的路径会把消息发送两次。

另有一个旧缺陷出自同一结构。正在派发的条目可能既被发出又被载入输入框，因为 `editItem` 的消息编辑分支在 `ai.followups.remove` 完成之前就恢复了条目。

## Decision

### Behavior

“编辑”把条目从队列中移除，并让它的内容成为该对话的普通输入框草稿。

1. 渲染进程调用 `ai.followups.remove`，带上 `forEdit` 标记，并等待结果。主进程原子地移除条目，并拒绝正在派发或已经不存在的条目。结果返回之前，同一对话中的再次“编辑”会被忽略。
2. 只有移除成功后，渲染进程才把条目的文本、token、附件以及捕获的模型、知识库和推理选择载入输入框。移除被拒绝时不做任何改动。
3. 此后这份内容就是普通草稿。隐藏标签页、切换对话、输入历史预览和编辑已发送消息都按各自现有的草稿规则处理它。只有显式提交才会发出它：对话忙碌时在队尾加入一个新条目，对话空闲时直接发送。第一次提交尚在被接受的过程中重复提交，不会排入第二份。
4. 输入框中有非空白文本、token 或附件时，“编辑”被拒绝。仅有知识库选择不算作输入。输入框和队列保持不变，并显示一条本地化提示，请用户先发送或清空当前输入。主进程确认移除时会再做一次同样的检查。如果这期间输入框有了输入，输入框保留这些输入，这条消息作为新条目回到队尾，并显示该提示。
5. 正在编辑已发送消息的输入框不受第 4 步约束，保留原有规则：“编辑”移除条目并替换编辑器内容，顺序与第 1、2 步一致。
6. 如果主进程确认移除之前输入框已经离开该对话，这份内容成为该对话的草稿。如果该对话已经有保存的草稿，或者它的输入框没有草稿持久化，这条消息改为回到队尾，因此草稿和消息都不会丢失。草稿存储没有推理和服务层级字段，因此草稿这条路径不会带上这些捕获的选择。
7. 已暂停的队列在轮次运行期间变空后仍保持暂停。因此从中取出再重新提交的消息仍要等待“继续”。空队列的暂停在点击“继续”或轮次结束时结束。
8. 主进程为条目发布的文件（例如远程提交的附件）继续为取出该条目的窗口保留。只有这个窗口可以把它们重新加入队列。它重新加入队列时，或窗口关闭、回收到窗口池时，这些文件被释放。

不在编辑已发送消息时，被移除的条目写入该对话保存的草稿，由 #30358 的草稿绑定投射到编辑器中。被隐藏的 `<Activity>` 标签页仍然拥有它的对话：标签页隐藏期间确认的移除，会在标签页重新显示时出现在它的编辑器中，只有 Activity 被丢弃或切换对话才会走第 6 步的延迟确认路径。

### Removed

| 层 | 移除内容 |
|---|---|
| 主进程服务 | `editors`、`beginEdit`、`releaseEdit`、`enqueue` 的 `consumeEditId` 输入、窗口销毁与回收到窗口池时的恢复逻辑，以及已发布快照中的 `editing` 标记 |
| IPC | `ai.followups.begin_edit`、`ai.followups.release_edit`、`consumeEditId` 参数 |
| 共享类型 | `ComposerFollowupQueueItem.editing` |
| 渲染进程 hook | `FollowupEditLease`、`releaseEdit`、`consumeEdit`、`retainEdit`、`getActiveEditLease`、`settleRetainedEdit`，以及锁的清理 effect |
| 输入框 | `ChatComposer.tsx` 中的释放、消费和保留调用点，以及 `AgentComposer.tsx` 中的 `queuedEditOwnership` |
| 队列面板 | 输入框队列条目上的“编辑中”徽标和被禁用的“插入消息”操作。Pi Durable 原生后续消息与其共用面板，这两者对它仍然保留 |
| 远程访问 | `AgentFollowupService` 曾为输入框队列条目报告的 `editing` 状态和编辑锁冲突 |

### Unchanged

队列仍由主进程拥有，且只存在于内存中。跨窗口快照、比较并交换的重排、引导以及无窗口时的排空，都保持 #25862 的契约。暂停只发生第 7 步所述的变化。Pi Durable 原生后续消息的编辑由 [Pi Durable 队列笔记](../feature/2026-11-26-pi-durable-queue.md) 负责，本决策不涉及。重新提交的消息在提交时捕获其聊天目标，与 [Cherry Cloud 归属笔记](../architecture/2026-11-08-cherry-cloud-ownership-convergence.md) 下的每个排队 payload 一致。

### Relation to remote follow-ups

[远程后续消息引导笔记](../feature/2026-12-28-remote-followup-steering.md) 保留它的线上协议契约、乐观并发、上传保留，以及渲染进程只能原样往返主进程已发布的 `prePublishedPart` 这条规则。本决策替换了该笔记所依赖的桌面端编辑租约。信任锚点从正在编辑的条目，改为为取出该条目的窗口保留的文件（第 8 步）；远程客户端看到的是条目离开队列，而不再是 `editing` 状态。持久化队列仍会报告 `editing`。

## Alternatives considered

- **保留锁，并在标签页隐藏期间继续持有。** 已否决：它只修复一条路径。切换对话导致的重复仍然存在，而且今后任何生命周期路径都可能再次把锁和副本分开。
- **保留锁，由 hook 持有唯一的编辑会话并暂存普通草稿。** 已否决：离开对话必须结束会话，而结束会话会发出原件。一把永不隐式结束的锁需要比输入框存活更久的会话、孤儿锁的恢复机制，以及窗口关闭时的处理规则。
- **输入框非空时，把输入框内容写回被点击条目的位置（#21863）。** 已否决：用户从未提交的内容会进入自动发送队列。
- **保留底下的普通草稿，把编辑内容显示为临时草稿，即 #30358 之后 main 曾采用的做法。** 已否决：临时草稿依赖这把锁，因此任何结束锁的路径仍会发出原件并丢弃编辑内容。
- **在队列中留一份可运行的条目副本来保住暂停。** 已否决：留在队列中的副本可能被派发，这正是被移除的缺陷。暂停改为保存在队列记录上。
- **条目级暂停标记，让条目留在队列中但永不自动发送。** 未采用：它能在窗口关闭后保留条目，但会增加队列状态和一个释放控件。如果窗口关闭时丢失编辑中的草稿被证明代价过高，再重新考虑。
- **在队列行内编辑。** 已否决：每一行都需要第二个编辑器来处理 token、附件和模型控件。

Codex、Gemini CLI 以及 Zed 的“移到输入框”操作都在编辑时移除条目。Gemini CLI 只在输入为空时允许这样做。

## Consequences

- **切换编辑目标需要先提交。** #21863 允许用户在编辑 A 时点击 B 的“编辑”，并把 A′ 放回原位。现在在输入框被发送或清空之前，B 的“编辑”会被拒绝。被拒绝的“编辑”不会丢弃任何内容，而丢弃内容正是 #21855 的诉求所在。
- **关闭窗口会丢失编辑中的草稿。** 为编辑而取出的消息是只存在于内存中的草稿。关闭窗口或退出应用会丢弃它，而之前的锁会把它放回队列并按未编辑的内容发出。窗口在移除结果到达之前就关闭，属于同一种情况，因为第 6 步需要窗口仍然存在。主进程不记录被移除的消息，关闭时也不恢复它，因为恢复的消息会按未编辑的内容发出。主进程只跟踪第 8 步的文件，并释放它们。
- **其他窗口没有标记。** 它们看到的是条目消失，而不是“编辑中”徽标。
- **智能体投递不会等待。** 跨 Session 投递只对可运行的排队条目让行，因此不会等待一条正在编辑的消息。
- **仍有几条路径会发出未编辑的内容。** 移除被确认时输入框已经有了输入、输入框已经离开而该对话有保存的草稿，或是在没有草稿持久化的智能体启动输入框中，条目都会回到队列，并按排队时的内容派发。
- **回到队列的条目会丢失队列位置。** 它以新的 id 加入队尾。
- **暂停比变空的队列存活得更久。** 轮次结束之前，队列变空后提交的后续消息同样要等待“继续”，无论队列是因为“编辑”、移除还是引导而变空。
- **不保留远程身份。** 由远程客户端提交、在桌面端编辑的后续消息会作为一条新消息重新提交，不带主进程为远程提交分配的消息 id。
- **锁测试已不存在。** hook、输入框和主进程服务的测试断言移除、拒绝和草稿恢复；`tests/e2e/smoke/queuedFollowupEditing.test.ts` 原先断言 #21863 的写回行为，现在覆盖隐藏标签页和显式重新提交。

## Verification

- AC1 — `npx vitest run src/main/ai/__tests__/ComposerFollowupQueueService.test.ts` 和 `npx vitest run src/renderer/components/composer/__tests__/useFollowupQueue.test.tsx`：已发布的快照对每个订阅者都去掉该条目，输入框只在移除被确认后才收到文本、token、附件字节和选择。
- AC2 — `npx vitest run src/renderer/components/composer/variants/__tests__/ChatComposer.test.tsx`、同样方式运行 `AgentComposer.test.tsx`，以及 `pnpm playwright test tests/e2e/smoke/queuedFollowupEditing.test.ts`：使用真实的 `KeepAliveActivity`，在隐藏之前、隐藏期间或切换对话之后确认的移除都不派发任何消息，并回到它自己的对话；在 Electron 中，被隐藏的 Chat 标签页只排空另一条排队消息，并保留编辑后的草稿。
- AC3 — 同样的输入框测试和冒烟用例：忙碌的对话在队尾得到一个新条目，空闲的对话只发送一次，第一次入队期间重复提交不会增加条目；在 Electron 中没有任何请求包含原始文本。
- AC4 — `ComposerFollowupQueueService.test.ts` 和 `useFollowupQueue.test.tsx`：移除正在派发或已被移除的条目返回 false，普通编辑器和已发送消息编辑器都保持不变。
- AC5 — `useFollowupQueue.test.tsx`、两个输入框测试、`pnpm i18n:check` 和冒烟用例：文本、token 或文件会拒绝“编辑”并显示提示，仅有知识库选择或空白则不会，编辑已发送消息时会取走条目，18 个语言目录都包含该提示。
- AC6 — `useFollowupQueue.test.tsx` 和两个输入框测试：在切换或卸载之后确认的移除带着文件和知识库选择进入原对话的草稿缓存；该对话已有保存的草稿，或是在没有持久化的智能体启动输入框中，保存的草稿保持不变，这条消息重新排队。
- AC7 — `ComposerFollowupQueueService.test.ts`：回收或销毁正在编辑的窗口不派发任何消息，剩余的条目通过后台监听器排空。
- AC8 — `git grep -nE "begin_edit|release_edit|consumeEditId" -- src tests packages` 没有结果，覆盖改动的主进程、共享层和渲染进程文件的局部 `tsc --noEmit` 项目通过。
- AC9 — `npx vitest run src/renderer/components/composer/__tests__/NativeQueuedFollowups.test.tsx`、`npx vitest run packages/agent-runtime-pi-durable/tests/followups.test.ts` 和冒烟用例的 Work Agent 场景：原生后续消息保留“编辑中”徽标、被禁用的“插入消息”操作以及保存和取消。
- AC10 — `useFollowupQueue.test.tsx` 和两个输入框测试：移除尚未确认时输入的文本留在编辑器和保存的草稿中，这条消息在队尾入队一次，提示显示一次，且没有任何内容被发出。
- AC11 — `ComposerFollowupQueueService.test.ts`：取出最后一个已暂停的条目并把修改后的内容入队之后，轮次结束时不派发任何消息，点击“继续”派发一次修改后的内容；变空的已暂停队列在轮次结束时被丢弃。
- AC12 — `ComposerFollowupQueueService.test.ts` 和 `npx vitest run src/main/services/remoteAccess/__tests__/agentFollowups.test.ts`：取出远程后续消息的窗口可以把主进程发布的文件重新入队，其他窗口会被拒绝，销毁或回收该窗口会释放文件保留。
