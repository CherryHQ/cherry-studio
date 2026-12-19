# Agent Note: Keep tool groups readable while an agent works

Status: proposed

English | [中文](2026-12-18-tool-process-groups.zh.md)

## Problem

An agent reads six files, edits three and runs two checks. I open the earlier reads while test output streams in. I want to keep reading the same file when the checks finish. If the header changes from a path to a command, a new wrapper appears and the turn closes, I lose both my place and the context for the edit.

At `8d93a03ef66`, [live and completed groups](../../../../src/renderer/components/chat/messages/blocks/MessageProcessGroup.tsx) have different controls. [Nested steps](../../../../src/renderer/components/chat/messages/blocks/MessagePartsRenderer.tsx) can acquire a separate disclosure when their neighbors change. The [title selector](../../../../src/renderer/components/chat/messages/blocks/ToolBlockGroup.tsx) can promote the latest call's purpose above the group summary. Thinking and some tool titles already share a text effect, but individual rows can also animate independently.

## Proposal

Extend the [tool timeline](2026-12-18-tool-timeline-and-composer.md) in the shared Chat and Agent renderer. The following rules refine group titles and disclosure. Keep existing tool actions, reasoning visibility, permissions, composer routing and stored messages. No new model call, harness field or setting is required.

### One place for each action

Use one outer header per continuous stretch of work and at most one layer of related operations beneath it. A single unambiguous call opens directly. If another call arrives, retain the first row, its focus and its open details. Opening a group exposes its steps without another generic tool count to expand. Diffs and terminal logs belong to their own rows.

Keep source order across parallel completions. Use the conversation, source message, placed segment and first stable part identity to find the same group across incremental updates, settlement and replay. Key individual tools by their call identity. Never key a group by its title, count or last item. Keep both rendering paths consistent. A visible assistant paragraph or a new task separates stretches. Hidden reasoning, protocol filler, output chunks and status updates do not. At a [placed steer](../../implemented/bug-fix/2026-11-28-agent-steer-process-disclosure.md), late results stay above the new instruction with the original call. An earlier stretch can settle independently once its own foreground work ends.

- Combine adjacent file reads, listings and code searches within one task. Group related web searches and fetches separately and keep source links. Start with one row, then use an expandable summary from the second compatible call. Count distinct known paths per operation and count searches by call. Preserve repeated calls inside. Never invent a file count for missing paths.
- Keep writes, commands, user requests, errors, prose and distinct purposes outside exploration folds. If a member fails late, expose the failure at the original position and keep its recovery reachable. Preserve separate file, diff, session and terminal targets. Keep single-call `intent` with its step once, including when the tool supplies its own title. This revises live group titles and when exploration folds. Preserve [intent visibility](../../implemented/feature/2026-11-12-tool-call-intent.md) and tool-specific input semantics.
- Keep agent messages and subagent controls in the timeline. A pending question, approval, plan decision or MCP elicitation keeps its action available in the composer even with all groups closed. A plan transition without a decision remains a status. On background promotion, move the existing command's presentation to a persistent task row without duplicating or rerunning it. Only correlated task events update that row. Unrelated MCP events remain separate. Neither background completion nor a late notification reopens history.

### Titles and motion

| Situation | Outer header | Detail |
| --- | --- | --- |
| Reasoning is the only current activity | Thinking · 3s | Reasoning previews stay inside their own disclosure |
| Foreground tools running, open | Working · 19s | Rows carry the targets and plain running text |
| Foreground tools running, closed | Working · 19s | A muted suffix names the active operation or counts concurrent calls |
| Waiting for a decision | Awaiting approval | Name the actual request type and keep its action visible |
| Settled | Worked · 25s | Keep the answer and any continuing tasks visible |
| Failed, stopped, refused or unconfirmed | State the actual outcome | Keep the reason or count and available recovery accessible |

Derive the suffix from normalized active calls, using a safe target or a localized generic action when details are unavailable. Prefer a blocking decision over activity and active tools over thinking. Between calls keep the working state and clear stale targets. No model narration, private reasoning, last call's `intent` or guessed task objective in the outer title. Use the existing runtime clock, freeze at settlement and exclude known approval waits. Never repeat a whole run's elapsed time on each segment. Omit unavailable times.

Keep a stable 14 px leading icon, regular weight (400), tabular time and aligned text. Reserve room for status and truncate the suffix first. Preserve plain command titles and six-line previews. Follow the [design system](../../../../DESIGN.md) for keyboard, contrast and reduced motion.

One status per active stretch owns a subtle 2.4 s text shimmer. Keep the same animation clock when thinking gives way to tools. Change the words in place without restarting on ticks, deltas or parallel calls. A standalone active row may own it when there is no header. Keep it on foreground work while any remains. When only background work remains, transfer it to one visible active task. Keep timers, previews, icons and child rows still. Stop immediately on waiting or settlement. Fade new rows in over 140 ms and open or close details over 180 or 160 ms. Skip entry effects on replay and remount. Reduced motion removes all these effects and keeps the text legible. The prototype's breathing effect and playback controls are for comparison only.

### Disclosure and reading

Track automatic, explicitly open and explicitly closed separately in the [disclosure cache](../../../../src/renderer/components/chat/messages/hooks/useMessageDisclosureState.ts). On a fresh view Agent shows live steps and Chat starts compact. Preserve the thought preference for visible reasoning without changing unrelated groups. Auto-close a finished exploration when work moves on. Close an untouched stretch on confirmed settlement or a settled earlier steer segment. A pause in output or the first token of prose alone cannot settle it. Keep unresolved failures discoverable and open by default. Never reopen a manually closed group for a new event.

An explicitly open child protects its ancestors, including through settlement. Explicitly closing an ancestor hides its children and remembers their choices. Opening it restores them. Defer automatic collapse while the reader is inspecting the group, selecting text or using a control. Recheck eligibility after protection ends. Preserve choices through virtualization and live-to-history replacement within the same view. On a cold load start settled history compact, subject to the reasoning preference.

Use the [message list's scroll owner](../../implemented/bug-fix/2026-11-09-message-list-programmatic-scroll.md) for all managed disclosures. While following, keep the natural bottom stable through inserts and automatic shrink. Before a manual toggle, cancel pending follow and anchor the clicked header in reading mode. Expand downward. If no first row would fit below it, reveal just that row with the smallest adjustment. Preserve the anchor through remeasurement and shrink, including the first overflow of a short thread. A new gesture immediately supersedes compensation. Temporary bottom space and browser clamping cannot resume follow. Resume only on deliberate return to the natural bottom, the latest button or a new send. An expanded terminal follows its own tail independently.

### Delivery order

1. Share grouping and identity across live and settled layouts (AC1–AC2).
2. Derive the header and operation summaries, keeping independent actions reachable (AC3–AC4).
3. Apply automatic defaults and reader overrides (AC5–AC6).
4. Integrate disclosure anchoring and nested scrolling (AC7–AC8).
5. Unify motion and verify the complete sequence (AC9–AC10).

## Alternatives considered

- Generating a title for each stretch adds latency and gives replay a second source of truth. A per-call purpose can describe only one step.
- Collapsing after every result moves the reader during parallel work. Waiting for the next stage lets adjacent exploration accumulate.
- Giving every tool its own animation or scroll correction makes concurrent updates compete for attention and viewport control.

## Acceptance criteria

- AC1 — Replay one call, then parallel reads of six paths including a repeat, two searches, edits and commands. Both layouts show one exploration summary, correct counts and source order. No extra disclosure hides the single call or resets its details. (verification: renderer)
- AC2 — Interleave prose, reasoning, a placed steer and a late result. Only the original segment updates. Promotion, replay and unrelated MCP events leave one independently reachable task and never repeat its effect. (verification: renderer, integration)
- AC3 — With and without `intent`, toggle during thinking, concurrent tools, an idle gap and settlement. Only the closed active header adds operation detail. The clock stays stable and no reasoning or last-step purpose leaks into the title. (verification: renderer)
- AC4 — Close all groups during a request, an automatic plan transition and a failure. Required actions and failures remain reachable. File, change, session and terminal actions navigate independently without toggling their parent. (verification: Electron)
- AC5 — Compare fresh Chat and Agent views, the reasoning preference, a completed exploration and a stopped turn. Only eligible automatic groups close. A manual close survives deltas, errors and remount. (verification: renderer)
- AC6 — Keep a child open, focus a control or select text while the task settles. Content stays available. Closing and reopening the parent restores child choices without affecting another segment. (verification: renderer, Electron)
- AC7 — Expand and collapse while streaming in short and virtualized histories. After measurement the trigger stays within 2 CSS pixels of its original position unless constrained by bounds or minimal reveal. User input cancels correction. (verification: Electron)
- AC8 — Scroll back in a terminal and the outer list independently. New output and shrink cannot steal either reading position. Deliberately resuming one follows only that viewport. (verification: Electron)
- AC9 — Record thinking, a command, two parallel calls, approval, failure and background completion. One continuous status animates through active transitions. Waiting, settlement, history restoration and reduced motion show no stray effects. (verification: renderer, Electron recording)
- AC10 — Compare the same long trace before and after in light and dark, narrow and wide, English and Chinese. Check keyboard access, visible outcomes, row mounts and scroll drift. Closed heavy details stay unmounted and ticks cause no extra tool requests. (verification: Electron recording and renderer counters)

## Risks

Some restored histories lack stable part IDs or timing. Prefer separate rows and omit uncertain detail over merging unrelated calls. A long open group can be expensive. Keep heavy viewers lazy and measure both rendering paths before rollout. The interactive example uses simulated events. Product acceptance requires the real virtualized list and terminal.
