# Agent Note: Per-model reasoning capability overrides

Status: proposed

English | [中文](2026-10-27-per-model-reasoning-capability.zh.md)

## Problem

[Issue #22726](https://github.com/CherryHQ/cherry-studio/issues/22726) groups several different reasoning failures: rejection of `max`, rejection of `minimal` or `high`, sparse accepted sets, and a recorded `low` selection followed by rejection of `none`. These failures occur across models and execution routes. A request URL can even name the official API while the observed response disagrees with its documented levels. Neither model names, preset bindings, nor URL identity establish the complete serving contract.

The [GPT-6.1 Sol documentation](https://developers.openai.com/api/docs/models/gpt-6.1-sol) declares `low`, `medium`, `high`, `xhigh`, and `max`; [the migration guide](https://developers.openai.com/api/docs/guides/latest-model) separately requires Responses for tool calling. Restricting reasoning levels does not fix an unsupported endpoint/tool combination. Keep these two contracts separate.

`user_model.reasoning` contains inferred metadata, not explicit user intent. Model CRUD does not expose reasoning overrides. Model reads and request preparation resolve support separately; assistant custom parameters and Gateway call overrides can subsequently replace generated reasoning parameters. Adding an editor without fixing these boundaries would preserve UI/wire divergence.

This revises the same proposed owner introduced in [PR #22732](https://github.com/CherryHQ/cherry-studio/pull/22732), retaining its AC1–AC8 and extending their coverage. The user selected **known formats with structured parameters**, excluding arbitrary JSON/templates. This is a design proposal; implementation verification and human Approval of the current Spec head are tracked separately.

## Proposal

### Scope and ownership

Configure the actual provider/model row, optionally narrowed to an existing endpoint type. Two providers serving the same model ID remain separate scopes. An endpoint means the selected outgoing protocol on that row, not a URL-pattern rule; changing its base URL retains the explicit settings and requires the operator to reassess them.

Keep catalog facts, including documented `max` support. Explicit user configuration overrides registry defaults for its own scope. Do not globally cap Luna, restore capabilities only for a preset, infer support from hostnames, probe providers, or retry HTTP 400 with progressively weaker settings. Keep the existing nearest-concrete-tier repair independently of this feature.

Reuse `ProviderRegistryService`, `ModelService`, the closed reasoning interpreter, and existing SDK adapters. Add no lifecycle service or parallel serializer. Cross-process schemas belong in `src/shared/data/types/reasoningOverrides.ts`, with model projections in `src/shared/data/types/model.ts`; typed model mutations remain in the existing model DataApi. Executable wire descriptors remain in the provider-registry/main boundary, never in SQLite or renderer state.

### Persist intent and patch only edited fields

Append a migration adding nullable JSON `user_model.reasoningOverrides` (SQL name follows the existing schema convention). Existing rows receive `null`; the old `reasoning` column remains inferred metadata. Never rewrite a shipped migration or backfill inferred data as user intent. Reconciliation, metadata refresh, and catalog updates preserve explicit overrides, even when an override currently equals the inherited value.

The stored object has `model` and `endpoints` scopes. The following is a proposed storage example, not a raw HTTP body:

```json
{
  "model": {
    "levels": ["low", "medium", "high", "xhigh"],
    "offEnabled": false,
    "auto": { "mode": "disabled" }
  },
  "endpoints": {
    "openai-chat-completions": {
      "shape": { "type": "flat-effort" },
      "effortMap": { "max": "xhigh" }
    }
  }
}
```

| Field | Meaning and validation |
| --- | --- |
| `sendParameters` | Boolean. `false` suppresses all reasoning emissions and hides the reasoning control; it does not promise to stop server-side reasoning. Other stored fields remain available for re-enabling. |
| `shape` | Endpoint scope only: one closed format allowed by that endpoint in the table below. Chat Completions, Anthropic Messages, and Gemini Generate Content each have their own union; model scope, Responses, and Ollama do not accept `shape`. Omission preserves the inherited vendor contract, including custom registry wire operations. |
| `levels` | Unique concrete tiers from `minimal/low/medium/high/xhigh/max/ultra`, ordered by the existing canonical order. Replaces the whole inherited set. `[]` deliberately exposes no concrete tier; it does not disable Off/Auto or inherit a fallback list. |
| `effortMap` | One-step mapping from an incoming concrete tier to a member of the effective `levels`, before nearest-tier fallback. Maps replace as a whole; `{}` clears inherited user mappings. No chains, cycles, mode keys/values, or arbitrary vendor strings. This maps user intent, not JSON paths. |
| `offEnabled` | Whether explicit Off is selectable and encodable. It may be enabled only if the effective profile has an Off operation. Off is never a numeric effort or nearest-tier candidate. |
| `auto` | Atomic union: `{mode:"disabled"}` hides Auto; `{mode:"profile"}` offers Auto using the effective profile operation; `{mode:"effort",effort:ConcreteEffort}` offers Auto with an explicit concrete target. Only the last variant accepts/requires `effort`, which must belong to effective `levels` and be encodable by the profile's Auto operation. Omission inherits the whole setting. |
| `budget` | Budget profiles only: integer `min`, `max`, optional `default`, and optional `byLevel` entries for effective concrete tiers. Require a valid interval and every explicit value inside it and the profile's hard limits. Mode sentinels such as Gemini `-1` are profile-owned, not editable budget values. |

Except for `shape`, fields may appear in both scopes. An omitted field inherits. Profile-incompatible explicit fields fail validation instead of disappearing silently. Sparse levels such as `low/high/max` are valid. A user may explicitly enable reasoning for an unrecognized model by providing an encodable configuration; disabling the model's reasoning capability still wins and preserves its dormant overrides.

Extend create/update schemas with typed overrides. For updates, omission preserves the stored field, `null` deletes that field's explicit value, and a supplied value replaces that field. `model: null` clears the model scope; `endpoints[endpoint]: null` clears that endpoint scope; `endpoints: null` clears all endpoint scopes; top-level `reasoningOverrides: null` restores complete inheritance. Stored JSON contains no deletion markers. Arrays, `shape`, `auto`, `effortMap`, and `budget` are atomic field values, not recursive merge languages.

Apply a patch against the latest row inside one synchronous `withWriteTx`, validate the resulting effective configuration, then commit. The editor submits only dirty fields, so independent endpoint/model edits do not overwrite one another. Same-field concurrent writes follow existing last-committed-write behavior. Bulk updates retain their existing all-or-nothing transaction contract. Refresh affected model reads through the repository's existing DataApi convergence pattern; do not invent a second configuration cache.

### Type boundaries and validation

Use the repository's existing Zod 4 schemas as the source of truth and derive DTOs with `z.infer`; do not maintain matching handwritten interfaces. Reuse registry `ReasoningEffort` and `ENDPOINT_TYPE` values. Derive concrete tiers by excluding `none` and `auto`; UI Default remains a selection mode, never a tier. The following sketch describes the intended inferred types, not an additional declaration to maintain:

```typescript
import { ENDPOINT_TYPE, type ReasoningEffort } from '@cherrystudio/provider-registry'

type ConcreteEffort = Exclude<ReasoningEffort, 'none' | 'auto'>
type AutoOverride =
  | { mode: 'disabled'; effort?: never }
  | { mode: 'profile'; effort?: never }
  | { mode: 'effort'; effort: ConcreteEffort }
type BudgetOverride = {
  min: number
  max: number
  default?: number
  byLevel?: Partial<Record<ConcreteEffort, number>>
}
type ParameterOverrides = {
  sendParameters?: boolean
  levels?: ConcreteEffort[]
  effortMap?: Partial<Record<ConcreteEffort, ConcreteEffort>>
  offEnabled?: boolean
  auto?: AutoOverride
  budget?: BudgetOverride
}
type ModelReasoningOverride = ParameterOverrides & { shape?: never }
type ChatReasoningOverride =
  | ModelReasoningOverride
  | (Omit<ParameterOverrides, 'budget'> & {
      shape: { type: 'flat-effort' | 'nested-effort'; flag?: never }
      budget?: never
    })
  | (Pick<ParameterOverrides, 'sendParameters' | 'offEnabled'> & {
      shape: { type: 'chat-template'; flag: 'enable_thinking' | 'thinking' }
      auto?: Exclude<AutoOverride, { mode: 'effort' }>
      levels?: []
      effortMap?: Partial<Record<ConcreteEffort, never>>
      budget?: never
    })
type NativeModeOverrides = Omit<ParameterOverrides, 'auto'> & {
  auto?: Exclude<AutoOverride, { mode: 'effort' }>
}
type NativeBudgetOverride = NativeModeOverrides & {
  shape: { type: 'budget'; flag?: never }
}
type AnthropicReasoningOverride =
  | ModelReasoningOverride
  | NativeBudgetOverride
  | (Omit<NativeModeOverrides, 'budget'> & {
      shape: { type: 'adaptive'; flag?: never }
      budget?: never
    })
type GeminiReasoningOverride =
  | ModelReasoningOverride
  | NativeBudgetOverride
  | (Omit<NativeModeOverrides, 'budget'> & {
      shape: { type: 'level'; flag?: never }
      budget?: never
    })
type ReasoningOverrides = {
  model?: ModelReasoningOverride
  endpoints?: {
    [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]?: ChatReasoningOverride
    [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]?: AnthropicReasoningOverride
    [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]?: GeminiReasoningOverride
    [ENDPOINT_TYPE.OPENAI_RESPONSES]?: ModelReasoningOverride
    [ENDPOINT_TYPE.OLLAMA_CHAT]?: ModelReasoningOverride
  }
}
```

The inherited branch deliberately allows both level and budget overrides: actual model controls and endpoint wires decide whether either or both are supported. Do not force all native profiles into an exclusive effort/budget/toggle enum just to simplify types. In contrast, a known explicit endpoint format can exclude incompatible fields statically. For the switch, `levels: []` and `effortMap: {}` are explicit clears of inherited lists/maps; nonempty values and budgets are forbidden. Shapes are absent at model scope and on Responses/Ollama. Anthropic accepts only adaptive/budget; Gemini accepts only level/budget. Adaptive and level reject budgets; explicit native shapes preserve profile-owned Auto and reject an effort-valued Auto override. Budget branches permit tier-to-token mapping. Endpoint keys use existing constants, not `Record<string, ...>`.

Implement Auto and shape variants with strict discriminated schemas, and each correlated endpoint scope with a union of strict branches; an independent `shape` union intersected with an unrestricted parameter bag would lose the constraint. Use `z.never().optional()` for forbidden known fields where needed so inferred types also reject concrete values from predeclared variables. Unknown object keys must fail at every nesting level, never be stripped. `undefined` is treated as omission; correctness must not depend on enabling `exactOptionalPropertyTypes` across the repository. Use existing Zod [strict objects, discriminated unions, and partial enum records](https://zod.dev/api), with no new generic validation framework.

| Boundary | Accepted representation | Required guarantee |
| --- | --- | --- |
| Stored intent / create | `ReasoningOverrides`; nullable only at the outer column/create field | No reset markers inside stored scopes; no summary, wire operations, or derived selectable choices |
| Update / draft preview | Separate `ReasoningOverridesPatch` schema | Omission preserves; field/scope `null` resets; atomic union values must be complete; shape constraints remain endpoint-specific |
| After merging current data | Validated effective controls or field issues | Check model/profile/adapter compatibility and all data-dependent relationships before persistence or execution |
| Encoder input | Existing main-only `ResolvedReasoningInvocation` from the resolver | Never accept raw override DTOs or preview JSON as executable input; keep the resolved invocation read-only for the running turn |

Define the patch at the supported field/scope levels rather than applying `DeepPartial` or blindly reusing `CreateModelSchema.partial()`. Wire the dedicated reasoning patch schema into the existing model update schema. `shape: null` and an omitted shape leave the new effective shape dependent on current stored/registry data, so parse the patch first, apply it to the latest row, then parse/validate the complete stored result. When a patch explicitly chooses Chat-template, only empty or reset level/map values and a budget reset are admissible alongside it; a simultaneous nonempty tier or non-null budget fails. Switching formats and clearing incompatible fields in one patch is valid. The same rule permits a budget reset when switching to native adaptive/level; budget shapes permit an Auto reset but reject an explicit effort-valued Auto. Endpoint-specific patch schemas reject cross-protocol formats before merging. Null is not allowed inside atomic values such as `auto.effort`, `budget.min`, or map entries. Inherited-field compatibility can only be decided after the merge; independent edits retain the existing field-level concurrency contract.

For schema validation, use partial records keyed by the concrete-tier enum, unique tier arrays, and finite nonnegative safe-integer token counts. Budget intervals, default/by-level bounds, and map chains/cycles are validated on their containing values. After inheritance, validate membership of map/Auto targets and budget keys in effective levels, existence of Off/Auto operations, profile hard limits, active endpoint/adapter delivery, and the final output-token relationship. These are runtime facts, not properties a TypeScript assertion or enum alone can establish.

Treat JSON read from SQLite, imported configuration, DataApi requests, and IPC preview drafts as untrusted input to the relevant schema; a database JSON type annotation is not validation. Invalid explicit settings return field issues and block the affected save/preview/send instead of being cast, discarded, or replaced with defaults. Renderer drafts may be incomplete; represent preview results as a discriminated success/issues union and only narrow successful results into the effective projection. Do not persist diagnostics, provenance, or executable operations alongside user intent. The change does not rewrite legacy assistant selection formats or registry wire schemas.

### One effective configuration and one invocation

Resolve with the actual provider row, model row, outgoing endpoint, and adapter. Apply precedence per configurable field:

1. User endpoint override.
2. User model override.
3. Registry provider-model endpoint contract.
4. Existing model metadata and provider-endpoint/profile defaults.

Reuse the existing registry/base/custom-model inference order inside the final fallback; do not erase inferred support for uncatalogued models. Explicit arrays/maps replace rather than union. A selected shape replaces the inherited wire program as a unit, avoiding old-shape operations leaking into the new body. Without an explicit shape, retain existing vendor wire behavior and Responses summary settings. Keep summary compatibility controlled by its existing endpoint setting rather than duplicating it here.

The resolver produces support, effective format/dialect, mode availability, provenance, and the main-only compiled wire profile. The renderer receives the effective controls and a safe request-fragment preview, not executable operations. `selectableEfforts` remains derived and read-only. Unknown compatibility types or flag names never silently fall back to another encoding.

```mermaid
flowchart LR
  R[Registry defaults] --> C[Effective configuration]
  U[Provider/model/endpoint override] --> C
  E[Actual endpoint and adapter] --> C
  C --> UI[Controls and preview]
  C --> I[Resolve invocation]
  S[Requested selection or Gateway budget] --> I
  I --> A[Adapter encoding]
  A --> H[Final HTTP body]
```

Resolve current configuration when a queued turn actually starts, then freeze the effective invocation for that execution; a settings save does not mutate an in-flight stream. New turns and regenerated requests resolve again. Preserve the queued user selection; configuration changes do not rewrite queue entries. Return the executed selection and adjustment reason so the UI can display a change made after enqueueing. UI and send paths call the same normalization logic on the same effective projection; a stale preview never authorizes bypassing send-time validation.

Concrete selection resolution is: explicit one-step map → exact supported tier → existing nearest supported concrete tier → Default when no concrete tier exists. Keep the existing tie rule. Default, Off, and Auto never enter that distance mapping. An unavailable Off/Auto resolves to Default with an explicit adjustment reason, rather than turning into a tier. Default uses the selected profile's default operation or omission; it never means “choose the highest tier.” Toggle-only configurations remain toggle-only.

Convergence is read-only for all stored assistant, agent, message, and endpoint choices. A saved `max` can display/send `xhigh` on a restricted endpoint and return to `max` on an unrestricted one. Explicit user selection still uses the existing persistence contract.

For budget profiles, a configured `byLevel` entry wins over the existing tier-to-budget conversion. Native Auto uses the fixed profile semantics; a static Auto budget uses `budget.default`, then the compatible existing profile fallback. Explicit limits constrain generated budgets. Apply the profile's output-token relationship after the final output-token limit is known, and expose any clamping in the preview/result. With an active override, an empty legal interval fails before HTTP instead of silently turning reasoning off. Gateway numeric budgets remain numeric inputs and are validated/clamped once, not round-tripped through approximate effort tiers. The first editor configures tier budgets; it does not add an unrelated free-form budget field to every composer.

### Inherited profiles and limited compatibility overrides

Do not turn every wire variant into a public shape. The existing `ReasoningFormatType`, model dialect, and provider-specific wire already select native encodings. `reasoningProfiles.ts` shares `genericEffort()` between OpenAI Chat and Responses; adapters choose their different HTTP fields. Anthropic's always-on and between-tools profiles refine default/Off behavior rather than defining independently selectable request formats. Reuse those owners instead of adding a universal twelve-entry `ReasoningShapeId` taxonomy.

| Existing variants | Consolidation and ownership | User control in the first version |
| --- | --- | --- |
| OpenAI Chat / Responses | One effort configuration; the selected endpoint/adapter owns `reasoning_effort` versus `reasoning.effort` and summary delivery | Levels, mapping, supported modes; no native shape picker |
| OpenRouter nested effort | Inherit the registry's existing Chat wire; the same field spelling as Responses does not make their transports interchangeable | Optional Chat compatibility override below |
| Anthropic adaptive / always-on / between-tools / budget | Inherit by default; allow adaptive/budget overrides while keeping adaptive mode refinements internal | Advanced adaptive/budget choice, applicable levels/budgets and modes |
| Gemini level / budget | Inherit by default; allow level/budget overrides while preserving their different wire semantics | Advanced level/budget choice, applicable levels/budgets and modes |
| Ollama boolean / tier | Keep the existing endpoint's `think` contract | Supported levels and modes; no shape picker |
| Chat-template boolean flags | One compatibility entry with a required, closed flag choice | Advanced Chat-only override; never guess the flag |

The default is **Follow endpoint**, meaning inheritance of the actual registry/model contract, including custom vendor wires; it is not a stored shape or a forced standard encoding. Effort, budget, and toggle describe which controls an effective profile provides, not a new freely combinable serializer or a universal mode switch. Off, Auto, default emission, include-thoughts, summary, and vendor tier translation remain code-owned. The existing structured fields can restrict supported modes but cannot invent a missing operation.

Chat Completions, Anthropic Messages, and Gemini Generate Content expose an advanced **Compatibility format** control when their adapters have verified delivery. Each endpoint offers only its own entries below: three for Chat, two for Anthropic, and two for Gemini, plus Follow endpoint. These endpoint-specific atomic unions compile to existing closed wire operations in provider-registry; they are not executable descriptors:

| Compatibility entry | Stored `shape` | Final HTTP reasoning fragment |
| --- | --- | --- |
| Chat: top-level effort | `{"type":"flat-effort"}` | `reasoning_effort` |
| Chat: nested effort | `{"type":"nested-effort"}` | `reasoning.effort` over Chat Completions, using the existing OpenRouter-style effort/mode mapping |
| Chat: template switch | `{"type":"chat-template","flag":"enable_thinking"}` or `{"type":"chat-template","flag":"thinking"}` | Only the selected boolean under `chat_template_kwargs`; no concrete tiers |
| Anthropic: adaptive | `{"type":"adaptive"}` | `thinking.type=adaptive` and `output_config.effort`; existing adaptive default/Off policy applies |
| Anthropic: budget | `{"type":"budget"}` | `thinking.type=enabled` and `thinking.budget_tokens` |
| Gemini: level | `{"type":"level"}` | `generationConfig.thinkingConfig.thinkingLevel`; existing include-thoughts behavior |
| Gemini: budget | `{"type":"budget"}` | `generationConfig.thinkingConfig.thinkingBudget`; never simultaneously emit thinking level |

The three Chat entries include two explicit field variants inside the template entry. Neither boolean field is an alias for the other. The first two reuse the existing effort profile semantics (Off as `none`, Auto as its configured effort); mode availability remains subject to the effective support configuration. The switch reuses Off=`false`, Auto=`true`, and Default omission. Switching format replaces the reasoning wire as a unit; incompatible explicit levels, budgets, or modes need correction before save, not silent coercion.

A native format override explicitly supersedes inferred dialect selection for that model/endpoint, allowing custom models and intermediaries to correct a mismatched inference. Merely configuring `budget` does not switch formats. For explicit Anthropic adaptive, reuse the existing adaptive-always or adaptive-between-tools variant when the model policy selects it; otherwise use the standard adaptive profile. These variants are not public shape IDs. Switching to budget uses the budget profile as a unit, without copying adaptive default/Off operations; switching back resolves the applicable adaptive policy again. Reject incompatible explicit mode settings rather than fabricating an Off operation.

Native Auto stays profile-owned: Anthropic adaptive is adaptive, Anthropic budget uses the configured/default token budget, Gemini level uses native Auto, and Gemini budget uses the code-owned dynamic sentinel. The shared `budget` shape spelling is qualified by its endpoint and never means interchangeable HTTP encoding. Responses and Ollama retain their existing endpoint encoding without a new shape picker, while accepting supported parameter overrides. Missing internal mode variants still require a registry correction; manual format selection is not an arbitrary vendor-mode editor.

The selector only offers entries whose adapters can carry the body. Changing compatibility format does not change URL, credentials, protocol, or adapter family. Do not infer eligibility from the provider name or hostname. Incompatible selections fail before saving/sending; fix an adapter upstream before advertising additional support. The main boundary compiles the override; UI components never rebuild wire programs.

No free-text vendor enum, JSONPath, arbitrary key/value editor, expression, request template, or new execution language is added. New provider variants normally extend registry-owned profiles; adding an internal profile does not automatically add a public selector entry.

Reuse native SDK provider options where available and the existing concrete compatible-provider namespace/body path where necessary. [AI SDK's compatible-provider interface](https://ai-sdk.dev/providers/openai-compatible-providers) already supports provider-specific request fields. SDK options are not final HTTP JSON; capture outgoing bodies for all seven endpoint-specific format entries, both switch flags, and representative inherited profiles. Consolidation of the editor must preserve different protocol and mode behavior at the HTTP boundary.

### Runtime routes and competing parameters

AI SDK chat and Gateway egress use the same effective resolver and invocation. Gateway inbound fields are normalized once, then encoded for the destination; incoming Anthropic/OpenAI fields must not be re-applied after destination normalization. Disable or adapt native Gateway bypasses whenever they cannot preserve an active override. Pi and Claude Code honor the effective profile through Gateway. Direct SDK routes may apply only overrides they can faithfully represent; unsupported active overrides fail before HTTP with an actionable route explanation, without silent omission or automatic rerouting. Routes without overrides retain existing behavior.

An active override means at least one explicit field contributes at the selected scope, even if it equals the inherited value. Under an active override, the resolver owns reasoning fields. Existing assistant `customParameters` or raw `callOverrides` that conflict with its generated fragment must produce a local configuration error naming the field and source; do not silently win or lose a merge. Equivalent values may be accepted, and unrelated parameters retain their existing precedence. Check known reasoning aliases in native provider options and compatible request bodies, including parent objects that would replace the fragment. Without an active override, preserve the existing custom-parameter contract. This is a deliberate compatibility boundary, not a global removal of custom parameters.

The adapter must not silently reinterpret or discard a supported configured level. A deployment's HTTP rejection remains a provider error with its original status and accepted-values information; it never mutates configuration or triggers an automatic retry. Endpoint/tool eligibility stays in the existing protocol resolver and is checked independently.

### Editing, preview, and diagnostics

Add a localized reasoning section to the existing model editor using `@cherrystudio/ui`. Start with “inherit,” show effective controls and their sources, and reveal endpoint-specific settings only when requested. Keep capability configuration separate from the conversation's selected intensity. Provide per-field inheritance, endpoint reset, and full reset without snapshotting registry defaults.

The ordinary editor offers a concrete-level checklist, supported Off/Auto toggles, one-step tier mapping, and budget fields only when the effective profile supports budgets. Put format overrides under the selected endpoint's advanced settings: Chat offers three entries, Anthropic adaptive/budget, Gemini level/budget, each plus Follow endpoint. Only Chat-template shows a flag selector. Responses/Ollama encoding and internal native mode variants remain read-only details, never a universal twelve-entry menu. Validate the combined configuration for every enabled endpoint; endpoint overrides can make a model-level setting compatible. Revalidate when endpoint/adapter configuration changes and surface invalid retained settings instead of deleting them. Saving an unsupported compatibility format must identify the incompatible endpoint/adapter.

A read-only preview takes a sample selection and output limit and shows the effective selection, adjustment reason, source, endpoint, and expected reasoning-only body fragment. Preview is local and performs no provider request. For example, saved `max` plus an `xhigh` ceiling previews `xhigh` and `{"reasoning_effort":"xhigh"}`; a sparse `low/high/max` list never previews `medium`.

Compute draft previews in main through an IpcApi capability route with a schema under `src/shared/ipc/`; preview is not a synthetic DataApi resource. Accept the model identity, unsaved typed override patch, selected endpoint, sample selection, and output limit. Resolve against current data without persisting the draft, and return only the safe projection. Invalid drafts return field-level validation results. Persisted model CRUD remains in DataApi.

Use `loggerService` to record a safe request-correlated reasoning trace: requested selection, effective selection/budget, effective format/dialect and any compatibility override, endpoint type, adapter, contributing configuration sources, and encoded reasoning field names/values. Exclude credentials, prompts, user URLs, and unrelated request content. Preview/trace describe the app's encoding, not proof of server acceptance. This evidence must distinguish a requested `low` from an emitted `none`; preserve the provider's original error separately.

### Delivery and documentation impact

Keep this note proposed until the approved ACs have actual evidence. Implement in ordered layers: typed persistence and resolver; final encoding and runtime integration; editor and cross-window behavior. A layer must not expose an editable configuration that its request routes ignore. Do not mark the issue fixed because the UI or Spec exists. Existing unsupported deployments can still fail until configured, and explicit settings do not guarantee remote acceptance.

Update the current reference [reasoning control architecture](../../../../packages/provider-registry/docs/reasoning-control.md) with the implementation, including its existing non-goal of a model editor, its “no wire in SQLite” boundary, custom-parameter precedence, and runtime routing. The proposed design changes the editor non-goal while preserving the ban on executable wire descriptors in persistence. Keep current reference docs factual during this design-only change.

## Alternatives considered

- Reuse inferred `reasoning` for user edits: rejected because refresh/reconciliation cannot distinguish inferred facts from explicit intent. A separate nullable column preserves that boundary.
- Globally cap a model, or restore tiers only for an official preset: rejected because neither preset nor host identity determines the observed serving contract, and valid endpoints lose capability.
- Store an independently editable `selectableEfforts`, union lists, or configure only a maximum: rejected because these recreate conflicting truth and cannot express sparse sets.
- Persist whole wire descriptors or accept arbitrary templates: rejected in favor of closed endpoint-specific format entries, inherited defaults, existing adapter mechanisms, and typed parameters.
- Expose all twelve wire variants or unify them into a freely selectable effort/budget/toggle switch: rejected because protocols already choose most encodings, while budget, mode, and field-name differences cannot be erased. Expose only meaningful endpoint-specific format choices; keep model-specific mode variants internal. Hiding advanced controls does not justify forbidding native format correction in the schema.
- One all-optional DTO for persistence, patches, previews, and execution: rejected because it admits reset markers as data, orphan Auto targets, and incompatible shape/parameter combinations. Use strict schema-derived variants, an explicit patch boundary, and runtime validation after inheritance.
- Rewrite saved selections during convergence or snapshot defaults on reset: rejected because endpoint-local changes would erase choices and stop future inheritance.
- Silently let custom parameters override configured reasoning, silently discard them, or automatically retry 400: rejected because each hides the effective request or changes user intent without a reviewable outcome.

## Acceptance criteria

- AC1 — A max-capable Luna endpoint retains max without overrides and after explicit max configuration, independent of OpenAI preset binding; catalog defaults are not globally reduced. (verification: registry unit + main resolver + captured HTTP; owner: registry and AI SDK integration)
- AC2 — An endpoint limited to xhigh displays and sends xhigh for saved max on Chat and Responses, with and without preset binding; sparse low/high/max configurations never emit an excluded tier. (verification: renderer + captured HTTP; owner: model controls and AI SDK integration)
- AC3 — Field precedence, atomic list/map replacement, scoped patches, and resets isolate provider/model/endpoint settings; convergence never rewrites saved choices and returning restores max. Concurrent disjoint edits survive. (verification: resolver unit + file-backed database + renderer; owner: ModelService and model controls)
- AC4 — All seven endpoint-specific format entries, including both Chat-template flags, produce the specified final HTTP body through supported AI SDK/Gateway routes without old-shape fields; inherited native profiles preserve endpoint encoding and model-specific default/Off/budget behavior; unsupported endpoint/adapter/direct-SDK combinations fail before HTTP rather than ignoring overrides. (verification: adapter HTTP capture + Pi/Claude route integration; owner: AI runtime integrations)
- AC5 — Overrides survive reads, catalog refresh, reconciliation, and restart; reset resumes inheritance. An appended migration preserves populated user rows and initializes overrides to null. (verification: migrate-forward with setupTestDatabase + Electron restart; owner: model persistence)
- AC6 — Default/Off/Auto, toggle-only profiles, empty levels, suppressed emission, minimal/ultra, and nearest-tier ties keep distinct behavior; modes never become concrete tiers or alias targets. (verification: resolver/serializer unit + renderer + captured HTTP; owner: reasoning controls)
- AC7 — Models without overrides preserve registry candidates, custom-parameter precedence, vendor profiles, Responses summary behavior, and existing routes; inferred metadata is never promoted to intent. (verification: focused model-read + HTTP regressions; owner: registry and runtime integration)
- AC8 — Editor source display, endpoint targeting, validation, resets, and preview agree with execution after saves and endpoint changes; no writable selectableEfforts copy exists. Advanced settings offer Chat's three entries, Anthropic adaptive/budget, and Gemini level/budget, each with inheritance. Model scope and Responses/Ollama reject shape overrides; cross-protocol shapes and internal adaptive modes are unavailable. (verification: DataApi + renderer + Electron; owner: model editor)
- AC9 — Explicit tier mapping is one-step and targets an allowed concrete tier; invalid maps fail, a requested low never becomes none, and preview/trace distinguish request intent from encoded fields. (verification: schema + resolver + HTTP capture; owner: reasoning resolver)
- AC10 — Budget limits and per-tier values survive persistence, encode once, respect final output limits, preserve numeric Gateway inputs, and reject impossible intervals before HTTP with active overrides. (verification: database + serializer + HTTP boundary cases; owner: reasoning and Gateway)
- AC11 — Conflicting raw reasoning parameters are rejected under active overrides, equivalent values and unrelated custom parameters remain valid, and Gateway/native fast paths cannot bypass the effective plan. (verification: custom-parameter + Gateway HTTP integration; owner: AI SDK params and Gateway)
- AC12 — Queued selections remain intact, execution uses the configuration at turn start, in-flight requests remain frozen, and diagnostics preserve safe configuration provenance plus the provider error without automatic retries or configuration writes. (verification: queue/runtime integration + diagnostic redaction; owner: runtime and diagnostics)
- AC13 — Type-check fixtures reject model-scope/Responses/Ollama shape overrides, cross-protocol formats, native adaptive/level budgets, effort-valued Auto on explicit native formats, incomplete/foreign shape flags, concrete switch tiers/budgets/maps, mode-valued tier maps, and disabled/profile Auto carrying an effort; strict schemas reject the same JSON plus unknown keys, internal reset markers, and invalid numeric values. Valid partial resets and atomic shape-switch/clear patches succeed; merged invalid inherited targets fail without data loss, while legitimate native level/budget combinations remain representable. (verification: focused TypeScript fixtures + schema cases + file-backed patch/resolver tests; owner: shared model schemas and ModelService)

## Risks

- Configuration describes user intent, not discovered capability; a correct local preview can still receive a remote rejection. Official documentation and one observed response may disagree.
- Some adapters drop or translate reasoning options, and direct agent SDKs may lack the requested controls. Final HTTP captures and explicit route validation are required before exposing support.
- Existing custom parameters may conflict with a new override. Identify the exact source and field so users can remove the duplication; never silently change unrelated requests.
- Compatibility-format changes can invalidate modes, budgets, or endpoint settings. Whole-configuration validation and explicit resets prevent stale fragments from surviving a switch. Native overrides can correct format inference, but missing internal model-mode policies still require registry/model-metadata corrections; a format choice alone cannot establish remote support.
- Catalog changes and queued execution can change a projected choice. Preserve stored intent, freeze each running invocation, and report adjustments rather than writing them back.
- This materially revises the earlier proposal and needs Approval on its resulting Spec head before implementation under the proposed-note workflow; earlier approval or passing docs checks does not establish runtime acceptance.
