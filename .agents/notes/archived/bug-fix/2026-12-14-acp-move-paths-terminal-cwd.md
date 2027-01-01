# Agent Note: Check ACP move endpoints and resolve terminal cwd against the session workspace

Status: implemented

English | [中文](2026-12-14-acp-move-paths-terminal-cwd.zh.md)

## Problem

The ACP permission policy auto-approves a mutation in `acceptEdits` mode, or after a session write grant, when every path it extracts lies inside the workspace. The raw-input extractor only read `path`, `file_path`, and their spellings, so a move whose `rawInput` named its endpoints `old_path` and `new_path` exposed at most one of them. A move with an in-workspace source and an outside destination was approved without a prompt. No agent shipped in the presets is known to send these keys; this closes the gap before one does.

`terminal/create` used `params.cwd` unresolved, the same defect [ACP relative file paths](2026-12-04-acp-relative-fs-paths.md) fixed for file callbacks. A relative `cwd` was spawned against the Electron main-process working directory, and the approval prompt showed the raw relative value.

## Decision

The extractor reads `old_path`, `oldPath`, `new_path`, and `newPath` alongside the existing keys, so both endpoints of a move must lie inside the workspace. `terminal/create` resolves `params.cwd` against the session `cwd` once; the approval input, the canonical shell call, the executable lookup, and the spawn all use the resolved path. An empty or missing `cwd` falls back to the session `cwd`.

## Alternatives considered

- Add only `new_path`. A move sent as `{ old_path: outside, new_path: inside }` extracts no path today and asks; with `new_path` alone it would extract one in-workspace path and be approved, removing a file from outside the workspace.
- Add `source` and `destination` as well. No agent is known to send them, and `source` is too generic a key to treat as a path.
- Reject a relative terminal `cwd` because the ACP schema documents it as absolute. The host already resolves relative file paths, so rejecting would break lenient agents without improving any check.

## Consequences

Moves whose raw input carries an outside endpoint under these keys now prompt. Absolute terminal `cwd` values behave as before; relative ones run inside the session workspace, and the approval prompt shows the absolute directory. Execute permission is not scoped by path, so the terminal change fixes behavior and the prompt, not a permission bypass.

## Verification

- Regression — `pnpm test:main src/main/ai/runtime/acp/__tests__/acpPermissionPolicy.test.ts`: in `acceptEdits` mode, a move with an outside `new_path`, `newPath`, `old_path`, or `oldPath` asks and a move with both endpoints inside is allowed; the test failed on the previous revision, and failed again with only the `new_path` keys added.
- Regression — `pnpm test:main src/main/ai/runtime/__tests__/connections.test.ts`: a `terminal/create` with `cwd: 'sub'` shows `<session cwd>/sub` in the approval and prints that directory as its working directory; the test failed on the previous revision.
