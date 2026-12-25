# Agent Note: Remove the uninjected AI SDK `tool_exec` meta-tool

Status: implemented

English | [中文](2026-12-14-remove-ai-sdk-tool-exec.zh.md)

## Problem

The AI SDK tool registry defined a fourth meta-tool, `tool_exec`, next to `tool_search`, `tool_inspect`, and `tool_invoke`. It ran model-authored JavaScript in a `worker_threads` worker started from an `eval` source string, with every registry tool reachable through `tools.invoke`. `applyDeferExposition` never injected it, and no production code imported `createToolExecTool`. The tool registry reference said it was meant to return behind a Preference key once a concrete need appeared.

The chain was 632 lines across `meta/toolExec.ts`, `meta/exec/runtime.ts`, and `codeMode/runtime.ts`, `worker.ts`, and `schemaToTypeScript.ts`. Nothing else used `schemaToTypeScript.ts`. Two test files, 341 lines in total, tested only this chain. The worker orchestration was documented as not a security sandbox, so re-enabling it as it was would have exposed full Node privileges to model output.

## Decision

The AI SDK registry has no code-execution meta-tool. The three injected meta-tools are the whole meta surface, and `tool_invoke` is the only meta-tool that runs a registry tool and so the only runtime caller of `isApprovalGated` among them.

Code execution for agents belongs to the Pi agent runtime's native `codemode`. The name `tool_exec` stays readable where it already means Pi history: the renderer meta-tool views, `builtinToolAdapter`, `piBuiltinTools`' alias to `codemode`, `PiMessageMetadata`, and `packages/agent-runtime-pi-durable`.

## Alternatives considered

- Keep the code for a future Preference key: rejected. It had no caller and no plan, its tests kept dead code green, and any return needs a real execution boundary rather than this worker.
- Move the worker under the sandbox package: rejected. The sandbox work targets process-level isolation through its own backends, not this in-process worker.

## Consequences

Users and models see no change, because the tool was never offered. A future AI SDK code-execution tool starts from a new decision with an actual isolation boundary. The deleted implementation remains in git history before this change.

## Verification

- AC1 — `git grep -nE "codeMode/|meta/exec|createToolExecTool|(^|[^_])TOOL_EXEC_TOOL_NAME|schemaToTypeScript" -- src packages` returns nothing.
- AC2 — `pnpm test:main src/main/ai/tools/adapters/aiSdk/exposition/__tests__/applyDeferExposition.test.ts src/main/ai/runtime/aiSdk/params/__tests__/assembleSystemPrompt.test.ts` passes.
