# Agent Note: Forms, actions and on-demand reads in plugin slots

Status: implemented

English | [中文](2026-12-31-plugin-slot-interactions.zh.md)

## Problem

A developer wants to see the comparison base and size of a change, inspect the diff and ask for a commit message. A file picker and a second commit form crowd Overview and duplicate the native diff viewer. Comparing a branch can include earlier commits. Only local changes belong in a new commit. A badge alone needs neither a comparison nor a model call.

## Baseline

The renderer could resolve form values, but the slot adapter only forwarded actions. Every action needed a page to navigate to. The Server could not distinguish a sidebar badge from an open summary. Git kept a separate native file picker and commit form in Overview.

## Bounded context and domain model

A **slot** is a host placement. A **reading** is the Server's snapshot for one scope and the union of live placements. Its **revision** identifies the data and actions published together. A **mount** owns one slot's interactive view. One revision can produce many local **frames**. A **draft** belongs to a mount and a business target. It can survive a new reading of that target without carrying an old action forward.

| Gesture | Owner | Effect |
| --- | --- | --- |
| Edit, select or filter | Worker and native control | Update the current view locally |
| Choose Commit or Commit and push | Git Server and host quick model | Generate an editable suggestion for local changes |
| Confirm the reviewed action | Git Server | Recheck the checkout and execute once |
| Inspect changes | Host | Focus the registered diff source and the exact comparison shown |
| Open a pull request | Host navigation | Select a page target and open the plugin panel |

## Ownership and boundaries

[GenUI content](2026-12-28-gen-ui-content-protocol.md) and [layout](2026-12-30-gen-ui-layout-composition.md) describe renderable data. The renderer owns native controls, focus, keyboard input, accessibility and the last displayed values. A [live view](2026-12-27-gen-ui-live-views.md) owns React state and composition. Within slots, only approved [Workers](2026-12-27-plugin-slot-web-worker.md) run plugin UI code.

The Server publishes the fallback, display props and permitted actions. Main owns the private bindings, authority checks and lifetime of each [publication](2026-12-27-plugin-ui-surfaces.md). [Host extensions](2026-12-28-plugin-host-extensions.md) still own placement, visibility, ordering and surrounding controls. The [diff viewer](2026-12-15-host-diff-surface.md) and workspace wizard remain native.

[Overview](../../../../src/renderer/components/plugins/AgentOverviewSlots.tsx) hosts both headers and summaries. A summary can use `summaryInline` to present a row with an optional hint. The [host layout proposal](../../proposed/architecture/2026-12-31-gen-ui-slot-layout.md) addresses how controls fit a mount. Slot demand, action ownership and field delivery remain here.

## Invariants

- One gesture has one destination. A local handler cannot accompany `actionRef`. Chat `message`, saved documents and model tools gain no plugin effects. An incoming Worker frame cannot trigger an operation.
- Only a page selection needs a panel. A command or native host action works without `panel`, `readPage` or `apps/index.html`. A commit must neither depend on nor trigger page navigation.
- The Server fallback binds the exact button ID, accessible label, visible facts and opaque reference within a slot. A Worker may narrow availability. It cannot substitute a target, add a field to a submission, change an approved choice or enable a forbidden operation.
- Edits never query the Server. A refresh can replace available actions without changing the target of an existing draft. A click uses the effective values the user reviewed, including untouched defaults and explicit empty values.
- For a Git commit, the model can only suggest text. The user can inspect, replace or cancel the draft. The comparison, prompt, output and Worker grant confer no authority to run Git. No Agent turn or tool is involved.

## Lifecycle, failure, and recovery

```mermaid
flowchart TD
  S[Mounted slots] -->|union of demand| R[Server read via ctx.query]
  R -->|fallback and approved props| V[Host renders current revision]
  S -->|Available space| V
  V -->|local change or click| W[Worker React state]
  W -->|validated frame| V
  V -->|user activates a bound control| M{Main validates reference and scope}
  M -->|command and resolved fields| C[Server operation]
  C -->|invalidate affected queries| R
  M -->|inspect| D[Focus matching native diff]
  M -->|commit action| A[Open editable confirmation]
  A -->|explicit generation request| Q[Git Server uses the quick text model]
  Q -->|suggestion or manual fallback| A
  A -->|user confirms| T{Check live checkout and changes}
  T -->|match| C
  T -->|stale| X
  M -->|page selection| P[Open plugin panel]
  M -->|invalid or stale| X[Reject without effect]
```

Keep the displayed revision usable while a replacement loads. Install a validated snapshot and its bindings atomically. Discard superseded reads and frame events. If the latest read fails, retire its bindings and leave retained content read-only until recovery. If the Worker times out, fails validation or loses approval, retire its handlers. Render the approved static form with the same validated commands. Preserve compatible edits and make changed targets require review. Never submit on recovery.

Main rejects duplicate submissions while a command is pending. The host keeps the form locked across refreshes and reports progress to that mount, even if the Worker falls back. Check current authority after asynchronous preparation and before the effect. Refreshing data cannot cancel a write that has started. On success, clear the submitted draft. On a definite failure, keep it and show a localized error. If the outcome is unknown, reconcile against the Server before offering another write. A completed commit followed by a failed push clears the submitted draft and shows the revision and push failure. Retry offers only the push.

Release pending reads, subscriptions and handlers on scope loss. Abort cancellable work on teardown. An operation that already wrote must still invalidate its data. Suppress stale UI results after account change, plugin replacement, revocation or disposal. Never apply a result to a different mount or replay a gesture.

## Falsifiable assumptions and revisit conditions

Count reads when a second consumer mounts and when the summary closes. A duplicate mount should add no work. If input lags, measure frame cost and edit latency. If a large checkout increases the summary document size, check that only totals cross the boundary.

## Alternatives considered

Forwarding `onValuesChange` directly loses untouched defaults. Requiring a hidden page for a commit adds a guest lifetime to a local form. Giving Workers an RPC client would let them choose operations and targets independently of the displayed controls. A separate VCS renderer, Remote DOM or a new expression language would duplicate capabilities already provided by React, GenUI and the host.

A per-file commit form would require paging, selection reconciliation and path authority across revisions. The diff viewer already handles inspection. A model tool or Agent conversation would add a second interaction and permission path for a text suggestion. A direct provider client in Git would expose credentials and bypass host model preferences.

## Decision

### Resolve the action before choosing a destination

Generalize `plugin.surface.select` to a single typed `plugin.surface.invoke` through IpcApi. Extend the [existing contract](../../../../src/shared/utils/pluginSurfaces.ts) at publication time. Use a discriminated union for page, host and command bindings. Normalize an existing route binding to the page case at publication. Keep targets, validators and executable callbacks in main, separate from the serialized snapshot. Send only display data, references and the input constraints needed by the renderer. The Worker receives no IPC client, function handle or operation name to dispatch.

| Binding in main | Inputs from the view | Result |
| --- | --- | --- |
| Page | Exact reference | The existing `{ ref, route, target }` binding selects a token. Only this path can call `rememberSelection` and open the panel. The most recent navigation wins. |
| Host | Exact reference | Return a closed, typed request to focus a registered diff scope or start an available version control action. Recheck the originating session before either interaction. |
| Command | Exact reference and allowed fields | The Server validates input and runs the bound operation with cancellation. Return a bounded outcome for the originating form. No selection token is created. |

The renderer admits only a real activation of the displayed, enabled control. Main derives the window from the sender and checks plugin generation, account lifetime, scope, instance, revision, slot, reference, grants and resource ownership. Preserve any required host confirmation. Reject mixed effects, missing or duplicate bindings and stale submissions before execution. Never accept a caller-supplied method, branch, path or URL as authority. Keep fixed header routes, launchpad and WebView approvals on their existing paths.

### Let the Worker control fields

The Worker can use ordinary React state for an editable plugin form. The Server provides the reference and label. Git's compact summary needs no editable fields.

```tsx
function RenameForm({ renameRef, label, fieldLabel, initialValue, pending }: Props) {
  const [name, setName] = useState(initialValue)
  return (
    <ui.Stack>
      <ui.Input id="name" name="name" label={fieldLabel} value={name} onChange={setName} />
      <ui.Button id="rename" label={label} actionRef={renameRef} disabled={pending || !name.trim()} />
    </ui.Stack>
  )
}
```

Support typed `value` and `onChange(value)` for `Input`, `Select`, `RadioGroup` and `CheckboxGroup`. Keep multi-select values as arrays. Give a single checkbox its own accessible name beside an independent control. Use the same host control and field validation in the fallback. The host enforces pending and unavailable states in both modes. A live `disabled` prop may only restrict the control further. No closure enters a portable document.

Connect `onValuesChange` in the slot adapter and identify the changed field at the native edit. Send only its typed value to an opted-in Worker handler. A local filter may depend on React state alone. For command fields, the renderer retains the actual user edits across fallback and frame changes. A Worker echo cannot overwrite that record. Keep the handler table scoped by mount, revision and frame. Preserve native focus, caret and composition. While a frame is pending, retain the latest edit per field, ignore stale echoes and deliver it to the next matching handler. Never retarget a click. During composition or an unacknowledged edit, block submission until the control and displayed frame agree.

On activation, resolve the current document with `resolveGenUiForm`, then take only the binding's declared fields. Match their IDs, names, kinds, choices and defaults to the approved form. Reject missing required values, invalid sizes, hidden substitutions and unknown selections. Table filters stay local. Main validates the submission against the issued choices and the Server checks the live target. Use an opaque form identity stable across reads of the same target. On a target change, retire the old identity even if the field names match. A successful submission resets only that form in both the Worker and renderer.

### Read only what mounted slots need

Keep one `SurfaceViews` source per window, activation, session, workspace ID and path, environment and locale. Count subscriptions by `badge`, `summary` and dynamic `header`. Pass their union through `plugin.surface.read` and `SurfaceReader`. Demand is a host observation, separate from query identity and authorization. Derive it before content arrives, so an empty summary can later become visible. A second subscriber to the same slot reuses the current reading.

Coalesce changes to the union. Grow demand with one updated reading, drop unused bindings and observers on shrink, and ignore replies for an obsolete set. Release the source on last unsubscribe. A collapsed summary can request the totals it displays. A badge alone never requests status, a base ref or files. Start the Worker only for a mounted body.

The [Git reader](../../../../plugins/vcs/src/server/changesReader.ts) follows the [Server query contract](2026-12-30-github-server-queries.md). It subscribes before reading and shares concurrent work by checkout and projection. The base depends on the session. The working tree and the comparison have separate keys. A mutation invalidates the checkout before notifying observers, including on partial success. A later focus rechecks external edits. Clearing disposable data preserves `ctx.storage`.

### Present one changes row and review a suggested message

The [Git package](../../../../plugins/vcs/src/server/changesSummary.tsx) publishes one inline `git-changes` summary in place of `versionControl.summary` and the separate quick actions block. Keep its saved order and visibility. Display the localized label, comparison base, additions, deletions and an overflow menu. Hover or keyboard focus reveals totals for code, tests, documentation and remaining files. Every path contributes once. Open the exact same native diff on activation. Use the working tree when no comparison is available. A clean checkout can still have a comparison or outgoing commits.

Keep the full file list in the Server. Send only bounded display data and action references. Native controls provide hover, focus, the menu and an editable confirmation dialog. Never ask for a path selection, package a page or require a Worker for this row. The [Git action checks](../../../../plugins/vcs/src/server/actions.ts) own availability, target validation, pull, push, commit and partial success. Confirm a commit against all current local changes only. Reject an empty message, changed target or stale review. Keep pull and push independent of generation. The hint names its trigger by action reference. Only the diff button anchors the hint. The gap and the menu stay outside its hit area.

Choosing a commit action starts one suggestion. The Git package provides a default prompt in its settings and a bounded description of the working changes. The Server calls `ctx.model.generateText` with the quick slot. Require the signed `model.generate` capability and an active grant. Main resolves the host quick model with the standard default fallback, performs a cancellable text-only utility request and returns text without exposing provider identity or secrets. No background calls, Agent turns, tool calls or automatic retries. A denied grant, absent model or failed request leaves manual editing available. Ignore late output after an edit, dismissal, checkout change or revocation. Generation never commits or pushes. Confirming runs the reviewed operation once. The prompt includes relative paths, change kinds and counts. File contents and absolute paths stay local.

### Host models

Official Servers use `ctx.model`. The host resolves preferences, makes requests and holds credentials. Slots, Workers and pages receive only the output the plugin chooses to display. Consent is separate for text and images.

- `model.generate` grants `generateText({ model, prompt, system?, signal? })`. The `default` slot uses the default chat model. The `quick` slot uses the quick model and falls back to default chat when unset. Git requests only this grant and selects `quick`.
- `model.image.generate` grants `generateImage({ prompt, signal? })` using only the default painting model. There is no fallback to a chat model. Return a bounded list of images with `mimeType` and `base64`. The host can reclaim temporary files and exposes no paths, file read operation or credentials.

Allow one in-flight generation per activation. Accept only the designated slots and bounded text input. Report an unavailable model or provider failure with a stable code. Cancellation, deactivation and revocation abort the request. Restoring a grant cannot revive an old reply. Generation creates no Agent turn or tool call.

## Compatibility and migration

Ship matching host and SDK contracts under the [existing compatibility policy](2026-12-29-official-plugin-online-updates.md). Check support before loading a new package. Do not infer capabilities from an unreleased working-tree version or add a second compatibility dispatcher. Keep existing click-only views, route bindings, chat documents and saved selections valid.

Branch selection, project settings, worktree provisioning, cloning and the native diff viewer retain their existing controls. Publish a new extension schema before distributing a package declaring model access. Existing packages remain valid without that grant.

## Consequences

A comparison can include already committed history. Keep it distinct from the local context sent for a suggestion. Minimize submitted metadata, keep generation explicit, and let the user review the final message. Never infer that an interrupted write failed.

## Verification

- AC1 — `SurfaceCommands.test.ts` runs a command and opens a registered diff without a panel. `SurfacePublication.test.ts` rejects an unbacked route.
- AC2 — `SurfaceCommands.test.ts` and `SurfacePublication.test.ts` reject foreign owners, stale revisions, mismatched slots, changed identity and revoked permission during preparation. `PluginSurfaceWorker.test.tsx` rejects forged frames.
- AC3 — The packaged Electron trial opens PR 42 and restores it after a reorder. `SurfacePublication.test.ts` verifies latest selection wins. The Git trial opens a native diff and commits without a page.
- AC4 — `PluginSurfaceWorker.test.tsx` exercises delayed typing, composition, multi-selection, focus, stale handlers, relabeling and mixed effects. Edits issue no Server calls.
- AC5 — The renderer and main tests cover defaults, explicit clears, required fields, size limits, unrelated inputs and forged choices. GenUI renderer and chat tests keep message submission independent.
- AC6 — `PluginSurfaceWorker.test.tsx` checks double clicks, pending refresh, crash, revocation, remount, stale feedback and overlapping recovery reads. A failed read blocks the next action until recovery.
- AC7 — `PluginSurface.test.tsx` and `refs.test.ts` check demand changes, duplicate mounts and removal during a read. A badge starts zero Git projections. Concurrent summaries share one status and one file read.
- AC8 — Two packaged windows observe a commit. The second retains its unsent text. Query tests cover invalidation during the initial read, isolation between checkouts and retention of review links after cache clearing.
- AC9 — The packaged trial verifies a single localized row with saved order and visibility. No Worker or WebView is required.
- AC10 — Pointer and keyboard checks cover the breakdown, menu boundary and native diff. Electron and `useCommitDialog.test.tsx` exercise editable suggestions, cancellation and stale reviews. `refs.test.ts` separates the comparison from the local commit.
- AC11 — An isolated repository rejects a commit and retains the draft. A later push failure reports the committed revision. Retrying just the push transfers that revision to a local remote.
- AC12 — English and Chinese captures use a 280 px popover. A trial with 1,200 long paths verifies all four categories, prompt truncation and one confirmed commit containing every local change.
- AC13 — `PluginRegistryService.test.ts`, `refs.test.ts` and dialog tests cover model selection, grants, cancellation and edits. The packaged trial counts one request per draft and none on hover or push retry.
- AC14 — Model grant tests check default chat, the separate image grant, the painting model, malformed and oversized responses, and revocation during generation.
