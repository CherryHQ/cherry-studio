# Agent Note: Reasoning slider rendering and defaults

Status: implemented

English | [中文](2026-12-17-reasoning-slider.zh.md)

## Problem

Continuous slider dragging updated React state and layout positions for every pointer movement. Compact panels replaced the slider with segmented options, and separate default actions obscured the default's position in the effort range.

## Decision

Use one slider panel for both trigger sizes. The shared Slider updates continuous positions through transforms and publishes discrete selections only when the step changes. Radix retains keyboard, form and accessibility semantics. The reasoning panel adds a WebGL track with a moving multicolor ribbon, a large thumb and clickable labelled steps. Service tiers stay in a dropdown; supported Fast remains a lightning button.

A declared model default is marked at its effort step. Selecting it preserves provider Default. Without a declared default, graded efforts exclude Off and Auto; the middle effort becomes the application default, choosing the lower middle for an even count. Chat and Agent submissions explicitly send that fallback. Toggle-only models retain their existing default semantics. Native runtime controls place an unknown default at the middle step and send that concrete value when selected; merely opening their panel does not change runtime configuration.

## Alternatives considered

CSS compositing alone does not provide the requested GPU color animation. A new rendering framework adds unnecessary dependencies for a single shader. Persisting provider Default for an unknown model would leave the displayed fallback inconsistent with Chat and Agent submissions.

## Consequences

WebGL owns decoration only. Unavailable or lost contexts fall back to a static CSS gradient, while the slider remains usable. Reduced motion freezes the shader time. Resize, theme and value observers, animation frames, buffers and programs are cleaned up on unmount. No model capability or service-tier wire mapping changes.

## Verification

- Regression — Slider tests exercise continuous movement, release, cancellation, track clicks, keyboard changes, reversed directions and disabled controls.
- Regression — Panel and composer tests cover default restoration, explicit fallback submissions, Fast and service tiers; deliberate default-resolution faults fail four focused assertions.
- Regression — An Electron component fixture verifies WebGL initialization, track clicks, default selection, dropdown closure, Fast, keyboard navigation and both themes. Captures and recordings live under `.context/cherry-electron-dev/reasoning-panel/`; this does not claim a live model request or packaged-build validation.
