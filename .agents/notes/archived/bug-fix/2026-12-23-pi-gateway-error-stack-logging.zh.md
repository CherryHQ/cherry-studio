# Agent Note: Pi 网关流失败在日志中保留原始错误栈

Status: implemented

[English](2026-12-23-pi-gateway-error-stack-logging.md) | 中文

## Problem

Issue #27853 报告 Work 回合以 `Cannot read properties of undefined (reading 'replace')` 失败，栈帧位于已被移除的旧 `PiRuntimeConnection.finishPromptRun`。QA 证明报告中的栈帧只是 Cherry 重新包装 pi SDK 的 `errorMessage` 之处，并非抛出点，且无法复现原始抛出。后继路径存在同样的信息丢失：[gatewayModelBinding.ts](../../../../src/main/ai/runtime/piDurable/gatewayModelBinding.ts) 中的流尝试将任何逸出的异常（地址解析、重放准备、传输创建、流迭代）转换为仅含 `cause.message` 的 assistant 错误消息，栈被丢弃。未来上游或服务商侧的 TypeError 同样无法从 `app.log` 中诊断。

## Decision

网关模型请求尝试意外抛出时，先以错误级别记录一次原始异常（`Pi gateway model request failed`，附带 `modelId`），再将其转换为 assistant 错误消息。`LoggerService` 会清理 `Error` 值，记录的栈经过密钥脱敏并有长度上限。已中止的尝试不记录。故意的 `ToolContinuationRouteError` 失败同样排除：它已有专门面向用户的消息，且每当重放路由不可用时都会以相同的栈重复出现。

回合行为不变：assistant 消息、用量归属与下一回合恢复与此前完全一致。在当前 `main` 上，服务商抛出的 `TypeError` 已会使回合以 `model_error` 结束，并接受下一条输入。

## Alternatives considered

修补旧的 `finishPromptRun` 不可能，因为 PR #26394 已移除该运行时，其后继为 Pi Durable。在 durable 包的 `meteredModels` 包装器内记录被拒绝，因为那里的配额与会话失败是预期的领域错误，且在生产链路中网关尝试是意外异常逸出的内层边界。按 `'replace'` 消息文本匹配被拒绝，因为它过于脆弱；这里记录的是异常对象本身。

## Consequences

意外的网关尝试失败现在每次都会留下一条带完整（已脱敏）栈的错误日志，使下一次 #27853 形态的报告仅凭 `app.log` 即可诊断。由 pi 转换为错误事件的预期服务商 HTTP 错误不会进入此捕获点，也不会新增日志。若原始 #27853 异常在最新版本复现，日志将指出其真实抛出点，而非包装帧。

## Verification

- Regression — `pnpm test:main src/main/ai/runtime/piDurable/gatewayModelBinding.test.ts`：`logs the cause stack when a gateway model request cannot start (#27853)` 在基线上失败（无错误日志），修复后通过（错误日志携带 `resolveGatewayModelAddress` 栈）。
- Regression — `pnpm test:main src/main/ai/runtime/piDurable/gatewayModelBinding.test.ts`：`does not stack-log a deliberate tool continuation route error (#27853)` 验证路由不可用失败不会以错误级别记录栈。
- Regression — `pnpm test:main src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.native.test.ts -t "thrown provider TypeError"`：服务商抛出报告中 TypeError 的回合以 `model_error` 结束，下一条输入可以完成。
