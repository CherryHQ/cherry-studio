# Agent Note: Native Electron Browser APIs for Cherry Studio and Browser Use

Status: proposed

English | [中文](2026-12-07-native-browser-apis-and-browser-use.zh.md)

## Problem

Cherry Studio requires first-class browser capabilities—site security indicators, browsing history, password management and autofill, Chrome extensions, and controlled file downloads—for both human users and Browser Use agents. Userland shims such as `electron-browser-shell` and `electron-chrome-extensions` emulate only a subset of `chrome.*` APIs in JavaScript over unmodified Electron and leave critical gaps across the browser stack:

- **No site security state or pre-navigation safety gate**: Electron links `//components/security_state/content`, yet does not expose `VisibleSecurityState`, certificate error details, mixed-content flags, or an asynchronous `NavigationThrottle` hook to intercept malicious URLs before navigation commits.
- **Fragile userland history tracking**: `src/main/features/browser/trackBrowserHistory.ts` stitches `WebContents` navigation events into SQLite (`src/main/data/services/BrowserHistoryService.ts`), which fails to coalesce redirect chains cleanly, lacks Chromium Frecency ranking for omnibox autocompletion, does not populate Blink `:visited` link styling, and cannot back `chrome.history`.
- **No password manager or zero-plaintext Browser Use fill**: Electron's `AutofillAgent` only implements `<datalist>` suggestions, leaving SPA, multi-step, Shadow DOM, and cross-origin iframe login forms unsupported, and giving Browser Use no way to authenticate without exposing plaintext credentials to LLM context or page JavaScript.
- **Incomplete extension engine**: `shell/browser/extensions/api/extension_action/extension_action_api.cc` consists of stubs, key MV3 APIs (`declarativeNetRequest`, `scripting`, `webNavigation`, `cookies`, `alarms`, `offscreen`, `sidePanel`, `contextMenus`) are missing or unbridged, and `<webview>` guests in `persist:agent-browser` are excluded from `ExtensionTabUtil`.
- **Uncontrolled downloads**: `GuestSession` (`src/main/features/browser/session/GuestSession.ts`) listens to `will-download` without setting `savePath`, causing Electron's `ElectronDownloadManagerDelegate` to block on native OS save dialogs; raw `webContents.downloadURL()` returns `void` with no request correlation, size limit, danger classification, or Browser Use risk policy.
- **Cross-repository TypeScript API drift**: Without a single source of truth and compile-time checks between the Electron Fork and Cherry Studio, C++ bindings, `electron.d.ts`, and Cherry Studio IPC/MCP Zod schemas will diverge silently.

This document is a design proposal, not a description of shipped behavior. It complements [conversation-owned browser tabs](../feature/2026-11-14-session-browser-tabs.md): that Spec owns per-conversation tab topology, pane presentation, and guest binding lifecycles, whereas this Spec owns the Electron Fork native browser substrate (distributed via `CherryHQ/electron` custom releases such as `v45.8.2-cherry.1` through `electronDownload` in `electron-builder.yml` and `scripts/install-electron.mjs`), subsystem security boundaries, Browser Use integration, and TypeScript anti-drift contract. Release `v45.8.2-cherry.1` distributes platform binary archives, node headers, and `SHASUMS256.txt`; publishing generated `electron.d.ts` / `electron-api.json` inside fork release assets is tracked as a fork CI follow-up, while runtime contract compatibility (`process.versions['cherry-browser-api']`) and compile-time `AssertExact` alignment enforce type safety in `src/main/features/browser/native/`.

## Proposal

Expose Chromium `//components/*` and `//extensions/*` capabilities through thin C++ Client/Delegate adapters in the Electron Fork, while keeping UI rendering, policy enforcement, partition gating, and Browser Use authorization inside Cherry Studio.

### 1. Layered architecture and partition isolation

```text
+-----------------------------------------------------------------------------+
|                    Cherry Studio Renderer (React / UI)                      |
| Security lock & cert | Omnibox & history | Autofill & save | Extensions/DL  |
+--------------------------------------+--------------------------------------+
                                       | IpcApi (src/shared/ipc/schemas/browser.ts)
+--------------------------------------v--------------------------------------+
|          Cherry Studio Main (src/main/features/browser/native/)             |
|   BrowserSessionService  |  Security/Download/Cred Policy  | ExtensionHost  |
|   BrowserPageController / MCP Tools / AgentDownloadPolicy.ts                |
+--------------------------------------+--------------------------------------+
                                       | Electron Fork API (electron.d.ts)
+--------------------------------------v--------------------------------------+
|             Electron Fork (shell/browser/{security,history,passwords,extensions,api}/) |
| webContents.getSecurityState() | session.history  | session.passwords       |
| webContents.download()         | session.downloads| session.extensions      |
| session.setNavigationSafetyHandler / session.setDownloadPolicyHandler       |
+--------------------------------------+--------------------------------------+
                                       | Direct GN Link
+--------------------------------------v--------------------------------------+
|                 Chromium Native Components & Extensions                     |
| //components/security_state/content | //components/history + visitedlink    |
| //components/autofill + password_manager + os_crypt/async                   |
| //extensions/browser (MV3) | //content/public/browser (Download / Throttle) |
+-----------------------------------------------------------------------------+
```

Ownership boundaries remain strict across processes:

| Layer | Owns | Must not own |
|---|---|---|
| Chromium components | Form heuristics, redirect coalescing, `:visited`, TLS security level, MV3 sandboxing, `os_crypt` | Product UI, conversation state, or Agent tool policies |
| Electron Fork (`shell/browser/{security,history,passwords,extensions,api}/`) | Thin `Client`/`Delegate` adapters, `gin::Converter<T>`, typed V8 bindings, `docs/api` definitions | Chrome Views UI, Cherry Studio SQLite tables, or LLM approval rules |
| Cherry Studio `native/` (`src/main/features/browser/native/`) | Anti-corruption adapter, capability/version probing, partition opt-in, Zod schema alignment | Raw C++ internals or duplicate browser engine logic |
| Cherry Studio policy & MCP | Partition gating, ToolApproval, sandboxed download paths, zero-plaintext credential guard | Untrusted web content mixed into privileged prompts |

All enhanced browser subsystems adhere to three global invariants:

1. **Strict partition opt-in**: Enhanced security interception, history, password/autofill, extensions, and automated downloads are enabled ONLY for `WebviewSecurityProfile.AgentBrowser` (`persist:agent-browser`) as defined in `src/shared/utils/webviewSecurity.ts`. They MUST remain disabled on `persist:webview` (MiniApp), `agent-dev-preview`, and `agent-html-artifact`.
2. **`<webview>` compatibility and `WebContentsView` migration**: Short-term, Cherry Studio registers `persist:agent-browser` `<webview>` guests explicitly with Electron's tab registry, and Electron transforms autofill popup bounds using embedder view offsets. Long-term, browser surfaces migrate from `<webview>` to `WebContentsView` without changing the `native/` facade contract.
3. **Zero-trust LLM boundary**: Page text, titles, URLs, and downloaded filenames are untrusted data. Credential plaintext MUST NEVER enter LLM context, MCP tool outputs, or trace logs.

### 2. Subsystem 1: Site security state and navigation safety

Electron links `//components/security_state/content` and exposes visible security state plus an asynchronous pre-navigation safety throttle:

```ts
export type SecurityLevel = 'none' | 'secure' | 'warning' | 'dangerous'

export type CertStatusFlag =
  | 'common-name-invalid'
  | 'date-invalid'
  | 'authority-invalid'
  | 'revoked'
  | 'weak-signature'
  | 'weak-key'
  | 'pinned-key-missing'
  | 'unknown'

export type MaliciousContentStatus = 'none' | 'malware' | 'phishing' | 'unwanted' | 'billing'

export interface SecurityState {
  level: SecurityLevel
  schemeIsCryptographic: boolean
  certStatus: CertStatusFlag[]
  displayedMixedContent: boolean
  ranMixedContent: boolean
  maliciousContentStatus: MaliciousContentStatus
  certificate?: Electron.Certificate
}

export interface NavigationSafetyDetails {
  url: string
  redirectChain: string[]
  webContentsId: number
  isMainFrame: boolean
  initiatorOrigin?: string
}

export interface NavigationSafetyDecision {
  action: 'allow' | 'block' | 'warn'
  threatType?: Exclude<MaliciousContentStatus, 'none'>
}
```

Electron exposes `webContents.getSecurityState(): SecurityState`, the `security-state-changed` event via `WebContentsObserver::DidChangeVisibleSecurityState()`, and `session.setNavigationSafetyHandler(handler)` backed by `ElectronNavigationThrottle` using `NavigationThrottle::DEFER`.

Cherry Studio renders the lock/warning/danger badge and certificate details in the browser chrome and plugs configurable reputation providers (such as Safe Browsing Lookup API or enterprise/local blocklists) into `setNavigationSafetyHandler`. `BrowserPageController` (`src/main/features/browser/mcp/BrowserPageController.ts`) attaches `securityLevel` to `open` and `snapshot` results and blocks or approval-gates mutating interactions, credential fill, and downloads whenever `level === 'dangerous'`.

### 3. Subsystem 2: Native browsing history and visited links

Electron links `//components/history/core/browser`, `//components/history/content/browser`, and `//components/visitedlink/{browser,renderer}` per opt-in `ElectronBrowserContext`, exposing `session.history` and enriching `did-navigate` with `transitionType`, `redirectChain`, and `httpStatusCode`:

```ts
export interface HistoryItem {
  id: string
  url: string
  title: string
  lastVisitTime: number
  visitCount: number
  typedCount: number
}

export interface HistoryVisit {
  visitId: string
  visitTime: number
  transition: string
  referringVisitId?: string
}

export interface SessionHistory {
  enable(options?: { recordWebviews?: boolean }): void
  query(options: { text?: string; startTime?: number; endTime?: number; maxResults?: number }): Promise<HistoryItem[]>
  autocomplete(prefix: string, maxResults?: number): Promise<HistoryItem[]>
  getVisits(url: string): Promise<HistoryVisit[]>
  addUrl(entry: {
    url: string
    title?: string
    visitTime?: number
    transition?: 'link' | 'typed' | 'imported'
  }): Promise<void>
  deleteUrl(url: string): Promise<void>
  deleteRange(startTime: number, endTime: number): Promise<void>
  deleteAll(): Promise<void>
  on(event: 'visited', listener: (event: Electron.Event, item: HistoryItem) => void): this
  on(event: 'visit-removed', listener: (event: Electron.Event, info: { allHistory: boolean; urls: string[] }) => void): this
}
```

`session.history.addUrl()` resolves once Chromium queues and completes the `HistoryBackend` DB task (providing task-completion acknowledgement, while rejecting if the history database is unavailable). `deleteUrl(url)` invokes Chromium `DeleteURLs`, which removes all visits grouped under that URL (matching Chromium's URL-grouped `URLRow` history view; individual visit-row deletion in legacy SQLite is intentionally superseded by URL-grouped clearing when native history is active, and Cherry Studio also deletes matching URL rows from SQLite so native deletions do not resurrect if a later degraded run falls back to SQLite), while time-bounded deletion uses `deleteRange(startTime, endTime)`. Cherry Studio migrates `BrowserHistoryService` reads and writes through `agentBrowserSession.history`, performs a non-destructive full-table backfill from SQLite `browser_visit` rows in pages comparing exact-millisecond native visit multiplicity before inserting, and tracks completion via the owner-private SQLite `app_state` key `browserHistory:nativeMigration` (`{ migrated: boolean }`, owned by `BrowserHistoryService`). The marker is set to `{ migrated: true }` only after a zero-insertion confirmation pass, and is reset to `{ migrated: false }` atomically inside `DbService.withWriteTx()` alongside SQLite `record()`, `importVisits()`, and `clear()` writes so crash retries and later degraded/upstream runs reconcile durably without relying on disposable `CacheService`. Both `clear()` and `deleteVisitById()` invalidate and await any in-flight legacy backfill before deleting native and SQLite history so buffered visits cannot be reinserted after deletion. `trackBrowserHistory.ts` is retired when native history is active. `chrome.history` shares the same `HistoryService`, Frecency `autocomplete()` powers the address bar, and Browser Use receives a privacy-gated read-only `history_search` tool.

### 4. Subsystem 3: Password manager, autofill, and zero-plaintext Browser Use login

Electron links `//components/autofill` and `//components/password_manager` on top of existing `//components/os_crypt/async/browser` (`LoginDatabase` encrypted via OS Keychain / DPAPI / Secret Service). Thin `ElectronPasswordManagerClient` and `ElectronAutofillClient` adapters delegate all UI prompts and suggestion popovers to JavaScript without pulling `//chrome/browser/ui`:

```ts
export interface CredentialSummary {
  id: string
  origin: string
  username: string
  displayName?: string
  createdAt: number
  lastUsedAt?: number
  blockedByUser: boolean
}

export interface CredentialSecret extends CredentialSummary {
  password: string
}

export interface SessionPasswords {
  enable(): void
  listSummaries(filter?: { origin?: string }): Promise<CredentialSummary[]>
  getSecret(id: string): Promise<CredentialSecret | null>
  save(entry: { origin: string; username: string; password: string }): Promise<CredentialSummary>
  remove(id: string): Promise<void>
  importEntries(entries: Array<{ origin: string; username: string; password: string }>): Promise<{
    imported: number
    skipped: number
  }>
  generatePassword(length?: number): string
}

export interface PasswordSavePrompt {
  promptId: string
  origin: string
  username: string
  isUpdate: boolean
  accept(): void
  reject(): void
  neverForSite(): void
}

export interface AutofillSuggestionRequest {
  requestId: string
  frameId: number
  processId?: number
  origin: string
  bounds: Electron.Rectangle
  kind: 'password' | 'username'
  items: Array<{ id: string; label: string; sublabel?: string; credentialId?: string }>
  select(itemId: string): void
  dismiss(): void
}

export interface FillCredentialResult {
  filled: boolean
  reason?: 'origin_mismatch' | 'insecure_context' | 'no_login_form' | 'not_found'
}
```

`webContents.fillSavedCredential({ credentialId, frameId, submit })` enforces exact-origin and secure-context checks in C++ before instructing `PasswordAutofillAgent` to populate the login form directly in Blink. In Cherry Studio, human users get React save/autofill popovers, OS-authenticated secret inspection, and external browser password import via `src/main/features/browser/import/importBrowserData.ts`. Browser Use exposes two MCP tools: `list_saved_credentials(tabId)` (summaries only) and `fill_credential(tabId, credentialId)`, which requires mandatory user ToolApproval plus `securityState.level === 'secure'`.

### 5. Subsystem 4: Native Chrome extensions with host delegation

Electron separates Chrome extension APIs into two tiers:

- **Tier A (Pure C++ Chromium MV3)**: `runtime`, `storage` (`local`/`sync`/`session`), `alarms`, `declarativeNetRequest`, `webRequest`, `webNavigation`, `cookies`, `offscreen`, `i18n`, `scripting` (`ScriptExecutor`), `history` (backed by Subsystem 2), and `downloads` (backed by Subsystem 5).
- **Tier B (C++ schema/permission checks + Host Delegate)**: `tabs`, `windows`, `action`/`browserAction` (replacing stubs in `shell/browser/extensions/api/extension_action/extension_action_api.cc`), `contextMenus`, `sidePanel`, `commands`, and `notifications`.

```ts
export interface ExtensionActionState {
  title: string
  badgeText: string
  badgeBgColor: string
  enabled: boolean
  popupUrl?: string
  iconDataUrl?: string
}

export interface ExtensionTabMeta {
  windowId: number
  index: number
  active: boolean
}

export interface ExtensionBrowserDelegate {
  // v1 scope delivered with CherryHQ/electron#1: action updates, tab create/close/activate, and action popups.
  // Phase 3.1 follow-ups (not yet in pinned fork): listWindows, updateTab, onContextMenusChanged, onSidePanelChanged.
  createTab?(options: { url?: string; windowId?: number; active: boolean }): Promise<number> | number
  closeTab?(tabId: number): Promise<boolean> | boolean
  activateTab?(tabId: number): Promise<boolean> | boolean
  onActionUpdated?(extensionId: string, tabId: number | null, state: ExtensionActionState): void
}

export interface SessionExtensionsAdditions {
  installCrx(crxPath: string): Promise<Electron.Extension>
  setExtensionEnabled(extensionId: string, enabled: boolean): Promise<void>
  isExtensionEnabled(extensionId: string): boolean
  getPermissions(extensionId: string): { apis: string[]; hosts: string[] }
  setBrowserDelegate(delegate: ExtensionBrowserDelegate | null): void
  registerTab(webContents: Electron.WebContents, meta: ExtensionTabMeta): void
  unregisterTab(webContents: Electron.WebContents): void
  getActionState(extensionId: string, tabId?: number): ExtensionActionState | null
  triggerAction(extensionId: string, tabId: number): Promise<{ popupUrl?: string }>
}
```

`ElectronExtensionTabUtil` (`shell/browser/extensions/electron_extension_tab_util.h`) and Content Script injection honor the explicit per-partition tab registry so `persist:agent-browser` `<webview>` or `WebContentsView` tabs behave as native tabs while other partitions remain invisible. Cherry Studio `BrowserSessionService` registers browser tabs into this delegate, renders toolbar actions and popups, and provides a clean-mode option to isolate DOM-mutating extensions during sensitive Agent runs.

### 6. Subsystem 5: Controlled downloads and Agent resource downloads

Electron extends `ElectronDownloadManagerDelegate` (`shell/browser/electron_download_manager_delegate.cc`) with an asynchronous `DetermineDownloadTarget` policy hook, adds correlated `webContents.download()` using `DownloadUrlParameters::set_callback`, exposes security accessors on `DownloadItem`, and adds `session.downloads`:

```ts
export type DownloadPolicyDecision =
  | { action: 'allow'; savePath?: string; maxBytes?: number }
  | { action: 'prompt'; defaultPath?: string; maxBytes?: number }
  | { action: 'cancel'; reason?: string }

export interface DownloadPolicyDetails {
  guid: string
  url: string
  urlChain: string[]
  suggestedFilename: string
  mimeType: string
  totalBytes: number
  webContentsId?: number
  dangerType: string
  insecureStatus: string
}

export interface WebContentsDownloadOptions {
  url: string
  headers?: Record<string, string>
  savePath?: string
  prompt?: boolean
  maxBytes?: number
}

export interface SessionDownloads {
  getAll(): Electron.DownloadItem[]
  getByGuid(guid: string): Electron.DownloadItem | null
}
```

On `DownloadItem`, Electron adds `getGuid()`, `getDangerType()`, `getInsecureDownloadStatus()`, `getHash()`, `getOriginalUrl()`, and `getTargetDisposition()`.

Cherry Studio routes both passive click-triggered downloads (attributed to an active `GuestSession`) and explicit MCP tools (`download`, `list_downloads`, `cancel_download` in `src/main/ai/mcp/browserToolDefinitions.ts`) through a unified three-tier Agent download policy owned by `src/main/features/browser/download/AgentDownloadPolicy.ts` (enforced by `BrowserDownloadManager` with user approval supplied by `BrowserSessionService`):

| Tier | Condition | Enforcement |
|---|---|---|
| Auto-allow | `securityState.level !== 'dangerous'`, `https:`/`blob:`/`data:`, same-origin as active tab, document/data/image allowlist (`.pdf`, `.csv`, `.json`, `.txt`, `.md`, `.xlsx`, `.docx`, `.png`, `.jpg`, `.webp`), `<= 50MB`, within session quota | Save directly to sanitized session-owned download directory without OS save dialog; return `{ downloadId, savedPath, filename, mimeType, bytes, sha256, state }` |
| Require ToolApproval | Archives or unknown binaries, oversized files, `http:` cleartext, or cross-origin downloads (defends against prompt-injected cookie exfiltration) | Pause in `DetermineDownloadTarget`, surface source page, target URL, MIME, and size in ToolApproval; cancel on rejection |
| Default block | Executables, scripts, installers (`.dmg`, `.pkg`, `.app`, `.exe`, `.msi`, `.sh`, `.command`, `.bat`, `.ps1`, `.crx`), `file:` / loopback / private IPs (SSRF), or Chromium `dangerType` warnings | Enforce two-stage SSRF and payload gates within Electron's v1 boundary: (1) pre-connect URL/DNS checks (`validateDownloadUrlPreRequest` calling `resolveRemoteFetchUrl` with mixed-private rejection so any hostname whose DNS answer set contains any local/private/blocked IP is rejected, since Chromium dispatches by hostname without IP pinning) on explicit `download` tool calls and tracked download redirect hops (`webRequest.onBeforeRequest`), and (2) pre-disk-commit blocking on passive `Content-Disposition: attachment` responses (`webRequest.onHeadersReceived`) plus full `urlChain` and final `url` re-validation in `DetermineDownloadTarget`. Socket-level pre-connect blocking for passive navigation responses that only reveal `Content-Disposition` in response headers, or for post-preflight DNS rebinding, is outside v1 scope because `AgentBrowser` permits normal localhost/LAN page navigation without a Chromium `NetworkContext` socket throttle; approved files preserve OS quarantine metadata and never auto-execute |

Agent tool arguments MUST NOT specify arbitrary destination paths; main process owns path construction, collision-free naming against both in-memory reservations and existing files on disk (`*.crdownload` included), and filename sanitization (`../`, control bytes, collision suffixing).

### 7. Subsystem 6: Partition-isolated site permissions

Site permissions (`geolocation`, `notifications`, `media`, `clipboard-read`, `midi`, etc.) are governed by `BrowserPermissionManager` with strict user authority, bounded persistence, and partition isolation:

- **Authorization**: Only human users acting through Cherry Studio UI (`WebviewPermissionPrompt` or `WebviewSiteInfo`) may grant, toggle, or revoke origin permissions. Web pages and Agent MCP tools MUST NOT create or mutate persisted grants.
- **Lifetime**: Explicit per-origin `allow`/`block` decisions persist in disposable `MainPersistCache` (`browser.site_permissions`, bounded 256-origin LRU) across restarts until reset per origin, cleared via Clear Site Data, evicted when a 257th origin is saved, or cleared by a cache reset (after which the origin reverts to prompting). Dismissing a prompt, reaching the timeout, navigating the main frame, or destroying the guest denies only that single request without persisting.
- **Isolation**: Permissions are keyed strictly by `http:`/`https:` origin and enabled **only** on `persist:agent-browser` (`WebviewSecurityProfile.AgentBrowser`). Both session handlers and main-process permission IPC routes MUST reject non-`AgentBrowser` guests (`persist:webview`, `agent-dev-preview`, `agent-html-artifact`) so preview tabs can never inspect or mutate browser grants.

### 8. Preventing TypeScript API drift across repositories

Five mechanical controls prevent silent divergence between C++, `electron.d.ts`, and Cherry Studio:

1. **Single type source of truth**: Electron's `docs/api/*.md` and `docs/api/structures/*.md` drive `npm run create-typescript-definitions` to produce `electron-api.json` and `electron.d.ts` in the Electron repo (bundling those generated files directly into fork release assets such as `v45.8.2-cherry.1` is a fork CI follow-up; Cherry Studio enforces parity via contract version checks and `AssertExact` against local/SDK definitions). Cherry Studio MUST NOT maintain hand-written `declare module 'electron'` overrides or bypass types with `as any`.
2. **C++ struct & `spec/` contract alignment**: Electron C++ bindings serialize payloads exclusively through typed structs and `gin::Converter<T>` in `shell/common/gin_converters/browser_apis_converter.{h,cc}`. Electron `spec/` includes reflection and runtime payload tests driven by `electron-api.json` to assert every declared method, property, and return shape exists on the compiled binary.
3. **Runtime contract version & breaking-change gate**: Electron exposes `process.versions['cherry-browser-api']`. Cherry Studio validates minimum supported contract version at startup, and Electron CI diffs `electron-api.json` against the base branch to fail unversioned breaking changes.
4. **Fast cross-repo TypeScript smoke check**: Electron PRs touching `docs/api/` or `shell/browser/` browser API modules run `create-typescript-definitions` (without waiting for a full C++ build) and typecheck Cherry Studio against the generated `electron.d.ts`.
5. **Single anti-corruption layer & compile-time Zod alignment**: All Cherry Studio calls to Fork APIs live inside `src/main/features/browser/native/`. Two-way compile-time assertions (`AssertExact`) lock both `Electron.*` payload types and event listener signatures (including leading `Electron.Event` parameters) to the actual Zod schemas in `src/shared/ipc/schemas/browser.ts` and `src/main/ai/mcp/browserToolDefinitions.ts`:

```ts
type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
type _CheckSecurityLevel = AssertExact<NativeSecurityLevel, z.infer<typeof BrowserSecurityLevelSchema>>
```

### 9. Phased rollout roadmap

1. **Phase 1 — Security State, Controlled Downloads & Anti-Drift Pipeline**: Land `getSecurityState`, `setNavigationSafetyHandler`, `webContents.download()`, `setDownloadPolicyHandler`, `session.downloads`, runtime contract versioning, and Cherry Studio `native/` + Browser Use download policy.
2. **Phase 2 — Native History & Visited Links**: Link `//components/history` and `//components/visitedlink`, expose `session.history`, migrate `BrowserHistoryService`, and retire `trackBrowserHistory.ts`.
3. **Phase 3 — Native MV3 Extensions**: Enable Tier A C++ extension APIs, implement v1 `ExtensionBrowserDelegate` (`onActionUpdated`, `createTab`, `closeTab`, `activateTab`) and `<webview>` tab registration, replace `extension_action_api.cc` stubs, and track host `windows`/`contextMenus`/`sidePanel` delegation as Phase 3.1 follow-ups.
4. **Phase 4 — Password Manager & Zero-Plaintext Autofill**: Link `//components/autofill` and `//components/password_manager`, expose `session.passwords` and `fillSavedCredential()`, build Cherry Studio vault UI/importer, and ship approval-gated `list_saved_credentials` / `fill_credential` tools.

## Alternatives considered

- **Using `samuelmaddock/electron-browser-shell` / `electron-chrome-extensions`**: Rejected because userland JS shims cannot implement Chromium `security_state`, native `PasswordFormManager` heuristics, `VisitedLink`, `declarativeNetRequest`, or reliable MV3 service-worker isolation, and break frequently across Electron major upgrades.
- **Linking `//chrome/browser/ui` directly**: Rejected because pulling Chrome's Profile and Views UI layers couples Electron to `//chrome` internals, balloons Chromium rebase cost, and conflicts with Cherry Studio's React chrome and DataApi ownership.
- **Building security, history, and password heuristics purely in Cherry Studio**: Rejected because DOM/JS userland cannot match Chromium's redirect coalescing, `:visited` propagation, multi-step/Shadow DOM form parsing, or `NavigationThrottle`/`DetermineDownloadTarget` network interception.
- **Exposing raw `downloadURL` or plaintext passwords to Agent tools**: Rejected because raw `downloadURL` triggers blocking Save Dialogs and lacks correlation/size limits, while plaintext credentials leak secrets into LLM context and logs.
- **Hand-writing `declare module 'electron'` patches in Cherry Studio**: Rejected because manual `.d.ts` files silently drift from C++ bindings and mask breaking changes until runtime.

## Acceptance criteria

- AC1 — Enhanced security, history, password, extension, and automated download capabilities activate only on `persist:agent-browser` and never affect `persist:webview`, `agent-dev-preview`, or `agent-html-artifact`. (verification: Electron and Cherry Studio partition isolation tests; owner: browser security)
- AC2 — `webContents.getSecurityState()` and `security-state-changed` reflect TLS certificates and mixed content, `session.setNavigationSafetyHandler()` can defer or block navigations before commit, and Browser Use blocks or approval-gates mutations on `dangerous` pages. (verification: Electron spec and BrowserPageController tests; owner: browser security)
- AC3 — `session.history` records visits with coalesced redirects, serves Frecency `autocomplete()` and `:visited` propagation across restarts, shares storage with `chrome.history`, exposes `addUrl()` task-completion acknowledgement, leading `Electron.Event` listener arguments, and URL-grouped `deleteUrl()` / `deleteRange()` deletion (cleaning matching SQLite URL rows to prevent stale resurrection), and migrates legacy `BrowserHistoryService` entries non-destructively using exact-millisecond multiplicity checks, two-pass confirmation, crash-safe atomic SQLite `app_state` marker `browserHistory:nativeMigration` updated in `withWriteTx()`, and invalidation/await of in-flight backfill on `clear()` and `deleteVisitById()`. (verification: Electron spec and main-process history migration tests; owner: browser history)
- AC4 — `session.passwords` persists encrypted credentials via `os_crypt` and dispatches `password-save-prompt` and `autofill-suggestions` with root-transformed bounds on SPA, multi-step, and iframe forms inside `<webview>` or `WebContentsView`. (verification: Electron autofill spec and renderer UI tests; owner: browser passwords)
- AC5 — Browser Use exposes `list_saved_credentials` without secrets and `fill_credential` with mandatory ToolApproval, C++ exact-origin and secure-context verification, and zero credential plaintext in LLM transcripts or logs. (verification: main-process credential policy tests and Electron E2E; owner: browser control)
- AC6 — `session.extensions` executes Tier A MV3 APIs natively, delegates `onActionUpdated` and `tabs.create` / `tabs.remove` / `tabs.update({ active: true })` (plus action popups) through `ExtensionBrowserDelegate` in v1 while tracking `windows`/`contextMenus`/`sidePanel` host delegation as Phase 3.1 follow-ups. (verification: Electron extension spec and main-process/UI extension tests; owner: browser extensions)
- AC7 — `webContents.download()` returns a correlated `DownloadItem`, `session.setDownloadPolicyHandler()` decides allow/prompt/cancel in `DetermineDownloadTarget` without blocking OS Save Dialogs, and `DownloadItem` exposes `guid`, `dangerType`, `insecureStatus`, and SHA-256 `hash`. (verification: Electron download spec; owner: browser downloads)
- AC8 — Passive click downloads and active `download` MCP calls route to sanitized, disk-unique session-owned paths, enforce pre-connect URL/DNS SSRF checks rejecting any mixed DNS answer containing a local/private/blocked IP on explicit `download` calls and tracked download redirect hops (`onBeforeRequest`), enforce pre-disk-commit blocking on passive `Content-Disposition: attachment` downloads (`onHeadersReceived`) plus executable blocks and `DetermineDownloadTarget` `urlChain` re-checks before persistence (with socket-level passive navigation / post-preflight DNS rebinding outside v1 scope), wire `ToolApproval` for cross-origin/archive/cleartext downloads, and preserve OS quarantine attributes. (verification: main-process download policy/SSRF tests and Electron E2E; owner: browser control)
- AC9 — `electron.d.ts` is generated solely from Electron `docs/api`, Electron `spec/` validates runtime payloads against `electron-api.json` in the Electron repo (bundling generated `electron.d.ts`/`electron-api.json` into fork release archives tracked as fork CI follow-up), startup verifies `cherry-browser-api` compatibility, and Cherry Studio compiles cleanly with two-way `AssertExact` Zod and event-listener alignment in `native/`. (verification: Electron API contract spec and TypeScript contract tests; owner: browser platform)
- AC10 — Running Cherry Studio against upstream Electron without Fork APIs logs an explicit compatibility diagnostic and degrades cleanly without crashing non-browser features. (verification: capability-detection unit tests; owner: browser platform)
- AC11 — Site permissions are managed exclusively by human UI actions in `WebviewPermissionPrompt` / `WebviewSiteInfo`, persist per `http:`/`https:` origin only within `persist:agent-browser` (disposable `MainPersistCache`, bounded 256-origin LRU — reverting to prompting on reset, Clear Site Data, LRU eviction, or cache reset), keep non-persistent dismiss/timeout/navigation denials transient, and are strictly blocked for `persist:webview`, `agent-dev-preview`, and `agent-html-artifact`. (verification: permission manager tests, partition IPC tests, and UI tests; owner: browser security)

## Risks

Chromium major upgrades frequently change virtual signatures on `autofill::AutofillClient` and `password_manager::PasswordManagerClient`; isolating adapters inside dedicated `shell/browser/` subdirectories and avoiding `patches/chromium/` keeps rebases bounded. Safe Browsing endpoints may face API key quotas or regional reachability constraints, mitigated by making `setNavigationSafetyHandler` pluggable. `<webview>` guests can still hit focus or popup stacking quirks until migrated to `WebContentsView`. Prompt injection on web pages could attempt cross-origin download exfiltration or autofill abuse, requiring strict C++ origin/security checks alongside mandatory ToolApproval. Parallel development across two repositories risks binary-versus-type skew, mitigated by runtime contract version checks and cross-repo typecheck CI.
