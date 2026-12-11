# Agent Note: Flat tool-step timeline for Agent sessions

Status: implemented

English | [中文](2026-12-10-agent-flat-tool-steps.zh.md)

## Problem

Agent turns run many tool calls and thinking blocks. The shared message renderer showed them as nested, independently collapsible tool groups whose rows were bordered cards, thinking blocks used their own disclosure style, subagent calls were pulled out into a separate list at the bottom, and a finished turn kept every intermediate narration and group on screen. Long Agent turns were hard to scan, and the final answer sat below a wall of process UI.

## Decision

- `MessageRenderConfig.flatToolSteps` (`src/renderer/components/chat/messages/types.ts`) is a display flag that only `agentMessageListAdapter.tsx` enables; the right-pane subagent flow inherits it by spreading the Agent config. Home chat keeps `false` and its nested groups, and shared components read the flag instead of a page-mode boolean.
- With the flag on, `MessagePartsRenderer.tsx` renders both the projected-entry path (`renderNestedHistory`) and the addressed-layout path (`AddressedHistoryRun`) as direct rows: no nested `ToolBlockGroup`, no same-kind folds. Each row is 22px high: `ToolStepStatusIcon` (done, running, waiting, failed, cancelled), the label in the foreground colour, an optional brand logo, `·`, and a dimmed one-line summary. Rows hang off a left rail under a bordered square toggle in `MessageProcessGroup.tsx`; clicking a row still expands the existing detail panel.
- `ToolHeader.tsx` keeps each shell command's readable semantic activity from `getReadableToolActivity` (e.g. `View code host info` / `查看 远程仓库信息`, `Switch repository version` / `切换 项目版本`, `Viewing …` while active) as the foreground label, pairs it with the raw command as the dimmed summary, and resolves a brand logo from the first program after leading `cd` segments and env assignments (`getCommandKindIcon`): Git, GitHub CLI, pnpm, npm/npx, and Node marks live in `tools/shared/CommandBrandIcons.tsx`. `getFlatToolIntent` renders model-supplied `intent` (falling back to `description` for shell commands when distinct from the command preview) inline on the same row via `ToolHeader.tsx` and `MessageMcpTool.tsx` with `text-foreground` priority while the command/description truncates via `flex-1`; `ToolBlockGroupRow` suppresses the standalone `<p data-testid="tool-intent">` paragraph above the row in flat mode. In flat rows `AgentToolCallCard.tsx` only keeps the status label for errors, where its tooltip carries the error text.
- `MessageProcessGroup.tsx` summarizes finished flat process groups (`formatFlatProcessSummary`) by appending up to 3 deduplicated semantic tool activities (`Ran tools N times · <activities>` / `执行工具 N 次 · <活动摘要>`), and updates `ActiveProcessHeader` to display the current semantic tool activity while a group is running; `ToolBlockGroupHeaderContent` truncates overflowing group summaries cleanly.
- `ThinkingBlock.tsx` renders `Thought|Thinking · <preview>` as a timeline row with the same status mark and no chevron.
- Agent/Task subagent calls stay in timeline order on both rendering paths; their rows still open the right-pane flow.
- Running groups are collapsible and start expanded; finished groups start collapsed and ignore the thinking auto-collapse preference. Opening a group adds a short per-row reveal (`animate-in`, 30ms stagger capped at 12 rows) that only runs on a user toggle and is disabled under reduced motion.
- `TurnHistoryDisclosure` folds process steps and intermediate narration before the final answer behind `Worked for <time>` once the turn and stream have settled; the time excludes approval waits, the last group no longer repeats it, and generated answer content (such as `render_ui` results and other inline value parts), the projected final answer (including before trailing reasoning), and terminal failed outcomes stay visible and mounted outside the disclosure.
- While a run is live, `PlaceholderBlock.tsx` stays at the bottom of the turn with a 3×3 dot-matrix loader and, while a tool runs, that tool's readable activity.
- New strings live under `message.tools.flat.*` in every renderer locale.

## Alternatives considered

- **Restyle the nested groups only:** keeps the double disclosure (group, then child group) that makes long turns hard to scan.
- **A dedicated `ProcessTimelineRow` component:** the rows already share one style through the flag; a new component adds indirection without changing the result.
- **Apply to Home chat too:** Home turns are short and rarely nested; changing them widens the review surface without a clear benefit.
- **Generic grey kind icons (search, file, package) for every command:** mixing colourless and brand marks read as noise; only recognised programs get a logo.

## Consequences

- The intermediate narration of a settled Agent turn is hidden until the user opens `Worked for <time>`; groups the user toggled keep their state through `useMessageDisclosureState`.
- `ToolBlockGroup`, the bottom subtask list, and the thinking chevron remain the Home behaviour; removing the flag restores the previous Agent layout.
- Programs outside the brand list show no logo, and other tool kinds keep their existing semantic labels.
- The tool-specific status-bar text was implemented but not observed during a live tool run; the live check only showed the thinking-phase text.

## Verification

- AC1 — `MessagePartsRenderer.test.tsx` "lists flat tool steps as direct rows instead of a nested group" and the unchanged nested-group tests for the default config, plus Electron screenshots of an Agent turn before and after.
- AC2 — `ToolHeader.test.tsx` covers `cd`/quoted-env/path/pipe brand mapping, `getFlatToolIntent`, readable Bash activity (`View code host info` / `Viewing code host info`), and inline `intent`/`description` rendering; `MessageProcessGroup.test.tsx` covers `formatFlatProcessSummary` deduplication, locale separators, 3-item capping, and completed flat header rendering; `ToolBlockGroup.test.tsx` verifies suppression of `<p data-testid="tool-intent">` in flat mode and resolved `SubagentStatusContext` step icons; `MessageMcpTool.test.tsx` and `SessionSendTool.test.tsx` verify inline intent; `MessagePartsRenderer.test.tsx` verifies live Bash semantic activity in the active header; Electron screenshots show `执行工具 3 次 · 查看 远程仓库信息、查看 运行环境` and rows with semantic labels, CLI brand logos, and inline intents.
- AC3 — `MessagePartsRenderer.test.tsx` "keeps flat-step subagents inline in timeline order".
- AC4 — `MessagePartsRenderer.test.tsx` "folds finished flat steps even when thinking auto-collapse is disabled"; `MessageProcessGroup.test.tsx` verifies `motion-safe` reduced-motion gating; Electron opacity sampling during expansion read 0.22 → 0.01 → 0 down the first rows, then 1.00 for all rows 80ms later.
- AC5 — `MessagePartsRenderer.test.tsx` verifies `Worked for <time>` turn folding, keeping `render_ui`, projected final answers before trailing reasoning, and terminal `Error` headers visible and mounted outside `TurnHistoryDisclosure`, and `MessageListSearch.test.tsx` verifies Find auto-expands folded narration; Electron screenshots show `用时 21 秒` collapsed vs expanded.
- AC6 — `MessagePartsRenderer.test.tsx` verifies live Bash semantic activity in the bottom status bar on the addressed path; Electron screenshot of a live run shows the dot-matrix status bar (`仔细查看 远程仓库信息`) under the running timeline.
