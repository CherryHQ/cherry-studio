# Agent Note：含 MCP 工具 ID 的错误不是 MCP 连接失败

Status: implemented

[English](2026-12-10-mcp-tool-id-error-classification.md) | 中文

## 问题

`src/shared/utils/errorCategory.ts` 中的 `isMcpErrorMessage` 会在拼接后的错误文本中匹配裸子串 `mcp_`。MCP 函数调用工具按 `mcp__server__tool` 命名，因此任何提到这类工具名的错误都会被归为 `mcp`。

CherryIN Chat Completions 的工具 Schema 规范化（`src/main/ai/runtime/aiSdk/params/features/toolSchemaCompatibility.ts`）会在发起请求前拒绝无法安全移除的 `maxLength`，错误形如 `Tool "<name>" has a maxLength ... cannot be removed safely.`。当工具来自 MCP 服务器时，渲染层把这次本地校验失败映射为 `error.diagnosis.mcp`（“MCP 服务连接失败，请检查服务是否已启动”）并给出 MCP 设置恢复入口，而不是展示 Schema 信息（[#26754](https://github.com/CherryHQ/cherry-studio/issues/26754)）。

## 决策

收紧 `isMcpErrorMessage`，让单独的工具 ID 不再意味着 MCP 失败：

- 工具 Schema 规范化措辞（`cannot be removed safely`、`has an invalid maxlength`）直接返回 `false`，即使文本中含有 MCP ID。
- 保留已有的无条件 MCP 信号（`mcp server`、`mcp connection`、`mcp error`、`mcp timeout`、`mcp transport`、`mcp client`、`mcp:` / `[mcp]` 前缀）。
- 裸 `mcp_` ID 仅在同时伴随失败语义（`fail`、`timeout`/`timed out`、`connection`、`transport`、`unavailable`、`disconnected`、`refused`、`reset`、`closed`、`not connected`、`error`）时才归为 MCP。

修复放在共享分类器中，主进程诊断、渲染层提示与 AI 诊断上下文保持一致。CherryIN 长度上限行为仍归属 [2026-11-30-cherryin-tool-max-length](2026-11-30-cherryin-tool-max-length.md)，本记录只拥有错误分类映射。

## 备选方案

- 仅在 `classifyErrorCategory` 中为 Schema 信息增加 `bad_request` 优先分支而不收紧匹配器：否决，因为 `src/renderer/utils/errorDiagnosis.ts` 的 `buildContextHint` 共用 `isMcpErrorMessage`，且无状态码的本地拒绝应与非 MCP 工具保持一致（无状态码为 `unknown`、HTTP 400 为 `bad_request`），而不应另起分支。
- 直接删除 `mcp_` 分支：否决，因为仅携带工具 ID 的真实传输失败（例如 `mcp__s__t failed to connect: ECONNREFUSED`）会失去 MCP 诊断。
- 同时无条件匹配 `mcp tool` / `mcp operation`：否决，以保持改动最小；现有分支已覆盖 server/connection/timeout/transport/client 失败，新增无条件短语可能对校验文本产生新的误报。

## 后果

MCP 工具 Schema 拒绝现在与非 MCP 工具拒绝一致：无 HTTP 状态码时为 `unknown` 并以 Schema 文本为标题，经网关归一化为 HTTP 400 时为 `bad_request` 并走服务商设置路径。命名服务器、连接、超时、传输、客户端、错误，或工具 ID 附加失败语义的真实 MCP 失败仍归为 `mcp`。

## 验证

- 回归 — `pnpm exec vitest run --project shared src/shared/utils/__tests__/errorCategory.test.ts src/shared/ai/__tests__/executionFailure.test.ts --silent`：303 通过，新增 #26754 用例覆盖含 `mcp__*` 名称的 unsafe `oneOf`/引用/非法 `maxLength`、与非 MCP 的一致性、携带工具 ID 的真实 MCP 失败，以及无失败语义的裸工具提及。
- 回归 — `pnpm exec vitest run --project renderer src/renderer/utils/__tests__/errorClassifier.test.ts src/renderer/services/__tests__/toast.test.ts --silent`：190 通过。
- 回归 — `pnpm exec vitest run --project main src/main/ai/runtime/aiSdk/params/features/__tests__/toolSchemaCompatibility.test.ts --silent`：103 通过，Schema 文案未变。
- 变更文件通过 `pnpm exec oxfmt --check` 与 `pnpm exec oxlint --deny-warnings`。
