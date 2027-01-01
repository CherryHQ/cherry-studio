# Agent Note: External plugin UI in host slots and WebViews

Status: implemented

English | [中文](2026-12-27-plugin-ui-surfaces.zh.md)

## Problem

A user sees a failed check for PR 42, opens its diff and asks the Agent about selected lines. The list may reorder during the click, the branch may advance before submission, and the page may close while the Agent works. Each step must keep its original target and release only the resources it owns.

## Current behavior and evidence

The former built-in [GitHub registration](https://github.com/CherryHQ/cherry-studio/blob/b9a59bfe439dc5f2a6030b82c815de9700546e87/plugins/github/src/ui/index.ts) combined launchpad pages, header actions, session details, badges, a panel and workspace selection. The [drawer](https://github.com/CherryHQ/cherry-studio/blob/b9a59bfe439dc5f2a6030b82c815de9700546e87/plugins/github/src/ui/GitHubPrAgentDrawer.tsx) embedded a host conversation. The [workspace picker](https://github.com/CherryHQ/cherry-studio/blob/b9a59bfe439dc5f2a6030b82c815de9700546e87/plugins/github/src/ui/GitHubRepoWorkspaceSource.tsx) supplied preflight and preparation callbacks. Neither dependency travels as JSON.

The [badge](https://github.com/CherryHQ/cherry-studio/blob/b9a59bfe439dc5f2a6030b82c815de9700546e87/plugins/github/src/ui/GitHubPrSidebarBadge.tsx) and [summary](https://github.com/CherryHQ/cherry-studio/blob/b9a59bfe439dc5f2a6030b82c815de9700546e87/plugins/github/src/ui/GitHubPrSummarySection.tsx) used the same session and workspace cache key but managed refreshes independently. An external page cannot be the only owner of these results because both must update before that page exists.

## Bounded context and domain model

### Publication, placement and work

The plugin domain decides which active extension may contribute to a location. The view domain decides what one person sees there. The business domain decides which PR a row represents. The Agent and workspace domains decide what happens after they accept work.

| Domain concept | Identity and lifetime |
| --- | --- |
| Active publication | One plugin ID and activation generation own a set of registered contributions. Retiring that generation invalidates the entire set. |
| Slot and contribution | The host defines placement, capacity and allowed shapes. A contribution ID within a publication names one offering at that slot. |
| Surface | Subscribers in the same window and scope share a source instance, its accepted snapshot and bindings. Each mount owns its local view state. The last unsubscribe releases the source. |
| Binding | The host associates one action reference in that instance and revision with a validated business target. The binding expires with either owner or revision. |
| Page | A plugin-defined route selects a view in the [shared entry](../simplification/2026-12-30-official-plugin-page-entry.md). Its open page owns temporary selection and subscriptions. Reopening a route creates a fresh caller. |
| Accepted work | An Agent turn or clone operation has its own ID. Its owner decides completion and cancellation independently of the initiating page. |

Publication and surface are separate aggregates. The host validates the whole contribution set before exposing it. Each surface replaces its document and bindings together. Revocation takes effect at dispatch even if a window has not repainted.

## Ownership and boundaries

Follow the [module boundaries](2026-12-02-plugin-module-boundaries.md). Each handoff has one decision maker.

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
5. Only built-ins may register React views directly in the window's React tree. A view declaration cannot grant server execution rights. External views cannot supply host callbacks.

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

The [official platform](2026-12-18-official-plugin-distribution-and-server.md) retired external React linking because it couples independent releases to renderer exports. A WebView in every row multiplies page lifetimes. A universal document for a diff editor forces the host to own selection and virtualization. [MiniMax extensions](https://code.minimax.cn/docs/extension/overview) and [Mini Apps](https://code.minimax.cn/docs/miniapp/overview) illustrate separate responsibilities. Cherry reuses existing services without requiring a local HTTP server per plugin.

## Decision

The interaction owner determines presentation. The host renders compact values and GenUI documents inside its slots. An isolated WebView owns a complete page. Both consume the same scoped facts.

An enabled, verified official plugin can also update a dynamic header or summary after a local gesture through a [Web Worker](2026-12-27-plugin-slot-web-worker.md). The host still owns slot registration, rendering and action checks. The host loads only the Worker entries declared in the signed package.

```mermaid
flowchart TD
  Service[Plugin data] --> Snapshot[Scoped snapshot]
  Snapshot --> Badge[Host badge]
  Snapshot --> Header[GenUI header]
  Snapshot --> Summary[GenUI summary]
  Header --> Gate[Host action check]
  Badge -->|page only| Gate
  Summary --> Gate
  Gate -->|page| Page[WebView detail]
  Snapshot -->|selected action tab| Tab[Host panel tab]
  Gate -->|command| Operation[Bound Server operation]
  Gate -->|host| Diff[Native diff]
  Gate -->|stale| Refresh[Refresh snapshot]
  Page -->|gesture-gated action| PageGate[Host gesture and model revalidation]
  PageGate -->|validated excerpt| Draft[Host draft]
  PageGate -->|validated command| Create[Revalidate and run once]
  Draft -->|user sends| Agent[Agent session]
```

**Publication.** The [GitHub provider](../../../../plugins/github/src/server/surfaces.tsx) registers placements during server setup and binds action destinations when it produces a reading. [SurfacePublication](../../../../src/main/services/plugins/SurfacePublication.ts) validates the complete declaration and binds actions to a window, activation, instance and revision. In a window, [SurfaceViews](../../../../src/renderer/services/SurfaceViews.ts) shares a single read across the badge, GenUI header and summary for the same session, workspace, environment and locale. It refreshes every minute while subscribed. Changing language refreshes the reading and preserves the latest selection for that session and workspace. An earlier click cannot overwrite a later selection or its saved review. The plugin restores a saved target only for its original account. An observed change to the account or CLI credential revokes old selections, pages and bindings. A logout between checks is invisible if the same account returns with the same credential.

**Pages.** [PluginPageService](../../../../src/main/services/plugins/PluginPageService.ts) gives each open page exclusive use of an in-memory partition and a fresh origin. Electron retains each partition for the life of the process. To bound allocation by peak demand, the host waits for the previous guest to close and clears the partition before reuse. Guests have no preload or direct external network access. Each guest reads its model from its own origin and controls styling and selection. Inbox, Issues, diff and creation use WebViews. The host renders settings, header commands and the conversation. Launchpad pages send search text to the provider before it limits results. Refresh and retry read the model again without navigating.

**Gesture-gated page actions.** [PageActions](../../../../src/main/services/plugins/PageActions.ts) binds each action to the displayed model and executes it without a secondary host confirmation bar once [PluginPageService](../../../../src/main/services/plugins/PluginPageService.ts) consumes a fresh single-use user gesture (left mouse-up, `Enter` key-down, or `Space` key-up) from that guest. The Server still validates the account, route, target, and inputs before execution, and the host revalidates identity and permissions before forwarding window actions. Validated `https:` external links open directly in main via `MainWindowService.openWebsite(url, true)`. Creation requires a synchronized upstream in the repository on the same branch, uses the exact target base name, and rejects an existing matching PR. Only complete source lines within the host preview limit can be quoted, with the original path on the selected side; the host appends the excerpt directly to the original live composer only while online, and sending the draft remains a separate user action. Destructive in-page actions (such as PR merge, close, revert, or branch deletion) keep their own in-page confirmation controls, and host-owned dialogs (directory picker, permanent session deletion) continue to run outside the guest. Suspending or closing the page cancels any in-flight host action.

**Workspace.** [WorkspaceChoices](../../../../src/main/services/plugins/WorkspaceChoices.ts) keeps one opaque handle per repository choice in a window and login. A failed task can restore its selection when a later page loads. A different host or login invalidates the handle, even for an identical label. The provider uses the verified host for both preflight and clone. Progress and cancellation belong to a window and operation ID. Closing a page leaves accepted work with its owner.

**Panel tabs.** A provider can attach an optional `tab` label and icon to each page `SurfaceAction` in `read`. The host validates them, applies the projected tab immediately on selection, and refreshes it on subsequent surface reads even while the panel is inactive. Re-activating the same authorized target within the same scope and identity reuses the existing selection token so the live guest keeps unsent edits. A full reset clears the selection and tab metadata across both active and inactive tabs. GitHub shows the PR number and state in the tab and reports checks separately.

**Badge navigation.** The [badge contract](../../../../packages/plugin-sdk/README.md#publish-a-standalone-badge) lets a plugin bind one page or the panel summary list (`opensSummary`) to a session badge. GitHub opens the numbered PR directly when one review is linked, and opens the panel's PR summary list when multiple reviews share the badge (falling back to the numbered PR on older hosts without `supportsBadgeSummary`). Activating a badge selects its session. If the user then changes sessions, a late result cannot open a panel in the new session.

**Authoring.** Badges and fixed shortcuts use declared properties. Plugins compose dynamic headers and summaries in [GenUI TSX](2026-12-27-gen-ui-composition.md). The host maps the serialized nodes to themed Cherry components. GitHub chooses View or Create for the current branch and lists the session’s reviews independently. Pages bundle their own scripts and CSS separately. Page scripts cannot become slot callbacks.

## Compatibility and migration

[Slot interactions](2026-12-31-plugin-slot-interactions.md) binds actions to the current reading and the slot that displays them. The Server reads the union of mounted slots. Only a page action requires a panel and selection token. A command or native diff works without any guest.

At initial delivery, GitHub shipped built in. The [isolated trial](../../../../docs/dev/references/plugin/README.md#run-the-packaged-github-trial) omitted that registration and installed the verified package. Package and server trust checks remain in force. Unsupported entries cannot fall back to host execution.

The [host extension contract](2026-12-28-plugin-host-extensions.md) replaces static GitHub registration with manual installation and revises the mapping of declarations to slots. This decision continues to govern activation, scoped reads, action checks, isolated pages and accepted work.

## Consequences

Compact slots update with no page mounted. Reopening a crashed page reads the current model and can lose unsaved page state. The draft stays with the host and retains its original commit. An isolated page does not isolate the server or grant it additional permissions.

## Verification

The packaged run uses macOS arm64, a local GitHub CLI fixture and a loopback model. The host, guest, approval, session and restart paths run in Electron. No remote PR is created.

- AC1 — `bash scripts/official-plugins/trial.sh --verify` observed the badge and summary changing from two failures to passing with zero mounted pages. The header opened PR 42 and switched to Create when the branch had no open PR. The list retained the session’s saved review. Opening 42 after 43 moved ahead still displayed PR 42.
- AC2 — `src/main/services/plugins/__tests__/SurfacePublication.test.ts`, `PluginPageService.test.ts` and `src/renderer/components/plugins/__tests__/PluginSurface.test.tsx` cover wrong callers, copied references, retired generations and teardown. Disabling the package in Electron removed the page and action.
- AC3 — `scripts/official-plugins/trialCheck.mjs` verifies guest CSS isolation, existing draft text and the selected commit, file, side and line in the request. An oversized selection disables quoting. Losing connectivity during approval leaves the draft untouched. The turn starts only after Enter. After the panel closes, the replay checks that the saved assistant reply containing the final text has status `success`. `plugins/github/tests/reviewPage.test.ts` checks the preview limit on both sides of a rename and distinguishes byte and row limits. `surfaces.test.ts` covers incomplete lines, trailing spaces in paths and files with metadata changes only. `PluginPage.test.tsx` covers composer replacement, suspension and out-of-order results.
- AC4 — `PluginPageService.test.ts` covers concurrent progress and completion after cancelling a peer. The [packaged trial](../../../../scripts/official-plugins/trialCheck.mjs) uses a local CLI fixture. After a 7,000-character Git diagnostic, the host delivered the next progress update. Cancelling a second authentication probe left the first clone running until the login changed. `PluginSurfaceSlots.test.tsx` and an Electron wizard replay verified that editing a failed task restored the second-page repository and left a same-named repository on another host unselected.
- AC5 — `bash scripts/official-plugins/trial.sh --verify` exercises settings, both launchpad pages, header creation, one confirmed command and session recovery. The replay shows an incomplete inbox, finds an issue beyond the initial results, reports a failed check outside the loaded subset and identifies an existing PR. `githubAdapter.test.ts` verifies upstream identity, the approved base and a conflicting PR at execution time. Two simultaneous pages use separate partitions. Reopening one reuses its partition with a fresh origin and no cookie from the previous page. `plugins/github/tests/build.test.ts` checks the server and one HTML entry without external React linking.
- AC6 — `src/main/services/plugins/__tests__/SurfacePublication.test.ts` and `src/renderer/components/plugins/__tests__/PluginSurfaceSlots.test.tsx` check account changes, subscriber-visible groups during replacement and delayed selections after a session switch. `PluginSurface.test.tsx` ignores a late higher revision from a retired scope. Delaying the first of two clicks verifies that only the second is saved and opened. `plugins/github/tests/build.test.ts` reads the stored record as two different users.
- AC7 — `scripts/official-plugins/trialCheck.mjs` crashes and reopens the guest. The page reads the new head and the draft quotes the old head. The trial host records command starts before repository checks and completions after execution. Across recovery and restart, the replay observed one start, one completion and one `gh pr create` call.
