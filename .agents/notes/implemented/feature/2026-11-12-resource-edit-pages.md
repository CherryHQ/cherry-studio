# Agent Note: Paged edit dialog for Agents and Assistants

Status: implemented

English | [中文](2026-11-12-resource-edit-pages.zh.md)

## Problem

The Agent and Assistant edit dialogs (`src/renderer/components/resourceCatalog/dialogs/edit/AgentEditDialog.tsx`, `AssistantEditDialog.tsx`) share `EditDialogShell`, a wide dialog with a left rail of tabs. Every setting sits at the same depth: the basics, the System Prompt, tools, skills, knowledge, MCP, prompt bindings, memory, and advanced parameters. The user cannot tell which settings matter, the dialog shows rarely used fields such as runtime, plan model, and small model next to the name, and some Agent settings are not in the dialog at all. IM channels live only in global Settings, and an Agent's scheduled tasks live only on the scheduled-tasks page.

The design prototype (`bot-profile-cherry`) replaces the rail with a narrow paged dialog. [The create flow](2026-11-12-resource-auto-create.md) reuses the same capability lists and the full System Prompt preview, and [the chat profile pane](2026-11-12-chat-profile-pane.md) deep-links into these pages.

## Decision

### Paged shell

The edit dialog becomes a narrow dialog with a page stack and a back button. The dialog opens on the settings page, which carries the identity block above grouped cards; each capability opens a sub-page. Back from a sub-page returns to the settings page, which has no back button. The dialog keeps the existing autosave (500 ms debounce), the flush on close, and name validation. Avatars, channels, tasks, heartbeat tasks, and memory keep saving immediately through their existing IPC and DataApi calls.

While settings changes are unsaved, the backdrop, Escape, and the tab-close shortcut keep the editor open. The close button still flushes the changes. If the name is invalid or the same changes have already failed to save, closing requires a discard confirmation.

### Identity block

At the top of the settings page:

- A large centred avatar. Clicking it opens the existing avatar picker, which keeps image upload.
- The name as large borderless text, and a one-line description below it. Both get a light background on hover and focus, and an empty name still shows the required-field message.
- The model as a chip below the description.

The runtime row is removed. The plan and small model fields are removed; changing the model clears both, so they follow the main model.

### Settings page: Agent

Cards, each with rows that show the name on the left and the control or a summary on the right:

- **Capabilities.** Built-in tools ›, Skills ›, Knowledge bases ›, MCP servers ›, Channels ›, Scheduled tasks ›. Each row shows `Enabled X / Y`; knowledge bases show `Linked X / Y`. For a built-in Agent whose skills are sealed (Cherry Support, Cherry Doctor) the Skills row carries a read-only hint instead of a drill-in: the list is fixed by the system, so the absence of the user's installed skills reads as a declared boundary rather than a failed install.
- **Run.** Permission mode and reply language.
- **Heartbeat.** The heartbeat switch; when on, interval and maximum run time; and "Edit heartbeat tasks", which shows how many tasks the heartbeat document holds.
- **Advanced.** System Prompt › (filled or not filled), Memory ›, and environment variables.

Counting rules: built-in tools count the runtime's tools after knowledge-tool gating and exclude browser control and computer use; skills count the globally available skills enabled for this Agent; MCP excludes the browser server; scheduled tasks count only active tasks.

### Settings page: Assistant

- **Capabilities.** Knowledge bases ›, the MCP mode (auto, manual, disabled) with an "MCP servers ›" row when manual, and browser.
- **Answers.** Temperature, Top-P, and max tokens, each a switch that reveals its slider or input; streaming; maximum tool calls; custom context › (message count and the existing compression and truncation settings); custom parameters ›; and reply language.
- **Advanced.** System Prompt › and group.

### Sub-pages

- **System Prompt.** For Agents on Pi Durable, the full System Prompt page defined in the [Agent prompt sections](2026-11-15-agent-prompt-sections.md) Spec, where the Agent's instructions and every other block are editable. For other runtimes and for Assistants, the existing prompt editor with generate, polish, preview, and variables. Generation and Undo for the resource’s own instructions survive navigation within the edit dialog.
- **Built-in tools, Skills, Knowledge bases, MCP servers.** The shared capability lists from the create flow Spec. Builtin skills default to on. A saved opt-out appears off and can be restored.
- **Channels (Agent).** The channels bound to this Agent, each with platform icon, name, connection state, a one-line summary, edit, delete, and an active switch. "Add channel" lists every supported platform. The configuration dialog reuses the existing channel forms, binds the channel to this Agent, and hides the Agent picker. QR login runs inside the dialog. Settings › Channels stays as the global view.
- **Scheduled tasks (Agent).** Paginated tasks for this Agent with a pause switch, schedule summary, and last run. The capabilities counts cover every page. "New task" and each row open the existing task form with the Agent fixed. Editing shows run history and Delete. Run now is available until a one-shot task completes.
- **Memory (Agent).** The existing memory panel. Leaving it with unsaved edits asks for confirmation, as switching tabs does today.

Turning off the Assistant context override keeps its draft values for re-enabling during the same edit session.

### Reply language

One select replaces the segmented control and combobox: follow the global setting (showing its value, or "Follow conversation language" when the global value is empty), no constraint, the preset languages, and "Other language…", which reveals a single-line input of 1–50 characters. It writes the existing `languageMode` / `languageCustom` mapping. Custom text commits on blur. Clearing it and leaving the input restores the global setting. The same component is used in the create flow.

### Removed

- The runtime row and the plan and small model fields.
- The prompt bindings tab. Bindings keep working in the composer; the composer's "manage current" entry is removed, and its existing "manage all" entry opens Settings › Prompts.

### Deep links

The existing `initialTab` IDs keep working and open the matching page: `basic` and `advanced` open the settings page; `prompt` System Prompt; `tools.builtin` built-in tools (Assistants: the settings page); `tools.skills` Skills; `tools.knowledge` Knowledge bases; `tools.mcp` MCP servers (Assistants: the settings page); `memory` Memory. New IDs `channels` and `tasks` open those sub-pages, so the Agent list's "Connect to IM…" entry from the channel-binding proposal lands on Channels.

### Relation to the channel-binding proposal

[Agent-scoped IM channel binding entry points](../../implemented/feature/2026-11-08-agent-channel-binding-entry-points.md) proposes a per-platform on/off toggle in a Channels tab. This Spec partially supersedes it: the Agent's Channels page is a list of bound channels with full configuration instead of one toggle per platform, so an Agent can have two channels of one platform and can activate a channel without leaving the dialog. Its Agent list menu entry, its unchanged global Settings › Channels, and its single creation code path stay.

## Alternatives considered

- **Restyle the existing rail.** Keeps every setting at one depth, which is the problem.
- **Keep runtime, plan model, and small model as advanced fields.** They are rarely changed; the product is moving to one model per Agent and no runtime choice. Data stays, so a later decision can bring them back.
- **Drop the Assistant fields the prototype does not draw** (maximum tool calls, custom parameters, compression and truncation). They are in use; nesting them keeps the main surfaces short without removing capability.
- **Per-platform channel toggles.** See the relation above.
- **Keep the workspace field in the Agent-scoped task form.** The task schema requires a workspace, so the form keeps the field with the system workspace as default.

## Verification

- AC1 — `src/renderer/components/resourceCatalog/dialogs/edit/AgentEditDialog.tsx`, `src/renderer/components/resourceCatalog/dialogs/edit/AssistantEditDialog.tsx`, and `src/renderer/components/resourceCatalog/dialogs/edit/__tests__/EditDialogs.test.tsx` verify the settings page identity block without runtime, plan model, or small model fields.
- AC2 — `src/renderer/components/resourceCatalog/dialogs/edit/AgentEditDialog.tsx`, `src/renderer/components/resourceCatalog/dialogs/edit/AssistantEditDialog.tsx`, and `src/renderer/components/resourceCatalog/dialogs/edit/__tests__/EditDialogs.test.tsx` verify grouped cards, sub-page drill-in, and back navigation.
- AC3 — `src/renderer/components/resourceCatalog/dialogs/edit/AgentEditDialog.tsx` and `src/renderer/components/resourceCatalog/dialogs/edit/__tests__/EditDialogs.test.tsx` verify capability row `Enabled X / Y` and `Linked X / Y` counts.
- AC4 — `src/renderer/components/resourceCatalog/dialogs/edit/AgentEditDialog.tsx`, `src/renderer/components/resourceCatalog/dialogs/edit/AssistantEditDialog.tsx`, and `src/renderer/components/resourceCatalog/dialogs/edit/__tests__/EditDialogs.test.tsx` verify autosave, flush on close, and empty-name rejection.
- AC5 — `src/renderer/components/resourceCatalog/dialogs/edit/AgentEditDialog.tsx` and `src/renderer/components/resourceCatalog/dialogs/edit/__tests__/EditDialogs.test.tsx` verify clearing plan/small models when saving a new Agent model.
- AC6 — `src/renderer/components/resourceCatalog/dialogs/edit/AgentEditDialog.tsx` and `src/renderer/components/resourceCatalog/dialogs/edit/__tests__/EditDialogs.test.tsx` verify the Agent-scoped Channels sub-page.
- AC7 — `src/renderer/components/resourceCatalog/dialogs/edit/AgentTasksPage.tsx` and `src/renderer/components/resourceCatalog/dialogs/edit/__tests__/AgentTasksPage.test.tsx` verify paginated Agent-scoped scheduled tasks, pause/resume, run history, Run now, and Delete.
- AC8 — `src/renderer/components/resourceCatalog/dialogs/components/ReplyLanguageSelect.tsx` and `src/renderer/components/resourceCatalog/dialogs/components/__tests__/ReplyLanguageSelect.test.tsx` verify inherit/off/preset/custom reply language mapping.
- AC9 — `src/renderer/components/resourceCatalog/dialogs/edit/__tests__/EditDialogs.test.tsx` verifies removal of the prompt bindings tab while retaining Settings › Prompts navigation.
- AC10 — `src/renderer/components/resourceCatalog/dialogs/edit/editPages.ts` and `src/renderer/components/resourceCatalog/dialogs/edit/__tests__/EditDialogs.test.tsx` verify every `initialTab` deep-link ID including `channels` and `tasks`.
- AC11 — `src/renderer/components/resourceCatalog/dialogs/edit/AgentMemoryPanel.tsx` and `src/renderer/components/resourceCatalog/dialogs/edit/__tests__/EditDialogs.test.tsx` verify unsaved Memory leave confirmation.
- AC12 — Shipped renderer locale catalogs under `src/renderer/i18n/locales/` include all paged edit-dialog strings and pass repository i18n checks.
- AC13 — Shipped in PR #24543 across `src/renderer/components/resourceCatalog/dialogs/edit/` with full persistence wired through DataApi and IpcApi.

## Consequences

- The edit dialog tests depend heavily on tab IDs and need a large rewrite.
- Agents with distinct plan or small models keep them until their model changes; nothing in the UI shows them.
- Moving channel management into the Agent duplicates part of Settings › Channels. Both use one channel form component so they cannot drift.
- Removing the prompt bindings tab leaves existing bindings without a per-target management view. The implementation layer must confirm how a binding is removed afterwards, or keep a minimal removal path in the composer.
