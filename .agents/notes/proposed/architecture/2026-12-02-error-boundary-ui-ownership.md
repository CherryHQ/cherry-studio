# Agent Note: Error boundary ownership in @cherrystudio/ui

Status: proposed

English | [中文](2026-12-02-error-boundary-ui-ownership.zh.md)

## Problem

Two error boundary implementations exist. `src/renderer/components/ErrorBoundary.tsx` is the one the app uses: it logs render errors with a failure classification and renders a translated fallback with error details, copy, reload, and DevTools actions. `packages/ui/src/components/primitives/error-boundary` is an older copy of that file, marked `Original path: src/renderer/components/ErrorBoundary.tsx`. Nothing imports it except a story. It has none of the later renderer changes, and it cannot forward `onError`, `resetKeys`, or `fallback` to `react-error-boundary`.

The renderer also imports `react-error-boundary` directly in five more files: two use the boundary itself (`CodeBlockView`, `FilePreview`) and three only use the `FallbackProps` type. The error-detail formatter, `src/renderer/utils/errorDetails.ts`, is renderer-only, so the ui copy has its own weaker `formatErrorMessage`.

Component code belongs in `@cherrystudio/ui`. Keeping the working boundary in the renderer and an unused one in ui leaves two places to change and two fallback designs.

## Proposal

`@cherrystudio/ui` owns the error boundary and its presentation. The renderer only adds what depends on the app.

| Owned by `@cherrystudio/ui` | Injected by the renderer |
| --- | --- |
| `ErrorBoundary`: forwards every `react-error-boundary` prop and renders `ErrorFallback` when no `fallback`, `fallbackRender`, or `FallbackComponent` is given | Render-error logging and failure classification through `onError` |
| `ErrorFallback`: the alert, message, error details, and an `actions` slot | Translated text through props |
| `ErrorDetails`: the collapsible, selectable detail block | Reload and DevTools actions (`ipcApi`), and the copy button with its toast |
| `formatErrorDetails` in `@cherrystudio/ui/utils` | |
| The `FallbackProps` type | |

- The renderer's existing fallback moves into ui as `ErrorFallback`, replacing the old copy and its `formatErrorMessage`. The renderer `ErrorBoundary` becomes a wrapper that passes its logger, translated message, and actions to the ui component.
- `formatErrorDetails` moves unchanged from `src/renderer/utils/errorDetails.ts` to `packages/ui/src/utils`, together with its tests. `src/renderer/utils/error.ts` imports it from `@cherrystudio/ui/utils`, a dependency-free subpath, so the first-screen import graph does not grow.
- `ErrorFallbackDetails` stays as the renderer's translated wrapper around `ErrorDetails`. `ErrorFallbackCopyButton` stays in the renderer because it depends on the toast service.
- `CodeBlockView`, `FilePreview`, `WindowFatalFallback`, `BlockErrorFallback`, and `McpServerCard` import the boundary or the `FallbackProps` type from `@cherrystudio/ui`.
- The root `package.json` drops `react-error-boundary`; `packages/ui` declares it.

Not in scope: unifying the layouts of `WindowFatalFallback` and `RouteErrorFallback`, which deliberately place actions outside the alert, and moving `packages/file-preview` off its own `react-error-boundary` dependency.

## Alternatives considered

- **Delete the unused ui copy and keep the renderer as owner.** It is the smallest change and leaves runtime behavior unchanged. It was rejected because shared UI would stay in the app layer, and the next package that needs a boundary would copy it again.
- **Extend the old ui copy with forwarded props.** It was rejected because the copy's red, English-only fallback would become a second design that the app never shows.
- **Re-export `react-error-boundary` from ui with no fallback.** It was rejected because it makes ui a dependency proxy and leaves the fallback presentation in the renderer.
- **Move the copy button into ui.** It was rejected because copy feedback goes through the renderer's toast service. Passing that in as a callback adds an injected dependency for a single button.

## Acceptance criteria

- AC1 — No file under `src/` imports `react-error-boundary`, and the root `package.json` no longer declares it. (verification: repository search and lockfile diff; owner: ui maintainers)
- AC2 — A child that throws inside the ui `ErrorBoundary` with no fallback prop renders `ErrorFallback` with the error's details, and the boundary resets when `resetKeys` change. (verification: ui unit tests; owner: ui maintainers)
- AC3 — `formatErrorDetails` imported from `@cherrystudio/ui/utils` returns the message for errors that have one, serializes circular and bigint data, and strips `headers`, `stack`, and `request_id`. (verification: ui unit tests; owner: ui maintainers)
- AC4 — The renderer's default boundary still shows the translated message, details, reload, copy, and DevTools actions, and still logs render errors with the `render_failed` failure classification. (verification: renderer tests; owner: renderer maintainers)
- AC5 — `CodeBlockView` falls back to its read-only viewer and `FilePreview` to its plugin fallback when the child throws. (verification: renderer tests; owner: renderer maintainers)
- AC6 — A forced render error in the main window shows the same fallback as before the change. (verification: Electron run; owner: renderer maintainers)

## Risks

- `src/renderer/utils/error.ts` gains an import from `@cherrystudio/ui/utils`. That subpath has no runtime dependencies, but the earlier import-graph probes in `errorDetails.test.ts` move with the formatter, and the renderer-side guarantee then depends on ui's `no-extraneous-dependencies` lint rule.
- The ui `ErrorFallback` defaults to English text when a consumer passes none. The app always passes translated text, so this default is visible only to consumers outside the app.
