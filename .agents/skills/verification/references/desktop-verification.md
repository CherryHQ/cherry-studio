# Desktop verification

Start at the user-facing surface that carries the claim. Use the clean-profile smoke below for a first run or to check whether the workspace is ready to drive. Use an existing desktop scenario for claims that require providers, persisted data, native integration, or a second app lifecycle.

## Launch a clean profile

Follow [Electron Instance Management](../../cherry-electron-dev/references/electron-instance.md) to check for existing processes and free debug ports. For this bounded run, start an owned `ephemeral` instance from the revision you intend to verify. Run `pnpm install --frozen-lockfile` in that checkout to install the dependencies. The shell example below keeps the profile, log, and evidence in a fresh run directory. Run it in a managed terminal and keep the session open.

```bash
mkdir -p .context/verification .context/cherry-electron-dev
run_dir=$(mktemp -d "$PWD/.context/verification/desktop.XXXXXX")
printf '%s\n' "$run_dir"
env -u ELECTRON_RUN_AS_NODE CS_DEV_PROFILE_ROOT="$run_dir/profile" pnpm debug 2>&1 | tee "$run_dir/electron.log"
```

Apply the runtime guide's port override if a default is in use. Record the launch checkout, actual PID, CDP port, and exact main-window URL as described in that guide. Keep the printed run directory for evidence collection in a second terminal. The smoke uses onboarding and local settings, so it works from this empty profile.

## Check the instance

Use the values from the verified launch record as `cdp_port`, `electron_pid`, and `main_target_url`. The doctor checks the current CDP process, exact main-window URL, title, and visible readiness. A state of `onboarding` permits scenarios that proceed there or intentionally dismiss it. `ready` means the application shell has a usable view. Scenarios with additional prerequisites still check those in their own steps. Use the launch record and checkout to verify the revision being exercised.

```bash
set -o pipefail
node .agents/skills/verification/scripts/capture.mjs doctor \
  --port "$cdp_port" --pid "$electron_pid" --target "$main_target_url" | tee "$run_dir/doctor.json"
```

If the check fails, inspect the launch log and revalidate the instance before driving it. The doctor performs no page actions.

## Drive the clean-profile scenario

Use the Settings → Skills example to check that a fresh run can finish onboarding, navigate the main window, search, and clear the field. This exercise uses English or Simplified Chinese. Select either language at onboarding if the scratch profile opened in another locale.

```bash
node .agents/skills/verification/scripts/capture.mjs run \
  .agents/skills/verification/references/settings-search.mjs \
  --port "$cdp_port" --pid "$electron_pid" --target "$main_target_url" --out "$run_dir" \
  | tee "$run_dir/settings-search.log"
```

The script asserts that clearing the query collapses the input and returns focus to Search. Open `search-controls.png` and `search-cleared.png` and keep the JSON observation from the log. For the duplicate-clear regression, use the pinned revisions and expected native control sizes in [Replay examples](replay-examples.md).

## Choose a scenario for the change

| User path | Repository scenario | Observable proof |
| --- | --- | --- |
| Open the desktop app | `startup-smoke`, [S-01](../../../../tests/e2e/regression/phases/startup.test.ts) | The Cherry Studio title and visible onboarding or desktop shell load. |
| Find a setting and clear the query | `settings-search`, [SET-01 and SET-02](../../../../tests/e2e/regression/phases/settings.test.ts) | Pointer clear retains focus and the owning tab. A blank query and a query with no results show different states. |
| Create and save a note | `notes-smoke`, [N-01](../../../../tests/e2e/regression/phases/basicFeatures.test.ts) | A new note can be entered and its saved content reopened through the UI. |
| Recover an interrupted Chat response | `chat-stream-failure`, [C-03 and C-04](../../../../tests/e2e/regression/phases/modelsAndAssistants.test.ts) | A controller-owned loopback provider interrupts the stream. Partial text and its error state survive restart. |

Select the named task through the [desktop regression controller](../../../../scripts/e2e/regression/README.md). Its [manifest](../../../../scripts/e2e/regression/cases.ts) owns scenario IDs and capabilities. Keep the attempted entry point and unmet prerequisite when a scenario cannot run.

## Tear down and check evidence

Use the runtime guide to stop the exact PID started for this run and verify that its listener is gone. Remove the disposable profile under the run directory. Check that `doctor.json`, `settings-search.log`, and the captured images are still readable. Leave borrowed instances under their existing runtime policy.
