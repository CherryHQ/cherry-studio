# Agent Note: Claude Code Copilot Opus 5.5 网关别名

Status: implemented

[English](2026-11-02-claude-code-copilot-opus-55-alias.md) | 中文

## Problem

Claude Code 2.1.284 将带小数点的 Copilot 模型 ID 识别为 Opus 5，使用 200k 本地上下文预算，即使所选模型声明了 1M 窗口。网关如果在响应中恢复点号拼写，ClaudeOwner 就无法将实时用量与启动时声明的横杠别名匹配。

## Decision

对内部网关路由，仅当启用且可路由的同提供商模型不会占用该地址时，使用限定范围的 Claude 版本拼写别名。根据每个槽位声明的窗口和第一方主机判断添加 CLI 的 1M 标记。将别名解析回原始模型行和线路 ID。

仅当内部 Anthropic 请求通过别名命中时，在流式和非流式 Anthropic 响应的 `message.model` 中返回去掉 `[1m]` 的别名。ClaudeOwner 匹配预算时只去掉该标记，因此在首个 `result` 到达前就能上报窗口和输出预留。

## Alternatives considered

- 全局替换小数点会改变其他模型 ID，并可能路由到不同的模型。
- 保留带小数点的拼写可维持路由，但 CLI 显示仍不正确。

## Consequences

有歧义的别名保留原始拼写。目录变化可能改变派生的连接签名。公共网关准入和线路 ID 保持不变。如果在活跃轮次中启用同名横杠模型，后续未固定路由的请求可能在连接重建前精确命中新模型。

## Verification

- Regression — `node node_modules/vitest/vitest.mjs run --no-cache --project main src/main/features/apiGateway/__tests__/proxyStream.stream.test.ts -t Copilot` 在修复前有两项失败，修复后三项全部通过。实际 Anthropic SSE 的 `message_start` 和 `message_delta` 经 ClaudeOwner 处理后，在首个结果前确认已用 42 个 token、窗口 1000000、输出预留 64000。非流式响应也返回横杠别名，精确点号地址保持原样，上游仍使用点号 ID。
- Regression — `node node_modules/vitest/vitest.mjs run --no-cache --project main src/main/ai/runtime/claudeCode/__tests__/agentSessionWarmup.test.ts src/main/features/apiGateway/utils/__tests__/models.test.ts` 覆盖各槽位的 `copilot:claude-opus-5-5[1m]`、精确地址优先和歧义拒绝，均通过。
- Regression — 本地模拟服务探针显示，Claude Code 2.1.350 对点号 ID 和带标记的横杠别名都报告 `claude-opus-5-5` 和 1000000 的窗口，发送请求时去掉标记。`/model` 显示 `Opus 5.5`，省略窗口后缀。未验证已登录 Copilot 账号的实际 1M 请求或第一方订阅路径。
