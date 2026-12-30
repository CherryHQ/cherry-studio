# Agent Note: Preserve Computer Use intent and target individual windows

Status: implemented

English | [中文](2026-12-15-computer-use-window-tasks.zh.md)

## Problem

A request to use Computer Use for a large mailbox can drift into shell scripts after a single inspection. A changing foreground window can also redirect subsequent work. Printing every accessibility page makes it difficult to inspect many rows and report only verified results.

## Decision

Keep the user's choice of method with the active task through follow-ups and compaction. Explain recovery in the enabled Automation REPL description and teach bounded collection in the skill. A catalog entry or an agent reading a skill carries no user intent. Ask before changing a requested method. Keep independently authorized tools available.

Extend the existing QuickJS host over the [SDK proposal](https://github.com/CherryHQ/cherry-computer-use/pull/42). Discover support per client and runtime. Bind windows to an approved app session, resolve selectors again before actions, and retain evidence of incomplete observations. Allow programs to suppress observation bodies with `emit: false`. Preserve action receipts, errors and stop decisions. Recheck [app consent](../../implemented/feature/2026-11-13-computer-use-app-approval.md) before accessing cached data or dispatching input. Serialize conflicting desktop operations across owners outside approval waits.

## Alternatives considered

A mode picker adds another preference and cannot express a one-task instruction. A shell filter cannot reliably infer why a command was requested. Giving the guest a native client would bypass host checks.

## Consequences

Guidance cannot enforce the behavior of an independent shell. Platform support varies with the installed SDK and runtime. A successful dispatch alone cannot establish the result of a task.

## Verification

- AC1 — `packages/aiCore/src/core/context/prompts.ts`, `src/main/ai/mcp/servers/automationRepl.ts`, `src/main/ai/mcp/servers/__tests__/automationRepl.test.ts`, `src/main/ai/tools/automationRepl.ts`, `src/main/ai/tools/adapters/aiSdk/builtin/__tests__/AutomationReplTools.test.ts`, and `resources/skills/cherry-computer/SKILL.md` preserve method choice and recovery guidance when enabled, omit guidance when disabled, and keep Bash independently available.
- AC2 — `src/main/services/ComputerUseService.ts`, `src/main/services/automation/ComputerWindow.ts`, `src/main/services/automation/ComputerAutomationSession.ts`, `src/main/services/automation/__tests__/ComputerAutomationSession.test.ts`, and `resources/skills/cherry-computer/references/windows.md` implement capability discovery, window inventory, scoped queries, locators, AX change verification, stale-target fail-closed checks, and older-client fallback.
- AC3 — `src/main/services/automation/AutomationReplService.ts`, `src/main/services/automation/ComputerAutomationSession.ts`, and `src/main/services/automation/__tests__/ComputerAutomationSession.test.ts` verify `emit: false` selective output, preserved pagination warnings/errors/receipts, and incomplete coverage reporting.
- AC4 — `src/main/services/ComputerUseApproval.ts`, `src/main/services/ComputerUseService.ts`, `src/main/services/__tests__/ComputerUseService.approval.test.ts`, and `src/main/services/__tests__/ComputerUseService.control.test.ts` verify revocation/cancellation/stop enforcement, non-blocking approval waits for other authorized apps, and serialized conflicting dispatches.
- AC5 — `src/main/services/automation/AutomationReplService.ts`, `src/main/services/automation/utilityEntries/AutomationKernel.ts`, `src/main/ai/streamManager/AiStreamManager.ts`, and `src/main/services/automation/__tests__/ComputerAutomationSession.test.ts` verify trace metadata correlation without copying private observation/input values and zero overhead when tracing is disabled.
- AC6 — `src/main/services/automation/README.md`, `src/main/services/ComputerUseService.ts`, and `src/main/services/automation/__tests__/ComputerAutomationSession.test.ts` document runtime capability probing and separate synthetic/replay checks from platform device verification.
