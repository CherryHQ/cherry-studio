import type { ReasoningOverrides, ReasoningOverridesPatch } from '../reasoningOverrides'

// These assignments must fail during type checking before malformed input can reach persistence.
export function checkReasoningOverrideTypes() {
  const accept = (value: ReasoningOverrides) => value
  const patch = (value: ReasoningOverridesPatch) => value
  accept({ endpoints: { 'anthropic-messages': { shape: { type: 'budget' }, budget: { min: 1024, max: 8192 } } } })
  patch({ endpoints: { 'anthropic-messages': { shape: { type: 'adaptive' }, budget: null } } })
  // @ts-expect-error Format selection belongs to a concrete endpoint.
  accept({ model: { shape: { type: 'flat-effort' } } })
  // @ts-expect-error Responses does not offer a format override.
  accept({ endpoints: { 'openai-responses': { shape: { type: 'nested-effort' } } } })
  // @ts-expect-error Ollama does not offer a format override.
  accept({ endpoints: { 'ollama-chat': { shape: { type: 'budget' } } } })
  // @ts-expect-error Formats cannot cross protocols.
  accept({ endpoints: { 'anthropic-messages': { shape: { type: 'flat-effort' } } } })
  // @ts-expect-error Adaptive mode has no token budget.
  accept({ endpoints: { 'anthropic-messages': { shape: { type: 'adaptive' }, budget: { min: 1024, max: 8192 } } } })
  accept({
    // @ts-expect-error Native Auto behavior is profile-owned.
    endpoints: { 'google-generate-content': { shape: { type: 'level' }, auto: { mode: 'effort', effort: 'high' } } }
  })
  // @ts-expect-error A template shape requires a flag.
  accept({ endpoints: { 'openai-chat-completions': { shape: { type: 'chat-template' } } } })
  accept({
    // @ts-expect-error A toggle cannot declare concrete levels.
    endpoints: { 'openai-chat-completions': { shape: { type: 'chat-template', flag: 'thinking' }, levels: ['high'] } }
  })
  // @ts-expect-error Off is not a concrete tier.
  accept({ model: { effortMap: { high: 'none' } } })
  // @ts-expect-error Disabled Auto cannot carry an orphan tier.
  accept({ model: { auto: { mode: 'disabled', effort: 'high' } } })
  // @ts-expect-error Stored intent cannot contain reset markers.
  accept({ model: { levels: null } })
  // @ts-expect-error The patch also correlates explicit shape and parameters.
  patch({ endpoints: { 'google-generate-content': { shape: { type: 'level' }, budget: { min: 0, max: 8192 } } } })
}
