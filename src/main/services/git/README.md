# Git Service Module

Main-process Git primitives and worktree lifecycle services for repository discovery, non-interactive `git` execution, and isolated Agent session checkouts.

## Public Boundary

Import from `src/main/services/git/index.ts` (or resolve `GitWorktreeService` via `application.get('GitWorktreeService')`); internal files are private to this module:

| File | Responsibility |
| --- | --- |
| `gitTypes.ts` | Shared types and `GitCommandError` error classification |
| `gitProbe.ts` | Filesystem-only `.git` traversal (`probeGitRepo`), zero subprocesses |
| `gitExecutable.ts` | Cross-platform `git` resolution (`commandResolver` + `bundledGit` fallback) and macOS `xcode-select -p` shim guard |
| `gitCli.ts` | Stateless `execFile`/`spawn` runner with stdin/NUL-stream support, timeouts, `AbortSignal`, `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`, and Windows `core.longpaths=true` |
| `worktreePath.ts` | Path slugging, repo bucket naming, `<branchSlug>-<shortId>` paths, and containment checks |
| `worktreeInclude.ts` | Bounded, symlink-safe `.worktreeinclude` copy helper |
| `GitWorktreeService.ts` | Lifecycle service owning worktree session creation/rollback, safe removal preflight, bulk purge cleanup, and startup reconciliation |
| `index.ts` | Curated named-export barrel |

## Testing

- Prefer real temporary Git repositories (`mkdtemp`) and `setupTestDatabase()` for `probeGitRepo`, `gitCli`, `copyWorktreeIncludes`, and `GitWorktreeService` behavioral tests.
- Inject `GitExecutableResolverDeps`, `GitCliDeps`, or `GitWorktreeServiceDeps` directly rather than patching globals.
