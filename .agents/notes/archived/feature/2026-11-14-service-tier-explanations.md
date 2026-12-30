# Agent Note: Service Tier Explanations

Status: implemented

English | [中文](2026-11-14-service-tier-explanations.zh.md)

Tracks: CherryHQ/cherry-studio#20244

## Problem

The service-tier radio group in `ModelSpeedControl` (`src/renderer/components/ModelSpeedControl.tsx`, the `supportsServiceTier` block) showed only bare labels from `agent.speed.service_tier.*`: Standard, Auto, Fast, and Flex. Users could not tell what each tier changes (latency, cost, queue priority, capacity), which models support it, or what happens when a selected tier is unsupported. The issue's "Elastic" label does not exist in the UI; the four shipped tiers are the scope.

Two behaviors made this worse:

- `resolveSupportedServiceTier` silently replaced an unsupported selection with the model's default. The popover showed the substituted value with no explanation.
- The stored selection and the effective selection could differ, and the UI did not say so.

## Decision

The [reasoning slider repair](../bug-fix/2026-12-17-reasoning-slider.md) supersedes the earlier expanded descriptions and Details toggle. The fallback contract remains in force.

1. **Concise tier labels.** Standard, Auto, Fast and Flex appear in a compact dropdown without generic description paragraphs.
2. **Provider terms stay separate.** The optional `requestControls.serviceTier.values` projection remains display metadata; the control does not expose wire values or a Details toggle.
3. **Eligibility from the registry.** Selectable tiers come only from the active endpoint's `requestControls.serviceTier.options`. An unsupported saved tier remains visible but disabled.
4. **Explain unsupported selections.** The disabled option visibly shows `saved → effective`. An associated screen-reader description explains the fallback without depending on a native tooltip. Reading the selection does not rewrite it.
5. **Selected and effective values stay visible.** Both the outer trigger and the dropdown trigger show `saved → effective` when they differ. Supported choices show only their name.
6. **Safe default.** The default remains `standard`; request mapping and submit-time coercion are unchanged.

Out of scope: a cost-confirmation step, new provider tiers and request-pipeline changes.

## Alternatives considered

- **Keep the fallback silent and document it elsewhere.** Rejected: the issue asks for explanation at the point of use, and the silent substitution is the main source of confusion.
- **Validation message on save instead of disabled radios.** Considered. It lets users pick an impossible combination and then fixes it after the fact. The chosen design prevents the selection and explains why.
- **Add latency, cost, and capacity numbers to the registry.** Deferred. Providers do not publish comparable numbers, and the registry has no such fields (`packages/provider-registry/src/schemas/provider.ts`). Qualitative copy avoids inventing figures.
- **Use provider terms as labels.** Rejected: it violates the issue's "keep provider-specific terminology distinct" requirement.

## Consequences

The dropdown is compact. Its selected value is the saved choice, while requests use `resolveSupportedServiceTier` to obtain the effective tier. Unsupported saved choices remain selected and disabled until the user picks a supported option. The saved/effective arrow and accessible explanation keep that fallback visible without restoring verbose descriptions or provider parameter readouts.

## Verification

- Regression — `src/renderer/components/__tests__/ModelSpeedControl.ui.test.tsx` verifies that only declared tiers are selectable and an unsupported saved tier appears once, disabled, without rewriting the selection.
- Regression — The same tests verify the saved-to-effective text in both triggers and the disabled option's accessible description, and replacement by a supported choice.
- Regression — `resolveSupportedServiceTier` retains Standard for models without a service-tier control. Provider wire mapping is unchanged.
