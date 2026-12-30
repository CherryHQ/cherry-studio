# Agent Note: Confirm Claude Code tool permissions with the running CLI

Status: implemented

English | [中文](2026-12-17-claude-permission-confirmation.zh.md)

## Problem

A managed policy can disable auto or full access. The CLI can still start successfully in default mode. If Cherry publishes the requested mode before confirmation, a tool can run under broader permissions than the CLI reports.

## Decision

Keep the managed session's tool policy pending until native init confirms the requested mode. Require the same confirmation from the SDK on a live switch. Deny tool execution while confirmation is pending and fail the operation on a mismatch. Keep the mandatory guard separate from advisory hooks so guard failures block execution.

Local Claude sessions send Cherry model credentials and browser MCP headers through SDK initialization. The selected executable must support that transport. Falling back to command-line flags would expose credentials in process arguments. Sessions using neither feature retain their existing startup path.

## Alternatives considered

Silently adopting the fallback would leave the selected mode inconsistent with the running session. Checking only at startup would leave the same gap during live changes.

## Consequences

Users must select an available mode when policy disallows their choice. An inline skill command that requires approval cannot run because it has no interactive approval step.

## Verification

- Regression — `desktopRuntime.integration.test.ts` exercises managed fallback for both modes and mid-turn changes with the native CLI.
- Regression — `settingsBuilder.test.ts` checks both approval paths before init and disabled shell access from a skill.
- Regression — `ClaudeConnection.test.ts` checks credential delivery at the minimum CLI versions and rejects unsupported or unrecognized versions before opening a native session.
