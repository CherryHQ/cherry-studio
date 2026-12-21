# Computer automation

Bind a known application directly: `var app = await computer.getApp('Calculator')`. This emits a short guide and an initial AX preview. Request the full reference with `await computer.documentation()`. `computer.listApps()` returns `{ apps, capabilities }` for discovery; print it when the target is unknown or ambiguous. Do not enumerate just to resolve a known app name.

The SDK resolves running applications by name/ID. With the new SDK/native runtime, macOS also resolves bundle IDs and paths and can launch an installed app without activation. Windows/Linux currently require running applications. An older SDK explicitly reports that launch is unavailable; do not use a terminal to bypass that limit.

## Locate controls before paging

Preview elements keep their actionable `id`. A `parentIndex` points into the same zero-based array. Use `app.getAXState()` for bounds and full parent references. The preview includes `controlRoles`, up to 12 roles with non-scroll actions ordered by ascending frequency across the capture. An omitted role can still be present. Use `await app.query({role: 'AXTextField'})` to find fields outside the preview. Selectors match role, name, value and action exactly. The result contains `matches`, `matchCount` and `incomplete`. Check all three. Results describe the captured UI. An application's records may extend beyond it. For local processing pass a second argument such as `{limit: 10, emit: false}` and print only the fields needed.

- When `app.locator` is available, query, locator, verify and waitFor use the window observed at binding, even if another becomes active. Query IDs are evidence only. Use a unique locator to act. See the window reference for pagination and verification. Bind again on a new run. App-level AX reads and ref methods still follow the application and can observe a different window.
- Otherwise the query filters the last app AX capture, including undisplayed pages, without advancing its cursor. Limit defaults to 20 with a maximum of 100 and a 16,000 byte match budget. Check `limited` and `returned`. Pass the same selector with `{cursor: result.nextCursor}` to continue a limited result. Another query replaces this cursor. If no cursor is available, narrow the capture. Only a returned `ref` can target a query match. Use `app.setValue(match.ref, value)` only for a unique editable match. After any action, refresh with `await app.getAXState({emit:false})` before querying again.

For a calculation use `app.collect(selector)` with the observed role. It follows query cursors within one capture, checks coverage and returns an array of `{role, name, value?}` without actionable refs. It suppresses the array in automatic output, including direct cell completion. Return the computed answer in the same cell.

```js
var rows = await app.collect({role: 'AXRow'})
rows.filter(row => row.name.includes('Review')).length
```

The call fails on an incomplete capture, missing pages or more than 1,200 matches. Inspect the coverage of `app.query` before retrying. A complete capture can still omit offscreen records. Use record identifiers in the UI text for deduplication.

Successful input receipts retain `status: 'completed'` and report `dispatched: true`. With no separate evidence, `assessment.outcome` is `unverifiable` and `assessment.commit` is `unproven`. Verify the intended change before reporting success. Stop and re-observe after any uncertain input.

## API

```ts
interface AXOptions { maxTreeNodes?: number; maxTreeDepth?: number; textLimit?: number }
interface CaptureOptions { format?: 'png' | 'jpeg' | 'webp'; maxDimension?: number; jpegQuality?: number }
interface AXElement {
  id: string
  parentId?: string
  role: string
  name: string
  value?: string
  actions: string[]
  secondaryActions: { id: string; label: string }[]
}
interface AXState {
  id: string
  target: string
  app: object
  window: object
  inputChannel: { kind: 'accessibility' | 'page'; page?: string; reason?: object }
  text?: string
  tree: { status: 'available'; elements: AXElement[]; truncated: ('nodes' | 'depth' | 'text')[] }
      | { status: 'unavailable'; reason: object }
  page?: { offset: number; returned: number; total: number; nextCursor?: string }
}
interface App {
  getAXState(options?: (AXOptions | { cursor: string }) & { emit?: boolean }): Promise<AXState>
  getScreenshot(options?: CaptureOptions): Promise<{ id: string; target: string; inputChannel: AXState['inputChannel']; screenshot: object }>
  getAXStateAndScreenshot(options?: AXOptions & { screenshot?: CaptureOptions }): Promise<AXState & { screenshot: object }>
  click(ref: string, options?: {button?: 'left' | 'middle' | 'right'; count?: 1 | 2 | 3}): Promise<{ status: 'completed' }>
  clickAt(x: number, y: number, options?: {button?: 'left' | 'middle' | 'right'; count?: 1 | 2 | 3}): Promise<{ status: 'completed' }>
  drag(from: { x: number; y: number }, to: { x: number; y: number }): Promise<{ status: 'completed' }>
  typeText(text: string): Promise<{ status: 'completed' }>
  pressKey(key: string): Promise<{ status: 'completed' }>
  setValue(ref: string, value: string): Promise<{ status: 'completed' }>
  scroll(direction: 'up' | 'down' | 'left' | 'right', pages: number, ref?: string): Promise<{ status: 'completed' }>
  performSecondaryAction(ref: string, actionId: string): Promise<{ status: 'completed' }>
}
```

On macOS with the window SDK, screenshot options allow a maximum dimension of 1–16384 pixels and JPEG quality of 0–1. Omit them on other runtimes.

Every app observation includes `inputChannel`, including screenshot observations and cached AX pages. `kind: 'page'` means text and keys target a Chrome DevTools Protocol page; `page` identifies its title. `kind: 'accessibility'` means platform accessibility/native window input. When input is unavailable, `reason` explains the restriction. Read this metadata before typing; the runtime selects the channel during observation.

Observation methods automatically emit structured state and/or images, linked by an observation ID; do not print the same observation again. Use `tree.elements` for extraction and each element's complete `id` as its action ref. `parentId` may refer to a node on another page. `text` remains a human-readable outline in the JS return value, but is not a parsing format and is not emitted alongside the structured nodes. Do not regex, split or otherwise parse that outline; names/values can contain quotes, newlines and `actions=`. Do not invent `.data`, `.outline` or `.snapshotId` fields. A screenshot-only observation does not supply element refs. `screenshot.status` and `tree.status` describe availability independently; permission failure is not an empty application.

For selective extraction, use `var page = await app.getAXState({emit: false})` and return the fields you need, for example `page.tree.elements.map(e => e.role)` after checking availability. This hides the automatic body and direct completion echo. Explicitly printed fields remain visible. Pagination, truncation, failures and action receipts remain visible. You can also pass `emit: false` with a cursor.

AX defaults to 400 nodes, depth 64 and 200 characters per text value. Output is paged at complete node boundaries using a serialized UTF-8 byte budget. Initial binding reserves extra room for documentation. `page.offset` is zero-based, `returned` is this page's node count, and `total` counts nodes captured in this snapshot. A `page.nextCursor` means more captured nodes remain: call `getAXState({ cursor })` in the **next cell**, optionally with `emit: false`. It reads the same captured snapshot, without observing the app again. Read one page per cell; do not loop over pages or print the full accumulated tree in one cell. Cursors are consumed once and expire after any action, fresh observation, rebind or new run. Page IDs and refs remain stable within the snapshot; continuation pages do not repeat its screenshot.

Pagination is separate from native truncation: reaching the last page does not clear `tree.truncated`. If it lists `nodes`, `depth` or `text`, the native capture is still incomplete. Inspect the relevant UI region or request a larger capture (up to 1200 nodes and 2000 characters per text value). If a single node exceeds a page's budget, the host returns an explicit error; retry with a smaller `textLimit` or use a screenshot.

For extraction, first capture into `var state = await app.getAXState()`. After checking `state.tree.status === 'available'`, use fields directly, for example:

```js
var matches = state.tree.elements.filter(e => e.role === 'AXStaticText');
console.log(matches.slice(0, 5).map(e => ({ name: e.name, value: e.value })));
```

Zero matches means only that this filter found nothing **on this page**. Check roles and `page.nextCursor`; continue with `state = await app.getAXState({ cursor: state.page.nextCursor })` in a new cell when a cursor exists. Check native truncation before concluding content is absent. Do not keep rewriting a failed text parser or treat omitted/unavailable output as an empty page.

## Workflow

Perform one or more already-determined actions, then observe before deciding the next step. Prefer AX-based input. Coordinates require a fresh screenshot and use its image pixels. Every action invalidates element/coordinate refs and page cursors. Keyboard operations can continue targeting the same app/window; clicking another element requires a fresh AX observation. App methods validate ownership and target freshness on the host.

`typeText` uses the observed input channel. With the accessibility channel on macOS, it sends keyboard text to the bound application; it also works for keyboard-driven controls such as calculators without an editable AX field. It does not set the AX value or activate another application. Use `setValue` when explicitly replacing an editable control's value. Newlines send Return and may submit a form. Other platforms retain their native input restrictions and report unsupported input explicitly.

To open a context menu, use `await app.click(ref, {button: 'right'})`. For a dropdown, use a left click. Read the new AX state before choosing a menu item. Check its role, label, parent and window. If items are ambiguous, inspect them before clicking. Verify the selected value after the menu closes.

For a drag, obtain a fresh screenshot and use the source and destination in that screenshot’s pixels. A completed dispatch can leave the target unchanged. Check the resulting value or drop location before proceeding.

A text role alone does not imply editability. Use `setValue` only when the observed
node's `actions` includes it. Some browser address bars expose a read-only display
field: click its ref, observe again, then use the new editable field's ref. Check
its value before pressing Return and verify the destination afterward. Do not reuse
the display field's ref or infer navigation from a completed input receipt.

For a calculator supporting keyboard input, after locating its clear button and storing the ref in `clearRef`:

```js
await app.click(clearRef);
await app.typeText('128*37+456');
await app.pressKey('Return');
await app.getAXState();
```

If AX lacks sufficient information, request a screenshot instead of guessing. Completed input does not prove task success. A fresh final observation must support the answer. Never repeat `=` or another mutating action because an old screenshot appears unchanged. Output marked OMITTED is not visible evidence.

Reuse the app object across cells. At the start of a new turn call its observation method before acting. A stopped app/task requires the user's control setting to be restored; rebinding/reset cannot restore authorization. On a failed or uncertain action, stop and observe; never replay earlier actions. `typeText` newlines may submit forms. Key syntax includes `Return`, `Escape`, `cmd+a`; keys target the application, not global shortcuts. Use `computer.documentation()` after context loss.
