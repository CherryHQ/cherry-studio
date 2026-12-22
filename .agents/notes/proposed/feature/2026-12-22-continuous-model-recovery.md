# Agent Note: Opt in to continuous recovery for transient model failures

Status: proposed

English | [中文](2026-12-22-continuous-model-recovery.zh.md)

## Problem

A user can wait through a short provider outage without leaving the conversation. Today, when the configured retry budget runs out, the user must decide whether to submit again. In a tool-assisted turn that decision is difficult: a reply that vanished does not establish that an action never ran.

The [model retry policy](../../../../docs/dev/references/ai/model-retry.md) already owns finite retries and configured fallbacks. The [Agent stream recovery proposal](../architecture/2026-11-28-agent-model-stream-recovery.md) describes recovery after content has crossed the Gateway. The missing product decision is whether a user can keep waiting for a recoverable failure **without submitting a new turn**. This proposal adds that choice, not another retry loop.

## Proposal

### One opt-in control

Show **Keep retrying transient failures** under the existing model retry setting. Default it to off, including on upgrade. Keep the saved finite budget when switching modes. Explain that requests may incur further charges. Turning the option off cancels pending continuous retries without cancelling an already successful response. The existing Stop action remains available while waiting.

Apply only to Chat and trusted desktop Agent generations whose retry owner explicitly supports the policy. An explicit `maxRetries: 0`, a disabled parent setting or an unsupported caller always wins. Do not change public Gateway requests, provider checks, images, embeddings, scheduled runs or external SDK retry policies.

### One owner per failure

Preserve the [dispatch and lifecycle boundaries](../../implemented/architecture/2026-11-28-model-retry.md). Use the existing request repair limits and ordered fallback choices. Once eligible finite attempts are exhausted, only the current owner may schedule another attempt for a classified transient failure. Never restart a completed tool step, cycle through previously rejected routes or use a different credential to shorten a cooldown. If no eligible target remains, stop.

Before content is committed, retry only known transient failures such as an overload or a recoverable transport interruption. Use an abortable delay with jitter and a local backoff cap. An explicit provider deadline is a lower bound, even when it exceeds that cap. Recheck cancellation, route binding and target eligibility immediately before sending. A provider no-retry instruction, invalid credentials, a permission or safety refusal, a hard billing limit, or an unknown outcome for a side effect ends continuous recovery. Unknown errors are not evidence of a temporary outage.

After content has been forwarded, the model wrapper must not start another request. Only an existing generation checkpoint that can exclude unfinished output and preserve committed tool results may resume the same generation. Otherwise surface the interruption. Do not infer a safe checkpoint from an empty reply, an idle timer or the absence of a tool result.

### Empty and stalled responses

Before public output, treat a clean stop without text, reasoning, files or tool work as an empty result only when the adapter can distinguish it from a refusal, truncation or intentional silence. Allow a no-progress timeout of 1, 3, 5 or 10 minutes, defaulting to 5. Meaningful deltas reset the timer; heartbeats do not. Cancel only the stalled attempt. If a remote tool could have acted or the owner cannot exclude duplicate execution, stop instead of retrying. A speculative preview must remain distinguishable from committed output and be withdrawn on failure.

Allow an advanced local preview for additional status codes and provider-specific text rules. Match only bounded error metadata. Explicit stop rules take priority. A user rule cannot override a provider restriction, shorten a wait, authorize a replay or act on prompt text.

### Visible waiting state

Reuse the retry status in the current conversation. Show the attempt number, a safe reason category, the remaining wait and whether dispatch has started. Keep at most six recent entries for this call. Do not show raw error bodies, credentials, request headers, prompts or endpoint URLs. A late timer or settlement from an earlier attempt cannot start a request or clear a newer status.

## Alternatives considered

- Raise the numeric limit. A large number still gives no guidance about which failures are safe to repeat or who owns cancellation.
- Retry all errors except invalid keys. This can repeat side effects and ignore billing, policy and permission refusals.
- Add a switch for each failure class. Independent switches can disagree about whether the same generation should resume.

## Acceptance criteria

- AC1 — A fresh profile and an upgraded profile keep the current finite behavior. Toggling continuous recovery preserves the saved budget. Disabling the parent setting, specifying `maxRetries: 0` or using an excluded caller never enables the new policy. (verification: unit, owner: retry policy)
- AC2 — In a simulated outage that outlasts the finite budget, the enabled policy can deliver one answer under the original input. Native repairs remain bounded, configured fallback order is preserved and each failure has one retry owner. (verification: unit, owner: model dispatch)
- AC3 — With a fake clock, no request starts before a provider deadline longer than the local cap. Stopping, disabling the option or invalidating the target while waiting prevents a stale dispatch, including after a late timer fires. (verification: unit, owner: retry scheduling)
- AC4 — Explicit refusal, invalid credentials, a hard billing limit, an unknown error or an uncertain tool outcome produces no continuous retry, even if a fallback is configured. (verification: unit, owner: failure classification)
- AC5 — After partial output, the wrapper does not replay the request. A supported checkpoint keeps the original run and committed tool result, excludes unfinished text and executes the tool once. Without such a checkpoint, the interruption remains visible. (verification: Electron, owner: Agent runtime)
- AC6 — Waiting, dispatch and settlement are distinguishable. At most six entries remain visible, late events do not affect a newer attempt, and synthetic secrets in provider errors never appear in the status. (verification: renderer, owner: conversation UI)
- AC7 — In a synthetic stream, heartbeats alone time out but progress resets the clock. A confirmed empty stop may recover; truncation, refusals and uncertain tool activity do not. A discarded preview never becomes part of the committed answer. (verification: unit, owner: stream lifecycle)
- AC8 — A local preview matches the runtime decision for the same synthetic failure. A stop rule wins over a retry rule; provider deadlines and tool boundaries remain in force. (verification: unit, owner: retry policy)

## Risks

Long waits can hide cost and make a stalled conversation look active. Keep the option off by default, disclose the cost before enabling it and keep Stop reachable. A provider may have accepted an operation before a connection broke. Prefer an explicit interruption whenever the owner cannot establish safe replay.
