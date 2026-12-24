# Agent Note: First-turn workspace provisioning in the transcript

Status: proposed

English | [中文](2026-12-18-workspace-provisioning-progress.zh.md)

## Problem

The composer awaits environment creation before the first message appears. Large checkouts leave the user unsure whether Send worked. A failed creation loses the visible progress and a toast offers no recovery.

## Proposal

Accept one submission per session immediately. Capture its parts, attachments, context and destination once. Show the pending user turn above a collapsed host activity row while the editor accepts a new draft. Keep pending content recoverable until handoff. Replace the preview when the real turn appears. Keep completed activity in memory for this session only, outside model history and message branches.

The host owns layout, submission, cancellation and environment binding. A provisioner supplies localized labels and ordered stage events through the existing plugin namespace. Repeated events update the current stage. Advance only on observed events. Render a determinate ring for valid counts and an indeterminate ring otherwise. Expanded details may include bounded, sanitized diagnostics. Missing labels or an unavailable plugin fall back to host text.

Only dispatch after binding succeeds or the user explicitly chooses the original workspace and the host verifies it. Abort requests wait for a terminal result. The provider cleans partial resources and the host invokes rollback on binding failure. Surface cleanup failures. A late success after cancellation must never trigger dispatch. Keep runtime failures on the existing resend path.

## Alternatives considered

Composer-only progress hides the accepted turn. Plugin-rendered cards lose recovery controls when the plugin unloads. Persisting synthetic assistant messages would leak infrastructure into conversation history.

## Acceptance criteria

- AC1 — Delay provisioning. The user turn and collapsed ring appear immediately. Expand to inspect steps. The editor remains usable and a second submission cannot start. (verification: renderer tests and Electron)
- AC2 — Exercise VCS and a generic provider. Verify localized stages, measured and unknown progress, successful collapse and exactly one turn in the bound directory, including after switching sessions. (verification: renderer tests and Electron)
- AC3 — Fail creation or unload the provider. Expand the error automatically. Retry in place or explicitly continue in the original workspace. Preserve attachments and never silently fall back. (verification: renderer tests and Electron)
- AC4 — Cancel during creation and race cancellation with completion. Verify cleanup, no unintended dispatch and recovery of the original submission without overwriting newer edits. Restart must never auto-send. (verification: renderer tests and Electron)
- AC5 — Fail runtime submission after binding. Resend without creating a second environment. Confirm activity stays out of model input. (verification: renderer tests and Electron)

## Risks

Late events can target a newer attempt. Match session and operation IDs and reject stale callbacks. A plugin may omit counts or fail to clean up. Show uncertainty and report remaining resources without exposing raw command output.
