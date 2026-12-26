# Agent Note: HTML artifact default view and source copying

Status: implemented

English | [中文](2026-12-18-html-artifact-default-view.zh.md)

## Problem

Developers reusing generated HTML had to switch each artifact to code. A document containing scripts could require consent before its source controls appeared. Issue #22496 asks for complete source access without running the document.

## Decision

The global preference `chat.code.html_artifact.default_view` defaults to `preview`. Choosing `code` defers preview creation until the user requests it. An inline view switch applies locally. Maximizing preserves that view, while opening a card uses the preference.

## Alternatives considered

Disabling `chat.code.fancy_block` would also remove on-demand preview. Hiding a mounted frame would still load the document. Copying the visible selection would omit content outside it.

## Consequences

Maximizing source grants no script permission. The popup uses its own consent flow in this case. Copying reads the entire source, including whitespace. An edited popup copies the current draft across layouts while preview and capture use the accepted HTML.

## Verification

- AC1 — `preferenceSchemas.test.ts` and `ChatPreferenceSections.test.tsx` cover the default, preference write and remount with stored settings.
- AC2 — `HtmlArtifactView.test.tsx` checks initial and repeated mounts, including streaming fragments.
- AC3 — `HtmlArtifactView.test.tsx` and `HtmlArtifactsPopup.test.tsx` cover explicit preview and script consent.
- AC4 — `HtmlArtifactsCard.test.tsx`, `HtmlArtifactView.test.tsx`, `HtmlArtifactsPopup.test.tsx` and `HtmlArtifactsPopup.session.test.tsx` check complete source and draft copying.
- AC5 — `HtmlArtifactsPopup.test.tsx` covers restricted preview and PNG actions at mocked boundaries.
