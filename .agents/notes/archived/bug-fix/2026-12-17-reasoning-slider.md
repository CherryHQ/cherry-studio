# Agent Note: Reasoning slider rendering and defaults

Status: implemented

English | [中文](2026-12-17-reasoning-slider.zh.md)

## Problem

Continuous slider dragging updated React state and layout positions for every pointer movement. Compact panels replaced the slider with segmented options, and separate default actions obscured the default's position in the effort range.

## Decision

Use one slider panel for both trigger sizes. The shared Slider updates continuous positions through transforms and publishes discrete selections only when the step changes. Radix retains keyboard, form and accessibility semantics. The reasoning panel adds a WebGL track with a moving multicolor ribbon, a large thumb and clickable labelled steps. Service tiers stay in a dropdown; supported Fast remains a lightning button.

A declared model default is marked at its effort step. Selecting it preserves provider Default. Without a declared default, graded efforts exclude Off and Auto; the middle effort becomes the application default, choosing the lower middle for an even count. Chat and Agent submissions explicitly send that fallback. Toggle-only models retain their existing default semantics. Native runtime controls place an unknown default at the middle step. Track and keyboard selection send the concrete grade; clicking its existing Default-labelled marker sends the runtime default sentinel to clear an override. Merely opening the panel does not change runtime configuration.

Only a supported, selected `ultra` tier receives the violet/rose/gold GPU treatment. Explicit entry plays a 550 ms sweep, then leaves slow intersecting light bands and sparse glints. Repeated selection and reopening do not replay it; an 800 ms cooldown limits boundary jitter. Known model defaults may resolve to Ultra; native unknown defaults never infer it from the slider position. Reduced motion retains the palette without animation, and context loss retains an Ultra-specific static gradient.

The shared reasoning policy owns the application fallback, and both the display and Translate requests use it. Queue payloads retain the original selection separately from the resolved request effort, so editing text does not turn Default into a persistent concrete grade. The compact service-tier presentation supersedes the description/Details clauses in [Service Tier Explanations](../feature/2026-11-14-service-tier-explanations.md), while preserving visible saved-to-effective fallback and an accessible explanation.

Chat hides reasoning grades that leave its enabled search without a compatible route. Filtering uses the shared provider/model/endpoint router for each candidate, so a working client-search fallback keeps the grade available. The panel, ordinary/queued sends and edited-message resends use the same filtered range. A hidden saved selection or declared default resolves to an explicit available default without rewriting the preference; disabling the conflict restores the original selection. A graded range reduced to one option retains its inline default. Native runtimes keep their advertised options because their tools belong to the runtime.

## Alternatives considered

CSS compositing alone does not provide the requested GPU color animation. A new rendering framework adds unnecessary dependencies for a single shader. Persisting provider Default for an unknown model would leave the displayed fallback inconsistent with Chat and Agent submissions.

## Consequences

WebGL owns decoration only. Unavailable or lost contexts fall back to a static CSS gradient, while the slider remains usable. Reduced motion freezes the shader time. Resize, theme and value observers, animation frames, buffers and programs are cleaned up on unmount. No model capability or service-tier wire mapping changes. Pointer input has no thumb ring; keyboard navigation retains the shared focus halo, including forced colors. Forced colors use the native track rather than the decorative canvas.

## Verification

- Regression — Slider tests exercise continuous movement, release, cancellation, track clicks, keyboard changes, reversed directions and disabled controls.
- Regression — Panel and composer tests cover default restoration, explicit fallback submissions, Fast and service tiers; deliberate default-resolution faults fail four focused assertions.
- Regression — An Electron component fixture verifies WebGL initialization, track clicks, default selection, dropdown closure, Fast, keyboard navigation and both themes. Captures and recordings live under `.context/cherry-electron-dev/reasoning-panel/`; this does not claim a live model request or packaged-build validation.

- Regression — Ultra interaction tests distinguish real Ultra from a model’s highest tier, declared defaults, runtime tier aliases and rollback. Electron checks cover entry, cooldown, reduced motion and context-loss fallback with keyboard input still working.

- Regression — Shared Slider tests cover rejected controlled values, cancellation, unchanged commits and batched accepted clicks; Electron geometry checks cover RTL. Shared reasoning and Translate tests cover toggle-only defaults and display/request agreement; composer queue tests preserve the raw Default selection through editing.

- Regression — Route tests distinguish native effort conflicts from client fallback and unrelated tool failures. Panel/Electron checks cover hidden labels, click/drag/keyboard navigation and restoration; Chat tests verify filtered request defaults without preference writes. Shared tests cover hidden declared defaults and a single remaining grade.
