# Agent Note: 本地 Claude Code Auto 模式分类器稳定性修复

Status: implemented

[English](2026-12-23-claude-auto-mode-classifier.md) | 中文

## Problem

在 [#18261](https://github.com/CherryHQ/cherry-studio/issues/18261) 中，当安全分类器请求卡顿、超时、返回空响应体或命中不兼容上游时，Claude Code 的 Auto 权限模式会直接 fail-closed 拒绝工具调用。

此外，Claude Agent SDK `0.3.350+` / `0.3.355` 在网关响应缺少 `safeguard_results` 时已停止自动回退到客户端本地 XML 分类器。在本地网关路由下，分类器调用还存在四个稳定性问题：

1. 会话级的 `X-Cherry-Reasoning-Effort` 会覆盖 Claude Code 发送的 `thinking: { type: 'disabled' }`，导致分类器在推理 token 中耗尽 `max_tokens` 或 60 秒 `X-Stainless-Timeout`，返回空的 `content: []`。
2. Stage 1 请求携带 `stop_sequences: ['</block>']`，命中 `OPENAI_RESPONSES` 上游时会直接抛出 HTTP 400 `UnsupportedFunctionalityError`。
3. 网关请求默认使用 `maxRetries: 0`、20 分钟空闲超时以及空回退列表，上游抖动时无法触发多 Key 故障转移或用户配置的 `chat.retry.fallback_model_ids`。
4. 分类器返回空或格式非法的 HTTP 200 响应时，网关层没有恢复机制，Claude Code Stage 1 会零重试直接拒绝。

## Decision

1. 在 `agentSessionWarmup.ts` 与 `launchBinding.ts` 的 Cherry Studio 本地网关路由中默认注入 `CLAUDE_CODE_AUTO_MODE_SERVER=0`，同时尊重用户显式配置的环境变量并保持 `external-cli` 行为不变。这可在 Anthropic 上游日落时间（`2027-02-16T18:00:00Z`）之前恢复第三方模型上的客户端 XML 分类器。
2. 将所有分类器加固逻辑隔离在独立的 `/v1/messages` 路由拦截器（`claudeAutoModeClassifier.ts`）及纯函数辅助模块（`autoModeClassifier.ts`）中，保持 `proxyStream.ts` 零改动，仅在 `MessageConfig` / `prepareGatewayMessage.ts` 上暴露通用可选控制项（`reasoningEffortOverride`、`idleTimeoutMs`、`maxRetries`、`allowCallerFallbacks`）。
3. 当拦截器识别到本地 Claude Auto 模式分类器请求（非流式 Stage 1/2 XML 分类器载荷）时：
   - 强制设置 `reasoningEffortOverride: 'none'`，防止会话级思考强度在分类器请求上重新开启思考。
   - 当目标端点（含回退模型）为 `openai-responses` 时剥离 `stop_sequences` 并在本地模拟停止序列截断。
   - 将单次尝试空闲超时收紧至 20 秒（总预算 45 秒），设置 `maxRetries: 1` 并启用 `allowCallerFallbacks: true`，允许可信分类器请求使用多 Key 故障转移与 `chat.retry.fallback_model_ids`。
   - 校验返回的 XML 裁决（`<block>yes|no</block>`），遇到空或格式非法的 HTTP 200 输出时重试一次（优先切换到已配置的备用模型）；若仍失败则保持 fail-closed 语义。
   - 记录包含阶段、模型、上游 HTTP 状态码、是否回退和耗时的结构化诊断日志。

## Alternatives considered

- **透传服务端 `safeguards`：** 未采纳，第三方 OpenAI/Anthropic 兼容上游不返回 Anthropic 的 `safeguard_results` 结构。
- **分类器故障时伪造 `<block>no</block>`：** 未采纳，将 fail-closed 错误改写为放行会破坏 Auto 模式的安全边界。
- **仅启用 `askWhenAutoModeCannotCheck`：** 未作为独立方案采纳，因为缺少 `CLAUDE_CODE_AUTO_MODE_SERVER=0` 时会把 Auto 模式中所有非安全工具调用都退化为人工审批弹窗，且在本地分类器执行路径内请求出错时 Claude Code 仍会 fail-closed。
- **在 Cherry Studio 宿主侧自建分类器：** 延后作为 `2027-02-16` `CLAUDE_CODE_AUTO_MODE_SERVER=0` 上游日落前的长期演进方案。

## Consequences

- Auto 模式在 Cherry Studio 本地网关路由下恢复本地 XML 分类器能力，避免思考导致的超时与 `OPENAI_RESPONSES` 400 报错，并通过有界重试与备用模型抵御瞬时上游故障和空回复。
- 严格保留 fail-closed 安全边界：当所有重试和备用模型均失败或返回非法裁决时，网关绝不伪造放行结果，Claude Code 仍会拦截工具调用而不会弹出人工审批弹窗。
- `CLAUDE_CODE_AUTO_MODE_SERVER=0` 受限于 Anthropic 上游日落时间（`2027-02-16T18:00:00Z`），升级跨过该时间点前需接入宿主侧分类器或新的 SDK 能力。

## Verification

- Regression — `pnpm test:main src/main/features/apiGateway/__tests__/autoModeClassifier.test.ts`: 覆盖 Stage 1/2 识别、强制关闭思考、`openai-responses` 停止序列剥离与本地截断、空/非法 200 响应回退重试、fail-closed 保持及 `allowCallerFallbacks` 透传。
- Regression — `pnpm test:main src/main/ai/runtime/claudeCode/__tests__/agentSessionWarmup.test.ts src/main/ai/runtime/cli/__tests__/launchBinding.test.ts`: 验证网关路由默认注入 `CLAUDE_CODE_AUTO_MODE_SERVER=0`、尊重用户显式覆盖并保持 `external-cli` 不变。
- Regression — `pnpm test:main src/main/ai/runtime/aiSdk/retry/__tests__/retryPolicy.test.ts src/main/ai/runtime/aiSdk/retry/__tests__/buildFallbackModels.test.ts`: 验证仅在显式开启 `allowCallerFallbacks` 时启用 Key 故障转移和备用模型，默认调用方网关请求保持隔离。
