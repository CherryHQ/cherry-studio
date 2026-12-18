# Agent Note: Preserve Computer Use intent and target individual windows

Status: proposed

English | [中文](2026-12-15-computer-use-window-tasks.zh.md)

## Problem

A request to use Computer Use for a large mailbox can drift into shell scripts after a single inspection. A changing foreground window can also redirect subsequent work. Printing every accessibility page makes it difficult to inspect many rows and report only verified results.

## Proposal

Keep the user's choice of method with the active task through follow-ups and compaction. Explain recovery in the enabled Automation REPL description and teach bounded collection in the skill. A catalog entry or an agent reading a skill carries no user intent. Ask before changing a requested method. Keep independently authorized tools available.

Extend the existing QuickJS host over the [SDK proposal](https://github.com/CherryHQ/cherry-computer-use/pull/42). Discover support per client and runtime. Bind windows to an approved app session, resolve selectors again before actions, and retain evidence of incomplete observations. Allow programs to suppress observation bodies with `emit: false`. Preserve action receipts, errors and stop decisions. Recheck [app consent](2026-11-13-computer-use-app-approval.md) before accessing cached data or dispatching input. Serialize conflicting desktop operations across owners outside approval waits.

## Alternatives considered

A mode picker adds another preference and cannot express a one-task instruction. A shell filter cannot reliably infer why a command was requested. Giving the guest a native client would bypass host checks.

## Acceptance criteria

- AC1 — Enabled topic and agent tools explain method choice and recovery across turns. Disabled tools omit Computer Use guidance. Bash remains independently available. (verification: unit and request replay)
- AC2 — A compatible SDK exposes window inventory, scoped queries, locators, AX changes and verification. Stale targets fail closed. Older clients keep the existing app API. (verification: integration)
- AC3 — Selective output preserves pagination warnings, errors and receipts. A replay deduplicates overlapping mail pages and reports incomplete coverage honestly. (verification: unit and QuickJS replay)
- AC4 — Revocation, cancellation and stop prevent later reads or input. Waiting for approval leaves other authorized apps free to act. Conflicting dispatches never overlap. (verification: unit)
- AC5 — Trace metadata associates completed operations with a later failure without copying private observation or input values. Disabled tracing adds no records. (verification: unit)
- AC6 — Record packaged macOS, Windows and Linux results separately from synthetic and model replays. Check actual delivery, activity and unsupported capabilities. (verification: device)

## Risks

Guidance cannot enforce the behavior of an independent shell. Platform support varies with the installed SDK and runtime. A successful dispatch alone cannot establish the result of a task.
