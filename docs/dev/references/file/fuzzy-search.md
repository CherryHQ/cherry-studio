---
description: Current list and fuzzy-search behavior for the legacy directory-listing IPC methods
sources:
  - src/main/services/file/tree/search.ts
  - src/main/services/file/tree/gitignore.ts
  - src/shared/types/file/common.ts
  - src/main/ipc.ts
---

# Fuzzy Search for Directory Listings

Cherry Studio exposes directory listing and fuzzy search through
`listDirectory()` and `listDirectoryEntries()` in
`src/main/services/file/tree/search.ts`. Both functions run in the main process;
renderers receive flat paths or classified entries without building a filesystem index.

These functions are exported by `@main/services/file`, but renderer access is
still the legacy `window.api.file` surface registered in `src/main/ipc.ts`; they
are not `fileRequestSchemas` IpcApi routes.

## Modes

The value of `searchPattern` selects one of two modes:

- **List mode** (`searchPattern: '.'`, the default) enumerates the requested
  files and directories. Results are bounded by the hard entry ceiling
  (`25,000` entries, `DIRECTORY_TREE_HARD_MAX_ENTRIES`) unless the caller
  supplies a smaller `maxEntries`.
- **Fuzzy search mode** (any other non-empty pattern) matches and scores files
  and directories together. Callers that render a bounded surface should
  always supply `maxEntries`.

Both modes respect recursion, depth, hidden-entry, file/directory, exclusion,
and result-limit options. Returned paths use forward slashes on every platform.

## Fuzzy Matching

Ripgrep enumerates eligible files with its native ignore discovery, including
nested `.gitignore` exceptions even outside a Git repository. JavaScript then
applies the same case-insensitive subsequence rule used for directories and
scores every match. Search queries are not passed as positive ripgrep globs,
which would override ignore rules.

Directories are traversed directly, so a directory-only query does not depend
on ripgrep. File and directory candidates are merged before sorting and before
`maxEntries` is applied.

## Ranking

Candidates are scored using their path relative to the requested root. This
prevents characters in a workspace's parent path from affecting either
matching or ranking.

The score rewards, in order of influence:

1. A filename that starts with or contains the query.
2. Path segments that contain the query as a subsequence.
3. Consecutive matching characters and word-boundary matches.
4. Shorter paths through a logarithmic length penalty.

Directories win ties against files; remaining ties use path order.

## Options

The public `DirectoryListOptions` contract is defined in
`src/shared/types/file/common.ts`:

```typescript
interface DirectoryListOptions {
  recursive?: boolean // default: true
  maxDepth?: number // default: 10; clamped to [1, 16] (<= 0 falls back to 10)
  includeHidden?: boolean // default: false
  includeFiles?: boolean // default: true
  includeDirectories?: boolean // default: true
  maxEntries?: number // default: 25,000 (hard ceiling: 25,000)
  searchPattern?: string // default: '.'
}
```

Fuzzy matching is the main-process behavior for a non-default search pattern;
it is not a renderer-configurable option.

## Usage

```typescript
const entries = await window.api.file.listDirectoryEntries(rootPath, {
  recursive: true,
  maxDepth: 3,
  includeFiles: true,
  includeDirectories: true,
  searchPattern: 'updater',
  maxEntries: 40
})
```

Use `listDirectoryEntries()` when the caller needs to distinguish files from
directories without additional IPC calls. Use `listDirectory()` when paths
alone are sufficient. `listDirectoryEntries()` stats the returned paths with
bounded concurrency and drops an entry if it disappears between listing and
stat.

## Exclusions and Errors

Common generated or dependency directories such as `node_modules`, `.git`,
`dist`, `build`, `.next`, `.nuxt`, `coverage`, and `.cache` are excluded.
Hidden entries are excluded unless `includeHidden` is true.
Exclusions apply inside the requested root, so a root below `build` or `.cache`
still lists its own eligible entries. File results are resolved to absolute paths
after scanning from that root. Ripgrep applies the shared default exclusion
globs before JavaScript fuzzy matching.

Ripgrep exit codes `0` and `1` are normal. Scans enforce bounded stdout/line
limits, a traversal timeout, and a directory-walk budget; when a limit is hit,
partial results collected so far are preserved and the child process is
terminated. For exit codes `2` and above, usable stdout is kept as partial
results and the traversal error is logged; the search throws when no usable
stdout is available. Missing binaries and unexpected signal termination are
also surfaced as errors.
