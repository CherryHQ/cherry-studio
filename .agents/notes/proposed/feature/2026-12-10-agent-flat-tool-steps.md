# Agent Note: Flat tool-step timeline for Agent sessions

Status: proposed

English | [中文](2026-12-10-agent-flat-tool-steps.zh.md)

## Problem

Agent turns run many tool calls and thinking blocks. The shared message renderer shows them as nested, independently collapsible tool groups whose rows are bordered cards, thinking blocks use their own disclosure style, subagent calls are pulled out into a separate list at the bottom, and a finished turn keeps every intermediate narration and group on screen. Long Agent turns are hard to scan, and the final answer sits below a wall of process UI.

## Proposal

- Add a `flatToolSteps` display flag to `MessageRenderConfig`. Only the Agent message-list adapter enables it; Home chat and other surfaces keep the current nested groups, and shared components read the flag instead of a page-mode boolean.
- With the flag on, render each process group as one flat timeline: no nested child groups or same-kind folds; every tool call and thinking block is a single 22px row of `[status mark] [label] [optional brand logo] · [dimmed one-line summary]`, hung off a left rail under a bordered square toggle. Clicking a row still expands its existing detail panel.
- Terminal commands show their readable semantic activity (`View code host info`, `Switch repository version`, `Check project checks`, etc.) followed by `[logo] · [intent/description · ]<raw command>` with a brand logo for `git`, `gh`, `pnpm`, `npm`/`npx`, and `node`; other tool rows also render model-supplied `intent` inline on the same single line instead of a separate paragraph above the row; thinking reads `Thought|Thinking · <preview>`.
- Process group headers summarize what ran: finished headers append up to 3 distinct tool activities (`Ran tools N times · <activities>`), and running headers show the current semantic activity.
- Keep Agent/Task subagent calls inline in timeline order; clicking still opens the right-pane flow.
- Running groups are collapsible; finished groups start collapsed even when thinking auto-collapse is off; expanding staggers the rows in.
- Once a turn settles, fold process steps and intermediate narration before the final answer behind one `Worked for <time>` header, keeping generated answer content (such as `render_ui` results and other inline value parts), the final answer, and any terminal error outcome visible and mounted outside the disclosure.
- While a run is live, keep a bottom status bar with a 3×3 dot-matrix animation and the current activity.

## Alternatives considered

- **Restyle the nested groups only:** keeps the double disclosure (group, then child group) that makes long turns hard to scan.
- **A dedicated `ProcessTimelineRow` component:** the rows already share one style through the flag; a new component adds indirection without changing the result.
- **Apply to Home chat too:** Home turns are short and rarely nested; changing them widens the review surface without a clear benefit.

## Acceptance criteria

- AC1 — In an Agent session, tool calls and thinking render as direct single-line timeline rows with no nested child groups, while Home chat keeps nested groups (verification: renderer)
- AC2 — Terminal command rows show their readable semantic activity, inline `intent` or `description` when present, the raw command as the summary, and the brand logo of `git`, `gh`, `pnpm`, `npm`/`npx`, or `node`, other flat tool rows render `intent` inline instead of above the row, finished flat group headers summarize up to 3 distinct activities (`Ran tools N times · <activities>`), and while a Bash command runs, the active group header shows its live semantic activity instead of a generic label (verification: unit, renderer, Electron)
- AC3 — Agent/Task subagent calls stay inline in timeline order instead of moving to a separate bottom list (verification: renderer)
- AC4 — A finished process group starts collapsed even when thinking auto-collapse is off, and expanding it fades its rows in one after another (verification: renderer, Electron)
- AC5 — After a turn settles, process steps and intermediate narration before the final answer are folded behind one `Worked for <time>` header and expanding it reveals the intermediate narration, while generated answer content (such as a `render_ui` result before a later tool call), the projected final answer, and any terminal error outcome stay visible and mounted outside the disclosure across toggles (verification: renderer, Electron)
- AC6 — During a live run, a dot-matrix status bar stays at the bottom of the turn and shows the active Bash command's live semantic activity while the command runs (verification: renderer, Electron)

## Risks

- Hiding the intermediate narration by default may surprise users who read it as part of the answer; one click restores it.
- The per-row reveal animation relies on Chromium `animate-in` utilities and is disabled under reduced motion.
- Brand logos are inline SVGs; unrecognised programs show no logo rather than a generic icon.
