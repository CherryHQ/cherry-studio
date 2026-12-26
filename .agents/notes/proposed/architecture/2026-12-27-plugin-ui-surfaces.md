# Agent Note: External plugin UI in host slots and WebViews

Status: proposed

English | [中文](2026-12-27-plugin-ui-surfaces.zh.md)

## Problem

A user sees a failed check for PR 42, opens its diff and asks the Agent about selected lines. The list may reorder during the click, the branch may advance before submission, and the page may close while the Agent works. Each step must keep its original target and release only the resources it owns.

## Current behavior and evidence

[GitHub registration](../../../../plugins/github/src/ui/index.ts) combines launchpad pages, header actions, session details, badges, a panel and workspace selection. The [drawer](../../../../plugins/github/src/ui/GitHubPrAgentDrawer.tsx) embeds a host conversation. The [workspace picker](../../../../plugins/github/src/ui/GitHubRepoWorkspaceSource.tsx) supplies preflight and preparation callbacks. Neither dependency travels as JSON.

The [badge](../../../../plugins/github/src/ui/GitHubPrSidebarBadge.tsx) and [summary](../../../../plugins/github/src/ui/GitHubPrSummarySection.tsx) use the same session and workspace cache key but both manage refreshes. An external page cannot be the only owner of these results because both must update before that page exists.

## Bounded context and domain model

### Publication, placement and work

The plugin domain decides which active extension may contribute to a location. The view domain decides what one person sees there. The business domain decides which PR a row represents. The Agent and workspace domains decide what happens after they accept work.

| Domain concept | Identity and lifetime |
| --- | --- |
| Active publication | One plugin ID and activation generation own a set of registered contributions. Retiring that generation invalidates the entire set. |
| Slot and contribution | The host defines placement, capacity and allowed shapes. A contribution ID within a publication names one offering at that slot. |
| Surface | One mount in a window and applicable session or workspace owns its accepted snapshot and bindings. Remounting creates a new instance. |
| Binding | The host associates one action reference in that instance and revision with a validated business target. The binding expires with either owner or revision. |
| Page | A declared route identifies a destination. Its open page owns temporary selection and subscriptions. Reopening a route creates a fresh caller. |
| Accepted work | An Agent turn or clone operation has its own ID. Its owner decides completion and cancellation independently of the initiating page. |

Publication and surface are separate aggregates. The host validates the whole contribution set before exposing it. Each surface replaces its document and bindings together. Revocation takes effect at dispatch even if a window has not repainted.

## Ownership and boundaries

Follow the [module boundaries](../../implemented/architecture/2026-12-02-plugin-module-boundaries.md). Each handoff has one decision maker.

| Owner | Accepts | Result and limits |
| --- | --- | --- |
| GitHub service | Account, workspace and session scope | Supplies a revision of PR facts. The badge and summary are projections of that revision. |
| [GenUI](2026-12-27-gen-ui-composition.md) | Display document and local edits | Returns a readable tree or an intent. It cannot authorize a route. |
| Plugin host | Registration or gesture from an identified caller | Owns ordering, visibility, focus, accessibility and fallback. Resolves a current binding or rejects the request. |
| Plugin page | Approved route and scoped context | Owns page styles and selection. Requests draft insertion only on explicit user action. |
| Agent session | A versioned excerpt, then a separate send command | Preserves existing draft text. Owns submission, approval, stop and replay. |
| Workspace wizard | Repository selection | Owns preflight, preparation, progress and cancellation by operation ID. |

## Invariants

1. Only one owner may serve a contribution in a slot at a time. A disabled generation cannot publish again.
2. The host derives caller, window, account and applicable scope. Resolve against the active generation, surface, revision and action. Never accept a row index or a copied reference as proof of identity.
3. A PR target includes the Git host, repository and number. An excerpt additionally fixes commit, file, diff side and line range. Never silently move an excerpt to a newer commit.
4. Closing a page releases its subscriptions. It cannot submit a draft, cancel an accepted turn or replay a write.
5. Only built-ins may register in-process React views. A view declaration cannot grant server execution rights. External views cannot supply host callbacks.

## Lifecycle, failure, and recovery

```mermaid
sequenceDiagram
  participant D as GitHub
  participant H as Host
  participant V as GenUI
  participant P as Page
  participant A as Agent
  D->>H: Snapshot 7 with PR 42
  H->>V: Present revision 7
  D->>H: Snapshot 8 reorders rows
  V->>H: Open from revision 7
  H-->>V: Reject stale intent and present 8
  V->>H: Open PR 42 from revision 8
  H->>P: Open validated target
  P->>H: Add excerpt at commit A
  H->>A: Append to draft
  A->>A: User sends
  P->>H: Close page
  H-->>A: Session remains active
```

| Event | Owner response | Recovery |
| --- | --- | --- |
| Invalid contribution or collision | Reject the candidate set before publication. | Keep the previous valid owner if still authorized. Otherwise show the slot fallback. |
| Stale gesture or disconnected source | Reject the old action. Suspend effects while disconnected. | Fetch the current snapshot, rebuild bindings and require a fresh gesture. |
| Account or workspace change | Clear old projections and revoke affected bindings before switching. | Ignore late responses even if their revision is higher. Fetch in the new scope. |
| Page crash | Release the caller and subscriptions. | Offer to reopen the validated route. Never retry a write automatically. |
| Disable, uninstall or upgrade | Retire the publication, revoke bindings, close its pages and release subscriptions. | A new generation registers from scratch. Accepted work follows its owner's existing policy. |

## Falsifiable assumptions and revisit conditions

With a fixed list of sessions, record data requests, mounted pages and surviving subscriptions before and after migration. Any page required for an unopened badge or any subscription surviving disposal fails the ownership model. Revisit the navigation contract if a second plugin needs GitHub fields.

## Alternatives considered

The [official platform](../../implemented/architecture/2026-12-18-official-plugin-platform.md) describes linking external React entries into the renderer. This couples independent releases to host module exports. A WebView in every row multiplies page lifetimes. A universal document for a diff editor forces the host to own selection and virtualization. [MiniMax extensions](https://code.minimax.cn/docs/extension/overview) and [Mini Apps](https://code.minimax.cn/docs/miniapp/overview) illustrate separate responsibilities. Cherry can reuse existing services without requiring a local HTTP server per plugin.

## Proposal

Choose presentation by who owns the interaction. The host renders compact values and GenUI documents inside its slots. An isolated WebView owns a complete page. Both consume the same scoped facts.

```mermaid
flowchart TD
  Service[Plugin data] --> Snapshot[Scoped snapshot]
  Snapshot --> Badge[Host badge]
  Snapshot --> Summary[GenUI summary]
  Badge --> Gate[Host action check]
  Summary --> Gate
  Gate -->|valid| Page[WebView detail]
  Gate -->|stale| Refresh[Refresh snapshot]
  Page -->|selection| Draft[Host draft]
  Draft -->|user sends| Agent[Agent session]
```

**First slice.** Share one data source scoped by account, workspace and session. Project a small badge and a GenUI summary from each revision. A click opens the declared detail route with the selected repository and PR number. Load only the packaged page through the isolated view bridge. Pass theme, locale and scoped context. The page may bundle its own framework and CSS.

**Workflow coverage.** Keep header commands and simple settings host-rendered. Open Inbox, Issues, diff and complex creation forms in WebViews. Keep the host conversation beside the diff. Copy the repository, commit, file and line range into an editable draft on explicit request. Keep the old revision if the branch advances. Return only a repository selection to the workspace wizard, which calls its provider and correlates progress and cancellation by operation ID.

**Authoring.** Static props suffice for small slots. Rich summaries can use the [GenUI build path](2026-12-27-gen-ui-composition.md) to produce serializable nodes from TSX. The host registry maps them to Cherry components. Each page handles JSX with its own framework. Keep these build targets separate. Page scripts cannot become slot callbacks.

## Compatibility and migration

This proposal replaces only external UI loading in the official platform design. Preserve package verification, service trust and the built-in path. Validate the external GitHub path in isolation with one owner per contribution. Remove the built-in path only after parity. An unsupported entry stays unavailable with a diagnostic, never falling back to host execution.

## Acceptance criteria

- AC1 — With zero plugin pages mounted, a check update reaches the badge and summary. Opening PR 42 after a reorder opens 42 or refreshes, never another PR. (verification: Electron)
- AC2 — Another window, a copied reference in chat and a retired generation cannot reuse a binding. Disable releases subscriptions and closes the page. (verification: host integration tests)
- AC3 — Page styles stay inside the detail view. Selecting lines preserves the draft and commit without sending. Closing the view leaves a submitted Agent turn running. (verification: packaged Electron)
- AC4 — Two simultaneous clone operations report progress separately. Cancelling one leaves the other running. (verification: workspace integration tests)
- AC5 — A packaged GitHub trial covers settings, header, both launchpad pages, PR creation and session recovery without duplicate registrations or external React linking. (verification: packaged Electron)
- AC6 — After switching accounts, an old response with a higher revision cannot restore rows or actions. A rejected replacement exposes no partial contributions. (verification: host integration tests)
- AC7 — After a disconnect or page crash, reopening reads the current target without replaying writes. A draft captured on commit A still references A after commit B arrives. (verification: Electron)

## Risks

A crash can lose unsaved page state. Preserve the last route and offer reopen without retrying writes. An isolated page does not isolate the server. Do not enlarge server permissions to compensate for missing bridge capabilities.
