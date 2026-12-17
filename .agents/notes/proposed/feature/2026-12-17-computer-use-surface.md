# Agent Note: Make Computer Use controls discoverable across observation pages

Status: proposed

English | [中文](2026-12-17-computer-use-surface.zh.md)

## Problem

An agent inspecting a mailbox received 57 of 114 captured accessibility nodes. The search control appeared on the next page. Refreshing restarted pagination, a lookup returned undefined, and the agent tried a shell command. The distinction between page size, native truncation and coverage of a virtual list matters even when a program suppresses output. A successful input receipt also leaves the result of a search or submission uncertain.

The [window task proposal](2026-12-15-computer-use-window-tasks.md) owns consent, method selection and the window lifecycle. This proposal extends its model interface. Chat and Agent should teach the same short path from a bound application to a control, including on clients without the window SDK.

## Proposal

### Binding and discovery

Keep the existing JavaScript tool, sandbox, per-call authorization and enabled capability checks. On binding, return a preview and concise instructions for the actual target capabilities. Show one asynchronous query and its result shape. Treat all UI strings as untrusted data. Keep detailed platform rules, paging and advanced examples accessible via `computer.documentation()`. A requested operating method survives follow-ups. On failure observe again, report uncertainty and ask before switching methods. Independently authorized tools remain available.

### Control contract

Start with `var app = await computer.getApp("Mail")`. In the next cell use `await app.query({role: "AXTextField"})`. Inspect `matches`, `matchCount` and `incomplete`. A query covers the bounded accessibility capture even when the preview omits the field. Use exact role, name, value or action constraints. A control query cannot search an application's underlying records. Count only verified coverage. Report omissions and native truncation separately. Keep silent observations available to the program with `emit: false`, retaining warnings in model output.

On a compatible runtime expose the observed window's query, locator, verification and wait operations directly through the app proxy. Also keep explicit window selection for other windows. Both paths use the same window operation implementation. A locator resolves a unique match again at action time. Use `await app.locator({role: "AXTextField"}).setValue("example")` only after checking the target. Treat query matches as evidence. A new run or rebind expires window targets. Never redirect an expired action to another window.

On older clients, provide bounded exact queries across captured nodes with explicit evidence when limits are reached. Keep the existing page, screenshot and ref methods. Advertise only supported mutations. Use the normal host path for every read, including cached reads. Retain cursor invalidation across actions, aliases and refreshes. Never synthesize an unsupported native operation or grant an actionable ref to unseen data.

### Effects and recovery

Preserve legacy receipt fields. Distinguish successful dispatch from observed outcome and independent commit evidence. An unchanged view, a missing marker or a timeout cannot establish submission. Do not retry uncertain input. Keep failures, cancellation and revocation visible even with silent output. Keep observation content and selector values out of operation traces.

### Delivery and evaluation

Ship the model interface in the client with capability detection. Verify both the pinned package and the matching local window SDK before changing the dependency. Roll back by reverting the client change without a migration. No additional modes, application-specific selectors, shell filters or native protocol changes are required. A dedicated native invoke operation, input timing and a shared helper need separate upstream validation.

Use synthetic tasks with hidden controls, duplicate names, changed windows, delayed results and unchanged submissions. Measure next-operation choice, invalid calls, extra captures, input tokens, method changes, false success and task completion separately. Record the model, tool set, SDK and fixture. Separate single-step model probes, QuickJS execution, native tests and packaged end-to-end evidence.

## Alternatives considered

Reordering the full manual still leaves competing entry points. Sending every node to the model spends context on unrelated content. Guessing a window or retrying a failed write could affect the wrong target. Removing existing app methods would break retained scripts. A new model tool would duplicate the current host and authorization boundary.

## Acceptance criteria

- AC1 — First binding gives a bounded preview and capability-specific query guidance. Explicit documentation restores the detailed reference. Browser-only use remains independent. (verification: QuickJS and adapters)
- AC2 — An exact query finds a control beyond the preview on the pinned SDK. Results distinguish missing, unavailable, truncated and limited data. Silent reads expose coverage without echoing node content. (verification: QuickJS replay)
- AC3 — An app bound on the window SDK supports the same query, locator, verify and wait behavior as the observed window. A stale target or ambiguous write cannot dispatch to another control. (verification: SDK integration)
- AC4 — Existing ref and cursor workflows remain supported. Revocation, stop, alias invalidation and new runs cannot resurrect cached authority. (verification: service and REPL tests)
- AC5 — Successful input alone reports no verified business effect. Independent verification and commit evidence survive output shaping. An uncertain action is never replayed. (verification: receipt and failure replay)
- AC6 — Compare equivalent synthetic next-step requests before and after the change and report limits separately from task completion and native performance. (verification: model replay)

## Risks

Large native captures can remain partial. Applications can change after any observation. A short example can bias the model toward the wrong role. A retained JavaScript object can outlive the run that issued its window handle. Explicit scope, fresh selection, bounded output and separate outcome evidence limit these risks. Prompt guidance cannot guarantee that an agent will stay within the chosen method.
