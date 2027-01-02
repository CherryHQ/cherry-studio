# Agent Note: One Cherry Assistant that users can delete and add back

Status: implemented

English | [中文](2026-12-29-single-cherry-assistant.zh.md)

## Problem

Every profile started with two built-in Agents, Cherry Assistant and Cherry Support. They shared the same support and feedback skills and could both prepare a diagnostic report, so a new user met two similar entries and had to guess which one to ask. Neither could be deleted in the UI. Some main-process paths also recreated a missing built-in Agent without telling the user, so exposing deletion alone would not have made it last.

The product direction is one Cherry Assistant that also handles feedback and troubleshooting. Users may delete it, and may add it back from the marketplace.

"One" means that Cherry Assistant and Cherry Support become one. It sets no limit on other built-in Agents. Cherry Doctor keeps its role and stays undeletable.

## Current behavior and evidence

This is the behavior that the change replaced.

| Concern | Before |
| --- | --- |
| Creation | `CherryAssistantSeeder` (version 2) and `CherrySupportSeeder` (version 3) each inserted a row when no row with that role existed, archived rows included. |
| Restart after deletion | An archived row blocked seeding. After a purge or permanent deletion the row was gone, so the next seeder version bump would have inserted it again. |
| Feedback entry | `ai.agent.support_session.create` called `ensureBuiltinAgentTx`, which restored or created Support. |
| Selection action and Skill try-out | `ai.agent.assistant_session.create` and `ai.agent.skill_session.create` called the same method for the Assistant. If the only Assistant was archived, it inserted a second one instead of restoring the first. |
| Deletion | Lists, menus and the resource library hid or refused it through `isProtectedBuiltinAgentRole`. The archive and delete commands in the main process had no role check. |
| Marketplace | Agent templates opened a creation wizard. No built-in Agent was listed. The card and the detail header both drew avatars with `EmojiIcon`, which printed a Cherry avatar value as plain text. |
| No Agent left | With no session open, the Work page showed its selection page: an empty main area above a composer that could not send. "No agents yet" and **New Agent** appeared only after opening the Agent picker. |

`isProtectedBuiltinAgentRole` answered more than "can this be deleted", and it keeps its other uses. It selects the Agents that receive a default model (`OnboardingPage.tsx`, `defaultModelAdoption.ts`), denies self-configuration (`agentConfigTool.ts`, `builtinAgentCapabilities.ts`) and marks Agents read-only for collaboration (`agentCollaboration.ts`).

### Avatar history

| Date | Change |
| --- | --- |
| 2026-04-17 | [#14333](https://github.com/CherryHQ/cherry-studio/pull/14333) gave Cherry Assistant 🍒. Without an avatar it had been showing a generic ⭐️. |
| 2026-12-18 | [#28698](https://github.com/CherryHQ/cherry-studio/pull/28698), released in v2.2.10, replaced 🍒 with the red sprout `cherry-ip:sprout` to match the default Chat assistant. `DefaultAvatarUpgradeSeeder` version 1 converted stored 🍒 values once. |
| 2026-12-31 | [#31145](https://github.com/CherryHQ/cherry-studio/pull/31145) replaced the red sprout with `cherry-ip:cloud`, as described below. |

The avatar picker stores a red sprout as the same `cherry-ip:sprout` string. The database therefore could not tell an untouched default from a deliberate choice of the red sprout. Every other choice, including an uploaded image, was distinguishable.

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
| Cherry Doctor | yes | no | no | no, created on demand |

## Ownership and boundaries

- `AgentService` owns role lookup, creation and the rule that a role has at most one active row.
- `AgentLifecycleService` owns archive, restore and deletion. Add back restores through it, because a restore also covers workspaces, schedules, channels and the sessions archived with the Agent. The [Agent lifecycle reference](../../../../docs/dev/references/ai/agent-lifecycle.md) stays authoritative.
- Session commands choose an existing Agent. They never create or restore one.
- Seeders roll out defaults and maintain identity. They do not repair deletions.
- The renderer shows state and asks for the add-back command. It does not decide which row to restore.

### Security boundary

New users have feedback conversations in a wider environment than Support provides. This is a real change and is accepted here explicitly.

| Boundary | Cherry Support | Cherry Assistant |
| --- | --- | --- |
| Shell commands | Sandboxed where the runtime supports it, which excludes native Windows. Every call the sandbox does not cover asks, except in Full Access. | No sandbox. Normal permission rules apply. |
| User-installed skills, workspace plugins | Ignored | Loaded |
| Knowledge Bases | Only those bound to the Agent | All |
| App tools | Five support tools | The default Assistant set, including creating and updating Agents. In channel sessions, the same five as Support |
| Shell commands in channel turns | Always denied | New channels deny them by default, with the exception described below. Existing channels keep running what the command policy allows in **Approve for Me**. |
| Submitting feedback externally | Covered by the shell approval above | `assistant-feedback` asks on recognized submission commands, except in Full Access, and denies them in headless turns in every mode. A submission hidden inside a script is not recognized. |
| Diagnostic report | The user reviews it before anything is sent | Same |
| Destructive commands | Denied by `builtin-destructive` | Same |

This change adds no sandbox to the Assistant. The [sandbox note](2026-11-26-builtin-agent-sandbox.md) leaves the Assistant overlay to a later Spec. Support's definition, prompt, sandbox, command policy and guards stay in the code for profiles that still have it.

### App tools in channels

In channel sessions the Assistant exposes the same five app tools as Support. It used to expose none there. Only the exposure changed: approval, permission and guard rules are the ones Support already followed, and none was relaxed. The sandbox covers shell commands only, so it never applied to these tools. Nobody can answer an approval during a channel turn, which gives this result:

| Tool | Default settings | Full Access, or Auto Approve for the tool |
| --- | --- | --- |
| `product_info` | Runs. Returns product facts shipped with the app | Same |
| `navigate` | Runs, but only returns an in-app link | Same |
| `diagnose` | Denied | Runs |
| `apply_setting` | Denied | Runs. The theme is the only setting it can change |
| `prepare_diagnostic_report` | Denied | Denied |

**Ask Before Acting** and **Approve for Me** give the same results in the middle column. Plan Mode, which only the Claude Agent runtime supports, denies all five tools, even with Auto Approve. With default settings, other people in the channel gain nothing beyond product facts and a link. Once the owner has loosened the settings, they can reach more than before:

- `diagnose` returns recent application logs, app settings, provider names and hosts, MCP server commands, local paths and the computer's name. It reports whether a provider has an API key, never the key. Anyone the channel admits can ask for this, and an empty allowlist admits everyone who can message the bot.
- Auto Approve is stored per tool, not per Agent. A user who turned it on earlier, for Support or for desktop use, also has it in the Assistant's channels after upgrading, without being asked again.
- Support denies every shell command in a channel and ignores user-installed skills. The Assistant loads those skills, and runs commands in channels whose mode allows them. Either could pass diagnostic output on to somewhere outside the channel.

These limits apply:

- The Assistant gets exactly these five tools in channels. Support also gets `read_file`, `save_attachment` and `move_to_trash` there, because mounting any app tool turns on the host file tools. The Assistant must not gain them, nor the tools that create or update Agents.
- `diagnose` and `apply_setting` keep requiring approval, and channel turns receive no unattended grant. The report tool stays denied even with Full Access.
- The user documentation says who can read diagnostics once Full Access or Auto Approve is on, and recommends an allowlist for such channels. It also says that an earlier Auto Approve choice applies there.

### Default permission for new channels

Only binding a channel to Cherry Assistant sets a default. Any other new channel stores no mode: `permissionMode` is null, and its turns use the Agent's mode (`ChannelMessageHandler.ts`). **Inherit from Agent** is saved as the same null, so a channel whose user picked it looks the same as one where nobody chose. That representation is unchanged. The Assistant's mode is **Approve for Me**, so anyone the channel admits can have it run commands the policy allows.

A channel that becomes bound to Cherry Assistant without a stored mode stores **Ask Before Acting**. `AgentChannelService` writes it together with the binding. Two paths need this: the Agent's own page creates a channel already bound, while Settings › Channels creates one without an Agent and binds it afterwards. The rule checks for the Assistant role, so new channels of other Agents store no mode.

The default is written only at the moment of binding. Channels already bound to the Assistant keep what they have, either null or a stored mode, so no marker, date comparison or migration is needed.

| Case | Counts as | Permission mode |
| --- | --- | --- |
| Channel created for the Assistant from either page | New | Ask Before Acting |
| Channel already bound to the Assistant, after an upgrade or an edit that keeps the Agent | Existing | Unchanged |
| Channel moved to the Assistant from another Agent, or from none | New | A stored mode is kept. Null becomes Ask Before Acting, even if the user had picked Inherit from Agent. So does a mode the Assistant's runtime cannot run, such as Plan Mode on Pi Durable, which a move resets to null. |
| Channel moved from the Assistant to another Agent | Outside this rule | Keeps its stored mode if the new Agent's runtime supports it. Otherwise the mode is cleared, and the channel inherits the new Agent's setting. The same applies to a channel that received this default: where Ask Before Acting is supported, it stays until the user changes it. |
| Copied channel | New | There is no copy action. A future one must use the same creation path. |
| Channel restored from a backup | Existing | As stored in the backup. A restore replaces the whole database. |
| Assistant archived and then restored or added back | Existing | Unchanged |
| Assistant permanently deleted and created again | New, once the user binds the channel again | As for a moved channel. Permanent deletion leaves the channel without an Agent. |

Not keeping Inherit from Agent across a move is deliberate. The user chose to follow the previous Agent, not the Assistant. If the choice survived, the channel would start following the Assistant's **Approve for Me** without anyone deciding that. The user can choose it again after the move.

Nobody can approve during a channel turn, so Ask Before Acting denies whatever needs approval. On Pi Durable, the Assistant's default runtime, that covers every shell command, file writes, and most reads outside the workspace and the Agent's own files. Enabled skills, the output directory shared by all Agents and files attached to the current turn stay readable. It does not affect the five app tools, whose approval is set per tool. `product_info` and `navigate` still run, and so do Knowledge Base and web search. Skills that need commands or write files do not work in such a channel until the user loosens it.

The Claude Agent runtime is less strict. Assistants created before [#25621](https://github.com/CherryHQ/cherry-studio/pull/25621) changed the default may still use it. There, Claude Code runs some read-only commands such as `ls`, `git status` and `whoami` without asking, and file edits inside the workspace run in unattended turns. Ask Before Acting works that way there for every Agent. Tightening it would also have changed existing channels, so it was left alone.

The user can choose another mode, or **Inherit from Agent**, in the channel's permission setting. The choice then stays for as long as the channel is bound to the Assistant, and Inherit from Agent is saved as null without bringing the default back. While the channel is bound to the Assistant, one line under the setting reads:

> If you choose Approve for Me or Full Access, or inherit either, anyone who can message this bot can have Cherry Assistant run commands on this computer.

When the channel has allowlists, the line names who they admit instead. Every platform has a list of allowed chats. WeCom and DingTalk also have a list of allowed users. A sender has to pass every list that is set:

| Lists that are set | Who the line names |
| --- | --- |
| Neither | anyone who can message this bot |
| Chats only | anyone in the allowed chats |
| Users only | any allowed user |
| Both | any allowed user in the allowed chats |

The chat list contains chats, not people. Without a user list, every member of an allowed group counts.

## Invariants

- A role has at most one active Agent, including under concurrent requests.
- Only add back, or an explicit restore from the Recycle Bin, makes a deleted built-in Agent active again. Startup, upgrade, purge and session entries never do.
- An upgrade never merges, archives or deletes an existing Agent.
- An upgrade never changes the permission mode of an existing channel. Only binding a channel to Cherry Assistant applies the default.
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
3. Neither exists: create one from the current defaults. If the caller does not start a session itself, add one empty session so that the Agent appears in the sidebar. It uses the default chat model when an Agent can run on it, and otherwise has no model.

If a restore fails, the archive stays as it was and no replacement is created. Older versions could leave an archived Assistant next to an active one. Restoring that archive from the Recycle Bin is refused with an explanation. The user can archive the active one first.

Deleting Support removes its only way back except the Recycle Bin. Its confirmation says so.

Permanently deleting Support, or purging it from the Recycle Bin, also deletes its data directory and the memory files in it. `AgentLifecycleService` removes the directory with `removeAgentDataDirectory` once the deletion has been committed. The directory stays on disk only if that removal fails. No later cleanup picks it up then: it has the fixed name `cherry-support`, and the orphan sweep only considers directories named by UUID. The proposal had expected the directory to stay. [#31228](https://github.com/CherryHQ/cherry-studio/pull/31228) changed that for every Agent, and the new behavior was accepted.

Deletion makes it possible to have no Agent at all. If no session is open, the Work page then shows "No agents yet" with **Add from marketplace** and **New Agent** in place of the selection page, which has nothing to choose from. A session kept after its Agent was deleted stays readable and keeps its Agent picker.

## Falsifiable assumptions and revisit conditions

- The Assistant can handle feedback with the skills and tools it already has. If feedback conversations started with the Assistant fail to reach a reviewed report where Support succeeded, revisit its instructions.
- The seed journal survives deletion of the row. If a flow clears `app_state` but keeps user Agents, deletion needs its own persistent marker.
- `cherry-ip:sprout` on Cherry Assistant is nearly always the untouched default. That default was merged on 2026-12-18, so deliberate choices should be rare. This has not been measured.

## Alternatives considered

**Keep two Agents.** [#18498](https://github.com/CherryHQ/cherry-studio/pull/18498) rejected expanding Cherry Assistant so that general assistance would stay independent from product support and feedback. Both now load the same support and feedback skills, and the Assistant has the same diagnostic tools and report review. The separation now mainly costs users a choice between two entries. What it still provides is Support's narrower environment, listed above, and existing users keep that.

**Merge or remove Support during upgrade.** Sessions, bound channels and schedules belong to a specific Agent. Moving or deleting them without being asked risks user data to tidy a list.

**Detect new and existing users.** No signal is reliable across restored backups and imported profiles. Whether the Support row exists already gives the right answer.

**Relax `isProtectedBuiltinAgentRole`.** This would also have changed default-model assignment, self-configuration and collaboration.

**Keep recreating on demand.** A deletion that is undone by opening feedback is not a deletion.

**Give the Assistant Support's sealed environment.** Users would have lost their own skills in the general Agent.

**Change the Assistant's own mode, or the fallback for channels without one.** Either would also have tightened existing channels, and the first would have changed desktop conversations as well.

**Return to 🍒, or keep the sprout.** An emoji cannot show the in-avatar activity states. The sprout is also the default Chat assistant's avatar, so the two stay hard to tell apart.

## Decision

1. **Seeding.** `CherrySupportSeeder` only maintains existing rows: role cleanup, identity claim and the rename. It stays at version 3. `CherryAssistantSeeder` does not insert when its journal already records version 2 or later. Version 1 shipped only in 2.0 prereleases and could decide not to create an Assistant, so it does not count as a delivered rollout.
2. **Session commands.** `ai.agent.feedback_session.create` replaced the Support command. It chooses the Agent and creates the session in one write transaction. The Assistant and Skill commands require an active Assistant. All three fail with `AI_AGENT_ASSISTANT_MISSING` when the Agent they need is missing. Doctor keeps its own ensure path.
3. **Add back.** `ai.agent.assistant.add_back` returns the Agent ID and whether it was `existing`, `restored` or `created`. It runs under a lock for the role and checks again inside the write transaction. Every restore of a built-in Agent makes the same check for an active row.
4. **Deletion.** `AgentService.assertDeletable` decides in the main process. It accepts ordinary Agents, Cherry Assistant and Cherry Support, and refuses every other role, including one this version does not know. `AgentLifecycleService` calls it before the session cascade, so a refusal stops no work. An Agent that is already archived passes, so that it can expire. The UI has no role check of its own: Doctor is left out of Agent lists, and every listed Agent offers the usual archive and permanent-delete flows.
5. **Marketplace.** One built-in Cherry Assistant entry is pinned among the Agents, shown as **Add** or **Added**. One click runs the add-back command without the creation wizard. The card in the list and the header of the detail view draw avatars with `AvatarGlyph`, which handles both Cherry presets and the emoji avatars of the other templates.
6. **Avatar.** The default is the existing preset `cherry-ip:cloud` ("Cloud Puff") in the default cherry color. Support and the default Chat assistant kept their avatars.
7. **Page without Agents.** When no Agent can be selected and no session is open, `AgentPage.tsx` shows the empty state described above. **Add from marketplace** opens the marketplace on its Agents, where Cherry Assistant is pinned. **New Agent** opens the creation dialog. The selection page is unchanged when there are Agents to choose from.
8. **App tools in channels.** `builtinAgentCapabilities.ts` lists the five tools as the Assistant's channel tools and keeps the host file tools unmounted there. Approval presets and guard rules did not change.
9. **Default for new channels.** `AgentChannelService` stores Ask Before Acting when it creates a channel for the Assistant, or changes a channel's Agent to it, and the channel's `permissionMode` is null. `ChannelPermissionMode.tsx` shows the line about commands when the bound Agent is the Assistant, in one of four versions that follow the allowlists. The packaged mode in `agent.json` and the fallback in `ChannelMessageHandler.ts` are unchanged.
10. **Copy and documentation.** The feedback error and the diagnostic-ready message name neither Agent, in every locale. Text shown only on Support stays. The user guide describes one Cherry Assistant in both languages. The [selection Agent window note](2026-10-27-selection-agent-window.md) records that its session route no longer recreates a deleted Assistant.

The change was delivered in five layers, through [#31106](https://github.com/CherryHQ/cherry-studio/pull/31106) (main process and channels), [#31145](https://github.com/CherryHQ/cherry-studio/pull/31145) (marketplace, avatar and deletion in the UI) and [#31162](https://github.com/CherryHQ/cherry-studio/pull/31162) (new profiles). The way back shipped before deletion, and Support stopped being seeded only after the Assistant could take over feedback with the stricter default for its new channels.

## Compatibility and migration

No table or column changes. Existing Agents, sessions, channels and schedules are untouched, including each channel's permission mode. Ask Before Acting is an existing value, so a new channel keeps it after a downgrade.

The avatar migration, `CherryAssistantAvatarUpgradeSeeder`, is a one-time seeder that runs after `DefaultAvatarUpgradeSeeder`. It changes a row to `cherry-ip:cloud` only when all of these hold: the role is Cherry Assistant, the stored avatar is exactly `cherry-ip:sprout`, and no uploaded image is attached. Archived rows are included, so a restored Assistant looks current.

- A profile upgrading from before v2.2.10 with 🍒 goes straight to the new avatar, because the earlier upgrade reads the current default.
- A 🍒 chosen after that upgrade had already run is a deliberate choice and stays.
- Someone who picks the sprout again after this migration keeps it.
- Someone who had deliberately chosen the red sprout before it is changed once. This cannot be avoided, and they can pick it again.

A downgrade is safe for data. An older version may recreate Support when feedback is opened, and a later upgrade leaves that Support in place as an existing Agent.

## Consequences

- A new profile has one built-in Agent to ask for help. Existing profiles keep Support until the user deletes it, and that deletion is final once it leaves the Recycle Bin.
- Permanently deleting Support also deletes the memory files it had collected. They cannot be recovered from the app.
- Feedback from new users runs without a shell sandbox and alongside user-installed skills. Report review remains, and so does approval of recognized submission commands outside Full Access, but neither detects a submission hidden in a script. An Assistant sandbox would close this gap and needs its own Spec.
- In existing Assistant channels, and in new ones whose owner loosens the permission, anyone the channel admits can have the Assistant run commands the policy allows, without a sandbox. Support would refuse them. This was already so before the change and does not come from the five tools. The line under the permission setting makes it visible.
- A channel moved to the Assistant keeps a looser mode chosen for its previous Agent. Under Support that mode never allowed shell commands, and under the Assistant it does. The same line appears as soon as the Assistant is selected.
- Ask Before Acting is not read-only on the Claude Agent runtime. An Assistant there can still edit workspace files and run some read-only commands in a new channel.
- A user who deletes the Assistant can find it again through the three entries, the marketplace and the page without Agents.
- The English name of the default Chat assistant is also "Cherry Assistant". The marketplace entry sits among the Agents to set the two apart.
- Nothing forces a decision about deletion when a built-in role is added. `assertDeletable` refuses the role until it is listed, which is the safe default.

## Verification

The layers recorded their evidence when they merged: [layer 1](https://github.com/CherryHQ/cherry-studio/pull/31106/artifacts/1), [layer 2](https://github.com/CherryHQ/cherry-studio/pull/31142/artifacts/1), [layer 3](https://github.com/CherryHQ/cherry-studio/pull/31145/artifacts/1), [layer 4](https://github.com/CherryHQ/cherry-studio/pull/31161/artifacts/1) and [layer 5](https://github.com/CherryHQ/cherry-studio/pull/31162/artifacts/1). "Electron" below means a run on macOS with temporary profiles. A real messaging account, a real model reply in a channel, restoring a backup file, and a manual run on Windows or Linux were not covered.

- AC1 — `cherrySupportSeeder.test.ts`, the smoke test `singleCherryAssistant.test.ts` on macOS and Windows, and Electron with a new profile.
- AC2 — `cherrySupportSeeder.test.ts`, including a simulated bump to version 4, and Electron with a profile from a build made before the change.
- AC3 — `cherrySupportSeeder.test.ts`: untrusted role cleanup, identity claim for active and archived rows, and a rename that keeps custom names. Not exercised in Electron.
- AC4 — `cherryAssistantSeeder.test.ts` and `cherrySupportSeeder.test.ts` on a real database, after archive, retention purge and permanent deletion. Electron for the Assistant.
- AC5 — `createFeedbackSession.test.ts`.
- AC6 — Electron: all three entries dismissed and confirmed, with the Skill and the workspace kept. `runWithCherryAssistant.test.ts` and `SelectionAgentWindow.test.tsx` cover the prompt.
- AC7 — `AgentLifecycleService.addBackAssistant.test.ts` with a real database, scheduler and JobManager, and Electron.
- AC8 — `AgentLifecycleService.addBackAssistant.test.ts`, and Electron, where three concurrent requests gave one Assistant.
- AC9 — `AgentService.test.ts`, `AgentLifecycleService.workspace.test.ts`, `ArchiveDomainSections.test.tsx` and Electron.
- AC10 — `MarketplaceTemplates.test.tsx`, `MarketplacePage.test.tsx`, `marketplaceTemplateCatalog.test.ts` and Electron.
- AC11 — `ConversationOwnerDeletion.integration.test.ts`: Assistant and Support can be archived and deleted, while Doctor and an unknown role are refused before the session cascade. `AgentService.test.ts` keeps Doctor out of the lists. `DeleteConversationOwnerConfirmDialog.test.tsx` and `ResourceDeleteConfirmDialog.test.tsx` cover Support's confirmation.
- AC12 — `defaultModelAdoption.test.ts`, `agentConfigTools.integration.test.ts`, `builtinAgentCapabilities.test.ts` and `OnboardingPage.test.tsx`. Not exercised in Electron.
- AC13 — `CherryAssistantAvatarUpgradeSeeder.test.ts`, `DefaultAvatarUpgradeSeeder.test.ts` and Electron.
- AC14 — `builtinAgentCapabilities.test.ts`, `buildMcpServers.test.ts`, `settingsBuilder.test.ts` and `PiDurableRuntimeConnection.native.test.ts`, the last one with the real built-in servers.
- AC15 — the Support capability, provisioning, Pi Durable and tool approval tests passed unchanged.
- AC16 — `sharedBuiltinAgentCopy.test.ts` for all 18 locales.
- AC17 — `pnpm docs:check` and `pnpm website-docs:check`.
- AC18 — `AgentPage.test.tsx`, `AgentChatArtifactPane.test.tsx`, `useSession.replayedError.test.tsx`, and Electron with **Add from marketplace**. Only renderer tests cover **New Agent**.
- AC19 — `AgentChannelService.test.ts` on a real database, and Electron from both pages.
- AC20 — `AgentChannelService.test.ts` and `AgentLifecycleService.addBackAssistant.test.ts`. In Electron, the channels of an upgraded profile were byte-identical in the database.
- AC21 — `AgentChannelService.test.ts`.
- AC22 — `settingsBuilder.test.ts` for the Claude Agent runtime and `PiDurableRuntimeConnection.native.test.ts` for Pi Durable.
- AC23 — `AgentChannels.test.tsx`, `ChannelsSettings.test.tsx`, `AgentProfilePane.test.tsx` and `EditDialogs.test.tsx`. `WeComAdapter.test.ts` and `DingTalkAdapter.test.ts` check who each combination of lists admits. Electron showed the right sentence in all four cases.
- AC24 — `builtinAgentCapabilities.test.ts`, `settingsBuilder.test.ts` and `PiDurableRuntimeConnection.native.test.ts` with a stored Auto Approve choice.
