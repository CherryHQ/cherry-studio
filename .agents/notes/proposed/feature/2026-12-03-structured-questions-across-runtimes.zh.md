# Agent Note: 跨 Agent 运行时的结构化提问一致性

Status: proposed

[English](2026-12-03-structured-questions-across-runtimes.md) | 中文

## Problem

[Issue #20215](https://github.com/CherryHQ/cherry-studio/issues/20215)：用户安装的技能会提出结构化的多选问题，以引导长时间的 Agent 工作流。同一个工作流在 Claude Agent 下渲染为交互式问题（通过其 `AskUserQuestion` 工具），而在 DeepSeek Harness（DSH）下退化为纯文本选项。用户无法判断是技能配置错误，还是所选运行时缺少该交互能力。

相关归属保持不变：`AskUserQuestion` 的校验与语义归 `packages/agent-behavior`（见 [agent-behavior 决策](../architecture/2026-10-18-agent-behavior-package.md)）；各运行时的能力描述归 `src/shared/ai/agentRuntimeCapabilities.ts`（见 [运行时能力决策](../architecture/2026-11-26-desktop-agent-runtime-capabilities.md)）；委派任务中经由父会话路由的结构化问题归 [本地委派决策](2026-11-09-local-agent-delegation.md) 覆盖。但它们都没有声明各运行时的结构化提问支持情况、降级契约以及与 A2UI 的边界。

## Proposal

### 能力声明

在 `AgentRuntimeCapabilities` 中新增 `structuredQuestions`（`claude-code`、`pi`、`pi-durable` 和 `local` 均为 true），并在新建的 `src/shared/ai/structuredQuestionCapability.ts` 中提供 preset 级别的 `supportsStructuredQuestions({ agentType, presetId })` 判定。DeepSeek Harness preset（`deepseek-harness`）是已知不支持的运行时；未知 preset 默认视为支持，避免新的 CLI 被静默降级。

### 标准化控件

对所有声明支持的运行时复用现有渲染器：`AskUserQuestionComposer`（单选、多选、自定义文本备注、elicitation、`native-request` 与访谈动作）与 `projectInteractionForm`（`question` / `native-question` / `elicitation` 表单）。不引入新的控件体系。

### 不支持运行时的降级

触发条件是当前会话解析后的能力状态——即该会话 `supportsStructuredQuestions({ agentType, presetId }) === false`——而不是 `AskUserQuestion` 审批的到达。DeepSeek Harness preset 从不产生该审批；其技能步骤以普通文本呈现。

当判定为不支持时，由该状态驱动，在纯文本降级之前展示明确的能力说明——编辑器内以 `agent.askUserQuestion.unsupportedNotice` 作为常驻的 Agent 模式提示（即使没有待回答问题也可见），远端投影以 `remote.interaction.questionUnsupported` 提示作为会话能力的一部分。当不支持的 preset 下确实存在待处理的 `AskUserQuestion` 审批时（例如切换运行时后转发的请求），同样的提示出现在降级控件之前。绝不从非结构化文本中合成控件。

### 切换与重试时保留

未提交的答案草稿目前按 approval id 键控，因此切换运行时（DSH 切到 Claude Agent）或重试导致相同问题以新的 approval id 重新下发时，会丢失待回答的选择。当新请求的问题摘要一致且目标尚无答案时，迁移草稿；迁移后的答案仍只针对新 approval id 提交一次。

### 契约边界

结构化问题仅指经 schema 校验的 `AskUserQuestion` 契约（1–4 个问题，每个 2–4 个选项）。任意 A2UI / 远端 UI 输出仍不受支持。在 `local-agent-runtime.md` 与 `adding-a-runtime.md` 中记录该边界。

## Alternatives considered

- 为每个 CLI 维护完整的能力矩阵：准确但维护负担重，且容易与现实脱节；带默认支持的拒绝名单已能覆盖已知缺口（DSH）。
- 把 DSH 的纯文本选项解析成合成控件：违反非目标，可能捏造选项，并掩盖真正的限制。
- 为不支持的运行时另建降级编辑器：与现有纯文本路径（自定义回答输入框 / `customText` 备注）重复，没有收益。

## Acceptance criteria

- AC1 — 每个 library 运行时都声明支持结构化提问，且 DeepSeek Harness preset 声明不支持。(verification: unit — capability owners)
- AC2 — 同一个结构化单选请求在每个声明支持的运行时渲染出等效可用的控件。(verification: renderer and main — composer/projection owners)
- AC3 — 同一个结构化多选请求在每个声明支持的运行时渲染出等效可用的控件。(verification: renderer and main — composer/projection owners)
- AC4 — 不支持的 preset 仅凭其能力状态即说明该限制——选择该 preset 且无待回答问题时即可验证——然后再呈现纯文本降级。(verification: renderer and main — composer/projection owners)
- AC5 — 切换运行时或重试重新下发相同问题时，不丢失待回答的问题与已选答案，且答案只提交一次。(verification: unit and renderer — draft-cache owner)
- AC6 — 受支持的契约边界（仅 schema 校验的问题；无任意 A2UI、无文本合成控件）已文档化。(verification: docs gate — docs owner)

## Risks

- CLI 增减 elicitation 支持会导致 preset 能力漂移；拒绝名单需要基于证据更新。
- 草稿迁移可能把旧答案带到不相关的问题；已通过摘要匹配与仅空目标复制缓解。
- 远端客户端可能忽略警告提示；表单仍可按纯文本提交，不会丢失答案。
