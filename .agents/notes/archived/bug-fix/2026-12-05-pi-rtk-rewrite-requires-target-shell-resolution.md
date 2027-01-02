# Agent Note: Pi RTK rewrites require target Bash resolution

Status: implemented

English | [中文](2026-12-05-pi-rtk-rewrite-requires-target-shell-resolution.zh.md)

## Problem

Pi Durable substituted RTK's rewrite, which contained a bare `rtk` token. In the reported Windows 11 installation, Pi's Bash could not resolve `rtk`, so `pwd && ls -la` failed with exit 127. `getShellEnv()` adds the managed shims directory and Cherry Studio's `MISE_*` variables. `mergePiShellExecutionEnv()` treats any `MISE_*` key as caller ownership and removes the shims directory from `PATH`. On POSIX the Bash login-path prefix restores discovery in this case. Windows has no such prefix.

## Decision

The desktop-bound `rewriteBashCommand` on `PiApprovalContext` accepts an RTK rewrite only if the original tool argument contains no recognized `PATH` assignment marker and Bash resolves `rtk` to an executable regular file at an absolute path. The marker check covers bare and quoted `PATH` names with `=` or `+=`. The probe uses the tool's working directory and login-path prefix. It inherits the shell environment with `BASH_ENV` explicitly cleared to suppress that startup hook during discovery. If the effective `BASH_ENV` is nonempty, the desktop skips the probe because the hook can change what the approved shell resolves. A detected marker, missing candidate, configured hook, failed lookup, timeout, or launch error keeps the original command byte for byte.

## Alternatives considered

- Qualify the rewritten token with an absolute path. This changes shared rewrite output visible to Claude Code, and token substitution can break quoting, `bash -c`, and compound commands.
- Change the double environment merge or restore the shims directory. This exposes unrelated tools and can change which `bash` or `powershell` resolves.
- Disable the rewrite. This loses output compression where Bash can resolve `rtk`.

## Consequences

Bash calls retain compression when the executable-file check succeeds. A missing, non-executable, or relatively resolved `rtk` falls back to plain Bash output. A later `cd` can invalidate a relative lookup even when `PATH` itself stays the same. Any nonempty `BASH_ENV` silently disables compression. The lookup checks discovery at shell startup. RTK can still disappear while an approval card is open, and a script can change its own search path later through `source`, `eval`, or `unset PATH`. A recognized `PATH` assignment marker in data, such as a `printf` string, can also skip compression. The marker check avoids parsing shell syntax.

## Verification

- Regression — `pnpm test:main src/main/ai/runtime/piDurable/durableDesktop.test.ts src/main/ai/runtime/piDurable/piApprovalFacts.test.ts src/main/ai/runtime/piDurable/piShell.test.ts src/main/utils/__tests__/rtk.test.ts` passed 148 tests covering the executable-file check, original command fallback for quoted and appended `PATH` assignments, relative lookup before `cd`, startup-hook suppression before denial, whitespace-only `BASH_ENV`, and approval arguments.
- Regression — `pnpm test:main src/main/utils/__tests__/rtk.test.ts src/main/ai/runtime/claudeCode/__tests__/settingsBuilder.test.ts src/main/ai/runtime/claudeCode/__tests__/bashOutcomeRecording.test.ts src/main/ai/runtime/claudeCode/__tests__/guardRules.test.ts` passed 360 tests for shared RTK and Claude Code behavior.

The probe suppresses `BASH_ENV`, but Bash 3.2 can still source `.bashrc` through its remote-shell startup path. The case that was measured is `SSH_CLIENT` with `SHLVL=0`; Bash also recognizes `SSH2_CLIENT`, and an unset `SHLVL` can satisfy the same check, so this is a class of launch conditions rather than one variable. Cherry Studio's own launch does not produce any of them.

The reporter's Windows 11 installation has not been retested. The POSIX Bash integration tests skip when `/bin/bash` or `/bin/ls` is absent.
