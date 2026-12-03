# Agent Note: Desktop thinking toggle for fixed-reasoning models

Status: implemented

English | [中文](2026-12-03-thinking-toggle-fixed-models.zh.md)

## Problem

Desktop chat hid the thinking control for fixed-reasoning models (REASONING capability without a tunable `selectableEfforts` vocabulary) because `deriveThinkingOptions()` returned `undefined`, so `ModelSpeedControl` returned `null`. Mobile shows an on/off switch for the same models, and issue #24820 requires desktop parity: a visible thinking switch plus intensity selector where tunable, both changing the wire values, hidden only for non-reasoning models.

## Decision

Surface a minimal `default`/`none` on/off toggle for fixed-reasoning models that carry a materialized `reasoning` object. `default` means provider default (reasoning on) and omits the knob; `none` explicitly disables where the endpoint wire supports `off`, otherwise the request omits. `resolveReasoningEffortForModel()` maps any stale tunable effort to `default` on fixed models and preserves explicit `none`. The main resolver allows `none` for fixed models (no declared tiers) and emits the endpoint `off` mode; tunable models that deliberately omit `none` keep the previous omit behavior so a stale off cannot disable a model that forbids it. Capability-only models without a materialized `reasoning` object stay hidden to preserve the no-assistant stripping behavior. Non-reasoning models stay hidden.

## Alternatives considered

Synthesizing `none` inside `deriveSelectableEfforts()` for every fixed model was rejected: the renderer has no wire profile, so it could not distinguish an always-on wire (no `off` mode) from a generic wire that supports disable, producing a switch that does nothing on always-on endpoints. Keeping fixed models hidden was rejected because it preserves the reported desktop/mobile gap. Allowing per-turn reasoning without an assistant was deferred: persistent controls have no owner there and `handleReasoningEffortChange` early-returns, so that scope stays unchanged.

## Consequences

Chat and agent composers show the thinking switch for tunable and fixed-reasoning models and hide it for non-reasoning models. Switching from a tunable effort to a fixed model lands on provider Default (on) instead of silently turning thinking off. `none` on a fixed model disables thinking on wires with an `off` mode (for example generic `reasoningEffort: none`) and omits on wires without one.

## Verification

- Regression — `reasoningVocabulary.test.ts`: fixed models expose `['default','none']`, stale tunable effort maps to `default`, explicit `none` preserved, `isThinkingEnabled` distinguishes on/off.
- Regression — `reasoningSerializers.test.ts` C5: fixed `none` encodes `{reasoningEffort:'none'}` on the generic wire; tunable without `none` still omits.
- Regression — `ModelSpeedControl.ui.test.tsx`: fixed model renders the on/off radio menu without a slider and switches to `none`.
- Regression — `ChatComposer.test.tsx` + `AgentComposer.test.tsx`: 348 passed with the new projection.
