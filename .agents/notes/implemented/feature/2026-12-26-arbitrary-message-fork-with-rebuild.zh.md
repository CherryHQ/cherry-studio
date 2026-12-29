# Agent Note：任意消息边界 Fork 与原生上下文重建

Status: implemented

[English](2026-12-26-arbitrary-message-fork-with-rebuild.md) | 中文

## Problem

Agent 会话 Fork 目前只接受来自支持原生分叉的运行时（Claude Code 或 Pi Durable）且携带有效原生 checkpoint 的成功助手回复。失败或暂停的回复、没有 checkpoint 的历史或导入历史，以及所有本地运行时（Codex、Cursor、ACP、内置本地 Agent）都会被 `not_turn_boundary`、`legacy_history`、`unsupported_checkpoint` 或 `runtime_unsupported` 拒绝。对于失败的回复，即使它就是唯一一条助手回复，菜单仍会显示 `not_turn_boundary` 文案，掩盖了该回合未完成的事实。

Edit-and-resend 也有同样的 checkpoint 门槛：任何非首次编辑都要求编辑输入之前存在有效的原生 checkpoint，因此旧版本 checkpoint、导入历史续写和原生历史漂移都会阻止编辑（issue #29367、#29702、#27106），即使替换分支本身是产品层操作。

产品会话本身已经有通用的重建路径：通过 `inspectTurnBranchTx` / `resolveExecutionTransition` 创建带 `handoffCutoffMessageId` 的新原生上下文，首次提交时由 `readSessionHistory` 注入仅模型可见的参考历史。导入、跨运行时改绑、退场运行时续写和原生存储缺失都已在复用这套机制。

## Decision

在任意已落定的产品消息边界提供 Fork：任意已放置且状态为 `success`、`error` 或 `paused` 的助手消息，以及任意就绪的用户输入（排除排队投递、steer 和未放置输入）。中间展示片段仍不在范围内；一个 Run 仍只在最后一个内容边界暴露操作。

1. **优先原生分叉。** 当选中边界及保留前缀中的所有原生上下文分组都有有效 checkpoint 时，继续使用运行时的原生 fork。现有发布、checkpoint 重映射、工作区目标、任务运行 fork 以及编辑重发规则保持不变。
2. **重建兜底。** 原生分叉不可用时——缺少 checkpoint、checkpoint 格式错误或来自其他运行时、失败或暂停的回复、不支持的运行时，或原生准备报告历史缺失、变化、损坏和检查点不受支持——把复制的产品前缀发布为不带任何原生上下文和 checkpoint 的子会话。子会话第一次发送会解析为 `create_fresh`，其 `handoffCutoffMessageId` 指向复制的分支头，由现有参考历史交接为新原生上下文播种。工作区、源变化、取消和操作失败仍沿用现有的清理与回滚失败路径。
3. **可用性。** 主进程对每个可重建边界返回 `fork: null`。`not_turn_boundary` 只保留给等待中的助手回复、中间展示片段以及不是就绪边界的用户输入；没有可用分叉边界的用户消息隐藏该操作，不显示禁用提示。界面不告知用户结果来自原生 checkpoint 还是重建上下文。
4. **会话级 Fork。** 会话菜单在该最新消息报告 `fork: null` 时直接以它为目标，不再要求它必须是成功的助手回复。
5. **Edit-and-resend 重建。** 就绪的用户输入不再要求原生 checkpoint 即可编辑。前驱边界可分叉时仍优先原生分叉；否则（以及原生历史或 checkpoint 准备失败时）编辑会预留一个 handoff cutoff 停在替换输入之前的待激活上下文（Claude Code 和本地运行时使用被编辑输入，Pi Durable 使用保留的前驱消息），替换分支，并在首次发送时注入参考历史。Claude Code、Pi Durable 和本地运行时都会预留各自的运行时身份；Claude 原生编辑保留 checkpoint 来源的配置目录，重建编辑则解析当前提供方的配置目录（外部 CLI provider 使用用户的 CLI 登录目录）；steer、unplaced、delivery、等待中、忙碌和历史变化的目标保持原有拒绝行为。

`readSessionHistory` 会过滤仅界面使用的 `data-error` 和 `data-agent-session-fork` 片段，被撤回的 paused 用户输入也不会成为 Fork/Edit 边界或进入参考历史，因此重建上下文只携带模型实际收到过的对话。定时任务运行的 Fork 使用同样的原生优先/重建兜底策略；准备阶段失败时仍按既有原因回退到空上下文后台会话。

## Alternatives considered

- 保留仅 checkpoint 的 Fork，并在使用重建上下文时弹出确认。否决：宿主本来就会内部决定保真度，额外提示只增加操作成本，不改变结果。
- 按 harness 从产品消息重建原生转录。否决：这会复制 Claude JSONL 与 Pi durable 的存储格式、压缩引用和 checkpoint 映射；现有参考历史契约与 harness 无关。
- 为每个 part 或中间展示片段捕获 checkpoint。本阶段否决：它不覆盖失败回复、旧数据和本地运行时，而且片段级 fork 需要单独的 UI 与前缀规则。
- 为用户消息 Fork 推导前驱 checkpoint。否决：用户输入不是原生答案边界；在该位置重建上下文才是通用行为。

## Consequences

- 重建上下文是有损的：参考历史会截断过长的工具输出（1,500 字符）和错误（256 字符），不保留压缩状态和原生签名，也从不恢复工作区文件。只要原生 checkpoint 可用就继续优先原生分叉。
- 原生准备部分完成后回退，可能让共享存储中保留一个惰性的已准备原生会话，这是现有发布恢复契约的要求。
- 在用户输入处 Fork 会以该输入结束子分支，因此下一次模型提交会在新提示词之前再次以参考历史的形式看到它。
- 重建的编辑同样继承参考历史的截断并省略原生压缩状态；只要原生 checkpoint 可用仍优先原生分叉。本地运行时编辑从原来的隐藏改为依赖参考历史。

## Verification

- AC1 — 任意已放置且状态为 `success`、`error` 或 `paused` 的助手消息和任意就绪用户输入都提供 Fork，不要求 checkpoint；等待中的助手回复、非就绪用户输入和非最终展示片段仍不可用。由 `src/main/ai/agentSession/fork/__tests__/historyActions.test.ts` 和 `src/renderer/pages/agents/messages/__tests__/agentMessageListAdapter.test.tsx` 验证。
- AC2 — 当选中边界及所有原生上下文分组都拥有有效 checkpoint 时，Fork 使用运行时的原生 fork，并在子会话中绑定重映射后的 checkpoint 与 resume token。由 `src/main/ai/agentSession/fork/__tests__/publication.test.ts` 和 `src/main/data/services/__tests__/AgentSessionMessageService.test.ts` 验证。
- AC3 — 对没有可用 checkpoint 的消息（缺失、格式错误、来自其他运行时、失败回复或不支持的运行时）执行 Fork，会把产品前缀发布到不带原生上下文和 checkpoint 的子会话，且不会调用驱动层的原生 fork。由上述 fork 发布与数据服务测试验证。
- AC4 — 在重建子会话中的第一次发送会解析为新的原生上下文，其 handoff cutoff 是复制的边界，且 `readSessionHistory` 提供复制的产品前缀。由 `publication.test.ts` 和 `src/main/ai/agentSession/__tests__/sessionHistory.test.ts` 验证。
- AC5 — 原生准备中因历史缺失、变化、损坏或检查点不受支持而失败时会回退为重建子会话；工作区、源变化和取消错误保留原有的失败与清理路径。由 `publication.test.ts` 验证。
- AC6 — 会话级 Fork 在该最新消息报告 `fork: null` 时接受它；现有 fork 来源标记、工作区复制/供给和任务运行 fork 规则保持不变。由主进程和渲染层测试验证。
- AC7 — 任意就绪用户输入无需原生 checkpoint 即可编辑；steer、unplaced、delivery、缺失父节点、等待中、忙碌和历史变化的目标保持原有拒绝行为。由 `historyActions.test.ts`、`AgentSessionMessageService.test.ts` 和渲染层消息编辑测试验证。
- AC8 — Edit-and-resend 在前驱边界可原生分叉时优先原生分叉；否则通过 handoff cutoff 停在替换输入之前的待激活上下文重建（按运行时使用被编辑输入或保留的前驱，Claude 使用解析后的提供方配置目录），覆盖 Claude Code、Pi Durable 和本地运行时，并在原生历史/checkpoint 失败时回退重建，同时保留工作区、源变化和取消的失败路径。由 `publication.test.ts`、`src/main/ai/runtime/claudeCode/__tests__/claudeContext.test.ts`、`src/main/ai/agentSession/__tests__/localEditRebuild.test.ts` 和 `src/main/ai/streamManager/context/__tests__/AgentChatContextProvider.test.ts` 验证。
