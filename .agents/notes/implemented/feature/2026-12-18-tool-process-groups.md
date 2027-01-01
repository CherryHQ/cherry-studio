# Agent Note: Keep tool groups readable while an agent works

Status: implemented

English | [中文](2026-12-18-tool-process-groups.zh.md)

## Problem

An agent reads six files, edits three and runs two checks. I open the earlier reads while test output streams in. I want to keep reading the same file when the checks finish. If the header changes from a path to a command, a new wrapper appears and the turn closes, I lose both my place and the context for the edit.

At `8d93a03ef66`, [live and completed groups](../../../../src/renderer/components/chat/messages/blocks/MessageProcessGroup.tsx) have different controls. [Nested steps](../../../../src/renderer/components/chat/messages/blocks/MessagePartsRenderer.tsx) can acquire a separate disclosure when their neighbors change. The [title selector](../../../../src/renderer/components/chat/messages/blocks/ToolBlockGroup.tsx) can promote the latest call's purpose above the group summary. Thinking and some tool titles already share a text effect, but individual rows can also animate independently.

## Decision

Extend the [tool timeline](../../implemented/feature/2026-12-18-tool-timeline-and-composer.md) in the shared Chat and Agent renderer. The following rules refine group titles and disclosure. Keep existing tool actions, reasoning visibility, permissions, composer routing and stored messages. No new model call, harness field or setting is required.

### One place for each action

Use one outer header per continuous stretch of work. Every step (reasoning rows, standalone tool calls, and same-type tool sub-folds alike) aligns on a shared 14 px leading monochrome icon column and text baseline. Inside an expanded group, adjacent same-type read-only or repetitive stretches of 2+ calls fold lazily into a single high-signal sub-fold row with inline target previews (and a subtle 1 px left guide rail when opened), while singletons, edits, subagents, errors, approvals, background commands, and active shell commands stay flat and immediately visible. Diffs and terminal logs belong to their own rows.

Keep source order across parallel completions. Use the conversation, source message, placed segment and first stable part identity to find the same group across incremental updates, settlement and replay. Key individual tools by their call identity. Never key a group by its title, count or last item. Keep both rendering paths consistent. During an active Agent turn, intermediate assistant commentary stays visible between stretches while each finished earlier stretch settles and smoothly collapses as the next stretch starts. On turn settlement, intermediate commentary and process stretches consolidate into one collapsed `Processed` group above the final answer (unless the user explicitly enables `chat.message.keep_intermediate_text`). Inside an expanded settled group, commentary stays visible as prose while each contiguous eligible stretch of 2+ tool calls between commentary paragraphs folds into one stretch row (reusing compatible-call summaries when the whole stretch matches) and standalone rows such as edits, errors, and approvals stay visible; expanding a stretch shows flat tool rows. Real inline results (generated images, GenUI, channel QR, `AskUserQuestion`) and [placed steers](../../archived/bug-fix/2026-11-28-agent-steer-process-disclosure.md) remain explicit boundaries. Hidden reasoning, protocol filler, output chunks and status updates do not split stretches. Late steer results stay above the new instruction with the original call.

- Inside expanded groups, merge adjacent runs of 2+ compatible calls across both rendering paths: local exploration (`read` and `search`, with dynamic copy and repeated-same-file section deduplication), web lookups (`web_search`/`web_fetch`), same-server MCP calls (`identity.mcp.serverId`), and completed single-executable shell commands classified via main-process tree-sitter (`tool_result.classify_shell_commands` with silent renderer cache preheating). Keep singletons ungrouped, keep `edit`/`write`/subagents/running foreground shells flat, and break folds on `commentary`, reasoning, errors, approvals, denials, cancellations, and inline background commands (`isBackgroundProcessPart`). Sub-folds default closed (never auto-opening/closing mid-stream), never replace Mode A's single-line live preview, and preserve separate file, diff, session and terminal targets when expanded.
- Keep agent messages and subagent controls in the timeline. A pending question, approval, plan decision or MCP elicitation keeps its action available in the composer even with all groups closed. A plan transition without a decision remains a status. On background promotion, keep the existing command row at its original place in the timeline as a single-line background state without duplicating or rerunning it; exclude it from foreground unsettled counts and digest so surrounding stretches can settle. Only correlated task events update that row. Aggregate running background tasks and task-plan progress in one segmented capsule above the composer; each segment keeps its own popover and lifecycle, and per-task open and stop actions live in the background segment. Unrelated MCP events remain separate. Neither background completion nor a late notification reopens history.

This decision supersedes the collection and display rules for [tool intent](../../archived/feature/2026-11-12-tool-call-intent.md). The original guide helped explain calls from quiet models, but each explanation prevented consecutive reads from sharing a summary. Pi Durable no longer adds `intent` to DeepSeek tool schemas or parent and child prompts. Stored calls stay intact. The renderer groups calls by activity across models. An argument cannot add a narration line, split exploration or hide reasoning. The user's reasoning preference still applies. Older conversations can lead a model to repeat this argument, so object tools strip undeclared `intent` before argument repair and validation. Tools that declare it keep their own value.

### Titles and motion

| Situation | Outer header | Detail |
| --- | --- | --- |
| Initial wait before first token | Thinking (with 14 px lightbulb + shimmer) | Seamlessly matches the subsequent thinking row without a separate canvas wait animation |
| Reasoning is the only current activity | Thinking · 3s | Reasoning rows use an aligned 14 px leading lightbulb icon; previews stay inside their own disclosure |
| Foreground tools running, open | Working · 19s | Clean text-only outer header (no stack icon); child tool rows stay calm without streaming badges or spinners |
| Foreground tools running, closed | Working · 19s | Clean text-only outer header (no redundant action suffix or step count); renders only the latest single-line step directly underneath with multi-line Bash previews and auto-expanded bodies suppressed |
| Model call retrying | Retrying with model · attempt N · 19s | Unified into the active group header with a visible single-line diagnostic reason directly underneath (no hover required) |
| Waiting for a decision | Awaiting approval | Name the actual request type and keep its action visible |
| Settled | Processed · 25s | Concise text-only `Processed` header (no stack icon, no concatenated semantic counts); final answer renders cleanly below |
| Failed, stopped, refused or unconfirmed | State the actual outcome | Keep the reason or count and available recovery accessible |

Derive the suffix from normalized active calls, using a safe target or a localized generic action when details are unavailable. Prefer a blocking decision over retries and active tools over thinking. Between calls keep the working state and clear stale targets; historical local tool errors never hijack an active working or retrying header. No model narration, private reasoning, last call's `intent` or guessed task objective in the outer title. Use the existing runtime clock, freeze at settlement and exclude known approval waits. Never repeat a whole run's elapsed time on each segment. Omit unavailable times.

Keep a clean text-only outer process header (reserving a leading spinner icon strictly for active retries), an aligned 14 px leading icon column for inner steps (including thinking rows), regular weight (400), tabular time and aligned text. Reserve room for status and truncate the suffix first. Preserve plain command titles and six-line previews. Follow the [design system](../../../../DESIGN.md) for keyboard, contrast and reduced motion.

One status per active stretch owns a clear 2.2 s text shimmer (`34% ↔ 92%` foreground contrast). Keep the same animation clock when initial wait gives way to thinking and tools. Change the words in place without restarting on ticks, deltas or parallel calls. Inside an expanded live group, child tool rows stay static (no streaming badges, spinners, or text shimmer). A standalone active row may own the shimmer when there is no header. Keep it on foreground work while any remains. When only background work remains, transfer it to the background segment of the composer status capsule. Inline background rows stay static. Stop immediately on waiting or settlement. Fade new rows in over 140 ms and open or close details over 180 or 160 ms. Skip entry effects on replay and remount. Reduced motion removes all these effects and keeps the text legible. The prototype's breathing effect and playback controls are for comparison only.

### Disclosure and reading

Track automatic, explicitly open and explicitly closed separately in the [disclosure cache](../../../../src/renderer/components/chat/messages/hooks/useMessageDisclosureState.ts). On a fresh view both Chat and Agent start live process groups compact—showing only the latest single-line step beneath the outer header—controlled uniformly by the `chat.message.expand_live_process` preference (default `false`; enabling it expands all live steps while running). Clicking that single-line preview to inspect details immediately expands and pins the outer group open through subsequent steps and settlement. Preserve the thought auto-collapse preference for pure-reasoning groups (and expanded inner `ThinkingBlock` rows) without letting it override tool-containing process groups or expand the compact single-line live preview. When a new live stretch starts after intermediate commentary, an untouched earlier settled stretch smoothly collapses and hands off shimmer focus to the new stretch. Close an untouched stretch on confirmed settlement or a settled earlier steer segment. A pause in output or the first token of prose alone cannot settle it. Keep unresolved failures discoverable across both rendering paths. Never reopen a manually closed group for a new event.

An explicitly open child protects its ancestors, including through settlement. Explicitly closing an ancestor hides its children and remembers their choices. Opening it restores them. Defer automatic collapse while the reader is inspecting the group, selecting text or using a control. Recheck eligibility after protection ends. Preserve choices through virtualization and live-to-history replacement within the same view. On a cold load start settled history compact, subject to the reasoning preference.

Use the [message list's scroll owner](../../archived/bug-fix/2026-11-09-message-list-programmatic-scroll.md) for all managed disclosures. While following, keep the natural bottom stable through inserts and automatic shrink. Before a manual toggle, cancel pending follow and anchor the clicked header in reading mode. Expand downward. If no first row would fit below it, reveal just that row with the smallest adjustment. Preserve the anchor through remeasurement and shrink, including the first overflow of a short thread. A new gesture immediately supersedes compensation. Temporary bottom space and browser clamping cannot resume follow. Resume only on deliberate return to the natural bottom, the latest button or a new send. An expanded terminal follows its own tail independently.

## Alternatives considered

- Generating a title for each stretch adds latency and gives replay a second source of truth. A per-call purpose can describe only one step.
- Collapsing after every result moves the reader during parallel work. Waiting for the next stage lets adjacent exploration accumulate.
- Giving every tool its own animation or scroll correction makes concurrent updates compete for attention and viewport control.

## Consequences

Groups use the window-local message disclosure cache. Histories without stable identities cannot restore choices across reloads. Closed explorations defer their viewers. Background shell correlation still depends on the runtime supplying a call ID. The renderer leaves the runtime protocol and stored messages intact.

## Verification

- AC1 — The Electron fixture used seven reads of six distinct paths and two searches. Renderer tests replayed local and web calls, legacy arguments and late errors. DeepSeek Flash executed three reads and one search in each run. Four calls carried `intent` before the change and none afterward. Both traces fold into one group. The first row retained its DOM identity when the next read arrived.
- AC2 — ToolDisclosureTransitions, MessagePartsRenderer and AgentSessionBackgroundTasks tests covered placed steers, late results and correlation. A background shell row stays in its original group, is excluded from the completed-group unsettled count and digest, follows its correlated task status after the active snapshot clears, and aggregates with other running tasks in one segmented capsule above the composer with open and stop actions.
- AC3 — ToolBlockGroup and MessageProcessGroup tests checked status identity, parallel counts, private inputs, elapsed seconds and overlapping waits.
- AC4 — Electron clicks on the file and change counts dispatched separate actions and left the parent open. Renderer tests covered the composer, sessions and terminal actions.
- AC5 — MessagePartsRenderer tests checked fresh Chat and Agent defaults, reasoning preferences, stops and an earlier segment settling during a steer.
- AC6 — Renderer tests exercised child choices, focus and remount. In Electron the selection held the group open until cleared.
- AC7 — In Electron the short list kept the trigger at 214 CSS px. The 121-item list moved it from 309 to 293 to reveal a row, then held it there through updates, collapse and keyboard reopen.
- AC8 — With TerminalOutput inside MessageVirtualList, more output preserved a 45 px terminal offset. Returning to its tail followed the next append without moving the outer trigger.
- AC9 — Electron recorded thinking, commands, concurrent tools, approval, failure, background transfer and completion. Reduced motion reported zero active animations.
- AC10 — Compared the same Electron fixture in wide light Chinese and narrow dark English. Renderer tests exercised lazy mounting and addressed updates with 20 and 20,000 existing calls.
