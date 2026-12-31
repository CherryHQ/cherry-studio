# Changesets

This folder contains configuration and changeset files for managing package versioning and publishing in the Cherry Studio monorepo.

## What is Changesets?

Changesets is a tool to help manage versioning and publishing for multi-package repositories. It tracks changes to packages and automates:

- Version bumping based on semantic versioning
- Changelog generation
- Package publishing
- Dependency updates between packages

## Quick Start

### Adding a changeset

When you make changes that should be published, run:

```bash
pnpm changeset add
```

This will:

1. Ask which packages have changed
2. Ask for the type of change (patch/minor/major)
3. Ask for a description of the change
4. Create a changeset file in `.changeset/`

> **Note**: CI will check that PRs modifying packages include a changeset.

Run `pnpm changeset:check` to validate pending changesets. Entries must name an
existing workspace package that is neither `private: true` nor listed in
`config.json`'s `ignore` setting. A `workspace:*` dependency does not make a package
private, and public packages can include a changeset for their first release.

Run `pnpm changeset:check --base origin/main` (or your stack's base branch) to also
reject entries for packages with no changed files in this change scope. This
includes committed, staged, unstaged, and untracked files relative to the merge
base. Only newly added or edited changesets receive this scope check; pending
changesets inherited from the base remain valid. PR CI supplies its target branch
as the base; the release workflow checks package eligibility without a PR scope.
Empty changesets (`pnpm changeset add --empty`) remain valid when no package
release is needed.

### Versioning and publishing

Versioning and publishing are handled automatically by CI — you do **not** need to run `changeset version` or `changeset publish` locally. See the [CI/CD Integration](#cicd-integration) section below.

## Configuration

See `config.json` for the changeset configuration:

- **changelog**: Uses `@changesets/changelog-github` to generate GitHub-linked changelogs
- **access**: `public` - packages are published publicly
- **baseBranch**: `main` - PRs target this branch
- **updateInternalDependencies**: `patch` - internal deps are updated on any change

## Packages managed

| Package | Description |
| --- | --- |
| `@cherrystudio/web-search` | Portable web-search protocols and optional content utilities |
| `@cherrystudio/plugin-cli` | Standalone plugin scaffolding, packaging and author releases |
| `@cherrystudio/plugin-sdk` | Server, Worker and isolated page APIs for plugin authors |
| `@cherrystudio/provider-registry` | Cross-platform provider/model catalogs, schemas, and lookup |
| `@cherrystudio/ai-core` | Unified AI Provider Interface |
| `@cherrystudio/ai-sdk-provider` | AI SDK provider bundle with CherryIN routing |
| `@cherrystudio/extension-table-plus` | Table extension for Tiptap |
| `@cherrystudio/file-preview` | Portable React previews for PDF, DOCX, PPTX, XLSX and images |
| `@cherrystudio/remote-protocol` | Remote access schemas and Agent recovery contracts |
| `@cherrystudio/remote-transport` | Encrypted Noise XX transport and JSON-RPC |

### Dependency relationships

```
ai-core (peer-depends on) → ai-sdk-provider
remote-transport → remote-protocol
```

Changeset automatically handles updating peer dependency ranges when `ai-sdk-provider` is published.

## CI/CD Integration

The release workflow (`.github/workflows/release-packages.yml`) uses [changesets/action](https://github.com/changesets/changesets/blob/main/packages/action/README.md) and works in two phases:

Runs are serialized without cancelling an ongoing npm publication. Immediately
before running Changesets, the workflow checks that its event commit is still the
current remote `main`. Obsolete runs skip versioning and publishing. If no newer
eligible run is queued (for example, the latest push only changed unrelated files),
start a new manual `Release Packages` run on `main`; re-running an old event keeps
its obsolete commit.

### Phase 1 — Accumulate changes

When a PR containing changeset files is merged to `main`, the action detects pending changesets and **creates or updates** a "Version Packages" PR. This PR:

- Bumps package versions based on all accumulated changesets
- Generates/updates `CHANGELOG.md` for each package
- Deletes consumed changeset files

Multiple PRs with changesets can merge before a release — the Version Packages PR keeps updating to include all of them.

### Phase 2 — Publish

When a maintainer decides it's time to release, they **merge the Version Packages PR**. This triggers the workflow again, and since there are no more pending changesets, the action runs `pnpm changeset:publish` to publish the updated packages to npm.

**In short**: changesets accumulate automatically; you control when to release by merging the Version Packages PR.

### Publish a UI alpha

`@cherrystudio/ui` stays outside automatic versioning while it uses alpha versions.
Bump the alpha in `packages/ui/package.json`. Release any pending GenUI Protocol
changes through the normal Version Packages PR first.

Run **Release Packages** on the current `main` with `ui_version` set to the exact
alpha version. This mode publishes only the checked UI tarball to the existing
`latest` tag. It checks every export and verifies the packed protocol dependency
on npm. Leave the input blank for normal Changesets runs.

## Learn more

- [Changesets documentation](https://github.com/changesets/changesets)
- [Common questions](https://github.com/changesets/changesets/blob/main/docs/common-questions.md)
