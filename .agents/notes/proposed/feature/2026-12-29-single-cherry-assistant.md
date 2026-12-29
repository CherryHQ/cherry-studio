# Agent Note: One Cherry Assistant that users can delete and add back

Status: proposed

English | [中文](2026-12-29-single-cherry-assistant.zh.md)

## Problem

Every profile starts with two built-in Agents, Cherry Assistant and Cherry Support. They share the same bundled skills and can both prepare a diagnostic report, so a new user meets two similar entries and has to guess which one to ask. Neither can be deleted in the UI. Some main-process paths also recreate a missing built-in Agent without telling the user, so exposing deletion alone would not make it last.

The product direction is one Cherry Assistant that also handles feedback and troubleshooting. Users may delete it, and may add it back from the marketplace.

"One" means that Cherry Assistant and Cherry Support become one. It sets no limit on other built-in Agents. Cherry Doctor keeps its role and stays undeletable.

## Current behavior and evidence

| Concern | Today |
| --- | --- |
| Creation | `CherryAssistantSeeder` (version 2) and `CherrySupportSeeder` (version 3) each insert a row when no row with that role exists, archived rows included. |
| Restart after deletion | An archived row blocks seeding. After a purge or permanent deletion the row is gone, so the next seeder version bump inserts it again. |
| Feedback entry | `ai.agent.support_session.create` calls `ensureBuiltinAgentTx`, which restores or creates Support. |
| Selection action and Skill try-out | `ai.agent.assistant_session.create` and `ai.agent.skill_session.create` call the same method for the Assistant. If the only Assistant is archived, it inserts a second one instead of restoring the first. |
| Deletion | Lists, menus and the resource library hide or refuse it through `isProtectedBuiltinAgentRole`. The archive and delete commands in the main process have no role check. |
| Marketplace | Agent templates open a creation wizard. No built-in Agent is listed. The card and the detail header both draw avatars with `EmojiIcon`, which prints a Cherry avatar value as plain text. |
| No Agent left | With no session open, the Work page shows its existing selection page: an empty main area above a composer that cannot send. "No agents yet" and **New Agent** appear only after opening the Agent picker. |

`isProtectedBuiltinAgentRole` answers more than "can this be deleted". It also selects the Agents that receive a default model (`OnboardingPage.tsx`, `defaultModelAdoption.ts`), denies self-configuration (`agentConfigTool.ts`, `builtinAgentCapabilities.ts`) and marks Agents read-only for collaboration (`agentCollaboration.ts`).

### Avatar history

| Date | Change |
| --- | --- |
| 2026-04-17 | [#14333](https://github.com/CherryHQ/cherry-studio/pull/14333) gave Cherry Assistant 🍒. Without an avatar it had been showing a generic ⭐️. |
| 2026-12-18 | [#28698](https://github.com/CherryHQ/cherry-studio/pull/28698), released in v2.2.10, replaced 🍒 with the red sprout `cherry-ip:sprout` to match the default Chat assistant. `DefaultAvatarUpgradeSeeder` version 1 converted stored 🍒 values once. |

The avatar picker stores a red sprout as the same `cherry-ip:sprout` string. The database therefore cannot tell an untouched default from a deliberate choice of the red sprout. Every other choice, including an uploaded image, is distinguishable.

## Bounded context and domain model

- **Built-in role** is the server-owned identity in `configuration.builtin_role`. Generic Agent creation cannot set it.
- **Active, archived, absent** are the three states of a role in one profile. Archived rows are in the Recycle Bin and are purged after `data.trash.retention_days` (30 by default). Absent means that no row exists, either because it was deleted or because it was never created.
- **Seeding** is a one-time rollout. Its journal in `app_state` outlives the row and is the evidence that the profile already received the Agent.
- **Add back** is an explicit user action that makes Cherry Assistant active again. It is separate from starting a session.
- **Protected** and **deletable** are independent properties of a role.

| Role | Protected | Deletable | In the marketplace | Seeded in a new profile |
| --- | --- | --- | --- | --- |
| Cherry Assistant | yes | yes | yes | yes |
| Cherry Support | yes | yes | no | no |
| Cherry Doctor | yes | no | no | no, created on demand as today |

## Ownership and boundaries

- `AgentService` owns role lookup, creation and the rule that a role has at most one active row.
- `AgentLifecycleService` owns archive, restore and deletion. Add back restores through it, because a restore also covers workspaces, schedules, channels and the sessions archived with the Agent. The [Agent lifecycle reference](../../../../docs/dev/references/ai/agent-lifecycle.md) stays authoritative.
- Session commands choose an existing Agent. They never create or restore one.
- Seeders roll out defaults and maintain identity. They do not repair deletions.
- The renderer shows state and asks for the add-back command. It does not decide which row to restore.

### Security boundary

New users will have feedback conversations in a wider environment than Support provides. This is a real change and is accepted here explicitly.

| Boundary | Cherry Support | Cherry Assistant |
| --- | --- | --- |
| Shell commands | Sandboxed where the runtime supports it, which excludes native Windows. Every call the sandbox does not cover asks. | No sandbox. Normal permission rules apply. |
| User-installed skills, workspace plugins | Ignored | Loaded |
| Knowledge Bases | Only those bound to the Agent | All |
| App tools | Five support tools | The default Assistant set, including creating and updating Agents. In channel sessions, the same five as Support |
| Shell commands in channel turns | Always denied | In the default mode, **Approve for Me**, they run when the command policy allows them |
| Submitting feedback externally | Covered by the shell approval above | `assistant-feedback` asks on recognized submission commands and denies them in headless turns. A submission hidden inside a script is not recognized. |
| Diagnostic report | The user reviews it before anything is sent | Same |
| Destructive commands | Denied by `builtin-destructive` | Same |

This Spec adds no sandbox to the Assistant. The [sandbox note](../../implemented/feature/2026-11-26-builtin-agent-sandbox.md) already leaves the Assistant overlay to a later Spec. Support's definition, prompt, sandbox, command policy and guards stay in the code for profiles that still have it.

### App tools in channels

In channel sessions the Assistant exposes the same five app tools as Support. Today it exposes none there. Only the exposure changes: approval, permission and guard rules are the ones Support already follows, and none is relaxed. The sandbox covers shell commands only, so it never applied to these tools. Nobody can answer an approval during a channel turn, which gives this result:

| Tool | Default settings | Full Access, or Auto Approve for the tool |
| --- | --- | --- |
| `product_info` | Runs. Returns product facts shipped with the app | Same |
| `navigate` | Runs, but only returns an in-app link | Same |
| `diagnose` | Denied | Runs |
| `apply_setting` | Denied | Runs. The theme is the only setting it can change |
| `prepare_diagnostic_report` | Denied | Denied |

With default settings, other people in the channel gain nothing beyond product facts and a link. Once the owner has loosened the settings, they can reach more than today:

- `diagnose` returns recent application logs, app settings, provider names and hosts, MCP server commands, local paths and the computer's name. It reports whether a provider has an API key, never the key. Anyone the channel admits can ask for this, and an empty allowlist admits everyone who can message the bot.
- Auto Approve is stored per tool, not per Agent. A user who turned it on earlier, for Support or for desktop use, also has it in the Assistant's channels after upgrading, without being asked again.
- Support denies every shell command in a channel and ignores user-installed skills. The Assistant does neither, so a command or a skill could pass diagnostic output on to somewhere outside the channel.

These limits apply:

- The Assistant gets exactly these five tools in channels. Support also gets `read_file`, `save_attachment` and `move_to_trash` there, because mounting any app tool turns on the host file tools. The Assistant must not gain them, nor the tools that create or update Agents.
- `diagnose` and `apply_setting` keep requiring approval, and channel turns receive no unattended grant. The report tool stays denied even with Full Access.
- The user documentation says who can read diagnostics once Full Access or Auto Approve is on, and recommends an allowlist for such channels.

## Invariants

- A role has at most one active Agent, including under concurrent requests.
- Only add back, or an explicit restore from the Recycle Bin, makes a deleted built-in Agent active again. Startup, upgrade, purge and session entries never do.
- An upgrade never merges, archives or deletes an existing Agent.
- A session entry that finds no suitable Agent has no side effects.
- A new built-in role is not deletable until it is listed as deletable.
- An avatar other than the exact old default is never changed.

## Lifecycle, failure, and recovery

| Profile | Result |
| --- | --- |
| New | Cherry Assistant only |
| Existing, both Agents present | Both remain, with their sessions and settings. Either can be deleted. |
| Existing, Support archived | Support stays archived and can be restored until it is purged |
| Existing, Support absent | Cherry Assistant only |
| Assistant deleted, then restart or upgrade | It stays deleted |

The entries behave as follows:

| Active Agents | Feedback | Default selection action, Skill try-out |
| --- | --- | --- |
| Support and Assistant | Support | Assistant |
| Assistant only | Assistant | Assistant |
| Support only | Support | Prompt to add Cherry Assistant back |
| Neither | Prompt to add Cherry Assistant back | Prompt to add Cherry Assistant back |

Confirming the prompt adds the Assistant and continues the original action with the same workspace or Skill. Dismissing it changes nothing. If add back succeeds and the following session creation fails, the Assistant stays and the user can retry the action. A selection action bound to a specific Agent keeps its current behavior.

Add back resolves in this order:

1. An active Assistant exists: return it.
2. Archived Assistants exist: restore the most recently archived one, with the sessions archived with it and its settings. Its ID is unchanged, so selection actions bound to it work again. Pins are not recreated, as with any restore.
3. Neither exists: create one from the current defaults. If the caller does not start a session itself, add one empty session so that the Agent appears in the sidebar. It uses the default chat model when an Agent can run on it, and otherwise has no model, as today.

If a restore fails, the archive stays as it was and no replacement is created. Older versions could leave an archived Assistant next to an active one. Restoring that archive from the Recycle Bin is refused with an explanation. The user can archive the active one first.

Deleting Support removes its only way back except the Recycle Bin. Its confirmation says so.

Permanently deleting Support keeps its data directory, as today. The directory has the fixed name `cherry-support`, and the orphan sweep only considers directories named by UUID. Its memory files therefore stay on the user's computer. This Spec does not change that.

Deletion makes it possible to have no Agent at all. If no session is open, the Work page then shows "No agents yet" with **Add from marketplace** and **New Agent** in place of the selection page, which has nothing to choose from. A session kept after its Agent was deleted stays readable and keeps the Agent picker it has today.

## Falsifiable assumptions and revisit conditions

- The Assistant can handle feedback with the skills and tools it already has. If feedback conversations started with the Assistant fail to reach a reviewed report where Support succeeded, revisit its instructions before release.
- The seed journal survives deletion of the row. If a flow clears `app_state` but keeps user Agents, deletion needs its own persistent marker.
- `cherry-ip:sprout` on Cherry Assistant is nearly always the untouched default. That default was merged on 2026-12-18, so deliberate choices should be rare. This has not been measured.

## Alternatives considered

**Keep two Agents.** [#18498](https://github.com/CherryHQ/cherry-studio/pull/18498) rejected expanding Cherry Assistant so that general assistance would stay independent from product support and feedback. Today both load the same bundled skills, and the Assistant has the same diagnostic tools and report review. The separation now mainly costs users a choice between two entries. What it still provides is Support's narrower environment, listed above, and existing users keep that.

**Merge or remove Support during upgrade.** Sessions, bound channels and schedules belong to a specific Agent. Moving or deleting them without being asked risks user data to tidy a list.

**Detect new and existing users.** No signal is reliable across restored backups and imported profiles. Whether the Support row exists already gives the right answer.

**Relax `isProtectedBuiltinAgentRole`.** This would also change default-model assignment, self-configuration and collaboration.

**Keep recreating on demand.** A deletion that is undone by opening feedback is not a deletion.

**Give the Assistant Support's sealed environment.** Users would lose their own skills in the general Agent.

**Return to 🍒, or keep the sprout.** An emoji cannot show the in-avatar activity states. The sprout is also the default Chat assistant's avatar, so the two stay hard to tell apart.

## Proposal

Names below are provisional. Behavior is not.

1. **Seeding.** Remove only the create branch of `CherrySupportSeeder`. Keep role cleanup, identity claim and the rename, and keep version 3. `CherryAssistantSeeder` must not insert when its journal already records version 2 or later. Version 1 shipped only in 2.0 prereleases and could decide not to create an Assistant, so it does not count as a delivered rollout.
2. **Session commands.** A feedback command chooses the Agent and creates the session in one write transaction. The Assistant and Skill commands require an active Assistant. All three return a typed "Assistant missing" error. Doctor keeps its own ensure path.
3. **Add back.** A new command returns the Agent ID and whether it was `existing`, `restored` or `created`. It runs under a lock for the role and checks again inside the write transaction. Every restore of a built-in Agent makes the same check for an active row.
4. **Deletion.** Add a separate predicate with an explicit entry for each role, defaulting to not deletable. Only the deletion checks switch to it: `useAgentRemoval.ts`, `AgentResourceList.tsx`, `Sessions.tsx`, `MinimalAgentList.tsx`, `ResourceCardMenu.tsx` and `useResourceCatalogController.ts`. Deleting uses the existing archive and permanent-delete flows and their confirmations.
5. **Marketplace.** Pin one built-in Cherry Assistant entry among the Agents, shown as **Add** or **Added**. One click runs the add-back command without the creation wizard. The default avatar is a Cherry preset, so the card in the list and the header of the detail view must both be able to draw one. Use the existing `AvatarGlyph` in both places. It still draws the emoji avatars of the other templates.
6. **Avatar.** The default becomes the existing preset `cherry-ip:cloud` ("Cloud Puff") in the default cherry color. No new artwork is needed. Support and the default Chat assistant keep their avatars.
7. **Page without Agents.** When no Agent can be selected and no session is open, `AgentPage.tsx` shows the empty state described above. **Add from marketplace** opens the marketplace on its Agents, where Cherry Assistant is pinned. **New Agent** opens the existing creation dialog. The selection page stays as it is when there are Agents to choose from.
8. **App tools in channels.** List the five tools as the Assistant's channel tools in `builtinAgentCapabilities.ts`, and keep the host file tools unmounted there. Approval presets and guard rules do not change.
9. **Copy, documentation and tests.** See below.

### Copy, documentation and tests

- The feedback error (`settings.about.feedback.agent_error`) and the diagnostic-ready message (`agent.builtin.cherry_support.diagnostics.prepared`) name Cherry Support although the Assistant may be the one answering. Make both neutral in every locale. The shared feedback skill also refers to the current Support conversation. Text shown only on Support stays.
- Update `docs/website/content/question-contact/ask.md`, `docs/website/content/advanced-basic/agent.md` and their English versions, and the lifecycle, tool approval and app-state references.
- The [selection Agent window note](../../implemented/feature/2026-10-27-selection-agent-window.md) says the session route recreates a deleted Assistant. The implementing change records that this part is superseded.
- `composerPlaceholderLocalization.test.ts` expects Support in a fresh profile and must change. Seeder, session command, feedback, selection, Skill launcher, Agent page, Agent list and marketplace tests are also affected. `builtinAgentCapabilities.test.ts` currently asserts that the Assistant has no app tools in channels.

### Delivery

| Order | Content | Criteria |
| --- | --- | --- |
| 1 | Main process: no revival, add back, one active row, entry selection. Includes the prompt in the three callers and the neutral copy, so that no release shows an unhandled error or the wrong name. | AC4 for the Assistant, AC5 to AC9, AC14 to AC16 |
| 2 | Marketplace entry, new avatar and its migration | AC10, AC13 |
| 3 | Deletion in the UI and the page without Agents | AC11, AC12, AC18 |
| 4 | New profiles stop receiving Support, with end-to-end tests and user documentation | AC1 to AC3, AC4 for Support, AC17 |

The way back ships before deletion, and Support stops being seeded only after the Assistant can take over feedback.

### Overlap with open pull requests

| Pull request | Overlap |
| --- | --- |
| [#23575](https://github.com/CherryHQ/cherry-studio/pull/23575) | Prevents re-seeding after permanent deletion by writing a marker to `app_state`. If it merges first, use its marker in place of the journal rule and let add back clear it. |
| [#19777](https://github.com/CherryHQ/cherry-studio/pull/19777) | Hides built-in Agents from task lists. Same list components and feedback dialog. |
| [#26672](https://github.com/CherryHQ/cherry-studio/pull/26672) | Moves both Agents to another runtime with a seeder. It must not create rows. |
| [#27705](https://github.com/CherryHQ/cherry-studio/pull/27705), [#27924](https://github.com/CherryHQ/cherry-studio/pull/27924) | Text conflicts in capabilities, locales, `AgentService` and the seeder registry. |
| [#29683](https://github.com/CherryHQ/cherry-studio/pull/29683) | Proposes a new-user opening that relies on Cherry Assistant, which new profiles still receive. |
| [#29973](https://github.com/CherryHQ/cherry-studio/pull/29973) | Changes the same core files. Whichever merges later resolves the conflicts and confirms that the deletable check does not open Personal Assistant for deletion. |

## Compatibility and migration

No table or column changes. Existing Agents, sessions, channels and schedules are untouched.

The avatar migration is a new one-time seeder that runs after `DefaultAvatarUpgradeSeeder`. It changes a row to `cherry-ip:cloud` only when all of these hold: the role is Cherry Assistant, the stored avatar is exactly `cherry-ip:sprout`, and no uploaded image is attached. Archived rows are included, so a restored Assistant looks current.

- A profile upgrading from before v2.2.10 with 🍒 goes straight to the new avatar, because the existing upgrade reads the current default.
- A 🍒 chosen after that upgrade had already run is a deliberate choice and stays.
- Someone who picks the sprout again after this migration keeps it.
- Someone who had deliberately chosen the red sprout before it is changed once. This cannot be avoided, and they can pick it again.

A downgrade is safe for data. An older version may recreate Support when feedback is opened, and a later upgrade leaves that Support in place as an existing Agent.

## Acceptance criteria

- AC1 — A new profile shows Cherry Assistant with the new avatar as its only listed built-in Agent, and still does after a restart. (verification: Electron)
- AC2 — After an upgrade, a profile with both Agents keeps both, with sessions, names, models and settings unchanged. A profile without Support does not gain it. (verification: unit)
- AC3 — Support role cleanup, identity claim and the rename still apply to existing rows and never insert one. (verification: unit)
- AC4 — After archiving, retention purge or permanent deletion, neither Agent returns on restart, even when its seeder version increases. (verification: unit)
- AC5 — Feedback opens a new session with Support when it is active, otherwise with the Assistant. An archived Support is not restored. (verification: unit)
- AC6 — Without the Agent an entry needs, feedback, the default selection action and Skill try-out each offer to add Cherry Assistant back. Dismissing changes no data. Confirming completes the original action with the same workspace or Skill. (verification: Electron)
- AC7 — Adding back an archived Assistant keeps its ID and settings and restores the sessions archived with it and its schedules under the existing restore rules. (verification: unit)
- AC8 — Adding back when no row exists creates one Assistant with current defaults and one session, whether it came from the marketplace or a prompt. Concurrent requests leave exactly one active Assistant. (verification: unit)
- AC9 — Restoring an archived Assistant while another is active is refused with an explanation, and the archive is unchanged. (verification: unit)
- AC10 — The marketplace shows Cherry Assistant as Add or Added, and draws its Cherry avatar in both the list and the detail view. Templates with emoji avatars look as before. Add needs one click and no wizard. Cherry Support is not listed. (verification: renderer)
- AC11 — Assistant and Support can be archived and permanently deleted wherever other Agents can. Doctor and any role not listed as deletable cannot. Support's confirmation says the marketplace cannot add it back. (verification: renderer)
- AC12 — Default-model assignment, denial of self-configuration and read-only collaboration are unchanged for every built-in role. (verification: unit)
- AC13 — The avatar migration changes only untouched red sprouts on Cherry Assistant, including archived ones. Other avatars, uploaded images, Support and the Chat assistant are unchanged, and a sprout chosen afterward survives a restart. (verification: unit)
- AC14 — In a channel session the Assistant exposes the same five app tools as Support, and no host file tool or tool that creates or updates Agents. With default settings `product_info` and `navigate` run while `diagnose` and `apply_setting` are denied. `prepare_diagnostic_report` is denied in every permission mode. (verification: unit)
- AC15 — An existing Support keeps its sealed environment, sandbox, shell approval and headless denials. (verification: unit)
- AC16 — In every locale, messages shared by both Agents do not name Cherry Support. (verification: renderer)
- AC17 — The user documentation in both languages describes one Cherry Assistant, how to delete it and how to add it back. It also says who can read diagnostics in a channel once Full Access or Auto Approve is on. (verification: docs gate)
- AC18 — With no Agent left and no session open, the Work page shows "No agents yet" with Add from marketplace and New Agent. They open the marketplace's Agents and the existing creation dialog, and adding an Agent either way ends this state. A session kept from a deleted Agent stays readable. (verification: Electron)

## Risks

- Feedback from new users runs without a shell sandbox and alongside user-installed skills. Approval of recognized submission commands and report review remain, but neither detects a submission hidden in a script. An Assistant sandbox would close this gap and needs its own Spec.
- New users who connect a channel for product support connect the Assistant, because Support is gone. People in that channel can then ask it to run shell commands, which Support would refuse. This already holds today for any channel connected to the Assistant and does not come from the five tools. Setting the channel's permission mode to **Ask Before Acting** denies those commands. This Spec does not change the default.
- Users may delete the Assistant and not know where it went. The three entries, the marketplace and the page without Agents all lead back to it.
- The English name of the default Chat assistant is also "Cherry Assistant". The marketplace entry must be clearly an Agent.
- The deletable check could drift from the protected check. An exhaustive entry per role makes a missing decision a type error.
