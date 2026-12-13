# Agent Note: 保持钉钉纯文本回复分段可读

Status: implemented

[English](2026-12-05-dingtalk-text-chunks.md) | 中文

## Problem

钉钉的纯文本回退路径按字节边界硬切，可能截断价格或单词。如果分段到达顺序有变，接收者无法确定各段的位置。

## Decision

在 UTF-8 字节预算内优先按段落、换行和空格切分。对拆分后的每一段编号，并将编号算入 1,800 字节上限。沿用现有回复或主动发送接口，逐段发送。

## Alternatives considered

- 每段都在达到字节上限时切分。这样一条消息能容纳更多文本，但可能截断词语和数字。
- 等客户端显示当前分段后再发送下一段。文本发送接口提供请求结果，适配器无法获得接收端已显示消息的回执。

## Consequences

接收者可根据编号排列同一条回复的各段。按发送顺序去掉编号可还原原文。文本载荷和传输沿用原有的渲染与投递语义。

## Verification

- Regression — `DingTalkAdapter.test.ts` 验证回调回复按段落分界编号，以及主动发送在文本上限内保留 UTF-8 内容。
