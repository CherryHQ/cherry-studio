# Agent Note：自定义 Chat Completions 模型检测使用服务端默认推理强度

Status: implemented

[English](2026-12-01-compatible-model-health-probe.md) | 中文

## 问题

模型检测会显式请求推理强度 `none`。如 [#23430](https://github.com/CherryHQ/cherry-studio/issues/23430) 所述，一些自定义 Chat Completions 服务拒绝这个值，但使用默认强度时可以正常生成文本。

## 决策

Chat Completions 端点没有注册的供应商预设时，两种文本检测模式都使用服务端默认配置。现有参数管线会为通用兼容端点省略推理强度字段。注册预设和其他协议继续使用显式推理强度。

## 备选方案

- 检测被拒绝后，省略推理强度再重试。额外的请求会占用总超时时间，并使延迟测量失真。

## 后果

自定义 Chat Completions 服务可以使用自己的推理档位。如果服务默认启用推理，检测延迟可能包含推理耗时。

## 验证

- 回归 — `AiService.test.ts` 覆盖自定义和已注册供应商的流式与非流式检测分支。`buildAgentParams.test.ts` 捕获通用适配器发出的请求体，确认其中省略了 `reasoning_effort`。
