# Agent Note: Build and publish plugins from an independent repository

Status: proposed

English | [中文](2026-12-31-plugin-authoring-and-publication.zh.md)

## Problem

The author of `alice.notes` should be able to use the same Server, Worker and WebView features as Git and GitHub and publish from their own repository. Today the author needs Cherry Studio's checkout to pack a release. A Worker accepted by the official build fails community validation. Copying the release scripts would give authors a second contract to maintain.

## Current behavior and evidence

- [plugin-cli](../../../../packages/plugin-cli/package.json) is private and exports only `./vite`. It has no executable. The private [SDK](../../../../packages/plugin-sdk/package.json) depends on the private [protocol package](../../../../packages/protocol/package.json). A workspace build can hide both problems.
- The [repository CLI](../../../../scripts/official-plugins/cli.ts) already supports `--community`. It validates, packs and verifies `alice.notes@1.0.0` as `@alice/cherry-plugin-notes@1.0.0`. Its [packer](../../../../scripts/official-plugins/package.ts) imports desktop code.
- Replacing the UI in the [community example](../../../../scripts/official-plugins/schemas.ts) with a Server passes validation. Adding the [GitHub](../../../../plugins/github/plugin.json) summary Worker and `ui.worker` fails at `/extensions/com.cherryai.studio/workers`. The [community schema](../../../../src/main/features/plugins/package/official/contracts.ts) still accepts `native.ui` and `contributes.mcpServers`. The [review record](https://github.com/CherryHQ/cherry-studio/blob/ecee025d0eeeb7a1fa7229709727d7a98cece3a8/src/main/features/plugins/package/community.ts) projects those declarations into `entries` and `hostedServers`.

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

## Proposal

### One authoring contract

Extract the existing data definitions and pure readers into one portable implementation consumed by CLI, registry and desktop. Generate editor schemas from the same definitions, applying channel-specific name rules at the edge. The desktop imports the readers directly. It never depends on the CLI, Vite or npm. Keep file staging and signing outside the SDK. The host checks actual linked exports and grants at activation.

Use the existing Server entry `native.server`, `engines` and requested `hostAccess`. Optional [slot Workers](../../implemented/architecture/2026-12-27-plugin-slot-web-worker.md) require matching `workers` entries and `ui.worker`. An optional [WebView](../../implemented/simplification/2026-12-30-official-plugin-page-entry.md) uses one self-contained `com.cherryai.studio/apps/index.html`. Server `setup(ctx)` registers contributions, including [MCP servers](../../implemented/architecture/2026-12-30-official-plugin-mcp-server.md) through `ctx.registerMcpServer`. New packages omit `native.ui` and `contributes.mcpServers`.

### Independent developer workflow

Provide the `cherry-plugin` executable and keep the [Vite adapter](../../../../packages/plugin-cli/src/vite.ts) optional. Ship usable JavaScript and declarations with resolvable public dependencies. Resolve even type-only references such as `@cherrystudio/protocol` through published dependencies or bundled declarations. A consumer needs neither Electron nor a Cherry Studio checkout. The following commands describe the proposed template in an empty directory.

```sh
npx @cherrystudio/plugin-cli init
pnpm install
pnpm build
pnpm exec cherry-plugin validate .
pnpm exec cherry-plugin pack dist plugin.tgz
pnpm exec cherry-plugin verify plugin.tgz
pnpm exec cherry-plugin publish plugin.tgz
```

The template exposes `pnpm run release` for the whole sequence from build to upload. It calls the pinned local CLI and never publishes the source workspace.

| Command | Observable result |
| --- | --- |
| `init` | Scaffold a private source workspace, local CLI and SDK dependencies, a Server example, optional Worker and page, and the [English and Chinese guides and histories](../../implemented/feature/2026-12-30-official-plugin-discovery.md) (`README.md`, `README.zh.md`, `CHANGELOG.md`, `CHANGELOG.zh.md`) beside `plugin.json`. |
| `build` | Emit a finished directory. The generated `pnpm dev` watches and rebuilds locally. Other builders may supply the directory directly. |
| `validate` | A file checks the manifest. A directory also checks the English and Chinese guides and matching histories headed by the release version. Report the file and failing field. |
| `pack` | Stage only allowed output and generated npm metadata. Produce a reproducible archive without Markdown, source dependencies or install scripts. |
| `verify` | Inspect the finished archive offline, check any supplied digest and report identity, version, inventory and integrity. |
| `publish` | Match the archived manifest to the project, check the document versions and verify the archive against any supplied build digest. Upload that exact archive under the author's credentials. `--dry-run` performs local checks without writing to npm. |

### Version automation

Offer optional Changesets and GitHub Actions files at initialization. A changeset selects a plugin, a semver bump and bilingual notes. The version PR synchronizes the private workspace version, `plugin.json`, `CHANGELOG.md` and `CHANGELOG.zh.md`. Only its merge publishes increased versions from that commit. Build and verify without publish credentials. The publish job checks the retained archive against the build digest. A source merge alone publishes nothing. Authors can also release manually without Changesets.

Git and GitHub use the same build, validate, pack and verify operations. Their [official release process](https://github.com/CherryHQ/cherry-studio/pull/31246) retains version selection, reproducibility checks, provenance, publication credentials, signing and revocation. The community template has no access to those jobs or keys.

## Compatibility and migration

- Replace the repository-only author commands in [official packaging](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md) with thin callers of the shared implementation. Compare Git and GitHub archive bytes on identical inputs before switching. Keep published schema tags and existing releases immutable.
- Replace the legacy entry model for new [community packages](../../implemented/architecture/2026-12-26-community-plugin-distribution.md) only when the CLI, registry and preview agree on the new versioned schema and pin format. Keep the plugin ID, npm name, exact version, integrity and engine ranges. Derive requested access and the Server, Worker and page inventory from verified bytes. Omit `hostedServers` from new pins. A preview cannot count dynamic registrations. Preserve existing pins unchanged. Reject unsupported records explicitly. Never translate legacy entries into executable ones.
- Keep community packages preview-only until the [sandbox](../../implemented/architecture/2026-12-12-sandbox-plugin-process.md) enforces isolation and user grants. This work adds no community execution, automatic listing or new marketplace source.

## Acceptance criteria

- AC1 — In an empty repository, `init` and the packaged tools produce a project that type-checks and builds a Server with a Worker and page without workspace links, private dependencies or Electron. Watch mode rebuilds after an edit. (verification: SDK owner, isolated consumer fixture)
- AC2 — Equivalent official and community projects pass the same entry checks. A missing Worker, mismatched permission, extra page or static MCP declaration fails consistently across author and consumer checks. (verification: contract owner, shared fixtures)
- AC3 — Two builds with identical inputs produce identical archives. Tampering or substituting the other channel fails. A throwing entry and lifecycle script remain inert from validation through publication and registry preview. (verification: CLI owner, archive fixtures)
- AC4 — A manual dry run uploads nothing. Merging the template's version PR publishes exactly the verified archive to the author's scope. A plain merge, mismatched histories or changed digest cannot publish. A retry reuses identical bytes and rejects conflicting bytes. (verification: release owner, isolated registry and workflow replay)
- AC5 — A reviewed version previews only verified static facts. Unsupported records fail explicitly without rewriting an existing pin. A changed pin, unreviewed update or unlisting cannot confer official status or start any Server, Worker or page. (verification: registry and host owners, review and preview tests)
- AC6 — With the same inputs Git and GitHub retain their archive bytes, identities and signed release path. Installing the community template exposes no official authorization. (verification: official release owner, two-package rehearsal without production credentials)

## Risks

Workspace resolution can conceal missing exports until the first independent build. Keep the isolated consumer test in the tooling release gate. A successful publish can look like permission to run. Show npm publication, registry review and preview-only availability separately in CLI output and documentation.
