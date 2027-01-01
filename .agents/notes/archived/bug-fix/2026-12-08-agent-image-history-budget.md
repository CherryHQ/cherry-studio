# Agent Note: Byte budget for tool images replayed in Agent requests

Status: implemented

English | [中文](2026-12-08-agent-image-history-budget.zh.md)

## Problem

Image tool results in Agent sessions (pi-durable `read`, Codex `view_image`, MCP screenshots) stay in the transcript, and every later model request sends them again as inline base64. Internal Agent requests reach the upstream through `prepareGatewayMessage` with `contextOwner: 'caller'`, so Cherry applied no image or byte bound. pi already caps a single `read` image at a 4.5 MiB base64 length, so the failure comes from the accumulated images, not from any one of them: about seven reads exceed the 32 MiB Cherry Cloud body limit. From then on every request in the session fails with 400, on any model, until the user opens a new session (#27011; related #21667, #22909). Smaller upstream limits fail much sooner. Radeon Cloud rejects bodies over 5 MiB with 413, and a user report showed a Codex session stuck at 7.7 MB after one `view_image` of a generated PNG added about 4.8 MB. A single image like that is near the limit by itself, and current-turn images are never omitted.

## Decision

- The budget follows the upstream's request body limit (`upstreamBodyLimit`): 5 MiB for Radeon Cloud and providers derived from its preset, 32 MiB otherwise. Its thresholds are 5/8 (omit above), 3/8 (keep at most), and 1/8 (step) of that limit, which is 20, 12, and 4 MiB for 32 MiB.
- Before the budget runs, `compactInlineImages` re-encodes every inline image larger than 1/8 of the limit as JPEG at the same pixel dimensions, current turn included. Keeping the dimensions leaves computer-use click coordinates valid. The JPEG replaces the image only when it is smaller, undecodable images pass through, and a small cache keyed by the data URL hash avoids re-encoding the same replayed image on every turn. The output is deterministic, so the cached prompt prefix holds.
- `src/main/features/apiGateway/utils/imageHistoryBudget.ts` measures inline `data:` image parts by their wire length. When they exceed the high threshold, it replaces the oldest ones with a text placeholder until at most the target remains. The anchor text in front of each tool-result image stays, so the model can still tell which call the omitted image came from. Images of the current turn are never omitted. The current turn is every message after the last assistant message: the newest tool results plus any Claude Code runtime reminders that follow them, which Chat Completions receives as trailing user messages. When an assistant message ends the history, it is the last user message instead. The budget runs before the gateway appends its synthetic continuation message, so that message cannot take this protection.
- The bytes to omit are rounded up to the step. As history grows, the cut point moves only when the total crosses a step, so the cached prompt prefix survives most turns.
- `prepareGatewayMessage` applies the budget only to internal requests (`isInternalRequest`). It changes only the request copy; the stored transcript and the UI keep every image. Requests from external API clients pass through unchanged.
- pi registers its gateway models with `inputLimits.images.resize` = 1.5 MiB of base64 per image (`PI_TOOL_IMAGE_RESIZE`). Only `read` applies it, so file images take about a third of the old 4.5 MiB cap. The native `fit-images` extension is not installed: computer-use clicks are in the captured screenshot's pixels, and fitting a capture to the byte cap shrinks it (a 1600×1600 PNG came back 1200×1200) while the observation and click forwarding still use the original frame. MCP and computer-use screenshots therefore keep their geometry, and only the gateway budget bounds them.

## Alternatives considered

- **Downscale oversized images instead of re-encoding them.** A smaller image would fit more easily, but it changes the pixel frame that computer-use clicks refer to. JPEG at the same size reduces a photo-like PNG several times over without moving any coordinate.
- **Learn the limit from the upstream's 413.** This needs no table, but the first failing request is still lost and the learned value would have to be persisted per provider. A known limit is applied before the first overflow.
- **Fit every tool image with `fit-images`.** This would also bound MCP and codemode images at entry, but it changes the pixel frame of computer-use screenshots that clicks refer to. Mapping actions back per observation would be needed first.

- **Keep images from the last N turns.** Turn count does not track bytes. A turn can carry one image or ten, so a fixed N either omits too much or still overflows.
- **Recompute the cut every request without rounding.** This moves the omitted prefix on almost every image-bearing turn and invalidates the provider's prompt cache each time.
- **Bound images only inside pi (`preparePiReplay` or a `beforeRequest` hook).** This would miss Codex and other runtimes that share the gateway. The gateway is the one place that sees every internal Agent request after protocol conversion.
- **Rewrite stored history.** That would lose images the user can still see and reopen, and makes the change irreversible.

## Consequences

Once the budget is exceeded, the model sees a placeholder instead of the oldest images and has to re-read the source or ask the user to share it again if it still needs one. Claude Code stops requests over 32 MB inside its own CLI before they reach the gateway (#22524), so this budget does not cover that case. Only Radeon Cloud has a known smaller limit. Any other upstream is assumed to accept 32 MiB, so a different small limit still needs an entry in `upstreamBodyLimit`. Re-encoded images lose PNG transparency, which is flattened onto white, and exact pixel values. PDFs and other non-image files are not counted.

## Verification

- Regression — `pnpm test:main src/main/features/apiGateway/utils/__tests__/imageHistoryBudget.test.ts`: 9 tests pass. Fault injection: making the function a no-op (the pre-fix behavior) fails the overflow and step tests; removing current-turn protection fails the current-turn test; removing step rounding fails the cache-prefix test. Mapping Radeon Cloud to 32 MiB fails the limit test and the Radeon Cloud session test, which replays two 1.6 MiB images and a photo-like ~5 MiB PNG. Making `compactInlineImages` a no-op fails the same-size JPEG test and the Radeon Cloud session test.
- Regression — `pnpm test:main src/main/utils/__tests__/image.test.ts`: `reencodeAsJpeg` keeps the dimensions, flattens transparency onto white, and applies EXIF orientation to the pixels because the JPEG carries no metadata. Dropping the flatten or the auto-orient fails it.
- Regression — `pnpm test:main src/main/ai/runtime/piDurable/gatewayModelBinding.test.ts`: the registered model resolves to `PI_TOOL_IMAGE_RESIZE` through pi's `imageLimits`. This fails when `inputLimits` is removed.
- Regression — `durableDesktop.test.ts` passes a 1600×1600 PNG above the 1.5 MiB cap from an automation tool through the installed `afterTool` hooks. It comes out unchanged. Installing `fit-images` makes the test fail because the image is rewritten.
- Regression — `anthropicAgent.integration.test.ts` sends six current ~3.7 MiB attachments followed by a text-only assistant tail. All six reach the upstream along with the synthetic continuation. Protecting only messages after the last assistant message fails it.
- Regression — `anthropicAgent.integration.test.ts` sends six decodable ~3.7 MiB tool images, below the re-encode cap, through `processMessage` to a captured Anthropic upstream. An internal request keeps 2 images and 4 placeholders; an external request keeps all 6. A single ~4.8 MiB tool PNG arrives as JPEG for an internal request and as PNG for an external one; disabling compaction fails the internal case.
- Regression — the same file sends six current ~3.7 MiB tool images followed by a Claude Code runtime reminder to a Chat Completions upstream. All six arrive. Protecting only the last user message (the reminder) fails it.
- Consumers — `gatewayModelBinding`, `durableDesktop`, `durableMcp`, the internal Anthropic Agent gateway integration, `objectStream.startup`, and `agentContinuation.serialization` tests pass.
