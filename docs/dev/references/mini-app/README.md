---
description: Entry point for building a Cherry Studio mini app — what a package is, the host API, and where each rule lives
sources:
  - src/main/features/miniApp
  - src/preload/miniAppBridge.ts
  - src/shared/types/miniAppManifest.ts
---

# Mini App Reference

English | [中文](README.zh.md)

A **mini app** is a static web app shipped as a `.miniapp` package (a zip with a `manifest.json` at its root). Cherry Studio installs it locally, serves it from `cherry-miniapp://<appId>/` inside a sandboxed `<webview>`, and exposes host capabilities through one global: `window.cherry`.

This is the author-facing contract. It describes what you can call, what is enforced, and what will not work — not how the host implements it.

## Ownership & ACL

- **Runtime & sandbox isolation (`src/main/features/miniApp/runtime/MiniAppRuntimeService.ts`, `protocol.ts`, `network.ts`, `navigation.ts`, `webviewHost.ts`)**: `Phase.WhenReady` lifecycle service owning per-app `<webview>` partitions, the `cherry-miniapp://<appId>/` protocol handler, default-deny network and navigation filters, `withAppQuiesced` coordination, and the authoritative `webContentsId -> appId` caller map.
- **Capability bridge & preload ACL (`src/preload/miniAppBridge.ts`, `src/main/features/miniApp/runtime/bridge.ts`, `src/main/features/miniApp/capabilities/`)**: Exposes `window.cherry` over `MINI_APP_BRIDGE_CHANNEL` / `MINI_APP_STREAM_CHANNEL` and enforces `MINI_APP_METHODS` routing, hidden-pane allowances, quotas, and `CallLease` generation checks.
- **Manifest, grants & installation (`src/shared/types/miniAppManifest.ts`, `src/main/features/miniApp/grants.ts`, `src/main/features/miniApp/install/`)**: Owns `MiniAppManifestSchema`, `MINI_APP_METHODS`, pre-extraction zip checks, install/upgrade/rollback consent diffs, and transactional install + grant commits.
- **Activity log & frozen error contract (`src/main/features/miniApp/activityLog.ts`, `src/shared/ipc/schemas/miniAppBridge.ts`)**: Tracks user-visible capability metadata and freezes `CherryErrorName` in lockstep with `cherry.d.ts`.

## Invariants

- `INV-MINI-APP-01` — Mini apps execute inside an opaque-origin `<webview>` whose network policy allows only the app's own `cherry-miniapp://<appId>/` origin (plus guest DevTools frontend), blocks all direct external hosts, and cancels all browser downloads. (Enforced by: `src/main/features/miniApp/runtime/__tests__/network.test.ts`, `src/main/features/miniApp/runtime/__tests__/protocol.test.ts`)
- `INV-MINI-APP-02` — `cherry.d.ts`, `MINI_APP_METHODS`, and the guest preload bridge expose the exact same routed method set and frozen `CherryErrorName` error set without drift. (Enforced by: `src/main/features/miniApp/runtime/__tests__/apiSurface.test.ts`, `src/preload/__tests__/miniAppBridge.test.ts`)
- `INV-MINI-APP-03` — Every gated `window.cherry.*` capability requires a matching manifest declaration and active user grant; permission diffs surface newly required capabilities and added network hosts before updates apply. (Enforced by: `src/main/features/miniApp/__tests__/grants.test.ts`, `src/main/features/miniApp/runtime/__tests__/bridge.test.ts`)
- `INV-MINI-APP-04` — Permission changes, updates, and uninstalls run under `withAppQuiesced`, which marks the app quiescing first, rejects new capability calls and re-attaches, evicts or destroys active guests, and always clears the quiescing mark in cleanup. (Enforced by: `src/main/features/miniApp/runtime/__tests__/MiniAppRuntimeService.quiesce.test.ts`)

## Deprecated & Anti-patterns

- **Browser storage, direct network, or Node/Electron globals in guests**: `localStorage`, `sessionStorage`, `indexedDB`, cookies, direct external `fetch`/`WebSocket`/`XMLHttpRequest`, `<iframe>`, `<webview>`, `window.open`, and Node globals are blocked or absent; use `cherry.storage`, `cherry.file`, and `cherry.network.fetch`.
- **Relying on Page Visibility or unload hooks**: `beforeunload`, `pagehide`, `unload`, `document.visibilityState`, and `navigator.language` do not reflect host teardown or keep-alive state; persist state on every change and subscribe to `app.visibilityChange` and `app.localeChange`.
- **Trusting guest-supplied `appId` or bypassing `withAppQuiesced`**: Main-process bridge handlers must always authenticate callers via `webContentsId -> appId`, and updates, data wipes, or uninstalls must quiesce active guests first.
- **Shipping redirects, symlinks, or top-level `__cherry` paths**: Distribution manifest and package URLs reject HTTP redirects, and `.miniapp` archives containing symlinks, path escapes, or a top-level `__cherry` directory are refused at install.

## Documents

| Document | Read it when |
|---|---|
| [Sandbox](./sandbox.md) | **First.** Your code works in a browser and fails here — `localStorage`, `fetch`, iframes, popups, navigation |
| [Manifest](./manifest.md) | Writing `manifest.json`: every field, id rules, permission declarations, network hosts |
| [Capabilities](./capabilities.md) | Calling `cherry.*`: signatures, return shapes, errors, quotas and rate limits per method |
| [Lifecycle](./lifecycle.md) | Saving state: the app can be killed at any moment; visibility and locale events; quiesce |
| [Theming](./theming.md) | Looking like Cherry: `/__cherry/theme.css`, the CSS variable contract, dark mode, Tailwind |
| [Packaging](./packaging.md) | Shipping: building the archive, install consent, updates, rollback, uninstall |
| [Activity log](./activity-log.md) | Knowing what the user sees: which of your calls are recorded, with what metadata, and for how long |
| [`cherry.d.ts`](./cherry.d.ts) | TypeScript declarations for `window.cherry` — copy into your project |
| [Runtime probes](./probes.md) | Maintaining the host: the measurements behind the sandbox layers and how to rebuild each probe when Electron moves |
| [`examples/capability-tests/`](./examples/capability-tests/manifest.json) | A runnable app that checks every `cherry.*` method against this reference, permission by permission — zip the directory to install it |

## Minimal app

```
mygame.miniapp (zip)
├── manifest.json
├── index.html
└── icon.png
```

```json
{
  "id": "com.example.mygame",
  "name": { "en": "My Game", "zh": "我的游戏" },
  "description": "A tiny sample game.",
  "version": "1.0.0",
  "entry": "index.html",
  "permissions": ["storage.*"]
}
```

```html
<!doctype html>
<link rel="stylesheet" href="/__cherry/theme.css" />
<body>
  <script>
    cherry.storage.get('save').then(({ value }) => {
      const state = value ? JSON.parse(value) : { score: 0 }
      state.score += 1
      return cherry.storage.set('save', JSON.stringify(state))
    })
  </script>
</body>
```

## Three things to know before writing code

| Rule | Consequence |
|---|---|
| The page is sandboxed with an opaque origin and no network | Web Storage, IndexedDB, cookies and every outbound request are blocked. Persist through `cherry.storage` / `cherry.file`; reach the network through `cherry.network.fetch` |
| Every capability that reaches your data, the network or the user is gated by a manifest declaration | Undeclared methods reject with `PermissionDenied`, and optional permissions can be revoked at any time. Environment reads (`app.*`) and `ai.cancel` are ungated and cannot be declared; `*.usage` and `ai.getCapabilities` ride on their namespace's grant. See [capabilities.md](./capabilities.md) |
| The host never warns before destroying the app | Write state as soon as it changes. `cherry.storage.set` and `cherry.file.save` are committed when they resolve |

## Where the truth lives

| Fact | Source |
|---|---|
| Method names and how each is gated | `MINI_APP_METHODS` in `src/shared/types/miniAppManifest.ts` — the manifest schema, the consent card and the runtime gate all read this table |
| The seven error names | `CherryErrorName` in `src/shared/ipc/schemas/miniAppBridge.ts` |
| `cherry.d.ts` does not drift from the bridge | `src/main/features/miniApp/runtime/__tests__/apiSurface.test.ts` asserts the `.d.ts`, `MINI_APP_METHODS` and the preload expose the same method set and the same error names |

Parameter and return **shapes** are hand-written in `cherry.d.ts` and `capabilities.md`; only the method set and error set are machine-checked.
