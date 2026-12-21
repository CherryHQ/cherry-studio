# Publishing official plugins

Run the workflows in `CherryHQ/cherry-studio`. The [distribution settings](../../src/main/features/plugins/package/official/distribution.json) name the public repository and schema tag. The publisher writes generated files to that repository. Plugin source and build workflows stay here.

## Local npm package

Run `node --import tsx scripts/official-plugins/cli.ts pack <build> <output>` (workspace shortcut: `pnpm plugin:pack <build> <output>`) on a completed plugin build. It writes `<output>/package.tgz` and prints the npm integrity and file inventory. Run `node --import tsx scripts/official-plugins/cli.ts verify <output>/package.tgz [integrity]` to inspect the same bytes offline. Local verification does not authorize installation. The host checks the signed catalog and stores the original tarball without running install scripts.

## Local packaged trial

On Apple Silicon with Electron installed, run these commands from the checkout root.

```bash
pnpm install
pnpm exec install-electron
pnpm build:agent-runtimes
pnpm build:utility-process
bash scripts/official-plugins/trial.sh
```

Run the printed `start` script with `--remote-debugging-port=<free-port>` for the [desktop verification workflow](../../.agents/skills/verification/references/desktop-verification.md). The trial uses an unpacked Electron app with workspace dependencies and resources linked from this checkout. Keep it local. The trial reports version 2.3.0 to exercise the manifest's minimum host version. The regular desktop build retains its own version and built-ins.

The trial disables built-in Git before installing GitHub and verifies that it stays disabled. Each package has a fresh profile and a disposable catalog key. Its dedicated entry automatically confirms the local build through the manager and serves the signed catalog and npm tarball to the client without contacting the distribution repository. Before enabling GitHub, the trial sets `gh.executablePath` to a local fixture that reports a signed-out account. The replay requires no system GitHub CLI or account changes. Wait for `Official trial activated` and the main window, then use the verified PID, port and exact main URL.

```bash
node .agents/skills/verification/scripts/capture.mjs run scripts/official-plugins/trialCheck.mjs \
  --pid "$electron_pid" --port "$cdp_port" --target "$main_target_url" --out "$run_dir"
```

The replay opens Settings, PR review and Issues in detached windows. It checks signed-out pages, switches themes and verifies cleanup in all four windows. While the plugin is disabled, the replay points its CLI setting at a [read-only fixture](./trialGh.mjs). Only the fixture simulates an authenticated account. It never forwards commands to GitHub.

The replay loads an issue and a pinned PR diff with Git disabled, then explicitly enables Git before registering the empty local repository. It creates a session from the PR drawer with worktree creation off, re-enables the plugin and checks that the same session opens the PR from the Agent overview. It sends no model input. The printed directory holds the disposable profile, logs and captures (`issues-dark.png`, `diff-dark.png`, `drawer-light.png`, `panel-light.png`). Quit the trial and package a fresh fixture for each replay.

## Before the first release

Anyone may submit plugin source by pull request. Review the source, locked dependencies and build script together. Require the change to land on protected `CherryHQ/cherry-studio` main and use `plugin-release.yml`. A third-party URL, package name or manifest alone cannot add an official plugin.

Require release approval on both GitHub environments and limit deployments to protected `main`. Configure [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) for each public distribution package under the organization's npm scope. Bind it to this repository, `plugin-release.yml` and the `official-plugin-npm` environment. Restrict other publishing methods. Confirm the scope and initial package setup with the npm owner before the first production run.

| Location | Configuration |
| --- | --- |
| `official-plugin-npm` environment | The npm job requests an OIDC token. No long-lived npm token is supplied. |
| `official-plugin-catalog` environment | Secret `PLUGIN_DISTRIBUTION_TOKEN` with Contents write access only to the distribution repository |
| `official-plugin-catalog` environment | Secret `PLUGIN_CATALOG_SIGNING_KEY` for catalog signing |
| Repository variable | `PLUGIN_CATALOG_PUBLIC_KEY`, the matching Ed25519 public key |

The schema workflow uses only the distribution credential. Use PEM keys for the catalog. Before publishing, both jobs check the repository variable against the [host pin](../../src/main/features/plugins/package/official/trust.ts). Replay with `node --import tsx scripts/official-plugins/release.ts verify-pin` after exporting the public variable. A key rotation requires a reviewed host update. Exercise rotation and emergency revocation before production.

## Publish schemas

1. Run [Official plugin schemas](../../.github/workflows/plugin-schemas.yml) on `main`. Pull requests and the default `verify` operation run local checks and upload a workflow artifact without changing the distribution repository.
2. For an empty repository choose `bootstrap`. The job creates empty `main` and `catalog` branches and the first schema tag in one atomic push. It leaves `catalog.json` absent until the first signed publication. For subsequent schema versions choose `publish`.
3. Check the anonymous download results for all three schemas and both examples. If readback failed after the push, rerun the same revision. An identical snapshot can be verified again. If the contents differ, keep the published tag intact and change the schema tag and manifest references together. Protect published tags from deletion or movement and avoid branches with the same names.

## Publish a package

Run [Publish official plugin](../../.github/workflows/plugin-release.yml) on the approved `main` revision with `append`. Enter the exact `plugin.json` name in `plugin_id` (for example, `cherry.github`). Set its separate `bootstrap` flag only for the first signed catalog. The build checks the three public schema contracts before signing. A newer plugin version can reuse the same contracts without republishing the examples.

To add a plugin, commit one unique `plugins/*/plugin.json` and a sibling `package.json` with a `build` script. CI runs `node --run build` in the selected directory. Include any setup and cleanup in `build` itself. Node skips `prebuild` and `postbuild`, and plugins should avoid relying on package manager environment variables. The directory name and npm package name can differ from the plugin ID. The script writes the original manifest and finished files to `CHERRY_PLUGIN_OUT_DIR`. It can use any local tool or request a fresh remote build pinned to `GITHUB_SHA`. Review the remote build integration for verification of the source commit and provenance. Downloading the same artifact twice cannot establish its origin. The build job has no signing or publication credentials.

Replay the unsigned step from the repository root with `node --import tsx scripts/official-plugins/reproduce.ts cherry.github /tmp/unsigned` using a fresh output directory. The workflow runs the package twice in separate output directories and checks for identical archives. The npm and catalog jobs independently compare the archived manifest with the selected source before using the package. Never pass a command, directory or artifact URL as the ID.

Protect the distribution repository’s `catalog` branch from deletion and force pushes. Allow only the publisher to update it. Each signed sequence advances with one change to `catalog.json`. If the sequence differs from the number of revisions, stop and investigate the branch history. A revert can restore an older signed file that omits revocations.

CI derives the exact distribution name and version from the manifest. For example, `cherry.github` version `1.0.0` becomes `@cherrystudio/official-github@1.0.0`. The workspace package still owns build-time exports. CI uses `libnpmpack` offline with lifecycle scripts disabled in a clean directory containing generated `package.json`, the reviewed `plugin.json` and the built entry and resource files. Only the publication step needs the npm CLI. It runs `npm publish` with provenance and checks an anonymous download byte for byte. On retry, an existing version must match exactly. Use a new version for changed bytes. A concurrent catalog update requires a fresh read of the current branch.

The signed catalog binds the tarball length and npm SHA-512 integrity to the approved source commit. The host downloads the exact tarball, verifies it in memory, and atomically stores the original bytes as `<pluginId>/<digest>.tgz` for offline activation and rollback. It never resolves dist-tags, installs dependencies or executes npm lifecycle scripts.

Use `renew` before the 30-day catalog expiry. Use `revoke` with a plugin ID and npm integrity value, or `floor` with a plugin ID and previously released version. These operations update discovery without building another package.
