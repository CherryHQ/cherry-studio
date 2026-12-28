# Performance investigations

Start with the action the user waits on, such as switching to a populated topic until its messages are visible. Pin the revision, build mode, window, fixture size, and warm or cold state. Define the end condition in observable terms. Use the same action and completion check for diagnosis and the final comparison.

## Choose the first evidence

- **Live symptom.** Reproduce it with one bounded action. Identify the busy or waiting process first. Capture the smallest signal that separates the leading explanations and keep an idle or unaffected control.
- **Existing artifact.** Identify its revision, process or target, workload, and capture interval. Inspect the relevant interval in the trace, CPU profile, or heap snapshot. Follow a hot stack to its caller, a blocked stack to the wait, or a retained object to its root. Map the result to a source file and symbol. Record what the artifact leaves unknown.
- **Measured regression.** Confirm the baseline reproduces the claimed behavior and the runner completes the intended work. Save a diagnostic capture before changing code. For repeated optimization attempts, freeze the measuring command and workload once they reliably separate the slow case from a control.

| Observation | First capture | What to check next |
| --- | --- | --- |
| A view waits for data | [DataApi timings](../../cherry-electron-dev/references/performance-debugging.md#dataapi-request-timing) and the action-to-visible interval | Compare request count, retry states, and where time accrues. A slow handler with matching SQLite evidence leads to the query and transaction. A large client/server gap leads to IPC, payload size, queueing, or callback scheduling. If data arrives before the long task, follow the renderer work after delivery. |
| An interaction stutters with data already present | [Renderer interaction trace](../../cherry-electron-dev/references/performance-debugging.md#interaction-trace) for the same input | Read the main-thread interval around the stall. Follow script stacks, layout and style invalidations, paint, or GC. If the renderer main thread stays quiet, check the responsible process, compositor, or external wait. |
| A component appears to update excessively | [React render capture](../../cherry-electron-dev/references/performance-debugging.md#react-render-attribution) or `rerender-probe.mjs` aligned with the browser trace | Identify which commit paid for the work and which input caused it. Compare commit counts, DOM mutations, layout shifts, and render cost while keeping visible output the same. A large render count without meaningful cost in the affected interval leaves the performance impact unproven. |
| Memory grows with repeated use | [Memory checkpoints and allocation sampling](../../cherry-electron-dev/references/performance-debugging.md#memory-and-allocation) for the affected renderer or [main-process memory checks](../../cherry-electron-dev/references/performance-debugging.md#diagnose-node-memory-growth) | Repeat an action and return to the same idle state. A rising retained heap needs a growing object group and retaining path. A bounded heap with growing process footprint calls for native, buffer, GPU, or diagnostic-retention evidence. An allocation hotspot alone does not establish retention. |
| Open, launch, or background work is slow | [Main-process diagnostics](../../cherry-electron-dev/references/performance-debugging.md#prefer-the-built-in-main-process-diagnostics) or [startup timings](../../cherry-electron-dev/references/performance-debugging.md#startup-analysis) | Contrast CPU self time, wall time, and event-loop lag. Follow synchronous hotspots to the call site and asynchronous gaps to the dependency on the critical path. Attribute child-process work to its owner. |

## Confirm the mechanism

1. State what the evidence predicts. For example, a scroll listener that reads layout synchronously should produce layout-origin reads during wheel dispatch even when the code block's origin in scrollable content has not changed.
2. Change one condition using a control, a targeted probe, or one isolated edit. Keep the user's action and required output intact. Compare the predicted signal and the control, such as reading during scroll versus after a real layout invalidation. A correlation between events narrows the search. A controlled result that rules out a competing explanation supports attribution.
3. Record the source location, process, artifact and relevant interval, what was varied, and what still needs proof. If the controlled result disagrees with the prediction, return to the trace. Report **inconclusive** when the evidence cannot separate the plausible causes.

For an authorized fix, start with the cheapest change supported by the trace. Remove unused, repeated, or excessive work before optimizing its implementation. If work moves off the critical path, check that it still completes, that the next interaction stays responsive, and that resources stay bounded. Run matching before and after workloads with the [benchmark protocol](../SKILL.md#benchmark-protocol) and the affected correctness checks. For repeated attempts, log each hypothesis, measured delta, and correctness result. Report the user-facing metric and the diagnostic signal separately.

## Worked example — code block scrolling

The [CodeViewer layout-origin decision](../../../notes/archived/bug-fix/2026-10-31-code-viewer-layout-origin.md) records repeated geometry reads during ordinary scrolling while the code list's origin in scrollable content stayed fixed.

The [code-block-scroll scenario](../../../../tests/e2e/ondemand/specs/code-block-scroll.ts) loads a conversation with code blocks and drives wheel input through the real message list. The probe counts `getBoundingClientRect()` calls on the code list during synchronous scroll callbacks, leaving legitimate layout invalidations outside that count. The scenario expects zero reads during scrolling and checks that scrolling advances the viewport, renders the expected code lines, and can return to the first block. The focused `CodeViewer.test.tsx` cases in the note separately cover actual layout changes that still require an origin update.

Run the maintained scenario via [on-demand desktop QA](../../../../scripts/e2e/ondemand/README.md#dispatch) with `spec=code-block-scroll` against the revision under investigation. That evidence establishes whether the redundant work occurs and the expected scroll behavior still holds. Quantify any claimed speedup with comparable action timings under the same workload.

## Re-render and layout-stability CDP probe

For streaming flicker or re-render isolation checks on a verified Electron instance, run [rerender-probe.mjs](../scripts/rerender-probe.mjs) from the repository root:

```bash
node .agents/skills/verification/scripts/rerender-probe.mjs \
  --port <cdp_port> --pid <electron_pid> --target <exact_main_url> \
  --selector '[data-composer-inputbar]' \
  --ignore-leaf '[role="meter"], [data-slot="context-usage"]' \
  --duration 5000 --out .context/verification/rerender-probe.json
```

Pass `--steps <scenario.mjs>` instead of `--duration` to drive a scripted interaction while the probe is active. The probe reports DOM mutations outside the ignored leaf, target geometry and `[data-composer-compact]` flips, transient banner flashes, focus retention on `.composer-tiptap`, layout shifts, `rAF` frame gaps, CDP `Performance.getMetrics` deltas, and watched React fiber commits when the DevTools hook is present, then tears down all observers cleanly without closing the Electron window.
