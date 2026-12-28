# Agent Note: Resolve ACP host file paths against the session workspace

Status: implemented

English | [中文](2026-12-04-acp-relative-fs-paths.zh.md)

## Problem

`AcpConnection` handles the ACP `fs/write_text_file` request by resolving `params.path` against the session `cwd` for the exact-approval match and the workspace check, but it wrote the raw `params.path`. Node resolves a relative path against the Electron main-process working directory, so in `acceptEdits` mode or after a session write grant, a relative path such as `.bashrc` passed the workspace check without a prompt and was written outside the workspace. The approval prompt and tool result also showed the raw path. Attended `fs/read_text_file` read the raw path in the same way and read the wrong file.

## Decision

Each handler resolves `params.path` against the session `cwd` exactly once. The resolved path drives the approved-write match, `evaluateAcpClientWrite`, the approval input, the file operation, and the tool result. Reads resolve the same way in both attended and headless modes; only headless reads keep the workspace check.

## Alternatives considered

- Reject non-absolute paths because the ACP schema documents `path` as absolute. The host already resolves relative diff paths in `requestPermission` and headless reads, so rejecting them would break lenient agents without improving the check.
- Resolve only inside the policy and keep writing the raw path. This leaves the check and the write on different targets, which is the defect.

## Consequences

Absolute paths behave as before. Relative paths now read and write inside the session workspace, and approval prompts and the `ACP: Write` tool part carry the absolute path, which renderer consumers display or open as before.

## Verification

- Regression — `pnpm test:main src/main/ai/runtime/__tests__/connections.test.ts`: in `acceptEdits` mode, a relative write lands in the session `cwd` without a prompt and not in `process.cwd()`, and a relative read returns the workspace file; the test failed on the previous revision.
