# Agent Note: 内部网关拒绝 Codex 请求时点名自己

Status: implemented

[English](2026-12-13-api-gateway-403-attribution.md) | 中文

## Problem

一个跑 OpenAI Codex 运行时的 Work 会话，可能先被 Cherry Studio 的内部 API 网关正常服务过 `POST /v1/responses` 的 `200`，随后同一会话里的每个请求都被同一个网关在 0–1 毫秒内以裸 `403 {"error":"Forbidden"}` 拒绝，而请求根本没有离开本机。会话把这次拒绝呈现成 provider 权限问题，把用户引去检查 provider 套餐与 API key，日志里只留下状态码。究竟是网关的哪一项检查拒绝的——内部凭证不认识、方法/路径/模型超出凭证范围——从报告里无法还原。

## Decision

网关的每一项认证与范围判定保持原样：缺凭证仍是 `401`，public 接口的无效 key 仍是 `403 Forbidden`，带范围的内部凭证仍只在请求为 `POST`、路径在范围内、模型等于范围内模型时才放行。

改的是归因与可观测性：

- 内部接口的拒绝携带一个共享标记 `INTERNAL_GATEWAY_FORBIDDEN_ERROR`（定义在 `src/shared/utils/apiGateway.ts` 一处），外加机器可读的原因（`invalid_internal_credential`、`scope_method_mismatch`、`scope_path_mismatch`、`scope_model_mismatch`），模型不匹配时还带期望模型与实际提交模型。
- 只有标记会到达客户端。原因与模型 id 留在网关日志里：每次内部 `403` 一条结构化 warning，含 method、pathname、reason 与模型对，绝不包含 token、认证头、查询串或请求体。`401` 探测保持静默。
- 共享错误分类器把这个精确标记归为 `unknown` 而不是 `permission`，于是错误块原样显示本地错误，也不再提供跳转 provider 设置的入口。普通的上游 `403` 仍然归为 `permission`。

## Alternatives considered

新增错误分类、标题体系或 i18n key 会重复仓库已有的路径——没有可恢复目标的错误归为 `unknown` 并原样展示；用一个标记加一个分类分支更小，也不动上游 provider 错误。

在同一次改动里顺手修连续性失败——会话事件触发凭证刷新、或让 lease 改写范围内的模型——被否掉了：报告者从未复现，诊断包说不出是哪一项检查拒绝，凭猜测重新签发或放宽范围会破坏 Issue 明确要求保留的授权边界。范围内的模型本身就是这条边界的一部分，客户端换模型后改写它还会掩盖模型漂移。

只重复 routes 集成测试已经覆盖判定的测试没有加；渲染层那条测试保留，因为它是唯一断言「面向用户的错误不再指向 provider 设置」的证据。

## Consequences

源自内部网关的拒绝现在会在会话里点名网关本身。下一次复现可以从日志直接看出是哪一项检查拒绝，不必等新构建。已经被拒的会话不会因此恢复：这是归因与可诊断的前置改动，不是连续性修复。日志量正好增加每次内部 `403` 一条 warning。

## Verification

- Regression — `src/main/features/apiGateway/middleware/__tests__/auth.test.ts`：内部拒绝携带标记与原因；public `403` 与缺凭证 `401` 未变；覆盖范围的方法、路径、模型三类不匹配，包括 `body.model` 不是字符串的情形。
- Regression — `src/main/features/apiGateway/routes/__tests__/routes.integration.test.ts`：范围匹配的凭证仍拿到 `200`；模型不匹配、路径不匹配、凭证被撤销都拿到 `403` 且响应体为字面量；模型不匹配只发一条 warning 且含模型对、不含 token 材料；未认证的 `401` 不发 warning。
- Regression — `src/shared/utils/__tests__/errorCategory.test.ts`：标记包在 Codex 形态的 `unexpected status 403 Forbidden: {...}` 消息里归为 `unknown`；普通上游 `403` 仍归为 `permission`。
- Regression — `src/renderer/components/chat/messages/blocks/__tests__/ErrorBlock.test.tsx`：带标记的序列化错误渲染出 `unknown` 诊断而非 `permission`，保留网关原文且不提供 provider 设置按钮。把分类器改动回退后，这条测试会以 `permission` 标题加 `Go to Settings` 按钮失败。
