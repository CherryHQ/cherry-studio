# Browser session engine

`BrowserSessionService` owns the registry and the debugger leases used by browser
consumers. Resolve it through `application.get('BrowserSessionService')`.

- `managed` guests are engine-created tabs. Their controller supplies the close
  callback. A five-minute idle sweep and per-owner/global budgets reclaim
  temporary tabs; retained tabs are protected according to their retention mark.
- `borrowed` guests belong to the user or another feature. Releasing the last
  lease detaches the debugger; the engine never closes or freezes these pages.
- Ownership is fixed when a guest enters the registry. Every acquisition needs a
  matching release. The service releases all resources on stop.

Controllers and guests are dynamic children of the lifecycle service. Server
and controller shutdown share a completion promise across repeated calls;
disconnected servers remain tracked until cleanup and active tool handlers settle.
Service shutdown awaits these children before releasing remaining guest leases.

`GuestSession` is the only debugger owner inside this module. It shares concurrent
initialization, bounds commands, interrupts blocked requests when dialogs open,
and rejects commands outside the CDP allow-list. External debugger attachments
are left alone. `send()` infers method-specific inputs and results from the official
`devtools-protocol` types, restricted to the runtime allow-list. Parameterless commands
can omit their arguments; pass `undefined` to provide command options. Protocol types
describe the response envelope, not arbitrary JavaScript values returned by a page.
Consumed events likewise use the official `ProtocolMapping.Events` discriminated union;
unhandled events and child debugger sessions do not enter the main-frame event stream.

Actions and snapshots use separate `async-mutex` locks so an action can capture a
snapshot without locking itself out. Synchronous guest disposal cancels queued
work and interrupts pending commands; it does not await arbitrary running callbacks
or promise that Chromium has cancelled an already-dispatched command.
Native WebMCP retains the debugger for bounded invocation acknowledgements and cancellation
before detaching; `settleWebTools()` awaits this cleanup, including IDs returned after disposal.
Acquisition waits for the previous session on the same guest to finish cleanup, then rechecks
service and guest availability before sharing or creating a session.

Snapshots combine main-frame AX and DOM data. References remain stable within a
live document and are never reused during a session, including after navigation
or debugger detachment. Navigation during capture discards the result. Large AX
trees omit DOM capture and all control values. Output is capped at 40,000
characters and includes an untrusted-data notice. Scoped snapshots do not change
the full-page diff baseline.

Element actions check that a resolved node is still connected before performing effects.
If it is gone, `recoverRef()` makes one main-document AX query using the full role/name
recorded during observation. Recovery requires uniqueness both then and now. Ambiguous,
unnamed, cross-document or already-referenced replacement targets remain `stale_ref`.
The synchronous `resolveRef()` lookup stays side-effect-free; failed actions are never replayed.

`find()` queries exact accessible role/name and returns at most 100 refs, including offscreen
elements, without replacing the snapshot diff baseline. Managed queries use the same focus
emulation as actions to let hidden-page AX updates complete. Managed sessions record console output,
uncaught exceptions and network request summaries in owned `BrowserInspection` buffers.
Each buffer holds 200 entries; page text fields cap at 2,000 characters and returned entry arrays
at 40,000 serialized characters. Navigation preserves recent history; detach/disposal clears it.
Reads can clear matching console levels or all requests without affecting network settling.
Request headers, bodies and console remote-object handles are never retained in these buffers.

Annotation capture preserves the existing isolated-world selector resolution,
Shadow DOM traversal, request budgets, cancellation, and form-value suppression.

The MCP adapter and input tools live in `mcp/` and `actions/`. The builtin factory calls
`BrowserSessionService.createMcpEndpoint()`, which builds a v2 `McpServer`; the automation REPL
drives pane controllers through `createControl()`. The factory has no direct feature import.
See [Browser MCP server](./mcp/README.md) for tools, outputs and ownership limits.

`AgentBrowserRegistry` binds verified renderer guests to their actual Agent Sessions. Pane MCP
controllers borrow those guests and share actions with the standalone controller. Browser settings
controls Agent access; bindings and manual browsing survive control-off. The Agent built-in tool catalog
exposes a browser group opt-out. Old browser MCP bindings are excluded from the Agent server set;
The persistent Browser control switch grants all known browser tools without per-action approval.
Agent control and opening website links in the built-in browser default to enabled; saved choices
remain unchanged. Configure both in Settings → Browser.
Runtime gates and queued dispatch recheck the switch, so turning it off revokes Agent access. Ordinary pages use
`persist:agent-browser` and permit public/LAN/loopback HTTP(S); preview/artifact profiles stay separate.
The session service owns ordinary guests' popup handlers across all host windows. HTTP(S) popup
links create a page in the bound guest’s conversation or open a standalone browser tab. Background-tab requests preserve the current conversation page selection. Agent attachment and
control revocation do not replace this handler; shutdown removes the routing along with history tracking.
History is SQLite-backed through `BrowserHistoryService`. The session service tracks ordinary webview
lifetimes independently of Agent bindings; history entries reopen in browser tabs sharing the same partition. Import readers live in `import/` and
run as tracked, cancellable operations of this lifecycle service. Cookie decryption uses per-import
keys from macOS Keychain, Windows current-user DPAPI or Linux Secret Service/KWallet. Helpers are
bounded, cancelled and awaited; keys are not persisted. Windows app-bound cookies and partitioned
cookies remain unsupported, with per-reason counts. See the
[import support matrix](../../../../docs/dev/references/ai/browser-use-implementation.md#127-delivered-import-support-and-validation).
`list_web_tools` / `call_web_tool` use native CDP WebMCP in managed and Agent-bound guests.
`GuestSession` owns the memory-only `WebMcpTools` registry; document changes invalidate tool IDs.
Invocation results and metadata are untrusted, input schemas use the MCP SDK validator, and
cancellation/cleanup are bounded. Main-document imperative tools are supported; declarative forms
are listed as unsupported. Uploads and retained-tab freezing remain follow-ups.

Debugger initialization is shared by its waiting callers. When the last caller aborts or
times out, initialization stops and detaches; cancellation by one caller leaves other
callers running. Annotation captures reuse their document's isolated context and drop
it on navigation, context destruction or detach. Snapshot link destinations use the
same credential/data-URL sanitization as page URLs. Same-document navigation preserves
the document identity and refs.

New and imported history URLs retain ordinary anchors and hash-route paths, but discard
fragment parameters regardless of their names. Fragments whose percent-decoded form contains
parameter delimiters are discarded, with at most eight decoding passes. Safe encoded anchors
and paths retain their original encoding. Reopening history does not restore filters or
search state encoded in those parameters. Query-string redaction remains key-based.

History browsing uses a descending `(visitedAt, id)` cursor and a grouped virtual list, so
loading older visits preserves date groups and bounds rendered rows. Offset queries remain
available for address-bar suggestions. Actual page favicons are captured into the main persist
cache (256 origins; PNG up to 32 px or a bounded ICO), separately from the history database.
Navigation/disposal aborts captures;
`BrowserSessionService` also cancels and awaits them on shutdown. Chromium `Favicons` and
Firefox `favicons.sqlite` imports populate the same cache for up to 256 recent history origins.
History rendering reads local data URLs, never a third-party favicon service. Clearing history
also clears these cached images; uncached or failed images fall back to the globe icon.

Explicit `file://` HTML entries, including address-bar and Agent opens, use the isolated
`agent-html-artifact` profile. They can execute page scripts and load relative resources
within the opened file's directory. Opening a different file establishes a fresh guest
and directory authorization. Ordinary HTTP(S) guests cannot navigate into local files;
the artifact policy also rejects directory escapes and symlink escapes.

Agent pointer actions publish a host-rendered cursor through the binding-owned `BrowserCursor`.
Only a presented, focused host waits for arrival, bounded by 250 ms and the action deadline.
Owner/tab/document/sequence checks reject unrelated acknowledgements; cancellation, navigation and
binding disposal invalidate pending input. Actions re-resolve their element after the visual wait,
and clicks check for layout changes caused by real hover before pressing. Mouse input uses CDP;
the overlay never intercepts user input or appears in guest screenshots. Matching runtime output
boundaries and controller release hide the cursor without closing the borrowed page. Renderer motion
uses a host PNG and eight response/damping springs in one requestAnimationFrame loop. Short moves
scoot along their travel axis; long moves follow a cubic Bezier curve with distance-scaled response.
Position convergence acknowledges arrival independently of decorative settling. A delayed, bounded
thinking sway ends with a spring fade, then the loop stops. Reduced motion skips movement and sway;
blur, inactive presentation, navigation and unmount cancel animation immediately. Explicit visibility tools remain deferred under [#20335](https://github.com/CherryHQ/cherry-studio/issues/20335).
Agent guests are owned by a stable renderer runtime outside page Activity boundaries. Pane visibility
only supplies an anchor; it does not attach or detach control. Guest creation and pane presentation
use separate IPC events. Per-tool execution leases temporarily disable background throttling and
restore its previous value after the last execution. Webview screenshots retain a native frame
subscription for the bounded CDP command, releasing it on completion, cancellation or timeout.

Conversation panes retain multiple independent pages. The renderer runtime owns their ordered collection,
selection and guests; main verifies each stable `pageId` and issues a fresh binding `tabId` on attachment.
Switching pages changes only presentation anchors. Agent handles retain their exact target independently
of user selection, and closing a page revokes only that binding. Page collection restoration after restart
is not provided. See the [session-browser Spec](../../../../.agents/notes/proposed/feature/2026-11-14-session-browser-tabs.md).

Borrowed keyboard/text input requests focus once against the current conversation
owner and exact guest binding. A visible pane receives DOM focus; an inert retained
pane acknowledges `background` without being revealed. Both acknowledgements admit
input through that guest's `webContents.sendInputEvent`, regardless of host DOM or
OS foreground focus. Text uses `keyDown`, `char` and `keyUp` per Unicode code point;
CRLF is normalized to LF, and text newlines use only `char '\r'`, never Enter
key-down/key-up. A single-line target rejects multiline text with `not_found` before any mutation. Chords use
key-down, optional character and key-up events. Clearing selects the contents
in-page, rechecks the target and sends `Backspace`. Inputs without a selection API
(such as email and number) instead clear their value in-page and dispatch bubbling
`input`, then `change`, before read-back verification. The platform select-all chord
(`Meta+a` on macOS, `Control+a` elsewhere) selects the active editable's contents
in-page and still delivers key events. An unsupported active target returns
`not_found`. Managed keyboard input uses CDP.
The borrowed controller supplies the focus request and route assertion through
`BrowserActionOptions`; it verifies the binding and live guest. Keyboard actions
check the resolved target's editing focus, including shadow roots and editing hosts.
The session input transport checks cancellation, deadlines, dialogs and availability.
Target focus loss returns `input_not_focused`; failed renderer focus preparation returns
`input_unavailable`. Ref invalidation, cancellation and deadlines also stop input.
Keys are released even after cancellation, timeout or route/ref invalidation, with
a separate one-second deadline; only guest destruction skips release. Typing reads
back the value. CDP retries a mismatch once; borrowed input fails without replay.
Inspect the page before retrying a failed action; earlier input may already have
been applied. All MCP interactions use focus emulation; borrowed keyboard tools
use direct guest delivery through the session input transport.

For `type`, `submit: true` is the only path that sends Enter. Borrowed input
delivers the Enter key event to the bound
guest regardless of host focus: `keyDown Enter`, `char '\r'`, then `keyUp Enter`.
Page `keydown` handlers receive it and textareas insert a line break. Forms with a
submit button can submit implicitly. Forms without one can do so only if they
contain at most one text-like input. The page's own `keydown` handling decides the rest.
