# Paths Module

Single source of truth for every filesystem path used by the main process.
All paths are registered in `pathRegistry.ts` and accessed exclusively via `application.getPath()`.

## Quick Start

```ts
import { application } from '@application'

const dir  = application.getPath('feature.files.data')
//=> '/Users/alice/Library/Application Support/CherryStudio/Data/Files'

const file = application.getPath('feature.files.data', 'avatar.png')
//=> '.../Data/Files/avatar.png'

application.getPath('invalid.key')
// TS2345: '"invalid.key"' is not assignable to type 'PathKey'
```

## Module Layout

| File | Role |
|------|------|
| `constants.ts` | Earliest path constants (`CHERRY_HOME`, `BOOT_CONFIG_PATH`, `LOGS_DIR`) and dev-profile isolation — used before the registry exists; imported directly by the pre-registry bootstrappers (`LoggerService`, `BootConfigService`) |
| `legacyProfilePaths.ts` | Resolves read-only probe paths within a recorded legacy profile, including custom directories outside the active userData root |
| `pathRegistry.ts` | `buildPathRegistry()` + `shouldAutoEnsure` + `PathKey` / `PathMap` types. Imported directly by `Application.ts`. ESLint-enforced key format |

**No barrel.** The module's public access point is `application.getPath()`, not an `index.ts` — its files are independent building blocks imported directly by their specific consumers (per [Naming §6.4](../../../../docs/dev/references/architecture/naming-conventions.md): a directory that merely aggregates independent sub-modules gets no barrel).

## Top-Level Namespaces

| Namespace | Ownership | Examples |
|-----------|-----------|----------|
| `cherry.*` | Generic infra under `{cherryHome}` (`~/.cherrystudio` by default) | `cherry.home`, `cherry.bin` |
| `sys.*` | OS-managed directories | `sys.home`, `sys.temp`, `sys.downloads` |
| `app.*` | Electron app: install dir, userData, database, logs, temp root | `app.userdata`, `app.database.file` |
| `feature.*` | Cherry-owned feature data (grouped by feature) | `feature.files.data`, `feature.mcp.oauth` |
| `v1.*` | Old-version paths retained only for cleanup | `v1.trace`, `v1.cli.install` |
| `external.*` | Third-party paths (Cherry reads/writes, does NOT own) | `external.openclaw.config` |

**Default to `feature.*` for active data.** Use `v1.*` only for old-version cleanup targets. The other scopes are effectively closed.
`feature.*` → Cherry creates/manages/may delete. `v1.*` → Cherry never creates and may only inspect/delete during
explicit cleanup. `external.*` → Cherry MUST NOT delete.

## Key Naming Convention

Format: `/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/` (enforced by ESLint `data-schema-key/valid-key`)

- At least 2 segments separated by `.`, each starts with a letter
- Multi-word segments: `snake_case` (e.g. `crash_dumps`, `pdf_translation`)

### File vs Directory

| Style | When | Example |
|-------|------|---------|
| `_file` suffix | Standalone file | `app.exe_file` |
| `.file` last segment | File with sibling keys | `app.database.file` (sibling: `app.database.migrations`) |
| No suffix | Directory (default) | `feature.files.data` |

**Critical:** Directory keys MUST NOT end with `file` — auto-ensure uses this to distinguish files from directories.

## Auto-ensure

`Application.getPath()` auto-creates directories on first access. It caches the attempt for the lifetime of the process. For Cherry-owned `.temp` keys, it also checks that the directory still exists on later lookups and recreates it after cleanup.

- **Directory key** → `mkdirSync(base, { recursive: true })`
- **File key** (ends with `file`) → `mkdirSync(dirname(base))` (file itself is NOT created)
- Failures are logged as warnings; the path is still returned

### NO_ENSURE List

Keys in the `NO_ENSURE` array (in `pathRegistry.ts`) skip auto-ensure. This is
required not only for read-only/external paths, but also when the owning
business workflow must control when materialization happens so a path lookup or
database-only operation cannot create files. Two entry forms:
- **Namespace prefix** (e.g. `'sys.'`, `'external.'`) — matches all keys under it
- **Exact PathKey** — for individual paths that must not be materialized by lookup

Add a key to NO_ENSURE only if the target is **read-only in production**,
**owned by a third party**, or has an explicit owner that performs validated
materialization separately from path resolution, or is a **cleanup-only legacy
target that Cherry must never recreate**.
Type-checked via `satisfies` — typos and stale references fail at compile time.

## The `.` Separator Is Semantic, Not Physical

`a.b.c` does NOT imply `a.b.c` is a sub-path of `a.b` on disk. Examples:

| Key | Physical location | Note |
|-----|-------------------|------|
| `feature.mcp.oauth` | `{cherryHome}/config/mcp/oauth` | Under `config/`, not `mcp/` |
| `feature.agents.workspace_icon_cache` | `{userData}/Cache/WorkspaceIcons` | Disposable thumbnails and index, created by the writer on demand outside `Data/` and `cache.json` |
| `feature.agents.skills.install.temp` | `{app.temp}/skill-install` | Sibling `feature.agents.skills` lives at `{userData}/Data/Skills` |
| `feature.pdf_translation.babeldoc` | `{userData}/Runtime/models/babeldoc` | Grouped with the other downloaded model caches, not under a `pdf_translation/` dir |

**Never assume filesystem nesting from key nesting.** Consult `pathRegistry.ts` directly.

## Composing Paths

### 1. Static sub-path → register a new key

```ts
// ✅ pathRegistry.ts
'feature.knowledgebase.data': path.join(appUserDataData, 'KnowledgeBase'),

// ❌ ad-hoc join bypasses the registry
path.join(application.getPath('app.userdata.data'), 'KnowledgeBase')
```

### 2. Single dynamic filename → use `getPath`'s second argument

```ts
application.getPath('feature.files.data', 'avatar.png')              // ✅
application.getPath('feature.files.data', '../escape')               // ⚠️ warns
```

The filename is validated — absolute paths, `..`, and separators trigger a warning.

### 3. Dynamic directory segment → `path.join` over a registered key

```ts
const workspace = path.join(
  application.getPath('feature.agents.data'),
  agentId
)
```

Reserved for features that genuinely need per-instance subdirectories.

## Adding a New Path Key

1. Pick namespace (almost always `feature.*`; `v1.*` only for cleanup-only old-version paths)
2. Add entry in `pathRegistry.ts` under the appropriate section
3. Reuse hoisted vars (`appUserDataData`, `appTemp`, etc.)
4. Choose key shape: directory (no suffix), standalone file (`_file`), sibling file (`.file`)
5. If read-only, external, cleanup-only, or materialized separately by its owner, add to `NO_ENSURE`
6. Run `pnpm lint`

## File-Level Constraint in `pathRegistry.ts`

No object literals besides the registry itself — the ESLint rule validates every string-keyed property in the file. Helper constants must be primitives; put helper objects in a separate file.

## Bootstrap Order

`buildPathRegistry()` runs once during preboot (after `app.setPath('userData', ...)`, before `app.whenReady()`). Key implications:

- Every value must depend only on sync Electron APIs, `process.resourcesPath`, or Node built-ins
- Computer Use resolves its optional native SDK package on first path access in development. Missing native dependencies fail that feature's lookup without preventing application startup; packaged builds use `extraResources/computer-use`.
- User-facing OS folders (`downloads`, `documents`, `desktop`) are best-effort: if Electron cannot resolve a
  redirected known folder, the registry logs a warning and falls back to the conventional directory under the
  user's home instead of aborting startup
- Calling `application.getPath()` before `initPathRegistry()` throws
- `LoggerService` and `BootConfigService` bypass the registry — they read from `paths/constants.ts` directly (they run before the registry exists)
- Unpackaged runs can set `CS_DEV_PROFILE_ROOT` to keep Cherry home, BootConfig, legacy config discovery, Electron `userData`, and logs below one absolute non-root directory
- Isolated development profiles do not register the global `cherrystudio://` handler. Direct launch arguments and protocol events still route within the instance.

## Testing

Call `vi.unmock('@application')` to exercise the real `Application.getPath()`.
Inject registry entries rooted in a per-test temporary directory using
`__setPathMapForTesting`. Use `node:path` to build fixture paths and
`node:fs` to check which directories were created. See the
[Application.getPath tests](../application/__tests__/Application.getPath.test.ts).

Use `pnpm typecheck` for type-level assertions — vitest's esbuild path doesn't enforce them.
