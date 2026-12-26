# Agent Note：自定义 Chat Completions 模型检测使用服务端默认推理强度

Status: implemented

[English](2026-12-01-compatible-model-health-probe.md) | 中文

## 问题

模型检测会显式请求推理强度 `none`。如 [#23430](https://github.com/CherryHQ/cherry-studio/issues/23430) 所述，一些自定义 Chat Completions 服务拒绝这个值，但使用默认强度时可以正常生成文本。

## 决策

Chat Completions 端点没有注册的供应商预设时，两种文本检测模式都不指定推理强度。无助手的参数管线因此省略 `reasoning_effort`，模型保存了默认档位时也一样。端点选择项均未设置时使用的隐式通用 Chat Completions 路由也在此范围内。持久化的 `presetProviderId: null` 表示自定义供应商，即使其 ID 与注册表条目相同。注册预设和其他协议继续使用显式推理强度。

## 备选方案

- 检测被拒绝后，省略推理强度再重试。额外的请求会占用总超时时间，并使延迟测量失真。

## 后果

自定义 Chat Completions 服务可以使用自己的推理档位。如果服务默认启用推理，检测延迟可能包含推理耗时。

## 验证

- 回归 — `AiService.compatibleHealthProbe.test.ts` 使用生产 SQLite 迁移、公共供应商与模型投影、生产配置及参数构建器和匹配的 SDK 适配器，捕获隐式路由、自定义 ID 冲突、已保存档位和预设默认配置及别名在两种检测模式下的请求。它还验证预置供应商保留预设关联。
- 回归 — `buildAgentParams.test.ts` 使用生产适配器命名空间捕获字段省略和显式强度的序列化；正向对照能发现捕获适配器忽略已填充选项的问题。
