# Agent Note: Keep a built-in skill disabled for one Agent

Status: implemented

English | [中文](2026-12-02-per-agent-builtin-skills.zh.md)

## Problem

The skill picker locked every built-in skill during Agent creation. Editing an Agent also locked a built-in as soon as it was selected. The create command could enable skills, but had no way to record an exception to the built-in default. [Issue #26011](https://github.com/CherryHQ/cherry-studio/issues/26011)

## Decision

The create command accepts optional `disabledSkillIds`. The Agent and its explicit skill choices are saved in the same transaction. A built-in with no per-Agent row still inherits its default. The wizard uses that same rule for its switches, prompt preview and result page.

## Alternatives considered

Treating every ID missing from `skillIds` as disabled would change the meaning of existing calls that pass only selected custom skills. Saving the opt-outs after creation would let the new Agent appear before its choices were saved.

## Consequences

An Agent can opt out of one built-in while other Agents keep using it. Existing Agents and create callers continue to use the same per-Agent table and defaults.

## Verification

- Regression — `CapabilityStep.test.tsx` and `SkillCatalogPicker.test.tsx`: toggle a built-in off and on during creation and editing.
- Regression — `AgentService.test.ts`: create two Agents with different choices and read their effective skills from the database.
- Regression — `durablePromptPreview.test.ts` and `ResourceCreateWizard.test.tsx`: exclude an opted-out built-in from the new Agent's preview and creation summary.
