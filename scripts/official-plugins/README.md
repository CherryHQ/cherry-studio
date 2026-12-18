# Publishing official plugins

Run the workflows in `CherryHQ/cherry-studio`. The [distribution settings](../../src/main/features/plugins/package/official/distribution.json) name the public repository and schema tag. The publisher writes generated files to that repository. Plugin source and build workflows stay here.

## Local packaged trial

On Apple Silicon with Electron and `gh` installed, run these commands from the checkout root.

```bash
pnpm install
pnpm build:agent-runtimes
pnpm build:utility-process
bash scripts/official-plugins/trial.sh
```

Run the printed `start` script with `--remote-debugging-port=<free-port>` for the [desktop verification workflow](../../.agents/skills/verification/references/desktop-verification.md). The trial uses an unpacked Electron app with workspace dependencies and resources linked from this checkout. Keep it local. The trial reports version 2.3.0 to exercise the manifest's minimum host version. The regular desktop build retains its own version and built-ins.

Each package has a fresh profile and disposable signing keys. Its dedicated entry automatically confirms the local build through the manager and serves signed files to the client without contacting the distribution repository. The trial clears GitHub token variables and uses a separate CLI configuration. Leave it signed out. Wait for `Official trial activated` and the main window, then use the verified PID, port and exact main URL.

```bash
node .agents/skills/verification/scripts/capture.mjs run scripts/official-plugins/trialCheck.mjs \
  --pid "$electron_pid" --port "$cdp_port" --target "$main_target_url" --out "$run_dir"
```

The replay opens Settings, PR review and Issues in detached windows. It checks signed-out pages, switches themes and verifies cleanup in all four windows. While the plugin is disabled, the replay points its CLI setting at a [read-only fixture](./trialGh.mjs). Only the fixture simulates an authenticated account. It never forwards commands to GitHub.

The replay loads an issue and a pinned PR diff before registering the empty local Git repository. It creates a session from the PR drawer with worktree creation off, re-enables the plugin and checks that the same session opens the PR from the Agent overview. It sends no model input. The printed directory holds the disposable profile, logs and captures (`issues-dark.png`, `diff-dark.png`, `drawer-light.png`, `panel-light.png`). Quit the trial and package a fresh fixture for each replay.

## Before the first release

Restrict the release environments to protected `main` and require release approval. Scope the distribution credential to the distribution repository with Contents write permission. Keep native and catalog signing keys separate.

| Location in the source repository | Configuration |
| --- | --- |
| `official-plugin-catalog` environment | Secret `PLUGIN_DISTRIBUTION_TOKEN` for schema and release publication |
| `official-plugin-native` environment | Secret `PLUGIN_NATIVE_SIGNING_KEY` for package signing |
| `official-plugin-catalog` environment | Secret `PLUGIN_CATALOG_SIGNING_KEY` for catalog signing |
| Repository variables | `PLUGIN_NATIVE_PUBLIC_KEY` and `PLUGIN_CATALOG_PUBLIC_KEY`, the matching Ed25519 public keys |

The schema workflow uses only the distribution credential. For signed releases, supply PEM keys. Both protected jobs run `node --import tsx scripts/official-plugins/release.ts verify-pins` against the [host public keys](../../src/main/features/plugins/package/official/trust.ts) before signing or publishing. To replay the check locally, export the two public variables. No private key is needed.

If either role differs, stop publication and verify the approved host revision and the repository variables. Changing variables alone cannot rotate host trust. Keep test keys out of these environments. Exercise authorized rotation and revocation before production rollout.

## Publish schemas

1. Run [Official plugin schemas](../../.github/workflows/plugin-schemas.yml) on `main`. Pull requests and the default `verify` operation run local checks and upload a workflow artifact without changing the distribution repository.
2. For an empty repository choose `bootstrap`. The job creates empty `main` and `catalog` branches and the first schema tag in one atomic push. It leaves `catalog.json` absent until the first signed publication. For subsequent schema versions choose `publish`.
3. Check the anonymous download results for all three schemas and both examples. If readback failed after the push, rerun the same revision. An identical snapshot can be verified again. If the contents differ, keep the published tag intact and change the schema tag and manifest references together. Protect published tags from deletion or movement and avoid branches with the same names.

## Publish a package

Run [Publish official GitHub plugin](../../.github/workflows/plugin-release.yml) on the approved `main` revision with `append`. Set its separate `bootstrap` flag only for the first signed catalog. The build checks the three public schema contracts before signing. A newer plugin version can reuse the same contracts without republishing the examples.

The workflow verifies the draft and public downloads of the `.cherry` and `.cherry.jws` assets before advancing the signed catalog. If the run stops, inspect the release and current catalog before retrying. Existing assets must match byte for byte. A concurrent catalog update requires a fresh read of the current branch. Never reset the branch to retry publication.

Use `renew` before the 30-day catalog expiry. Use `revoke` with a plugin ID and archive SHA-256, or `floor` with a plugin ID and previously released version. These operations update discovery without building another package.
