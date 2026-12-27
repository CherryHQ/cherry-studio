# Agent Note: Error boundary ownership in @cherrystudio/ui

Status: implemented

English | [中文](2026-12-02-error-boundary-ui-ownership.zh.md)

## Problem

Cherry had two error boundary implementations. `src/renderer/components/ErrorBoundary.tsx` was the one the app used. It logged render errors with a failure classification and rendered a translated fallback with error details, copy, reload, and DevTools actions. `packages/ui/src/components/primitives/error-boundary` was an older copy of that file, marked `Original path: src/renderer/components/ErrorBoundary.tsx`. Nothing imported it except a story. It had none of the later renderer changes, and it could not forward `onError`, `resetKeys`, or `fallback` to `react-error-boundary`.

Five more renderer files imported `react-error-boundary` directly: `CodeBlockView` and `FilePreview` used the boundary, and three files used only the `FallbackProps` type. The error-detail formatter lived in `src/renderer/utils/errorDetails.ts`, so the ui copy carried its own weaker `formatErrorMessage`.

Component code belongs in `@cherrystudio/ui`. With the working boundary in the renderer and an unused one in ui, every change had two places to go and the code held two fallback designs.

## Decision

`@cherrystudio/ui` owns the error boundary and its presentation. The renderer adds only what depends on the app.

| Owned by `@cherrystudio/ui` | Injected by the renderer |
| --- | --- |
| `ErrorBoundary`, which forwards every `react-error-boundary` prop and renders `ErrorFallback` when no `fallback`, `fallbackRender`, or `FallbackComponent` is given | Render-error logging and failure classification, through `onError` |
| `ErrorFallback`, which renders the alert, message, error details, and an `actions` slot | Translated text, through props |
| `ErrorDetails`, the collapsible, selectable detail block | Reload and DevTools actions through `ipcApi`, and the copy button with its toast |
| `formatErrorDetails`, exported from `@cherrystudio/ui/utils` | |
| The `FallbackProps` type | |

- `packages/ui/src/components/primitives/error-boundary/index.tsx` holds the renderer's former fallback as `ErrorFallback`, and `ErrorDetails` replaces the old `formatErrorMessage` helper. `src/renderer/components/ErrorBoundary.tsx` wraps the ui boundary and passes in its logger, translated text, and action buttons.
- `formatErrorDetails` and `getErrorDetails` moved unchanged to `packages/ui/src/utils/error-details.ts`, together with their tests. `src/renderer/utils/error.ts` imports the formatter from `@cherrystudio/ui/utils`.
- `ErrorFallbackDetails` remains the renderer's translated wrapper around `ErrorDetails`. `ErrorFallbackCopyButton` stays in the renderer because it depends on the toast service.
- `CodeBlockView`, `FilePreview`, `WindowFatalFallback`, `BlockErrorFallback`, and `McpServerCard` import the boundary or `FallbackProps` from `@cherrystudio/ui`.
- The root `package.json` no longer declares `react-error-boundary`. `packages/ui` declares it.

## Alternatives considered

- **Delete the unused ui copy and keep the renderer as owner.** This was the smallest change and left runtime behavior unchanged. It was rejected because shared UI would stay in the app layer, and the next package that needs a boundary would copy it again.
- **Extend the old ui copy with forwarded props.** Rejected because the copy's red, English-only fallback would become a second design that the app never shows.
- **Re-export `react-error-boundary` from ui without a fallback.** Rejected because it makes ui a dependency proxy and leaves the fallback presentation in the renderer.
- **Move the copy button into ui.** Rejected because copy feedback goes through the renderer's toast service. Passing it in as a callback would add an injected dependency for a single button.

## Consequences

- The detail block makes its text selectable with Tailwind's `select-text` instead of the renderer's global `.selectable` class. Both compute to `user-select: text`.
- `src/renderer/utils/error.ts` depends on `@cherrystudio/ui/utils`. The old `errorDetails.ts` import-graph probe went away with the file. The light first-screen import graph is still guarded by the zod/ai/axios probe in `src/renderer/components/__tests__/ErrorBoundary.test.tsx`, and ui can no longer import an undeclared package because of its `no-extraneous-dependencies` lint rule.
- The ui `ErrorFallback` shows English text when a consumer passes none. The app always passes translated text.
- Renderer tests mock `@cherrystudio/ui` globally. `tests/renderer.setup.ts` and the two `FilePreview` tests with their own mock therefore load the real error-boundary module.
- Still out of scope: unifying the layouts of `WindowFatalFallback` and `RouteErrorFallback`, which place their actions outside the alert, and moving `packages/file-preview` off its own `react-error-boundary` dependency.

## Verification

- AC1 — A repository search finds no `react-error-boundary` import under `src/` or `tests/`. The root `package.json` no longer declares it, the `pnpm-lock.yaml` diff removes only the root importer entry, and root `node_modules` no longer links the package.
- AC2 — `pnpm test:pkg:ui packages/ui/src/components/primitives/__tests__/error-boundary.test.tsx` passes four cases: the default fallback shows the thrown error's details, a `fallback` element replaces it, `onError` receives the error, and changing `resetKeys` renders the children again.
- AC3 — `pnpm test:pkg:ui packages/ui/src/utils/__tests__/error-details.test.ts` passes 12 cases moved from the renderer: message passthrough, circular causes, bigint values, empty input, stripping `headers`, `stack`, and `request_id`, and the `getErrorDetails` cases from `error.test.ts`.
- AC4 — `src/renderer/components/__tests__/ErrorBoundary.test.tsx` passes. It covers logging with the `render_failed` classification, a caller's `onError` composed with that logging, the details, copy, DevTools, and reload actions, and the import-graph probe.
- AC5 — `CodeBlockView.test.tsx` "falls back to the read-only viewer when the editor fails to render" fails when the ui boundary ignores `fallback` and passes with it. `FilePreviewPlugin.test.tsx` "contains plugin render failures inside the preview surface" passes. The 15 affected renderer test files pass (222 tests).
- AC6 — In a dev Electron instance, the largest main-window boundary whose `FallbackComponent` is `DefaultFallback` was forced into its error state over CDP. That was done on the pre-change renderer files, swapped in through HMR, and again on the new ones. Collapsed and expanded screenshots are byte-identical. The DOM trees, text, and button order match, and the only difference is `<pre>` using `select-text` where it used `selectable`, with `user-select: text` computed in both runs.
