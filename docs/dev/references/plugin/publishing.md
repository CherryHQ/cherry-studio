---
description: Publish signed releases and execution approvals, then verify installation and updates
sources:
  - .github/workflows/plugin-release.yml
  - .github/workflows/plugin-schemas.yml
  - scripts/official-plugins/publish.sh
  - scripts/official-plugins/publish.test.sh
  - scripts/official-plugins/release.ts
  - scripts/official-plugins/reproduce.ts
  - src/main/features/plugins/package/official/distribution.json
  - src/main/features/plugins/package/official/trust.ts
  - src/main/features/plugins/package/official/OfficialActivation.ts
  - src/main/features/plugins/package/official/OfficialInstaller.ts
  - src/renderer/pages/extensions/plugins/OfficialPluginSettings.tsx
  - scripts/official-plugins/trialCatalog.mjs
  - scripts/official-plugins/trialCheck.mjs
---

# Publish an official plugin

English | [中文](publishing.zh.md)

Run both workflows from a reviewed commit on protected `CherryHQ/cherry-studio` `main`. The [distribution settings](../../../../src/main/features/plugins/package/official/distribution.json) select the public repository and schema tag. Restrict both environments to `main` and require release approval.

## Configure release access

- `official-plugin-npm` uses OIDC. In [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/), allow `npm publish` from `CherryHQ/cherry-studio`, workflow `plugin-release.yml`, environment `official-plugin-npm`. Configure each package separately. [npm requires an existing package](https://docs.npmjs.com/cli/v11/commands/npm-trust/). Arrange the first registration with the scope owner. Even [staging a new package](https://docs.npmjs.com/staged-publishing/) publishes a public `0.0.0-stage` placeholder.
- `official-plugin-catalog` holds `PLUGIN_DISTRIBUTION_TOKEN` (Contents write on the distribution repository only) and `PLUGIN_CATALOG_SIGNING_KEY` (Ed25519 PEM). Set the matching public PEM in the repository variable `PLUGIN_CATALOG_PUBLIC_KEY`. Only the publisher may advance `catalog` or create `schema-v*` tags. Block force pushes and deletion on `catalog`, changes and deletion of published tags, and same-named branches.

The npm and catalog jobs each check the public key against the [host pin](../../../../src/main/features/plugins/package/official/trust.ts) before publishing or signing. With only the public variable exported, run `pnpm plugin:release verify-pin` locally. A mismatch stops publication. A key change requires a reviewed host release. Rehearse rotation and emergency revocation before rollout.

## Check compatibility

Declare required desktop and SDK ranges and `hostAccess` in `extensions.com.cherryai.studio`. The CLI and host validate these offline, including whether each range admits a version. The official extension accepts the canonical `schema-v1.<minor>.<patch>` tag URL. Keep optional metadata in sibling namespaces. Register actions and providers in `setup(ctx)`. Changing an action or page within existing APIs needs only a plugin release. A new host API or slot needs a supporting desktop and an appropriate minimum version.

## Rehearse locally

Run these commands at the root of a clean checkout. The rehearsal selects a plugin by manifest ID and builds the production archive. It tests publication, retries and revocation with a local Git repository, temporary signing keys and simulated npm and HTTP endpoints. It neither changes the public repository nor authorizes installation.

```sh
pnpm install --frozen-lockfile
work=$(mktemp -d)
for id in cherry.git cherry.github; do
  GITHUB_SHA=$(git rev-parse HEAD) node --import tsx scripts/official-plugins/reproduce.ts "$id" "$work/$id"
  PLUGIN_ID="$id" bash scripts/official-plugins/publish.test.sh "$work/$id/package.tgz"
done
```

## Release order

Before shipping the desktop without built-in Git, verify that the desktop release candidate with host SDK `1.0.0` can install both reviewed versions from the public catalog. Run steps 2 and 3 separately for each plugin. Users can install either package on its own.

1. Run [Official plugin schemas](../../../../.github/workflows/plugin-schemas.yml) with `verify` for a local check on the runner. When `main` and `catalog` already exist, use `publish` to add the immutable tag. Only an empty repository needs `bootstrap` to create both branches and the tag together. Check the anonymous readback of all three schemas and both examples. Publish the new contract at `schema-v1.1.0`. Preserve `schema-v1.0.0` and manifests that still use it.
2. Run [Publish official plugin](../../../../.github/workflows/plugin-release.yml) with `operation=append` and the exact manifest name, such as `plugin_id=cherry.github`. Enable this workflow’s separate `bootstrap` flag for the first signed catalog only. The build checks the public contracts and catalog history, runs the plugin’s `build` twice in fresh output directories and compares the tarballs.
3. Approve npm publication of the tested archive (`@cherrystudio/official-git@1.0.0` or `@cherrystudio/official-github@1.0.0`). Approve the catalog job separately. It reads the current checkpoint again and compares the public npm archive byte for byte before signing. Verify the public `catalog.json` and check that a compatible host offers the plugin for manual installation. Retry an interrupted publication at the same commit. Changed archive bytes require a new version.

## Approve Worker execution and live updates

A new archive starts without execution approvals. Use `operation=renew` to change them after review. Set `approvals` to the complete JSON array of decisions. Each entry needs `pluginId`, `version`, the full npm `integrity` value from the signed release, and two independent booleans. Set `worker` to allow the reviewed slot code and `live` to allow switching without restarting. Include both the current and target versions for a live switch. Verify that the plugin drains its work and releases its resources before granting this option.

Leave the input blank to carry forward eligible decisions. Use `[]` to clear them all. Revocation and minimum version changes drop ineligible entries. The release job signs `approvals.json` separately for the new catalog sequence and publishes both files in one commit. Verify the anonymous readback of both files. A missing, expired or mismatched approval leaves the static slot and restart path available to otherwise eligible releases.

## Renewals and revocations

Run `renew` before the 30-day expiry. For `revoke` or `floor`, supply `plugin_id` and put the exact npm integrity value or previously released minimum version in `value`, respectively. These operations skip the package build and npm publication. If the signed sequence diverges from the number of changes to `catalog.json`, investigate the branch history before retrying.

## Verify an update

Open **Plugins → Install Plugin → Official**. The [manager](../../../../src/main/features/plugins/PluginManagerService.ts) verifies the catalog and lists compatible releases. Select **Download** to fetch and verify a package. Review permissions, then select **Install**. Cancelling discards the preview. The server first runs when you turn on the plugin in **Plugins**.

For an installed plugin, select **Check for updates** in its settings or reopen **Official**. The host offers the highest compatible newer version, even if the plugin is disabled. Compare the versions and size before choosing **Download**. Review added, removed and disabled permissions and when the update can take effect. Accept any additions before choosing **Update**. Turning off a permission keeps it off across updates. If the installation or permissions change in another window, reopen the preview.

**Update pending** keeps the current eligible version in place. Save edits, close plugin pages and finish or cancel active work, then select **Retry**. Live replacement requires approval for both archives and a host that can track all running work. Otherwise restart Cherry Studio. Toggling a running plugin off and on cannot bypass this check. Updating a disabled plugin leaves it disabled until you enable it.

If the catalog is unavailable at startup, the host can resume an already enabled version from the last signed catalog even after it expires. The host rechecks the installed archive, known revocations and the minimum safe version. Installation, re-enabling and updates require a current catalog. An approved update waits for a later restart if the enabled version resumes offline with an expired catalog.

After the [packaged trial setup](README.md#run-the-packaged-github-trial), run `bash scripts/official-plugins/trial.sh --updates` to replay signed fixture releases on the same build. Two windows skip an incompatible version, wait for an open review or clone, and switch the page and Worker together. The final update needs a restart. Its summary stays static until the matching approval arrives. Git keeps its original version throughout.

The same trial mounts GitHub's `review` server on one Agent and reads PR 42 with the page closed. It holds a read open to check that an update waits. After the switch the same mount discovers `read_pull_request` in place of `get_pull_request`. On restart, the restored `get_pull_request` stays disabled and the fixture records no replay. The rename exists only in the signed test releases.
