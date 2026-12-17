# Automation REPL

A persistent standard-JavaScript interface for conversation-owned Browser and Computer Use. It is available independently of Code Mode. It does not expose Node modules, filesystem access, subprocesses, network fetch or timers.

## Ownership and dependencies

- `AutomationReplService` is a WhenReady lifecycle service depending on `UtilityProcessManager`, `BrowserSessionService` and `ComputerUseService`. Runtime adapters call it; it does not subscribe to or depend on Agent runtime state.
- Each `(kind, conversation, owner)` has one independent utility process and QuickJS WASM context. The service serializes cells, permits one active run, caps sessions at 16, and disposes inactive sessions after 30 minutes.
- `beginRun(owner, runId, access, signal)` binds trusted identity and a live access callback. Its `AutomationRun` exposes `execute`, `reset`, and idempotent `finish`. The model cannot supply identity or permissions.
- Browser controllers and Computer Use tasks belong to a run. A logical Agent continuation (`row-roll`) keeps that run. Terminal/idle events finish it, abort admission, drain child calls and release leases; JS bindings remain for the next turn.
- Agent connection disposal closes the REPL. Ordinary chat uses cancellable `acquireRun()` admission: sibling model responses wait until the active response releases its run, preserving exclusive control and the original capability ceiling. Completion/abort/error hooks cancel pending admission and release acquired runs. App shutdown stops runtimes before the REPL and stops the REPL before its dependencies.

## Guest API

The REPL calls Browser and Computer domain services directly; it does not call atomic MCP tools or parse their display text. MCP remains only an optional outer `js`/`reset` transport for Agent runtimes. Existing external browser MCP consumers retain their adapter.

```js
var tab = await browser.getTab()
// Read the emitted documentation and initial state before the next cell.
await tab.goto('https://example.com')
await tab.getAXState()
```

`computer.getApp(nameOrId)` returns an application proxy and emits initial AX state. Proxies retain target identity, not native resources. A new run must observe again before acting; stale Computer refs cannot survive an action. The host rechecks permission and ownership for each call, including rebinding. Browser proxies keep their exact page binding despite user selection. `browser.listTabs()` enumerates only the conversation’s pages; `browser.getTab({ tabId })` acquires one and `browser.newTab(url)` creates an independent page. Scope remains the conversation’s browser pages and authorized desktop applications.

Browser actions do not automatically capture AX state. Explicit observations return bounded full trees, so internal snapshots cannot consume a model-facing diff baseline. Computer refs include an observation generation. Screenshot-only observations do not grant element refs. Computer AX output uses `tree.elements` and byte-bounded pages from one captured snapshot. `getAXState({ cursor })` consumes the next page without native recapture, revalidating the task and app lease. Actions, fresh observations and rebinding invalidate cursors; only delivered nodes receive usable refs. Native `tree.truncated` and output pagination remain separate. The JS return retains its display outline, but model output emits only structured nodes to avoid doubling the budget. Initial binding uses a smaller page to leave room for documentation; read one page per cell. Browser and Computer usage instructions are versioned in [Browser API](../../../../resources/skills/cherry-browser/references/api.md) and [Computer API](../../../../resources/skills/cherry-computer/references/api.md), available through `documentation()`. Browser bindings emit their reference on first use. Computer bindings emit a short capability-specific guide with the preview. The preview retains actionable IDs and uses zero-based parent positions within the page. Full element metadata remains available through explicit AX reads.

`app.query` looks beyond the preview. With window support, the app proxy retains a run-scoped handle for the observed window. It shares query, locator, verify and waitFor with explicit windows. Rebinding expires the old handle. Otherwise the host rechecks consent and filters the current captured AX tree, leaving the page cursor untouched. Only delivered matches receive refs. A result limit is distinct from native truncation. Window query output omits native element IDs and bounds while the JS object retains them. `collect(selector)` follows query cursors through the same authorized calls. It returns up to 1,200 read-only rows to JS and rejects incomplete results. App query cursors are independent of AX page cursors. Continuing a query with just its selector and cursor preserves the original page size. Successful dispatch alone carries an unproven commit assessment.

Cherry Studio uses `@cherrystudio/computer-use` 0.4.1 and the matching native package for each build target. The SDK’s `perform()` separates execution from observation. AX reads request `includeScreenshot: false`, skipping native capture rather than discarding an image after capture. Name resolution works for running apps; background launch is supported on macOS and waits for an accessible window. Unsupported launch on other platforms is explicit.

Observation text and images share an ID. Output retains newer complete image groups within four images / 16 MB of base64, explicitly marking omitted older images. Oversized text is reported as incomplete instead of silently sliced; each explicit Browser observation is independent of prior output. Ordinary JS errors retain bindings, while cancellation/crash/reset clears them. Errors preserve code/effect and do not replay actions.

Ordinary chat exposes `automation_repl` and `automation_repl_reset`. Agent runtimes expose the `automation` server's `js` and `reset` tools through their transport adapters. Browser/Computer individual MCP servers are no longer mounted for Agent sessions; Pi gives the REPL direct exposure.

Computer AX reads support `emit: false` for extracting a subset in JS. The host reads this flag from the submitted request, so reusing the options object cannot change whether the kernel echoes the result. The model still receives pagination, truncation, receipts and errors. Explicit output of selected data is allowed. The host serializes desktop input and launches across owners, checks consent again after queueing and keeps approval prompts outside the queue.

The [window API](../../../../resources/skills/cherry-computer/references/windows.md) requires a runtime advertising both window inventory and selection. Each window belongs to its run and app session. Locator polls and writes pass through the same authorization checks. macOS, Windows and X11 request a 500 ms input gap with up to 2 s of waiting. Revoking the grant cancels pending input or launch requests, including during this wait. On X11 without idle detection, the task can still observe running apps but cannot launch apps or send input. Wayland skips the unsupported option. On macOS, pointer activity monitoring and Locked Use require explicit opt-in and available native capabilities. Changing either setting ends current tasks. Subsequent turns can use the updated options unless the user explicitly stopped control. Saved macOS options can be turned off while desktop control is disabled. Locked Use requires separately installed signed components. Window snapshots support local AX delta reconstruction and targeted screenshots. With a matching revision and `materialize: true`, the model sees the delta while JS receives the complete reconstructed view. A missing baseline falls back to a full view. The host checks app authorization before polling activity or searching AX text.

## Context feedback

Each execute/reset result includes `structuredContent.replContext` and an assistant-only `REPL_CONTEXT` text block for transports that forward only content. The renderer omits that block from ordinary output. Screenshot observations, their metadata and image-budget notices are assistant-only; they remain in model-facing tool results without a user-facing count, preview or standalone message block. Ordinary text and capture errors remain visible. Intermediate screenshots therefore do not split tool groups or alter collapse behavior. Execute accepts an optional `title` for the tool card; existing records fall back to the translated default label.

The kernel owns the generation ID and binding inventory; the host adds a cell ID and reports cleared state after process cancellation/failure. Feedback distinguishes cells that never started, started but failed, completed, or were interrupted. `hostCallsStarted` counts attempted bridge calls, not successful actions or rollback guarantees.

Acorn extracts top-level lexical declarations. An execution-entry callback registers them only after declaration instantiation succeeds. QuickJS then supplies readability and primitive type metadata, so a failed initializer leaves an occupied but unreadable binding. Global properties use own-property descriptors; inspection does not read accessors or serialize values. `canRedeclare` for globals means a var-style declaration, not permission to repeat a lexical declaration. Block-local bindings and built-in globals are excluded. The list is bounded to 100 names and 12,000 serialized characters, with explicit truncation.

## Failure boundaries

QuickJS provides the guest language boundary; the utility process provides crash isolation and killable execution, not an OS sandbox. Only validated, allow-listed Browser/Computer host calls cross the boundary. Each call rechecks the active run, owner and capability, intersected with the capabilities granted at run start. Native SDK ownership, snapshot validity, global control settings and sticky user-stop remain enforced by their host services.

Cells have a 60-second execution deadline, excluding time spent waiting for application consent, a 32 MiB QuickJS allocation limit, 64,000-character source limit, 256,000-character bridge payload limit, and bounded text/image output. A timeout, cancel or process failure clears JS state and is reported explicitly. Side effects are never replayed. Unawaited host operations are drained before returning; cancellation closes admission and fences late RPC replies. Normal script errors preserve bindings; the model must observe state before deciding whether another action is appropriate.

No cross-platform desktop acceptance is implied by kernel or protocol checks. Native accessibility, screenshots and user-stop behavior still need real macOS/Windows/Linux acceptance.

## SDK verification

Run `pnpm test:main src/main/services/automation/__tests__/ComputerAutomationSession.test.ts` to exercise the installed SDK with the QuickJS guest and a simulated native transport. The service checks the runtime’s advertised capabilities before exposing window methods.

Development resolves the native package relative to the installed SDK. Packaging checks for an exact version match and copies the runtime into the application resources. Restart Cherry Studio after changing the SDK or runtime. On macOS, check Accessibility and Screen Recording for the actual helper bundle. A successful handshake alone cannot establish either permission.

## Skill delivery and API revisions

Bundled `cherry-browser` and `cherry-computer` skills describe task routing and
recovery. The REPL imports their `references/api.md` files for `documentation()`,
which also returns the common execution rules from `skills/repl.md`. First browser
use includes the common rules. Computer Use defers them until requested. Claude and Pi
filter these app-owned skills using the same capability policy as tool mounting.
User-owned and workspace skills are not rewritten or filtered by these names.

The existing builtin installer compares content hashes as well as app versions and
refreshes the installed copy and mirror. Changed API bootstrap code clears old JS
bindings before execution; the host releases previous leases and clears its document
cache. Installing a new main-process build requires restarting Cherry.

`structuredContent.execution` and the assistant-only `EXECUTION` block preserve up
to 64 recent action receipts/errors with an explicit omitted count. Failures include
operation, known target, code and effect; an observation failure does not erase a
preceding completed action. Kernel failure clears bindings and releases run control.
Unconfirmed cleanup blocks the owner with `CLEANUP_UNCONFIRMED`, including when setup fails before binding an app.
If the SDK disables input for the desktop group, the host closes peer tasks and blocks new tasks until all clients have
finished closing and the user has acknowledged each failed cleanup. After checking the desktop, choose **Allow control again**
on the affected conversation’s **All applications** tray entry. Resetting the REPL or rebinding cannot clear the block.

## Acceptance and remaining scope

Real Claude Sonnet 4.6 runs in Cherry have completed the Browser navigation task
(four cells) and macOS Calculator `5192 → 649` (three cells, two delivered images),
including `typeText` keyboard input. These runs establish the main flow, not all
lifecycle or platform behavior.

Remaining acceptance: user stop, revoked access, target
closure and interrupted native cleanup; output-budget recovery; multi-turn and
per-runtime skill discovery. Windows and Linux GUI behavior needs separate verification.

Tab management beyond the current conversation pane is not implemented: no tab
inventory, explicit selection, creation, closing or cross-browser control. It requires
BrowserSessionService ownership/lifecycle support before new REPL methods or skills
advertise it. The current interface intentionally exposes only `browser.getTab()`. Shell tabs are separate from the conversation browser pane; future tab management must first define how tabs belong to Agent sessions and how that ownership appears in both surfaces.

Cold-start acceptance also exposed and fixed an SDK launch-readiness race: macOS now
waits for an accessible window after LaunchServices completion without activation.
A real-model run from a fully stopped Calculator passed in three cells with one
final screenshot. First-binding API/common documentation matched the bundled files
exactly; installed API copies also matched their source hashes after normal startup.

The model also completed a Wikipedia search-box submission and result screenshot in
four cells with no tool errors. A follow-up Calculator turn first attempted input
without a new observation; the host rejected it with `STALE_SNAPSHOT / effect: none`.
After rebinding, the model observed 649 and reached 650 without clearing or replaying
the earlier calculation. The stale-handle error now recommends observing the retained
handle rather than claiming rebinding is mandatory. This is recovery evidence, not
proof that the model always observes first. Output includes a cell-local observation
sequence and the preceding completed action when available.

Application launch requires SDK installed-identity resolution. Cherry checks the
resolved identity against user stops and active owners before requesting launch;
the SDK verifies that identity before the native effect. If the runtime cannot verify the identity, launch fails closed. Existing running applications remain usable.

Browser navigation keeps caller cancellation across guest replacement and binds
subsequent navigation commands to the new guest. The completed result explicitly
invalidates the old tab handle; the model must reacquire the returned tab ID with `browser.getTab({ tabId: result.tabId })`.

Initial tab observations blocked by a dialog still return the tab handle and dialog
metadata, allowing `handleDialog()` recovery. Result-formatting errors from guest
getters or `toJSON()` retain bindings; cancellation and runtime failure still clear them.


## Client-only app presentation

Computer host dispatch reports actual resolved app identities to the host, separately from
its guest return value. The service retains at most 256 call-to-app associations keyed by
the existing REPL cell ID. `computer_use.get_call_apps` serves this transient display data;
the renderer queries `computer_use.get_app_icon` lazily by stable identity and shares reads
through SWR. Neither icons nor the association list enter tool results, model context or
persisted session metadata. A cell may display several app icons. Evicted/previous-process
calls have no inferred targets. The SDK supplies an independent icon API.
Session details share the icon cache and use stable identity from the live control list.
Claude and Pi Durable can omit MCP annotations; the renderer also recognizes the existing
validated `REPL_CONTEXT` footer in their text-only results.

## Application consent

Computer Use defaults to enabled unless the user stored an explicit disabled setting.
The main-process application boundary requires consent before launch, native control,
content reads or input. The composer shows the resolved application name and stable
identity with Always, Approve for session and Reject. Always saves the stable identity
in Preference; session consent stays in main-process memory across turns and REPL
resets until the conversation controller closes or the app exits. Reject refuses the
current request without adding a permanent deny rule.

The live Agent permission mode controls bypass: `bypassPermissions` skips consent
without creating a grant. Assistant topics use ordinary application consent. Both
paths retain explicit disablement, user stops, native permissions and application
ownership. Each target in a multi-application cell is checked independently, including
cached AX pages and existing handles. Computer Use settings can revoke saved grants.

Pending application requests use the shared approval registry with `application`
presentation and window-bound `computer_use.get_approvals` /
`computer_use.respond_approval` IPC. They are transient composer requests, not tool
results or replayable message history; generic tool approval cannot answer them.
Cancellation retires the request and prevents late decisions from saving a grant.
