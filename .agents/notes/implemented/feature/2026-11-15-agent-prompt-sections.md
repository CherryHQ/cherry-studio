# Agent Note: Edit every part of a Pi Durable Agent's System Prompt

Status: implemented

English | [中文](2026-11-15-agent-prompt-sections.zh.md)

## Problem

The System Prompt page of a Pi Durable Agent (`PiPromptField`) shows the assembled prompt, but only the Agent's own instructions can be edited. The guidance Cherry writes around them (instruction precedence, reporting deliverables, creating Agents and changing settings, bootstrap, memories, citations) is read-only, so a user who wants different wording has no way to change it. A built-in Agent such as Cherry Assistant shows an empty instructions box, although its built-in prompt is what the runtime uses, and there is no way back to that prompt after editing. Unlike the other runtimes' prompt page, this page has no AI optimize.

## Decision

- The page leads with the Agent System Prompt and lists the other blocks by name, in the order the runtime sends them. A row is marked only when that matters: Edited for a block the user changed, Read-only for one that cannot be changed there. A block opens on its own page, titled in the dialog header, to edit or read.
- **Guidance blocks** (instruction precedence, reporting deliverables, creating Agents and changing settings, bootstrap, memories, citations) can be edited. An edit is saved for that Agent as an override in `configuration.prompt_overrides`, keyed by block. An edited block is marked as changed. Every editable page has a restore icon in its top right, enabled once there is an edit, which removes the override.
- An override replaces only a block the runtime would generate for the current settings. When a setting removes the block (for example, citations when no lookup tool is enabled), the override is kept but not sent.
- **The Agent System Prompt block** holds the Agent's instructions. For a built-in Agent without its own instructions, it shows the built-in prompt; editing it saves custom instructions, and Restore built-in prompt, a restore icon in the block's top right, clears them so the built-in prompt applies again.
- **AI optimize** is offered on every editable block and rewrites only that block with the default model; the result can be undone, as with the existing prompt polish.
- **The identity block** edits SOUL.md, USER.md, and FACT.md directly: one tab per file, editable at once, with one draft per file and an explicit Save. The block keeps following the files, and an unsaved file edit asks before Back leaves the block.
- **Other live blocks** (workspace instructions, skills, workspace system.md, reply language) can be edited the same way. Until edited, a page is captioned with what keeps the block current; an edited live block says it no longer updates automatically, and the restore icon brings the generated, updating block back.
- All three runtimes use the same editor for Cherry-owned prompt blocks and apply overrides to the blocks they actually assemble. The editor leaves SDK-owned prompt text and MCP server instructions out of the preview. Claude Code lets users disable the SDK's native system prompt while keeping Cherry and workspace instructions.
- The preview route returns each block's key, kind, and generated text, instead of the text before and after the instructions, so the page can show generated text, overrides, and resets per block. The token estimate uses the same variable expansion as the runtime. A conversation's model override takes precedence over the selected Agent model in the preview.
- Pi Durable sends the session workspace path in a read-only `<cwd>` section, matching Pi. A preview opened from a conversation uses that session's workspace. Catalog previews use the latest session or system workspace. [#25204](https://github.com/CherryHQ/cherry-studio/issues/25204)

## Alternatives considered

- Keep the live blocks and reply language read-only (rejected: users want to word every block themselves; an edited copy stops following its data or setting, so the page says so and the restore icon brings the updating block back).
- Save an edited copy of the identity block (rejected: memory would freeze; the identity block edits the files themselves instead).
- Expose SDK-owned prompts (rejected: the harness supplies them and their full text is not part of the editor contract).
- One AI optimize for the whole prompt (rejected: a whole-prompt rewrite is hard to review and would touch blocks the user did not mean to change).

## Verification

- AC1 — `src/renderer/components/resourceCatalog/dialogs/components/AgentPromptField.tsx`, `src/renderer/components/resourceCatalog/dialogs/components/__tests__/AgentPromptField.test.tsx`, and `src/main/ai/runtime/agentPromptPreview.ts` list prompt blocks in runtime order with dedicated per-block pages, read-only `<cwd>`, and live-block captions.
- AC2 — `src/shared/ai/agentForm.ts`, `src/shared/ai/__tests__/agentForm.test.ts`, `src/main/data/services/AgentService.ts`, `src/main/data/services/__tests__/AgentService.test.ts`, `src/main/ai/agents/prompt/buildAgentPrompt.ts`, and `src/main/ai/agents/prompt/buildAgentPrompt.test.ts` persist `configuration.prompt_overrides` and apply them at prompt assembly.
- AC3 — `src/main/data/services/__tests__/AgentService.test.ts`, `src/shared/ai/__tests__/agentForm.test.ts`, and `src/renderer/components/resourceCatalog/dialogs/components/__tests__/AgentPromptField.test.tsx` verify removing overrides via the restore action brings back generated text.
- AC4 — `src/main/ai/agents/prompt/buildAgentPrompt.ts` and `src/main/ai/agents/prompt/buildAgentPrompt.test.ts` skip overrides for blocks not generated under current settings.
- AC5 — `src/renderer/components/resourceCatalog/dialogs/components/AgentPromptField.tsx`, `src/renderer/components/resourceCatalog/dialogs/components/__tests__/AgentPromptField.test.tsx`, and `src/renderer/components/resourceCatalog/dialogs/edit/__tests__/EditDialogs.test.tsx` display built-in prompts and support restoring them.
- AC6 — `src/renderer/components/resourceCatalog/dialogs/components/AgentPromptField.tsx` and `src/renderer/components/resourceCatalog/dialogs/components/__tests__/AgentPromptField.test.tsx` verify per-block AI optimize and undo.
- AC7 — `src/main/ai/agents/prompt/buildAgentPrompt.ts`, `src/main/ai/runtime/claudeCode/agentSessionWarmup.ts`, and `src/main/ai/runtime/claudeCode/__tests__/agentSessionWarmup.test.ts` apply Cherry block overrides across Pi, Pi Durable, and Claude Code while keeping MCP server instructions separate and supporting native prompt toggle.
- AC8 — Shipped renderer locale catalogs under `src/renderer/i18n/locales/` include all prompt-block titles, captions, and actions.
- AC9 — Shipped in PR #24567 and follow-ups (`src/renderer/components/resourceCatalog/dialogs/components/AgentPromptField.tsx` and `src/main/ai/agents/prompt/buildAgentPrompt.ts`).
- AC10 — `src/renderer/components/resourceCatalog/dialogs/components/AgentPromptField.tsx` and `src/renderer/components/resourceCatalog/dialogs/components/__tests__/AgentPromptField.test.tsx` verify direct `SOUL.md` / `USER.md` / `FACT.md` editing, explicit Save, and unsaved Back confirmation.

## Consequences

- An edited live block, such as skills, stops following later changes to its data; the page says so, and the restore icon brings the updating block back.

- An override does not follow later changes to the generated text, such as a new tool name; the changed mark and Restore auto-generated make this visible and recoverable.
- A user can remove guidance the Agent relies on, such as how to report deliverables; that is the user's explicit choice, and the block can be restored.
