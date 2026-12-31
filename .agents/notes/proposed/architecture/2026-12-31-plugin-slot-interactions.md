# Agent Note: Forms, actions and on-demand reads in plugin slots

Status: proposed

English | [中文](2026-12-31-plugin-slot-interactions.zh.md)

## Problem

A developer wants to see the comparison base and size of a change, inspect the diff and ask for a commit message. A file picker and a second commit form crowd Overview and duplicate the native diff viewer. Comparing a branch can include earlier commits. Only local changes belong in a new commit. A badge alone needs neither a comparison nor a model call.

## Current behavior and evidence

- [GenUiRenderer](../../../../packages/ui/src/components/composites/gen-ui/gen-ui-renderer.tsx) reports entered values through `onValuesChange`. [PluginSurface](../../../../src/renderer/components/plugins/PluginSurface.tsx) supplies actions only. The [Worker SDK](../../../../packages/plugin-sdk/src/worker/index.ts) binds local clicks, and the [channel](../../../../src/renderer/services/SurfaceWorker.ts) can ignore a click while waiting for a frame. Dropping the final keystroke would corrupt a draft. An untouched default selection can be absent from the callback even though [form resolution](../../../../packages/gen-ui-protocol/src/form.ts) includes it.
- Every [SurfaceAction](../../../../packages/plugin-sdk/src/server/surfaces.ts) carries a route and a target. [Publication](../../../../src/main/services/plugins/SurfacePublication.ts) requires a panel, [SurfaceViews](../../../../src/renderer/services/SurfaceViews.ts) selects a token and [the slot adapter](../../../../src/renderer/components/plugins/surfaceModule.tsx) opens that panel. [Publication tests](../../../../src/main/services/plugins/__tests__/SurfacePublication.test.ts) distinguish a valid standalone summary from a rejected page action without a panel. Removing one check still leaves a navigation-only caller.
- `SurfaceViews` shares a read across slots without telling the Server which ones are mounted. Git's [reader](../../../../plugins/vcs/src/server/worktreeBadge.tsx) currently serves the badge. Its [declaration](../../../../plugins/vcs/src/server/surfaces.ts) delegates `git-changes` to [native controls](../../../../src/renderer/components/plugins/versionControl/addVersionControls.tsx). [VcsChangesSection](../../../../src/renderer/components/plugins/versionControl/VcsChangesSection.tsx) and [useVcsActions](../../../../src/renderer/components/plugins/versionControl/useVcsActions.ts) own selection, message, target and feedback. Moving both queries into every badge read would increase work across the sidebar.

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

[GenUI content](../../implemented/architecture/2026-12-28-gen-ui-content-protocol.md) and [layout](../../implemented/architecture/2026-12-30-gen-ui-layout-composition.md) describe renderable data. The renderer owns native controls, focus, keyboard input, accessibility and the last displayed values. A [live view](../../implemented/architecture/2026-12-27-gen-ui-live-views.md) owns React state and composition. Within slots, only approved [Workers](../../implemented/architecture/2026-12-27-plugin-slot-web-worker.md) run plugin UI code.

The Server publishes the fallback, display props and permitted actions. Main owns the private bindings, authority checks and lifetime of each [publication](../../implemented/architecture/2026-12-27-plugin-ui-surfaces.md). [Host extensions](../../implemented/architecture/2026-12-28-plugin-host-extensions.md) still own placement, visibility, ordering and surrounding controls. The [diff viewer](../../implemented/architecture/2026-12-15-host-diff-surface.md) and workspace wizard remain native.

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

One shared read should suffice when a badge and summary overlap. Measure query calls, including for invisible summaries, and reject a design where mounting a duplicate consumer adds work. If bounded frames fail to keep up with typing, measure frame cost and edit latency before considering a different transport. For a large checkout, verify that the summary sends only aggregate counts and its size stays independent of the number of files.

## Alternatives considered

Forwarding `onValuesChange` directly loses untouched defaults. Requiring a hidden page for a commit adds a guest lifetime to a local form. Giving Workers an RPC client would let them choose operations and targets independently of the displayed controls. A separate VCS renderer, Remote DOM or a new expression language would duplicate capabilities already provided by React, GenUI and the host.

A per-file commit form would require paging, selection reconciliation and path authority across revisions. The diff viewer already handles inspection. A model tool or Agent conversation would add a second interaction and permission path for a text suggestion. A direct provider client in Git would expose credentials and bypass host model preferences.

## Proposal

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

Follow the [Server query decision](../../implemented/architecture/2026-12-30-github-server-queries.md). Subscribe before reading. Reuse the [Git Server](../../../../plugins/vcs/src/server/index.ts) keys by normalized checkout and projection, including shared concurrent loads and revalidation after external edits. Invalidate both affected projections before notifying consumers, including on partial writes. Coalesce `reader.changed()` for the slot. Retain native events for independent consumers without scheduling the same refresh twice. Keep `force`, query keys and caches out of the Worker. Clearing disposable data preserves `ctx.storage`.

### Present one changes row and review a suggested message

The [Git package](../../../../plugins/vcs/plugin.json) publishes one inline `git-changes` summary in place of `versionControl.summary` and the separate quick actions block. Keep its saved order and visibility. Display the localized label, comparison base, additions, deletions and an overflow menu. Hover or keyboard focus reveals totals for code, tests, documentation and remaining files. Every path contributes once. Open the exact same native diff on activation. Use the working tree when no comparison is available. A clean checkout can still have a comparison or outgoing commits.

Keep the full file list in the Server. Send only bounded display data and action references. Native controls provide hover, focus, the menu and an editable confirmation dialog. Never ask for a path selection, package a page or require a Worker for this row. The [Git action checks](../../../../plugins/vcs/src/server/actions.ts) own availability, target validation, pull, push, commit and partial success. Confirm a commit against all current local changes only. Reject an empty message, changed target or stale review. Keep pull and push independent of generation.

Choosing a commit action starts one suggestion. The Git package provides a default prompt in its settings and a bounded description of the working changes. The Server calls `ctx.model.generateText` with the quick slot. Require the signed `model.generate` capability and an active grant. Main resolves the host quick model with the standard default fallback, performs a cancellable text-only utility request and returns text without exposing provider identity or secrets. No background calls, Agent turns, tool calls or automatic retries. A denied grant, absent model or failed request leaves manual editing available. Ignore late output after an edit, dismissal, checkout change or revocation. Generation never commits or pushes. Confirming runs the reviewed operation once.

### Host models

Official Servers use `ctx.model`. The host resolves preferences, makes requests and holds credentials. Slots, Workers and pages receive only the output the plugin chooses to display. Consent is separate for text and images.

- `model.generate` grants `generateText({ model, prompt, system?, signal? })`. The `default` slot uses the default chat model. The `quick` slot uses the quick model and falls back to default chat when unset. Git requests only this grant and selects `quick`.
- `model.image.generate` grants `generateImage({ prompt, signal? })` using only the default painting model. There is no fallback to a chat model. Return a bounded list of images with `mimeType` and `base64`. The host can reclaim temporary files and exposes no paths, file read operation or credentials.

Allow one in-flight generation per activation. Accept only the designated slots and bounded text input. Report an unavailable model or provider failure with a stable code. Cancellation, deactivation and revocation abort the request. Restoring a grant cannot revive an old reply. Generation creates no Agent turn or tool call.

## Compatibility and migration

1. Separate dispatch from page selection. Keep existing page bindings and GitHub behavior with one dispatch path (AC1–AC3).
2. Add local field events, validated submission and asynchronous feedback to both live and fallback forms where applicable (AC4–AC6).
3. Deliver mounted demand through the shared reader and verify query counts before moving file reads (AC7–AC8).
4. Add the permissioned host model API and migrate the [native Git summary](../../implemented/architecture/2026-12-28-git-official-package.md) with its quick actions (AC9–AC14). Retire the separate blocks and file selection contracts once the packaged interaction is verified.

Ship matching host and SDK contracts under the [existing compatibility policy](../../implemented/architecture/2026-12-29-official-plugin-online-updates.md). Check support before loading a new package. Do not infer capabilities from an unreleased working-tree version or add a second compatibility dispatcher. Keep existing click-only views, route bindings, chat documents and saved selections valid.

Branch selection, project settings, worktree provisioning, cloning and the native diff viewer retain their existing controls. Publish a new extension schema before distributing a package declaring model access. Existing packages remain valid without that grant.

## Acceptance criteria

- AC1 — A plugin with no packaged page, panel or page reader runs a bound command and opens a native diff. A page action without a panel still fails publication. (verification: unit)
- AC2 — A wrong window, generation, account, scope, instance, revision, slot, revoked grant or changed target produces no effect, including revocation during preparation. A forged Worker message cannot dispatch a command. (verification: unit)
- AC3 — Selecting GitHub PR 42 opens that PR. A later selection wins over a delayed earlier one. A command and a native diff neither open a guest nor overwrite the remembered PR. (verification: Electron)
- AC4 — Rapid typing, Chinese composition and multi-selection across delayed frames preserve the final value and focus. Local edits cause zero Server requests. A stale handler, a mixed button or a relabeled action has no effect. (verification: renderer)
- AC5 — Submission includes untouched checked defaults and explicit clears, excludes filters and unrelated fields, and rejects altered choices or missing required values. A chat form still submits only its message. (verification: renderer)
- AC6 — Double activation, refresh during execution, Worker crash, approval expiry and remount never repeat a write. After completion the fallback accepts a new deliberate action. A failed read leaves stale controls inert, and a late outcome cannot update a replacement form. (verification: renderer)
- AC7 — Badge-only sessions issue zero status and file queries. Adding a summary reads each needed projection once. Duplicate subscribers add no reads. Closing it during a read prevents late results or later invalidations from restoring its data or bindings. (verification: unit)
- AC8 — With two windows observing the same checkout, one write refreshes the affected checkout once per active view without waking another checkout or discarding unsent edits. A change during initial loading is observed. Clearing cache preserves durable review links. (verification: Electron)
- AC9 — An installed Git package shows one localized `git-changes` at the saved position without Worker or page access. The row displays the comparison and totals, supports keyboard navigation and respects visibility. No file picker, second actions block or inline editor appears. (verification: packaged artifact)
- AC10 — Hover and focus show a breakdown that sums to the displayed comparison, including tests, documentation and other files. Activation opens that scope. Commit and Commit and push each generate one editable suggestion for working changes, without writing. Confirmation writes all local changes once. Cancellation, a blank message and a stale checkout produce no commit. (verification: Electron)
- AC11 — A rejected commit preserves the message. A failed push after commit reports the revision and offers only push for retry. No ambiguous write is automatically replayed. (verification: Electron)
- AC12 — Compare native and packaged Overview at the same narrow width in English and Chinese. Large lists and long paths do not expand the document or require selection paging. (verification: packaged artifact)
- AC13 — A scoped quick request uses the configured prompt and quick model or its default fallback. Denial, deactivation, cancellation and provider failure expose no credentials and cannot overwrite manual edits. A badge, hover, standalone push and normal refresh issue zero model calls. (verification: unit)
- AC14 — Default text uses only default chat. Images require a separate grant, use only the painting model and return usable image data. Missing grants or models, revocation followed by a new grant, malformed output and excessive output cannot disclose data or trigger a different model. (verification: unit)

## Risks

A comparison can include already committed history. Keep it distinct from the local context sent for a suggestion. Minimize submitted metadata, keep generation explicit, and let the user review the final message. Never infer that an interrupted write failed.
