# Agent Note: 桌面端固定推理模型的思考开关

Status: implemented

[English](2026-12-03-thinking-toggle-fixed-models.md) | 中文

## Problem

桌面聊天对固定推理模型（具备 REASONING 能力但没有可调 `selectableEfforts` 词表）隐藏了思考控件，因为 `deriveThinkingOptions()` 返回 `undefined`，导致 `ModelSpeedControl` 返回 `null`。同一模型在移动端有开/关开关，issue #24820 要求桌面端对齐：可调模型显示思考开关加强度选择器且均影响实际发包，仅对无推理能力模型隐藏。

## Decision

对带有实质化 `reasoning` 对象的固定推理模型，提供最小 `default`/`none` 开/关切换。`default` 表示走 provider 默认（推理开），不下发参数；`none` 在端点 wire 支持 `off` 时显式关闭，否则省略该参数。`resolveReasoningEffortForModel()` 在切到固定模型时把陈旧的可调 effort 映射回 `default`，并保留显式的 `none`。主端解析器允许固定模型（无已声明档位）的 `none`，并下发端点 `off` 模式；刻意省略 `none` 的可调模型保持原有省略行为，避免陈旧的关闭误关掉不支持关闭的模型。没有实质化 `reasoning` 对象的纯能力模型保持隐藏，以保留无 assistant 时清空 `reasoning` 的行为。无推理能力模型保持隐藏。

## Alternatives considered

在 `deriveSelectableEfforts()` 中为所有固定模型合成 `none` 被否决：renderer 拿不到 wire profile，无法区分常开 wire（无 `off` 模式）与支持关闭的通用 wire，会在常开端点上造出点了没效果的开关。继续隐藏固定模型被否决，因为那会保留已上报的桌面/移动端差异。无 assistant 时的按次推理控制被推迟：那里的持久化控件没有归属且 `handleReasoningEffortChange` 直接返回，本次不改该范围。

## Consequences

聊天与 Agent composer 对可调与固定推理模型显示思考开关，对无推理能力模型隐藏。从可调 effort 切到固定模型时落到 provider Default（开），而不会静默关闭思考。固定模型的 `none` 在有 `off` 模式的 wire 上关闭思考（如通用 `reasoningEffort: none`），在没有 `off` 模式的 wire 上省略。

## Verification

- Regression — `reasoningVocabulary.test.ts`：固定模型暴露 `['default','none']`，陈旧可调 effort 映射为 `default`，显式 `none` 保留，`isThinkingEnabled` 区分开/关。
- Regression — `reasoningSerializers.test.ts` C5：固定模型的 `none` 在通用 wire 上编码为 `{reasoningEffort:'none'}`；刻意省略 `none` 的可调模型仍省略。
- Regression — `ModelSpeedControl.ui.test.tsx`：固定模型渲染开/关单选菜单（无滑杆）并可切到 `none`。
- Regression — `ChatComposer.test.tsx` + `AgentComposer.test.tsx`：新投影下 348 项通过。
