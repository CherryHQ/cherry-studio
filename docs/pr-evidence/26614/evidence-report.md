# PR #26618 UI evidence · review round 1

Both Agent views on head showed the retained message list with Retry disabled during automatic recovery. Retry enabled after the fourth read timed out. With the stall lifted, clicking Retry returned HTTP 200, cleared the warning, and preserved both rows and the baseline scroll position. On base, each new projection notification triggered another read, including a fifth read. Both conversations stayed visible without a banner.

- Head `ae515d63187d5f6fc771f23bf4ba71c6588d067e`, branch `fix/26614-history-row-retry-backoff`
- Base `db0feaf480b849c5113c7752d8a1dd1cc388ce4f`, the verified merge base with `origin/main`. [Change scope](change-scope.log)
- macOS 27.2.1 (26B131), Electron 45.2.2 development build, English (`en-US`), light theme, device pixel ratio 2
- Main Agent chat viewport 1440 × 889 CSS px, PNG 2880 × 1778 px. Selection Agent viewport 560 × 620 CSS px, PNG 1120 × 1240 px.
- The two-row fixture fit within both viewports. The measured baseline and recovered scroll tops were 0 px in both views.

## Captures

| Revision | View | PNG | Observed state |
| --- | --- | --- | --- |
| Head | Main Agent chat | [baseline](head-main-baseline.png) | Both messages visible before injection. |
| Head | Main Agent chat | [recovering](head-main-recovering.png) | The first timeout shows the warning banner and disabled Retry. Both messages remain visible. |
| Head | Main Agent chat | [stopped](head-main-stopped.png) | The fourth timeout enables Retry. The warning and both messages remain visible. |
| Head | Main Agent chat | [recovered](head-main-recovered.png) | Manual Retry returns HTTP 200 and clears the warning. The same message IDs, content, and scroll position are visible. |
| Head | Selection Agent | [baseline](head-selection-baseline.png) | Both messages visible before injection. The Selection composer is in frame. |
| Head | Selection Agent | [recovering](head-selection-recovering.png) | The first timeout shows the warning banner and disabled Retry. Both messages remain visible. The Selection composer is in frame. |
| Head | Selection Agent | [stopped](head-selection-stopped.png) | The fourth timeout enables Retry. The warning and both messages remain visible. The Selection composer is in frame. |
| Head | Selection Agent | [recovered](head-selection-recovered.png) | Manual Retry returns HTTP 200 and clears the warning. The same message IDs, content, and scroll position are visible. The Selection composer is in frame. |
| Base | Main Agent chat | [baseline](base-main-baseline.png) | Both messages visible before injection. |
| Base | Main Agent chat | [recovering](base-main-recovering.png) | The first read timed out. Both messages remain visible and the banner is absent. |
| Base | Main Agent chat | [after fourth failure](base-main-after-fourth-failure.png) | The fourth read timed out and the fifth read started. Both messages remain visible and the banner is absent. |
| Base | Selection Agent | [baseline](base-selection-baseline.png) | Both messages visible before injection. The Selection composer is in frame. |
| Base | Selection Agent | [recovering](base-selection-recovering.png) | The first read timed out. Both messages remain visible and the banner is absent. The Selection composer is in frame. |
| Base | Selection Agent | [after fourth failure](base-selection-after-fourth-failure.png) | The fourth read timed out and the fifth read started. Both messages remain visible and the banner is absent. The Selection composer is in frame. |

## Fixture and trigger

Each revision used an isolated development profile seeded from empty and the same **History Retry Evidence** agent and local model fixture. The main chat sent “Summarize the notes for the design review.” The Selection action used that prompt and the selected text “Design review notes,” which the app appended as a second paragraph. The loopback model echoed each input with the prefix “Mock reply to:”. The harness checked that the visible assistant row had persisted successfully before taking each baseline. Corresponding base and head captures have identical message text. The app generated session titles, IDs, and display timestamps independently. The reused head profile also shows earlier fixture sessions in the main sidebar.

The Selection window opened from `selection.process_action` with a custom Agent action. Playwright attached to the real `/windows/selection/agent/index.html` target and verified the composer. The native selection hook was unnecessary.

A CDP debugger installed the fault in each target's Electron isolated preload context. Electron exposes the public request function as a read-only bridge. The harness wrapped the preload's underlying `ipcRenderer.invoke`, matching only `GET /agent-sessions/<sessionId>/messages/<assistantMessageId>` on `data-api:request`. Matched requests waited 90 seconds before they could reach main. Other reads and writes used the original invoke. After baseline, the harness sent row-scoped `projection` notifications for the same row over the production `data-api:data-changed` channel at 0, 12.350, 25.500, 40.600, and 55.600 seconds on both revisions. The fifth notification checked whether the renderer would accept another read after four failures. The production renderer emitted `DataApiError: Request timeout` after its normal 12-second GET budget. At head the harness confirmed that the fifth notification left the read count at four. It held the stopped state for at least two seconds before disabling the stall for new calls and clicking Retry. A preliminary run on base Selection observed one timeout from one projection notification over 90 seconds. The paired replay demonstrates that repeated notifications can trigger a fifth read on base. [Single-notification log](base-selection-first.log)

## Read timestamps

### Head · Main Agent chat

UTC timestamp and seconds since the first row read. Projection notifications arrived at 0.002 / 12.350 / 25.503 / 40.603 / 55.602 s relative to injection start. [Raw renderer and capture log](head-main.log).

| Event | UTC | Elapsed (s) |
| --- | --- | ---: |
| Stalled read 1 | 2026-12-06T07:04:15.993+00:00 | 0.000 |
| Timeout 1 | 2026-12-06T07:04:28.000Z | 12.007 |
| Stalled read 2 | 2026-12-06T07:04:29.023+00:00 | 13.030 |
| Timeout 2 | 2026-12-06T07:04:41.130Z | 25.137 |
| Stalled read 3 | 2026-12-06T07:04:43.148+00:00 | 27.155 |
| Timeout 3 | 2026-12-06T07:04:55.235Z | 39.242 |
| Stalled read 4 | 2026-12-06T07:04:59.280+00:00 | 43.287 |
| Timeout 4 | 2026-12-06T07:05:11.315Z | 55.322 |
| Retry enabled, four stalled reads | 2026-12-06T07:05:11.474Z | 55.481 |
| Manual Retry read, HTTP 200 | 2026-12-06T07:05:13.498+00:00 | 57.505 |

### Head · Selection Agent

UTC timestamp and seconds since the first row read. Projection notifications arrived at 0.001 / 12.352 / 25.502 / 40.603 / 55.603 s relative to injection start. [Raw renderer and capture log](head-selection-retry.log).

| Event | UTC | Elapsed (s) |
| --- | --- | ---: |
| Stalled read 1 | 2026-12-06T07:04:21.266+00:00 | 0.000 |
| Timeout 1 | 2026-12-06T07:04:33.348Z | 12.082 |
| Stalled read 2 | 2026-12-06T07:04:34.429+00:00 | 13.163 |
| Timeout 2 | 2026-12-06T07:04:46.481Z | 25.215 |
| Stalled read 3 | 2026-12-06T07:04:48.551+00:00 | 27.285 |
| Timeout 3 | 2026-12-06T07:05:00.597Z | 39.331 |
| Stalled read 4 | 2026-12-06T07:05:04.602+00:00 | 43.336 |
| Timeout 4 | 2026-12-06T07:05:16.623Z | 55.357 |
| Retry enabled, four stalled reads | 2026-12-06T07:05:16.695Z | 55.429 |
| Manual Retry read, HTTP 200 | 2026-12-06T07:05:18.716+00:00 | 57.450 |

### Base · Main Agent chat

UTC timestamp and seconds since the first row read. Projection notifications arrived at 0.001 / 12.353 / 25.503 / 40.603 / 55.603 s relative to injection start. [Raw renderer and capture log](base-main.log).

| Event | UTC | Elapsed (s) |
| --- | --- | ---: |
| Stalled read 1 | 2026-12-06T07:03:51.716+00:00 | 0.000 |
| Timeout 1 | 2026-12-06T07:04:03.812Z | 12.096 |
| Stalled read 2 | 2026-12-06T07:04:04.067+00:00 | 12.351 |
| Timeout 2 | 2026-12-06T07:04:16.120Z | 24.404 |
| Stalled read 3 | 2026-12-06T07:04:17.217+00:00 | 25.501 |
| Timeout 3 | 2026-12-06T07:04:29.355Z | 37.639 |
| Stalled read 4 | 2026-12-06T07:04:32.317+00:00 | 40.601 |
| Timeout 4 | 2026-12-06T07:04:44.319Z | 52.603 |
| Stalled read 5 | 2026-12-06T07:04:47.318+00:00 | 55.602 |
| No banner, 5 stalled reads | 2026-12-06T07:04:47.443Z | 55.727 |

### Base · Selection Agent

UTC timestamp and seconds since the first row read. Projection notifications arrived at 0.001 / 12.351 / 25.501 / 40.603 / 55.603 s relative to injection start. [Raw renderer and capture log](base-selection.log).

| Event | UTC | Elapsed (s) |
| --- | --- | ---: |
| Stalled read 1 | 2026-12-06T07:03:49.991+00:00 | 0.000 |
| Timeout 1 | 2026-12-06T07:04:02.016Z | 12.025 |
| Stalled read 2 | 2026-12-06T07:04:02.342+00:00 | 12.351 |
| Timeout 2 | 2026-12-06T07:04:14.349Z | 24.358 |
| Stalled read 3 | 2026-12-06T07:04:15.491+00:00 | 25.500 |
| Timeout 3 | 2026-12-06T07:04:27.515Z | 37.524 |
| Stalled read 4 | 2026-12-06T07:04:30.593+00:00 | 40.602 |
| Timeout 4 | 2026-12-06T07:04:42.596Z | 52.605 |
| Stalled read 5 | 2026-12-06T07:04:45.593+00:00 | 55.602 |
| No banner, 5 stalled reads | 2026-12-06T07:04:45.689Z | 55.698 |


## Replay commands

Set `E` in each terminal. The launch records contain the actual PIDs, debug endpoints, and target URLs. A replay with new processes needs those values refreshed. [Head instance](head-instance.json) · [Base instance](base-instance.json)

```sh
E=/Users/cherryai002/.hermes/profiles/coding/cache/scratch/26614-evidence
cd /Volumes/cherrydev/development/cherry-studio/worktrees/issue-26614
pnpm install --frozen-lockfile > "$E/install.log" 2>&1
pnpm change:scope --base db0feaf480b849c5113c7752d8a1dd1cc388ce4f > "$E/change-scope.log"
pnpm rebuild:electron > "$E/rebuild-electron.log" 2>&1
env -u ELECTRON_RUN_AS_NODE CS_DEV_PROFILE_ROOT="$E/head-profile" \
  pnpm exec electron-vite -- --inspect=9464 --sourcemap --remote-debugging-port=9463 \
  2>&1 | tee "$E/head-electron-retry.log"
```

```sh
MOCK_PORT=18422 node "$E/model.cjs" > "$E/model.log" 2>&1
```

```sh
node .agents/skills/verification/scripts/capture.mjs doctor \
  --port 9463 --pid 4523 --target http://localhost:5174/windows/main/index.html
node "$E/capture.cjs" head prepare
node "$E/capture.cjs" head enable
node "$E/capture.cjs" head open-main
node "$E/capture.cjs" head main 2>&1 | tee "$E/head-main.log"
node "$E/capture.cjs" head selection 2>&1 | tee "$E/head-selection.log"
node "$E/capture.cjs" head selection-current 2>&1 | tee "$E/head-selection-retry.log"
```

The first head setup used `enable` to turn on the initially disabled provider and model. The final [capture harness](capture.cjs) enables both during `prepare` and polls for persistence. Run each view capture in its own command. The Selection attempt used the same open window on retry, as documented below.

The paired replay reused the head profile after relaunching Electron. Its final captures used these commands.

```sh
env -u ELECTRON_RUN_AS_NODE CS_DEV_PROFILE_ROOT="$E/head-profile" node_modules/.bin/electron-vite -- --inspect=9464 --sourcemap --remote-debugging-port=9463 2>&1 | tee "$E/head-electron-final.log"
node .agents/skills/verification/scripts/capture.mjs doctor --port 9463 --pid 18225 --target http://localhost:5175/windows/main/index.html
node "$E/capture.cjs" head open-main
node "$E/capture.cjs" head main 2>&1 | tee "$E/head-main.log"
node "$E/capture.cjs" head selection 2>&1 | tee "$E/head-selection-retry.log"
```

```sh
"$E/launch-base.sh"
cd "$E/base-checkout"
node .agents/skills/verification/scripts/capture.mjs doctor \
  --port 9473 --pid 12786 --target http://localhost:5174/windows/main/index.html
node "$E/capture.cjs" base prepare
node "$E/capture.cjs" base open-main
node "$E/capture.cjs" base main 2>&1 | tee "$E/base-main-first.log"
node "$E/capture.cjs" base selection 2>&1 | tee "$E/base-selection-first.log"
node "$E/capture.cjs" base reload-main 2>&1 | tee "$E/base-reload.log"
node "$E/capture.cjs" base main 2>&1 | tee "$E/base-main.log"
node "$E/capture.cjs" base selection-current 2>&1 | tee "$E/base-selection.log"
```

[Base launcher](launch-base.sh) checks for completed head captures, creates a detached base worktree, installs the frozen lockfile, and builds main, preload, and renderer from base. It reuses the same Electron binary and copies the local utility runtime builds from head, whose sources are identical at the pinned revisions.

## Setup errors and cleanup

- Initial head launch before the Electron rebuild exited with `Error: Electron uninstall`. `pnpm rebuild:electron` restored the executable and the second launch passed readiness. [Initial launch log](head-electron.log) · [Rebuild log](rebuild-electron.log)
- The first head Selection capture stopped at `Error: No persisted successful assistant row for the fixture` after the actual conversation opened. Its expanded prompt included the selected text. Matching the visible row and polling persistence completed the captures in that same Selection window. [First attempt](head-selection.log) · [Successful run](head-selection-retry.log)
- The first base main pass showed the renderer error boundary after Vite hot updates during Selection startup. The app logged `Caught a render error useAgentRightPaneActions must be used within <AgentRightPane.Scope>`. The capture failed with `page.evaluate: TypeError: Cannot read properties of null (reading 'querySelectorAll')`. Reloading the main renderer after the hot updates settled restored the conversation. [First base main attempt](base-main-first.log) · [Renderer error](base-render-error.ndjson)
- The first base Selection pass captured the baseline and first timeout. The fifth-read wait ended with the following error. The paired replay sent five projection notifications to both revisions. [First base Selection attempt](base-selection-first.log)

  ```text
  Error: Timed out waiting for async () => failed() >= 4 && (await control('globalThis.__historyEvidence.reads.length')) >= 5 && Date.now() - started >= 55000; reads=[{"at":1796540497504,"id":"req_1796540497504_21","stalled":true}]
  ```

- The development network DevTools server reported `Error: listen EADDRINUSE: address already in use 127.0.0.1:38997`. Base also logged missing version markers for bundled `mise`, `bun`, `uv`, and `rg`. These did not interrupt CDP, model playback, or either capture sequence. [Head startup log](head-electron-retry.log) · [Base startup log](base-electron.log)

All 14 requested PNGs are present. The original worktree stayed on `fix/26614-history-row-retry-backoff` at head and `git status --porcelain` returned empty. The capture processes were stopped and the temporary base checkout was removed. [Cleanup verification](cleanup.log)
