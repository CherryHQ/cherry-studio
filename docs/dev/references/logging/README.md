---
description: Logging and error-reporting domain contract — ownership, FailureFacts/LogLevel model, compiled invariants, anti-patterns, and navigation
sources:
  - src/main/core/logger/LoggerService.ts
  - src/main/core/logger/logFailure.ts
  - src/main/core/preboot/legacyUpgradeGate.ts
  - src/main/data/failureFacts.ts
  - src/main/services/file/failureFacts.ts
  - src/main/services/file/FileEditService.ts
  - src/main/services/file/system.ts
  - src/main/services/file/internal/content
  - src/main/services/file/internal/entry/rename.ts
  - src/main/ipc/handlers/file.ts
  - src/main/services/remoteStorage/failureFacts.ts
  - src/renderer/services/LoggerService.ts
  - src/main/services/errorReporting/sentry.ts
  - src/main/services/errorReporting/ErrorReportingService.ts
  - src/renderer/services/sentry.ts
  - src/shared/utils/sentry.ts
  - src/main/ai/errorReporting.ts
  - src/main/ai/runtime/aiSdk/failureFacts.ts
  - src/main/ai/utils/customFetch.ts
  - src/main/ai/mcp/failureFacts.ts
---

# Logging & Error Reporting Reference

English | [中文](README.zh.md)

Cherry Studio routes all structured logging through the preboot `LoggerService` singleton (`@logger`) in main and renderer, and governs production Sentry error and native-minidump reporting through `ErrorReportingService`.

## Ownership & ACL

- **Unified logger (`@ref src/main/core/logger/LoggerService.ts#LoggerService`, `src/renderer/services/LoggerService.ts`)**: Owns `withContext(moduleName, context?)`, credential redaction, Error payload bounding, file rotation, dev/diagnostics env filters (`CSLOGGER_*`, `CS_DIAGNOSTICS`), and renderer→main log forwarding (`warn`/`error` by default).
- **Sensitive boundary helper (`@ref src/main/core/logger/logFailure.ts#logFailure`)**: Keeps full errors in local diagnostics while projecting only verified stack frames and stable `FailureFacts` for reporting; has zero dependency on Sentry or the lifecycle container.
- **Error reporting & Sentry policy (`@ref src/main/services/errorReporting/ErrorReportingService.ts#ErrorReportingService`, `@ref src/main/services/errorReporting/sentry.ts#initSentry`)**: `initSentry()` installs preboot hooks; `ErrorReportingService` starts in `BeforeReady` after `PreferenceService`, owns the logger error observer, consent gate, native minidump scanning, signature deduplication, and hourly budgets. Business services must never depend on reporting.
- **Domain classifiers**: Each domain (AI SDK, Claude/Pi, MCP, DataApi, File/Edit/Clipboard, Backup/Remote Storage, Agent memory) classifies its own failures at its boundary; shared policy decides reportability from `FailureFacts` without importing domain runtimes.

## Domain model

Logging levels and structured failure classifications are closed contracts (`@ref src/shared/types/logger.ts#LogLevel`, `@ref src/shared/types/errorReporting.ts#FailureFacts`):

```ts type-equiv from="src/shared/types/logger.ts#LogLevel"
type UnifiedLogLevel = 'error' | 'warn' | 'info' | 'debug' | 'verbose' | 'silly' | 'none'
```

```ts type-equiv from="src/shared/types/errorReporting.ts#FailureFacts"
interface ClassifiedFailureFacts {
  source: 'application' | 'sdk' | 'provider' | 'tool' | 'environment'
  kind: 'defect' | 'reliability' | 'expected' | 'unknown'
  reason: string
  outcome: 'retrying' | 'recovered' | 'failed' | 'cancelled'
  runtime?: 'claude-code' | 'pi' | 'ai-sdk'
}
```

- **Window source resolution**: Renderer windows declare `<meta name="logger-window-source" content="..." />` in `index.html`; documentless workers call `loggerService.initWindowSource(...)` once. Missing sources fall back to `UNKNOWN` with a `console.error`.
- **Two-bucket reporting budgets**: Main enforces two independent hourly limits of 10 events each (critical stability vs. other unexpected failures) plus a 10-minute signature deduplication window (256-entry LRU); accepted reports log `reportId` (`event_id`) locally for diagnostic-bundle matching.
- **Allowed report fields**: Only module/window/process, fixed `operation` identifier (max 80 chars, `[A-Za-z][A-Za-z0-9._-]*`), string error code, `FailureFacts`, and React component stack are forwarded; arbitrary business context, SQL, prompts, and credentials are excluded.

## Invariants

- `INV-LOGGING-01` — File and error logs mask credential-shaped strings (including Basic/Bearer auth headers and URLs) and bound oversized Error messages and nested SDK payloads before writing. (Enforced by: `src/main/core/logger/__tests__/LoggerService.test.ts`)
- `INV-LOGGING-02` — Production Sentry uploads (events and native minidumps) remain blocked before `PreferenceService` is ready, after `ErrorReportingService` stops, or when data collection and privacy-policy consent are not both valid; no offline retry queue is maintained. (Enforced by: `src/main/services/errorReporting/__tests__/sentry.test.ts`, `src/main/services/errorReporting/__tests__/sentryLog.test.ts`)
- `INV-LOGGING-03` — Handled error logs require explicit domain `FailureFacts` classification to become eligible for reporting; unclassified errors, expected failures, cancellations, and already-owned remote errors stay local. (Enforced by: `src/main/services/errorReporting/__tests__/sentryLog.test.ts`, `src/renderer/services/__tests__/sentry.test.ts`)
- `INV-LOGGING-04` — Main enforces a 10-minute per-signature deduplication window (256-entry LRU keyed on budget class, module, operation, classification, and frames — never session IDs or messages) plus independent 10-critical and 10-other hourly budgets; native minidumps bypass signature deduplication while consuming the critical budget. (Enforced by: `src/main/services/errorReporting/__tests__/sentry.test.ts`, `src/main/services/errorReporting/__tests__/sentryLog.test.ts`)
- `INV-LOGGING-05` — Renderer windows resolve their source at construction from `<meta name="logger-window-source">` (overridable once via `initWindowSource` for workers), and renderer errors are captured in their originating process without main recapturing forwarded renderer logs. (Enforced by: `src/renderer/services/__tests__/LoggerService.test.ts`, `src/renderer/services/__tests__/sentry.test.ts`, `src/main/services/errorReporting/__tests__/sentryLog.test.ts`)
- `INV-LOGGING-06` — `ErrorReportingService` initializes in `BeforeReady` after `PreferenceService` with zero business-service dependents and releases its logger observer, signatures, and counters cleanly on stop and restart. (Enforced by: `src/main/services/errorReporting/__tests__/sentryLog.test.ts`)

## Deprecated & Anti-patterns

- **No `console.*` logging**: Always log through `loggerService.withContext('moduleName')` from `@logger`.
- **No secrets or user content in logs**: Never log credentials, authorization headers, SQL parameters, full prompts, or user file contents at any level; never derive `operation` or `failure.reason` from user input.
- **No Sentry `Dedupe` integration**: Both SDKs deliberately omit `Dedupe`; only main's 10-minute signature window deduplicates events so distinct or recurring classified faults are not dropped silently.
- **No business dependency on telemetry**: Never inject `ErrorReportingService` into business services, and never scan minidumps before `PreferenceService` is ready.

## Documentation map

| Document | Scope |
| --- | --- |
| [LoggerService Usage and Error Reporting Policy](./usage-and-error-reporting.md) | Domain-by-domain classification rules (AI/MCP/DataApi/File/Backup), main/renderer/worker usage, `CSLOGGER_*` env filters, and log-level guidelines |
| [Performance Diagnostics](../diagnostics/README.md) | `CS_DIAGNOSTICS` packaged-build logging behavior and diagnostic bundles |
| [Service Lifecycle](../lifecycle/README.md) | Preboot singletons (`@logger`) vs. `BeforeReady` lifecycle services (`ErrorReportingService`) |
| [Data Layer](../data/README.md) | `PreferenceService` consent gate and `DataApiError` classification ownership |
