# Agent Note: Byte budget for tool images replayed in Agent requests

Status: implemented

English | [中文](2026-12-08-agent-image-history-budget.zh.md)

## Problem

Image tool results in Agent sessions (pi-durable `read`, Codex `view_image`, MCP screenshots) stay in the transcript, and every later model request sends them again as inline base64. Internal Agent requests reach the upstream through `prepareGatewayMessage` with `contextOwner: 'caller'`, so Cherry applied no image or byte bound. pi already caps a single `read` image at a 4.5 MiB base64 length, so the failure comes from the accumulated images, not from any one of them: about seven reads exceed the 32 MiB Cherry Cloud body limit. From then on every request in the session fails with 400, on any model, until the user opens a new session (#27011; related #21667, #22909).

## Decision

- `src/main/features/apiGateway/utils/imageHistoryBudget.ts` measures inline `data:` image parts by their wire length. When they exceed 20 MiB, it replaces the oldest ones with a text placeholder until at most 12 MiB remain. The anchor text in front of each tool-result image stays, so the model can still tell which call the omitted image came from. Images of the current turn are never omitted. The current turn is every message after the last assistant message: the newest tool results plus any Claude Code runtime reminders that follow them, which Chat Completions receives as trailing user messages. When an assistant message ends the history, it is the last user message instead. The budget runs before the gateway appends its synthetic continuation message, so that message cannot take this protection.
- The bytes to omit are rounded up to 4 MiB steps. As history grows, the cut point moves only when the total crosses a step, so the cached prompt prefix survives most turns.
- `prepareGatewayMessage` applies the budget only to internal requests (`isInternalRequest`). It changes only the request copy; the stored transcript and the UI keep every image. Requests from external API clients pass through unchanged.
- pi registers its gateway models with `inputLimits.images.resize` = 1.5 MiB of base64 per image (`PI_TOOL_IMAGE_RESIZE`). Only `read` applies it, so file images take about a third of the old 4.5 MiB cap. The native `fit-images` extension is not installed: computer-use clicks are in the captured screenshot's pixels, and fitting a capture to the byte cap shrinks it (a 1600×1600 PNG came back 1200×1200) while the observation and click forwarding still use the original frame. MCP and computer-use screenshots therefore keep their geometry, and only the gateway budget bounds them.

## Alternatives considered

- **Fit every tool image with `fit-images`.** This would also bound MCP and codemode images at entry, but it changes the pixel frame of computer-use screenshots that clicks refer to. Mapping actions back per observation would be needed first.

- **Keep images from the last N turns.** Turn count does not track bytes. A turn can carry one image or ten, so a fixed N either omits too much or still overflows.
- **Recompute the cut every request without rounding.** This moves the omitted prefix on almost every image-bearing turn and invalidates the provider's prompt cache each time.
- **Bound images only inside pi (`preparePiReplay` or a `beforeRequest` hook).** This would miss Codex and other runtimes that share the gateway. The gateway is the one place that sees every internal Agent request after protocol conversion.
- **Rewrite stored history.** That would lose images the user can still see and reopen, and makes the change irreversible.

## Consequences

Once the budget is exceeded, the model sees a placeholder instead of the oldest images and has to re-read the source or ask the user to share it again if it still needs one. Claude Code stops requests over 32 MB inside its own CLI before they reach the gateway (#22524), so this budget does not cover that case. Upstream limits other than Cherry Cloud's 32 MiB body are not modeled per provider. The fixed budget is sized to leave headroom under that limit.

## Verification

- Regression — `pnpm test:main src/main/features/apiGateway/utils/__tests__/imageHistoryBudget.test.ts`: 5 tests pass. Fault injection: making the function a no-op (the pre-fix behavior) fails the overflow and step tests; removing current-turn protection fails the current-turn test; removing step rounding fails the cache-prefix test.
- Regression — `pnpm test:main src/main/ai/runtime/piDurable/gatewayModelBinding.test.ts`: the registered model resolves to `PI_TOOL_IMAGE_RESIZE` through pi's `imageLimits`. This fails when `inputLimits` is removed.
- Regression — `durableDesktop.test.ts` passes a 1600×1600 PNG above the 1.5 MiB cap from an automation tool through the installed `afterTool` hooks. It comes out unchanged. Installing `fit-images` makes the test fail because the image is rewritten.
- Regression — `anthropicAgent.integration.test.ts` sends five current ~5 MiB attachments followed by a text-only assistant tail. All five reach the upstream along with the synthetic continuation. Pruning after the continuation (the earlier order) keeps only 2.
- Regression — `anthropicAgent.integration.test.ts` sends five decodable ~4.6 MiB tool images through `processMessage` to a captured Anthropic upstream. An internal request keeps 2 images and 3 placeholders; an external request keeps all 5.
- Regression — the same file sends five current ~5 MiB tool images followed by a Claude Code runtime reminder to a Chat Completions upstream. All five arrive. Protecting only the last user message (the reminder) kept 2.
- Consumers — `gatewayModelBinding`, `durableDesktop`, `durableMcp`, the internal Anthropic Agent gateway integration, `objectStream.startup`, and `agentContinuation.serialization` tests pass.
