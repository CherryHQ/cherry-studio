# Git Service Module

Main-process Git primitives for repository discovery and non-interactive `git` execution.

## Public Boundary

Import only from `src/main/services/git/index.ts`; internal files are private to this module:

| File | Responsibility |
| --- | --- |
| `gitTypes.ts` | Shared types and `GitCommandError` error classification |
| `gitProbe.ts` | Filesystem-only `.git` traversal (`probeGitRepo`), zero subprocesses |
| `gitExecutable.ts` | Cross-platform `git` resolution (`commandResolver` + `bundledGit` fallback) and macOS `xcode-select -p` shim guard |
| `gitCli.ts` | Stateless `execFile` runner with timeouts, `AbortSignal`, `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`, and Windows `core.longpaths=true` |
| `index.ts` | Curated named-export barrel |

## Testing

- Prefer real temporary Git repositories (`mkdtemp`) for `probeGitRepo` and `gitCli` behavioral tests.
- Inject `GitExecutableResolverDeps` / `GitCliDeps` directly into `createGitExecutableResolver` and `createGitCli` rather than patching globals.
