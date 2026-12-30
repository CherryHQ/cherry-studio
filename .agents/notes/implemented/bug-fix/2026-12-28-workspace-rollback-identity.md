# Agent Note: Check directory identity before rolling back workspace creation

Status: implemented

English | [中文](2026-12-28-workspace-rollback-identity.zh.md)

## Problem

A failed Git initialization or registration can leave a new project directory behind. While creation is in progress, another operation can move that directory and reuse its path. Deleting by path then removes unrelated files.

## Decision

After creating the directory, `createEmptyWorkspaceOnDisk` records its device, nonzero inode and birth time using `lstat`. On failure it retries the lookup and attempts recursive cleanup only for a matching directory. A failed lookup, an unknown identity or a symbolic link leaves the path alone. The caller still receives the original error.

## Alternatives considered

A successful `mkdir` only establishes ownership at creation time. Skipping all cleanup would also leave every ordinary failure blocking a retry with the same name.

## Consequences

A filesystem without usable identity information may require manual cleanup. The check and removal are separate operations. This guard covers replacements visible at the second lookup and cannot guarantee atomic deletion or protect files added inside the original directory.

## Verification

- Regression — Run `pnpm exec vitest run src/main/ai/agents/__tests__/workspaceEmptyCreation.test.ts`. Ordinary failures clean up the original directory. When the Git step moves it and creates another directory at the same path, the replacement keeps its file and the Git error propagates.
