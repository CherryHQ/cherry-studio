# Agent Note: Per-model reasoning capability overrides

Status: implemented

English | [中文](2026-10-27-per-model-reasoning-capability.zh.md)

## Problem

[Issue #22726](https://github.com/CherryHQ/cherry-studio/issues/22726) groups several distinct reasoning failures across models and routes: rejection of `max`, rejection of `minimal` or `high`, sparse accepted tier sets, and a recorded `low` selection followed by rejection of `none`. Neither model names, preset bindings, nor official API URLs reliably establish what a given deployment actually accepts, and [GPT-6.1 Sol documentation](https://developers.openai.com/api/docs/models/gpt-6.1-sol) explicitly supports `max` while separately requiring Responses for tool calling.

Previously, `user_model.reasoning` mixed inferred registry metadata with user model state, model CRUD exposed no reasoning capability overrides, model reads and request construction resolved support independently, and raw custom parameters or Gateway extraction could silently replace generated reasoning fields.

## Decision

### Storage, schemas, and DataApi boundary

- Added nullable JSON column `user_model.reasoning_overrides` (`reasoningOverrides` in Drizzle) via migration `0060_dazzling_quasimodo.sql`, leaving existing rows as `null` and keeping `user_model.reasoning` strictly as inferred metadata.
- Defined strict Zod 4 schemas and inferred TypeScript types in `src/shared/data/types/reasoningOverrides.ts`, using discriminated unions and `.strictObject()` to couple valid `shape` variants to `openai-chat-completions`, `anthropic-messages`, and `google-generate-content` (disallowing `shape` on model scope, `openai-responses`, and `ollama-chat`/`ollama-generate`), separate concrete tiers (`ConcreteReasoningEffortSchema`) from `none`/`auto`, couple `auto` target efforts to `{ mode: 'effort', effort }`, and keep stored types free of patch reset markers (`null`).
- Extended create/update model schemas (`src/shared/data/api/schemas/models.ts`) and `ModelService` (`src/main/data/services/ModelService.ts`) with `patchReasoningOverrides`, applying field-level and scope-level patches (`null` clears; omission inherits) atomically against the latest row inside `withWriteTx` after validating every enabled endpoint.
- Preserved explicit overrides across catalog reconciliation and refreshes (`ModelService`, `src/renderer/utils/model/reconcile.ts`, `AgentService`) and retained dormant overrides even if the row reports `reasoningConfigurationError` after upstream/endpoint changes.

### Resolution, encoding, and runtime routes

- Applied overrides in `src/main/data/services/utils/modelReasoning.ts` inside `ProviderRegistryService.resolveReasoningProfile` (allowlisted for caller-owned reads in `scripts/lint/transaction-boundary.mjs`) and projected runtime `Model.reasoning` via `projectRuntimeReasoning`, keeping executable wire descriptors in provider-registry/main only.
- Unified selection, single-step `effortMap`, nearest-tier fallback, `offEnabled`/`auto`/`sendParameters: false`, and token budget clamping across `src/shared/ai/reasoning.ts` and `src/main/ai/utils/reasoningSerializers.ts`. When `reasoning.effectiveOverrides` is active and requested selection is `default`, `resolveReasoningInvocation` applies `model.userDefaultReasoningEffort` before `resolveReasoningEffortForModel`.
- Enforced strict parameter ownership under active overrides (`src/main/ai/utils/reasoningParameters.ts`, `src/main/ai/runtime/aiSdk/params/buildAgentParams.ts`): conflicting `model.customParameters` or `callOverrides.providerOptions` fragments fail locally with the offending source and field name instead of merging or silently overriding.
- Wired API Gateway and agent runtimes: `src/main/features/apiGateway/prepareGatewayMessage.ts` and `src/main/features/apiGateway/utils/reasoning.ts` preserve numeric `budget` inputs, honor internal `REASONING_SELECTION_HEADER` or `agentContext.reasoningEffort` (covering Pi Durable `objectStream` transports as well as HTTP proxy streams), and skip conflicting `extractProviderOptions` when overrides are active.
- Updated `claudeCode` (`agentSessionWarmup.ts`) and `piDurable` (`piConnectionSignature.test.ts`) warmup/connection signatures to rebuild on override changes and reject direct `external-cli` routes pre-flight when any active model override would otherwise be bypassed.

### Editor UI, local preview, and diagnostics

- Added local non-persisting preview IPC in `src/shared/ipc/schemas/provider.ts`, `src/main/ipc/handlers/provider.ts`, and `src/main/ai/utils/reasoningPreview.ts`.
- Added localized reasoning override controls inside `EditModelDrawer.tsx` and `ModelReasoningFields.tsx` using `@cherrystudio/ui` and `useModelById`, exposing inheritance status/sources, per-field resets, endpoint-specific advanced `shape` selectors, and live local request-fragment previews; translated all keys across all locale files (`pnpm i18n:check` passing).
- Added safe structured logging in `buildAgentParams.ts` (`Resolved model reasoning override`) recording selection, effective result, format/dialect/shape, endpoint, and adapter without credentials or URLs. Updated reference docs including [reasoning-control.md](../../../../packages/provider-registry/docs/reasoning-control.md).

## Alternatives considered

- **Global cap on `max` or preset-only restoration**: rejected because endpoint capabilities vary per deployment regardless of preset binding or hostname, and global caps break compliant `max` endpoints.
- **Reusing `user_model.reasoning` for user edits**: rejected because catalog refreshes and reconciliation cannot distinguish user intent from inferred capabilities.
- **Arbitrary JSON editors or exposing all 12 internal wire variants**: rejected in favor of endpoint-scoped compatibility shapes, structured parameters, and internal mode variants (`adaptive-always`, `adaptive-between-tools`).
- **One optional DTO for storage, patches, and previews**: rejected because weak typing cannot prevent invalid reset markers, orphan `auto` efforts, or cross-protocol field mismatches at compile time.

## Consequences

- Models and endpoints without `reasoningOverrides` preserve exact upstream catalog defaults (including `max`), custom parameter precedence, and Responses summary behavior.
- Direct `claudeCode` `external-cli` routes now fail before launch with an explicit configuration error whenever an active reasoning override is configured, rather than silently ignoring it; Gateway routes honor overrides.
- Post-merge validation covers shared schemas/typecheck fixtures, SQLite migration/CRUD tests, AI SDK HTTP capture, Gateway/Pi/Claude runtime tests, composer/drawer UI tests, and docs/i18n/lint gates; post-merge interactive Electron visual capture remains pending before marking the PR Ready.

## Verification

- AC1 — Post-merge `pnpm test:main` (`ProviderRegistryService.test.ts`, `reasoningOverrides.test.ts`, `buildAgentParams.test.ts`) confirms unconfigured `gpt-6.1-sol` retains `max` and configured `max` emits `max` without reducing catalog defaults.
- AC2 — Post-merge `pnpm test:main` (`reasoningOverrides.test.ts`, `buildAgentParams.test.ts`) and `pnpm test:renderer` (`reconcile.test.ts`) confirm an `xhigh` endpoint cap displays and sends `xhigh` for saved `max`, sparse `low/high/max` sets omit `medium`, and stored intent is not overwritten.
- AC3 — Post-merge `pnpm test:main` (`ModelService.reasoning.test.ts`, `reasoningOverrides.test.ts`) and `pnpm test:shared` (`reasoningOverrides.test.ts`) confirm model/endpoint precedence, disjoint stale-editor patch preservation, atomic `withWriteTx` rollback on invalid patches, and full/scoped `null` resets.
- AC4 — Post-merge `pnpm test:main` (`buildAgentParams.test.ts`, `reasoningOverrides.test.ts`, `proxyStream.stream.test.ts`, `objectStream.startup.test.ts`, `piConnectionSignature.test.ts`, `agentSessionWarmup.test.ts`) captures final HTTP bodies for all 7 endpoint-specific shape combinations and both `chat-template` flags without foreign fields, verifies Gateway/Pi forwarding, and asserts pre-flight error on direct `external-cli` routes.
- AC5 — Post-merge `pnpm db:migrations:check` and `pnpm test:main` (`ModelService.reasoning.test.ts` with `setupTestDatabase()` + `replayMigration('0060_dazzling_quasimodo')`) confirm populated rows keep `reasoning_overrides = null` and survive catalog refresh; restart survival was also checked in a pre-merge Electron run while post-merge Electron restart/UI capture remains pending before Ready.
- AC6 — Post-merge `pnpm test:main` (`reasoningOverrides.test.ts`, `reasoningSerializers.test.ts`), `pnpm test:shared` (`reasoningBudget.test.ts`), and `pnpm test:renderer` (`ModelSpeedControl.ui.test.tsx`) verify Default/Off/Auto separation, `userDefaultReasoningEffort` application under active overrides, toggle-only profiles, `sendParameters: false`, `minimal`/`ultra`, and nearest-tier tie behavior.
- AC7 — Post-merge `pnpm test:main` (`ProviderRegistryService.test.ts`, `ModelService.test.ts`, `buildAgentParams.test.ts`, `proxyStream.stream.test.ts`, `reasoningSerializers.test.ts`) confirms models without overrides preserve registry defaults, `customParameters`, Responses summaries, and existing routes.
- AC8 — Post-merge `pnpm test:renderer` (`EditModelDrawer.test.tsx`, `useModel.reasoning.test.ts`), `pnpm test:main` (`reasoningOverrides.test.ts` `previewModelReasoning`), and `pnpm i18n:check` verify localized editor controls, per-endpoint shape restrictions, validation errors, and non-mutating previews; post-merge Electron UI before/after screenshots remain pending before Ready.
- AC9 — Post-merge `pnpm test:shared` (`reasoningOverrides.test.ts`) and `pnpm test:main` (`reasoningOverrides.test.ts`) verify one-step `effortMap` resolution, rejection of targets outside allowed `levels` or `none`, and distinct `requested` vs `effective` preview/trace fields so `low` never turns into `none`.
- AC10 — Post-merge `pnpm test:main` (`reasoningOverrides.test.ts`, `proxyStream.stream.test.ts`) and `pnpm test:shared` (`reasoningBudget.test.ts`) confirm budget persistence/clamping, numeric Gateway `thinking.budget_tokens` pass-through, and pre-HTTP rejection when `budget` intervals cannot fit `maxTokens`.
- AC11 — Post-merge `pnpm test:main` (`buildAgentParams.test.ts`, `reasoningOverrides.test.ts`, `proxyStream.stream.test.ts`, `objectStream.startup.test.ts`) confirms conflicting `model.customParameters` and `callOverrides.providerOptions` fail locally while equivalent/unrelated params succeed and Gateway extraction bypasses conflicting fields under overrides.
- AC12 — Post-merge `pnpm test:main` (`piConnectionSignature.test.ts`, `agentSessionWarmup.test.ts`, `reasoningOverrides.test.ts`) and `buildAgentParams.ts` confirm warm signature updates on override change without mutating in-flight turns and safe structured trace logging without secrets, URLs, or automatic 400 retries.
- AC13 — Post-merge `pnpm typecheck:node` and `pnpm typecheck:web` (`src/shared/data/types/__tests__/reasoningOverrides.typecheck.ts` `@ts-expect-error` fixtures), `pnpm test:shared` (`reasoningOverrides.test.ts`, `modelsReasoning.test.ts`), and `pnpm test:main` (`ModelService.reasoning.test.ts`) verify compile-time, schema, and merged runtime invariants.
