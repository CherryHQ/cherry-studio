# Agent Note: Restore the native input target when an embedded page regains focus

Status: implemented

English | [中文](2026-12-27-webview-ime-recovery.zh.md)

## Problem

On Chromium 156 a webview can retain its active editor while the native input method loses its target. After focus returns from the address bar, the page reports focus and accepts letters, yet the macOS first responder can have a nil input context. See [#26044](https://github.com/CherryHQ/cherry-studio/issues/26044).

## Decision

On macOS and Windows with Chromium 156, the guest preload waits two animation frames after window focus. It refreshes focus only if the same editable textarea or rich text editor still has focus. During refocus it briefly changes `autocapitalize` so a cached input state does not suppress the native update. It restores the original attribute if the page leaves the temporary value intact and preserves the selection where possible.

## Alternatives considered

Focusing the webview alone can leave the native context empty. Refreshing in the first frame still failed intermittently on first click. A runtime upgrade affects the entire application. Recheck the reproduction without this workaround when adopting Chromium’s [focus synchronization](https://github.com/chromium/chromium/commit/0250f193913e72321c05bf5d1a3dfff2c11b2161) and [input state notification](https://github.com/chromium/chromium/commit/d4c27064387fc94d3c1aca208feb97a538af5f83) fixes.

## Consequences

Page scripts can observe an extra blur and focus. Losing window focus or starting composition cancels pending recovery. A blur handler that moves focus to another control keeps that choice. Other Chromium versions retain native handling.

## Verification

- Regression — `src/preload/__tests__/webviewIme.test.ts` covers platform and version gates, selection, focus changes and composition. In a macOS mini-app webview with local test fields, typing `nihao` and Space after returning from the address bar produces `你好` in both editors. Native Windows input still needs verification.
