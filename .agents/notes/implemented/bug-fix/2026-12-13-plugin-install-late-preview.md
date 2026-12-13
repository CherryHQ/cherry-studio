# Agent Note: Release plugin install previews that settle after the host closes

Status: implemented

English | [中文](2026-12-13-plugin-install-late-preview.zh.md)

## Problem

A plugin install preview makes main stage the fetched package under `feature.plugins.staging` and keep it until `plugin.install.confirm` or `plugin.install.cancel`. `PluginManagerService` only sweeps an unclaimed preview after `PREVIEW_TTL_MS` (15 minutes).

Both renderer hosts released a preview only when it was already in state. A host closed while `plugin.install.preview` or `plugin.install.preview_archive` was still running had nothing to cancel, so the result arrived later:

- `InstallPluginDialog` stays mounted while closed, so it stored the late preview and showed the abandoned source on the next open; its staging directory waited for the TTL sweep.
- `AddMcpServerModal` continued into `plugin.install.confirm` for a non-upgrade package and installed it after the user had closed the modal.

## Decision

[`usePluginInstallPreview`](../../../../src/renderer/hooks/usePluginInstallPreview.ts) owns the renderer's claim on a staged preview, and both hosts use it.

- `load` tags each request with a generation. If `discard()` or unmount happens before the request settles, the result is cancelled in main and `load` resolves `null`; a rejection from such a request is dropped.
- `discard()` cancels the held preview. The hosts call it on close, source change (tab, dropped file, import method) and back. Unmount cancels it too.
- `consume()` hands the preview to `plugin.install.confirm` before the request is sent. `confirmInstall` deletes the pending entry before it commits, so a host closed during install sends no cancel.
- `AddMcpServerModal` stays closable while `plugin.install.confirm` runs, because the install cannot be cancelled once main has taken the preview. An install that settles after close reports only through the existing success or failure toast and writes nothing back into the modal, so a reopened modal shows no stale error or reset.

## Alternatives considered

- Blocking close while a preview loads keeps the dialog open for a remote fetch of unbounded length, while its close button does nothing. Blocking close during install protects nothing either, since the install keeps running.
- Aborting the fetch in main needs a cancellation id on `plugin.install.preview` and a signal through `fetchPluginSource`. The abandoned fetch now runs to completion and its staging directory is removed as soon as it settles, which is enough for this bug.
- Reusing `useMiniAppInstallPreview` would need its install/update token split, `expectAppId` and confirm routing turned into parameters; the shared part is only the generation guard.

## Consequences

An abandoned remote preview still finishes its network and disk work in main, then is cleaned up immediately instead of after 15 minutes. Any new renderer caller of `plugin.install.preview*` should go through the hook rather than calling IPC directly.

## Verification

- Regression — `src/renderer/hooks/__tests__/usePluginInstallPreview.test.ts`: a preview settling after `discard()` is cancelled and not shown; a discarded request's rejection is dropped; unmount cancels the held preview but not a consumed one.
- Regression — `src/renderer/pages/settings/PluginsSettings/__tests__/PluginsSettings.test.tsx`: closing the install dialog mid-preview cancels the late preview and reopening shows the empty source form.
- Regression — `src/renderer/components/mcp/__tests__/AddMcpServerModal.test.tsx`: closing the import modal mid-preview cancels the late preview and never calls `plugin.install.confirm`; closing it with Cancel during install and then failing the install shows the failure toast without an inline error, and a new file can be imported.
