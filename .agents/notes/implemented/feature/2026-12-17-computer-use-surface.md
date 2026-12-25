# Agent Note: Make Computer Use controls discoverable across observation pages

Status: implemented

English | [中文](2026-12-17-computer-use-surface.zh.md)

## Problem

An agent inspecting a mailbox received 57 of 114 captured accessibility nodes. The search control appeared on the next page. Refreshing restarted pagination, a lookup returned undefined, and the agent tried a shell command. The distinction between page size, native truncation and coverage of a virtual list matters even when a program suppresses output. A successful input receipt also leaves the result of a search or submission uncertain.

The [window task proposal](../../proposed/feature/2026-12-15-computer-use-window-tasks.md) owns consent, method selection and the window lifecycle. Chat and Agent share the same control discovery path, including when the runtime lacks window selection.

## Decision

### Binding and discovery

Keep the existing JavaScript tool, sandbox, per-call authorization and enabled capability checks. On binding, return a preview and concise instructions for the actual target capabilities. Show one asynchronous query and its result shape. Treat all UI strings as untrusted data. Keep detailed platform rules, paging and advanced examples accessible via `computer.documentation()`. A requested operating method survives follow-ups. On failure observe again, report uncertainty and ask before switching methods. Independently authorized tools remain available.

### Control contract

Start with `var app = await computer.getApp("Mail")`. In the next cell use `await app.query({role: "AXTextField"})`. Inspect `matches`, `matchCount` and `incomplete`. A query covers the bounded accessibility capture even when the preview omits the field. Use exact role, name, value or action constraints. A control query cannot search an application's underlying records. Count only verified coverage. Report omissions and native truncation separately. Keep silent observations available to the program with `emit: false`, retaining warnings in model output.

On a compatible runtime expose the observed window's query, locator, verification and wait operations directly through the app proxy. Also keep explicit window selection for other windows. Both paths use the same window operation implementation. A locator resolves a unique match again at action time. Use `await app.locator({role: "AXTextField"}).setValue("example")` only after checking the target. Treat query matches as evidence. A new run or rebind expires window targets. Never redirect an expired action to another window.

When window selection is unavailable, provide bounded exact queries across captured nodes with explicit evidence when limits are reached. Keep the existing page, screenshot and ref methods. Advertise only supported mutations. Use the normal host path for every read, including cached reads. Retain cursor invalidation across actions, aliases and refreshes. Never synthesize an unsupported native operation or grant an actionable ref to unseen data.

### Effects and recovery

Preserve legacy receipt fields. Distinguish successful dispatch from observed outcome and independent commit evidence. An unchanged view, a missing marker or a timeout cannot establish submission. Do not retry uncertain input. Keep failures, cancellation and revocation visible even with silent output. Keep observation content and selector values out of operation traces.

### Runtime and settings

Cherry Studio uses the published 0.4.1 SDK and matching native packages. Runtime capabilities determine whether the host can bind a window. On macOS, pointer monitoring and Locked Use default to off. Users can turn off an existing choice even when its native capability becomes unavailable. Changing either option ends active tasks without blocking future turns. An unconfirmed coordinator shutdown stops peer tasks and blocks new tasks until cleanup finishes and the user acknowledges the failure. Reverting the client change requires no data migration.

## Alternatives considered

Reordering the full manual still leaves competing entry points. Sending every node to the model spends context on unrelated content. Guessing a window or retrying a failed write could affect the wrong target. Removing existing app methods would break retained scripts. A new model tool would duplicate the current host and authorization boundary.

## Consequences

Large native captures can remain partial. Applications can change after any observation. A short example can bias the model toward the wrong role. A retained JavaScript object can outlive the run that issued its window handle. Explicit scope, fresh selection, bounded output and separate outcome evidence limit these risks. Prompt guidance cannot guarantee that an agent will stay within the chosen method.

## Verification

- AC1 — `ComputerAutomationSession.test.ts` and the automation adapter tests cover the initial preview, capability-specific methods, explicit reference retrieval and browser-only operation.
- AC2 — QuickJS finds a field outside the preview and exposes coverage separately from silent content. Restricting fallback queries to the displayed page broke both field discovery and match counts.
- AC3 — The installed SDK with simulated native transport exercises app and window queries, locator actions, verification and waits. Ambiguous and expired targets cannot dispatch.
- AC4 — REPL and service tests exercise cursor, alias and run invalidation, revocation and user stop.
- AC5 — Receipt tests distinguish dispatch from commit, check changed and unchanged markers and reject replay of uncertain input.
- AC6 — In 24 synthetic DeepSeek Flash next-step requests, direct queries rose from 0/12 to 9/12. QuickJS replay with SDK 0.4.0 found the hidden field in nine candidate programs. Three only requested documentation. The same six scenarios were reused for tuning under two capability profiles. These results measure next-step choice, with no live mailbox, task completion or native timing claim.
