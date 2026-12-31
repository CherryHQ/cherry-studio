# Agent Note: Purpose-first create flow for Agents and Assistants

Status: implemented

English | [中文](2026-11-12-resource-auto-create.zh.md)

## Problem

Creating an Agent or Assistant always goes through the stepped `ResourceCreateWizard` (`src/renderer/components/resourceCatalog/dialogs/create/ResourceCreateWizard.tsx`). It has three steps for Assistants (basic → System Prompt → knowledge) and up to four for Agents (basic → System Prompt → skills → knowledge). The user has to pick an avatar, write a name, write or generate a prompt, and choose skills and knowledge bases by hand. The only generation help is `PromptPolishActions`, which turns a name into a System Prompt. Nothing turns a stated purpose into a complete configuration. MCP servers cannot be chosen at create time at all; `buildCreateAgentCommand` and `buildCreateAssistantDto` (`src/renderer/utils/resourceCatalog/resourceCreate.ts`) never send them.

The Agent wizard also stops short of what an Agent needs. Built-in tools, MCP servers, IM channels, reply language, heartbeat, and environment variables can only be set after creation, in the edit dialog or in global Settings. The System Prompt step shows only the user's own instructions, so the user cannot see what the Agent actually receives. Creation ends silently: depending on the caller, the dialog closes, selects the new item, or opens a chat, and the user never sees what was configured.

The design prototype (`bot-profile-cherry`) settled on one entry page with avatar, name, purpose, and model, followed by **Auto create** or **Manual create**. It also defines a full Agent wizard, a result page, and avatar picker refinements. [The paged edit dialog](2026-11-12-resource-edit-pages.md) and [the chat profile pane](2026-11-12-chat-profile-pane.md) cover the rest of that prototype.

## Decision

### Entry view in front of the existing wizard

`ResourceCreateWizard` opens on a new entry view. Both kinds share it. It contains:

- a large, centred avatar, using the shared avatar picker;
- a name, which is optional for auto create;
- a purpose text area, bound to the existing `description` field;
- a model selector, with the same filters as the basic step.

The footer offers Cancel, **Manual create**, and **Auto create**.

While a draft has changes, generation is running, or an image or MCP install is pending, the backdrop, Escape, and the tab-close shortcut keep the wizard open. The close button and Cancel ask before discarding. The wizard stays open while the create request is running.

- **Manual create** switches to the steps at step 1. Avatar, name, model, and purpose (as the description) carry over because they share one form. For an Agent whose System Prompt is still empty, the purpose also prefills the System Prompt.
- **Auto create** is enabled once the purpose and a model are set. It generates a configuration, merges it into the submitted values without rewriting the form, and calls the caller's existing `onSubmit`.
- When a caller seeds `initialValues.prompt`, as already-configured templates do, the wizard opens directly on the steps.

### The creator skill: one validated generation

`src/renderer/utils/resourceCatalog/autoConfigure.ts` owns three pieces.

- **Creator system prompt.** It asks the model for exactly one JSON object with these fields:
  - `name`, `emoji`, `description`, `prompt`, `knowledgeBaseIds`, `mcpServerIds`;
  - for Agents, also `skillIds` and `permissionMode`;
  - for Assistants, also `enableWebSearch`.
- **Input builder.** It sends the purpose, the optional name, and compact catalogs of what is actually installed:
  - non-builtin skills (Agents only);
  - knowledge bases;
  - MCP servers, plus the featured marketplace servers (`FEATURED_MCP_PRESETS`) that need no configuration or separate application setup and are not installed yet;
  - the runtime's allowed permission modes.
- **Validating parser.** It does the following:
  - strips code fences and slices out the JSON object;
  - validates it with zod;
  - drops any ID not in the supplied catalogs;
  - accepts the emoji only if it is a single RGI emoji that is not a flag, a lone modifier, or a bare symbol, otherwise uses the kind's default avatar;
  - accepts the permission mode only if the runtime allows it and it is not `bypassPermissions`, otherwise uses the runtime's create default;
  - returns nothing when the name or prompt is empty.

Generation calls `fetchGenerate` with the default model, the same one `PromptPolishActions` uses. The model the user picked is only assigned to the new resource. When no default model is set, Auto create says so instead of calling the model. It has a 60-second timeout and is cancelled when the dialog closes. A user-picked avatar or a typed name overrides the generated value. On failure, the dialog shows an error, creates nothing, and keeps Manual create available.

### Avatars

- The default avatar is 💬 for Assistants and ✨ for Agents. The creator prompt still forbids 🤖.
- One avatar picker serves the create flow and the edit dialogs. Its popover has a header titled "Choose avatar" with an upload button, a 🎲 button that picks a random emoji, and, while an image is set, a button that removes it; the emoji picker sits below. There are no tabs and no image gallery.
- The shared emoji picker (`src/renderer/components/EmojiPicker`) is restyled: a borderless muted search field, foreground instead of primary for the active category and highlight, 16 px muted category icons with an accent background on hover and selection, 24 px emoji eight per row, and 12 px muted category labels. Keyboard focus stays visible.
- Whether the user picked an avatar is read from the form's dirty state, not by comparing against the default.

In the create flow an uploaded image is prepared like the edit dialog's upload and kept as a draft. After the create succeeds, the wizard saves it through the same avatar command the edit dialog uses. If that save fails, the resource stays created with its emoji and the result page says the image was not saved. Auto create still generates an emoji, and an uploaded image wins over it. In the edit dialogs every pick still saves immediately.

### Steps

The Assistant steps stay basic → System Prompt → knowledge. The Agent steps become basic → tools → skills → knowledge → MCP → channels → advanced. A step is shown only when the Agent's runtime supports it. Agents are created on the Pi Durable runtime with no runtime choice, as today.

- **Basic.** Avatar and name, then permission mode for Agents, then one model. The description field is removed from this step; the purpose entered on the entry view remains the description.
- **Tools (Agent).** Browser control and computer use rows, each with an inactive badge when the feature is off globally and a link to its settings. Then the runtime's built-in tools grouped by category, one switch each. Switching a tool off adds it to `disabledTools`.
- **Skills, knowledge, and MCP.** One list component for all three, also used by the edit dialog. It has a search box, an "Add …" menu, "Enable all", and one row per item with icon, name, description, and switch. The add menus are: skills — online search, local import, system search; knowledge — new knowledge base; MCP — add manually, import JSON. Builtin skills are locked on. The add actions open in-dialog modals that reuse the existing settings-page dialogs. The MCP list also lists the featured marketplace servers that need no configuration and are not installed yet; switching one on installs it and enables it in place, with no dialog. Featured servers that need configuration are not offered.

- **Channels (Agent).** A list of the channels this Agent will own, an "Add channel" menu with every supported platform, and a configuration dialog per channel: name, credentials, allowed chat IDs, mention-only where the platform supports it, and a permission mode that inherits the Agent's or overrides it. A channel override applies only to turns started by the channel. Desktop turns on the same session continue to use the Agent permission mode. The channels are sent with the create command and created in the same main-process transaction as the Agent. Platforms that log in by QR code (WeChat, and Feishu registration) are created bound and inactive, and their QR login runs from the result page or the edit dialog.
- **Channels (Agent).** A list of the channels this Agent will own, an "Add channel" menu with every supported platform, and a configuration dialog per channel: name, credentials, allowed chat IDs, mention-only where the platform supports it, and a permission mode that inherits the Agent's or overrides it. The channels are sent with the create command and created in the same main-process transaction as the Agent. Platforms that log in by QR code (WeChat, and Feishu registration) are created bound and inactive, and their QR login runs from the result page or the edit dialog.
- **Advanced (Agent).** The full System Prompt, reply language, heartbeat, and environment variables:
  - **Full System Prompt.** A main-process IpcApi route assembles the prompt the Pi Durable runtime would send, from the draft (instructions, language, skills, disabled tools, knowledge bases), using the same builders the runtime uses. The renderer shows it as read-only segments around one editable block, the Agent's own instructions, with an approximate token count. It refreshes when skills or language change. When the instructions are empty, the sections that depend on them are omitted, as the runtime already does.
  - **Reply language.** One select: follow the global setting (showing its value), no constraint, one of the preset languages, or "Other language…", which reveals a text input. It writes the existing `languageMode` / `languageCustom` mapping.
  - **Heartbeat.** A card with a title, a description, and a switch. When on, it shows interval and maximum run time in minutes, with the existing limits and defaults. Heartbeat tasks are edited after creation.
  - **Environment variables.** A text area with one `KEY=VALUE` per line.

### Result page

Every create path, auto or manual, ends on a result page inside the same dialog. While auto create is generating, the dialog shows a working view with the avatar and what is being configured; it does not fake per-step progress. The result page shows the avatar, name, and description, and a summary of what was configured: System Prompt filled or not, model, permission mode, enabled tools (`X / Y`), skills, knowledge bases, MCP servers, channels (with any pending QR login), and heartbeat. It has two actions:

- **Adjust settings** opens the edit dialog for the new resource.
- **Start conversation** runs the caller's start action: open a chat for the library, the Agent page, and the conversation picker; select the new item for the selectors; open a chat for marketplace templates.

`onSubmit` returns the created resource's ID so the wizard can show it. Every caller of the wizard supplies its start action.

### Create payload

The create values gain `mcpServerIds`, and `enableWebSearch` for Assistants. Agents also gain `disabledTools`, reply language, heartbeat settings, environment variables, and channels. All default to empty or off.

- Agents send `mcps` when the runtime supports MCP, plus the existing `disabledTools` and `configuration` fields.
- Assistants send `mcpServerIds`. When MCP servers or web search are selected, they also send the matching `settings`.
- Selected featured marketplace MCP servers that are not installed yet are installed first, through the same path as the marketplace page, and their new IDs are sent like any other selected server. The main process resolves the preset and returns one installed ID to concurrent callers. Manual create waits for its current draft’s pending installs before advancing, and closing the draft discards its pending bindings. A failed install prevents auto create from saving a resource.

## Alternatives considered

- **Agent self-configures at runtime.** This would ship a built-in `SKILL.md` and extend `mcp__cherry-tools__config` with avatar, prompt, and skill actions, then open a first session in which the Agent configures itself. Rejected because Assistants have no agent runtime, so the same flow would need two mechanisms. It is also slower, and it widens a tool that runs without approval.
- **Cherry Assistant `create_agent`.** The tool only accepts `name`, `description`, `instructions`, and `model`. It exists only for the built-in Cherry Assistant and cannot create Assistants.
- **Structured output through `ai.text.generate`.** This would be more reliable than parsing JSON out of text. However, the IPC route has no output-schema option, so it is an upstream change left for a separate decision. Text JSON with zod validation works on every provider.
- **Generate with the user-selected model.** Agent-only models may not serve `ai.text.generate`, so the default model is used instead, as it is for prompt polishing.
- **Enable all installed skills and leave knowledge bases and MCP for the user.** This is what the prototype first drew. Letting the model choose from the installed catalogs gives a configuration that fits the purpose, and everything stays editable.
- **Claude Agent as the wizard's runtime.** The prototype's tools page lists Claude Agent's 17 tools, but its prompt page shows the Pi prompt. Pi Durable is the product's create runtime, and its prompt can be assembled as text; the Claude Agent base prompt is an SDK preset that cannot be shown.
- **Assemble the full prompt in the renderer.** The prototype copies the assembly into the renderer. A copy drifts from the runtime; the main-process route reuses the runtime's own builders.
- **Create draft channels first and bind them on submit.** Cancelling would leave orphaned channels and QR sessions. Creating them with the Agent in one transaction avoids that.
- **Defer channels to after creation.** Simpler, but the prototype makes channels part of setting up an Agent, and only QR login needs the Agent to exist.

## Verification

- AC1 — `src/renderer/components/resourceCatalog/dialogs/create/steps/AutoCreateEntry.tsx`, `src/renderer/components/resourceCatalog/dialogs/create/ResourceCreateWizard.tsx`, and `src/renderer/components/resourceCatalog/dialogs/create/__tests__/ResourceCreateWizard.test.tsx` verify the shared entry view and Auto create enablement.
- AC2 — `src/renderer/components/resourceCatalog/dialogs/create/ResourceCreateWizard.tsx` and `src/renderer/components/resourceCatalog/dialogs/create/__tests__/ResourceCreateWizard.test.tsx` verify Manual create carries over avatar, name, model, and purpose.
- AC3 — `src/renderer/utils/resourceCatalog/autoConfigure.ts`, `src/renderer/utils/resourceCatalog/__tests__/autoConfigure.test.ts`, and `src/renderer/components/resourceCatalog/dialogs/create/__tests__/ResourceCreateWizard.test.tsx` verify validated auto-create submission and user-override precedence.
- AC4 — `src/renderer/utils/resourceCatalog/autoConfigure.ts` and `src/renderer/utils/resourceCatalog/__tests__/autoConfigure.test.ts` drop unknown catalog IDs and never accept `bypassPermissions`.
- AC5 — `src/renderer/utils/resourceCatalog/autoConfigure.ts` and `src/renderer/utils/resourceCatalog/__tests__/autoConfigure.test.ts` fall back to kind default avatars on flag, multi-character, or non-emoji values.
- AC6 — `src/renderer/components/resourceCatalog/dialogs/create/ResourceCreateWizard.tsx` and `src/renderer/components/resourceCatalog/dialogs/create/__tests__/ResourceCreateWizard.test.tsx` handle generation errors, empty outputs, and timeouts without creating a resource.
- AC7 — `src/shared/ai/agentCreateCommand.ts`, `src/renderer/utils/resourceCatalog/assistantForm.ts`, and `src/renderer/utils/resourceCatalog/__tests__/assistantForm.test.ts` map MCP servers and Assistant web search into create payloads.
- AC8 — Shipped in PR #24379 and follow-ups (`src/renderer/utils/resourceCatalog/autoConfigure.ts` and `src/renderer/components/resourceCatalog/dialogs/create/ResourceCreateWizard.tsx`).
- AC9 — Shipped renderer locale catalogs under `src/renderer/i18n/locales/` include all create-flow strings and pass repository i18n checks.
- AC10 — `src/renderer/components/resourceCatalog/dialogs/create/steps/CreateAvatarPicker.tsx` and `src/renderer/components/resourceCatalog/dialogs/create/steps/__tests__/CreateAvatarPicker.test.tsx` verify default avatars and random-emoji selection.
- AC11 — `src/renderer/components/resourceCatalog/dialogs/create/steps/BasicInfoStep.tsx`, `src/renderer/components/resourceCatalog/dialogs/create/steps/__tests__/BasicInfoStep.test.tsx`, and `src/renderer/components/resourceCatalog/dialogs/create/__tests__/ResourceCreateWizard.test.tsx` verify System Prompt prefill and basic-step layout.
- AC12 — `src/renderer/components/resourceCatalog/dialogs/create/ResourceCreateResult.tsx` and `src/renderer/components/resourceCatalog/dialogs/create/__tests__/ResourceCreateWizard.test.tsx` verify the result page summary, Adjust settings, and Start conversation actions.
- AC13 — `src/renderer/components/resourceCatalog/dialogs/create/ResourceCreateWizard.tsx` and `src/renderer/components/resourceCatalog/dialogs/create/__tests__/ResourceCreateWizard.test.tsx` verify all Agent wizard steps and command payload mapping.
- AC14 — `src/renderer/components/resourceCatalog/dialogs/create/steps/ToolsStep.tsx` and `src/renderer/components/resourceCatalog/dialogs/create/__tests__/ResourceCreateWizard.test.tsx` verify `disabledTools` and inactive feature badges.
- AC15 — `src/renderer/components/resourceCatalog/dialogs/create/steps/CapabilityStep.tsx`, `src/renderer/components/resourceCatalog/dialogs/create/steps/KnowledgeStep.tsx`, `src/renderer/components/resourceCatalog/dialogs/create/steps/McpStep.tsx`, and `src/renderer/components/resourceCatalog/dialogs/create/steps/__tests__/CapabilityStep.test.tsx` verify search filtering, Enable all, and add menus.
- AC16 — `src/renderer/components/resourceCatalog/dialogs/create/steps/ChannelsStep.tsx`, `src/main/data/services/AgentService.ts`, and `src/renderer/components/resourceCatalog/dialogs/create/__tests__/ResourceCreateWizard.test.tsx` verify transactional channel creation with the Agent.
- AC17 — `src/renderer/components/resourceCatalog/dialogs/create/steps/AdvancedStep.tsx` and `src/main/ai/runtime/agentPromptPreview.ts` verify assembled Pi Durable System Prompt preview.
- AC18 — `src/renderer/components/resourceCatalog/dialogs/create/steps/AdvancedStep.tsx` and `src/renderer/components/resourceCatalog/dialogs/create/__tests__/ResourceCreateWizard.test.tsx` verify reply language and environment variables (heartbeat was subsequently retired into scheduled tasks in PR #27965).
- AC19 — Shipped across PR #24379, #24491, #24511, and #24543 connecting wizard creation directly to `AgentEditDialog.tsx`.
- AC20 — `src/renderer/components/resourceCatalog/dialogs/create/steps/McpStep.tsx`, `src/renderer/utils/resourceCatalog/autoConfigure.ts`, and `src/renderer/components/resourceCatalog/dialogs/create/__tests__/ResourceCreateWizard.test.tsx` verify configuration-free featured MCP installation.
- AC21 — `src/renderer/components/resourceCatalog/dialogs/create/steps/CreateAvatarPicker.tsx`, `src/renderer/components/resourceCatalog/dialogs/components/prepareAvatarImage.ts`, and `src/renderer/components/resourceCatalog/dialogs/create/steps/__tests__/CreateAvatarPicker.test.tsx` verify create-flow image upload and shared edit picker.

## Consequences

- Model quality varies. Weak models may return prose or poor JSON. The parser rejects it and Manual create stays one click away.
- Generation reads installed skills, knowledge bases, and MCP server names and descriptions and sends them to the default model's provider. This is the same exposure as any chat that lists those resources, but it now happens at create time.
- Auto create can enable MCP servers and skills the user did not inspect. Skills and knowledge bases are limited to what the user already installed. MCP servers can also come from the featured marketplace list, which auto create installs without asking; only servers that need no configuration qualify, and everything stays editable afterwards.
- One extra model call adds latency (usually a few seconds) and token cost to each auto create.
- The emoji picker restyle and the hidden flag apply everywhere the shared picker is used, including the user profile.
- The result page adds one click before a chat opens for callers that used to open it directly.
- Creating channels with the Agent widens the create command and its transaction. A channel that fails validation fails the whole create, so the wizard validates channel forms before submitting.
- The prompt preview reads the same files the runtime reads (workspace `system.md`, memories, bootstrap state). For a new Agent it uses the default workspace, so the preview can differ once the user picks another workspace for a session.
