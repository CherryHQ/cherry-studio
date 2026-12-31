---
description: Publish signed releases and execution approvals, then verify installation and updates
sources:
  - .github/workflows/plugin-release.yml
  - .github/workflows/plugin-schemas.yml
  - .github/workflows/release-packages.yml
  - scripts/release/check-changesets.mjs
  - scripts/release/plugin-changesets.mjs
  - scripts/official-plugins/changesets.test.sh
  - scripts/official-plugins/target.ts
  - scripts/official-plugins/publish.sh
  - scripts/official-plugins/publish.test.sh
  - scripts/official-plugins/release.ts
  - scripts/official-plugins/reproduce.ts
  - packages/agent-plugin-format/src/distribution.json
  - src/main/features/plugins/package/official/runtime.ts
  - src/main/features/plugins/package/official/trust.ts
  - src/main/features/plugins/package/official/OfficialActivation.ts
  - src/main/features/plugins/package/official/OfficialInstaller.ts
  - src/renderer/pages/extensions/plugins/OfficialPluginSettings.tsx
  - src/renderer/pages/marketplace/MarketplacePlugins.tsx
  - scripts/official-plugins/trialCatalog.mjs
  - scripts/official-plugins/trialCheck.mjs
---

# Publish an official plugin

English | [中文](publishing.zh.md)

The [distribution settings](../../../../packages/agent-plugin-format/src/distribution.json) select the public repository and schema tag. Release only from reviewed commits on protected `main` in `CherryHQ/cherry-studio`. Restrict both deployment environments to `main`.

## Configure release access

- Keep required reviewers on `official-plugin-npm`. Approve only distribution bootstrap and manual catalog operations here. Merging a schema version into protected `main` authorizes the new tag. Merging the Changesets version PR authorizes the selected plugin releases.
- The npm publish step alone receives the repository's `NPM_TOKEN` as `NODE_AUTH_TOKEN` in this workflow. Use a granular token with write access to the relevant `@cherrystudio` packages, permission to create new packages on first release and settings for unattended publishing. The npm job uses `id-token: write` for provenance.
- `official-plugin-catalog` holds `PLUGIN_DISTRIBUTION_TOKEN` (Contents write on the distribution repository only) and `PLUGIN_CATALOG_SIGNING_KEY` (Ed25519 PEM). Set the matching public PEM in the repository variable `PLUGIN_CATALOG_PUBLIC_KEY`. Only the publisher may advance `catalog` or create `schema-v*` tags. Block force pushes and deletion on `catalog`, changes and deletion of published tags, and same-named branches.

**Cutover.** Wait for both updated workflows to reach `main` and for older runs to finish. Check that manual writes still require approval in `official-plugin-npm`. Then remove only the required reviewers from `official-plugin-catalog`. Keep both branch restrictions and all secrets in place. Restore catalog reviewers before rolling back either workflow or rerunning an older workflow.

The npm and catalog jobs each check the public key against the [host pin](../../../../src/main/features/plugins/package/official/trust.ts) before publishing or signing. With only the public variable exported, run `pnpm plugin:release verify-pin` locally. A mismatch stops publication. A key change requires a reviewed host release. Rehearse rotation and emergency revocation before rollout.

## Check compatibility

Declare required desktop and SDK ranges and `hostAccess` in `extensions.com.cherryai.studio`. The CLI and host validate these offline, including whether each range admits a version. The official extension accepts the canonical `schema-v1.<minor>.<patch>` tag URL. Keep optional metadata in sibling namespaces. Register actions and providers in `setup(ctx)`. Changing an action or page within existing APIs needs only a plugin release. A new host API or slot needs a supporting desktop and an appropriate minimum version.

Declare `model.generate` in `hostAccess` for default or quick text generation. Image generation requires its own `model.image.generate` grant. Call the [Server model API](../../../../packages/plugin-sdk/README.md#generate-text-and-images) only after a user action. Both grants require the contract introduced in `schema-v1.3.0`. Adding a grant to an existing installation requires consent.

For official plugins, [Preview builds](../../../../.github/workflows/preview-release.yml) use the base desktop version to check `engines.cherry` during discovery, download and installation. For example, `2.2.12-preview-72357f3` checks as `2.2.12`. Other prerelease versions keep their full version string.

## Prepare the plugin page

Official and [community plugins](authoring.md) use the same source layout. Keep the files beside `plugin.json`, whether the plugin has its own repository or lives in a workspace. See [GitHub](../../../../plugins/github/README.md) and its [release history](../../../../plugins/github/CHANGELOG.md).

```text
my-plugin/
  plugin.json
  README.md
  README.zh.md
  CHANGELOG.md
  CHANGELOG.zh.md
  src/assets/icon.svg
```

Discover reads the display name, description, author, license, keywords and links from `plugin.json` at the release commit. Set `engines` and `hostAccess` under `extensions.com.cherryai.studio` to show requirements and requested access before download. The read-only preview cannot load an entry point, grant access or establish official status.

For a logo, keep an optional SVG of up to 32 KiB at `src/assets/icon.svg` and copy it to `com.cherryai.studio/assets/icon.svg` in the build. Discover reads the official plugin’s logo from the release’s source commit. Git and GitHub use icons shipped with the app. A missing or unreadable image falls back to the generic plugin icon.

Start each README with a plain `# Title` (up to 80 characters), a blank line and a short introduction (up to 280 characters). Include prerequisites and a first task below it. Link the two language editions. Use a maximum of 32 KiB per README and 256 KiB per changelog.

Use `## 1.1.0` headings with the actual plugin versions, newest first. Give every version a paragraph or bullet list. Both histories must start at the manifest version and cover the same releases.

Run `pnpm plugin:validate plugins/github` or `pnpm plugin:validate --community /path/to/my-plugin`. Passing a manifest file checks only the manifest. Pack the built output separately. The four Markdown files stay in source control. Official releases record `repository.directory` and the source commit so each version can link to its own documents. The official workflow checks both languages before building and again before npm publication.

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

### Run the packaged GitHub trial

Run from the repository root on macOS arm64. If Electron is missing or cannot open in-memory SQLite, the script runs `pnpm rebuild:electron` and retries.

```sh
pnpm install
pnpm build:utility-process
bash scripts/official-plugins/trial.sh --verify
```

The [trial build](../../../../scripts/official-plugins/trial.config.ts) rejects bundled Git or GitHub implementations. The [replay](../../../../scripts/official-plugins/trialCheck.mjs) installs GitHub first, verifies remote reads with Git absent, then installs Git. For each plugin, it cancels a download preview, confirms installation and separately enables the disabled package. It uses a local repository, fixture `gh` and a loopback model. The approved command writes one fixture record across crash recovery and restart.

Trial and release use the same `build` and [manifest](../../../../plugins/github/plugin.json). The replay checks that one pull request appears once. With two pull requests, it checks mouse and keyboard filtering, focus, the badge count and unchanged read and selection counts. `bash scripts/official-plugins/trial.sh --static` builds a separate fixture without a Worker declaration or module. Use it to check the server fallback.

The replay covers long Git diagnostics, concurrent cancellation, login changes, a background refresh, settings, launchpad pages, badges, summaries, quoting, an Agent turn, PR creation, offline restart and disablement. After restart it checks branch switching, the keyboard preview and native diffs. A local model fixture supplies one suggestion. The trial checks that only confirmation writes the edited message and that data clearing and uninstall preserve the worktree. Inspect `captures/` in the printed run directory. Omit `--verify` for a manual `start` command. After closing the trial, delete its directory under `.context/official-plugins/`.

## Release order

Before shipping the desktop without built-in Git, verify that the desktop release candidate with host SDK `1.0.0` can install both reviewed versions independently from the public catalog.

1. When a schema changes, update `schemaTag` in the distribution settings in the same PR. On protected `main`, changes to those settings, the release workflow or a plugin manifest trigger a check. If the tag is missing, CI compares two builds, validates the examples, creates the tag and reads back all five public files before npm. Existing tags must match the three schemas byte for byte. Changed examples alone do not move a tag. Use [Official plugin schemas](../../../../.github/workflows/plugin-schemas.yml) for a read-only `verify` or, only for an empty repository, an approved `bootstrap` to create both branches and the first tag.
2. For a plugin runtime or build entry change, include a [bilingual plugin changeset](../../../../.changeset/README.md#official-plugins) in the source PR. After merge, [Release Packages](../../../../.github/workflows/release-packages.yml) updates the `changeset-release/main` PR. Check the workspace version, `plugin.json` and both histories for each selected plugin. If a newer push made the run obsolete, start Release Packages on the latest `main`.
3. Merge that version PR into `main`. On a push that changes a plugin manifest, [Publish official plugin](../../../../.github/workflows/plugin-release.yml) checks that the pushed commit is the merge of this repository's `changeset-release/main` PR into `main`. It selects the version increases, verifies the public schemas and catalog, builds each plugin twice from that commit and publishes the matching archives with npm provenance. The private workspaces themselves stay unpublished.
4. After all selected packages succeed, the workflow signs the tested bytes into the latest catalog one plugin at a time. Verify the public `catalog.json` and check installation on a compatible desktop. For the first signed catalog only, run `operation=bootstrap` with the exact manifest ID, such as `plugin_id=cherry.github`.

If a branch shadows a schema tag, resolve the branch conflict. If the published schemas differ, review a new version. Never overwrite a tag. After a transient read failure, rerun the failed workflow at the same commit.

An npm mirror may return 404 briefly after a successful publish. Wait for propagation before retrying a download. For a failed `push` run, rerun the original release at the same commit. The workflow downloads an existing version for byte comparison before reuse. Different bytes require a new version. A completed retry leaves the catalog sequence unchanged.

If npm succeeded but the signing environment rejected the old pull request ref, run **Publish official plugin** on `main` with `operation=recover`. Set `value` to the full merge SHA of the original version PR. Leave `plugin_id` and `approvals` blank. After approval, the workflow verifies that merge in the history of `main`, rebuilds its releases and checks them against the current manifests and public npm bytes. Recovery cannot publish to npm. A missing or mismatched archive stops signing.

## Approve live updates

Review Worker code with the rest of the package. Once a user enables the verified package, Cherry can start its declared Workers. To approve replacement in a running process, first verify that the plugin drains its work and releases its resources. Use `operation=renew` and set `approvals` to the complete JSON array of decisions. Each entry needs `pluginId`, `version`, the full npm `integrity` value from the signed release and a boolean `live`. Set `live` to `true` for both the current and target archives to allow a live switch.

Leave the input blank to carry forward eligible decisions. Use `[]` to clear them all. Revocation and minimum version changes drop ineligible entries. The release job signs `approvals.json` separately for the new catalog sequence and publishes both files in one commit. Verify the anonymous readback of both files. If live approval is missing, expired or mismatched, the current Worker stays active and an otherwise eligible update waits for a clean start.

## Renewals and revocations

Run `renew` before the 30-day expiry. For `revoke` or `floor`, supply `plugin_id` and put the exact npm integrity value or previously released minimum version in `value`, respectively. These operations skip the package build and npm publication. If the signed sequence diverges from the number of changes to `catalog.json`, investigate the branch history before retrying.

## Verify an update

Open **Extensions → Plugins → Get More**. The [manager](../../../../src/main/features/plugins/PluginManagerService.ts) verifies the signed catalog and lists compatible releases next to MCP servers. Search by name, ID or summary. Opening the market refreshes the catalog in the background while cached entries remain visible. Select an entry to preview its manifest. Select **Install** to fetch and verify the package. Review the plugin name, version and permissions, then select **Install**. Cancelling discards the preview. The server first runs when you enable the plugin in **Plugins → Installed**.

For an installed plugin, select **Check for updates** in its settings, or select **Update** in its menu under **Extensions → Plugins → Get More**. The host offers the highest compatible newer version, even if the plugin is disabled. In the settings, compare the versions and size before choosing **Download**. Review added, removed and disabled permissions and when the update can take effect. Accept any additions before choosing **Update**. Turning off a permission keeps it off across updates. If the installation or permissions change in another window, reopen the preview.

**Update pending** keeps the current eligible version in place. Save edits, close plugin pages and finish or cancel active work, then select **Retry**. Live replacement requires approval for both archives and a host that can track all running work. Otherwise restart Cherry Studio. Toggling a running plugin off and on cannot bypass this check. Updating a disabled plugin leaves it disabled until you enable it.

If the catalog is unavailable at startup, the host can resume an already enabled version from the last signed catalog even after it expires. The host rechecks the installed archive, known revocations and the minimum safe version. Installation, re-enabling and updates require a current catalog. An approved update waits for a later restart if the enabled version resumes offline with an expired catalog.

After the [packaged trial setup](publishing.md#run-the-packaged-github-trial), run `bash scripts/official-plugins/trial.sh --updates` to replay signed fixture releases on the same build. Two windows skip an incompatible version, wait for an open review or clone, and switch the page and Worker together. The trial measures the change in row padding in both windows. The final update needs a restart. The new Worker starts on restart and keeps running when the delayed live approval arrives. Git keeps its original version throughout.

The same trial mounts GitHub's `review` server on one Agent and reads PR 42 with the page closed. It holds a read open to check that an update waits. After the switch the same mount discovers `read_pull_request` in place of `get_pull_request`. On restart, the restored `get_pull_request` stays disabled and the fixture records no replay. The rename exists only in the signed test releases.
