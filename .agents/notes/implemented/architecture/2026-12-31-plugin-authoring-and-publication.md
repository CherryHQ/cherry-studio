# Agent Note: Build and publish plugins from an independent repository

Status: implemented

English | [中文](2026-12-31-plugin-authoring-and-publication.zh.md)

## Problem

An independent author needs the same Server, Worker and WebView entry checks that Git and GitHub use. A desktop checkout used to hide missing SDK exports, and the community reader rejected a Worker that the official build accepted. Separate copies of the packaging scripts would let those rules diverge again.

## Current behavior and evidence

The [CLI](../../../../packages/plugin-cli/src/cli.ts) builds and inspects projects outside Cherry Studio. The [SDK](../../../../packages/plugin-sdk/package.json) ships JavaScript and type declarations. The [independent consumer test](../../../../packages/plugin-cli/scripts/check-package.mjs) installs packed tools in a temporary project and exercises their public exports.

The [community reader](../../../../packages/agent-plugin-format/src/community.ts) derives a versioned record from the archive. Preview checks it against the actual bytes and target versions before returning static data.

## Bounded context and domain model

A **project** lives at the directory containing `plugin.json`. The author can move that directory between a standalone repository and a monorepo. Its name determines plugin identity. Its version identifies a release of that plugin. The source workspace can have a different npm name.

A **release** binds an npm name and exact version to one archive and its SHA-512 integrity. A **listing** binds a distribution authority to reviewed bytes. A **grant** belongs to the host and user. Publishing, listing and running a plugin are three separate decisions.

## Ownership and boundaries

| Owner | Responsible for |
| --- | --- |
| `@cherrystudio/plugin-sdk` | Public types, runtime APIs and the build-time description of allowed host imports and entries. |
| `@cherrystudio/plugin-cli` | Project generation, local builds, static validation, packaging, verification and publishing the author's archive. |
| Author or official release workflow | Source, version decision, build environment, npm identity and credentials. The official workflow alone updates the signed catalog. |
| Community registry | Independent inspection, review, version pins, indexing and unlisting in `CherryHQ/cherry-studio-plugins`. |
| Cherry Studio | Rechecking bytes and compatibility, preview, installation policy, isolation, permissions and activation. |

## Invariants

1. Both channels use the same extension contract, file layout, size limits, engine checks and entry validation. The standalone CLI targets community authors. The official workflow explicitly selects the official policy before inspection. A package cannot select its own trust level or trigger a fallback.
2. Only the author's build runs project code. Validation, packing, verification, publication and registry inspection never load plugin entries, build configuration or package lifecycle scripts.
3. A community release maps `alice.notes` to `@alice/cherry-plugin-notes`. Reject reserved prefixes `cherry.`, `cherrystudio.` and `builtin.` and the `@cherrystudio` scope. Official Git still maps `cherry.git` to `@cherrystudio/official-git` regardless of its `plugins/vcs` directory.
4. The SDK package version, the CLI version, the host's SDK contract in `engines.sdk` and the plugin release version evolve independently. Installing newer tools grants no host capability.

## Lifecycle, failure, and recovery

```text
project -> build -> validate + pack -> verify archive
  community -> author's npm scope -> review PR -> pinned index -> static preview
  official  -> official npm scope -> signed catalog -> host admission
```

For `alice.notes@1.0.0` the CLI reports the exact npm coordinate and integrity. After npm accepts the archive the author can submit it for [registry review](../../../../scripts/official-plugins/registry.ts). The registry obtains and verifies the bytes independently. A pending or rejected submission leaves the previous listing intact. Moving `latest` cannot change a reviewed version.

A failed check stops before upload. A successful upload needs no immediate public download. If completion is uncertain, retain the archive. On retry, compare an existing exact version with those bytes. A match completes the retry without uploading again. Different bytes require a new version. An inconclusive read leaves the result pending. Retry registry submission separately.

## Falsifiable assumptions and revisit conditions

A clean project should type-check and build with only the published dependency graph. A workspace alias or a private declaration in that test blocks the tooling release. If two builders producing the same files need different admission rules, inspect which input the archive contract omitted before adding a builder-specific rule.

## Alternatives considered

- Distributing the repository scripts would require desktop imports and expose repository-specific release assumptions.
- Publishing the source workspace directly could ship build files and bypass the verified archive.
- Keeping separate community entry definitions would preserve the Worker failure and force authors to describe dynamic MCP registrations twice.

## Decision

### One authoring contract

The CLI, registry and desktop use [the same readers](../../../../packages/agent-plugin-format/src/manifest.ts). The [editor schemas](../../../../packages/agent-plugin-format/src/schema.ts) apply the same entry rules with channel-specific naming. The desktop imports the readers directly. File staging and signing stay outside the SDK. The host checks linked exports and grants at activation.

Use the existing Server entry `native.server`, `engines` and requested `hostAccess`. Optional [slot Workers](2026-12-27-plugin-slot-web-worker.md) require matching `workers` entries and the signed v1 marker `ui.worker`. Official packages expose only actual host operations for user consent. An optional [WebView](../simplification/2026-12-30-official-plugin-page-entry.md) uses one self-contained `com.cherryai.studio/apps/index.html`. Server `setup(ctx)` registers contributions, including [MCP servers](2026-12-30-official-plugin-mcp-server.md) through `ctx.registerMcpServer`. New packages omit `native.ui` and `contributes.mcpServers`.

### Independent developer workflow

The `cherry-plugin` executable accepts a finished build directory or builds with the optional [Vite adapter](../../../../packages/plugin-cli/src/vite.ts). The SDK bundles declarations from `@cherrystudio/protocol`. Consumers need neither Electron nor a desktop checkout. The [author guide](../../../../docs/dev/references/plugin/authoring.md) covers project setup and publication after the tools are released.

The template exposes `pnpm run release` for the whole sequence from build to upload. It calls the pinned local CLI and never publishes the source workspace.

| Command | Observable result |
| --- | --- |
| `init` | Scaffold a private source workspace, local CLI and SDK dependencies, a Server example, optional Worker and page, and the [English and Chinese guides and histories](../feature/2026-12-30-official-plugin-discovery.md) (`README.md`, `README.zh.md`, `CHANGELOG.md`, `CHANGELOG.zh.md`) beside `plugin.json`. |
| `build` | Emit a finished directory. The generated `pnpm dev` watches and rebuilds locally. Other builders may supply the directory directly. |
| `validate` | A file checks the manifest. A directory also checks the English and Chinese guides and matching histories headed by the release version. Report the file and failing field. |
| `pack` | Stage only allowed output and generated npm metadata. Produce a reproducible archive without Markdown, source dependencies or install scripts. |
| `verify` | Inspect the finished archive offline, check any supplied digest and report identity, version, inventory and integrity. |
| `publish` | Match the archived manifest to the project, check the document versions and verify the archive against any supplied build digest. Upload that exact archive under the author's credentials. `--dry-run` performs local checks without writing to npm. |

### Version automation

`init --changesets` adds a [version script](../../../../packages/plugin-cli/templates/version-plugin.mjs) and a [GitHub workflow](../../../../packages/plugin-cli/templates/release.yml). Each changeset specifies the private project, a semver bump and bilingual notes. The version PR updates `package.json`, `plugin.json` and both histories. A push to `main` can prepare the PR. Only a merged version PR from the repository's bot branch triggers the build. A separate job checks the retained archive against the digest and confirms that the same plugin increased its version relative to the first parent. Only its upload step receives the author's npm token.

Git and GitHub share the packaging checks. Their [official release process](https://github.com/CherryHQ/cherry-studio/pull/31246) retains source provenance, reproducibility checks, credentials, signing and revocation. The community template has no access to those jobs or keys.

## Compatibility and migration

- [Official packaging](2026-12-18-official-plugin-distribution-and-server.md) uses the shared packer with an explicit channel policy. Published schema tags and releases remain immutable.
- [Community review](2026-12-26-community-plugin-distribution.md) uses format 2. It pins the plugin ID, npm name, exact version, integrity, engines, requested access and static entries. Dynamic services cannot be counted from an archive, so `hostedServers` is absent. Older records remain intact and require a fresh review. The reader rejects unsupported formats.
- Community packages remain preview-only pending [sandbox enforcement](2026-12-12-sandbox-plugin-process.md). Publication cannot add a marketplace source, list a plugin or grant execution.

## Consequences

Package tests must install the built tools outside the workspace to catch unresolved exports. A retained archive allows an author to reconcile an uncertain npm result independently of registry review. Changing the contents of a published version requires a new version.

## Verification

- AC1 — `pnpm --filter @cherrystudio/plugin-cli test:package` builds standalone projects, loads all public SDK entries and checks the Worker output after an edit.
- AC2 — `scripts/official-plugins/community.test.ts` and `officialArchive.test.ts` exercise matching entries, missing Workers, mismatched access, extra pages and rejected legacy declarations.
- AC3 — The package test compares two builds byte for byte. `community.test.ts` and `publish.test.ts` reject substitutions and inspect throwing entries without executing project scripts.
- AC4 — `publish.test.ts` verifies dry runs, conflicting versions and retry after a lost response. `replay-release.mjs` exercises the generated shell steps with a recording npm substitute. Local condition checks skip ordinary merges.
- AC5 — `registry.test.ts` verifies exact pins, rejects unsupported records and mutations, and preserves identity on unlisting. Preview checks return only static data.
- AC6 — `scripts/official-plugins/reproduce.ts` produced byte-identical Git and GitHub archives at a fixed source revision. `publish.test.sh` exercised signing, retry and rollback rejection with temporary keys and local remotes.
