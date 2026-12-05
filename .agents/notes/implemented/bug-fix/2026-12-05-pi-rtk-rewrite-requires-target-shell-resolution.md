# Agent Note: Pi RTK rewrites require target Bash resolution

Status: implemented

English | [中文](2026-12-05-pi-rtk-rewrite-requires-target-shell-resolution.zh.md)

## Problem

Pi Durable substituted RTK's rewrite, which contained a bare `rtk` token. In the reported Windows 11 installation, Pi's Bash could not resolve `rtk`, so `pwd && ls -la` failed with exit 127. `getShellEnv()` adds the managed shims directory and Cherry Studio's `MISE_*` variables. `mergePiShellExecutionEnv()` treats any `MISE_*` key as caller ownership and removes the shims directory from `PATH`. On POSIX the Bash login-path prefix restores discovery in this case. Windows has no such prefix.

## Decision

The desktop-bound `rewriteBashCommand` on `PiApprovalContext` accepts an RTK rewrite only if the original tool argument passes the literal `PATH=` marker check and `command -v rtk` exits 0 in the same Bash configuration the tool uses, including its environment, working directory, and login-path prefix. A detected marker, missing candidate, nonzero exit, timeout, or launch error keeps the original command byte for byte.

## Alternatives considered

- Qualify the rewritten token with an absolute path. This changes shared rewrite output visible to Claude Code, and token substitution can break quoting, `bash -c`, and compound commands.
- Change the double environment merge or restore the shims directory. This exposes unrelated tools and can change which `bash` or `powershell` resolves.
- Disable the rewrite. This loses output compression where Bash can resolve `rtk`.

## Consequences

Bash calls retain compression where `rtk` resolves and return plain Bash output where a missing `rtk` would have caused exit 127. The lookup checks discovery at shell startup. RTK can still disappear while an approval card is open, and a script can change its own search path later through `source`, `eval`, or `unset PATH`. A literal `PATH=` marker in data, such as a `printf` string, can also skip compression. The marker check avoids parsing shell syntax.

## Verification

- Regression — `pnpm test:main src/main/ai/runtime/piDurable/durableDesktop.test.ts src/main/ai/runtime/piDurable/piApprovalFacts.test.ts src/main/ai/runtime/piDurable/piShell.test.ts` passed 121 tests covering the target Bash lookup, original command fallback, and approval arguments.
- Regression — `pnpm test:main src/main/utils/__tests__/rtk.test.ts src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts src/main/ai/runtime/claudeCode/__tests__/bashOutcomeRecording.test.ts src/main/ai/runtime/claudeCode/__tests__/guardRules.test.ts` passed 360 tests for shared RTK and Claude Code behavior.

The reporter's Windows 11 installation has not been retested. The POSIX Bash integration tests skip when `/bin/bash` or `/bin/ls` is absent.
