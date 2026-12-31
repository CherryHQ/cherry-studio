# Agent Note: Deduplicate local directory skill imports in place

Status: implemented

English | [中文](2026-12-30-local-skill-directory-dedup.zh.md)

## Problem

Importing the same local skill directory repeatedly could create additional packages under `PluginsPackages` and duplicate entries in `agent_global_skill`:

- `installSkillFromDirectory` derived `pluginId` from `(canonicalPath, meta.name)`, so importing a copied/moved directory or re-importing after renaming `SKILL.md` created a new `skill-local-*` package.
- `previewInstall({ kind: 'local_dir' })` derived `pluginId` from `meta.name` without matching existing `skill-local-*` or `skill-system-*` wrappers (and vice versa), so importing the same skill across entry points created separate packages.
- Root `SKILL.md` directories without a frontmatter `name` fell back to the staged directory basename (`package`) during `parsePluginPackage`, breaking name matching across entry points.

## Decision

Add `PluginManagerService.findMatchingLocalStandaloneSkillPluginId` to resolve an existing installed standalone local single-skill package (`source === 'local'`, `manifestSource === 'SKILL.md'`, single projected skill, zero MCP servers, non-builtin, compatible author) before minting a new `pluginId`:

1. Match first by canonical local source directory path (handling both `file://` URLs and raw filesystem paths), covering re-imports after `SKILL.md` renames and cross-entrypoint imports of the same folder.
2. Fall back to matching by normalized skill name (`NFC`, trimmed, lowercased), covering imports of the same skill from copied or moved directories.

Both `installSkillFromDirectory` and `previewInstall({ kind: 'local_dir' })` / `confirmInstall` reuse the matched `pluginId` to upgrade in place without creating another `PluginsPackages` entry. `PluginManagerService.installSkillFromDirectory` serializes imports through `localSkillInstallLock` to prevent concurrent duplicates. `parseSkillMetadata` accepts an optional `fallbackName` so `parsePluginPackage` uses the original folder name instead of `package` when a root `SKILL.md` omits `name`.

## Alternatives considered

- Rejecting duplicate local skill imports with an error: rejected because users re-importing a local skill directory expect in-place refresh/update rather than manual uninstall before re-import.
- Matching across all plugin sources (including `plugin.json` multi-component plugins, remote/marketplace, or built-in plugins): rejected to preserve ownership boundaries and prevent local directory imports from clobbering real plugins or remote provenance.

## Consequences

- Importing two genuinely distinct local skills that intentionally share the same `SKILL.md` `name` (without distinct `author` metadata) now updates the existing local standalone package in place instead of installing side by side.
- `installSkillFromDirectory` calls serialize behind `localSkillInstallLock`; single-skill local directory imports remain fast and deadlock-free (`localSkillInstallLock` always precedes per-plugin locks).

## Verification

- Regression — Run `pnpm exec vitest run --project main src/main/features/plugins/skills/__tests__/PluginSkillDistribution.test.ts src/main/features/plugins/__tests__/parser.test.ts src/main/features/plugins/__tests__/PluginManagerService.test.ts src/main/utils/__tests__/markdownParser.test.ts`. Covers same-skill re-import across paths, `SKILL.md` rename in the same directory, bidirectional `installSkillFromDirectory` and `previewInstall`/`confirmInstall` reuse, concurrent deduplication, real `plugin.json` isolation, and nameless root `SKILL.md` fallback naming.
