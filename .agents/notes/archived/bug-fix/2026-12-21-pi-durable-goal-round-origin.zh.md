# Agent Note: 从 Durable 历史推导 Goal Mode 轮次来源

Status: implemented

[English](2026-12-21-pi-durable-goal-round-origin.md) | 中文

## Problem

Pi Durable 连接使用可变的 `nextOrigin` 字段标记自动轮次，但行为层只在发出 `goal-round` 事件后才更新该字段。原生观察可能在该事件到达宿主 sink 之前就上报活动轮次，因此首个 Goal Mode 轮次被报告为 `background-work`。AgentSessionRuntimeService 随后复用上一条助手回复的身份和投影，把本轮输出并入旧消息并丢失 Goal round 徽标。迟到的事件还可能残留到后续轮次。

## Decision

从识别轮次起始标记的同一份会话历史折叠中推导自动轮次来源。仅当最新的 user 或 marker 条目是 `goal-round` 标记时，`DurableObservation` 携带可选的 `turnOrigin`。PiDurableRuntimeConnection 将该值映射为 `AutonomousTurnOrigin`，其他自动轮次保持默认的 `background-work`。移除依赖事件顺序的旁路状态。

## Alternatives considered

- 将 goal-round 发出提前到 `turns.start` 之前仍依赖启动结果，被 busy 拒绝的启动会为未开始的轮次发布来源。
- 延迟 `beginAutonomous` 直到行为事件到达会引入新的时序假设，因为观察与行为投递没有顺序保证。
- 在通用 `InputState` 契约中增加 goal 元数据会让所有运行时耦合到 Pi Durable 的输入标记。

## Consequences

Durable 观察增加一个由已提交历史推导的可选展示字段。无论上一条回复处于空闲、等待持久化还是重开后恢复，goal 轮次都会以独立助手回复和徽标开始。后台工作、通知和子轮次保持原有来源。首个 goal 轮次运行期间现在会被会话忙碌检查看到。

## Verification

- Regression — `packages/agent-runtime-pi-durable/tests/projection.test.ts`：goal-round 标记报告第 1 轮，后续 user 轮次清除来源。
- Regression — `src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.native.test.ts`：goal 轮次报告第 1 轮的 `goal-round` 来源，goal 完成与 `/clear` 测试通过。
- Required checks — 包测试项目、projection 文件、native 连接文件、限定范围的 lint 与格式检查，以及 Node 和包类型检查通过。
