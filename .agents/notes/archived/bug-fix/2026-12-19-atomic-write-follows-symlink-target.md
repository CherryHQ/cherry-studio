# Agent Note: Atomic writes follow a symlink to its target file

Status: implemented

English | [中文](2026-12-19-atomic-write-follows-symlink-target.zh.md)

## Problem

The atomic-write buffer path (`atomicWriteFile`, `atomicWriteIfUnchanged` and the `prepareAtomicWrite` behind them) stages its temporary file beside the path it was given and renames it over that path. When that path is a symlink, the rename replaces the link with a regular file. The dotfile it pointed to keeps its old content, and every later write to that path lands in a private file that the user's dotfile manager (stow, chezmoi, yadm) no longer tracks, with no warning. `atomicWriteIfUnchanged` was worse in shape: its version check stats through the link, so it validated the linked file and then replaced the link. The `~/.openclaw` and `~/.dsh` files written by `OpenClawService` and `deepSeekHarness`, the Copilot token file and `file.write_if_unchanged` by path all reach this primitive. `cliHost/configWriter`, `FileEditService` and the memory MCP server had each added their own `realpath` before writing; the shared primitive was the gap.

## Decision

`prepareAtomicWrite` resolves the real write target before opening anything. A path that is not a final symlink is used as given. A final symlink is resolved with `realpath`; the temporary file is staged beside the linked file, takes that file's mode, and is renamed over it, so the link stays. A dangling link is followed by hand to the file it names, and that file is created, the same outcome as `configWriter`. Any other resolution failure propagates (`ELOOP`, `EACCES`): the write fails and the link is left alone. A dangling link into a missing directory fails with `ENOENT` like a plain path; creating directories remains the caller's job. The stream variant (`createAtomicWriteStream`, `createPreparedAtomicWriteStream`, and through them `copy` and `download`) still replaces a final link and is a follow-up.

## Alternatives considered

Refuse to write when the target is a symlink: it turns a working dotfile setup into a hard failure, and it contradicts the three existing call sites, which all write through. Fix only the exposed callers with their own `realpath`: one more copy of the preamble per caller, and the next caller forgets again. Fall back to the caller's path when resolution fails: on a dangling link or a loop that silently replaces the link, which is the defect itself.

## Consequences

Every buffer atomic write pays one extra `lstat`; a non-link target behaves exactly as before. The version check in `atomicWriteIfUnchanged` stats the resolved path, so it always validates the very file the rename replaces. The link is resolved before the temporary file is written, so a link re-pointed in between sends the write to its previous target; the version check covers that target, so the write is misdirected but never lands on a file it did not validate. The by-hand walk of a dangling chain gives up after 40 hops with `ELOOP`, as the kernel does, so a chain turned into a loop after `realpath` cannot spin. A self-referential link now fails with `ELOOP` instead of being flattened into a regular file. The managed-storage guard does not resolve a dangling link, so `file.write_if_unchanged` through a dangling link into managed storage stages its temporary file there before the version check rejects the write and the abort removes it; a crash in between strands a `.tmp-{uuid}` that `orphanSweep` does not collect. Like the [mode-preservation decision](2026-12-19-atomic-write-keeps-target-mode.md), this covers the buffer path only.

## Verification

- Regression — `src/main/utils/file/__tests__/fs.atomic-write-symlink.test.ts`: (real filesystem, skipped on Windows) a write through a link keeps the link and replaces the linked file, with the temporary file staged in the linked file's directory; a `0600` linked file keeps `0600`; an unchanged-version write commits onto the file it validated, still rejects an external rewrite of that file, and rejects a link re-pointed between resolution and the check once its old target is edited, leaving that edit in place; a dangling link, absolute or a relative chain, gets the file it names created; a dangling link into a missing directory rejects with `ENOENT`, a self-referential link with the kernel's `ELOOP`, and a chain that becomes a loop while walked with `ELOOP` from the hop cap, all leaving the links in place; a plain path is created and replaced as before.
- Regression — `src/main/utils/file/__tests__/fs.test.ts` and `fs.atomic-durability.test.ts` stay green unchanged, pinning the no-symlink behavior before and after the change.
