# Agent Note: Cancel plugin install previews when the host closes

Status: implemented

English | [中文](2026-12-13-plugin-install-late-preview.zh.md)

## Problem

A plugin install preview makes main stage the fetched package under `feature.plugins.staging` and keep it until `plugin.install.confirm` or `plugin.install.cancel`. `PluginManagerService` only sweeps an unclaimed preview after `PREVIEW_TTL_MS` (15 minutes).

Both renderer hosts released a preview only when it was already in state. A host closed while `plugin.install.preview` or `plugin.install.preview_archive` was still running had nothing to cancel: main kept downloading or cloning the source, and the result arrived later:

- `InstallPluginDialog` stays mounted while closed, so it stored the late preview and showed the abandoned source on the next open; its staging directory waited for the TTL sweep.
- `AddMcpServerModal` stored an upgrade preview that arrived after close as its pending upgrade, so the next open asked the user to confirm an upgrade they had abandoned. A non-upgrade install that finished after close also called `onClose` a second time.

## Decision

`plugin.install.preview` takes a `previewId` (a UUID) from the renderer, so a preview can be cancelled before it settles. `PluginManagerService` keeps each running preview under that id with an `AbortController` and passes its signal to `fetchPluginSource`, which aborts the remote download or git clone.

- `plugin.install.cancel` aborts a running preview as well as a staged one, with the same sender check. An aborted preview removes its staging directory and is never registered, because the signal is checked again right before registration. A `previewId` that is already running or staged is rejected.

[`usePluginInstallPreview`](../../../../src/renderer/hooks/usePluginInstallPreview.ts) owns the renderer's claim on a preview, and both hosts use it.

- `load` passes each request a fresh `previewId` and tags it with a generation. `discard()` or unmount before the request settles cancels that id in main, and `load` resolves `null`; a rejection from such a request is dropped. A result that settles anyway, because the cancel reached main before the preview was registered, is cancelled again.
- `discard()` cancels the held preview. The hosts call it on close, source change (tab, dropped file, import method) and back. Unmount cancels it too.
- `consume()` hands the preview to `plugin.install.confirm` before the request is sent. `confirmInstall` deletes the pending entry before it commits, so a host closed during install sends no cancel.
- In `AddMcpServerModal`, one Confirm click both inspects the package and installs it, so the click is the user's decision. Closing the modal while `plugin.install.preview_archive` runs still installs a new package. Only an upgrade is cancelled, because it needs a second confirmation that a closed modal cannot ask for. A warning toast then says the package was not updated and must be imported again, so the click the user made still gets an answer. Unmount counts as a close. The modal holds only that pending upgrade through the hook. `plugin.install.preview_archive` therefore keeps a main-generated id and is not aborted on close: whether the package is an upgrade is only known once inspection finishes.
- `AddMcpServerModal` stays closable while `plugin.install.confirm` runs, because the install cannot be cancelled once main has taken the preview. An install that settles after close reports only through the existing success or failure toast and writes nothing back into the modal, so a reopened modal shows no stale error or reset.

## Alternatives considered

- Blocking close while a preview loads keeps the dialog open for a remote fetch of unbounded length, while its close button does nothing. Blocking close during install protects nothing either, since the install keeps running.
- Cleaning up only after the abandoned preview settles fixes the stale dialog, but closing then stops nothing: a remote download runs to completion and a git clone can run for up to 120 s, only to be deleted.
- A separate request id with its own cancel route would leave two ids for one preview. Using the preview's own id lets the existing `plugin.install.cancel` cover both the running and the staged state.
- Dropping a late non-upgrade preview in `AddMcpServerModal`, as the plugin dialog does, would silently lose an install the user had already confirmed. Whether it happened would depend on a sub-second timing the user cannot see.
- Reusing `useMiniAppInstallPreview` would need its install/update token split, `expectAppId` and confirm routing turned into parameters; the shared part is only the generation guard.

## Consequences

Closing the plugin dialog stops main's network and disk work for that preview. A local directory or zip source is not interrupted mid-copy: it finishes and is discarded before registration. An MCP archive inspection still runs to completion. A new renderer caller that keeps a preview for a later user decision should hold it through the hook rather than in its own state.

## Verification

- Regression — `src/main/features/plugins/__tests__/PluginManagerService.test.ts`: cancelling a running preview by its id aborts the fetch signal, rejects the preview, leaves no staging directory and nothing to confirm, while a cancel from another window is refused; a cancel that arrives after the fetch still prevents registration; a `previewId` already in use is rejected and the existing preview stays confirmable.
- Regression — `src/renderer/hooks/__tests__/usePluginInstallPreview.test.ts`: `discard()` and unmount during loading cancel the `previewId` the request was given; a preview settling after `discard()` is cancelled and not shown; a discarded request's rejection is dropped; unmount cancels the held preview but not a consumed one.
- Regression — `src/renderer/pages/settings/PluginsSettings/__tests__/PluginsSettings.test.tsx`: closing the install dialog mid-preview cancels the `previewId` it sent before the request settles, and reopening shows the empty source form.
- Regression — `src/renderer/components/mcp/__tests__/AddMcpServerModal.test.tsx`: closing the import modal mid-preview still installs a new package and shows the success toast; an upgrade preview that arrives after close or unmount is cancelled, never confirmed, and reported by a warning toast with the package name and version; closing it with Cancel during install and then failing the install shows the failure toast without an inline error, and a new file can be imported.
