---
description: Release immutable schemas, an npm archive and a signed catalog from protected main, and verify retries
sources:
  - .github/workflows/plugin-release.yml
  - .github/workflows/plugin-schemas.yml
  - scripts/official-plugins/publish.sh
  - scripts/official-plugins/publish.test.sh
  - scripts/official-plugins/release.ts
  - scripts/official-plugins/reproduce.ts
  - src/main/features/plugins/package/official/distribution.json
---

# Publish an official plugin

English | [中文](publishing.zh.md)

Run both workflows from a reviewed commit on protected `CherryHQ/cherry-studio` `main`. The [distribution settings](../../../../src/main/features/plugins/package/official/distribution.json) select the public repository and schema tag. Restrict both environments to `main` and require release approval.

## Configure release access

- `official-plugin-npm` uses OIDC. In [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/), allow `npm publish` from `CherryHQ/cherry-studio`, workflow `plugin-release.yml`, environment `official-plugin-npm`. Configure each package separately. [npm requires an existing package](https://docs.npmjs.com/cli/v11/commands/npm-trust/). Arrange the first registration with the scope owner. Even [staging a new package](https://docs.npmjs.com/staged-publishing/) publishes a public `0.0.0-stage` placeholder.
- `official-plugin-catalog` holds `PLUGIN_DISTRIBUTION_TOKEN` (Contents write on the distribution repository only) and `PLUGIN_CATALOG_SIGNING_KEY` (Ed25519 PEM). Set the matching public PEM in the repository variable `PLUGIN_CATALOG_PUBLIC_KEY`. Only the publisher may advance `catalog` or create `schema-v*` tags. Block force pushes and deletion on `catalog`, changes and deletion of published tags, and same-named branches.

The npm and catalog jobs each check the public key against the [host pin](../../../../src/main/features/plugins/package/official/trust.ts) before publishing or signing. With only the public variable exported, run `pnpm plugin:release verify-pin` locally. A mismatch stops publication. A key change requires a reviewed host release. Rehearse rotation and emergency revocation before rollout.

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

1. Run [Official plugin schemas](../../../../.github/workflows/plugin-schemas.yml) with `verify` for a local check on the runner. When `main` and `catalog` already exist, use `publish` to add the immutable tag. Only an empty repository needs `bootstrap` to create both branches and the tag together. Check the anonymous readback of all three schemas and both examples. Changed contracts require a new tag and updated manifest references.
2. Run [Publish official plugin](../../../../.github/workflows/plugin-release.yml) with `operation=append` and the exact manifest name, such as `plugin_id=cherry.github`. Enable this workflow’s separate `bootstrap` flag for the first signed catalog only. The build checks the public contracts and catalog history, runs the plugin’s `build` twice in fresh output directories and compares the tarballs.
3. Approve npm publication of the tested archive (`@cherrystudio/official-git@1.0.0` or `@cherrystudio/official-github@1.0.0`). Approve the catalog job separately. It reads the current checkpoint again and compares the public npm archive byte for byte before signing. Verify the public `catalog.json` and check that a compatible host offers the plugin for manual installation. Retry an interrupted publication at the same commit. Changed archive bytes require a new version.

## Renewals and revocations

Run `renew` before the 30-day expiry. For `revoke` or `floor`, supply `plugin_id` and put the exact npm integrity value or previously released minimum version in `value`, respectively. These operations skip the package build and npm publication. If the signed sequence diverges from the number of changes to `catalog.json`, investigate the branch history before retrying.
