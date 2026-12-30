# Agent Note: Forms, actions and on-demand reads in plugin slots

Status: proposed

English | [中文](2026-12-31-plugin-slot-interactions.zh.md)

## Problem

In Overview, a developer unchecks one changed file, opens its diff and commits the remaining files. Checking a box changes a draft. Opening a file asks the host to focus its diff viewer. Committing writes to a particular checkout. All three gestures belong in one compact slot, even when the plugin ships no page. A worktree badge alone should trigger no file queries.

## Current behavior and evidence

- [GenUiRenderer](../../../../packages/ui/src/components/composites/gen-ui/gen-ui-renderer.tsx) reports entered values through `onValuesChange`. [PluginSurface](../../../../src/renderer/components/plugins/PluginSurface.tsx) supplies actions only. The [Worker SDK](../../../../packages/plugin-sdk/src/worker/index.ts) binds local clicks, and the [channel](../../../../src/renderer/services/SurfaceWorker.ts) can ignore a click while waiting for a frame. Dropping the final keystroke would corrupt a draft. An untouched default selection can be absent from the callback even though [form resolution](../../../../packages/gen-ui-protocol/src/form.ts) includes it.
- Every [SurfaceAction](../../../../packages/plugin-sdk/src/server/surfaces.ts) carries a route and a target. [Publication](../../../../src/main/services/plugins/SurfacePublication.ts) requires a panel, [SurfaceViews](../../../../src/renderer/services/SurfaceViews.ts) selects a token and [the slot adapter](../../../../src/renderer/components/plugins/surfaceModule.tsx) opens that panel. [Publication tests](../../../../src/main/services/plugins/__tests__/SurfacePublication.test.ts) distinguish a valid standalone summary from a rejected page action without a panel. Removing one check still leaves a navigation-only caller.
- `SurfaceViews` shares a read across slots without telling the Server which ones are mounted. Git's [reader](../../../../plugins/vcs/src/server/worktreeBadge.tsx) currently serves the badge. Its [declaration](../../../../plugins/vcs/src/server/surfaces.ts) delegates `git-changes` to [native controls](../../../../src/renderer/components/plugins/versionControl/addVersionControls.tsx). [VcsChangesSection](../../../../src/renderer/components/plugins/versionControl/VcsChangesSection.tsx) and [useVcsActions](../../../../src/renderer/components/plugins/versionControl/useVcsActions.ts) own selection, message, target and feedback. Moving both queries into every badge read would increase work across the sidebar.

## Bounded context and domain model

A **slot** is a host placement. A **reading** is the Server's snapshot for one scope and the union of live placements. Its **revision** identifies the data and actions published together. A **mount** owns one slot's interactive view. One revision can produce many local **frames**. A **draft** belongs to a mount and a business target. It can survive a new reading of that target without carrying an old action forward.

| Gesture | Owner | Effect |
| --- | --- | --- |
| Edit, select or filter | Worker and native control | Update the current view locally |
| Commit, push or explicitly refresh | Plugin Server | Run one bound operation against its validated target |
| Inspect a file | Host | Focus the registered diff source and file in the current session |
| Open a pull request | Host navigation | Select a page target and open the plugin panel |

## Ownership and boundaries

[GenUI content](../../implemented/architecture/2026-12-28-gen-ui-content-protocol.md) and [layout](../../implemented/architecture/2026-12-30-gen-ui-layout-composition.md) describe renderable data. The renderer owns native controls, focus, keyboard input, accessibility and the last displayed values. A [live view](../../implemented/architecture/2026-12-27-gen-ui-live-views.md) owns React state and composition. Within slots, only approved [Workers](../../implemented/architecture/2026-12-27-plugin-slot-web-worker.md) run plugin UI code.

The Server publishes the fallback, display props and permitted actions. Main owns the private bindings, authority checks and lifetime of each [publication](../../implemented/architecture/2026-12-27-plugin-ui-surfaces.md). [Host extensions](../../implemented/architecture/2026-12-28-plugin-host-extensions.md) still own placement, visibility, ordering and surrounding controls. The [diff viewer](../../implemented/architecture/2026-12-15-host-diff-surface.md) and workspace wizard remain native.

## Invariants

- One gesture has one destination. A local handler cannot accompany `actionRef`. Chat `message`, saved documents and model tools gain no plugin effects. An incoming Worker frame cannot trigger an operation.
- Only a page selection needs a panel. A command or native host action works without `panel`, `readPage` or `apps/index.html`. Navigation cannot serve as a prerequisite or a side effect of a commit.
- The Server fallback binds the exact button ID, accessible label, visible facts and opaque reference within a slot. A Worker may narrow availability. It cannot substitute a target, add a field to a submission, change an approved choice or enable a forbidden operation.
- Edits never query the Server. A refresh can replace available actions without changing the target of an existing draft. A click uses the effective values the user reviewed, including untouched defaults and explicit empty values.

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
  M -->|host action| D[Focus native diff]
  M -->|page selection| P[Open plugin panel]
  M -->|invalid or stale| X[Reject without effect]
```

Keep the displayed revision usable while a replacement loads. Install a validated snapshot and its bindings atomically. Discard superseded reads and frame events. If the latest read fails, retire its bindings and leave retained content read-only until recovery. If the Worker times out, fails validation or loses approval, retire its handlers. Render the approved static form with the same validated commands. Preserve compatible edits and make changed targets require review. Never submit on recovery.

Main rejects duplicate submissions while a command is pending. The host keeps the form locked across refreshes and reports progress to that mount, even if the Worker falls back. Check current authority after asynchronous preparation and before the effect. Refreshing data cannot cancel a write that has started. On success, clear the submitted draft. On a definite failure, keep it and show a localized error. If the outcome is unknown, reconcile against the Server before offering another write. A completed commit followed by a failed push clears the submitted draft and shows the revision and push failure. Retry offers only the push.

Release pending reads, subscriptions and handlers on scope loss. Abort cancellable work on teardown. An operation that already wrote must still invalidate its data. Suppress stale UI results after account change, plugin replacement, revocation or disposal. Never apply a result to a different mount or replay a gesture.

## Falsifiable assumptions and revisit conditions

One shared read should suffice when a badge and summary overlap. Measure query calls, including for invisible summaries, and reject a design where mounting a duplicate consumer adds work. If bounded frames fail to keep up with typing, measure frame cost and edit latency before considering a different transport. If the full change set cannot fit, keep the current native interaction until a bounded presentation preserves selection across the entire set.

## Alternatives considered

Forwarding `onValuesChange` directly loses untouched defaults. Requiring a hidden page for a commit adds a guest lifetime to a local form. Giving Workers an RPC client would let them choose operations and targets independently of the displayed controls. A separate VCS renderer, Remote DOM or a new expression language would duplicate capabilities already provided by React, GenUI and the host.

## Proposal

### Resolve the action before choosing a destination

Generalize `plugin.surface.select` to a single typed `plugin.surface.invoke` through IpcApi. Extend the [existing contract](../../../../src/shared/utils/pluginSurfaces.ts) at publication time. Use a discriminated union for page, host and command bindings. Normalize an existing route binding to the page case at publication. Keep targets, validators and executable callbacks in main, separate from the serialized snapshot. Send only display data, references and the input constraints needed by the renderer. The Worker receives no IPC client, function handle or operation name to dispatch.

| Binding in main | Inputs from the view | Result |
| --- | --- | --- |
| Page | Exact reference | The existing `{ ref, route, target }` binding selects a token. Only this path can call `rememberSelection` and open the panel. The most recent navigation wins. |
| Host | Exact reference | Return a closed, typed host request. Start with `openDiffReview` for a registered source, scope and file. The host verifies the active session again before focusing it. |
| Command | Exact reference and allowed fields | The Server validates input and runs the bound operation with cancellation. Return a bounded outcome for the originating form. No selection token is created. |

The renderer admits only a real activation of the displayed, enabled control. Main derives the window from the sender and checks plugin generation, account lifetime, scope, instance, revision, slot, reference, grants and resource ownership. Preserve any required host confirmation. Reject mixed effects, missing or duplicate bindings and stale submissions before execution. Never accept a caller-supplied method, branch, path or URL as authority. Keep fixed header routes, launchpad and WebView approvals on their existing paths.

### Let the Worker control fields

The proposed Worker SDK keeps normal React state. The Server supplies the button reference and label. The host provides pending state and restores the form on mount. This excerpt shows only the commit portion.

```tsx
function CommitForm({ commitRef, label, messageLabel, initialMessage, pending, hasSelection }: Props) {
  const [message, setMessage] = useState(initialMessage)
  return (
    <ui.Stack>
      <ui.Input id="message" name="message" label={messageLabel} multiline value={message} onChange={setMessage} />
      <ui.Button id="commit" label={label} actionRef={commitRef} disabled={pending || !hasSelection || !message.trim()} />
    </ui.Stack>
  )
}
```

Support typed `value` and `onChange(value)` for `Input`, `Select`, `RadioGroup` and `CheckboxGroup`. Keep multi-select values as arrays. Give a single checkbox its own accessible name beside the file button. Use the same host control and field validation in the fallback. The host enforces pending and unavailable states in both modes. A live `disabled` prop may only restrict the control further. No closure enters a portable document.

Connect `onValuesChange` in the slot adapter and identify the changed field at the native edit. Send only its typed value to an opted-in Worker handler. A local filter may depend on React state alone. For command fields, the renderer retains the actual user edits across fallback and frame changes. A Worker echo cannot overwrite that record. Keep the handler table scoped by mount, revision and frame. Preserve native focus, caret and composition. While a frame is pending, retain the latest edit per field, ignore stale echoes and deliver it to the next matching handler. Never retarget a click. During composition or an unacknowledged edit, block submission until the control and displayed frame agree.

On activation, resolve the current document with `resolveGenUiForm`, then take only the binding's declared fields. Match their IDs, names, kinds, choices and defaults to the approved form. Reject missing required values, invalid sizes, hidden substitutions and unknown selections. Table filters stay local. A Worker cannot fabricate checked files. Main validates the submission against the issued choices and the Server checks the live target. Use an opaque form identity stable across reads of the same target. On a target change, retire the old identity even if the field names match. A successful submission resets only that form in both the Worker and renderer.

### Read only what mounted slots need

Keep one `SurfaceViews` source per window, activation, session, workspace ID and path, environment and locale. Count subscriptions by `badge`, `summary` and dynamic `header`. Pass their union through `plugin.surface.read` and `SurfaceReader`. Demand is a host observation, separate from query identity and authorization. Derive it before content arrives, so an empty summary can later become visible. A second subscriber to the same slot reuses the current reading.

Coalesce changes to the union. Grow demand with one updated reading, drop unused bindings and observers on shrink, and ignore replies for an obsolete set. Release the source on last unsubscribe. A collapsed summary can request the totals it displays. A badge alone never requests `changes.working` or `changes.status`. Start the Worker only for a mounted body.

Follow the [Server query decision](../../implemented/architecture/2026-12-30-github-server-queries.md). Subscribe before reading. Reuse the [Git Server](../../../../plugins/vcs/src/server/index.ts) keys by normalized checkout and projection, including shared concurrent loads and revalidation after external edits. Invalidate both affected projections before notifying consumers, including on partial writes. Coalesce `reader.changed()` for the slot. Retain native events for independent consumers without scheduling the same refresh twice. Keep `force`, query keys and caches out of the Worker. Clearing disposable data preserves `ctx.storage`.

### Move the Git changes summary first

Move the composition of `git-changes` into the [Git package](../../../../plugins/vcs/plugin.json). Publish one ordinary `summary` in place of Git's `versionControl.summary`. Preserve its ID, order, visibility preferences, translations, icon and collapse behavior. Provide a static GenUI fallback and a signed summary Worker under `ui.worker`. Git requires no panel. The host draws the section shell. Let the existing count position accept bounded read-only GenUI text for colored additions and deletions, with a file count when both are zero. Keep numeric counts valid for other summaries.

Use the [native behavior tests](../../../../src/renderer/components/plugins/versionControl/__tests__/VcsChangesSection.test.tsx) as a starting point. Hide the section without a workspace, diff scope or files. Preserve path labels, per-file totals, independent file and checkbox focus, multiline editing and primary and secondary actions. Newly seen files start selected. Retain exclusions for surviving files and prune removed files. A filename opens the issued diff location without changing selection.

Bind the draft to the original checkout and branch when editing starts. Resolve each selection through a stable, opaque choice issued for that file. Reuse [Git action checks](../../../../plugins/vcs/src/server/actions.ts) and the existing mutation path. Reject a blank message, an empty selection, obsolete choices or a changed target before writing. Do not reinterpret an old draft on a new branch. Refresh the view and let the user review the new target explicitly.

## Compatibility and migration

1. Separate dispatch from page selection. Keep existing page bindings and GitHub behavior with one dispatch path (AC1–AC3).
2. Add local field events, validated submission and asynchronous feedback to both live and fallback forms where applicable (AC4–AC6).
3. Deliver mounted demand through the shared reader and verify query counts before moving file reads (AC7–AC8).
4. Replace only the [native Git summary](../../implemented/architecture/2026-12-28-git-official-package.md) after packaged parity (AC9–AC12). Remove the superseded adapter and declarations when their last consumers move. Keep shared hooks still used by quick actions.

Ship matching host and SDK contracts under the [existing compatibility policy](../../implemented/architecture/2026-12-29-official-plugin-online-updates.md). Check support before loading a new package. Do not infer capabilities from an unreleased working-tree version or add a second compatibility dispatcher. Keep existing click-only views, route bindings, chat documents and saved selections valid.

Further migration depends on concrete interaction needs. Quick actions need confirmations, branch selection needs keyboard search and paging, settings need project context, and cloning needs progress and cancellation. Migrate each separately after parity. This proposal leaves their existing controls in place.

## Acceptance criteria

- AC1 — A plugin with no packaged page, panel or page reader runs a bound command and opens a native diff. A page action without a panel still fails publication. (verification: unit)
- AC2 — A wrong window, generation, account, scope, instance, revision, slot, revoked grant or changed target produces no effect, including revocation during preparation. A forged Worker message cannot dispatch a command. (verification: unit)
- AC3 — Selecting GitHub PR 42 opens that PR. A later selection wins over a delayed earlier one. A command and a native diff neither open a guest nor overwrite the remembered PR. (verification: Electron)
- AC4 — Rapid typing, Chinese composition and multi-selection across delayed frames preserve the final value and focus. Local edits cause zero Server requests. A stale handler, a mixed button or a relabeled action has no effect. (verification: renderer)
- AC5 — Submission includes untouched checked defaults and explicit clears, excludes filters and unrelated fields, and rejects altered choices or missing required values. A chat form still submits only its message. (verification: renderer)
- AC6 — Double activation, refresh during execution, Worker crash, approval expiry and remount never repeat a write. After completion the fallback accepts a new deliberate action. A failed read leaves stale controls inert, and a late outcome cannot update a replacement form. (verification: renderer)
- AC7 — Badge-only sessions issue zero status and file queries. Adding a summary reads each needed projection once. Duplicate subscribers add no reads. Closing it during a read prevents late results or later invalidations from restoring its data or bindings. (verification: unit)
- AC8 — With two windows observing the same checkout, one write refreshes the affected checkout once per active view without waking another checkout or discarding unsent edits. A change during initial loading is observed. Clearing cache preserves durable review links. (verification: Electron)
- AC9 — An installed Git package exposes one localized `git-changes` at the saved position both with and without Worker approval. It needs no page asset. Hidden, empty, collapsed and expanded states match the native baseline, including totals and keyboard navigation. (verification: packaged artifact)
- AC10 — In a disposable repository, deselect one file, inspect its native diff, add and remove files and refresh. Only the remaining checked paths enter the commit. A blank message, empty set or branch switch produces no commit. (verification: Electron)
- AC11 — A rejected commit preserves edits. A rejected push after a successful commit reports the revision and clears submitted edits. Retrying the push leaves exactly one new commit. An ambiguous result triggers reconciliation without automatic replay. (verification: Electron)
- AC12 — Compare the native and packaged summary at the same narrow width in both languages. Under the existing document, frame and props limits, the full file set remains selectable and the committed set matches the reviewed selection, including for long paths and large lists. (verification: packaged artifact)

## Risks

File counts and long paths can exceed a frame before a developer notices. Exercise the limits with real repositories and record the compared screenshots, selected paths and resulting history. Keep the host's validation and size budgets intact. A disconnected window cannot prove that a write failed. Keep its operation outcome distinct from the lifetime of the controls that initiated it.
