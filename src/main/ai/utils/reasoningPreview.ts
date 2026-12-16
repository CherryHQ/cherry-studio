import { providerRegistryService, projectRuntimeReasoning } from '@main/data/services/ProviderRegistryService'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import {
  patchReasoningOverrides,
  type ReasoningOverridesPatch,
  type ReasoningEndpoint,
  ReasoningParameterOverridesSchema
} from '@shared/data/types/reasoningOverrides'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'

import { encodeReasoningInvocation, resolveReasoningInvocation } from './reasoningSerializers'

/** Local preview uses the same profile and invocation as the request builder; no credentials or network. */
export function previewModelReasoning(
  provider: Provider,
  model: Model,
  endpoint: ReasoningEndpoint,
  selection: ReasoningEffortOption,
  patch?: ReasoningOverridesPatch | null,
  maxTokens?: number
) {
  const draft = {
    ...model,
    reasoningOverrides:
      patch === undefined ? model.reasoningOverrides : patchReasoningOverrides(model.reasoningOverrides, patch)
  }
  const profile = providerRegistryService.resolveReasoningProfile(provider, draft, endpoint)
  const reasoning = profile.support
    ? projectRuntimeReasoning(profile.support, profile.wire, profile.overrides)
    : undefined
  const invocation = resolveReasoningInvocation({
    model: { ...draft, reasoning },
    profile: model.capabilities.includes('reasoning') ? profile.wire : { disabled: true },
    selection,
    maxTokens: maxTokens ?? model.maxOutputTokens
  })
  const parameters = encodeReasoningInvocation(invocation)
  const { reasoningEffort, thinking, effort, thinkingConfig, ...rest } = parameters
  const fragment =
    endpoint === 'openai-chat-completions'
      ? {
          ...parameters,
          ...(reasoningEffort !== undefined ? { reasoningEffort: undefined, reasoning_effort: reasoningEffort } : {})
        }
      : endpoint === 'openai-responses'
        ? {
            ...parameters,
            reasoningEffort: undefined,
            reasoningSummary: undefined,
            ...(reasoningEffort !== undefined || parameters.reasoningSummary !== undefined
              ? {
                  reasoning: {
                    ...(reasoningEffort !== undefined ? { effort: reasoningEffort } : {}),
                    ...(parameters.reasoningSummary !== undefined ? { summary: parameters.reasoningSummary } : {})
                  }
                }
              : {})
          }
        : endpoint === 'anthropic-messages'
          ? {
              ...rest,
              sendReasoning: undefined,
              ...(thinking && typeof thinking === 'object'
                ? {
                    thinking: Object.fromEntries(
                      Object.entries(thinking).map(([key, value]) => [
                        key === 'budgetTokens' ? 'budget_tokens' : key,
                        value
                      ])
                    )
                  }
                : {}),
              ...(effort !== undefined ? { output_config: { effort } } : {})
            }
          : endpoint === 'google-generate-content'
            ? { ...rest, ...(thinkingConfig ? { generationConfig: { thinkingConfig } } : {}) }
            : parameters
  const sources = Object.fromEntries(
    [...Object.keys(ReasoningParameterOverridesSchema.shape), 'shape'].map((field) => [
      field,
      Object.hasOwn(draft.reasoningOverrides?.endpoints?.[endpoint] ?? {}, field)
        ? ('endpoint' as const)
        : Object.hasOwn(draft.reasoningOverrides?.model ?? {}, field)
          ? ('model' as const)
          : ('inherited' as const)
    ])
  )
  return {
    selectable: reasoning?.selectableEfforts ?? [],
    requested: selection,
    effective: invocation.selection,
    kind: invocation.kind,
    fragment: JSON.stringify(fragment, null, 2),
    sources,
    budget: Object.values(profile.wire).some((mode) => mode && typeof mode === 'object' && 'budget' in mode),
    off: Boolean(profile.wire.off),
    auto: Boolean(profile.wire.auto),
    levels: Boolean(profile.wire.effort),
    dormant: !model.capabilities.includes('reasoning')
  }
}
