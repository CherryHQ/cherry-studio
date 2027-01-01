---
description: Build and publish a community plugin from an independent repository
sources:
  - packages/plugin-cli/src/cli.ts
  - packages/plugin-cli/src/init.ts
  - packages/plugin-cli/src/project.ts
  - packages/plugin-cli/src/archive.ts
  - packages/plugin-cli/src/publish.ts
  - packages/plugin-cli/src/npmRegistry.ts
  - packages/plugin-cli/templates/version-plugin.mjs
  - packages/plugin-cli/templates/release.yml
  - packages/agent-plugin-format/src/schema.ts
  - packages/agent-plugin-format/src/community.ts
  - scripts/official-plugins/registry.ts
  - scripts/official-plugins/registryCli.ts
---

# Publish a community plugin

English | [中文](authoring.zh.md)

Use Node.js 24 and pnpm 12. Choose an npm scope you control. For example, `alice.notes` in `plugin.json` publishes as `@alice/cherry-plugin-notes`. The source project's `package.json` stays private. Reserve `cherry.`, `cherrystudio.` and `builtin.` for the host.

## Start a project

```sh
npx @cherrystudio/plugin-cli init notes --name alice.notes --worker --page
cd notes
pnpm install
pnpm run typecheck
pnpm dev
```

The [template](../../../../packages/plugin-cli/src/init.ts) always includes a Server. Omit `--worker` or `--page` to skip the interactive summary or isolated WebView. The editor schema in `community.schema.json` uses the same definitions as the CLI. `pnpm dev` rebuilds local files on edits. Stop it before packing. It does not load the plugin into a desktop session.

Keep host requirements in `extensions.com.cherryai.studio`. `engines.sdk` selects the host contract. The SDK and CLI dependencies select development tools. See [plugin dependencies](README.md) for Server imports and Worker declarations. Register contributions, including MCP servers, in `setup(ctx)`.

## Verify the archive

```sh
pnpm build
pnpm exec cherry-plugin validate .
pnpm exec cherry-plugin pack dist notes.tgz
pnpm exec cherry-plugin verify notes.tgz
pnpm exec cherry-plugin publish notes.tgz --dry-run
```

A different builder can supply `dist`. Only the build runs project code. `validate plugin.json` checks the manifest alone. `validate .` also checks the [bilingual guides and histories](publishing.md) beside it. The two changelogs must cover the same releases, newest first, starting with the manifest version.

`pack` takes a finished directory and a new filename. It generates npm metadata and rejects extra files. Keep sources, lifecycle scripts and Markdown outside the build directory. `verify` reports the package, exact version, inventory and SHA-512 integrity offline. Pass its full `sha512-…` value with `--integrity` when verifying or publishing a retained artifact. A dry run checks the source manifest against the archived bytes and uploads nothing.

## Publish or reconcile an upload

Authenticate with npm for your scope. Run `pnpm exec cherry-plugin publish notes.tgz` to upload the checked file. Alternatively, `pnpm run release` builds and retains `releases/alice.notes-1.0.0.tgz` before publishing. Add `--dry-run` to rehearse this sequence. Stable versions use `latest` and prereleases use `next`.

If npm's response is lost, keep the file and run the printed `publish` command with `--retry` and the original integrity. This checks only the exact npm version. A matching digest completes the retry. Different bytes require a new version. A missing or inconclusive response stays pending. If you confirm npm never accepted the file, submit the same archive again without `--retry`.

## Automate version PRs

Add `--changesets` to `init` for a standalone GitHub repository. Commit `pnpm-lock.yaml`, allow Actions to create pull requests and configure `NPM_TOKEN` with publish access to your scope. Use the example in `.changeset/README.md`. Each release note selects the private package name and a `patch`, `minor` or `major` bump. Write English under `## en` and Chinese under `## zh`.

A push to `main` lets Changesets open or update a version PR. The [version script](../../../../packages/plugin-cli/templates/version-plugin.mjs) synchronizes both manifests and both changelogs. Only merging that bot PR from `changeset-release/main` in the same repository triggers the [release workflow](../../../../packages/plugin-cli/templates/release.yml) for the merged commit. It builds without npm credentials and retains the verified archive. A separate job checks the digest, plugin identity and version increase against the first parent. Only its upload step receives the npm token. Rerunning the failed publish job reconciles the retained artifact.

## Request review

Submit the exact npm package and version for review in `CherryHQ/cherry-studio-plugins`. The [registry](../../../../scripts/official-plugins/registry.ts) downloads and checks the bytes independently. A format 2 pin records identity, integrity, engine ranges, requested permissions and static entries. Older records require review. A registry update cannot silently replace the bytes of a reviewed version.

Community packages support read-only preview. Publishing or listing grants no execution rights, official signature or automatic installation.
