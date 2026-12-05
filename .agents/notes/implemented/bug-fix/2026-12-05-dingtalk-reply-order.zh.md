# Agent Note: 钉钉文本回复的发送顺序

Status: implemented

[English](2026-12-05-dingtalk-reply-order.md) | 中文

## Problem

钉钉的一条长文本回复可能需要多次 HTTP 请求。单条回复会依次发送各段，但某一段等待接口返回时，同一会话的另一条回复可能插到前一条的两段之间。

## Decision

复用现有的按键串行队列，以会话 ID 为键，将整条文本回复放入队列。每条回复保留原有的回复上下文和连接生命周期。旧连接停用时，取消它仍在排队的发送任务，并为下一次连接建立新队列。

## Alternatives considered

逐个请求排队仍可能让不同回复的片段交错。所有会话共用同一个队列，则会让无关会话也等待某次较慢的请求。

## Consequences

某条回复发送缓慢时，同一会话后续的文本回复需要等待。其他会话仍可并行发送。某段发送失败时，跳过该回复剩余的段，后续回复仍可继续。该顺序只覆盖发出的请求，接收一侧的展示顺序由钉钉客户端决定。

## Verification

- Regression — `pnpm test:main src/main/ai/channels/adapters/__tests__/DingTalkAdapter.test.ts`：延迟 webhook 响应，验证同一会话的完整回复顺序和不同会话并行发送，并检查分段发送失败后队列继续处理以及重连时取消旧任务。
