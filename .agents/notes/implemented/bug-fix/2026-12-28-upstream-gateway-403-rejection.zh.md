# Agent Note：将网关自身的 403 页面报告为网关拒绝

状态：已实施

[English](2026-12-28-upstream-gateway-403-rejection.md) | 中文

## 问题

提供商前面的网关或防火墙可能返回自己的 HTML `403 Forbidden` 页面，例如重放的图片使请求体过大时。API Gateway 曾将该页面以 `authentication_error` 转发给 Claude Code。Claude Code 随后在文本前加上 `Failed to authenticate.`，错误卡片让用户检查 API 密钥权限，诊断扫描则称 API 密钥缺失或无效，而提供商从未校验过该密钥。

## 决策

- 将 403 HTML 页面，或内容类型不是 JSON 的空 403 响应体，替换为一条指明网关的固定消息。渲染进程识别该消息，因为智能体运行时只转发文本，不转发结构化字段。对于重试错误，渲染进程读取最后一次尝试，因为重试包装保留的是提供商原始文本。
- 仅当序列化后的请求体达到 1 MiB（nginx 的默认请求体上限）时，才将请求大小列为可能原因。
- 保留 HTTP 403，并向 Anthropic 客户端发送 `permission_error`。只有 `authentication_error` 会让 Claude Code 归咎于凭据。
- JSON 403 保留提供商的文本和错误类型。纯文本 403 保留其文本，并以 `permission_error` 发送。
- 为扫描增加独立的 `provider-gateway-rejected` 规则，并从 `provider-auth-rejected` 中排除相同的日志行。
- 在提供商错误文本被脱敏的日志中写入该固定消息。否则这些日志行只剩 403 状态码，扫描会归咎于密钥。

## 考虑过的替代方案

- 像[代理 413 修复](https://github.com/CherryHQ/cherry-studio/pull/26894)那样映射为 HTTP 400：对文案没有必要，还会让 Claude Code 将过大的请求发送三次，而不是一次。
- 将所有 403 改为 `permission_error`：会改变真正的提供商 JSON 403 的呈现方式。
- 新增错误类别：需要每个使用方为一条消息增加处理。现有的 `permission` 和 `payload` 类别已经适用。
- 始终归咎于请求大小：会误导因网络、地区或客户端被拦截的用户。

## 影响

网关的 HTML 不再展示给用户。大小提示是启发式判断：上限低于 1 MiB 的网关会得到通用文案。固定消息按文本匹配，因此修改它时还需要更新扫描规则及其 fixture。

## 验证

- Regression — `src/main/features/apiGateway/__tests__/errors.http.test.ts`：HTML 403 变为带固定消息的 `permission_error`，JSON 403 保留其类型和文本。
- Regression — `src/main/ai/runtime/claudeCode/__tests__/nativeContract.test.ts`：内置的 Claude Code 仅对 `authentication_error` 添加认证前缀，且 403 请求只发送一次。
- Regression — `src/shared/ai/__tests__/providerError.test.ts`：仅在请求体较大时出现大小提示。
- Regression — `src/renderer/utils/__tests__/errorClassifier.test.ts`：该消息的每种转发形式都得到网关诊断，且不链接到提供商设置。
- Regression — `src/main/ai/utils/__tests__/chatErrorContext.test.ts`：日志会指明网关页面但不包含其内容，JSON 403 保持脱敏。
- Regression — `src/main/services/diagnostics/scan/__tests__/rules.fixtures.test.ts`：网关页面只匹配网关规则，JSON 403 只匹配凭据规则。
